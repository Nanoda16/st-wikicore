// 酒馆主预设桥接器（只读）：读取 SillyTavern / TauriTavern 的 Chat Completion 预设提示词链，
// 过滤掉主聊天与角色卡占位符，保留系统/破限/自定义条目作为前置消息，
// 并将 ST-WikiCore 的任务指令、字段纪律与 JSON Schema 统一放入最后的 user 消息，以适配各类酒馆预设。

const SKIP_MARKER_IDENTIFIERS = new Set([
    'chatHistory',
    'dialogueExamples',
    'worldInfoBefore',
    'worldInfoAfter',
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'enhanceDefinitions',
    'charBefore',
    'charAfter'
]);

const VALID_ROLES = new Set(['system', 'user', 'assistant']);

function resolveHostContext(stContext = null) {
    if (stContext && typeof stContext === 'object') return stContext;
    if (typeof window !== 'undefined' && typeof window.SillyTavern?.getContext === 'function') {
        try {
            return window.SillyTavern.getContext();
        } catch {
            return null;
        }
    }
    return null;
}

function getOpenAiPresetManager(ctx) {
    if (!ctx || typeof ctx.getPresetManager !== 'function') return null;
    try {
        return ctx.getPresetManager('openai') || null;
    } catch {
        return null;
    }
}

function normalizePresetNames(raw) {
    if (Array.isArray(raw)) {
        return raw.map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean);
    }
    if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.preset_names)) {
            return raw.preset_names.map((x) => String(x || '').trim()).filter(Boolean);
        }
        return Object.keys(raw).filter((k) => k && k !== 'default');
    }
    return [];
}

/** 列出当前酒馆可用的 Chat Completion 预设列表与当前激活预设名。 */
export function listAvailableStPresets(stContext = null) {
    const ctx = resolveHostContext(stContext);
    if (!ctx) {
        return { available: false, activePresetName: '', presetNames: [] };
    }
    const pm = getOpenAiPresetManager(ctx);
    let activePresetName = '';
    let presetNames = [];

    if (pm) {
        try {
            if (typeof pm.getSelectedPresetName === 'function') {
                activePresetName = String(pm.getSelectedPresetName() || '').trim();
            }
        } catch { /* ignore */ }
        try {
            if (typeof pm.getAllPresets === 'function') {
                presetNames = normalizePresetNames(pm.getAllPresets());
            } else if (typeof pm.getPresetList === 'function') {
                presetNames = normalizePresetNames(pm.getPresetList());
            }
        } catch { /* ignore */ }
    }

    const activeSettings = ctx.chatCompletionSettings || ctx.oai_settings || null;
    if (!activePresetName && activeSettings?.preset_settings_openai) {
        activePresetName = String(activeSettings.preset_settings_openai).trim();
    }
    const available = Boolean(activeSettings?.prompts?.length || presetNames.length);
    return {
        available,
        activePresetName,
        presetNames: Array.from(new Set(presetNames))
    };
}

function loadPresetSource(ctx, presetName = '') {
    const wanted = String(presetName || '').trim();
    const pm = getOpenAiPresetManager(ctx);
    if (wanted && pm) {
        for (const method of ['getCompletionPresetByName', 'getPresetSettings', 'readPreset']) {
            if (typeof pm[method] === 'function') {
                try {
                    const obj = pm[method](wanted);
                    if (obj && Array.isArray(obj.prompts)) {
                        return { presetObj: obj, resolvedName: wanted };
                    }
                } catch { /* ignore */ }
            }
        }
    }
    const active = ctx?.chatCompletionSettings || ctx?.oai_settings || null;
    let resolvedName = wanted;
    if (!resolvedName && pm && typeof pm.getSelectedPresetName === 'function') {
        try {
            resolvedName = String(pm.getSelectedPresetName() || '').trim();
        } catch { /* ignore */ }
    }
    if (!resolvedName && active?.preset_settings_openai) {
        resolvedName = String(active.preset_settings_openai).trim();
    }
    return { presetObj: active, resolvedName: resolvedName || '当前激活预设' };
}

