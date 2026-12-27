import { eventSource, event_types, main_api, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { getChatCompletionModel, oai_settings, promptManager } from '../../../openai.js';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { getPresetManager } from '../../../preset-manager.js';

const SETTINGS_KEY = 'modelJailbreakManager';
const QUICK_EDIT_IDS = new Set(['main', 'nsfw', 'jailbreak']);
const CFG_DEFAULTS = Object.freeze({
    version: 2,
    autoApply: true,
    insertPosition: 'bottom',
    rules: {},
    activeBlockByPreset: {},
});

let isApplying = false;
let lastAppliedKey = '';
let undoSnapshot = null;
let uiDirty = false;
let syncTimer = null;
let pendingResync = false;
let pendingPresetReload = false;
const expandedRules = new Set();
const inlineDrafts = new Map();

function ruleKey(preset, model) {
    return `${preset}\0${model}`;
}

function cfg() {
    let s = extension_settings[SETTINGS_KEY];
    if (!s) {
        s = structuredClone(CFG_DEFAULTS);
        extension_settings[SETTINGS_KEY] = s;
        return s;
    }
    for (const key in CFG_DEFAULTS) {
        if (s[key] === undefined) {
            const v = CFG_DEFAULTS[key];
            s[key] = typeof v === 'object' && v !== null ? structuredClone(v) : v;
        }
    }
    if (s.version !== 2) {
        migrateV1ToV2(s);
    }
    return s;
}

function migrateV1ToV2(s) {
    if (!s.rules || typeof s.rules !== 'object') {
        s.rules = {};
    }
    // Migrate legacy modelMap + profiles into rules under the current preset if rules is empty
    const hasLegacy = s.modelMap && s.profiles
        && Object.keys(s.modelMap).length > 0
        && Object.keys(s.rules).length === 0;
    if (hasLegacy) {
        const preset = getCurrentPreset();
        s.rules[preset] = s.rules[preset] || {};
        for (const [modelName, pid] of Object.entries(s.modelMap)) {
            const prof = s.profiles[pid];
            if (!prof || !Array.isArray(prof.items)) continue;
            s.rules[preset][modelName] = {
                updatedAt: prof.updatedAt || Date.now(),
                items: structuredClone(prof.items),
            };
        }
    }
    s.autoApply = true;
    s.version = 2;
    saveCfg();
}

function saveCfg() {
    saveSettingsDebounced();
}

function genId(prefix = 'jb') {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}_${crypto.randomUUID()}`;
    }
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getCurrentSource() {
    return oai_settings?.chat_completion_source || '';
}

function getCurrentPreset() {
    try {
        const pm = getPresetManager('openai');
        const selected = pm?.getSelectedPresetName?.();
        if (selected) return String(selected).trim();
    } catch (err) {
        console.warn('[Jailbreak-Override] getSelectedPresetName failed:', err);
    }
    return String(oai_settings?.preset_settings_openai || '').trim() || '(기본 프리셋)';
}

function getCurrentModel() {
    try {
        if (typeof getChatCompletionModel === 'function') {
            const m = getChatCompletionModel();
            if (m) return String(m).trim();
        }
    } catch (err) {
        console.warn('[Jailbreak-Override] getChatCompletionModel failed:', err);
    }
    const src = getCurrentSource();
    const fallbackMap = {
        openai: 'openai_model',
        claude: 'claude_model',
        makersuite: 'google_model',
        vertexai: 'vertexai_model',
        openrouter: 'openrouter_model',
        mistralai: 'mistralai_model',
        custom: 'custom_model',
        deepseek: 'deepseek_model',
    };
    return String(oai_settings?.[fallbackMap[src] ?? `${src}_model`] || '').trim();
}

function getRule(preset, model) {
    if (!preset || !model) return null;
    return cfg().rules?.[preset]?.[model] || null;
}

function setRule(preset, model, items) {
    const s = cfg();
    if (!s.rules[preset]) s.rules[preset] = {};
    const rule = {
        updatedAt: Date.now(),
        items,
    };
    s.rules[preset][model] = rule;
    saveCfg();
    return rule;
}

function deleteRule(preset, model) {
    const s = cfg();
    if (!s.rules[preset]) return;
    delete s.rules[preset][model];
    if (Object.keys(s.rules[preset]).length === 0) {
        delete s.rules[preset];
    }
    saveCfg();
}

function isChatCompletionReady() {
    return main_api === 'openai' && Boolean(promptManager?.serviceSettings?.prompts);
}

function getActivePromptOrder() {
    if (!isChatCompletionReady()) return null;
    return promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
}

function clonePromptEntry(prompt, enabled) {
    return {
        identifier: String(prompt.identifier || genId('prompt')),
        name: String(prompt.name ?? ''),
        role: prompt.role || 'system',
        content: String(prompt.content ?? ''),
        system_prompt: Boolean(prompt.system_prompt),
        marker: Boolean(prompt.marker),
        injection_position: Number.isFinite(Number(prompt.injection_position)) ? Number(prompt.injection_position) : 0,
        injection_depth: Number.isFinite(Number(prompt.injection_depth)) ? Number(prompt.injection_depth) : 4,
        injection_order: Number.isFinite(Number(prompt.injection_order)) ? Number(prompt.injection_order) : 100,
        injection_trigger: Array.isArray(prompt.injection_trigger) ? [...prompt.injection_trigger] : [],
        forbid_overrides: Boolean(prompt.forbid_overrides),
        position: prompt.position,
        enabled: Boolean(enabled),
    };
}

function buildPromptMap(prompts) {
    const map = new Map();
    if (!Array.isArray(prompts)) return map;
    for (const p of prompts) {
        if (p?.identifier) map.set(p.identifier, p);
    }
    return map;
}

function captureSelectedPrompts(selectedIds) {
    const order = getActivePromptOrder();
    if (!order) return [];
    const promptMap = buildPromptMap(promptManager.serviceSettings.prompts);
    const idSet = new Set(selectedIds);
    const items = [];
    for (const entry of order) {
        if (!idSet.has(entry.identifier)) continue;
        const p = promptMap.get(entry.identifier);
        if (!p) continue;
        items.push(clonePromptEntry(p, entry.enabled));
    }
    return items;
}

function summarizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) return '(항목 없음)';
    return items
        .map(i => (i.enabled ? (i.name || i.identifier) : `${i.name || i.identifier}(OFF)`))
        .join(' · ');
}

function createUndoSnapshot() {
    if (!isChatCompletionReady()) return;
    const order = getActivePromptOrder();
    if (!order) return;
    const preset = getCurrentPreset();
    undoSnapshot = {
        preset,
        prompts: structuredClone(promptManager.serviceSettings.prompts),
        order: structuredClone(order),
        activeBlock: structuredClone(cfg().activeBlockByPreset[preset] ?? null),
    };
}

async function restoreUndoSnapshot() {
    if (!undoSnapshot) {
        toastr.info('되돌릴 직전 상태가 없어요.');
        return;
    }
    if (!isChatCompletionReady()) {
        toastr.error('Chat Completion 모드에서만 사용할 수 있어요.');
        return;
    }
    const preset = getCurrentPreset();
    if (undoSnapshot.preset !== preset) {
        const ok = await callGenericPopup(
            `직전 백업은 다른 프리셋(${escapeHtml(undoSnapshot.preset)})에서 저장됐어요. 현재 프리셋(${escapeHtml(preset)})에 복원할까요?`,
            POPUP_TYPE.CONFIRM,
        );
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
    }

    isApplying = true;
    try {
        promptManager.serviceSettings.prompts = structuredClone(undoSnapshot.prompts);
        const order = getActivePromptOrder();
        if (order) {
            order.splice(0, order.length, ...structuredClone(undoSnapshot.order));
        }
        for (const id of QUICK_EDIT_IDS) {
            const p = promptManager.getPromptById(id);
            if (p && typeof promptManager.updateQuickEdit === 'function') {
                promptManager.updateQuickEdit(id, p);
            }
        }
        if (undoSnapshot.activeBlock) {
            cfg().activeBlockByPreset[preset] = structuredClone(undoSnapshot.activeBlock);
        } else {
            delete cfg().activeBlockByPreset[preset];
        }
        saveCfg();
        await promptManager.saveServiceSettings();
        promptManager.render(true);
        undoSnapshot = null;
        lastAppliedKey = '';
        toastr.success('직전 프롬프트 상태로 되돌렸어요.');
        renderUI();
    } finally {
        finishApplying();
    }
}

function finishApplying() {
    setTimeout(() => {
        isApplying = false;
        if (pendingResync) {
            pendingResync = false;
            scheduleAutoSync({ presetReloaded: pendingPresetReload });
        }
    }, 120);
}

async function applyRule(preset, model, { silent = false } = {}) {
    if (isApplying) return false;
    if (!isChatCompletionReady()) {
        if (!silent) toastr.warning('Chat Completion 모드에서만 탈옥 덮어쓰기가 가능해요.');
        return false;
    }

    const s = cfg();
    const rule = getRule(preset, model);
    if (!rule) {
        if (!silent) toastr.info('이 프리셋·모델 조합에 저장된 탈옥이 없어요.');
        return false;
    }

    const order = getActivePromptOrder();
    const prompts = promptManager.serviceSettings.prompts;
    if (!order || !Array.isArray(prompts)) {
        if (!silent) toastr.error('프롬프트 매니저를 불러올 수 없어요.');
        return false;
    }

    createUndoSnapshot();
    isApplying = true;

    try {
        const activePreset = getCurrentPreset();
        const prevBlock = s.activeBlockByPreset[activePreset];
        const prevIds = new Set(Array.isArray(prevBlock?.identifiers) ? prevBlock.identifiers : []);
        const incomingItems = Array.isArray(rule.items) ? rule.items : [];
        const incomingIds = new Set(incomingItems.map(i => i.identifier));

        // 1. Determine insertion index for custom prompts before modifying order.
        const promptMap = buildPromptMap(prompts);
        let insertIndex = -1;
        for (let i = 0; i < order.length; i++) {
            const id = order[i].identifier;
            const p = promptMap.get(id);
            const isCustom = !p || (!p.system_prompt && !p.marker);
            if (isCustom && (prevIds.has(id) || incomingIds.has(id))) {
                insertIndex = i;
                break;
            }
        }

        if (insertIndex === -1) {
            if (s.insertPosition === 'after_chat') {
                const chatIdx = order.findIndex(e => e.identifier === 'chatHistory');
                insertIndex = chatIdx >= 0 ? chatIdx + 1 : order.length;
            } else {
                insertIndex = order.length;
            }
        }

        // 2. Clean up previously managed prompts & relocate incoming custom prompts.
        const orderMap = new Map();
        for (const e of order) orderMap.set(e.identifier, e);

        const idsToRemoveFromOrder = new Set();
        const idsToRemoveFromPrompts = new Set();

        for (const id of prevIds) {
            const existing = promptMap.get(id);
            if (existing && (existing.system_prompt || existing.marker)) {
                if (!incomingIds.has(id)) {
                    const entry = orderMap.get(id);
                    if (entry) entry.enabled = false;
                }
            } else {
                idsToRemoveFromOrder.add(id);
                if (!incomingIds.has(id)) {
                    idsToRemoveFromPrompts.add(id);
                }
            }
        }

        for (const item of incomingItems) {
            if (!item.system_prompt && !item.marker) {
                idsToRemoveFromOrder.add(item.identifier);
            }
        }

        if (idsToRemoveFromOrder.size > 0) {
            const keptOrder = [];
            let removedBeforeInsert = 0;
            for (let i = 0; i < order.length; i++) {
                if (idsToRemoveFromOrder.has(order[i].identifier)) {
                    if (i < insertIndex) removedBeforeInsert++;
                } else {
                    keptOrder.push(order[i]);
                }
            }
            insertIndex -= removedBeforeInsert;
            order.splice(0, order.length, ...keptOrder);
        }

        if (idsToRemoveFromPrompts.size > 0) {
            const keptPrompts = [];
            for (let i = 0; i < prompts.length; i++) {
                const p = prompts[i];
                if (p && idsToRemoveFromPrompts.has(p.identifier) && !p.system_prompt && !p.marker) {
                    continue;
                }
                keptPrompts.push(p);
            }
            prompts.splice(0, prompts.length, ...keptPrompts);
        }

        // 3. Upsert incoming prompts & collect custom order entries.
        const promptIdxMap = new Map();
        for (let i = 0; i < prompts.length; i++) {
            const p = prompts[i];
            if (p?.identifier) promptIdxMap.set(p.identifier, i);
        }
        const keptOrderMap = new Map();
        for (const e of order) keptOrderMap.set(e.identifier, e);

        const customOrderEntries = [];
        for (const rawItem of incomingItems) {
            const item = clonePromptEntry(rawItem, rawItem.enabled);
            const existingIdx = promptIdxMap.has(item.identifier) ? promptIdxMap.get(item.identifier) : -1;

            if (item.system_prompt || item.marker) {
                if (existingIdx >= 0) {
                    const target = prompts[existingIdx];
                    target.name = item.name;
                    target.role = item.role;
                    target.content = item.content;
                    target.injection_position = item.injection_position;
                    target.injection_depth = item.injection_depth;
                    target.injection_order = item.injection_order;
                    target.injection_trigger = [...item.injection_trigger];
                    target.forbid_overrides = item.forbid_overrides;
                    if (QUICK_EDIT_IDS.has(item.identifier) && typeof promptManager.updateQuickEdit === 'function') {
                        promptManager.updateQuickEdit(item.identifier, target);
                    }
                }
                const orderEntry = keptOrderMap.get(item.identifier);
                if (orderEntry) {
                    orderEntry.enabled = item.enabled;
                } else {
                    const newEntry = { identifier: item.identifier, enabled: item.enabled };
                    order.push(newEntry);
                    keptOrderMap.set(item.identifier, newEntry);
                }
            } else {
                const promptObj = {
                    identifier: item.identifier,
                    name: item.name,
                    role: item.role,
                    content: item.content,
                    system_prompt: false,
                    marker: false,
                    injection_position: item.injection_position,
                    injection_depth: item.injection_depth,
                    injection_order: item.injection_order,
                    injection_trigger: [...item.injection_trigger],
                    forbid_overrides: item.forbid_overrides,
                };
                if (item.position !== undefined) promptObj.position = item.position;

                if (existingIdx >= 0) {
                    prompts[existingIdx] = { ...prompts[existingIdx], ...promptObj };
                } else {
                    promptIdxMap.set(item.identifier, prompts.length);
                    prompts.push(promptObj);
                }
                customOrderEntries.push({ identifier: item.identifier, enabled: item.enabled });
            }
        }

        const safeIndex = Math.max(0, Math.min(insertIndex, order.length));
        if (customOrderEntries.length > 0) {
            order.splice(safeIndex, 0, ...customOrderEntries);
        }

        s.activeBlockByPreset[activePreset] = {
            model,
            identifiers: incomingItems.map(i => i.identifier),
        };
        saveCfg();

        await promptManager.saveServiceSettings();
        promptManager.render(true);

        if (!silent) {
            toastr.success(`탈옥 적용됨: ${activePreset} · ${model} (${incomingItems.length}개)`);
        }
        renderUI();
        return true;
    } catch (err) {
        console.error('[Jailbreak-Override] Failed to apply rule:', err);
        if (!silent) toastr.error('탈옥 적용 중 오류가 발생했어요. 콘솔을 확인해 주세요.');
        return false;
    } finally {
        finishApplying();
    }
}

function formatRoleLabel(role) {
    if (role === 'assistant') return 'Assistant';
    if (role === 'user') return 'User';
    return 'System';
}

async function openCapturePopup() {
    if (!isChatCompletionReady()) {
        toastr.warning('Chat Completion 모드에서만 프롬프트를 불러올 수 있어요.');
        return;
    }
    const model = getCurrentModel();
    if (!model) {
        toastr.warning('먼저 모델을 연결해 주세요.');
        return;
    }
    const order = getActivePromptOrder();
    if (!order || order.length === 0) {
        toastr.warning('현재 프롬프트 매니저에 항목이 없어요.');
        return;
    }

    const s = cfg();
    const preset = getCurrentPreset();
    const existingRule = getRule(preset, model);
    const activeIds = new Set(s.activeBlockByPreset[preset]?.identifiers ?? []);
    const preselectedIds = existingRule
        ? new Set(existingRule.items.map(i => i.identifier))
        : activeIds;

    const $container = $(`
        <div class="mjm-popup">
            <h3 class="mjm-popup-title">탈옥 설정하기</h3>
            <div class="mjm-target-banner">
                <div><span class="mjm-kv-label">프리셋</span> <strong id="mjm_cap_preset"></strong></div>
                <div><span class="mjm-kv-label">모델</span> <strong id="mjm_cap_model"></strong></div>
            </div>

            <div class="mjm-action-row">
                <button type="button" id="mjm_cap_sel_custom" class="mjm-btn">사용자 프롬프트만</button>
                <button type="button" id="mjm_cap_sel_saved" class="mjm-btn">기존 선택 복원</button>
                <button type="button" id="mjm_cap_sel_none" class="mjm-btn">전체 해제</button>
            </div>

            <small class="mjm-desc">이 프리셋·모델 조합에 적용할 탈옥 프롬프트를 고르세요. 내용·역할·깊이·토글 상태가 함께 저장돼요.</small>
            <div id="mjm_cap_list" class="mjm-cap-list"></div>
        </div>
    `);

    $container.find('#mjm_cap_preset').text(preset);
    $container.find('#mjm_cap_model').text(model);
    if (preselectedIds.size === 0) {
        $container.find('#mjm_cap_sel_saved').prop('hidden', true);
    }

    const promptMap = buildPromptMap(promptManager.serviceSettings.prompts);
    const $list = $container.find('#mjm_cap_list');
    const listFrag = document.createDocumentFragment();
    for (const entry of order) {
        const p = promptMap.get(entry.identifier);
        if (!p) continue;
        const isMarker = Boolean(p.marker);
        const isSystem = Boolean(p.system_prompt);
        const isInChat = Number(p.injection_position) === 1;
        const checked = preselectedIds.has(p.identifier);
        const preview = String(p.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);

        const $item = $('<label class="mjm-cap-item"></label>').toggleClass('mjm-cap-disabled', !entry.enabled);
        const $cb = $('<input type="checkbox" class="mjm-cap-cb" />')
            .val(p.identifier)
            .attr('data-custom', !isSystem && !isMarker ? '1' : '0')
            .prop('checked', checked);

        const $body = $('<div class="mjm-cap-body"></div>');
        const $top = $('<div class="mjm-cap-top"></div>');
        $top.append($('<span class="mjm-cap-name"></span>').text(p.name || p.identifier));
        $top.append($('<span class="mjm-pill"></span>').text(formatRoleLabel(p.role)));
        if (isInChat) $top.append($('<span class="mjm-pill"></span>').text(`@${p.injection_depth ?? 4}`));
        if (isSystem) $top.append($('<span class="mjm-pill"></span>').text('시스템'));
        if (isMarker) $top.append($('<span class="mjm-pill"></span>').text('마커'));
        $top.append($('<span class="mjm-pill"></span>').toggleClass('mjm-pill-accent', Boolean(entry.enabled)).text(entry.enabled ? 'ON' : 'OFF'));

        $body.append($top);
        if (preview) {
            $body.append($('<small class="mjm-desc mjm-cap-preview"></small>').text(preview));
        }

        $item.append($cb, $body);
        listFrag.append($item[0]);
    }
    $list[0].append(listFrag);

    $container.find('#mjm_cap_sel_custom').on('click', () => {
        $list.find('.mjm-cap-cb').each((_, el) => {
            $(el).prop('checked', el.dataset.custom === '1');
        });
    });

    $container.find('#mjm_cap_sel_saved').on('click', () => {
        $list.find('.mjm-cap-cb').each((_, el) => {
            $(el).prop('checked', preselectedIds.has(el.value));
        });
    });

    $container.find('#mjm_cap_sel_none').on('click', () => {
        $list.find('.mjm-cap-cb').prop('checked', false);
    });

    let selectedIds = null;
    const result = await callGenericPopup($container, POPUP_TYPE.CONFIRM, '', {
        okButton: '저장',
        cancelButton: '취소',
        wider: true,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClosing: (popup) => {
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            const ids = $list.find('.mjm-cap-cb:checked').map((_, el) => el.value).get();
            if (ids.length === 0) {
                toastr.warning('최소 1개 이상의 프롬프트 항목을 선택해 주세요.');
                return false;
            }
            selectedIds = ids;
            return true;
        },
    });

    if (result !== POPUP_RESULT.AFFIRMATIVE || !selectedIds) return;

    const items = captureSelectedPrompts(selectedIds);
    if (items.length === 0) {
        toastr.error('선택한 프롬프트를 불러오지 못했어요.');
        return;
    }

    const saved = setRule(preset, model, items);
    inlineDrafts.delete(ruleKey(preset, model));
    s.activeBlockByPreset[preset] = {
        model,
        identifiers: items.map(i => i.identifier),
    };
    saveCfg();
    lastAppliedKey = `${preset}::${model}::${saved.updatedAt}`;
    toastr.success(`저장됨: ${preset} · ${model} (${items.length}개 항목)`);
    renderUI({ force: true });
}

function buildInlineEditor(preset, model, rule) {
    const key = ruleKey(preset, model);
    if (!inlineDrafts.has(key)) {
        inlineDrafts.set(key, structuredClone(rule.items || []));
    }
    const draftItems = inlineDrafts.get(key);

    const box = document.createElement('div');
    box.className = 'mjm-inline-editor';

    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'mjm-inline-items';

    const renderItems = () => {
        itemsWrap.replaceChildren();
        if (draftItems.length === 0) {
            const empty = document.createElement('small');
            empty.className = 'mjm-desc';
            empty.textContent = '항목이 없어요. "항목 추가"를 눌러 프롬프트를 넣어 보세요.';
            itemsWrap.append(empty);
            return;
        }

        const frag = document.createDocumentFragment();
        draftItems.forEach((item, idx) => {
            const isInChat = Number(item.injection_position) === 1;
            const card = document.createElement('div');
            card.className = 'mjm-ed-card';
            card.innerHTML = `
                <div class="mjm-ed-head">
                    <input type="text" class="text_pole mjm-ed-item-name" placeholder="프롬프트 이름" />
                    <label class="mjm-switch" title="활성/비활성">
                        <input type="checkbox" class="mjm-ed-item-enabled" />
                        <span class="mjm-slider"></span>
                    </label>
                    <span class="mjm-head-btns">
                        <button type="button" class="mjm-reset mjm-ed-up" title="위로" aria-label="위로"><i class="fa-solid fa-chevron-up"></i></button>
                        <button type="button" class="mjm-reset mjm-ed-down" title="아래로" aria-label="아래로"><i class="fa-solid fa-chevron-down"></i></button>
                        <button type="button" class="mjm-reset mjm-reset-danger mjm-ed-del" title="삭제" aria-label="삭제"><i class="fa-solid fa-trash-can"></i></button>
                    </span>
                </div>
                <div class="mjm-ed-meta">
                    <select class="text_pole mjm-ed-item-role" aria-label="역할">
                        <option value="system">System</option>
                        <option value="user">User</option>
                        <option value="assistant">Assistant</option>
                    </select>
                    <select class="text_pole mjm-ed-item-pos" aria-label="위치">
                        <option value="0">Relative</option>
                        <option value="1">In-Chat</option>
                    </select>
                    <label class="mjm-inline-field mjm-ed-depth-wrap">
                        <span>Depth</span>
                        <input type="number" class="text_pole mjm-ed-item-depth" min="0" />
                    </label>
                    <label class="mjm-inline-field mjm-ed-order-wrap">
                        <span>Order</span>
                        <input type="number" class="text_pole mjm-ed-item-order" />
                    </label>
                </div>
                <textarea class="text_pole mjm-ed-item-content" rows="3" placeholder="프롬프트 내용"></textarea>
            `;

            const nameEl = card.querySelector('.mjm-ed-item-name');
            const enabledEl = card.querySelector('.mjm-ed-item-enabled');
            const roleEl = card.querySelector('.mjm-ed-item-role');
            const posEl = card.querySelector('.mjm-ed-item-pos');
            const depthEl = card.querySelector('.mjm-ed-item-depth');
            const orderEl = card.querySelector('.mjm-ed-item-order');
            const depthWrap = card.querySelector('.mjm-ed-depth-wrap');
            const orderWrap = card.querySelector('.mjm-ed-order-wrap');
            const contentEl = card.querySelector('.mjm-ed-item-content');
            const upBtn = card.querySelector('.mjm-ed-up');
            const downBtn = card.querySelector('.mjm-ed-down');
            const delBtn = card.querySelector('.mjm-ed-del');

            nameEl.value = item.name ?? '';
            enabledEl.checked = Boolean(item.enabled);
            roleEl.value = item.role || 'system';
            posEl.value = isInChat ? '1' : '0';
            depthEl.value = item.injection_depth ?? 0;
            orderEl.value = item.injection_order ?? 100;
            depthWrap.hidden = !isInChat;
            orderWrap.hidden = !isInChat;
            contentEl.value = item.content ?? '';
            upBtn.disabled = idx === 0;
            downBtn.disabled = idx === draftItems.length - 1;

            nameEl.addEventListener('input', () => { item.name = nameEl.value; });
            enabledEl.addEventListener('change', () => { item.enabled = enabledEl.checked; });
            roleEl.addEventListener('change', () => { item.role = roleEl.value; });
            posEl.addEventListener('change', () => {
                item.injection_position = Number(posEl.value);
                const show = item.injection_position === 1;
                depthWrap.hidden = !show;
                orderWrap.hidden = !show;
            });
            depthEl.addEventListener('input', () => { item.injection_depth = Number(depthEl.value || 0); });
            orderEl.addEventListener('input', () => { item.injection_order = Number(orderEl.value || 100); });
            contentEl.addEventListener('input', () => { item.content = contentEl.value; });

            upBtn.addEventListener('click', () => {
                if (idx <= 0) return;
                [draftItems[idx - 1], draftItems[idx]] = [draftItems[idx], draftItems[idx - 1]];
                renderItems();
            });
            downBtn.addEventListener('click', () => {
                if (idx >= draftItems.length - 1) return;
                [draftItems[idx], draftItems[idx + 1]] = [draftItems[idx + 1], draftItems[idx]];
                renderItems();
            });
            delBtn.addEventListener('click', () => {
                draftItems.splice(idx, 1);
                renderItems();
            });

            frag.append(card);
        });
        itemsWrap.append(frag);
    };

    const actions = document.createElement('div');
    actions.className = 'mjm-action-row';

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'mjm-btn';
    addBtn.innerHTML = '<i class="fa-solid fa-plus"></i>항목 추가';
    addBtn.addEventListener('click', () => {
        draftItems.push(clonePromptEntry({
            identifier: genId('jb_prompt'),
            name: `탈옥 ${draftItems.length + 1}`,
            role: 'user',
            content: '',
            system_prompt: false,
            marker: false,
            injection_position: 0,
            injection_depth: 0,
            injection_order: 100,
        }, true));
        renderItems();
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'mjm-btn mjm-btn-accent';
    saveBtn.innerHTML = '<i class="fa-solid fa-check"></i>저장';
    saveBtn.addEventListener('click', async () => {
        if (draftItems.length === 0) {
            toastr.warning('최소 1개 이상의 항목이 필요해요.');
            return;
        }
        const saved = setRule(preset, model, structuredClone(draftItems));
        inlineDrafts.delete(key);
        const isCurrentPair = preset === getCurrentPreset() && model === getCurrentModel();
        if (isCurrentPair && isChatCompletionReady()) {
            lastAppliedKey = `${preset}::${model}::${saved.updatedAt}`;
            await applyRule(preset, model, { silent: false });
        } else {
            toastr.success(`저장됨: ${preset} · ${model}`);
            renderUI({ force: true });
        }
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'mjm-btn';
    cancelBtn.textContent = '닫기';
    cancelBtn.addEventListener('click', () => {
        inlineDrafts.delete(key);
        expandedRules.delete(key);
        renderUI({ force: true });
    });

    actions.append(addBtn, saveBtn, cancelBtn);
    box.append(itemsWrap, actions);
    renderItems();
    return box;
}

async function confirmDeleteRule(preset, model) {
    const ok = await callGenericPopup(
        `<strong>${escapeHtml(preset)}</strong> · <strong>${escapeHtml(model)}</strong>의 저장된 탈옥을 삭제할까요?`,
        POPUP_TYPE.CONFIRM,
    );
    if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
    const key = ruleKey(preset, model);
    expandedRules.delete(key);
    inlineDrafts.delete(key);
    deleteRule(preset, model);
    if (preset === getCurrentPreset() && model === getCurrentModel()) {
        lastAppliedKey = '';
    }
    toastr.info(`삭제됨: ${preset} · ${model}`);
    renderUI({ force: true });
}

async function copyRuleToCurrent(srcPreset, srcModel) {
    const dstPreset = getCurrentPreset();
    const dstModel = getCurrentModel();
    if (!dstModel) {
        toastr.warning('현재 연결된 모델이 없어요.');
        return;
    }
    const srcRule = getRule(srcPreset, srcModel);
    if (!srcRule) return;

    const existing = getRule(dstPreset, dstModel);
    if (existing) {
        const ok = await callGenericPopup(
            `현재 조합(<strong>${escapeHtml(dstPreset)}</strong> · <strong>${escapeHtml(dstModel)}</strong>)에 이미 저장된 탈옥이 있어요. 덮어쓸까요?`,
            POPUP_TYPE.CONFIRM,
        );
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
    }

    const saved = setRule(dstPreset, dstModel, structuredClone(srcRule.items));
    lastAppliedKey = `${dstPreset}::${dstModel}::${saved.updatedAt}`;
    await applyRule(dstPreset, dstModel, { silent: false });
}

function isDrawerOpen(wrap) {
    const icon = wrap.querySelector('.inline-drawer-icon');
    return icon ? icon.classList.contains('up') : true;
}

function mkIconBtn(icon, label, handler, extraClass = '') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mjm-reset ${extraClass}`.trim();
    btn.title = label;
    btn.setAttribute('aria-label', label);
    const i = document.createElement('i');
    i.className = `fa-solid ${icon}`;
    btn.append(i);
    btn.addEventListener('click', handler);
    return btn;
}

