// 写路径 Step 2：代码级确定性合并器（🔒 小节锁铁律、witnesses 防全知推导、非事实严格隔离、自动桩页与超长折叠）

import {
    buildCoreMetaPageAst,
    createCharacterTemplate,
    createGenericEntityTemplate,
    ensureSection,
    extractBulletCite,
    extractBulletFloor,
    extractBulletOwnerFloorRefs,
    formatSectionBullets,
    isPageLocked,
    isSectionLocked,
    normalizeFrontmatterList,
    parseBulletFloorPrefix,
    parsePageMarkdown,
    parseSectionBullets,
    serializePageMarkdown,
    stripWikiCite
} from '../engine/markdown-ast.js';
import { diffFileSnapshots } from './file-diffs.js';
import { normalizePageId } from '../engine/vault-manager.js';
import { normalizeEntityName, normalizeEntityNames } from '../engine/entity-name.js';
import { parseRawSliceFloors } from '../engine/raw-slice.js';
import {
    EVENT_LINKS_PATH,
    computeEventFingerprint,
    computeLegacyEventFingerprint,
    extractEventTimeTag,
    findBulletIndexByFingerprint,
    findEventLinkByTimelineLine,
    inspectEventLinks,
    matchIndexedEventBullet,
    normalizeEventBody,
    purgeEventLinksFloorRange,
    remapEventLinksEntity,
    serializeEventLinks,
    upsertEventLink
} from '../engine/event-links.js';
import {
    CORRUPT_LEDGER_WARNING,
    LOOPS_LEDGER_PATH,
    applyLoopAuditDecisions,
    applyLoopDecay,
    closeLoopItems,
    inspectLedger,
    isSameLoopTopic,
    loadOrBootstrapLedger,
    purgeLedgerRangeInFiles,
    renameLedgerOwnerInFiles,
    serializeLedger,
    syncLedgerToMarkdownFiles,
    upsertLoopItem
} from '../engine/loop-ledger.js';
import { estimateTokens, resolveCharacterTierConfig } from '../read-path/view-renderer.js';
import { makeBatchId, padFloor, sanitizeRpMessageForCompile } from './extractor.js';

const CATEGORY_DIR = {
    character: 'wiki/characters',
    location: 'wiki/locations',
    faction: 'wiki/factions',
    item: 'wiki/items',
    lore: 'wiki/lore',
    episode: 'wiki/episodes',
    arc: 'wiki/arcs'
};

// 规范化地点粒度：将“某地点·夜间操场 / 某公寓卧室”等细分子区域归并到一级主地点，防止地点词条爆炸
const SUB_LOCATION_SUFFIX_RE = /(?:[·•/／\s-]+(?:夜间|白天|清晨|傍晚|深夜)?(?:操场|教室|走廊|楼顶|天台|门口|正门|后门|玄关|客厅|卧室|厨房|浴室|卫生间|厕所|阳台|书房|地下室|二楼|二层|一楼|一层|三楼|三层|屋顶|院子|后院|大厅|偏殿|厢房|房间|\d+年\d+班.*))$/;

