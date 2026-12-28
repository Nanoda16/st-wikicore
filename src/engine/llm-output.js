// 公共 LLM 输出清洗与 JSON 对象抽取工具：
// 统一收口思考标签剥离、收口标签提取、Markdown 代码围栏拆解与容错 JSON 解析，
// 消除 extractor / arc-compiler / decision-router / wiki-agent / api-client 之间的正则分叉。

const STD_THINK_TAG_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi;
const EXT_THINK_TAG_RE = /<(?:think|thinking|thought|think_nya)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought|think_nya)>/gi;
const CONTENT_BLOCK_MARKER_RE = /\b(?:prohibited(?:_content)?|recitation|content_filter|content_policy_violation)\b|\bfinish_?reason["']?\s*[:=]\s*["']?safety\b/i;
const CONTENT_REFUSAL_TEXT_RE = /^\s*(?:safety|policy)\s*(?:[:：]|$)|安全审核未通过|安全策略|(?:安全|政策|审核|审查).{0,24}(?:拒答|拒绝|拦截|过滤)|(?:拒答|拒绝|无法|不能).{0,24}(?:安全|政策|审核|审查)/i;
const CHANGESET_LIST_FIELDS = ['events', 'entity_ops', 'new_entities', 'foreshadowing_ops', 'loop_audit', 'conflicts', 'active_cast', 'locations'];
const ERROR_ENVELOPE_FIELDS = new Set([
    'error', 'message', 'detail', 'description', 'code', 'type', 'status', 'refusal',
    'finish_reason', 'finishReason', 'blockReason', 'block_reason', 'promptFeedback',
    'id', 'request_id', 'requestId', 'object', 'model', 'created', 'param'
]);

const ERROR_STATUS_RE = /^(?:error|failed|blocked|rejected|refused|denied|content_filter|safety)$/i;

function isErrorStatusValue(value) {
    return typeof value === 'string' && ERROR_STATUS_RE.test(value.trim());
}

export function hasChangesetStructure(obj) {
    return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && (
        CHANGESET_LIST_FIELDS.some((key) => Array.isArray(obj[key]))
        || [obj.episode_summary, obj.batch_id, obj.story_time?.start, obj.story_time?.end].some(nonBlankString)
    ));
}

export function hasModelError(obj) {
    const error = typeof obj?.error === 'string' ? obj.error.trim() : obj?.error;
    return Boolean(error || isErrorStatusValue(obj?.status) || obj?.ok === false);
}

function nonBlankString(value) {
    return typeof value === 'string' && Boolean(value.trim());
}

