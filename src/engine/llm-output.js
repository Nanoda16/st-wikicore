// 公共 LLM 输出清洗与 JSON 对象抽取工具：
// 统一收口思考标签剥离、收口标签提取、Markdown 代码围栏拆解与容错 JSON 解析，
// 消除 extractor / arc-compiler / decision-router / wiki-agent / api-client 之间的正则分叉。

const STD_THINK_TAG_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi;
const EXT_THINK_TAG_RE = /<(?:think|thinking|thought|think_nya)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought|think_nya)>/gi;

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
    const langPattern = allowMarkdown ? '(?:json|markdown|md)?' : '(?:json)?';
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
    includeExtendedThink = false,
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
    includeExtendedThink = false,
    fixTrailingArrayQuote = false
} = {}) {
    let slice = extractJsonObjectSlice(rawText, {
        tagName,
        includeExtendedThink,
        allowTruncated: false
    });
    if (!slice) return null;
    if (fixTrailingArrayQuote) {
        slice = slice.replace(/\]"\s*\}/g, ']}');
    }
    try {
        const parsed = JSON.parse(slice);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}