function renderRulesList(wrap, s, currentPreset, currentModel) {
    const container = wrap.querySelector('#mjm_rules_list');
    if (!container) return;

    const presetNames = Object.keys(s.rules || {}).filter(p => Object.keys(s.rules[p] || {}).length > 0);
    if (presetNames.length === 0) {
        const empty = document.createElement('small');
        empty.className = 'mjm-desc';
        empty.textContent = '아직 저장된 탈옥이 없어요. 위에서 현재 프리셋·모델 조합의 탈옥을 저장해 보세요.';
        container.replaceChildren(empty);
        return;
    }

    // Current preset first, then alphabetical
    presetNames.sort((a, b) => {
        if (a === currentPreset) return -1;
        if (b === currentPreset) return 1;
        return a.localeCompare(b);
    });

    const frag = document.createDocumentFragment();
    for (const presetName of presetNames) {
        const isCurrentPreset = presetName === currentPreset;
        const group = document.createElement('div');
        group.className = 'mjm-preset-group';

        const pHead = document.createElement('div');
        pHead.className = 'mjm-preset-head';
        const pTitle = document.createElement('span');
        pTitle.className = 'mjm-preset-name';
        pTitle.textContent = presetName;
        pHead.append(pTitle);

        if (isCurrentPreset) {
            const badge = document.createElement('span');
            badge.className = 'mjm-pill mjm-pill-accent';
            badge.textContent = '현재';
            pHead.append(badge);
        }
        group.append(pHead);

        const models = Object.keys(s.rules[presetName]).sort((a, b) => {
            if (isCurrentPreset && a === currentModel) return -1;
            if (isCurrentPreset && b === currentModel) return 1;
            return a.localeCompare(b);
        });

        for (const modelName of models) {
            const rule = s.rules[presetName][modelName];
            const isCurrentPair = isCurrentPreset && modelName === currentModel;
            const key = ruleKey(presetName, modelName);
            const isExpanded = expandedRules.has(key);

            const row = document.createElement('div');
            row.className = 'mjm-list-item';

            const head = document.createElement('div');
            head.className = 'mjm-head-row';

            const toggleTitle = document.createElement('button');
            toggleTitle.type = 'button';
            toggleTitle.className = 'mjm-list-toggle';
            toggleTitle.title = isExpanded ? '편집 닫기' : '클릭해서 탈옥 내용 직접 편집';
            toggleTitle.setAttribute('aria-expanded', String(isExpanded));

            const chev = document.createElement('i');
            chev.className = `fa-solid fa-chevron-right mjm-row-chevron${isExpanded ? ' mjm-open' : ''}`;
            toggleTitle.append(chev);

            if (isCurrentPair) {
                const dot = document.createElement('i');
                dot.className = 'fa-solid fa-circle mjm-active-dot';
                dot.title = '현재 프리셋·모델';
                toggleTitle.append(dot);
            }

            const titleText = document.createElement('span');
            titleText.className = 'mjm-list-title-text';
            titleText.textContent = modelName;
            toggleTitle.append(titleText);

            const cnt = document.createElement('span');
            cnt.className = 'mjm-meta-count';
            cnt.textContent = `${rule.items?.length ?? 0}개`;
            toggleTitle.append(cnt);

            toggleTitle.addEventListener('click', () => {
                if (expandedRules.has(key)) {
                    expandedRules.delete(key);
                    inlineDrafts.delete(key);
                } else {
                    expandedRules.add(key);
                }
                renderUI({ force: true });
            });

            const btns = document.createElement('span');
            btns.className = 'mjm-head-btns';

            if (!isCurrentPair && currentModel) {
                btns.append(
                    mkIconBtn('fa-copy', '현재 프리셋·모델로 복사하고 적용', () => copyRuleToCurrent(presetName, modelName)),
                );
            }
            btns.append(
                mkIconBtn('fa-trash-can', '삭제', () => confirmDeleteRule(presetName, modelName), 'mjm-reset-danger'),
            );

            head.append(toggleTitle, btns);
            row.append(head);

            if (isExpanded) {
                row.append(buildInlineEditor(presetName, modelName, rule));
            } else {
                const summary = document.createElement('small');
                summary.className = 'mjm-desc mjm-summary-click';
                summary.textContent = summarizeItems(rule.items);
                summary.addEventListener('click', () => {
                    expandedRules.add(key);
                    renderUI({ force: true });
                });
                row.append(summary);
            }

            group.append(row);
        }

        frag.append(group);
    }

    container.replaceChildren(frag);
}

