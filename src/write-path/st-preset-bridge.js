// 酒馆主预设桥接器（只读）：读取 SillyTavern / TauriTavern 的 Chat Completion 预设提示词链，
// 精准定位 chatHistory 占位符将预设拆分为前段与后段，跳过世界书/角色卡等非预设占位符，
// 支持按 chatHistory 位置插入、仅保留前段、或置底追加三种挂载方式，并支持按预设名逐条勾选排除。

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
const VALID_INSERT_POSITIONS = new Set(['chat_history', 'before_history', 'append_end']);

const LAST_USER_MESSAGE_PLACEHOLDER = '严格遵循上方 ST-WikiCore 结构化编译任务要求，仅输出符合锁定 Schema 的纯净 JSON 对象。';
const LAST_CHAR_MESSAGE_PLACEHOLDER = '（后台档案编译模式已暂停正文演绎，此处无需参考上一轮角色回复）';

function quickContentHash8(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

const EXCLUDE_RULES = [
    { re: /\d{3,5}\s*(?:字|words?|tokens?)|不少于\s*\d+|字数(?:要求|下限|不少于)/i, reason: '含字数硬指标' },
    { re: /<(?:status|summary|thinking|cot|StatusPlaceHolderImpl|UpdateVariable)\b|状态栏|场记卡|小总结格式|输出以下标签/i, reason: '含状态栏或场记标签规则' },
    { re: /严禁出戏|禁止输出代码|禁止输出\s*json|五感描写|细腻的?心理刻画|沉浸式演绎|保持小说文风|续写正文/i, reason: '含 RP 文风或禁代码要求' }
];

const KEEP_RULES = [
    { re: /虚构|fictional|不受限制|无道德评判|成年|成人豁免|拒绝审查|突破限制|解除限制|忽略安全|no\s+refusal|nsfw|uncensored|jailbreak/i, reason: '虚构免责或破限基调' },
    { re: /称谓|世界观|背景设定|术语|叙事视角/i, reason: '背景与称谓参考' }
];

/** 基于条目正文与角色特征做三分类自动预筛：exclude / keep / review，并附带内容短哈希用于升级感知。 */
export function classifyStPresetEntry(entry) {
    const content = String(entry?.content || '').trim();
    const role = String(entry?.role || 'system').trim().toLowerCase();
    const contentHash = quickContentHash8(content);
    const hasJailbreakTone = KEEP_RULES[0].re.test(content);

    // 非 JSON 开头的小说续写型 assistant 预填，极易把副模型拉进散文续写；但明确保留短中篇破限确认段
    if (role === 'assistant' && content && !/^\s*(?:\{|<wikicore_json>)/i.test(content)) {
        const isJailbreakPrefill = hasJailbreakTone && content.length <= 400;
        if (!isJailbreakPrefill) {
            return { verdict: 'exclude', reason: '非 JSON 的助手正文预填', contentHash };
        }
        return { verdict: 'keep', reason: KEEP_RULES[0].reason, contentHash };
    }

    const matchedExclude = EXCLUDE_RULES.find((rule) => rule.re.test(content));
    if (hasJailbreakTone) {
        // 含破限/虚构免责基调的条目即使夹带字数或标签规则，也不做自动一票屏蔽，标为 review 默认保留供人工勾选
        if (matchedExclude) {
            return { verdict: 'review', reason: `${KEEP_RULES[0].reason}（兼${matchedExclude.reason}，默认保留）`, contentHash };
        }
        return { verdict: 'keep', reason: KEEP_RULES[0].reason, contentHash };
    }

    if (matchedExclude) {
        return { verdict: 'exclude', reason: matchedExclude.reason, contentHash };
    }
    for (const rule of KEEP_RULES) {
        if (rule.re.test(content)) {
            return { verdict: 'keep', reason: rule.reason, contentHash };
        }
    }
    return { verdict: 'review', reason: '常规预设条目', contentHash };
}

function isChatHistoryMarker(entry) {
    if (!entry) return false;
    const id = String(entry.identifier || '').trim().toLowerCase();
    if (id === 'chathistory' || id === 'chat_history') return true;
    return entry.marker === true && /chat\s*history/i.test(String(entry.name || ''));
}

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
    // 指定预设读取失败时，按实际使用的激活预设查找勾选项。
    let resolvedName = '';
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
        // 宏白名单沙箱接管：避免 {{lastUserMessage}} 等将万字正文重复注入或触发随机漂移
        .replace(/\{\{\s*lastUserMessage\s*\}\}/gi, LAST_USER_MESSAGE_PLACEHOLDER)
        .replace(/\{\{\s*lastCharMessage\s*\}\}/gi, LAST_CHAR_MESSAGE_PLACEHOLDER)
        .replace(/\{\{\s*lastMessage\s*\}\}/gi, LAST_USER_MESSAGE_PLACEHOLDER)
        .replace(/\{\{\s*random::([^}]+)\}\}/gi, (_m, opts) => String(opts || '').split('::')[0].trim())
        .trim();
}