function normalizeLocationName(rawName, existingLocationTitles = []) {
    let s = String(rawName || '').trim();
    if (!s) return '';
    // 1. 若与已有地点仅差标点/空格（如“青云小学 夜间操场”与“青云小学·夜间操场”），归并到已有主地点
    const compact = s.replace(/[\s·•\-/／]+/g, '');
    for (const exist of existingLocationTitles) {
        const existCompact = exist.replace(/[\s·•\-/／]+/g, '');
        if (!existCompact) continue;
        // 若当前名以已有主地点开头（如“青云小学四年2班教室”包含“青云小学”），归并到父级主地点
        if (compact === existCompact || (existCompact.length >= 3 && compact.startsWith(existCompact))) {
            return exist;
        }
    }
    // 2. 剥离尾部常见子区域后缀
    const stripped = s.replace(SUB_LOCATION_SUFFIX_RE, '').trim();
    if (stripped.length >= 3) {
        return stripped;
    }
    // 3. 处理无分隔符紧贴的细分子区域后缀（如“XX公寓卧室 / XX学校教室”）
    const tightStripped = s.replace(/(?:\d+年\d+班.*|教室|操场|卧室|厨房|客厅|玄关|浴室|走廊|卫生间)$/, '').trim();
    if (tightStripped.length >= 4) {
        return tightStripped;
    }
    return s;
}
function sanitizeFileName(name) {
    return String(name || 'unnamed')
        .trim()
        .replace(/[\\/:*?"<>|]/g, '-')
        .replace(/\s+/g, '-');
}

function buildRelPath(category, name) {
    const dir = CATEGORY_DIR[category] || 'wiki/lore';
    return `${dir}/${sanitizeFileName(name)}.md`;
}

function makeCiteTag(rawRelPath, floor) {
    if (!rawRelPath) return '';
    return floor > 0 ? ` cite:${rawRelPath}#F${padFloor(floor)}` : ` cite:${rawRelPath}`;
}

function appendUniqueBullet(sec, bulletText, alreadyRecorded = (line, text) => line === text) {
    const items = parseSectionBullets(sec.content);
    const norm = bulletText.trim();
    if (!norm) return false;
    if (items.some((line) => alreadyRecorded(line, norm))) return false;
    items.push(norm);
    sec.content = formatSectionBullets(items);
    return true;
}

function normalizeEventBulletForDedup(rawLine = '') {
    return stripWikiCite(String(rawLine || ''))
        .replace(/^[-*]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function appendEventBullet(sec, bullet) {
    const normBullet = normalizeEventBulletForDedup(bullet);
    return appendUniqueBullet(sec, bullet, (line, text) => line === text || (
        Boolean(normBullet) && normalizeEventBulletForDedup(line) === normBullet
    ));
}

/** 判定一条「未兑现约定 / 未回收伏笔 / 秘密」是否与目标核销描述指向同一事项（统一委托给待办账本同源匹配器）。 */
export function matchPromiseLine(bulletLine, queryText) {
    return isSameLoopTopic(bulletLine, queryText);
}

const STRICT_STOP_RE = /(?:今天|昨天|明天|当时|已经|正在|曾经|原来|原先|一直|还是|因为|所以|以及|关于|进行|发生|出现|自己|我们|你们|他们|她们)/g;
const STRICT_FUNC_RE = /[的了着过吗呢吧啊呀么是在有和跟把被让给这那我你他她它都还也就又才只很太几多什哪怎别向与为]/g;

function normalizeStrictSegment(text, selfNames = []) {
    let s = normalizeEventBody(text);
    const names = Array.from(new Set((selfNames || []).map((n) => String(n || '').trim()).filter((n) => n.length >= 2)))
        .sort((a, b) => b.length - a.length);
    for (const n of names) s = s.replaceAll(n, ' ');
    return s
        .replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, ' ')
        .replace(STRICT_STOP_RE, ' ')
        .replace(STRICT_FUNC_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function strictBigrams(normText) {
    const out = new Set();
    for (const run of String(normText || '').match(/[\u4e00-\u9fa5]{2,}|[a-z0-9]{2,}/g) || []) {
        if (/^[a-z0-9]+$/.test(run)) {
            out.add(run);
        } else {
            for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
        }
    }
    return out;
}

/**
 * 高置信单条条目定位器，用于事实、认知和秘密的生命周期操作：
 * 优先按稳定事件 ID 精确匹配；无 ID 时仅接受精确子串或高覆盖实词 2-gram 唯一胜出项，
 * 单条指令最多匹配 1 条，杜绝模糊关键词一次扫射整页历史。
 */
export function findBestMatchingBulletIndex(bullets = [], queryText = '', options = {}) {
    return locateMatchingBullet(bullets, queryText, options).index;
}

function locateMatchingBullet(bullets, queryText, {
    selfNames = [],
    eventIndex = null,
    relPath = '',
    eventId = '',
    allowFuzzy = true
}) {
    const none = { status: 'none', index: -1, matchType: 'none' };
    if (!Array.isArray(bullets) || bullets.length === 0) return none;

    // 1. 优先按稳定事件 ID 精确命中
    const ev = eventId && eventIndex?.events?.find((item) => item.id === eventId);
    if (eventId && !ev) return { status: 'conflict', index: -1, matchType: 'event_id' };
    if (ev) {
        const target = ev.targets?.find((t) => !relPath || t.relPath === relPath);
        const match = matchIndexedEventBullet(bullets, ev, {
            fingerprint: target?.fingerprint || ev.fingerprint,
            sourceText: queryText,
            names: selfNames,
            sameFloor: eventIndex.events.filter((item) => item.floor === ev.floor),
            floor: extractBulletFloor(queryText, 0)
        });
        return { ...match, matchType: 'event_id' };
    }

    const rawQuery = String(queryText || '').trim();
    if (!rawQuery) return none;

    // 若查询中自带显式楼层号 [Fxxx]，优先限定该楼层
    const explicitFloor = extractBulletFloor(rawQuery, 0);

    const cleanQueryBody = normalizeEventBody(rawQuery);
    const queryFp = computeEventFingerprint(cleanQueryBody);
    const compactQuery = cleanQueryBody.replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, '').toLowerCase();
    const qGrams = allowFuzzy ? strictBigrams(normalizeStrictSegment(rawQuery, selfNames)) : null;

    const scored = [];
    for (let i = 0; i < bullets.length; i++) {
        const line = bullets[i];
        if (explicitFloor > 0) {
            const lf = extractBulletFloor(line, 0);
            if (lf && lf !== explicitFloor) continue;
        }
        const lineFp = computeEventFingerprint(line);
        if (queryFp && lineFp === queryFp) {
            scored.push({ index: i, score: 100, matchType: 'exact_fp' });
            continue;
        }
        const compactLine = normalizeEventBody(line).replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, '').toLowerCase();
        // 要求有效子串长度 >= 4（避免“将棋”“学习”这种 2 字泛词扫射整页）
        if (compactQuery.length >= 4 && compactLine.includes(compactQuery)) {
            scored.push({ index: i, score: 80 + Math.min(15, compactQuery.length / 2), matchType: 'substring' });
            continue;
        }
        if (!qGrams?.size) continue;
        const lGrams = strictBigrams(normalizeStrictSegment(line, selfNames));
        if (lGrams.size === 0) continue;
        let hits = 0;
        for (const g of qGrams) if (lGrams.has(g)) hits++;
        const queryCoverage = hits / qGrams.size;
        const minHits = qGrams.size <= 2 ? qGrams.size : Math.max(3, Math.ceil(qGrams.size * 0.65));
        if (hits >= minHits && queryCoverage >= 0.65) {
            scored.push({ index: i, score: 40 + queryCoverage * 30 + Math.min(10, hits), matchType: 'fuzzy' });
        }
    }

    if (scored.length === 0) return none;
    scored.sort((a, b) => b.score - a.score);
    const [best, runnerUp] = scored;
    if (runnerUp && (best.score === 100 ? runnerUp.score === 100 : best.score - runnerUp.score < 6)) {
        return { status: 'ambiguous', index: -1, matchType: best.matchType };
    }
    return { status: 'matched', index: best.index, matchType: best.matchType };
}

function checkTransitionLocks(page, sourceSection, targetSection) {
    if (!page || isPageLocked(page)) return { locked: true, lockedSection: null };
    const lockedSection = [sourceSection, targetSection].find((heading) => isSectionLocked(page, heading));
    return lockedSection ? { locked: true, lockedSection } : null;
}

function describeTransitionLock(entry, op, { lockedSection }) {
    if (!lockedSection) return `整页已锁定，跳过指令 ${op}：${entry.name}`;
    const action = {
        reveal_secret: '秘密核销',
        evolve_secret: '秘密状态演变',
        retire_secret: '秘密状态演变',
        supersede_fact: '过时事实归档'
    }[op];
    return `小节已锁定，跳过${action} [${entry.name}##${lockedSection}]`;
}

/**
 * 将角色页「秘密」小节中匹配项核销并转入「已知事实」标注 [秘密已曝光]：
 * 同时支持写路径按关键词匹配（queryText）与编辑器按精确条目下标操作（bulletIndex）。
 */
export function revealSecretInPage(page, {
    queryText = '', bulletIndex = -1, floor = 0, cite = '', eventIndex = null, relPath = '', eventId = ''
} = {}) {
    const lock = checkTransitionLocks(page, '秘密', '已知事实');
    if (lock) return { revealedCount: 0, ...lock };
    const secretSec = page.sections.find((s) => s.heading === '秘密');
    if (!secretSec) return { revealedCount: 0, locked: false };
    const prevSecrets = parseSectionBullets(secretSec.content);
    const hitIdx = bulletIndex >= 0 ? bulletIndex : findBestMatchingBulletIndex(prevSecrets, queryText, {
        allowFuzzy: false, eventIndex, relPath, eventId
    });
    if (!Number.isInteger(hitIdx) || hitIdx < 0 || hitIdx >= prevSecrets.length) {
        return { revealedCount: 0, locked: false };
    }
    const [oldSecret] = prevSecrets.splice(hitIdx, 1);
    secretSec.content = formatSectionBullets(prevSecrets);
    const factSec = ensureSection(page, '已知事实');
    const flPrefix = floor > 0 ? `[F${floor}]` : '';
    const oldCite = extractBulletCite(oldSecret);
    const effectiveCite = cite || (oldCite ? ` ${oldCite}` : '');
    const cleanBody = stripWikiCite(oldSecret).replace(/^\[F\d+\]\s*/i, '').trim();
    appendUniqueBullet(factSec, `${flPrefix}[秘密已曝光] ${cleanBody}${effectiveCite}`);
    return { revealedCount: 1, locked: false };
}

// 生死/失踪/封印严格枚举白名单：防止副模型把长句剧情塞进 frontmatter.status 造成永久脏状态
export const VALID_ENTITY_STATUSES = new Set(['alive', 'dead', 'missing', 'sealed']);

// 批内相对楼层纠偏：副模型偶发在 f0361-0380 吐出 1/3/9（批内第几楼），若直接落盘会污染出处与排序。
// 仅当 floor 明显落在批内相对序号区间 [1..span] 且 startFloor > span 时还原为绝对楼层；
// 极端大于 maxValidFloor 的越界值保持原样，留给 rp-lint 的 FLOOR_OUT_OF_RANGE 体检拦截。
export function normalizeBatchFloor(rawFloor, floorRange = [1, 20]) {
    const start = Math.max(1, Number(floorRange?.[0]) || 1);
    const end = Math.max(start, Number(floorRange?.[1]) || start);
    const f = Math.floor(Number(rawFloor) || 0);
    if (f <= 0) return end;
    const span = end - start + 1;
    if (start > 1 && f >= 1 && f <= span && f < start) {
        return start + f - 1;
    }
    return f;
}

// 过滤无名群体或一次性路人实体（如「四年2班同学」「排队市民」「黑人安保两名」「黑发的少女」「黑猫」），避免污染人物库
const GENERIC_MOB_RE = /(?:同学|市民|群众|路人|围观者|观众|众人|成员们|安保|保安|警察|侍卫|士兵|店员|服务员|司机|医生|护士)(?:[一二三四五六七八九十两\d]+[名个人位]?)?$|^[黑红白金银蓝绿棕黄][发毛衣裙裤]的(?:少女|少年|男子|女子|女孩|男孩|女人|男人|猫|狗)$|^(?:黑猫|白猫|橘猫|流浪猫|野猫|某人|陌生人|神秘人)$/;
export function isGenericMobEntityName(name, category = 'character') {
    if (category !== 'character') return false;
    const clean = String(name || '').trim();
    if (!clean) return true;
    return GENERIC_MOB_RE.test(clean);
}

// set_state 字段名归一：把副模型自由发挥的各种英文/复合/临时键名收敛到 5 个标准槽位，
// 防止同一角色「当前状态」堆积十几个互不覆盖的僵尸键。
const STATE_FIELD_ALIASES = Object.freeze({
    status: '状态', state: '状态', current: '状态', current_status: '状态', 现状: '状态', 当前状态: '状态',
    处境: '状态', 当前行动: '状态', 去向: '状态', 精神状态: '状态', 情绪: '状态', 心理: '状态',
    联系状态: '状态', 联络记录: '状态', 认知: '状态', 关系认知: '状态', 记忆: '状态',
    身份: '状态', identity: '状态', form: '状态', 形态: '状态',
    health: '身体状况', 身体: '身体状况', 体况: '身体状况', 伤情: '身体状况', 健康: '身体状况',
    location: '所在地', 位置: '所在地', 住所: '所在地', 住处: '所在地',
    goal: '目标', 计划: '目标', 志向: '目标', 报名: '目标',
    progress: '进度', 战绩: '进度', 资产: '进度', 资产现金: '进度', 持有物: '进度', 约定: '进度'
});
export function canonicalStateField(field) {
    const raw = String(field || '状态').trim();
    const mapped = STATE_FIELD_ALIASES[raw.toLowerCase()] || STATE_FIELD_ALIASES[raw];
    if (mapped) return mapped;
    // 通用后缀归口：任何“XX进度 / XX约定”收口到「进度」，避免模型自造碎片键
    if (/进度$|约定/.test(raw)) return '进度';
    // 含斜杠或过长的临时复合键名统一收口到「状态」，防止新僵尸键蔓延
    if (raw.includes('/') || raw.length > 6) return '状态';
    return raw;
}

const NON_PERSON_CATEGORIES = new Set(['location', 'item', 'faction', 'lore']);
const MAX_NON_PERSON_FIELD_LEN = 32;
const MAX_NON_PERSON_VALUE_LEN = 500;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

const NON_PERSON_STATE_FIELD_ALIASES = Object.freeze({
    status: '状态', state: '状态', current: '状态', current_status: '状态', 现状: '状态', 当前状态: '状态',
    owner: '归属', holder: '归属', 持有者: '归属', 归属人: '归属', 所属: '归属', 拥有者: '归属', 归属: '归属',
    location: '所在地', 位置: '所在地', 所在处: '所在地', 存放处: '所在地', 所在地: '所在地',
    condition: '完好度', 完好度: '完好度'
});

function canonicalNonPersonStateField(rawField) {
    const clean = String(rawField || '').replace(/[：:\s]+$/, '').trim();
    if (!clean) return '状态';
    return NON_PERSON_STATE_FIELD_ALIASES[clean.toLowerCase()] || NON_PERSON_STATE_FIELD_ALIASES[clean] || clean;
}

function normalizeDetailCompareKey(rawText = '') {
    return stripWikiCite(String(rawText || ''))
        .replace(/^[-*]\s+/, '')
        .replace(/（F0*\d+）|\(F0*\d+\)/gi, '')
        .replace(/[\s，。；：、,.!?;:·\-—"'“”‘’「」『』（）()\[\]]+/g, '')
        .toLowerCase();
}

function parseFacetLine(rawLine = '') {
    const clean = stripWikiCite(String(rawLine || '')).replace(/^[-*]\s+/, '').trim();
    const m = clean.match(/^([^：:\n]{1,32})[：:]\s*(.+)$/);
    if (!m) return { field: '', body: clean };
    return { field: m[1].trim(), body: m[2].trim() };
}

// 非人物核心设定同维度去重：同内容忽略 cite 与标点不重复追加，旧内容是新内容子串时就地升级，不同子细节并存保留
function upsertOrDedupeCoreBullet(sec, field, valueText, cite) {
    const items = parseSectionBullets(sec.content);
    const nextLine = field ? `${field}：${valueText}${cite}` : `${valueText}${cite}`;
    const newFieldKey = field ? field.toLowerCase() : '';
    const newBodyKey = normalizeDetailCompareKey(valueText);
    if (!newBodyKey) return false;

    for (let i = 0; i < items.length; i++) {
        const parsed = parseFacetLine(items[i]);
        const oldFieldKey = parsed.field.toLowerCase();
        const oldBodyKey = normalizeDetailCompareKey(parsed.body);
        const oldWholeKey = normalizeDetailCompareKey(items[i]);
        if (field) {
            // 兼容老的无维度纯文本词条，避免迁移前重复抄写相同要点
            if (!parsed.field && oldWholeKey === newBodyKey) return false;
            if (oldFieldKey !== newFieldKey) continue;
            if (oldBodyKey === newBodyKey) return false;
            if (newBodyKey.length >= 4 && oldBodyKey.includes(newBodyKey)) return false;
            if (oldBodyKey.length >= 4 && newBodyKey.includes(oldBodyKey)) {
                items[i] = nextLine;
                sec.content = formatSectionBullets(items);
                return true;
            }
        } else if (oldWholeKey === newBodyKey || (parsed.field && oldBodyKey === newBodyKey)) {
            return false;
        }
    }

    items.push(nextLine);
    sec.content = formatSectionBullets(items);
    return true;
}

function upsertNonPersonStateBullet(sec, field, valueText, floor, cite) {
    const items = parseSectionBullets(sec.content);
    const nextLine = `${field}：${valueText}（F${floor}）${cite}`;
    const fieldPrefixCn = `${field}：`;
    const fieldPrefixEn = `${field}:`;
    const newKey = normalizeDetailCompareKey(valueText);
    const idx = items.findIndex((line) => line.startsWith(fieldPrefixCn) || line.startsWith(fieldPrefixEn));
    if (idx >= 0) {
        const oldParsed = parseFacetLine(items[idx]);
        if (normalizeDetailCompareKey(oldParsed.body) === newKey) return false;
        items[idx] = nextLine;
    } else {
        items.push(nextLine);
    }
    sec.content = formatSectionBullets(items);
    return true;
}

function escapeRegExpInline(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function upsertKeyedBullet(sec, keyPrefix, fullLine) {
    const items = parseSectionBullets(sec.content);
    const idx = items.findIndex((x) => x.startsWith(keyPrefix));
    if (idx >= 0) {
        items[idx] = fullLine;
    } else {
        items.push(fullLine);
    }
    sec.content = formatSectionBullets(items);
}

function addSourceIfMissing(page, rawRelPath) {
    if (!rawRelPath) return;
    if (!Array.isArray(page.frontmatter.sources)) page.frontmatter.sources = [];
    if (!page.frontmatter.sources.includes(rawRelPath)) {
        page.frontmatter.sources.push(rawRelPath);
    }
}

const TIMELINE_NON_TIME_TAGS = new Set(['dream', 'imagination', 'lie', 'rumor', 'flashback', '过往回忆', '秘密已曝光']);

function normalizeStoryTimeLabel(raw = '') {
    const clean = String(raw || '').trim().replace(/[\r\n\[\]]+/g, ' ').replace(/\s+/g, ' ');
    if (!clean || clean === '?' || clean === '未知' || clean === '延续前文' || clean === '同前') return '';
    return clean.slice(0, 32);
}

/** 从时间线条目提取归一化后的剧情时间坐标键（如 [F315][同步视角·第3天·夜] -> 第3天夜），用于确定性聚拢平行视角。 */
export function extractTimelineStoryTimeKey(line = '') {
    const m = parseBulletFloorPrefix(line)?.rest.match(/^\[(?!\[)([^\[\]]+)\]/);
    if (!m) return '';
    let tag = m[1].trim();
    if (!tag || TIMELINE_NON_TIME_TAGS.has(tag.toLowerCase())) return '';
    if (tag.startsWith('同步视角·') || tag.startsWith('平行视角·')) {
        tag = tag.slice(5).trim();
    } else if (tag === '同步视角' || tag === '平行视角') {
        return '';
    }
    if (!tag || tag.startsWith('过往回忆')) return '';
    return tag.replace(/[\s·•\-—/／:：,，]+/g, '').toLowerCase();
}

/**
 * 确定性时间线聚拢排序（零 token 成本）：
 * 1. 先按楼层升序保底；
 * 2. 若后楼层出现与先前事件相同剧情时间坐标的同步/平行视角条目，自动聚拢到该时间坐标首次出现的槽位，组内保持楼层升序。
 */
export function organizeTimelineBullets(bullets = []) {
    if (!Array.isArray(bullets) || bullets.length < 2) return bullets || [];
    const byFloor = bullets
        .map((b, i) => ({ b, i, k: extractBulletFloor(b, Number.MAX_SAFE_INTEGER) }))
        .sort((x, y) => (x.k - y.k) || (x.i - y.i))
        .map((d) => d.b);

    const groupsByKey = new Map();
    const orderSlots = [];
    for (const line of byFloor) {
        const key = extractTimelineStoryTimeKey(line);
        if (!key) {
            orderSlots.push({ type: 'single', line });
            continue;
        }
        if (!groupsByKey.has(key)) {
            const bucket = [line];
            groupsByKey.set(key, bucket);
            orderSlots.push({ type: 'group', key, bucket });
        } else {
            groupsByKey.get(key).push(line);
        }
    }
    const out = [];
    for (const slot of orderSlots) {
        if (slot.type === 'single') out.push(slot.line);
        else out.push(...slot.bucket);
    }
    return out;
}

export async function mergeChangeset({
    currentFiles = {},
    diffBaseFiles = currentFiles,
    changeset,
    rawRelPath = '',
    rawMarkdown = '',
    floorRange = [1, 20],
    settings,
    polishFn = null,
    recompileRange = false
}) {
    const nextFiles = { ...currentFiles };
    if (rawRelPath && rawMarkdown) {
        nextFiles[rawRelPath] = rawMarkdown;
    }

    const blacklist = new Set(
        (settings?.prompts?.blacklist || []).map((x) => normalizeEntityName(x).toLowerCase()).filter(Boolean)
    );
    const canonicalMap = new Map();
    for (const row of settings?.prompts?.canonicalAliases || []) {
        const a = normalizeEntityName(row?.alias).toLowerCase();
        const c = normalizeEntityName(row?.canonical);
        if (a && c) canonicalMap.set(a, c);
    }

    // 建现有页面索引（按 pageId 和 title / aliases 反查 relPath）
    const pageIdToPath = new Map();
    const aliasToCanonicalTitle = new Map(canonicalMap);
    const existingLocationTitles = [];
    const nonPersonCategories = new Map();
    const legacyWrappedTitlePaths = [];
    const detailCategories = new Set(['location', 'item', 'faction', 'lore']);

    for (const [relPath, md] of Object.entries(nextFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const parsed = parsePageMarkdown(md);
        const pid = normalizePageId(relPath);
        const originalTitle = parsed.frontmatter.title || pid;
        const title = normalizeEntityName(originalTitle);
        pageIdToPath.set(pid, relPath);
        // 已有旧错误页仍可写入原路径；若同时有正名页，则正名页优先，绝不自动合并/删除旧页。
        if (title && title !== originalTitle) legacyWrappedTitlePaths.push([normalizePageId(title), relPath]);
        aliasToCanonicalTitle.set(title.toLowerCase(), title);
        if (detailCategories.has(parsed.frontmatter.category)) nonPersonCategories.set(title, parsed.frontmatter.category);
        if (parsed.frontmatter.category === 'location') {
            existingLocationTitles.push(title);
        }
        for (const a of normalizeEntityNames(parsed.frontmatter.aliases)) {
            if (!aliasToCanonicalTitle.has(a.toLowerCase())) {
                aliasToCanonicalTitle.set(a.toLowerCase(), title);
            }
        }
    }
    for (const [pid, relPath] of legacyWrappedTitlePaths) {
        if (pid && !pageIdToPath.has(pid)) pageIdToPath.set(pid, relPath);
    }
    // 按长度降序优先匹配更具体的一级主地点
    existingLocationTitles.sort((a, b) => b.length - a.length);

    const resolveName = (raw, categoryHint = '') => {
        const clean = normalizeEntityName(raw);
        if (!clean) return '';
        const mapped = aliasToCanonicalTitle.get(clean.toLowerCase());
        if (mapped) return mapped;
        if (categoryHint === 'location') {
            return normalizeLocationName(clean, existingLocationTitles);
        }
        return clean;
    };

    // 内联双链与实体正名共用别名表。
    const normalizeInlineLinks = (text) => {
        const s = String(text || '');
        if (!s.includes('[[')) return s;
        return s.replace(/\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, (m, rawName, pipe) => {
            const canonical = aliasToCanonicalTitle.get(rawName.trim().toLowerCase());
            return canonical ? `[[${canonical}${pipe || ''}]]` : m;
        });
    };

    const normalizeWikiLinks = (relPath, cached, onSectionChanged) => {
        const before = nextFiles[relPath];
        if (!before.includes('[[')) return;
        const normalized = normalizeInlineLinks(before);
        if (normalized === before) return;
        const page = cached || parsePageMarkdown(before);
        if (isPageLocked(page)) return;
        page.intro = normalizeInlineLinks(page.intro);
        for (const sec of page.sections) {
            if (isSectionLocked(page, sec.heading)) continue;
            const content = normalizeInlineLinks(sec.content);
            if (content === sec.content) continue;
            onSectionChanged?.(sec.heading, sec.content);
            sec.content = content;
        }
        if (!cached) {
            nextFiles[relPath] = page.sections.some((sec) => sec.locked) ? serializePageMarkdown(page) : normalized;
        }
    };

    const registerAliases = (title, aliases) => {
        for (const alias of normalizeEntityNames(aliases)) {
            const key = alias.toLowerCase();
            if (!aliasToCanonicalTitle.has(key)) aliasToCanonicalTitle.set(key, title);
        }
    };

    const isBlacklisted = (name) => blacklist.has(normalizeEntityName(name).toLowerCase());

    const protectedLogs = [];
    const changeLog = []; // 供待审 Diff 与风险分析使用
    const parsedCache = new Map(); // relPath -> parsedPage
    const ledgerSource = inspectLedger(nextFiles[LOOPS_LEDGER_PATH]);
    const ledgerCorrupt = ledgerSource.status === 'corrupt';
    const ledger = ledgerCorrupt ? loadOrBootstrapLedger(nextFiles) : (ledgerSource.status === 'valid' ? ledgerSource.ledger : loadOrBootstrapLedger(nextFiles));
    let ledgerTouched = ledgerSource.status === 'valid';
    if (ledgerCorrupt) {
        protectedLogs.push(CORRUPT_LEDGER_WARNING);
    }

    const loadOrCreateEntity = (rawName, category = 'character', meta = {}) => {
        const name = resolveName(rawName, category);
        if (!name || isBlacklisted(name)) return null;
        const pid = normalizePageId(name);
        let relPath = pageIdToPath.get(pid);

        if (!relPath) {
            if (isGenericMobEntityName(name, category)) {
                protectedLogs.push(`跳过无名路人/群体实体自动建页：${name}`);
                return null;
            }
            relPath = buildRelPath(category, name);
            const md = category === 'character'
                ? createCharacterTemplate({
                    title: name,
                    summary: meta.summary || `${name} 档案`,
                    aliases: normalizeEntityNames(meta.aliases).filter((alias) => alias !== name),
                    status: 'alive',
                    firstFloor: meta.first_floor || floorRange[0],
                    updatedThrough: floorRange[1]
                })
                : createGenericEntityTemplate({
                    title: name,
                    category,
                    summary: meta.summary || `${name} 词条`,
                    aliases: normalizeEntityNames(meta.aliases).filter((alias) => alias !== name),
                    firstFloor: meta.first_floor || floorRange[0],
                    updatedThrough: floorRange[1]
                });
            nextFiles[relPath] = md;
            pageIdToPath.set(pid, relPath);
            aliasToCanonicalTitle.set(name.toLowerCase(), name);
            registerAliases(name, meta.aliases || []);
            if (detailCategories.has(category)) nonPersonCategories.set(name, category);
            changeLog.push({ type: 'create_entity', entity: name, relPath, category });
        }

        if (!parsedCache.has(relPath)) {
            parsedCache.set(relPath, parsePageMarkdown(nextFiles[relPath], { title: name, category }));
        }
        return { name, pid, relPath, page: parsedCache.get(relPath) };
    };

    const hasExistingWikiPages = Object.keys(nextFiles).some((p) => p.startsWith('wiki/'));
    const loadExistingMeta = (relPath, fallbackTitle, { autoHeal = true } = {}) => {
        if (!nextFiles[relPath]) {
            // 若存档已有其他词条却意外缺失核心 _meta 元文件（例如外部整理导入误删），自动按共享标准模板自愈补建
            if (!autoHeal || !hasExistingWikiPages) return null;
            const tpl = buildCoreMetaPageAst(relPath, { fallbackTitle });
            if (!tpl) return null;
            parsedCache.set(relPath, tpl);
            return tpl;
        }
        if (!parsedCache.has(relPath)) {
            parsedCache.set(relPath, parsePageMarkdown(nextFiles[relPath], { title: fallbackTitle, category: '_meta' }));
        }
        return parsedCache.get(relPath);
    };
    // 老档缺失 canon.md 时静默自愈补建一份基础常驻铁律，避免 L0 常驻快照长期为 0 token
    if (hasExistingWikiPages && !nextFiles['wiki/_meta/canon.md']) {
        loadExistingMeta('wiki/_meta/canon.md', '世界观核心铁律', { autoHeal: true });
    }

    // 1. 处理 new_entities（跳过黑名单，地点自动做一级主地点粒度收敛，已存在则合并别名）
    for (const ne of changeset.new_entities || []) {
        const canonical = resolveName(ne.name, ne.category);
        if (!canonical || isBlacklisted(canonical)) continue;
        const entry = loadOrCreateEntity(canonical, ne.category, ne);
        if (!entry) continue;
        if (ne.category === 'location' && !existingLocationTitles.includes(entry.name)) {
            existingLocationTitles.push(entry.name);
        }
        if (isPageLocked(entry.page)) {
            protectedLogs.push(`整页已锁定，跳过新实体元数据合并：${entry.name}`);
            continue;
        }
        const aliases = normalizeEntityNames([...entry.page.frontmatter.aliases, ne.name, ...(ne.aliases || [])]);
        entry.page.frontmatter.aliases = Array.from(new Set(aliases.filter((alias) => alias !== entry.name)));
        registerAliases(entry.name, entry.page.frontmatter.aliases);
        if (!entry.page.frontmatter.summary && ne.summary) {
            entry.page.frontmatter.summary = ne.summary;
        }
        addSourceIfMissing(entry.page, rawRelPath);
    }

    // 2. 处理 events —— 核心代码级防全知推导、真实性/时间性正交分流 & 轻量事件身份索引建档
    const linkInspect = inspectEventLinks(nextFiles[EVENT_LINKS_PATH]);
    const eventLinksWritable = linkInspect.status !== 'corrupt';
    const eventIndex = eventLinksWritable ? linkInspect.index : null;
    if (!eventLinksWritable) {
        protectedLogs.push(`事件索引 ${EVENT_LINKS_PATH} 已损坏，已跳过覆盖以保护原数据`);
    }
    let eventLinksTouched = false;

    // 先正名存量事实，再建立本批事件身份；重试时可以命中同一个事实和 ID。
    const targetPaths = new Set(eventIndex?.events.flatMap((ev) => ev.targets.map((t) => t.relPath)));
    const refreshedTargets = new Map();
    const targetKey = (relPath, section, floor, fingerprint) => JSON.stringify([relPath, section, floor, fingerprint]);
    for (const relPath of Object.keys(nextFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        normalizeWikiLinks(relPath, parsedCache.get(relPath), targetPaths.has(relPath) ? (section, before) => {
            for (const bullet of parseSectionBullets(before)) {
                const floor = extractBulletFloor(bullet, 0);
                const normalized = normalizeInlineLinks(bullet);
                const fp = computeEventFingerprint(normalized);
                for (const previous of new Set([computeEventFingerprint(bullet), computeLegacyEventFingerprint(bullet)])) {
                    const key = targetKey(relPath, section, floor, previous);
                    refreshedTargets.set(key, refreshedTargets.has(key) ? '' : normalized === bullet ? previous : fp);
                }
            }
        } : undefined);
    }
    for (const ev of eventIndex?.events || []) {
        const previousFp = ev.fingerprint;
        const summary = normalizeInlineLinks(ev.summary);
        if (summary !== ev.summary) {
            ev.summary = summary;
            ev.fingerprint = computeEventFingerprint(summary);
            eventLinksTouched = true;
        }
        for (const field of ['actors', 'witnesses']) {
            const names = [...new Set(ev[field].map((name) => resolveName(name)))];
            if (names.length !== ev[field].length || names.some((name, i) => name !== ev[field][i])) {
                ev[field] = names;
                eventLinksTouched = true;
            }
        }
        for (const target of ev.targets) {
            let fp = refreshedTargets.get(targetKey(target.relPath, target.section, ev.floor, target.fingerprint));
            if (fp === undefined && target.fingerprint === previousFp && ev.fingerprint !== previousFp) {
                // 兼容已经正名 Markdown、索引仍保留旧指纹的历史写入。
                const page = parsedCache.get(target.relPath) || nextFiles[target.relPath];
                if (findBulletIndexByFingerprint(page, target.section, ev.fingerprint, ev.floor, ev.summary) >= 0) {
                    fp = ev.fingerprint;
                }
            }
            if (fp && fp !== target.fingerprint) {
                target.fingerprint = fp;
                eventLinksTouched = true;
            }
        }
    }

    const timelineLines = [];
    const flashbackTimelineLines = [];
    const normalizedEvents = [];
    const batchDefaultTime = normalizeStoryTimeLabel(changeset.story_time?.start || changeset.story_time?.end || '');
    // 预统计同楼层同正文下是否出现多个不同剧情时间，用于人物页事实保留时间标签避免合并冲突
    const storyTimesByFloorFp = new Map();
    for (const ev of changeset.events || []) {
        const fl = normalizeBatchFloor(ev.floor, floorRange);
        let reality = String(ev.reality || 'fact').trim().toLowerCase();
        let temporal = String(ev.temporal || 'present').trim().toLowerCase();
        if (reality === 'flashback') { reality = 'fact'; temporal = 'flashback'; }
        if (reality !== 'fact' || temporal === 'flashback') continue;
        const summaryNorm = normalizeInlineLinks(String(ev.summary || ''));
        const fp = computeEventFingerprint(summaryNorm);
        const evTime = normalizeStoryTimeLabel(ev.story_time || ev.storyTime || '') || (temporal === 'present' ? batchDefaultTime : '');
        if (!fp || !evTime) continue;
        const key = `${fl}:${fp}`;
        if (!storyTimesByFloorFp.has(key)) storyTimesByFloorFp.set(key, new Set());
        storyTimesByFloorFp.get(key).add(evTime);
    }
    for (const ev of eventIndex?.events || []) {
        if (ev.reality !== 'fact' || ev.temporal === 'flashback' || !ev.storyTime || !ev.fingerprint) continue;
        const key = `${ev.floor}:${ev.fingerprint}`;
        if (storyTimesByFloorFp.has(key)) storyTimesByFloorFp.get(key).add(ev.storyTime);
    }
    for (const ev of changeset.events || []) {
        const fl = normalizeBatchFloor(ev.floor, floorRange);
        const cite = makeCiteTag(rawRelPath, fl);
        const witnesses = Array.from(new Set((ev.witnesses || []).map(resolveName).filter((n) => n && !isBlacklisted(n))));
        const actors = Array.from(new Set((ev.actors || []).map(resolveName).filter((n) => n && !isBlacklisted(n))));
        let reality = String(ev.reality || 'fact').trim().toLowerCase();
        let temporal = String(ev.temporal || 'present').trim().toLowerCase();
        if (reality === 'flashback') {
            reality = 'fact';
            temporal = 'flashback';
        }
        const evStoryTime = normalizeStoryTimeLabel(ev.story_time || ev.storyTime || '');
        const effectiveStoryTime = evStoryTime || (temporal === 'present' ? batchDefaultTime : '');
        const summaryStr = normalizeInlineLinks(ev.summary);
        normalizedEvents.push({ ...ev, summary: summaryStr, floor: fl, reality, temporal, story_time: effectiveStoryTime, actors, witnesses });
        const actorSet = new Set(actors);
        const evTargets = [];

        if (reality === 'fact' && temporal === 'flashback') {
            // 真实发生过的过往回忆/前史：不混入梦境/谎言非事实区，也不污染当下主时间线，
            // 写入相关角色「过往历程」与 timeline.md 的「过往回忆与前史补完」独立分区。
            const fbTag = evStoryTime ? `[过往回忆·${evStoryTime}]` : '[过往回忆]';
            const fbLine = `[F${fl}]${fbTag} ${summaryStr}${cite}`;
            const targetNames = actors.length > 0 ? actors : witnesses;
            for (const tName of targetNames) {
                const entry = loadOrCreateEntity(tName, 'character', { first_floor: fl });
                if (!entry) continue;
                if (isSectionLocked(entry.page, '过往历程')) {
                    protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##过往历程]：F${fl}`);
                    continue;
                }
                const sec = ensureSection(entry.page, '过往历程');
                appendEventBullet(sec, fbLine);
                evTargets.push({ relPath: entry.relPath, section: '过往历程', fingerprint: computeEventFingerprint(fbLine) });
                entry.page.frontmatter.updated_through = Math.max(Number(entry.page.frontmatter.updated_through || 0), fl);
                addSourceIfMissing(entry.page, rawRelPath);
            }
            flashbackTimelineLines.push(fbLine);
        } else if (reality === 'fact') {
            // 客观事件的直接当事人和现场见证人都是可知来源。批末在场名单不参与这里的判断。
            const recipients = new Set([...actors, ...witnesses]);
            const filterBystanders = witnesses.length >= 3 && actors.length > 0;
            const parallelPrefix = temporal === 'parallel'
                ? (effectiveStoryTime ? `[同步视角·${effectiveStoryTime}] ` : '[同步视角] ')
                : '';
            const timelineTimeTag = temporal === 'parallel'
                ? (effectiveStoryTime ? `[同步视角·${effectiveStoryTime}]` : '[同步视角]')
                : (effectiveStoryTime ? `[${effectiveStoryTime}]` : '');
            const evFp = computeEventFingerprint(summaryStr);
            const hasMultiTimeOnFloor = Boolean(effectiveStoryTime && evFp && (storyTimesByFloorFp.get(`${fl}:${evFp}`)?.size || 0) > 1);
            // 显式指定事件时间坐标（或同楼层同正文存在多时间事件）时，人物页事实直接保留 [时间] 标签，保证同批、分批与并发合并全链路一致
            const factTimeTag = temporal !== 'parallel' && (evStoryTime || (hasMultiTimeOnFloor ? effectiveStoryTime : ''))
                ? `[${evStoryTime || effectiveStoryTime}]`
                : '';
            const factLine = factTimeTag
                ? `[F${fl}]${factTimeTag} ${summaryStr}${cite}`
                : `[F${fl}] ${parallelPrefix}${summaryStr}${cite}`;
            for (const wName of recipients) {
                if (filterBystanders && !actorSet.has(wName)) {
                    const pid = normalizePageId(wName);
                    const rp = pageIdToPath.get(pid);
                    const page = parsedCache.get(rp) || (nextFiles[rp] && parsePageMarkdown(nextFiles[rp]));
                    const existAliases = normalizeFrontmatterList(page?.frontmatter.aliases);
                    const mentioned = summaryStr.includes(wName) || existAliases.some((alias) => summaryStr.includes(alias));
                    if (!mentioned) continue;
                }
                const entry = loadOrCreateEntity(wName, 'character', { first_floor: fl });
                if (!entry) continue;
                if (isSectionLocked(entry.page, '已知事实')) {
                    protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##已知事实]：F${fl}`);
                    continue;
                }
                const sec = ensureSection(entry.page, '已知事实');
                // 兼容历史无时间标签事实：若人物页该楼层存在同正文无时间标签旧事实且在事件索引中唯一对应另一时间，原地补标避免失配
                if (factTimeTag && eventIndex) {
                    const bullets = parseSectionBullets(sec.content);
                    const untaggedIdx = bullets.findIndex((b) => extractBulletFloor(b, 0) === fl
                        && !extractEventTimeTag(b)
                        && computeEventFingerprint(b) === evFp);
                    if (untaggedIdx >= 0) {
                        const existingDated = eventIndex.events.filter((e) => e.floor === fl
                            && e.fingerprint === evFp
                            && e.storyTime
                            && e.storyTime !== (evStoryTime || effectiveStoryTime)
                            && e.targets.some((t) => t.relPath === entry.relPath));
                        if (existingDated.length === 1) {
                            bullets[untaggedIdx] = bullets[untaggedIdx].replace(/^(\[F0*\d+\])\s+/, `$1[${existingDated[0].storyTime}] `);
                            sec.content = formatSectionBullets(bullets);
                        }
                    }
                }
                appendEventBullet(sec, factLine);
                evTargets.push({ relPath: entry.relPath, section: '已知事实', fingerprint: computeEventFingerprint(factLine) });
                entry.page.frontmatter.updated_through = Math.max(Number(entry.page.frontmatter.updated_through || 0), fl);
                addSourceIfMissing(entry.page, rawRelPath);
            }
            timelineLines.push(`[F${fl}]${timelineTimeTag} ${summaryStr}${cite}`);
        } else {
            // dream / imagination / lie / rumor 强制隔离至「## 非事实记录」，绝不混入事实区！
            const targetNames = actors.length > 0 ? actors : witnesses;
            const nonFactLine = `[F${fl}][${reality}] ${summaryStr}${cite}`;
            for (const tName of targetNames) {
                const entry = loadOrCreateEntity(tName, 'character', { first_floor: fl });
                if (!entry) continue;
                if (isSectionLocked(entry.page, '非事实记录')) {
                    protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##非事实记录]：F${fl}`);
                    continue;
                }
                const sec = ensureSection(entry.page, '非事实记录');
                appendUniqueBullet(sec, nonFactLine);
                evTargets.push({ relPath: entry.relPath, section: '非事实记录', fingerprint: computeEventFingerprint(nonFactLine) });
                entry.page.frontmatter.updated_through = Math.max(Number(entry.page.frontmatter.updated_through || 0), fl);
                addSourceIfMissing(entry.page, rawRelPath);
            }
        }
        if (eventLinksWritable && eventIndex && summaryStr.trim()) {
            const linked = upsertEventLink(eventIndex, {
                floor: fl,
                reality,
                temporal,
                storyTime: effectiveStoryTime,
                summary: summaryStr,
                actors,
                witnesses,
                targets: evTargets
            });
            if (linked) eventLinksTouched = true;
        }
    }

    // 3. 处理 entity_ops（精准定位到指定小节并受 🔒 锁保护）
    const riskSignals = [];
    const isValidOpScalar = (v) => (typeof v === 'string' && v.trim().length > 0) || (typeof v === 'number' && Number.isFinite(v));
    const isValidOptScalar = (v) => v === undefined || v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
    // 非人物细节归属提示使用与抽取提示词同源的清洗正文，不再拿未清洗 rawMarkdown 做逐字连续子串拒写。
    const rangeStart = Math.max(1, Number(floorRange?.[0]) || 1);
    const rangeEnd = Math.max(rangeStart, Number(floorRange?.[1]) || rangeStart);
    const stripTags = settings?.prompts?.stripTags;
    let floorBodies;
    const getCleanedFloorBody = (floor) => {
        if (!floorBodies) {
            floorBodies = new Map();
            if (rawMarkdown) {
                for (const [fl, block] of parseRawSliceFloors(rawMarkdown, rawRelPath)) {
                    const cleaned = sanitizeRpMessageForCompile(block.body, { stripTags }).replace(/\s+/g, ' ').trim();
                    floorBodies.set(fl, cleaned);
                }
            }
        }
        return floorBodies.get(floor) || '';
    };
    // 局部共现仅记诊断日志，不构成冲突或待审理由，绝不因标签或凝练改写拦截拒写。
    const detailCandidates = new Map(nonPersonCategories);
    for (const op of changeset.entity_ops || []) {
        const title = resolveName(op.entity, op.category);
        if (title && detailCategories.has(op.category) && !detailCandidates.has(title)) {
            detailCandidates.set(title, op.category);
        }
    }
    const detailNamesByTitle = new Map();
    for (const title of detailCandidates.keys()) detailNamesByTitle.set(title, new Set([title.toLowerCase()]));
    for (const [alias, title] of aliasToCanonicalTitle) {
        if (alias.length >= 2 && detailNamesByTitle.has(title)) detailNamesByTitle.get(title).add(alias.toLowerCase());
    }
    const containsDetailName = (body, names = []) => [...names].some((name) => {
        if (name.length < 2) return false;
        // 短拉丁别名须有词边界；中文等维持普通子串，结果只用于提示。
        if (/^[a-z0-9]+$/i.test(name)) {
            return new RegExp('(?:^|[^a-z0-9])' + escapeRegExpInline(name) + '(?:$|[^a-z0-9])', 'i').test(body);
        }
        return body.includes(name);
    });
    const inspectDetailAttribution = (entry, op, fieldLabel, valueText, fl) => {
        const category = entry.page.frontmatter.category || op.category;
        if (!detailCategories.has(category)) return;
        const body = getCleanedFloorBody(fl).toLowerCase();
        if (!body) return;
        const titleNames = new Set(detailNamesByTitle.get(entry.name) || [entry.name.toLowerCase()]);
        titleNames.add(String(op.entity || '').trim().toLowerCase());
        const quote = String(valueText || '').toLowerCase();
        if (containsDetailName(quote, titleNames)) return;
        const localContexts = [];
        if (quote.length >= 2) {
            for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + Math.max(1, quote.length))) {
                localContexts.push(body.slice(Math.max(0, at - 100), Math.min(body.length, at + quote.length + 100)));
            }
        }
        // 要点提取为凝练改写时未必是连续子串，退回同楼清洗正文做竞争实体诊断。
        const contexts = localContexts.length > 0 ? localContexts : [body];
        const competingNames = (ctxs) => [...detailCandidates].filter(([title, cat]) => title !== entry.name && cat === category &&
            ctxs.some((context) => containsDetailName(context, detailNamesByTitle.get(title))))
            .map(([title]) => title).slice(0, 3);
        const namedInQuote = competingNames([quote]);
        const localTargetMention = contexts.some((context) => containsDetailName(context, titleNames));
        const rivals = namedInQuote.length > 0 ? namedInQuote : localTargetMention ? [] : competingNames(contexts);
        if (rivals.length > 0) {
            const where = namedInQuote.length > 0 ? '条目直接提及' : (localContexts.length > 0 ? '引文附近提及' : '同楼提及');
            protectedLogs.push(`非人物细节归属提示（仅日志）：${entry.name}（F${fl}，${fieldLabel}）${where}其他同类实体：${rivals.join('、')}；共现不足以判定归属。`);
        } else if (!containsDetailName(body, titleNames)) {
            protectedLogs.push(`非人物细节归属提示：${entry.name}（F${fl}，${fieldLabel}）本楼未直接检测到实体名称；可能承接前文，请结合语境核对。`);
        }
    };
    for (const op of changeset.entity_ops || []) {
        if ((op.op === 'set_state' || op.op === 'set_status' || op.op === 'set_core') && !isValidOpScalar(op.value)) continue;
        if (op.op === 'set_state' && !isValidOptScalar(op.field)) continue;
        if (op.op === 'set_core' && !isValidOptScalar(op.field)) continue;
        if (op.op === 'set_relation' && (!isValidOpScalar(op.target) || !isValidOpScalar(op.value))) continue;
        const canonical = resolveName(op.entity, op.category || '');
        if (!canonical || isBlacklisted(canonical)) continue;
        const existingNonPersonCat = nonPersonCategories.get(canonical) || '';
        const opCat = NON_PERSON_CATEGORIES.has(op.category) ? op.category : (existingNonPersonCat || op.category || 'character');
        const isNonPersonDetailOp = NON_PERSON_CATEGORIES.has(opCat) && (op.op === 'set_core' || op.op === 'set_state');

        let cleanNonPersonField = '';
        let cleanNonPersonValue = '';
        if (isNonPersonDetailOp) {
            const opFloor = Number(op.floor);
            if (!Number.isInteger(opFloor) || opFloor < rangeStart || opFloor > rangeEnd) {
                protectedLogs.push(`未写入越界楼层的非人物细节：${op.entity}（F${op.floor}，本批区间 F${rangeStart}-F${rangeEnd}）`);
                continue;
            }
            const rawField = typeof op.field === 'string' ? op.field.trim() : '';
            if (/[\r\n]/.test(rawField) || CONTROL_CHAR_RE.test(rawField) || rawField.length > MAX_NON_PERSON_FIELD_LEN) {
                protectedLogs.push(`未写入非法或过长维度的非人物细节：${op.entity}（F${opFloor}）`);
                continue;
            }
            cleanNonPersonField = op.op === 'set_state'
                ? canonicalNonPersonStateField(rawField)
                : rawField.replace(/[：:\s]+$/, '').trim();
            cleanNonPersonValue = String(op.value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
            if (!cleanNonPersonValue || CONTROL_CHAR_RE.test(cleanNonPersonValue) || cleanNonPersonValue.length > MAX_NON_PERSON_VALUE_LEN) {
                protectedLogs.push(`未写入为空或过长的非人物细节：${op.entity}（F${opFloor}，${cleanNonPersonValue.length} 字）`);
                continue;
            }
        }

        const entry = loadOrCreateEntity(canonical, opCat, { first_floor: op.floor || rangeEnd });
        if (!entry) continue;
        const fl = isNonPersonDetailOp ? Number(op.floor) : normalizeBatchFloor(op.floor, floorRange);
        const cite = makeCiteTag(rawRelPath, fl);
        const isEntryNonPerson = NON_PERSON_CATEGORIES.has(entry.page.frontmatter.category || opCat);

        if (isPageLocked(entry.page)) {
            protectedLogs.push(`整页已锁定，跳过指令 ${op.op}：${entry.name}`);
            continue;
        }

        // 区间重编加固：状态类、未兑现约定、认知/秘密生命周期指令写的是「那个时点」的值，绝不能覆盖最新进度
        if (recompileRange && (
            op.op === 'set_status' || op.op === 'set_state' || op.op === 'set_relation'
            || op.op === 'add_promise' || op.op === 'resolve_promise' || op.op === 'reveal_secret'
            || op.op === 'update_hearsay' || op.op === 'retire_hearsay'
            || op.op === 'evolve_secret' || op.op === 'retire_secret'
        )) {
            protectedLogs.push(`区间重编跳过状态类指令 ${op.op}：${entry.name}（当前状态以最新进度为准，不被旧区间回滚）`);
            continue;
        }

        if (op.op === 'set_status') {
            const oldStatus = entry.page.frontmatter.status || 'alive';
            const newStatus = op.value.toLowerCase();
            if (!VALID_ENTITY_STATUSES.has(newStatus)) {
                // 副模型常把常规状态误填为 set_status：静默自动转写入「当前状态」槽位，不刷屏且不污染生死枚举
                if (!isSectionLocked(entry.page, '当前状态')) {
                    const sec = ensureSection(entry.page, '当前状态');
                    upsertKeyedBullet(sec, '状态：', `状态：${op.value}（F${fl}）${cite}`);
                }
            } else if (oldStatus !== newStatus) {
                entry.page.frontmatter.status = newStatus;
                changeLog.push({ type: 'status_change', entity: entry.name, oldStatus, newStatus, floor: fl });
                if (newStatus === 'dead' || newStatus === 'missing') {
                    riskSignals.push({
                        kind: 'deathOrMissing',
                        entity: entry.name,
                        detail: `${entry.name} 状态变更为 ${newStatus}（原：${oldStatus}）`
                    });
                }
            }
        } else if (op.op === 'set_state') {
            if (isSectionLocked(entry.page, '当前状态')) {
                protectedLogs.push(`小节已锁定，跳过更新 [${entry.name}##当前状态]`);
                continue;
            }
            const sec = ensureSection(entry.page, '当前状态');
            if (isEntryNonPerson && isNonPersonDetailOp) {
                const updated = upsertNonPersonStateBullet(sec, cleanNonPersonField, cleanNonPersonValue, fl, cite);
                if (updated) inspectDetailAttribution(entry, op, cleanNonPersonField, cleanNonPersonValue, fl);
            } else {
                const field = canonicalStateField(op.field);
                upsertKeyedBullet(sec, `${field}：`, `${field}：${op.value}（F${fl}）${cite}`);
            }
        } else if (op.op === 'set_core') {
            if (isSectionLocked(entry.page, '核心设定')) {
                protectedLogs.push(`小节已锁定，跳过更新 [${entry.name}##核心设定]`);
                continue;
            }
            const sec = ensureSection(entry.page, '核心设定');
            if (isEntryNonPerson && isNonPersonDetailOp) {
                const appended = upsertOrDedupeCoreBullet(sec, cleanNonPersonField, cleanNonPersonValue, cite);
                if (appended) inspectDetailAttribution(entry, op, cleanNonPersonField || '细节', cleanNonPersonValue, fl);
            } else {
                appendUniqueBullet(sec, `${op.value}${cite}`);
            }
        } else if (op.op === 'set_relation') {
            if (isSectionLocked(entry.page, '人际关系')) {
                protectedLogs.push(`小节已锁定，跳过更新 [${entry.name}##人际关系]`);
                continue;
            }
            const target = resolveName(op.target);
            if (!target) continue;
            const sec = ensureSection(entry.page, '人际关系');
            const prevItems = parseSectionBullets(sec.content);
            const prefix = `[[${target}]]：`;
            const oldLine = prevItems.find((x) => x.startsWith(prefix)) || '';
            upsertKeyedBullet(sec, prefix, `${prefix}${op.value}（F${fl}）${cite}`);
            // 检测敌友反转风险
            const wasHostile = /敌|仇|杀|恨|背叛/.test(oldLine);
            const wasFriendly = /盟|友|爱|信任|亲密|师/.test(oldLine);
            const nowHostile = /敌|仇|杀|恨|背叛|决裂/.test(op.value);
            const nowFriendly = /盟|友|爱|信任|亲密|和解/.test(op.value);
            if ((wasFriendly && nowHostile) || (wasHostile && nowFriendly)) {
                riskSignals.push({
                    kind: 'relationFlip',
                    entity: entry.name,
                    detail: `${entry.name} 与 ${target} 关系发生反转：${op.value}`
                });
            }
        } else if (op.op === 'add_hearsay') {
            if (isSectionLocked(entry.page, '认知边界')) {
                protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##认知边界]`);
                continue;
            }
            const sec = ensureSection(entry.page, '认知边界');
            const fromWho = op.from ? resolveName(op.from) : '未知来源';
            appendUniqueBullet(sec, `[F${fl}][转述自:${fromWho}] ${op.value}${cite}`);
        } else if (op.op === 'update_hearsay' || op.op === 'retire_hearsay') {
            if (isSectionLocked(entry.page, '认知边界')) {
                protectedLogs.push(`小节已锁定，跳过认知生命周期更新 [${entry.name}##认知边界]`);
                continue;
            }
            const sec = ensureSection(entry.page, '认知边界');
            const prevItems = parseSectionBullets(sec.content);
            const selfNames = [entry.name, ...(entry.page.frontmatter?.aliases || [])];
            const matchQuery = op.target || op.value;
            const { status, index: hitIdx } = locateMatchingBullet(prevItems, matchQuery, {
                selfNames, eventIndex, relPath: entry.relPath, eventId: op.event_id
            });
            if (status === 'ambiguous' || status === 'conflict') continue;
            const fromTag = op.from ? `[转述自:${resolveName(op.from)}] ` : '';
            if (op.op === 'retire_hearsay' || !op.value) {
                if (hitIdx >= 0) {
                    prevItems.splice(hitIdx, 1);
                    sec.content = formatSectionBullets(prevItems);
                    changeLog.push({ type: 'retire_hearsay', entity: entry.name, detail: matchQuery, floor: fl });
                }
            } else {
                const nextLine = `[F${fl}] ${fromTag}${op.value}${cite}`;
                if (hitIdx >= 0) {
                    prevItems[hitIdx] = nextLine;
                    sec.content = formatSectionBullets(prevItems);
                } else {
                    appendUniqueBullet(sec, nextLine);
                }
                changeLog.push({ type: 'update_hearsay', entity: entry.name, detail: op.value, floor: fl });
            }
        } else if (op.op === 'add_secret') {
            if (!op.value) continue;
            if (isSectionLocked(entry.page, '秘密')) {
                protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##秘密]`);
                continue;
            }
            const sec = ensureSection(entry.page, '秘密');
            const existingSecrets = parseSectionBullets(sec.content);
            if (!existingSecrets.some((line) => matchPromiseLine(line, op.value))) {
                appendUniqueBullet(sec, `[F${fl}] ${op.value}${cite}`);
                riskSignals.push({
                    kind: 'secretChanged',
                    entity: entry.name,
                    detail: `${entry.name} 新增或变更核心秘密：${op.value.slice(0, 140)}`
                });
            }
        } else if (op.op === 'evolve_secret' || op.op === 'retire_secret') {
            const retiring = op.op === 'retire_secret' || !op.value;
            const lock = checkTransitionLocks(entry.page, '秘密', retiring ? '过往历程' : '秘密');
            if (lock) {
                protectedLogs.push(describeTransitionLock(entry, op.op, lock));
                continue;
            }
            const secretSec = entry.page.sections.find((s) => s.heading === '秘密');
            const prevSecrets = secretSec ? parseSectionBullets(secretSec.content) : [];
            const matchQuery = op.target || (op.event_id && op.op === 'evolve_secret' ? '' : op.value);
            const hitIdx = findBestMatchingBulletIndex(prevSecrets, matchQuery, {
                allowFuzzy: false, eventIndex, relPath: entry.relPath, eventId: op.event_id || ''
            });
            if (hitIdx < 0) continue;
            if (retiring) {
                const [removedSecret] = prevSecrets.splice(hitIdx, 1);
                secretSec.content = formatSectionBullets(prevSecrets);
                const histSec = ensureSection(entry.page, '过往历程');
                const cleanOld = removedSecret.replace(/^\[已消解(?:·F\d+)?\]\s*/, '').trim();
                appendUniqueBullet(histSec, `[已消解·F${fl}] ${cleanOld}`);
                changeLog.push({ type: 'retire_secret', entity: entry.name, detail: matchQuery || op.event_id, floor: fl });
            } else {
                prevSecrets[hitIdx] = `[F${fl}] ${op.value}${cite}`;
                secretSec.content = formatSectionBullets(prevSecrets);
                changeLog.push({ type: 'evolve_secret', entity: entry.name, detail: op.value, floor: fl });
                riskSignals.push({
                    kind: 'secretChanged',
                    entity: entry.name,
                    detail: `${entry.name} 核心秘密阶段更新：${op.value.slice(0, 140)}`
                });
            }
        } else if (op.op === 'reveal_secret') {
            const query = op.value || op.target;
            if (!query && !op.event_id) continue;
            const revRes = revealSecretInPage(entry.page, {
                queryText: query, floor: fl, cite, eventIndex, relPath: entry.relPath, eventId: op.event_id || ''
            });
            if (revRes.locked) {
                protectedLogs.push(describeTransitionLock(entry, op.op, revRes));
                continue;
            }
            if (!revRes.revealedCount) continue;
            const detail = query || op.event_id;
            changeLog.push({ type: 'reveal_secret', entity: entry.name, removedCount: revRes.revealedCount, detail, floor: fl });
            riskSignals.push({
                kind: 'secretChanged',
                entity: entry.name,
                detail: `${entry.name} 秘密已曝光核销：${detail.slice(0, 140)}`
            });
        } else if (op.op === 'add_promise') {
            if (!op.value) continue;
            if (isSectionLocked(entry.page, '未兑现约定')) {
                protectedLogs.push(`小节已锁定，跳过写入 [${entry.name}##未兑现约定]`);
                continue;
            }
            // 未重命名历史坏名页时，账本仍按实际存量标题寻址，不能另建裸名 owner 丢失约定投影。
            const ledgerOwner = entry.page.frontmatter.title || entry.name;
            const alreadyOwned = ledger.items.some((x) =>
                (x.status === 'open' || x.status === 'progressed' || x.status === 'dormant')
                && x.owners.includes(ledgerOwner)
                && isSameLoopTopic(x.text, op.value)
            );
            upsertLoopItem(ledger, {
                kind: 'promise',
                scope: op.scope || '',
                owners: [ledgerOwner],
                text: op.value,
                floor: fl,
                cite: cite.trim()
            });
            if (!alreadyOwned) {
                changeLog.push({ type: 'add_promise', entity: entry.name, detail: op.value, floor: fl });
            }
            ledgerTouched = true;
        } else if (op.op === 'resolve_promise') {
            const query = op.value || op.target;
            const requestedId = String(op.event_id || '').trim().toLowerCase();
            const ledgerOwner = entry.page.frontmatter.title || entry.name;
            const promise = !query && requestedId && ledger.items.find((item) =>
                item.kind === 'promise' && item.id.toLowerCase() === requestedId && item.owners.includes(ledgerOwner));
            if (!query && !promise) continue;
            if (isSectionLocked(entry.page, '未兑现约定')) {
                protectedLogs.push(`小节已锁定，跳过核销 [${entry.name}##未兑现约定]`);
                continue;
            }
            const closed = closeLoopItems(ledger, {
                id: promise?.id,
                queryText: query,
                owner: ledgerOwner,
                status: 'resolved',
                floor: fl,
                cite: cite.trim()
            });
            if (closed.length > 0) {
                ledgerTouched = true;
                changeLog.push({ type: 'resolve_promise', entity: entry.name, removedCount: closed.length, detail: query || promise.id, floor: fl });
                const fsLinked = loadExistingMeta('wiki/_meta/foreshadowing.md', '伏笔与未解悬念追踪');
                if (fsLinked && !isPageLocked(fsLinked)) {
                    fsLinked.frontmatter.updated_through = Math.max(Number(fsLinked.frontmatter.updated_through || 0), fl);
                }
            }
        } else if (op.op === 'supersede_fact') {
            const query = normalizeInlineLinks(op.value || op.target);
            if (!query && !op.event_id) continue;
            const lock = checkTransitionLocks(entry.page, '已知事实', '过往历程');
            if (lock) {
                protectedLogs.push(describeTransitionLock(entry, op.op, lock));
                continue;
            }
            const factSec = entry.page.sections.find((s) => s.heading === '已知事实');
            if (factSec) {
                const prevFacts = parseSectionBullets(factSec.content);
                const selfNames = [entry.name, ...(entry.page.frontmatter?.aliases || [])];
                const hitIdx = findBestMatchingBulletIndex(prevFacts, query, {
                    selfNames,
                    eventIndex,
                    relPath: entry.relPath,
                    eventId: op.event_id || ''
                });
                if (hitIdx < 0 && op.event_id) continue;
                if (hitIdx >= 0) {
                    const [oldLine] = prevFacts.splice(hitIdx, 1);
                    factSec.content = formatSectionBullets(prevFacts);
                    const histSec = ensureSection(entry.page, '过往历程');
                    const cleanOld = oldLine.replace(/^\[已被F\d+取代\]\s*/, '').trim();
                    appendUniqueBullet(histSec, `[已被F${fl}取代] ${cleanOld}`);
                    if (eventLinksWritable && eventIndex) {
                        const knownTargets = eventIndex.events.filter((e) => e.targets.some((t) => t.relPath === entry.relPath));
                        const linkedEv = (op.event_id && eventIndex.events.find((e) => e.id === op.event_id))
                            || findEventLinkByTimelineLine({ events: knownTargets }, extractBulletFloor(oldLine, 0), oldLine);
                        if (linkedEv) {
                            const fingerprint = computeEventFingerprint(oldLine);
                            const migratedSummary = computeLegacyEventFingerprint(oldLine) === linkedEv.fingerprint
                                && fingerprint !== linkedEv.fingerprint ? normalizeEventBody(oldLine) : linkedEv.summary;
                            upsertEventLink(eventIndex, {
                                ...linkedEv, summary: migratedSummary, supersededByFloor: fl,
                                targets: [{ relPath: entry.relPath, section: '过往历程', fingerprint }]
                            });
                            eventLinksTouched = true;
                        }
                    }
                    changeLog.push({ type: 'supersede_fact', entity: entry.name, count: 1, detail: query || op.event_id, floor: fl });
                }
            }
        }

        entry.page.frontmatter.updated_through = Math.max(Number(entry.page.frontmatter.updated_through || 0), fl);
        addSourceIfMissing(entry.page, rawRelPath);
    }

    // 4. 更新 wiki/_meta/state.md、timeline.md、foreshadowing.md 与新建本幕摘要页
    const statePage = loadExistingMeta('wiki/_meta/state.md', '当前场景状态快照');
    if (recompileRange && statePage) {
        protectedLogs.push('区间重编：跳过当前场景快照(state.md)更新，场景以最新进度为准');
    }
    if (statePage && !recompileRange && !isPageLocked(statePage)) {
        const timeSec = ensureSection(statePage, '当前时间与地点');
        if (!isSectionLocked(statePage, '当前时间与地点')) {
            const locText = (changeset.locations || []).map((l) => {
                const normLoc = resolveName(l, 'location');
                const exists = pageIdToPath.has(normalizePageId(normLoc));
                const inputName = normalizeEntityName(l);
                return exists ? (normLoc === inputName ? `[[${normLoc}]]` : `[[${normLoc}]]（${inputName}）`) : inputName;
            }).join('、') || '未知';
            const timeText = changeset.story_time?.end || changeset.story_time?.start || '延续前文';
            timeSec.content = formatSectionBullets([
                `剧情时间：${timeText}`,
                `当前地点：${locText}`,
                `覆盖楼层：F${floorRange[0]}-F${floorRange[1]}`
            ]);
        }
        const castSec = ensureSection(statePage, '当前在场角色');
        if (!isSectionLocked(statePage, '当前在场角色') && changeset.active_cast?.length) {
            const castList = Array.from(new Set(changeset.active_cast.map(resolveName).filter((n) => n && !isBlacklisted(n))));
            castSec.content = formatSectionBullets(castList.map((n) => `[[${n}]]`));
        }
        const evSec = ensureSection(statePage, '进行中事件');
        if (!isSectionLocked(statePage, '进行中事件') && changeset.episode_summary) {
            evSec.content = `- ${changeset.episode_summary.slice(0, 260)}`;
        }
        statePage.frontmatter.updated_through = floorRange[1];
        addSourceIfMissing(statePage, rawRelPath);
    }

    const timelinePage = loadExistingMeta('wiki/_meta/timeline.md', '编年史时间线');
    if (timelinePage && !isPageLocked(timelinePage) && (timelineLines.length > 0 || flashbackTimelineLines.length > 0)) {
        if (flashbackTimelineLines.length > 0) {
            const fbSec = ensureSection(timelinePage, '过往回忆与前史补完');
            if (!isSectionLocked(timelinePage, '过往回忆与前史补完')) {
                for (const line of flashbackTimelineLines) appendEventBullet(fbSec, line);
            }
        }
        if (timelineLines.length > 0) {
            const sec = ensureSection(timelinePage, '事件年表');
            if (!isSectionLocked(timelinePage, '事件年表')) {
                for (const line of timelineLines) appendEventBullet(sec, line);
            }
        }
        timelinePage.frontmatter.updated_through = floorRange[1];
    }

    const fsPage = loadExistingMeta('wiki/_meta/foreshadowing.md', '伏笔与未解悬念追踪');
    if (fsPage && !recompileRange && !isPageLocked(fsPage) && (changeset.foreshadowing_ops || []).length > 0) {
        // 收集当前已知角色正名，供新建全局伏笔自动绑定 1~2 位核心关联角色（提升后续每批自动复核命中率，并由统一账本单向同源投影至人物页与伏笔页）
        const knownCharNames = [];
        for (const relPath of Object.keys(nextFiles)) {
            if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
            const cached = parsedCache.get(relPath) || parsePageMarkdown(nextFiles[relPath], { title: normalizePageId(relPath), category: 'character' });
            const title = String(cached?.frontmatter?.title || '').trim();
            const name = normalizeEntityName(title);
            if (name && pageIdToPath.get(normalizePageId(name)) === relPath) knownCharNames.push({ name, title });
        }
        const inferForeshadowOwners = (text) => {
            const raw = String(text || '');
            if (!raw) return [];
            const matched = [];
            for (const { name, title } of knownCharNames) {
                if (raw.includes(name) && !matched.includes(title)) matched.push(title);
            }
            return matched.length > 0 && matched.length <= 2 ? matched : [];
        };

        for (const fop of changeset.foreshadowing_ops) {
            const fFloor = normalizeBatchFloor(fop.floor, floorRange);
            const cite = makeCiteTag(rawRelPath, fFloor);
            const cleanId = String(fop.id || '').trim().replace(/^\[+|\]+$/g, '');
            if (isSectionLocked(fsPage, '未回收伏笔')) {
                protectedLogs.push('小节已锁定，跳过伏笔变更 [foreshadowing##未回收伏笔]');
                continue;
            }
            if (fop.op === 'open') {
                upsertLoopItem(ledger, {
                    id: cleanId,
                    kind: 'foreshadow',
                    scope: fop.scope || '',
                    owners: inferForeshadowOwners(fop.text),
                    text: fop.text,
                    floor: fFloor,
                    cite: cite.trim()
                });
                ledgerTouched = true;
            } else if (fop.op === 'resolve' || fop.op === 'expire') {
                const isExpire = fop.op === 'expire';
                const targetStatus = isExpire ? 'expired' : 'resolved';
                const closed = closeLoopItems(ledger, {
                    id: cleanId,
                    queryText: fop.text || '',
                    status: targetStatus,
                    floor: fFloor,
                    cite: cite.trim()
                });
                if (closed.length === 0 && (fop.text || cleanId)) {
                    upsertLoopItem(ledger, {
                        id: cleanId,
                        kind: 'foreshadow',
                        scope: fop.scope || '',
                        text: fop.text || cleanId,
                        status: targetStatus,
                        floor: fFloor,
                        cite: cite.trim()
                    });
                }
                const affectedOwners = new Set();
                for (const item of closed) {
                    for (const owner of item.owners || []) affectedOwners.add(owner);
                }
                for (const owner of affectedOwners) {
                    changeLog.push({
                        type: 'resolve_promise_from_foreshadowing',
                        entity: owner,
                        removedCount: 1,
                        floor: fFloor
                    });
                }
                ledgerTouched = true;
            }
        }
        fsPage.frontmatter.updated_through = floorRange[1];
    }

    // 新建本幕摘要页 wiki/episodes/ep-XXXX-YYYY.md
    const epRelPath = `wiki/episodes/ep-${padFloor(floorRange[0])}-${padFloor(floorRange[1])}.md`;
    const epBatchId = makeBatchId(floorRange[0], floorRange[1]);
    const activeCastResolved = [];
    for (const c of changeset.active_cast || []) {
        const name = resolveName(c);
        if (name && !isBlacklisted(name) && !activeCastResolved.includes(name)) activeCastResolved.push(name);
    }
    // 汇总本幕实际参与事件的所有当事人与见证人，补齐批末离场角色的双链，使图谱一跳能天然连通事件与当事人
    const involvedCharLinks = [...activeCastResolved];
    for (const ev of normalizedEvents) {
        for (const who of [...(ev.actors || []), ...(ev.witnesses || [])]) {
            const name = resolveName(who);
            if (name && !isBlacklisted(name) && !involvedCharLinks.includes(name)) involvedCharLinks.push(name);
        }
    }
    const locationLinkSet = new Set();
    const epLocationsText = (changeset.locations || []).map((l) => {
        const normLoc = resolveName(l, 'location');
        if (pageIdToPath.has(normalizePageId(normLoc))) {
            locationLinkSet.add(normLoc);
            return `[[${normLoc}]]`;
        }
        return normalizeEntityName(l);
    }).join('、') || '未记录';
    const relatedEntityLinks = [];
    for (const op of changeset.entity_ops || []) {
        const cat = op.category || '';
        if (!cat || cat === 'character' || cat === 'location') continue;
        const name = resolveName(op.entity, cat);
        if (name && pageIdToPath.has(normalizePageId(name)) && !locationLinkSet.has(name) && !relatedEntityLinks.includes(name)) {
            relatedEntityLinks.push(name);
        }
    }
    for (const ne of changeset.new_entities || []) {
        const cat = ne.category || '';
        if (!cat || cat === 'character' || cat === 'location') continue;
        const name = resolveName(ne.name, cat);
        if (name && pageIdToPath.has(normalizePageId(name)) && !locationLinkSet.has(name) && !relatedEntityLinks.includes(name)) {
            relatedEntityLinks.push(name);
        }
    }
    const epOverviewBullets = [
        `时间跨度：${changeset.story_time?.start || '?'} → ${changeset.story_time?.end || '?'}`,
        `涉及地点：${epLocationsText}`,
        `在场角色：${activeCastResolved.map((c) => `[[${c}]]`).join('、') || '未记录'}`
    ];
    if (involvedCharLinks.length > activeCastResolved.length) {
        epOverviewBullets.push(`涉及角色：${involvedCharLinks.map((c) => `[[${c}]]`).join('、')}`);
    }
    if (relatedEntityLinks.length > 0) {
        epOverviewBullets.push(`关联实体：${relatedEntityLinks.map((e) => `[[${e}]]`).join('、')}`);
    }
    const epMd = serializePageMarkdown({
        frontmatter: {
            title: `幕摘要 ${epBatchId}`,
            category: 'episode',
            summary: (changeset.episode_summary || `${epBatchId} 剧情记录`).slice(0, 100),
            tags: ['episode'],
            first_floor: floorRange[0],
            updated_through: floorRange[1],
            sources: rawRelPath ? [rawRelPath] : []
        },
        intro: '',
        sections: [
            {
                heading: '本幕概况',
                locked: false,
                content: formatSectionBullets(epOverviewBullets)
            },
            {
                heading: '客观剧情摘要',
                locked: false,
                content: changeset.episode_summary || '本批无显著主线变动。'
            },
            {
                heading: '关键事件索引',
                locked: false,
                content: formatSectionBullets(timelineLines)
            }
        ]
    });
    nextFiles[epRelPath] = epMd;

    // 5. 预算超限只「标记」，不在写入路径里折叠/压缩（解耦，见 src/write-path/compactor.js）：
    // 以前这里会当场把旧事实有损压成一句归档，还串行调用副模型润色，是 Step 2 耗时的主因，
    // 且压缩发生在入库前，细节一旦压没就再也找不回来，违背「长上下文不丢细节」的初衷。
    // 现在写入只管忠实写入；哪页超了哪页的预算只记入 overBudgetPages，
    // 由独立的预算整理组件在写完之后处理（搬家到归档页，不删原文）。
    const overBudgetPages = [];
    {
        const characterTiers = settings?.injection?.characterTiers;
        for (const [relPath, page] of parsedCache.entries()) {
            if (page.frontmatter.category !== 'character') continue;
            const tierCfg = resolveCharacterTierConfig(page.frontmatter.tier, characterTiers);
            const factSec = page.sections.find((s) => s.heading === '已知事实');
            if (!factSec) continue;
            const count = parseSectionBullets(factSec.content || '').length;
            if (count > tierCfg.foldFacts) {
                overBudgetPages.push({ relPath, title: page.frontmatter.title || relPath, factCount: count, budget: tierCfg.foldFacts });
            }
        }
    }

    // 6. 写回所有修改过的页面（不再为任意临时 [[双链]] 自动拉出空壳桩页，避免一个房间/操场被拆成 5 个空页）
    // 写回前把「已知事实 / 事件年表」按楼层号升序排好：重编旧区间时新事实是追加在末尾的，
    // 不排序的话页面里就会出现 1-80、100-620、80-100 这种乱序（按楼层 cite 排，无标记行保持原相对顺序置后）
    const floorKeyOf = (line) => extractBulletFloor(line, Number.MAX_SAFE_INTEGER);
    const sortSectionByFloor = (page, heading) => {
        if (isSectionLocked(page, heading)) return;
        const sec = page.sections.find((s) => s.heading === heading);
        if (!sec) return;
        const bullets = parseSectionBullets(sec.content || '');
        if (bullets.length < 2) return;
        const decorated = bullets.map((b, i) => ({ b, i, k: floorKeyOf(b) }));
        decorated.sort((x, y) => (x.k - y.k) || (x.i - y.i));
        sec.content = formatSectionBullets(decorated.map((d) => d.b));
    };
    for (const [relPath, page] of parsedCache.entries()) {
        sortSectionByFloor(page, '已知事实');
        const tlSec = page.sections.find((s) => s.heading === '事件年表');
        if (tlSec && !isSectionLocked(page, tlSec.heading)) {
            const bullets = parseSectionBullets(tlSec.content || '');
            if (bullets.length >= 2) {
                tlSec.content = formatSectionBullets(organizeTimelineBullets(bullets));
            }
        }
        nextFiles[relPath] = serializePageMarkdown(page);
    }

    // 6.2 统一待办状态账本：应用 loop_audit 强制逐项表态、纯代码热度衰减，并同源重渲未锁定 Markdown 视图
    if (!recompileRange) {
        const auditRes = applyLoopAuditDecisions(ledger, changeset.loop_audit || [], { floorRange, rawRelPath });
        if (auditRes.length > 0) {
            ledgerTouched = true;
            for (const ar of auditRes) {
                if (ar.action !== 'keep') {
                    changeLog.push({ type: `loop_${ar.action}`, entity: ar.id, detail: ar.note || ar.action, floor: ar.floor || floorRange[1] });
                }
            }
        }
        const immDecay = settings?.injection?.immediateLoopDecayFloors ?? 50;
        const arcDecay = settings?.injection?.arcLoopDecayFloors ?? 180;
        const decayed = applyLoopDecay(ledger, {
            currentFloor: floorRange[1],
            immediateDecayFloors: immDecay,
            arcDecayFloors: arcDecay
        });
        if (decayed.length > 0) {
            ledgerTouched = true;
            changeLog.push({ type: 'loop_decay', count: decayed.length, floor: floorRange[1] });
        }
        if (ledgerCorrupt) {
            // 原账本已损坏：原样保留原损坏 loops.json 不覆盖，待用户从备份恢复
            changeLog.push({ type: 'ledger_corrupt_protected', floor: floorRange[1], summary: CORRUPT_LEDGER_WARNING });
        } else if (ledgerTouched || ledger.items.length > 0) {
            ledger.updatedThrough = Math.max(ledger.updatedThrough || 0, Number(floorRange[1] || 0));
            nextFiles[LOOPS_LEDGER_PATH] = serializeLedger(ledger);
            syncLedgerToMarkdownFiles(ledger, nextFiles, { protectedLogs });
        }
    }

    // 6.5 正文内联双链别名归一：[[别名]] -> [[正名]]。
    // 副模型常在事实正文里写 [[小雪]] / [[半枚残玉]] 这类别名双链，若不归一，
    // WASM wiki_lint 只按页标题精确匹配，会把它们全报成 BROKEN_LINK。
    // 只改写能被别名表（页标题 / frontmatter aliases / 强制正名表）确定的链接，未知链接原样保留。
    for (const relPath of Object.keys(nextFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        normalizeWikiLinks(relPath);
    }

    // 6.6 在内联双链归一完成后统一落盘轻量事件索引，确保索引正文、指纹与 Markdown 页面严格同源
    if (eventLinksWritable && eventIndex && eventLinksTouched) {
        eventIndex.updatedThrough = Math.max(Number(eventIndex.updatedThrough || 0), Number(floorRange[1] || 0));
        nextFiles[EVENT_LINKS_PATH] = serializeEventLinks(eventIndex);
    }

    // 同步冲突告警
    for (const conf of changeset.conflicts || []) {
        riskSignals.push({
            kind: 'conflictAlert',
            entity: conf.entity || '全局',
            detail: conf.detail
        });
    }

    return {
        nextFiles,
        fileDiffs: diffFileSnapshots(diffBaseFiles, nextFiles),
        protectedLogs,
        riskSignals,
        changeLog,
        overBudgetPages,
        normalizedChangeset: { ...changeset, events: normalizedEvents }
    };
}

// 区间重编与无备份删楼对齐前的「按楼层清旧」：
// - preserveOverwriteSections=true（区间重编）：只摘除历史追加类小节（已知事实/非事实记录/认知边界/事件年表/幕摘要），
//   保留「当前状态 / 人际关系 / 秘密 / 未兑现约定」与 loops.json，防止重编跳过状态写回时把旧状态蒸发；
// - preserveOverwriteSections=false（删楼漂移对齐）：全量清理超界小节与 loops.json。
const RECOMPILE_OVERWRITE_SECTIONS = new Set(['当前状态', '人际关系', '秘密', '未兑现约定', '未回收伏笔', '已回收伏笔']);

export function purgeFloorRangeFromFiles(files, startFloor, endFloor, { preserveOverwriteSections = false } = {}) {
    const out = { ...files };
    let removed = 0;
    const inRange = (n) => n >= startFloor && n <= endFloor;

    const lineFloorRefs = (line) => extractBulletOwnerFloorRefs(line);

    for (const relPath of Object.keys(out)) {
        // 本幕摘要页：文件名区间与重编区间重叠的整页删除（将由新批次重建）
        const epMatch = relPath.match(/^wiki\/episodes\/ep-(\d+)-(\d+)\.md$/);
        if (epMatch) {
            const [s, e] = [Number(epMatch[1]), Number(epMatch[2])];
            if (s <= endFloor && e >= startFloor) { delete out[relPath]; removed++; }
            continue;
        }
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const page = parsePageMarkdown(out[relPath]);
        let touched = false;
        for (const sec of page.sections) {
            if (preserveOverwriteSections && RECOMPILE_OVERWRITE_SECTIONS.has(sec.heading)) continue;
            const lines = String(sec.content || '').split('\n');
            const kept = lines.filter((line) => {
                if (!line.trim()) return true;
                const refs = lineFloorRefs(line);
                if (!refs.length) return true;
                const drop = refs.some((r) => r.isRange
                    ? (r.from >= startFloor && r.to <= endFloor)
                    : inRange(r.from));
                if (drop) { removed++; touched = true; }
                return !drop;
            });
            if (kept.length !== lines.length) sec.content = kept.join('\n');
        }
        if (touched) out[relPath] = serializePageMarkdown(page);
    }
    // 删楼漂移对齐时同步清理统一待办账本 loops.json（走统一领域入口，损坏账本自动保护不覆盖）；区间重编保护既有账本不蒸发
    if (!preserveOverwriteSections && out[LOOPS_LEDGER_PATH]) {
        const ledgerPurge = purgeLedgerRangeInFiles(out, startFloor, endFloor, { onCorrupt: 'preserve' });
        if (ledgerPurge.changed) {
            removed += Number(ledgerPurge.result?.removed || 0);
        }
    }
    // 同步清理轻量事件身份索引中对应区间的事件记录（索引损坏时保护原文件不覆写）
    if (out[EVENT_LINKS_PATH]) {
        const linkCheck = inspectEventLinks(out[EVENT_LINKS_PATH]);
        if (linkCheck.status === 'valid') {
            const removedLinks = purgeEventLinksFloorRange(linkCheck.index, startFloor, endFloor);
            if (removedLinks > 0) {
                out[EVENT_LINKS_PATH] = serializeEventLinks(linkCheck.index);
                removed += removedLinks;
            }
        }
    }
    return { files: out, removed };
}

/** 一键将源化名/分裂实体页无损合并至目标正名页，重写全库 [[双链]] 与账本归属，删除源页。 */
export function mergeEntityPages(filesMap = {}, { sourceRelPath = '', targetRelPath = '' } = {}) {
    if (!sourceRelPath || !targetRelPath || sourceRelPath === targetRelPath) {
        throw new Error('请选择两个不同的词条进行合并');
    }
    if (!filesMap[sourceRelPath] || !filesMap[targetRelPath]) {
        throw new Error('源词条或目标词条不存在');
    }
    const nextFiles = { ...filesMap };
    const srcPage = parsePageMarkdown(nextFiles[sourceRelPath]);
    const dstPage = parsePageMarkdown(nextFiles[targetRelPath]);
    if (isPageLocked(dstPage)) {
        throw new Error('目标词条已整页锁定，请先解锁后再合并');
    }
    const srcTitle = String(srcPage.frontmatter?.title || normalizePageId(sourceRelPath)).trim();
    const dstTitle = String(dstPage.frontmatter?.title || normalizePageId(targetRelPath)).trim();

    // 1. 合并 frontmatter.aliases 与 sources
    dstPage.frontmatter.aliases = normalizeEntityNames([
        ...(dstPage.frontmatter.aliases || []), srcTitle, ...(srcPage.frontmatter.aliases || [])
    ]).filter(alias => alias !== normalizeEntityName(dstTitle));

    const srcSet = new Set(Array.isArray(dstPage.frontmatter.sources) ? dstPage.frontmatter.sources : []);
    for (const s of srcPage.frontmatter.sources || []) {
        if (s) srcSet.add(String(s).trim());
    }
    dstPage.frontmatter.sources = Array.from(srcSet);
    dstPage.frontmatter.first_floor = Math.min(
        Number(dstPage.frontmatter.first_floor || 999999),
        Number(srcPage.frontmatter.first_floor || 999999)
    );
    if (dstPage.frontmatter.first_floor === 999999) dstPage.frontmatter.first_floor = 0;
    dstPage.frontmatter.updated_through = Math.max(
        Number(dstPage.frontmatter.updated_through || 0),
        Number(srcPage.frontmatter.updated_through || 0)
    );

    // 2. 按小节无损并集合并正文列表行（尊重目标页小节锁）
    let mergedBullets = 0;
    for (const sSec of srcPage.sections || []) {
        const sLines = parseSectionBullets(sSec.content || '');
        if (sLines.length === 0) continue;
        if (isSectionLocked(dstPage, sSec.heading)) continue;
        const dSec = ensureSection(dstPage, sSec.heading);
        for (const line of sLines) {
            if (appendUniqueBullet(dSec, line)) mergedBullets++;
        }
    }

    nextFiles[targetRelPath] = serializePageMarkdown(dstPage);
    delete nextFiles[sourceRelPath];

    // 3. 若存在源人物归档页，一并合并入目标人物归档页
    const srcArchiveRel = sourceRelPath.endsWith('.md') ? sourceRelPath.replace(/\.md$/, '-archive.md') : '';
    const dstArchiveRel = targetRelPath.endsWith('.md') ? targetRelPath.replace(/\.md$/, '-archive.md') : '';
    if (srcArchiveRel && nextFiles[srcArchiveRel]) {
        if (nextFiles[dstArchiveRel]) {
            const sa = parsePageMarkdown(nextFiles[srcArchiveRel]);
            const da = parsePageMarkdown(nextFiles[dstArchiveRel]);
            const dSec = ensureSection(da, '归档事实');
            for (const s of sa.sections || []) {
                for (const line of parseSectionBullets(s.content || '')) {
                    appendUniqueBullet(dSec, line);
                }
            }
            nextFiles[dstArchiveRel] = serializePageMarkdown(da);
        } else {
            nextFiles[dstArchiveRel] = nextFiles[srcArchiveRel];
        }
        delete nextFiles[srcArchiveRel];
    }

    // 4. 全库重写 [[源名]] -> [[目标名]]
    let rewrittenLinks = 0;
    if (srcTitle && dstTitle && srcTitle !== dstTitle) {
        const esc = srcTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const linkRe = new RegExp(`\\[\\[${esc}(\\|[^\\]]*)?\\]\\]`, 'g');
        for (const rp of Object.keys(nextFiles)) {
            if (!rp.startsWith('wiki/') || !rp.endsWith('.md')) continue;
            const before = nextFiles[rp];
            const after = before.replace(linkRe, (_m, pipe) => {
                rewrittenLinks++;
                return `[[${dstTitle}${pipe || ''}]]`;
            });
            if (after !== before) nextFiles[rp] = after;
        }
    }

    // 5. 同步迁移待办账本与轻量事件索引中的路径与归属名（走统一领域入口，损坏账本自动保护不覆盖）
    if (nextFiles[LOOPS_LEDGER_PATH] && srcTitle && dstTitle && srcTitle !== dstTitle) {
        renameLedgerOwnerInFiles(nextFiles, srcTitle, dstTitle, { onCorrupt: 'preserve' });
    }
    if (nextFiles[EVENT_LINKS_PATH]) {
        const linkCheck = inspectEventLinks(nextFiles[EVENT_LINKS_PATH]);
        if (linkCheck.status === 'valid') {
            if (remapEventLinksEntity(linkCheck.index, {
                oldRelPath: sourceRelPath,
                newRelPath: targetRelPath,
                oldTitle: srcTitle,
                newTitle: dstTitle
            }) > 0) {
                nextFiles[EVENT_LINKS_PATH] = serializeEventLinks(linkCheck.index);
            }
        }
    }

    return {
        nextFiles,
        srcTitle,
        dstTitle,
        mergedBullets,
        rewrittenLinks
    };
}

/**
 * 统一重命名词条页：更新路径与标题、保留旧正名至 aliases、同步迁移归档页路径、
 * 级联重写全库 [[双链]] 并同步迁移统一待办账本归属。
 */
export function renameEntityPage(filesMap = {}, { sourceRelPath = '', newTitle = '' } = {}) {
    const cleanNew = normalizeEntityName(newTitle);
    if (!sourceRelPath || !filesMap[sourceRelPath]) {
        throw new Error('待重命名的源词条不存在');
    }
    if (!cleanNew) {
        throw new Error('新词条名称不能为空');
    }
    const parsed = parsePageMarkdown(filesMap[sourceRelPath]);
    if (isPageLocked(parsed)) {
        throw new Error('当前词条已整页锁定，请先解锁后再重命名');
    }
    const oldTitle = String(parsed.frontmatter?.title || normalizePageId(sourceRelPath)).trim();
    if (cleanNew === oldTitle) {
        return { nextFiles: { ...filesMap }, newRelPath: sourceRelPath, oldTitle, newTitle: cleanNew, rewrittenLinks: 0 };
    }
    const dir = sourceRelPath.slice(0, sourceRelPath.lastIndexOf('/'));
    const newRelPath = `${dir}/${sanitizeFileName(cleanNew)}.md`;
    if (newRelPath !== sourceRelPath && filesMap[newRelPath]) {
        throw new Error(`目标路径已存在同名词条（${newRelPath}），请改用「合并至其他词条」`);
    }

    parsed.frontmatter.title = cleanNew;
    // 正名纠正时，把引用包装视为格式而非一个别名；仅调整由旧模板生成的占位摘要。
    const oldBareName = normalizeEntityName(oldTitle);
    const aliases = normalizeEntityNames([...(parsed.frontmatter.aliases || []), oldBareName]);
    parsed.frontmatter.aliases = aliases.filter((alias) => alias !== cleanNew);
    if (oldBareName !== oldTitle && oldBareName === cleanNew) {
        const suffix = parsed.frontmatter.category === 'character' ? ' 档案' : ' 词条';
        if (parsed.frontmatter.summary === oldTitle + suffix) parsed.frontmatter.summary = cleanNew + suffix;
    }

    const oldArchiveRel = sourceRelPath.endsWith('.md') ? sourceRelPath.replace(/\.md$/, '-archive.md') : '';
    const newArchiveRel = newRelPath.endsWith('.md') ? newRelPath.replace(/\.md$/, '-archive.md') : '';
    if (oldArchiveRel !== newArchiveRel && filesMap[oldArchiveRel] && filesMap[newArchiveRel]) {
        throw new Error(`目标归档已存在（${newArchiveRel}），请先核对两份归档后再重命名`);
    }

    const nextFiles = {};
    let rewrittenLinks = 0;
    const esc = oldTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const linkRe = oldTitle ? new RegExp(`\\[\\[${esc}(\\|[^\\]]*)?\\]\\]`, 'g') : null;

    for (const [k, v] of Object.entries(filesMap)) {
        if (k === sourceRelPath || (oldArchiveRel && k === oldArchiveRel)) continue;
        if (linkRe && k.startsWith('wiki/') && k.endsWith('.md')) {
            nextFiles[k] = String(v).replace(linkRe, (_m, pipe) => {
                rewrittenLinks++;
                return `[[${cleanNew}${pipe || ''}]]`;
            });
        } else {
            nextFiles[k] = v;
        }
    }

    nextFiles[newRelPath] = serializePageMarkdown(parsed);
    if (oldArchiveRel && filesMap[oldArchiveRel]) {
        const arcPage = parsePageMarkdown(filesMap[oldArchiveRel]);
        if (arcPage.frontmatter?.title && oldTitle) {
            arcPage.frontmatter.title = String(arcPage.frontmatter.title).replace(oldTitle, cleanNew);
        }
        nextFiles[newArchiveRel] = serializePageMarkdown(arcPage);
    }

    if (nextFiles[LOOPS_LEDGER_PATH] && oldTitle) {
        renameLedgerOwnerInFiles(nextFiles, oldTitle, cleanNew, { onCorrupt: 'preserve' });
    }
    if (nextFiles[EVENT_LINKS_PATH]) {
        const linkCheck = inspectEventLinks(nextFiles[EVENT_LINKS_PATH]);
        if (linkCheck.status === 'valid') {
            if (remapEventLinksEntity(linkCheck.index, {
                oldRelPath: sourceRelPath,
                newRelPath,
                oldTitle,
                newTitle: cleanNew
            }) > 0) {
                nextFiles[EVENT_LINKS_PATH] = serializeEventLinks(linkCheck.index);
            }
        }
    }

    return {
        nextFiles,
        newRelPath,
        oldTitle,
        newTitle: cleanNew,
        rewrittenLinks
    };
}