function renderUI({ force = false } = {}) {
    const wrap = document.getElementById('mjm-settings');
    if (!wrap) return;
    if (!force && !isDrawerOpen(wrap)) {
        uiDirty = true;
        return;
    }
    uiDirty = false;

    const s = cfg();
    const source = getCurrentSource();
    const preset = getCurrentPreset();
    const model = getCurrentModel();
    const currentRule = getRule(preset, model);
    const hasRule = Boolean(currentRule);

    wrap.querySelector('#mjm_current_preset').textContent = preset;
    wrap.querySelector('#mjm_current_model').textContent = model
        ? (source ? `${model} (${source})` : model)
        : '(연결된 모델 없음)';
    wrap.querySelector('#mjm_not_cc_notice').hidden = main_api === 'openai';

    const statusEl = wrap.querySelector('#mjm_current_status');
    statusEl.replaceChildren();
    if (hasRule) {
        const dot = document.createElement('i');
        dot.className = 'fa-solid fa-circle mjm-active-dot';
        statusEl.append(
            dot,
            document.createTextNode(`지정됨 (${currentRule.items.length}개): ${summarizeItems(currentRule.items)}`),
        );
    } else {
        statusEl.textContent = '이 프리셋·모델 조합에 지정된 탈옥이 없어요.';
    }

    const captureBtn = wrap.querySelector('#mjm_capture_btn');
    captureBtn.disabled = !model || main_api !== 'openai';

    wrap.querySelector('#mjm_delete_current').hidden = !hasRule;
    wrap.querySelector('#mjm_undo_btn').disabled = !undoSnapshot;

    // Options
    wrap.querySelector('#mjm_auto_apply').checked = Boolean(s.autoApply);
    for (const r of wrap.querySelectorAll('input[name="mjm_insert_pos"]')) {
        r.checked = r.value === (s.insertPosition || 'bottom');
    }

    renderRulesList(wrap, s, preset, model);
}