function selectPromptOrder(promptOrderList) {
    if (!Array.isArray(promptOrderList) || promptOrderList.length === 0) return null;
    // SillyTavern 约定 character_id = 100001 为全局/默认 Chat Completion 提示词顺序
    const globalOrder = promptOrderList.find((x) => Number(x?.character_id) === 100001 && Array.isArray(x?.order));
    if (globalOrder) return globalOrder.order;
    const dummyOrder = promptOrderList.find((x) => Number(x?.character_id) === 100000 && Array.isArray(x?.order));
    if (dummyOrder) return dummyOrder.order;
    for (let i = promptOrderList.length - 1; i >= 0; i--) {
        if (Array.isArray(promptOrderList[i]?.order) && promptOrderList[i].order.length > 0) {
            return promptOrderList[i].order;
        }
    }
    return null;
}

function cleanPresetEntryText(raw) {
    return String(raw || '')
        // 清理酒馆注释宏 {{// ...}}
        .replace(/\{\{\/\/[\s\S]*?\}\}/g, '')
        .trim();
}

/** 从酒馆预设提取已启用的非占位符提示词条目，保持其原有顺序与 role。 */
export function extractStPresetMessages(stContext = null, { presetName = '' } = {}) {
    const ctx = resolveHostContext(stContext);
    if (!ctx) {
        return {
            ok: false,
            reason: '未检测到酒馆上下文',
            presetName: presetName || '',
            messages: [],
            skippedCount: 0
        };
    }

    const { presetObj, resolvedName } = loadPresetSource(ctx, presetName);
    const prompts = Array.isArray(presetObj?.prompts) ? presetObj.prompts : [];
    if (prompts.length === 0) {
        return {
            ok: false,
            reason: '当前酒馆预设未包含 prompts 列表',
            presetName: resolvedName,
            messages: [],
            skippedCount: 0
        };
    }

    const promptById = new Map();
    for (const p of prompts) {
        if (p && p.identifier) {
            promptById.set(String(p.identifier), p);
        }
    }

    const orderList = selectPromptOrder(presetObj.prompt_order);
    const orderedEntries = [];
    if (orderList) {
        for (const item of orderList) {
            if (!item || item.enabled === false) continue;
            const p = promptById.get(String(item.identifier || ''));
            if (p) orderedEntries.push(p);
        }
    } else {
        for (const p of prompts) {
            if (p && p.enabled !== false) orderedEntries.push(p);
        }
    }

    const messages = [];
    let skippedCount = 0;

    for (const entry of orderedEntries) {
        const id = String(entry.identifier || '');
        if (entry.marker === true || SKIP_MARKER_IDENTIFIERS.has(id)) {
            skippedCount++;
            continue;
        }
        const content = cleanPresetEntryText(entry.content);
        if (!content) {
            skippedCount++;
            continue;
        }
        const rawRole = String(entry.role || 'system').trim().toLowerCase();
        const role = VALID_ROLES.has(rawRole) ? rawRole : 'system';
        messages.push({
            role,
            content,
            name: String(entry.name || id || role),
            identifier: id
        });
    }

    return {
        ok: messages.length > 0,
        reason: messages.length > 0 ? '' : '预设中无已启用的有效提示词条目',
        presetName: resolvedName,
        messages,
        skippedCount
    };
}

/**
 * 统一拼装写路径发往副模型的 messages：
 * - 未开启酒馆预设接入：保持原有 [system, user]（或单条 [user]）结构；
 * - 开启酒馆预设接入：前置挂载酒馆主预设提示词链，把本次要干的活、字段约束与 JSON Schema 全部放到最后一条 user 消息里。
 */
export function composeMessagesWithStPreset({
    baseSystemContent = '',
    userTaskContent = '',
    settings = null,
    stContext = null,
    stage = 'extract'
} = {}) {
    const presetCfg = settings?.prompts?.stPreset;
    const stageEnabled = Boolean(presetCfg?.enabled) && presetCfg?.applyTo?.[stage] !== false;
    const sys = String(baseSystemContent || '').trim();
    const usr = String(userTaskContent || '').trim();

    if (!stageEnabled) {
        const out = [];
        if (sys) out.push({ role: 'system', content: sys });
        out.push({ role: 'user', content: usr });
        return out;
    }

    const extracted = extractStPresetMessages(stContext, {
        presetName: presetCfg?.presetName || ''
    });

    const prefixMessages = extracted.messages.map((m) => ({
        role: m.role,
        content: m.content
    }));

    const combinedUser = [
        sys ? `【本次任务指令与输出格式契约（必须严格遵守）】\n${sys}` : '',
        usr
    ].filter(Boolean).join('\n\n---\n\n');

    return [
        ...prefixMessages,
        { role: 'user', content: combinedUser }
    ];
}
