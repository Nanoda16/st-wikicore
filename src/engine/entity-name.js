// 实体名称字段使用裸正名/别名；正文中的 [[双链]] 则是另一种语义。
// 仅当整个名称本身是一个标准 wiki 链接时，取其目标页名，不对正文或混合标题做全局替换。
const WHOLE_WIKILINK_RE = /^\[\[([^\[\]#|\r\n]+)(?:#[^\[\]|\r\n]+)?(?:\|[^\[\]\r\n]+)?\]\]$/u;

export function normalizeEntityName(raw) {
    const text = String(raw ?? '').trim();
    const link = text.match(WHOLE_WIKILINK_RE);
    return link ? link[1].trim() : text;
}

export function normalizeEntityNames(items) {
    if (!Array.isArray(items)) return [];
    return [...new Set(items.map(normalizeEntityName).filter(Boolean))];
}