function scheduleAutoSync({ presetReloaded = false } = {}) {
    if (presetReloaded) {
        pendingPresetReload = true;
        lastAppliedKey = '';
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
        runAutoSync();
    }, 120);
}

async function runAutoSync() {
    if (isApplying) {
        pendingResync = true;
        return;
    }

    const presetReloaded = pendingPresetReload;
    pendingPresetReload = false;

    if (!isChatCompletionReady()) {
        renderUI();
        return;
    }

    const s = cfg();
    const preset = getCurrentPreset();
    const model = getCurrentModel();

    if (!s.autoApply || !model) {
        renderUI();
        return;
    }

    const rule = getRule(preset, model);
    if (!rule) {
        renderUI();
        return;
    }

    const key = `${preset}::${model}::${rule.updatedAt || 0}`;
    if (!presetReloaded && key === lastAppliedKey) {
        renderUI();
        return;
    }
    lastAppliedKey = key;

    const applied = await applyRule(preset, model, { silent: false });
    if (!applied) {
        lastAppliedKey = '';
        renderUI();
    }
}

function initSettingsPanel() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('mjm-settings')) return;

    const wrap = document.createElement('div');
    wrap.id = 'mjm-settings';
    wrap.className = 'mjm-settings';
    wrap.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Jailbreak-Override</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">

          <fieldset class="mjm-box">
            <legend><i class="fa-solid fa-sliders"></i>현재 프리셋 · 모델</legend>

            <div class="mjm-item">
              <div class="mjm-head-row mjm-kv-row">
                <div class="mjm-kv-list">
                  <div class="mjm-kv-line">
                    <span class="mjm-kv-label">프리셋</span>
                    <span id="mjm_current_preset" class="mjm-model-title">-</span>
                  </div>
                  <div class="mjm-kv-line">
                    <span class="mjm-kv-label">모델</span>
                    <span id="mjm_current_model" class="mjm-model-title">-</span>
                  </div>
                </div>
                <span class="mjm-head-btns">
                  <button type="button" class="mjm-reset" id="mjm_undo_btn" title="마지막 덮어쓰기 직전으로 되돌리기" aria-label="마지막 덮어쓰기 직전으로 되돌리기">
                    <i class="fa-solid fa-rotate-left"></i>
                  </button>
                </span>
              </div>
              <small class="mjm-desc mjm-status-line" id="mjm_current_status">-</small>
              <small class="mjm-desc mjm-notice" id="mjm_not_cc_notice" hidden>Chat Completion 연결 상태에서만 동작해요.</small>

              <div class="mjm-action-row">
                <button type="button" id="mjm_capture_btn" class="mjm-btn mjm-btn-accent" title="현재 프롬프트 목록에서 탈옥 항목을 골라 이 프리셋·모델 조합에 설정">
                  <i class="fa-solid fa-floppy-disk"></i><span class="mjm-btn-label">탈옥 설정하기</span>
                </button>
                <button type="button" id="mjm_delete_current" class="mjm-btn mjm-btn-danger" hidden>
                  <i class="fa-solid fa-trash-can"></i>삭제
                </button>
              </div>
            </div>
          </fieldset>

          <fieldset class="mjm-box">
            <legend><i class="fa-solid fa-pen-to-square"></i>저장된 탈옥 편집</legend>
            <div id="mjm_rules_list"></div>
          </fieldset>

          <fieldset class="mjm-box mjm-collapsible mjm-collapsed">
            <legend class="mjm-toggle" tabindex="0" role="button" aria-expanded="false">
              <i class="fa-solid fa-gear"></i>설정<i class="fa-solid fa-chevron-right mjm-chevron"></i>
            </legend>

            <div class="mjm-item">
              <label class="mjm-opt" for="mjm_auto_apply">
                <span class="mjm-opt-title">모델·프리셋 변경 시 자동 적용</span>
                <span class="mjm-switch"><input type="checkbox" id="mjm_auto_apply"><span class="mjm-slider"></span></span>
              </label>
              <small class="mjm-desc">모델이나 프리셋이 바뀔 때마다 둘 다 인식해서 맞는 탈옥을 자동으로 덮어씌워요.</small>
            </div>

            <div class="mjm-item">
              <div class="mjm-head">신규 탈옥 삽입 위치</div>
              <label class="mjm-radio">
                <input type="radio" name="mjm_insert_pos" value="bottom">
                <span>목록 맨 아래 (끝)</span>
              </label>
              <label class="mjm-radio">
                <input type="radio" name="mjm_insert_pos" value="after_chat">
                <span>채팅 기록(chatHistory) 바로 아래</span>
              </label>
            </div>

            <small class="mjm-desc mjm-hint">클릭해서 자동 적용 및 삽입 위치 설정을 열어요.</small>
          </fieldset>

        </div>
      </div>
    `;

    host.append(wrap);

    // Flush deferred UI updates when the extension drawer opens
    wrap.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
        setTimeout(() => {
            if (uiDirty && isDrawerOpen(wrap)) renderUI({ force: true });
        }, 0);
    });

    // Collapsible box
    for (const box of wrap.querySelectorAll('.mjm-collapsible')) {
        const head = box.querySelector('.mjm-toggle');
        const toggle = () => {
            const collapsed = box.classList.toggle('mjm-collapsed');
            head.setAttribute('aria-expanded', String(!collapsed));
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggle();
        });
        box.querySelector('.mjm-hint')?.addEventListener('click', toggle);
    }

    // Main actions
    wrap.querySelector('#mjm_capture_btn').addEventListener('click', () => openCapturePopup());
    wrap.querySelector('#mjm_delete_current').addEventListener('click', () => {
        confirmDeleteRule(getCurrentPreset(), getCurrentModel());
    });
    wrap.querySelector('#mjm_undo_btn').addEventListener('click', restoreUndoSnapshot);

    // Toggles & radios
    const bindToggle = (id, key) => {
        const el = wrap.querySelector(`#${id}`);
        el.addEventListener('change', () => {
            cfg()[key] = el.checked;
            saveCfg();
        });
    };
    bindToggle('mjm_auto_apply', 'autoApply');

    for (const r of wrap.querySelectorAll('input[name="mjm_insert_pos"]')) {
        r.addEventListener('change', () => {
            if (!r.checked) return;
            cfg().insertPosition = r.value;
            saveCfg();
        });
    }

    renderUI({ force: true });
}

