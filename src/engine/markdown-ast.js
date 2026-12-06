// 人物/状态/通用词条的 Markdown <-> 结构化对象双向无损解析器（含整页与小节锁定标记）

export const CHARACTER_STANDARD_SECTIONS = Object.freeze([
    '当前状态',
    '核心设定',
    '人际关系',
    '未兑现约定',
    '已知事实',
    '认知边界',
    '秘密',
    '非事实记录',
    '过往历程'
]);

const LOCK_MARKER = '<!-- locked -->';
const LOCK_MARKER_RE = /\s*<!--\s*locked\s*-->\s*$/i;

function unquote(s) {
    const t = String(s || '').trim();
    if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
        return t.slice(1, -1);
    }
    return t;
}

function parseInlineList(val) {
    let t = String(val || '').trim();
    if (t.startsWith('[') && t.endsWith(']')) {
        t = t.slice(1, -1);
    }
    if (!t.trim()) return [];
    return t
        .split(',')
        .map((x) => unquote(x))
        .filter(Boolean);
}

function formatInlineList(arr) {
    const clean = (arr || []).map((x) => String(x).trim()).filter(Boolean);
    if (clean.length === 0) return '[]';
    const escaped = clean.map((item) => (/[,:\[\]#]/.test(item) ? JSON.stringify(item) : item));
    return `[${escaped.join(', ')}]`;
}

function formatScalar(val) {
    const s = String(val ?? '');
    if (!s) return '';
    if (/[:#\n]/.test(s) || s.startsWith('[') || s.startsWith('{') || s.startsWith('"')) {
        return JSON.stringify(s);
    }
    return s;
}

export function normalizeHeadingName(rawHeading) {
    return String(rawHeading || '').replace(LOCK_MARKER_RE, '').trim();
}

export function hasLockComment(rawHeading) {
    return LOCK_MARKER_RE.test(String(rawHeading || ''));
}

export function parsePageMarkdown(markdown, fallbackMeta = {}) {
    const text = String(markdown || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');

    const frontmatter = {
        title: fallbackMeta.title || '',
        category: fallbackMeta.category || 'general',
        summary: '',
        aliases: [],
        tags: [],
        status: '',
        tier: '', // 'core' | 'major' | 'minor'（仅人物词条使用）
        first_floor: '',
        updated_through: '',
        locked: false,
        locked_sections: [],
        sources: [],
        extra: {}
    };

    let bodyStart = 0;
    if (lines.length > 0 && lines[0].trim() === '---') {
        let closeIdx = -1;
        for (let i = 1; i < lines.length; i++) {
            const t = lines[i].trim();
            if (t === '---' || t === '...') {
                closeIdx = i;
                break;
            }
        }
        if (closeIdx > 0) {
            let currentListKey = '';
            for (let i = 1; i < closeIdx; i++) {
                const rawLine = lines[i];
                const trimmed = rawLine.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;

                if (trimmed.startsWith('- ') && currentListKey) {
                    const item = unquote(trimmed.slice(2));
                    if (item) {
                        if (currentListKey === 'aliases') frontmatter.aliases.push(item);
                        else if (currentListKey === 'tags') frontmatter.tags.push(item);
                        else if (currentListKey === 'locked_sections') frontmatter.locked_sections.push(item);
                        else if (currentListKey === 'sources') frontmatter.sources.push(item);
                    }
                    continue;
                }

                const colon = trimmed.indexOf(':');
                if (colon < 0) continue;
                const key = trimmed.slice(0, colon).trim().toLowerCase();
                const val = trimmed.slice(colon + 1).trim();
                currentListKey = key;

                if (!val) continue;
                if (key === 'title') frontmatter.title = unquote(val);
                else if (key === 'category') frontmatter.category = unquote(val);
                else if (key === 'summary' || key === 'description') frontmatter.summary = unquote(val);
                else if (key === 'status') frontmatter.status = unquote(val);
                else if (key === 'tier' || key === 'importance') frontmatter.tier = unquote(val).toLowerCase();
                else if (key === 'first_floor') frontmatter.first_floor = unquote(val);
                else if (key === 'updated_through') frontmatter.updated_through = unquote(val);
                else if (key === 'locked') frontmatter.locked = val.toLowerCase() === 'true';
                else if (key === 'aliases') frontmatter.aliases = parseInlineList(val);
                else if (key === 'tags') frontmatter.tags = parseInlineList(val);
                else if (key === 'locked_sections') frontmatter.locked_sections = parseInlineList(val);
                else if (key === 'sources') frontmatter.sources = parseInlineList(val);
                else frontmatter.extra[key] = unquote(val);
            }
            bodyStart = closeIdx + 1;
        }
    }

    const introLines = [];
    const sections = [];
    let current = null;
    let inFence = false;

    for (let i = bodyStart; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
            inFence = !inFence;
        }
        if (!inFence && /^##\s+/.test(line)) {
            if (current) {
                current.content = current._lines.join('\n').trim();
                delete current._lines;
                sections.push(current);
            }
            const rawTitle = line.replace(/^##\s+/, '').trim();
            const heading = normalizeHeadingName(rawTitle);
            const locked = hasLockComment(rawTitle) || frontmatter.locked_sections.includes(heading);
            current = {
                heading,
                locked,
                _lines: []
            };
        } else if (current) {
            current._lines.push(line);
        } else {
            introLines.push(line);
        }
    }
    if (current) {
        current.content = current._lines.join('\n').trim();
        delete current._lines;
        sections.push(current);
    }

    // 同步小节锁定集合到 frontmatter.locked_sections
    const lockedSet = new Set(frontmatter.locked_sections);
    for (const s of sections) {
        if (s.locked) lockedSet.add(s.heading);
    }
    frontmatter.locked_sections = Array.from(lockedSet);

    return {
        frontmatter,
        intro: introLines.join('\n').trim(),
        sections
    };
}

export function serializePageMarkdown(page) {
    const fm = page.frontmatter || {};
    const sections = Array.isArray(page.sections) ? page.sections : [];

    // 汇总锁定小节列表（包含 frontmatter 显式指定与各小节 locked 标记）
    const lockedSet = new Set((fm.locked_sections || []).filter(Boolean));
    for (const s of sections) {
        if (s.locked) lockedSet.add(s.heading);
        else lockedSet.delete(s.heading);
    }
    const lockedList = Array.from(lockedSet);

    const fmLines = ['---'];
    if (fm.title !== undefined && fm.title !== '') fmLines.push(`title: ${formatScalar(fm.title)}`);
    if (fm.category) fmLines.push(`category: ${formatScalar(fm.category)}`);
    if (fm.summary !== undefined) fmLines.push(`summary: ${formatScalar(fm.summary)}`);
    if (Array.isArray(fm.aliases) && fm.aliases.length > 0) fmLines.push(`aliases: ${formatInlineList(fm.aliases)}`);
    if (Array.isArray(fm.tags) && fm.tags.length > 0) fmLines.push(`tags: ${formatInlineList(fm.tags)}`);
    if (fm.status) fmLines.push(`status: ${formatScalar(fm.status)}`);
    if (fm.tier) fmLines.push(`tier: ${formatScalar(fm.tier)}`);
    if (fm.first_floor !== '' && fm.first_floor !== undefined) fmLines.push(`first_floor: ${fm.first_floor}`);
    if (fm.updated_through !== '' && fm.updated_through !== undefined) fmLines.push(`updated_through: ${fm.updated_through}`);
    if (fm.locked) fmLines.push('locked: true');
    if (lockedList.length > 0) fmLines.push(`locked_sections: ${formatInlineList(lockedList)}`);
    if (Array.isArray(fm.sources) && fm.sources.length > 0) fmLines.push(`sources: ${formatInlineList(fm.sources)}`);
    if (fm.extra && typeof fm.extra === 'object') {
        for (const [k, v] of Object.entries(fm.extra)) {
            if (v !== undefined && v !== '') fmLines.push(`${k}: ${formatScalar(v)}`);
        }
    }
    fmLines.push('---');

    const bodyParts = [];
    if (page.intro && page.intro.trim()) {
        bodyParts.push(page.intro.trim());
    }
    for (const sec of sections) {
        const headingLine = sec.locked ? `## ${sec.heading} ${LOCK_MARKER}` : `## ${sec.heading}`;
        const body = (sec.content || '').trim();
        bodyParts.push(body ? `${headingLine}\n${body}` : headingLine);
    }

    return `${fmLines.join('\n')}\n\n${bodyParts.join('\n\n')}\n`;
}

export function ensureSection(page, heading) {
    let sec = page.sections.find((s) => s.heading === heading);
    if (!sec) {
        sec = { heading, locked: false, content: '' };
        page.sections.push(sec);
    }
    return sec;
}

export function isPageLocked(page) {
    return Boolean(page?.frontmatter?.locked) || (page?.frontmatter?.locked_sections || []).includes('*');
}

export function isSectionLocked(page, heading) {
    if (isPageLocked(page)) return true;
    if ((page?.frontmatter?.locked_sections || []).includes(heading)) return true;
    const sec = page?.sections?.find((s) => s.heading === heading);
    return Boolean(sec?.locked);
}

export function setPageLocked(page, locked) {
    page.frontmatter.locked = Boolean(locked);
    return page;
}

export function setSectionLocked(page, heading, locked) {
    const sec = ensureSection(page, heading);
    sec.locked = Boolean(locked);
    const set = new Set(page.frontmatter.locked_sections || []);
    if (locked) set.add(heading);
    else set.delete(heading);
    page.frontmatter.locked_sections = Array.from(set);
    return page;
}

export function parseSectionBullets(content) {
    return String(content || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.replace(/^[-*]\s+/, '').trim());
}

export function formatSectionBullets(items) {
    return (items || [])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .map((x) => (x.startsWith('- ') ? x : `- ${x}`))
        .join('\n');
}

export function createCharacterTemplate({
    title,
    summary = '',
    aliases = [],
    tags = [],
    status = 'alive',
    tier = 'major',
    firstFloor = 1,
    updatedThrough = firstFloor,
    coreSetting = ''
}) {
    const page = {
        frontmatter: {
            title,
            category: 'character',
            summary,
            aliases,
            tags,
            status,
            tier,
            first_floor: firstFloor,
            updated_through: updatedThrough,
            locked: false,
            locked_sections: [],
            sources: [],
            extra: {}
        },
        intro: '',
        sections: CHARACTER_STANDARD_SECTIONS.map((heading) => ({
            heading,
            locked: false,
            content: heading === '核心设定' && coreSetting ? `- ${coreSetting}` : ''
        }))
    };
    return serializePageMarkdown(page);
}

export function createGenericEntityTemplate({
    title,
    category = 'lore',
    summary = '',
    aliases = [],
    tags = [],
    firstFloor = 1,
    updatedThrough = firstFloor,
    body = ''
}) {
    const page = {
        frontmatter: {
            title,
            category,
            summary,
            aliases,
            tags,
            status: '',
            first_floor: firstFloor,
            updated_through: updatedThrough,
            locked: false,
            locked_sections: [],
            sources: [],
            extra: {}
        },
        intro: '',
        sections: [
            { heading: '当前状态', locked: false, content: '' },
            { heading: '核心设定', locked: false, content: body ? `- ${body}` : '' },
            { heading: '关联事件', locked: false, content: '' }
        ]
    };
    return serializePageMarkdown(page);
}