function isRefusalText(value) {
    if (!nonBlankString(value)) return false;
    const text = value.replace(/["']?refusal["']?\s*:\s*null\b/gi, '');
    return CONTENT_BLOCK_MARKER_RE.test(text) || CONTENT_REFUSAL_TEXT_RE.test(text)
        || (/\b(?:safety|policy|moderation)\b/i.test(text)
            && /\b(?:blocked|refus\w*|violat\w*|can['’]t|cannot|unable|filter\w*|not allowed)\b/i.test(text));
}

const isBlockedFinish = (value) => /^(?:content_filter|safety|prohibited(?:_content)?|recitation|blocklist|spii|image_safety)$/i.test(String(value || '').trim());
const isBlockReason = (value) => nonBlankString(value) && !/^(?:unspecified|block_reason_unspecified|none)$/i.test(value.trim());
const isHardRefusalCode = (value) => /^(?:content_policy_violation|content_filter|prohibited(?:_content)?|recitation)$/i.test(String(value || '').trim());

/** 识别上游拒答正文和错误信封，保留可供排查的原始片段。 */
export function getContentRefusalError(rawText, parsed = null) {
    const text = String(rawText || '').trim();
    let blocked;
    if (parsed && typeof parsed === 'object') {
        const isErrorEnvelope = !hasChangesetStructure(parsed)
            && Object.keys(parsed).every((key) => ERROR_ENVELOPE_FIELDS.has(key));
        const isErrorStatus = isErrorStatusValue(parsed.status) || parsed.ok === false;
        const choice = parsed.choices?.[0];
        const error = parsed.error;
        blocked = [parsed.refusal, parsed.message?.refusal, choice?.message?.refusal].some(nonBlankString)
            || [parsed.promptFeedback?.blockReason, parsed.blockReason, parsed.block_reason].some(isBlockReason)
            || [parsed.finish_reason, parsed.finishReason, choice?.finish_reason, choice?.finishReason,
                parsed.candidates?.[0]?.finishReason].some(isBlockedFinish)
            || [error, error?.code, error?.type, error?.message].some(isRefusalText)
            || isHardRefusalCode(parsed.code)
            || ((isErrorStatus || isErrorEnvelope) && [parsed.code, parsed.type, parsed.message, parsed.detail, parsed.status].some(isRefusalText))
            || (isErrorEnvelope && isRefusalText(parsed.description));
    } else {
        const body = typeof parsed === 'string' ? parsed : text;
        blocked = !/^[{\[]/.test(body.trim()) && isRefusalText(body);
    }
    if (!blocked) return null;
    const sample = text.replace(/\s+/g, ' ').slice(0, 180);
    const error = new Error(`上游触发内容安全拦截。可尝试开启酒馆预设接入、调整批次跨度或更换副模型。返回片段：${sample}`);
    error.code = 'CONTENT_REFUSAL';
    return error;
}

/** 剥离模型夹带的思考链标签（支持标准 think/thinking/thought 与可选扩展标签）。 */
export function stripReasoningTags(rawText, { includeExtended = false } = {}) {
    const s = String(rawText || '').trim();
    if (!s) return '';
    const re = includeExtended ? EXT_THINK_TAG_RE : STD_THINK_TAG_RE;
    return s.replace(re, '').trim();
}

/** 提取最后一个指定收口标签（如 <wikicore_json>...</wikicore_json>），兼容末尾截断未闭合。 */
export function extractTaggedBlock(rawText, tagName = 'wikicore_json') {
    const s = String(rawText || '').trim();
    if (!s || !tagName) return s;
    const escTag = String(tagName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pairRe = new RegExp(`<${escTag}>([\\s\\S]*?)<\\/${escTag}>`, 'gi');
    const matches = Array.from(s.matchAll(pairRe));
    if (matches.length > 0) {
        return matches[matches.length - 1][1].trim();
    }
    const openToken = `<${tagName.toLowerCase()}>`;
    const openIdx = s.toLowerCase().lastIndexOf(openToken);
    if (openIdx >= 0) {
        return s.slice(openIdx + openToken.length).trim();
    }
    return s;
}

/** 剥离外层 Markdown 代码围栏（兼容截断未闭合的开头围栏）。 */
export function unwrapCodeFence(rawText, { allowMarkdown = false } = {}) {
    let s = String(rawText || '').trim();
    if (!s) return '';
    if (allowMarkdown) {
        // 正文内的围栏是内容，只有包住全文的围栏才可移除。
        const outer = s.match(/^```[^\n`]*\n([\s\S]*?)\n```$/);
        return outer && !/^```\s*$/m.test(outer[1]) ? outer[1].trim() : s;
    }
    const langPattern = '(?:json)?';
    const fenceRe = new RegExp('```' + langPattern + '\\s*([\\s\\S]*?)```', 'i');
    const fence = s.match(fenceRe);
    if (fence) {
        return fence[1].trim();
    }
    if (/^```/i.test(s)) {
        return s.replace(/^```[^\n]*\n?/i, '').replace(/\s*```$/i, '').trim();
    }
    return s;
}

/**
 * 统一提取 LLM 回复中的 JSON 对象文本切片：
 * - allowTruncated=true 时保留从第一个 `{` 到末尾的文本，供截断修复器继续抢救；
 * - allowTruncated=false 时仅提取首个 `{` 至末个 `}` 之间的完整对象片段。
 */
export function extractJsonObjectSlice(rawText, {
    tagName = 'wikicore_json',
    includeExtendedThink = true,
    allowTruncated = false
} = {}) {
    let s = String(rawText || '').trim();
    if (!s) return '';
    if (tagName) s = extractTaggedBlock(s, tagName);
    s = stripReasoningTags(s, { includeExtended: includeExtendedThink });
    s = unwrapCodeFence(s, { allowMarkdown: false });
    const first = s.indexOf('{');
    if (first < 0) return allowTruncated ? s : '';
    const last = s.lastIndexOf('}');
    if (allowTruncated) {
        return s.slice(first);
    }
    if (last <= first) return '';
    return s.slice(first, last + 1);
}

/** 容错解析 LLM 返回的单个 JSON 对象，失败返回 null（绝不抛异常）。 */
export function parseJsonObjectFromLlm(rawText, {
    tagName = 'wikicore_json',
    includeExtendedThink = true,
    fixTrailingArrayQuote = false
} = {}) {
    let slice = extractJsonObjectSlice(rawText, {
        tagName,
        includeExtendedThink,
        allowTruncated: false
    });
    if (!slice) return null;
    const parsed = tryParseModelJson(slice);
    if (parsed && typeof parsed === 'object') return parsed;
    if (!fixTrailingArrayQuote) return null;
    return tryParseModelJson(slice.replace(/\]"\s*\}/g, ']}')) ?? null;
}

// 先按标准 JSON 读取。只在失败时清理字符串外的尾逗号，不补字段或猜测内容。
export function tryParseModelJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        if (typeof text !== 'string' || !text.includes(',')) return undefined;
    }
    let start = 0;
    let clean = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted && ch === '\\') i++;
        else if (ch === '"') quoted = !quoted;
        else if (!quoted && ch === ',') {
            let end = i + 1;
            while (/\s/.test(text[end])) end++;
            if (text[end] !== '}' && text[end] !== ']') continue;
            const prefix = text.slice(start, i);
            if (!prefix.trim() || /[\[{,]\s*$/.test(prefix)) return undefined;
            clean += prefix;
            start = i + 1;
        }
    }
    if (!start) return undefined;
    try {
        return JSON.parse(clean + text.slice(start));
    } catch {
        return undefined;
    }
}
