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

export const CORE_META_PATHS = Object.freeze([
    'wiki/_meta/canon.md',
    'wiki/_meta/state.md',
    'wiki/_meta/timeline.md',
    'wiki/_meta/foreshadowing.md'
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

const CITE_TAG_RE = /\s*(cite:[^\s#]+(?:#F\d+)?)/i;
const CITE_STRIP_RE = /\s*cite:[^\s#]+(?:#F\d+)?/gi;
const WIKILINK_TEXT_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;

export function stripWikiCite(rawLine) {
    return String(rawLine || '').replace(CITE_STRIP_RE, '').trim();
}

export function extractBulletCite(rawLine) {
    const m = String(rawLine || '').match(CITE_TAG_RE);
    return m ? m[1] : '';
}

export function stripWikilinkSyntax(text) {
    return String(text || '').replace(WIKILINK_TEXT_RE, (_m, target, display) => display || target);
}

/** 提取单行条目中的所有楼层引用（兼容 [F38]、[回收于F38]、[作废于F38]、[F1-F20 归档]、(F38) 与 #F0038）。 */
export function extractBulletFloorRefs(rawLine) {
    const s = String(rawLine || '');
    const refs = [];
    for (const m of s.matchAll(/\[(?:回收于|作废于)?F(\d+)(?:-F?(\d+))?(?:\s+[^\]]*)?\]/gi)) {
        refs.push({ from: Number(m[1]), to: Number(m[2] || m[1]), isRange: Boolean(m[2]) });
    }
    for (const m of s.matchAll(/[（(]F0*(\d+)[）)]/gi)) {
        refs.push({ from: Number(m[1]), to: Number(m[1]), isRange: false });
    }
    for (const m of s.matchAll(/#F(\d+)/gi)) {
        refs.push({ from: Number(m[1]), to: Number(m[1]), isRange: false });
    }
    return refs;
}

/** 提取单行条目的主楼层号（优先行内 [Fxx] / (Fxx)，其次 cite 的 #Fxxxx）。 */
export function extractBulletFloor(rawLine, fallback = null) {
    const s = String(rawLine || '');
    const m = s.match(/\[(?:回收于|作废于)?F0*(\d+)/i)
        || s.match(/[（(]F0*(\d+)[）)]/i)
        || s.match(/#F0*(\d+)/i);
    return m ? Number(m[1]) : fallback;
}

/** 统一解析 Wiki 列表条目行的结构化元数据（ID、楼层、溯源 cite、置顶/休眠/作废标记与干净正文）。 */
export function parseWikiBullet(rawLine) {
    const raw = String(rawLine || '');
    const citeMatch = raw.match(/(cite:[^\s#]+(?:#F(\d+))?)/i);
    const cite = citeMatch ? citeMatch[1] : '';
    const citeFloor = citeMatch?.[2] ? Number(citeMatch[2]) : null;
    const bodyWithoutCite = stripWikiCite(raw);

    const idMatch = bodyWithoutCite.match(/^\[(fs-[^\]]+|lp-[^\]]+)\]/i);
    const loopId = idMatch ? idMatch[1] : '';
    const pinned = /\[置顶\]|📌/.test(bodyWithoutCite);
    const dormant = /\[休眠\]/.test(bodyWithoutCite);
    const expired = /\[已作废\]|\[作废于F\d+\]/i.test(bodyWithoutCite);

    const floorNum = citeFloor ?? extractBulletFloor(bodyWithoutCite, null);
    let displayRest = bodyWithoutCite;
    const prefixFloor = displayRest.match(/^\[F(\d+)\]\s*/i);
    if (prefixFloor) {
        displayRest = displayRest.slice(prefixFloor[0].length).trim();
    }
    const displayText = stripWikilinkSyntax(displayRest);

    const cleanBody = bodyWithoutCite
        .replace(/^\[(?:fs-[^\]]+|lp-[^\]]+|promise)\]\s*/i, '')
        .replace(/^\[(?:F\d+|回收于F\d+|作废于F\d+)\]\s*/i, '')
        .replace(/\[(?:置顶|休眠|已作废)\]\s*/g, '')
        .replace(/📌\s*/g, '')
        .trim();

    return {
        rawLine: raw,
        cite,
        loopId,
        floorNum,
        pinned,
        dormant,
        expired,
        bodyWithoutCite,
        cleanBody,
        displayText
    };
}

/** 核心 _meta 四件套标准 AST 单一事实源（同时供 0 楼建库 initializeNewVault 与合并器缺失自愈共用）。 */
export function buildCoreMetaPageAst(relPath, {
    fallbackTitle = '',
    characterName = '',
    userName = '',
    worldNotes = '',
    withInitialScene = false
} = {}) {
    if (relPath === 'wiki/_meta/canon.md') {
        const hasActors = Boolean(characterName && userName);
        const coreBody = worldNotes
            ? `- ${String(worldNotes).trim()}`
            : (hasActors
                ? `- 本局核心角色：[[${characterName}]] 与 [[${userName}]]。`
                : '- 随剧情与人物档案自动维护。');
        return {
            frontmatter: {
                title: fallbackTitle || (hasActors ? '世界观与既定铁律' : '世界观核心铁律'),
                category: '_meta',
                summary: hasActors
                    ? `${characterName} 与 ${userName} 的核心设定与不可违背事实`
                    : '本局故事的不可违背世界观与视角纪律',
                aliases: ['canon', '世界观'],
                tags: ['_meta', 'canon'],
                updated_through: 0
            },
            intro: '',
            sections: [
                { heading: '核心世界观', locked: false, content: coreBody },
                {
                    heading: '不可违背铁律',
                    locked: false,
                    content: '- 严禁让未在场角色自动获知私密事件。\n- 梦境、臆想、传言与谎言绝不作为客观事实引用。'
                }
            ]
        };
    }
    if (relPath === 'wiki/_meta/state.md') {
        const hasActors = Boolean(withInitialScene && characterName && userName);
        return {
            frontmatter: {
                title: fallbackTitle || '当前场景状态快照',
                category: '_meta',
                summary: '当前剧情时间、地点与在场人物',
                aliases: ['state', '当前状态'],
                tags: ['_meta', 'state'],
                updated_through: 0
            },
            intro: '',
            sections: [
                {
                    heading: '当前时间与地点',
                    locked: false,
                    content: withInitialScene ? '- 剧情时间：序幕开始\n- 当前地点：待定' : ''
                },
                {
                    heading: '当前在场角色',
                    locked: false,
                    content: hasActors ? `- [[${characterName}]]\n- [[${userName}]]` : ''
                },
                {
                    heading: '进行中事件',
                    locked: false,
                    content: withInitialScene ? '- 故事刚刚开启。' : ''
                }
            ]
        };
    }
    if (relPath === 'wiki/_meta/timeline.md') {
        return {
            frontmatter: {
                title: fallbackTitle || '编年史时间线',
                category: '_meta',
                summary: '按楼层与剧情时间推进的关键事件索引',
                tags: ['_meta', 'timeline'],
                updated_through: 0
            },
            intro: '',
            sections: [
                { heading: '过往回忆与前史补完', locked: false, content: '' },
                { heading: '事件年表', locked: false, content: '' }
            ]
        };
    }
    if (relPath === 'wiki/_meta/foreshadowing.md') {
        return {
            frontmatter: {
                title: fallbackTitle || '伏笔与未解悬念追踪',
                category: '_meta',
                summary: '尚未回收的伏笔与已揭晓线索',
                tags: ['_meta', 'foreshadowing'],
                updated_through: 0
            },
            intro: '',
            sections: [
                { heading: '未回收伏笔', locked: false, content: '' },
                { heading: '已回收伏笔', locked: false, content: '' }
            ]
        };
    }
    return null;
}
