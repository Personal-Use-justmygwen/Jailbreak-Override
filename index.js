import { eventSource, event_types, main_api, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { getChatCompletionModel, oai_settings, promptManager } from '../../../openai.js';
import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { getPresetManager } from '../../../preset-manager.js';

const SETTINGS_KEY = 'modelJailbreakManager';
const QUICK_EDIT_IDS = new Set(['main', 'nsfw', 'jailbreak']);
const CFG_DEFAULTS = Object.freeze({
    autoApplyOnModelChange: true,
    autoApplyOnPresetChange: false,
    saveToPresetOnApply: false,
    insertPosition: 'bottom',
    profiles: {},
    modelMap: {},
    activeBlockByPreset: {},
});

let isApplying = false;
let lastAutoKey = '';
let undoSnapshot = null;
let uiDirty = false;
let mapListDirty = false;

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
    return s;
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
    return oai_settings?.preset_settings_openai || '(기본 프리셋)';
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

function createUndoSnapshot() {
    if (!isChatCompletionReady()) return;
    const order = getActivePromptOrder();
    if (!order) return;
    undoSnapshot = {
        preset: getCurrentPreset(),
        prompts: structuredClone(promptManager.serviceSettings.prompts),
        order: structuredClone(order),
        activeBlock: structuredClone(cfg().activeBlockByPreset[getCurrentPreset()] ?? null),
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
        toastr.success('직전 프롬프트 상태로 되돌렸어요.');
        renderUI();
    } finally {
        setTimeout(() => { isApplying = false; }, 120);
    }
}

async function saveActivePresetFile() {
    try {
        const pm = getPresetManager('openai');
        const presetName = oai_settings?.preset_settings_openai;
        if (!pm || !presetName) return false;

        const existing = pm.getCompletionPresetByName(presetName);
        if (!existing || typeof existing !== 'object') return false;

        const updatedPreset = structuredClone(existing);
        updatedPreset.prompts = structuredClone(promptManager.serviceSettings.prompts);
        updatedPreset.prompt_order = structuredClone(promptManager.serviceSettings.prompt_order);
        await pm.savePreset(presetName, updatedPreset, { skipUpdate: true });
        return true;
    } catch (err) {
        console.warn('[Jailbreak-Override] Failed to save preset file:', err);
    }
    return false;
}

async function applyProfile(profileId, { silent = false, forceSavePreset = null } = {}) {
    if (isApplying) return false;
    if (!isChatCompletionReady()) {
        if (!silent) toastr.warning('Chat Completion 모드에서만 탈옥 덮어쓰기가 가능해요.');
        return false;
    }

    const s = cfg();
    const profile = s.profiles[profileId];
    if (!profile) {
        if (!silent) toastr.error('선택한 탈옥 방식을 찾을 수 없어요.');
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
        const preset = getCurrentPreset();
        const prevBlock = s.activeBlockByPreset[preset];
        const prevIds = new Set(Array.isArray(prevBlock?.identifiers) ? prevBlock.identifiers : []);
        const incomingItems = Array.isArray(profile.items) ? profile.items : [];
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

        s.activeBlockByPreset[preset] = {
            profileId: profile.id,
            identifiers: incomingItems.map(i => i.identifier),
        };
        saveCfg();

        await promptManager.saveServiceSettings();
        promptManager.render(true);

        const shouldSavePreset = forceSavePreset !== null ? forceSavePreset : s.saveToPresetOnApply;
        if (shouldSavePreset) {
            await saveActivePresetFile();
        }

        if (!silent) {
            toastr.success(`탈옥 적용됨: ${profile.name} (${incomingItems.length}개 항목)`);
        }
        renderUI();
        return true;
    } catch (err) {
        console.error('[Jailbreak-Override] Failed to apply profile:', err);
        if (!silent) toastr.error('탈옥 적용 중 오류가 발생했어요. 콘솔을 확인해 주세요.');
        return false;
    } finally {
        setTimeout(() => { isApplying = false; }, 120);
    }
}

function formatRoleLabel(role) {
    if (role === 'assistant') return 'Assistant';
    if (role === 'user') return 'User';
    return 'System';
}

async function openCapturePopup(overwriteProfileId = null) {
    if (!isChatCompletionReady()) {
        toastr.warning('Chat Completion 모드에서만 프롬프트를 불러올 수 있어요.');
        return;
    }
    const order = getActivePromptOrder();
    if (!order || order.length === 0) {
        toastr.warning('현재 프롬프트 매니저에 항목이 없어요.');
        return;
    }

    const s = cfg();
    const currentModel = getCurrentModel();
    const preset = getCurrentPreset();
    const existingProfiles = Object.values(s.profiles);
    const activeIds = new Set(s.activeBlockByPreset[preset]?.identifiers ?? []);
    const overwriteProfile = overwriteProfileId ? s.profiles[overwriteProfileId] : null;
    const preselectedIds = overwriteProfile
        ? new Set(overwriteProfile.items.map(i => i.identifier))
        : activeIds;

    const $container = $(`
        <div class="mjm-popup">
            <h3 class="mjm-popup-title">프롬프트 목록에서 탈옥 방식 추가</h3>

            <label class="mjm-field" for="mjm_cap_target">
                <span class="mjm-field-name">저장 대상</span>
                <select id="mjm_cap_target" class="text_pole"></select>
            </label>

            <label class="mjm-field" id="mjm_cap_name_row" for="mjm_cap_name">
                <span class="mjm-field-name">탈옥 방식 이름</span>
                <input id="mjm_cap_name" type="text" class="text_pole" placeholder="예: 클로드 OOC 탈옥, 제미나이 프리필" />
            </label>

            <div class="mjm-action-row">
                <button type="button" id="mjm_cap_sel_custom" class="mjm-btn">사용자 프롬프트만</button>
                <button type="button" id="mjm_cap_sel_active" class="mjm-btn">현재 적용 블록</button>
                <button type="button" id="mjm_cap_sel_none" class="mjm-btn">전체 해제</button>
            </div>

            <small class="mjm-desc">탈옥에 포함할 항목을 고르세요. 내용·역할·깊이·토글 상태가 함께 저장돼요.</small>
            <div id="mjm_cap_list" class="mjm-cap-list"></div>

            <label class="mjm-bind-row" for="mjm_cap_bind_model">
                <span id="mjm_cap_bind_label"></span>
                <span class="mjm-switch">
                    <input type="checkbox" id="mjm_cap_bind_model" />
                    <span class="mjm-slider"></span>
                </span>
            </label>
        </div>
    `);

    const $target = $container.find('#mjm_cap_target');
    $target.append($('<option></option>').val('__new__').text('+ 새 탈옥 방식으로 저장'));
    for (const p of existingProfiles) {
        $target.append($('<option></option>').val(p.id).text(`덮어쓰기: ${p.name}`));
    }

    const $bindCb = $container.find('#mjm_cap_bind_model');
    $bindCb.prop('checked', Boolean(currentModel)).prop('disabled', !currentModel);
    $container.find('#mjm_cap_bind_label').text(
        currentModel
            ? `저장 후 현재 모델(${currentModel})에 바로 연결`
            : '연결된 모델이 없어 매핑을 건너뛰어요.',
    );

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

    const $nameRow = $container.find('#mjm_cap_name_row');
    const $nameInput = $container.find('#mjm_cap_name');

    if (overwriteProfile) {
        $target.val(overwriteProfile.id);
        $nameInput.val(overwriteProfile.name);
        $nameRow.prop('hidden', true);
    } else if (currentModel) {
        $nameInput.val(`${currentModel} 탈옥`);
    }

    $target.on('change', () => {
        $nameRow.prop('hidden', String($target.val()) !== '__new__');
    });

    $container.find('#mjm_cap_sel_custom').on('click', () => {
        $list.find('.mjm-cap-cb').each((_, el) => {
            $(el).prop('checked', el.dataset.custom === '1');
        });
    });

    $container.find('#mjm_cap_sel_active').on('click', () => {
        $list.find('.mjm-cap-cb').each((_, el) => {
            $(el).prop('checked', activeIds.has(el.value));
        });
    });

    $container.find('#mjm_cap_sel_none').on('click', () => {
        $list.find('.mjm-cap-cb').prop('checked', false);
    });

    let savedPayload = null;
    const result = await callGenericPopup($container, POPUP_TYPE.CONFIRM, '', {
        okButton: '저장',
        cancelButton: '취소',
        wider: true,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClosing: (popup) => {
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            const targetId = String($target.val());
            const name = String($nameInput.val()).trim();
            const selectedIds = $list.find('.mjm-cap-cb:checked').map((_, el) => el.value).get();

            if (targetId === '__new__' && !name) {
                toastr.warning('탈옥 방식 이름을 입력해 주세요.');
                return false;
            }
            if (selectedIds.length === 0) {
                toastr.warning('최소 1개 이상의 프롬프트 항목을 선택해 주세요.');
                return false;
            }
            savedPayload = {
                targetId,
                name,
                selectedIds,
                bindModel: Boolean($bindCb.prop('checked')),
            };
            return true;
        },
    });

    if (result !== POPUP_RESULT.AFFIRMATIVE || !savedPayload) return;

    const items = captureSelectedPrompts(savedPayload.selectedIds);
    if (items.length === 0) {
        toastr.error('선택한 프롬프트를 불러오지 못했어요.');
        return;
    }

    const profileId = savedPayload.targetId === '__new__' ? genId('jb') : savedPayload.targetId;
    const profileName = savedPayload.targetId === '__new__'
        ? savedPayload.name
        : (s.profiles[profileId]?.name || savedPayload.name);

    s.profiles[profileId] = {
        id: profileId,
        name: profileName,
        updatedAt: Date.now(),
        items,
    };

    s.activeBlockByPreset[preset] = {
        profileId,
        identifiers: items.map(i => i.identifier),
    };

    if (savedPayload.bindModel && currentModel) {
        s.modelMap[currentModel] = profileId;
    }

    saveCfg();
    toastr.success(`탈옥 방식 저장됨: ${profileName} (${items.length}개 항목)`);
    renderUI();
}

async function openProfileEditorPopup(profileId) {
    const s = cfg();
    const original = s.profiles[profileId];
    if (!original) return;

    const draft = structuredClone(original);

    const $container = $(`
        <div class="mjm-popup">
            <h3 class="mjm-popup-title">탈옥 방식 편집</h3>
            <label class="mjm-field" for="mjm_ed_name">
                <span class="mjm-field-name">이름</span>
                <input id="mjm_ed_name" type="text" class="text_pole" />
            </label>
            <div class="mjm-action-row">
                <button type="button" id="mjm_ed_add" class="mjm-btn">
                    <i class="fa-solid fa-plus"></i>항목 추가
                </button>
            </div>
            <div id="mjm_ed_items" class="mjm-ed-items"></div>
        </div>
    `);

    $container.find('#mjm_ed_name').val(draft.name);
    const $itemsBox = $container.find('#mjm_ed_items');

    function syncDraftFromDom() {
        $itemsBox.find('.mjm-ed-card').each((idx, cardEl) => {
            const $c = $(cardEl);
            const item = draft.items[idx];
            if (!item) return;
            item.name = String($c.find('.mjm-ed-item-name').val() ?? '');
            item.role = String($c.find('.mjm-ed-item-role').val() ?? 'system');
            item.injection_position = Number($c.find('.mjm-ed-item-pos').val() ?? 0);
            item.injection_depth = Number($c.find('.mjm-ed-item-depth').val() ?? 4);
            item.injection_order = Number($c.find('.mjm-ed-item-order').val() ?? 100);
            item.enabled = Boolean($c.find('.mjm-ed-item-enabled').prop('checked'));
            item.content = String($c.find('.mjm-ed-item-content').val() ?? '');
        });
    }

    function renderEditorItems() {
        $itemsBox.empty();
        if (draft.items.length === 0) {
            $itemsBox.append('<small class="mjm-desc">항목이 없어요. "항목 추가"를 눌러 프롬프트를 넣어 보세요.</small>');
            return;
        }
        const frag = document.createDocumentFragment();
        draft.items.forEach((item, idx) => {
            const isInChat = Number(item.injection_position) === 1;
            const $card = $(`
                <div class="mjm-ed-card">
                    <div class="mjm-ed-head">
                        <input type="text" class="text_pole mjm-ed-item-name" placeholder="프롬프트 이름" />
                        <select class="text_pole mjm-ed-item-role">
                            <option value="system">System</option>
                            <option value="user">User</option>
                            <option value="assistant">Assistant</option>
                        </select>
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
                        <label class="mjm-inline-field">
                            <span>위치</span>
                            <select class="text_pole mjm-ed-item-pos">
                                <option value="0">Relative</option>
                                <option value="1">In-Chat</option>
                            </select>
                        </label>
                        <label class="mjm-inline-field mjm-ed-depth-wrap">
                            <span>Depth</span>
                            <input type="number" class="text_pole mjm-ed-item-depth" min="0" />
                        </label>
                        <label class="mjm-inline-field mjm-ed-order-wrap">
                            <span>Order</span>
                            <input type="number" class="text_pole mjm-ed-item-order" />
                        </label>
                    </div>
                    <textarea class="text_pole mjm-ed-item-content" rows="4" placeholder="프롬프트 내용"></textarea>
                </div>
            `);

            $card.find('.mjm-ed-item-name').val(item.name);
            $card.find('.mjm-ed-item-role').val(item.role || 'system');
            $card.find('.mjm-ed-item-enabled').prop('checked', Boolean(item.enabled));
            $card.find('.mjm-ed-up').prop('disabled', idx === 0);
            $card.find('.mjm-ed-down').prop('disabled', idx === draft.items.length - 1);
            $card.find('.mjm-ed-item-pos').val(isInChat ? '1' : '0');
            $card.find('.mjm-ed-item-depth').val(item.injection_depth ?? 0);
            $card.find('.mjm-ed-item-order').val(item.injection_order ?? 100);
            $card.find('.mjm-ed-depth-wrap, .mjm-ed-order-wrap').prop('hidden', !isInChat);
            $card.find('.mjm-ed-item-content').val(item.content ?? '');

            $card.find('.mjm-ed-item-pos').on('change', function () {
                const show = Number($(this).val()) === 1;
                $card.find('.mjm-ed-depth-wrap, .mjm-ed-order-wrap').prop('hidden', !show);
            });

            $card.find('.mjm-ed-up').on('click', () => {
                syncDraftFromDom();
                if (idx <= 0) return;
                [draft.items[idx - 1], draft.items[idx]] = [draft.items[idx], draft.items[idx - 1]];
                renderEditorItems();
            });

            $card.find('.mjm-ed-down').on('click', () => {
                syncDraftFromDom();
                if (idx >= draft.items.length - 1) return;
                [draft.items[idx], draft.items[idx + 1]] = [draft.items[idx + 1], draft.items[idx]];
                renderEditorItems();
            });

            $card.find('.mjm-ed-del').on('click', () => {
                syncDraftFromDom();
                draft.items.splice(idx, 1);
                renderEditorItems();
            });

            frag.append($card[0]);
        });
        $itemsBox[0].append(frag);
    }

    $container.find('#mjm_ed_add').on('click', () => {
        syncDraftFromDom();
        draft.items.push(clonePromptEntry({
            identifier: genId('jb_prompt'),
            name: `탈옥 ${draft.items.length + 1}`,
            role: 'user',
            content: '',
            system_prompt: false,
            marker: false,
            injection_position: 0,
            injection_depth: 0,
            injection_order: 100,
        }, true));
        renderEditorItems();
    });

    renderEditorItems();

    const result = await callGenericPopup($container, POPUP_TYPE.CONFIRM, '', {
        okButton: '저장',
        cancelButton: '취소',
        wider: true,
        allowVerticalScrolling: true,
        leftAlign: true,
        onClosing: (popup) => {
            if (popup.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            syncDraftFromDom();
            draft.name = String($container.find('#mjm_ed_name').val() ?? '').trim();
            if (!draft.name) {
                toastr.warning('탈옥 방식 이름을 입력해 주세요.');
                return false;
            }
            return true;
        },
    });

    if (result !== POPUP_RESULT.AFFIRMATIVE) return;

    draft.updatedAt = Date.now();
    s.profiles[profileId] = draft;
    saveCfg();
    toastr.success(`수정됨: ${draft.name}`);
    renderUI();
}

function isDrawerOpen(wrap) {
    const icon = wrap.querySelector('.inline-drawer-icon');
    return icon ? icon.classList.contains('up') : true;
}

function renderModelMapList(wrap, s, model, profiles) {
    const mapList = wrap.querySelector('#mjm_model_map_list');
    if (!mapList) return;
    mapListDirty = false;

    const entries = Object.entries(s.modelMap).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
        const empty = document.createElement('small');
        empty.className = 'mjm-desc';
        empty.textContent = '연결된 모델이 아직 없어요. 위 "현재 모델"에서 탈옥 방식을 선택해 연결해 보세요.';
        mapList.replaceChildren(empty);
        return;
    }

    const frag = document.createDocumentFragment();
    for (const [modelName, pid] of entries) {
        const isCurrent = modelName === model;
        const row = document.createElement('div');
        row.className = 'mjm-list-item';

        const head = document.createElement('div');
        head.className = 'mjm-head-row';

        const title = document.createElement('span');
        title.className = 'mjm-list-title';
        title.title = modelName;
        if (isCurrent) {
            const dot = document.createElement('i');
            dot.className = 'fa-solid fa-circle mjm-active-dot';
            dot.title = '현재 연결된 모델';
            title.append(dot);
        }
        title.append(document.createTextNode(modelName));

        const btns = document.createElement('span');
        btns.className = 'mjm-head-btns';

        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'mjm-reset';
        applyBtn.title = '이 탈옥 방식 즉시 적용';
        applyBtn.setAttribute('aria-label', '이 탈옥 방식 즉시 적용');
        applyBtn.innerHTML = '<i class="fa-solid fa-play"></i>';
        applyBtn.addEventListener('click', () => applyProfile(s.modelMap[modelName]));

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mjm-reset mjm-reset-danger';
        delBtn.title = '매핑 해제';
        delBtn.setAttribute('aria-label', '매핑 해제');
        delBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        delBtn.addEventListener('click', () => {
            delete s.modelMap[modelName];
            saveCfg();
            renderUI({ force: true });
        });

        btns.append(applyBtn, delBtn);
        head.append(title, btns);

        const sel = document.createElement('select');
        sel.className = 'text_pole mjm-map-select';
        const selFrag = document.createDocumentFragment();
        for (const p of profiles) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name;
            selFrag.append(opt);
        }
        sel.append(selFrag);
        sel.value = pid;
        sel.addEventListener('change', () => {
            if (sel.value && s.profiles[sel.value]) {
                s.modelMap[modelName] = sel.value;
                saveCfg();
                renderUI({ force: true });
            }
        });

        row.append(head, sel);
        frag.append(row);
    }
    mapList.replaceChildren(frag);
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
    const model = getCurrentModel();
    const preset = getCurrentPreset();
    const profiles = Object.values(s.profiles).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const mappedProfileId = model ? (s.modelMap[model] || '') : '';
    const hasMapped = Boolean(model && mappedProfileId && s.profiles[mappedProfileId]);

    wrap.querySelector('#mjm_current_model').textContent = model || '(연결된 모델 없음)';
    wrap.querySelector('#mjm_current_meta').textContent = `${source || '-'} · 프리셋: ${preset}`;
    wrap.querySelector('#mjm_not_cc_notice').hidden = main_api === 'openai';

    // Current model profile dropdown
    const curSelect = wrap.querySelector('#mjm_current_profile_select');
    const curFrag = document.createDocumentFragment();
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '(매핑 안 함)';
    curFrag.append(noneOpt);
    for (const p of profiles) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.items.length}개)`;
        curFrag.append(opt);
    }
    curSelect.replaceChildren(curFrag);
    curSelect.value = hasMapped ? mappedProfileId : '';
    curSelect.disabled = !model;

    wrap.querySelector('#mjm_apply_current').disabled = !hasMapped;
    wrap.querySelector('#mjm_apply_icon_btn').disabled = !hasMapped;
    wrap.querySelector('#mjm_undo_btn').disabled = !undoSnapshot;

    // Options
    wrap.querySelector('#mjm_auto_model').checked = Boolean(s.autoApplyOnModelChange);
    wrap.querySelector('#mjm_auto_preset').checked = Boolean(s.autoApplyOnPresetChange);
    wrap.querySelector('#mjm_save_preset').checked = Boolean(s.saveToPresetOnApply);
    for (const r of wrap.querySelectorAll('input[name="mjm_insert_pos"]')) {
        r.checked = r.value === (s.insertPosition || 'bottom');
    }

    // Profiles list
    const profList = wrap.querySelector('#mjm_profiles_list');
    if (profiles.length === 0) {
        const empty = document.createElement('small');
        empty.className = 'mjm-desc';
        empty.textContent = '저장된 탈옥 방식이 없어요. 위에서 "탈옥 방식 추가"를 눌러 프롬프트 목록에서 골라 저장해 보세요.';
        profList.replaceChildren(empty);
    } else {
        const activeBlockId = s.activeBlockByPreset[preset]?.profileId;
        const profFrag = document.createDocumentFragment();
        for (const p of profiles) {
            const isAppliedHere = activeBlockId === p.id;
            const row = document.createElement('div');
            row.className = 'mjm-list-item';

            const head = document.createElement('div');
            head.className = 'mjm-head-row';

            const title = document.createElement('span');
            title.className = 'mjm-list-title';
            if (isAppliedHere) {
                const dot = document.createElement('i');
                dot.className = 'fa-solid fa-circle mjm-active-dot';
                dot.title = '현재 프리셋에 적용 중';
                title.append(dot);
            }
            title.append(document.createTextNode(p.name));

            const cnt = document.createElement('span');
            cnt.className = 'mjm-meta-count';
            cnt.textContent = `${p.items.length}개`;
            title.append(cnt);

            const btns = document.createElement('span');
            btns.className = 'mjm-head-btns';

            const mkIconBtn = (icon, label, handler, extraClass = '') => {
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
            };

            btns.append(
                mkIconBtn('fa-play', '이 탈옥 지금 적용', () => applyProfile(p.id)),
                mkIconBtn('fa-pencil', '저장된 탈옥 편집 (원본 프리셋 미변경)', () => openProfileEditorPopup(p.id)),
                mkIconBtn('fa-trash-can', '삭제', async () => {
                    const ok = await callGenericPopup(
                        `"${escapeHtml(p.name)}" 탈옥 방식을 삭제할까요? 연결된 모델 매핑도 함께 해제돼요.`,
                        POPUP_TYPE.CONFIRM,
                    );
                    if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
                    delete s.profiles[p.id];
                    for (const [m, pid] of Object.entries(s.modelMap)) {
                        if (pid === p.id) delete s.modelMap[m];
                    }
                    saveCfg();
                    renderUI({ force: true });
                }, 'mjm-reset-danger'),
            );

            head.append(title, btns);

            const summary = document.createElement('small');
            summary.className = 'mjm-desc';
            const names = p.items.map(i => (i.enabled ? (i.name || i.identifier) : `${i.name || i.identifier}(OFF)`));
            summary.textContent = names.join(' · ') || '(항목 없음)';

            row.append(head, summary);
            profFrag.append(row);
        }
        profList.replaceChildren(profFrag);
    }

    // Model mappings list (skip rebuilding while its collapsible box is collapsed)
    const mapBox = wrap.querySelector('#mjm_model_map_list')?.closest('.mjm-collapsible');
    if (mapBox && mapBox.classList.contains('mjm-collapsed')) {
        mapListDirty = true;
    } else {
        renderModelMapList(wrap, s, model, profiles);
    }
}

async function handleAutoApply(reason) {
    if (isApplying || !isChatCompletionReady()) {
        renderUI();
        return;
    }

    const s = cfg();
    if (reason === 'model' && !s.autoApplyOnModelChange) {
        renderUI();
        return;
    }
    if (reason === 'preset' && !s.autoApplyOnPresetChange) {
        renderUI();
        return;
    }

    const model = getCurrentModel();
    const preset = getCurrentPreset();
    const source = getCurrentSource();
    if (!model) {
        renderUI();
        return;
    }

    const pid = s.modelMap[model];
    if (!pid || !s.profiles[pid]) {
        renderUI();
        return;
    }

    const key = `${source}::${model}::${preset}::${pid}`;
    if (reason === 'model' && key === lastAutoKey) {
        renderUI();
        return;
    }
    lastAutoKey = key;

    const applied = await applyProfile(pid, { silent: false });
    if (!applied) renderUI();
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
            <legend><i class="fa-solid fa-plug"></i>현재 모델</legend>

            <div class="mjm-item">
              <div class="mjm-head mjm-head-row">
                <span id="mjm_current_model" class="mjm-model-title">-</span>
                <span class="mjm-head-btns">
                  <button type="button" class="mjm-reset" id="mjm_apply_icon_btn" title="연결된 탈옥 지금 덮어쓰기" aria-label="연결된 탈옥 지금 덮어쓰기">
                    <i class="fa-solid fa-play"></i>
                  </button>
                  <button type="button" class="mjm-reset" id="mjm_save_preset_now" title="현재 프롬프트를 프리셋 파일에 저장" aria-label="현재 프롬프트를 프리셋 파일에 저장">
                    <i class="fa-solid fa-floppy-disk"></i>
                  </button>
                  <button type="button" class="mjm-reset" id="mjm_undo_btn" title="마지막 덮어쓰기 직전으로 되돌리기" aria-label="마지막 덮어쓰기 직전으로 되돌리기">
                    <i class="fa-solid fa-rotate-left"></i>
                  </button>
                </span>
              </div>
              <small class="mjm-desc" id="mjm_current_meta">-</small>
              <small class="mjm-desc mjm-notice" id="mjm_not_cc_notice" hidden>Chat Completion 연결 상태에서만 동작해요.</small>
            </div>

            <div class="mjm-item">
              <div class="mjm-field">
                <div class="mjm-field-head">
                  <label class="mjm-field-name" for="mjm_current_profile_select">연결된 탈옥 방식</label>
                  <button type="button" class="mjm-reset mjm-edit-btn" id="mjm_bind_info_btn" title="설명 보기" aria-label="설명 보기" aria-expanded="false">
                    <i class="fa-solid fa-circle-info"></i>
                  </button>
                </div>
                <select id="mjm_current_profile_select" class="text_pole"></select>
              </div>
              <small class="mjm-desc" id="mjm_bind_info" hidden>선택한 탈옥 방식을 현재 모델명과 짝지어 기억해요. 모델이 바뀔 때 해당 탈옥 블록으로 교체해요.</small>

              <div class="mjm-action-row">
                <button type="button" id="mjm_capture_btn" class="mjm-btn" title="현재 프롬프트 매니저에서 탈옥 항목을 골라 새 방식으로 저장">
                  <i class="fa-solid fa-plus"></i>탈옥 방식 추가
                </button>
                <button type="button" id="mjm_apply_current" class="mjm-btn mjm-btn-accent">
                  <i class="fa-solid fa-bolt"></i>지금 덮어쓰기
                </button>
              </div>
            </div>
          </fieldset>

          <fieldset class="mjm-box">
            <legend><i class="fa-solid fa-layer-group"></i>탈옥 방식</legend>
            <div id="mjm_profiles_list"></div>
          </fieldset>

          <fieldset class="mjm-box mjm-collapsible mjm-collapsed">
            <legend class="mjm-toggle" tabindex="0" role="button" aria-expanded="false">
              <i class="fa-solid fa-link"></i>모델별 매핑<i class="fa-solid fa-chevron-right mjm-chevron"></i>
            </legend>
            <div id="mjm_model_map_list"></div>
            <small class="mjm-desc mjm-hint">Click to expand: 모델명별 탈옥 연결 목록을 보거나 수정해요.</small>
          </fieldset>

          <fieldset class="mjm-box mjm-collapsible mjm-collapsed">
            <legend class="mjm-toggle" tabindex="0" role="button" aria-expanded="false">
              <i class="fa-solid fa-sliders"></i>자동화 설정<i class="fa-solid fa-chevron-right mjm-chevron"></i>
            </legend>

            <div class="mjm-item">
              <label class="mjm-opt" for="mjm_auto_model">
                <span class="mjm-opt-title">모델 변경 시 자동 덮어쓰기</span>
                <span class="mjm-switch"><input type="checkbox" id="mjm_auto_model"><span class="mjm-slider"></span></span>
              </label>
              <small class="mjm-desc">연결된 모델이 바뀔 때 매핑된 탈옥 방식으로 프롬프트를 자동 교체해요.</small>
            </div>

            <div class="mjm-item">
              <label class="mjm-opt" for="mjm_auto_preset">
                <span class="mjm-opt-title">프리셋 변경 시에도 자동 덮어쓰기</span>
                <span class="mjm-switch"><input type="checkbox" id="mjm_auto_preset"><span class="mjm-slider"></span></span>
              </label>
              <small class="mjm-desc">다른 프리셋을 불러올 때도 현재 모델의 탈옥을 바로 덮어씌워요.</small>
            </div>

            <div class="mjm-item">
              <label class="mjm-opt" for="mjm_save_preset">
                <span class="mjm-opt-title">프리셋 파일에도 자동 저장</span>
                <span class="mjm-switch"><input type="checkbox" id="mjm_save_preset"><span class="mjm-slider"></span></span>
              </label>
              <small class="mjm-desc">덮어쓰기할 때 활성 프리셋 JSON 파일의 프롬프트도 함께 갱신해요.</small>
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

            <small class="mjm-desc mjm-hint">Click to expand: 자동 덮어쓰기와 탈옥 삽입 위치를 설정해요.</small>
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

    // Collapsible boxes
    for (const box of wrap.querySelectorAll('.mjm-collapsible')) {
        const head = box.querySelector('.mjm-toggle');
        const toggle = () => {
            const collapsed = box.classList.toggle('mjm-collapsed');
            head.setAttribute('aria-expanded', String(!collapsed));
            if (!collapsed && mapListDirty && box.querySelector('#mjm_model_map_list')) {
                const s = cfg();
                const profiles = Object.values(s.profiles).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
                renderModelMapList(wrap, s, getCurrentModel(), profiles);
            }
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggle();
        });
        box.querySelector('.mjm-hint')?.addEventListener('click', toggle);
    }

    // Info reveal button (ⓘ)
    const infoBtn = wrap.querySelector('#mjm_bind_info_btn');
    const infoTarget = wrap.querySelector('#mjm_bind_info');
    infoBtn.addEventListener('click', () => {
        const open = infoTarget.hidden;
        infoTarget.hidden = !open;
        infoBtn.setAttribute('aria-expanded', String(open));
        infoBtn.classList.toggle('mjm-active', open);
    });

    // Current model select
    wrap.querySelector('#mjm_current_profile_select').addEventListener('change', (e) => {
        const model = getCurrentModel();
        if (!model) return;
        const pid = String(e.target.value);
        const s = cfg();
        if (pid && s.profiles[pid]) {
            s.modelMap[model] = pid;
            toastr.info(`모델 연결됨: ${model} → ${s.profiles[pid].name}`);
        } else {
            delete s.modelMap[model];
            toastr.info(`모델 매핑 해제됨: ${model}`);
        }
        lastAutoKey = '';
        saveCfg();
        renderUI();
    });

    const applyCurrentMapped = () => {
        const model = getCurrentModel();
        const pid = cfg().modelMap[model];
        if (pid) applyProfile(pid);
    };
    wrap.querySelector('#mjm_apply_current').addEventListener('click', applyCurrentMapped);
    wrap.querySelector('#mjm_apply_icon_btn').addEventListener('click', applyCurrentMapped);
    wrap.querySelector('#mjm_capture_btn').addEventListener('click', () => openCapturePopup(null));
    wrap.querySelector('#mjm_undo_btn').addEventListener('click', restoreUndoSnapshot);
    wrap.querySelector('#mjm_save_preset_now').addEventListener('click', async () => {
        const ok = await saveActivePresetFile();
        if (ok) toastr.success(`프리셋 파일에 저장됨: ${getCurrentPreset()}`);
        else toastr.warning('프리셋 파일을 저장할 수 없어요.');
    });

    // Toggles & radios
    const bindToggle = (id, key) => {
        const el = wrap.querySelector(`#${id}`);
        el.addEventListener('change', () => {
            cfg()[key] = el.checked;
            saveCfg();
        });
    };
    bindToggle('mjm_auto_model', 'autoApplyOnModelChange');
    bindToggle('mjm_auto_preset', 'autoApplyOnPresetChange');
    bindToggle('mjm_save_preset', 'saveToPresetOnApply');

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

    let modelTimer = null;
    const scheduleModelChange = () => {
        clearTimeout(modelTimer);
        modelTimer = setTimeout(() => handleAutoApply('model'), 80);
    };

    const modelEvents = [
        event_types.CHATCOMPLETION_MODEL_CHANGED ?? 'chatcompletion_model_changed',
        event_types.CHATCOMPLETION_SOURCE_CHANGED ?? 'chatcompletion_source_changed',
    ];
    for (const ev of modelEvents) {
        eventSource.on(ev, scheduleModelChange);
    }

    let presetTimer = null;
    eventSource.on(event_types.OAI_PRESET_CHANGED_AFTER ?? 'oai_preset_changed_after', () => {
        lastAutoKey = '';
        clearTimeout(presetTimer);
        presetTimer = setTimeout(() => handleAutoApply('preset'), 100);
    });

    if (event_types.MAIN_API_CHANGED) {
        eventSource.on(event_types.MAIN_API_CHANGED, () => renderUI());
    }

    $(document).on('change', 'select[id^="model_"][id$="_select"], #openrouter_model_select, #chat_completion_source, #custom_model_id', scheduleModelChange);
});