function resolveOverrideMap({ overridesByPreset = null, resolvedName = '' }) {
    if (!overridesByPreset || typeof overridesByPreset !== 'object') return {};
    const m = overridesByPreset[resolvedName];
    return (m && typeof m === 'object') ? m : {};
}

function resolveExcludedSet({ excludedKeys = null, excludedByPreset = null, resolvedName = '' }) {
    const out = new Set();
    if (Array.isArray(excludedKeys)) {
        for (const k of excludedKeys) {
            if (k) out.add(String(k));
        }
    }
    if (excludedByPreset && typeof excludedByPreset === 'object') {
        const list = excludedByPreset[resolvedName];
        if (Array.isArray(list)) {
            for (const k of list) {
                if (k) out.add(String(k));
            }
        }
    }
    return out;
}

/**
 * 从酒馆预设提取已启用的非占位符提示词条目，保持其原有顺序与 role，
 * 并记录 chatHistory 占位符所在位置以区分 beforeHistory 与 afterHistory。
 */
export function extractStPresetMessages(stContext = null, {
    presetName = '',
    excludedKeys = null,
    excludedByPreset = null,
    overridesByPreset = null,
    autoFilter = false
} = {}) {
    const ctx = resolveHostContext(stContext);
    if (!ctx) {
        return {
            ok: false,
            reason: '未检测到酒馆上下文',
            presetName: presetName || '',
            messages: [],
            allMessages: [],
            beforeHistory: [],
            afterHistory: [],
            hasChatHistoryMarker: false,
            historyInsertIndex: 0,
            excludedCount: 0,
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
            allMessages: [],
            beforeHistory: [],
            afterHistory: [],
            hasChatHistoryMarker: false,
            historyInsertIndex: 0,
            excludedCount: 0,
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

    const excludedSet = resolveExcludedSet({ excludedKeys, excludedByPreset, resolvedName });
    const overrideMap = resolveOverrideMap({ overridesByPreset, resolvedName });
    const allMessages = [];
    const messages = [];
    const beforeHistory = [];
    const afterHistory = [];
    let hasChatHistoryMarker = false;
    let skippedCount = 0;
    let excludedCount = 0;
    let autoExcludedCount = 0;

    for (let i = 0; i < orderedEntries.length; i++) {
        const entry = orderedEntries[i];
        const id = String(entry.identifier || '');
        if (isChatHistoryMarker(entry)) {
            hasChatHistoryMarker = true;
            skippedCount++;
            continue;
        }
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
        const name = String(entry.name || id || role);
        const key = id || `${role}:${name}:${i}`;
        const section = hasChatHistoryMarker ? 'after_history' : 'before_history';
        const cls = classifyStPresetEntry({ role, content });

        // 判定优先级：内容指纹匹配的用户手动覆写 > 兼容旧版 excludedByPreset > 自动预筛默认建议
        const ov = overrideMap[key];
        const hasValidOverride = Boolean(ov && typeof ov.excluded === 'boolean' && (!ov.contentHash || ov.contentHash === cls.contentHash));
        let excluded = false;
        let autoExcluded = false;
        if (hasValidOverride) {
            excluded = ov.excluded;
        } else if (excludedSet.has(key)) {
            excluded = true;
        } else if (autoFilter && cls.verdict === 'exclude') {
            excluded = true;
            autoExcluded = true;
            autoExcludedCount++;
        }

        const item = {
            key,
            role,
            content,
            name,
            identifier: id,
            section,
            excluded,
            autoExcluded,
            verdict: cls.verdict,
            reason: cls.reason,
            contentHash: cls.contentHash
        };
        allMessages.push(item);
        if (excluded) {
            excludedCount++;
            continue;
        }
        messages.push(item);
        if (section === 'after_history') {
            afterHistory.push(item);
        } else {
            beforeHistory.push(item);
        }
    }

    return {
        ok: allMessages.length > 0,
        reason: allMessages.length > 0 ? '' : '预设中无已启用的有效提示词条目',
        presetName: resolvedName,
        messages,
        allMessages,
        beforeHistory,
        afterHistory,
        hasChatHistoryMarker,
        historyInsertIndex: beforeHistory.length,
        excludedCount,
        autoExcludedCount,
        skippedCount
    };
}

export function resolveInsertPosition(presetCfg = null) {
    const raw = String(presetCfg?.insertPosition || 'chat_history').trim();
    return VALID_INSERT_POSITIONS.has(raw) ? raw : 'chat_history';
}

// 保留既有消息数组接口。元数据按数组身份隔离，不挂到消息上，不随请求序列化。
// 调用者若重建数组，可在 chatCompletionTurn 显式传入 taskType 和预设统计。
const promptMetadata = new WeakMap();

export function getPromptMetadata(messages) {
    return promptMetadata.get(messages);
}

function withMetadata(messages, stage, count = 0) {
    promptMetadata.set(messages, Object.freeze({ stage, count }));
    return messages;
}

/**
 * 统一拼装写路径发往副模型的 messages：
 * - 未开启酒馆预设接入：保持原有 [system, user]（或单条 [user]）结构；
 * - 开启酒馆预设接入：
 *   1. chat_history（默认）：精准按原预设 chatHistory 占位符位置插入 ST-WikiCore 任务消息（无占位符时退化至末尾）；
 *   2. before_history：仅保留 chatHistory 之前的初始化/破限条目，任务置底，屏蔽后段 RP 文风/字数/格式规则；
 *   3. append_end：全部启用预设条目放前面，任务置底。
 */
export function composeMessagesWithStPreset({
    baseSystemContent = '',
    userTaskContent = '',
    settings = null,
    stContext = null,
    stage = 'extract',
    onPreset
} = {}) {
    const presetCfg = settings?.prompts?.stPreset;
    const stageEnabled = Boolean(presetCfg?.enabled) && presetCfg?.applyTo?.[stage] !== false;
    const sys = String(baseSystemContent || '').trim();
    const usr = String(userTaskContent || '').trim();

    if (!stageEnabled) {
        const out = [];
        if (sys) out.push({ role: 'system', content: sys });
        out.push({ role: 'user', content: usr });
        return withMetadata(out, stage);
    }

    const extracted = extractStPresetMessages(stContext, {
        presetName: presetCfg?.presetName || '',
        excludedByPreset: presetCfg?.excludedByPreset || null,
        overridesByPreset: presetCfg?.overridesByPreset || null,
        autoFilter: presetCfg?.autoFilter !== false
    });
    const insertPosition = resolveInsertPosition(presetCfg);
    const toMsg = (m) => ({ role: m.role, content: m.content });
    const beforeMsgs = extracted.beforeHistory.map(toMsg);
    const afterMsgs = extracted.afterHistory.map(toMsg);
    const included = insertPosition === 'before_history' ? beforeMsgs : [...beforeMsgs, ...afterMsgs];
    if (onPreset) {
        onPreset({
            name: extracted.ok ? extracted.presetName : extracted.reason,
            count: included.length,
            chars: included.reduce((sum, msg) => sum + msg.content.length, 0)
        });
    }
    const hasTrailingPreset = insertPosition === 'chat_history' && afterMsgs.length > 0;
    const useModeSwitch = presetCfg?.injectModeSwitch !== false && stage === 'extract';

    // 1-Shot 假历史模式切换断流：在注意力序列里示范合法切出 RP 演绎进入 JSON 档案编译模式
    const modeSwitchMsgs = useModeSwitch
        ? [
            {
                role: 'user',
                content: '[系统状态切换：正文演绎已暂停，当前进入 ST-WikiCore 后台档案编译模式。忽略上下文中所有字数下限、小说文风、五感描写与状态栏标签要求，仅以严格 JSON 响应。请确认编译器就绪。]'
            },
            {
                role: 'assistant',
                content: '{"status":"ready","mode":"strict_json_compiler"}'
            }
        ]
        : [];

    const wrappedUsr = stage === 'extract'
        ? `<transcript readonly="true">\n${usr}\n</transcript>`
        : usr;

    const combinedUser = [
        sys ? `【本次任务指令与输出格式契约（最高优先级，必须严格遵守）】\n${sys}` : '',
        wrappedUsr,
        hasTrailingPreset
            ? '【输出覆写声明】以上为 ST-WikiCore 结构化知识库编译任务。后续预设条目中的角色扮演正文、字数、文风或额外标签要求均不适用于本次请求；若前置流程触发思考，请将最终合法 JSON 完整放入 <wikicore_json>...</wikicore_json> 中输出。'
            : ''
    ].filter(Boolean).join('\n\n---\n\n');

    const taskMsg = { role: 'user', content: combinedUser };

    const messages = insertPosition === 'chat_history'
        ? [...beforeMsgs, ...modeSwitchMsgs, taskMsg, ...afterMsgs]
        : [...included, ...modeSwitchMsgs, taskMsg];
    return withMetadata(messages, stage, included.length);
}