jQuery(() => {
    initSettingsPanel();

    const modelEvents = [
        event_types.CHATCOMPLETION_MODEL_CHANGED ?? 'chatcompletion_model_changed',
        event_types.CHATCOMPLETION_SOURCE_CHANGED ?? 'chatcompletion_source_changed',
    ];
    for (const ev of modelEvents) {
        eventSource.on(ev, () => scheduleAutoSync({ presetReloaded: false }));
    }

    const presetEvents = [
        event_types.OAI_PRESET_CHANGED_AFTER ?? 'oai_preset_changed_after',
        event_types.CONNECTION_PROFILE_LOADED ?? 'connection_profile_loaded',
    ];
    for (const ev of presetEvents) {
        eventSource.on(ev, () => scheduleAutoSync({ presetReloaded: true }));
    }

    if (event_types.MAIN_API_CHANGED) {
        eventSource.on(event_types.MAIN_API_CHANGED, () => scheduleAutoSync({ presetReloaded: false }));
    }

    $(document).on(
        'change',
        'select[id^="model_"][id$="_select"], #openrouter_model_select, #chat_completion_source, #custom_model_id',
        () => scheduleAutoSync({ presetReloaded: false }),
    );

    $(document).on('change', '#settings_preset_openai', () => {
        scheduleAutoSync({ presetReloaded: true });
    });
});
