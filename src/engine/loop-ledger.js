// 统一待办与伏笔状态账本（wiki/_meta/loops.json）：
// 人物页「未兑现约定」与全局「未回收伏笔」共用同一稳定 ID 与生命周期状态机，
// 支持老存档无损自动迁入、新增去重、局部 3-8 条强制审计、纯代码热度衰减与「近期已完结」反向记忆注入。

import {
    ensureSection,
    extractBulletCite,
    extractBulletFloor,
    formatSectionBullets,
    isPageLocked,
    isSectionLocked,
    parsePageMarkdown,
    parseSectionBullets,
    parseWikiBullet,
    serializePageMarkdown
} from './markdown-ast.js';

export const LOOPS_LEDGER_PATH = 'wiki/_meta/loops.json';

export const VALID_LOOP_KINDS = new Set(['promise', 'foreshadow']);
export const VALID_LOOP_SCOPES = new Set(['immediate', 'arc', 'long_term']);
export const VALID_LOOP_STATUSES = new Set(['open', 'progressed', 'resolved', 'expired', 'dormant']);

const STOP_BIGRAMS = new Set([
    '约定', '承诺', '答应', '一起', '以后', '下次', '主角', '完成', '兑现', '已经',
    '要求', '希望', '打算', '计划', '需要', '可以', '以及', '关于', '这个', '那个',
    '回收', '伏笔', '未完', '继续', '进行', '准备', '决定'
]);

export function normalizeLoopText(raw) {
    return String(raw || '')
        .replace(/\s*cite:[^\s#]+(?:#F\d+)?/gi, '')
        .replace(/\[(?:F\d+|fs-[^\]]+|lp-[^\]]+|回收于F\d+|作废于F\d+|已作废|休眠|置顶|立于F\d+[^\]]*)\]/gi, '')
        .replace(/📌/g, '')
        .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, t, d) => d || t)
        .replace(/[\s,，。！？!?:：;；、（）()【】\[\]「」『』“”"'·—\-~]+/g, '')
        .toLowerCase();
}

function extractLoopTokens(normStr) {
    const tokens = new Set();
    const ascii = normStr.match(/[a-z0-9]{2,}/g) || [];
    for (const w of ascii) tokens.add(w);
    const cjkRuns = normStr.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
        for (let i = 0; i < run.length - 1; i++) {
            const bg = run.slice(i, i + 2);
            if (!STOP_BIGRAMS.has(bg)) tokens.add(bg);
        }
    }
    return tokens;
}

export function isSameLoopTopic(textA, textB) {
    const a = normalizeLoopText(textA);
    const b = normalizeLoopText(textB);
    if (!a || !b || a.length < 2 || b.length < 2) return false;
    if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return true;
    const tA = extractLoopTokens(a);
    const tB = extractLoopTokens(b);
    if (tA.size === 0 || tB.size === 0) return false;
    let hits = 0;
    for (const t of tB) {
        if (tA.has(t)) hits++;
    }
    const denom = Math.min(tA.size, tB.size);
    return hits >= 2 && (hits / denom) >= 0.4;
}

function cleanDisplayText(raw) {
    return parseWikiBullet(raw).cleanBody;
}

function extractFloorFromLine(raw) {
    return extractBulletFloor(raw, 0) || 0;
}

function extractCiteFromLine(raw) {
    return extractBulletCite(raw);
}

function inferScopeFromText(text, kind = 'promise') {
    const s = String(text || '');
    if (kind === 'foreshadow') {
        if (/今晚|明天|明日|稍后|一会儿|当晚|三日内|次日|这几天/.test(s)) return 'immediate';
        if (/身世|真相|幕后|主线|血海深仇|失踪|预言|终局|秘密/.test(s)) return 'long_term';
        return 'arc';
    }
    if (/以后|将来|终有一天|有朝一日|发誓|一生|永远|报仇|查明真相/.test(s)) return 'long_term';
    if (/今晚|明天|明日|次日|稍后|晚上|下午|早上|一会|今天|三日内|本周|月末|买|吃饭|赴约|见面|切磋/.test(s)) return 'immediate';
    return 'arc';
}

export function createEmptyLedger() {
    return {
        version: 1,
        updatedThrough: 0,
        items: []
    };
}

function nextLoopId(ledger, prefix = 'lp') {
    const used = new Set((ledger.items || []).map((x) => String(x.id || '').toLowerCase()));
    let n = (ledger.items || []).length + 1;
    while (used.has(`${prefix}-${String(n).padStart(3, '0')}`)) {
        n++;
    }
    return `${prefix}-${String(n).padStart(3, '0')}`;
}

function normalizeItem(raw, fallbackId = 'lp-001') {
    const kind = VALID_LOOP_KINDS.has(raw?.kind) ? raw.kind : 'promise';
    const text = cleanDisplayText(raw?.text || '');
    const scope = VALID_LOOP_SCOPES.has(raw?.scope) ? raw.scope : inferScopeFromText(text, kind);
    const status = VALID_LOOP_STATUSES.has(raw?.status) ? raw.status : 'open';
    const createdFloor = Math.max(0, Math.floor(Number(raw?.createdFloor) || 0));
    const lastProgressedFloor = Math.max(createdFloor, Math.floor(Number(raw?.lastProgressedFloor) || createdFloor));
    const lastAuditedFloor = Math.max(lastProgressedFloor, Math.floor(Number(raw?.lastAuditedFloor) || lastProgressedFloor));
    const closedFloor = (status === 'resolved' || status === 'expired')
        ? Math.max(0, Math.floor(Number(raw?.closedFloor || raw?.evidenceFloor) || lastProgressedFloor))
        : 0;
    const owners = Array.from(new Set(
        (Array.isArray(raw?.owners) ? raw.owners : [])
            .map((x) => String(x || '').trim())
            .filter(Boolean)
    ));
    return {
        id: String(raw?.id || fallbackId).trim() || fallbackId,
        kind,
        scope,
        owners,
        text,
        status,
        pinned: Boolean(raw?.pinned),
        createdFloor,
        lastProgressedFloor,
        lastAuditedFloor,
        closedFloor,
        progressNote: String(raw?.progressNote || '').trim(),
        evidenceFloor: Math.max(0, Math.floor(Number(raw?.evidenceFloor) || createdFloor)),
        cite: String(raw?.cite || '').trim()
    };
}

// 损坏时仅提供只读降级结果，避免将旧档当作新档自动初始化。
export const CORRUPT_LEDGER_WARNING = '待办账本损坏，已阻止覆盖。请从备份恢复 loops.json。';
const CORRUPT_WARNING = CORRUPT_LEDGER_WARNING;

export function inspectLedger(raw) {
    if (raw === undefined) return { status: 'missing' };
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.items) && parsed.items.every(item =>
            typeof item?.text === 'string' && item.text.trim() &&
            (item.status == null || VALID_LOOP_STATUSES.has(item.status)))) {
            const items = parsed.items.map((item, idx) => normalizeItem(item, 'lp-' + String(idx + 1).padStart(3, '0')));
            return { status: 'valid', ledger: {
                version: 1, updatedThrough: Math.max(0, Math.floor(Number(parsed.updatedThrough) || 0)), items
            } };
        }
    } catch { /* 使用 Markdown 只读视图 */ }
    return { status: 'corrupt' };
}

export function loadOrBootstrapLedger(filesMap = {}) {
    const source = inspectLedger(filesMap?.[LOOPS_LEDGER_PATH]);
    if (source.status === 'valid') return source.ledger;
    const ledger = createEmptyLedger();
    if (source.status === 'corrupt') ledger.readOnlyReason = CORRUPT_WARNING;
    const fsMd = filesMap?.['wiki/_meta/foreshadowing.md'] || '';
    if (fsMd) {
        try {
            const fsPage = parsePageMarkdown(fsMd);
            ledger.updatedThrough = Math.max(ledger.updatedThrough, Number(fsPage.frontmatter?.updated_through || 0));
            const openSec = fsPage.sections.find((s) => s.heading === '未回收伏笔');
            if (openSec) {
                for (const line of parseSectionBullets(openSec.content || '')) {
                    const idMatch = line.match(/^\[(fs-[^\]]+|lp-[^\]]+)\]/i);
                    const id = idMatch ? idMatch[1] : nextLoopId(ledger, 'fs');
                    const pinned = /\[置顶\]|📌/.test(line);
                    const dormant = /\[休眠\]/.test(line);
                    const floor = extractFloorFromLine(line);
                    const cite = extractCiteFromLine(line);
                    const text = cleanDisplayText(line);
                    if (!text) continue;
                    upsertLoopItem(ledger, {
                        id,
                        kind: 'foreshadow',
                        scope: inferScopeFromText(text, 'foreshadow'),
                        owners: [],
                        text,
                        status: dormant ? 'dormant' : 'open',
                        pinned,
                        floor,
                        cite
                    });
                }
            }
            const resolvedSec = fsPage.sections.find((s) => s.heading === '已回收伏笔');
            if (resolvedSec) {
                for (const line of parseSectionBullets(resolvedSec.content || '')) {
                    const idMatch = line.match(/^\[(fs-[^\]]+|lp-[^\]]+)\]/i);
                    const id = idMatch ? idMatch[1] : nextLoopId(ledger, 'fs');
                    const isExpired = /\[已作废\]|\[作废于F\d+\]/i.test(line);
                    const floor = extractFloorFromLine(line);
                    const cite = extractCiteFromLine(line);
                    const text = cleanDisplayText(line);
                    if (!text) continue;
                    ledger.items.push(normalizeItem({
                        id,
                        kind: 'foreshadow',
                        scope: 'arc',
                        owners: [],
                        text,
                        status: isExpired ? 'expired' : 'resolved',
                        pinned: false,
                        createdFloor: floor,
                        lastProgressedFloor: floor,
                        lastAuditedFloor: floor,
                        closedFloor: floor,
                        evidenceFloor: floor,
                        cite
                    }, id));
                }
            }
        } catch { /* ignore */ }
    }

    for (const [relPath, md] of Object.entries(filesMap || {})) {
        if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
        try {
            const page = parsePageMarkdown(md);
            const owner = String(page.frontmatter?.title || '').trim();
            ledger.updatedThrough = Math.max(ledger.updatedThrough, Number(page.frontmatter?.updated_through || 0));
            const promSec = page.sections.find((s) => s.heading === '未兑现约定');
            if (!promSec) continue;
            for (const line of parseSectionBullets(promSec.content || '')) {
                const idMatch = line.match(/^\[(fs-[^\]]+|lp-[^\]]+)\]/i);
                const pinned = /\[置顶\]|📌/.test(line);
                const dormant = /\[休眠\]/.test(line);
                const floor = extractFloorFromLine(line);
                const cite = extractCiteFromLine(line);
                const text = cleanDisplayText(line);
                if (!text) continue;
                upsertLoopItem(ledger, {
                    id: idMatch ? idMatch[1] : '',
                    kind: 'promise',
                    scope: inferScopeFromText(text, 'promise'),
                    owners: owner ? [owner] : [],
                    text,
                    status: dormant ? 'dormant' : 'open',
                    pinned,
                    floor,
                    cite
                });
            }
        } catch { /* ignore */ }
    }

    return ledger;
}

export function serializeLedger(ledger) {
    if (ledger?.readOnlyReason) throw new Error(ledger.readOnlyReason);
    const clean = {
        version: 1,
        updatedThrough: Math.max(0, Math.floor(Number(ledger?.updatedThrough) || 0)),
        items: (ledger?.items || [])
            .map((x, idx) => normalizeItem(x, `lp-${String(idx + 1).padStart(3, '0')}`))
            .filter((x) => x.text.length > 0)
            .sort((a, b) => (a.createdFloor - b.createdFloor) || a.id.localeCompare(b.id))
    };
    return JSON.stringify(clean, null, 2);
}

/**
 * 统一待办账本领域操作门面：
 * - 所有写入先做 inspectLedger 三态校验，损坏账本绝不允许被静默重建覆盖；
 * - onCorrupt='throw' 直接抛错拒绝写入，onCorrupt='preserve' 原样保留损坏文件并记录保护日志；
 * - 写入成功后统一序列化并按需同源投影回 Markdown（foreshadowing.md 与各角色页未兑现约定）。
 */
export function mutateLedgerInFiles(filesMap, mutator, {
    allowBootstrap = false,
    onCorrupt = 'throw',
    syncMarkdown = true,
    updatedThrough = 0,
    protectedLogs = []
} = {}) {
    if (!filesMap || typeof filesMap !== 'object') {
        return { status: 'missing', changed: false, result: null, ledger: null, filesMap };
    }
    const source = inspectLedger(filesMap[LOOPS_LEDGER_PATH]);
    if (source.status === 'corrupt') {
        if (onCorrupt === 'throw') {
            throw new Error(CORRUPT_WARNING);
        }
        if (Array.isArray(protectedLogs) && !protectedLogs.includes(CORRUPT_WARNING)) {
            protectedLogs.push(CORRUPT_WARNING);
        }
        return { status: 'corrupt', changed: false, result: null, ledger: null, filesMap, warning: CORRUPT_WARNING };
    }
    if (source.status === 'missing' && !allowBootstrap) {
        return { status: 'missing', changed: false, result: null, ledger: null, filesMap };
    }

    const ledger = source.status === 'valid'
        ? source.ledger
        : loadOrBootstrapLedger(filesMap);
    const ret = typeof mutator === 'function' ? mutator(ledger, source.status) : null;
    const changed = Boolean(ret && typeof ret === 'object' ? ret.changed : ret);
    const shouldWrite = changed || (source.status === 'missing' && allowBootstrap && ledger.items.length > 0);
    if (!shouldWrite) {
        return { status: source.status, changed: false, result: ret, ledger, filesMap };
    }
    if (updatedThrough > 0) {
        ledger.updatedThrough = Math.max(Number(ledger.updatedThrough || 0), Math.floor(Number(updatedThrough) || 0));
    }
    filesMap[LOOPS_LEDGER_PATH] = serializeLedger(ledger);
    if (syncMarkdown) {
        syncLedgerToMarkdownFiles(ledger, filesMap, { protectedLogs });
    }
    return { status: 'valid', changed: true, result: ret, ledger, filesMap };
}

/** 领域入口：切换单条待办/伏笔置顶态并同步 Markdown 投影。 */
export function togglePinLoopInFiles(filesMap, {
    id = '',
    queryText = '',
    allowBootstrap = true,
    onCorrupt = 'throw',
    protectedLogs = []
} = {}) {
    return mutateLedgerInFiles(filesMap, (ledger) => {
        const cleanId = String(id || '').trim().toLowerCase();
        const target = (cleanId && ledger.items.find((x) => x.id.toLowerCase() === cleanId))
            || (queryText ? ledger.items.find((x) => isSameLoopTopic(x.text, queryText)) : null);
        if (!target) return { changed: false, target: null };
        target.pinned = !target.pinned;
        if (target.pinned && target.status === 'dormant') target.status = 'open';
        return { changed: true, target };
    }, { allowBootstrap, onCorrupt, syncMarkdown: true, protectedLogs });
}

/** 领域入口：按 ID 或主题关闭（resolved / expired）账本条目并同步 Markdown 投影。 */
export function closeLoopInFiles(filesMap, {
    id = '',
    queryText = '',
    owner = '',
    status = 'resolved',
    note = '',
    floor = 0,
    cite = '',
    allowBootstrap = true,
    onCorrupt = 'throw',
    protectedLogs = []
} = {}) {
    return mutateLedgerInFiles(filesMap, (ledger) => {
        const closed = closeLoopItems(ledger, { id, queryText, owner, status, note, floor, cite });
        return { changed: closed.length > 0, closed };
    }, { allowBootstrap, onCorrupt, syncMarkdown: true, updatedThrough: floor, protectedLogs });
}

/** 领域入口：应用批量待办审计结论（如整卷宏观清理）并同步 Markdown 投影。 */
export function applyAuditToLedgerFiles(filesMap, decisions = [], {
    floorRange = [1, 20],
    rawRelPath = '',
    allowBootstrap = false,
    onCorrupt = 'preserve',
    protectedLogs = []
} = {}) {
    return mutateLedgerInFiles(filesMap, (ledger) => {
        const applied = applyLoopAuditDecisions(ledger, decisions, { floorRange, rawRelPath });
        return { changed: applied.length > 0, applied };
    }, {
        allowBootstrap,
        onCorrupt,
        syncMarkdown: true,
        updatedThrough: Number(floorRange?.[1] || 0),
        protectedLogs
    });
}

/** 领域入口：按楼层区间清理账本（删楼漂移对齐时调用）并同步 Markdown 投影。 */
export function purgeLedgerRangeInFiles(filesMap, startFloor, endFloor, {
    onCorrupt = 'preserve',
    protectedLogs = []
} = {}) {
    return mutateLedgerInFiles(filesMap, (ledger) => {
        const removed = purgeLedgerFloorRange(ledger, startFloor, endFloor);
        return { changed: removed > 0, removed };
    }, { allowBootstrap: false, onCorrupt, syncMarkdown: true, protectedLogs });
}

/** 领域入口：角色重命名或合页时同步迁移账本归属并刷新 Markdown 投影。 */
export function renameLedgerOwnerInFiles(filesMap, oldName, newName, {
    onCorrupt = 'preserve',
    protectedLogs = []
} = {}) {
    if (!oldName || !newName || oldName === newName) {
        return { status: 'skipped', changed: false, result: { changed: false, renamed: 0 }, ledger: null, filesMap };
    }
    return mutateLedgerInFiles(filesMap, (ledger) => {
        const renamed = renameOwnerInLedger(ledger, oldName, newName);
        return { changed: renamed > 0, renamed };
    }, { allowBootstrap: false, onCorrupt, syncMarkdown: true, protectedLogs });
}

/** 新增或去重合并一条待办/伏笔：命中已有活跃/休眠同主题项时合并归属并刷新进度，避免幽灵重复登记。 */
export function upsertLoopItem(ledger, {
    id = '',
    kind = 'promise',
    scope = '',
    owners = [],
    text = '',
    status = 'open',
    pinned = false,
    floor = 0,
    cite = ''
} = {}) {
    const cleanText = cleanDisplayText(text);
    if (!cleanText) return null;
    const fl = Math.max(0, Math.floor(Number(floor) || 0));
    const normOwners = Array.from(new Set((owners || []).map((x) => String(x || '').trim()).filter(Boolean)));
    const reqId = String(id || '').trim();

    let hit = reqId
        ? ledger.items.find((x) => x.id.toLowerCase() === reqId.toLowerCase())
        : null;
    if (!hit) {
        hit = ledger.items.find((x) =>
            (x.status === 'open' || x.status === 'progressed' || x.status === 'dormant')
            && isSameLoopTopic(x.text, cleanText)
        );
    }

    if (hit) {
        for (const o of normOwners) {
            if (!hit.owners.includes(o)) hit.owners.push(o);
        }
        if (hit.status === 'dormant' && (status === 'open' || status === 'progressed')) {
            hit.status = status;
        }
        if (pinned) hit.pinned = true;
        if (VALID_LOOP_SCOPES.has(scope) && scope === 'long_term') hit.scope = 'long_term';
        if (fl > hit.lastProgressedFloor) {
            hit.lastProgressedFloor = fl;
            hit.evidenceFloor = fl;
        }
        if (fl > hit.lastAuditedFloor) hit.lastAuditedFloor = fl;
        if (cite && !hit.cite) hit.cite = cite;
        if (kind === 'foreshadow') hit.kind = 'foreshadow';
        return hit;
    }

    const finalId = reqId || nextLoopId(ledger, kind === 'foreshadow' ? 'fs' : 'lp');
    const created = normalizeItem({
        id: finalId,
        kind,
        scope: VALID_LOOP_SCOPES.has(scope) ? scope : inferScopeFromText(cleanText, kind),
        owners: normOwners,
        text: cleanText,
        status,
        pinned,
        createdFloor: fl,
        lastProgressedFloor: fl,
        lastAuditedFloor: fl,
        closedFloor: (status === 'resolved' || status === 'expired') ? fl : 0,
        evidenceFloor: fl,
        cite
    }, finalId);
    ledger.items.push(created);
    return created;
}

/** 按精确 ID 或文本主题关闭（resolved / expired）账本中匹配的活跃/休眠项。 */
export function closeLoopItems(ledger, {
    id = '',
    queryText = '',
    owner = '',
    status = 'resolved',
    note = '',
    floor = 0,
    cite = ''
} = {}) {
    const finalStatus = status === 'expired' ? 'expired' : 'resolved';
    const fl = Math.max(0, Math.floor(Number(floor) || 0));
    const targetId = String(id || '').trim().toLowerCase();
    const query = String(queryText || '').trim();
    const ownerClean = String(owner || '').trim();

    const activePool = (ledger.items || []).filter((x) =>
        x.status === 'open' || x.status === 'progressed' || x.status === 'dormant'
    );
    const matched = [];
    if (targetId) {
        const exact = activePool.find((x) => x.id.toLowerCase() === targetId);
        if (exact) matched.push(exact);
    }
    if (matched.length === 0 && query) {
        for (const item of activePool) {
            const ownerOk = !ownerClean || item.owners.length === 0 || item.owners.includes(ownerClean);
            if (ownerOk && isSameLoopTopic(item.text, query)) {
                matched.push(item);
            }
        }
        // 若指定 owner 未命中，回退跨全部未闭环项按主题匹配（用于伏笔与人物约定跨端联动）
        if (matched.length === 0 && ownerClean) {
            for (const item of activePool) {
                if (isSameLoopTopic(item.text, query)) matched.push(item);
            }
        }
    }

    for (const item of matched) {
        item.status = finalStatus;
        item.closedFloor = fl || item.lastProgressedFloor;
        item.evidenceFloor = fl || item.evidenceFloor;
        item.lastAuditedFloor = Math.max(item.lastAuditedFloor, fl);
        if (note) item.progressNote = String(note).trim();
        if (cite) item.cite = cite;
    }
    return matched;
}

/** 局部关联挑选本批需要副模型强制表态的 3–8 条待办（关联候选 + 1 条长期未复核轮巡名额）。 */
export function selectLoopsForAudit(ledger, {
    activeNames = [],
    rawText = '',
    maxItems = 10
} = {}) {
    const items = ledger?.items || [];
    const activePool = items.filter((x) => x.status === 'open' || x.status === 'progressed');
    const dormantPool = items.filter((x) => x.status === 'dormant');
    if (activePool.length === 0 && dormantPool.length === 0) return [];

    const nameSet = new Set((activeNames || []).map((n) => String(n || '').trim()).filter(Boolean));
    const rawNorm = normalizeLoopText(rawText);
    const rawTokens = extractLoopTokens(rawNorm);

    const calcTextOverlap = (item) => {
        if (!rawNorm) return { overlap: 0, exactSub: false };
        const itemNorm = normalizeLoopText(item.text);
        const exactSub = itemNorm.length >= 4 && rawNorm.includes(itemNorm);
        const itemTokens = extractLoopTokens(itemNorm);
        let overlap = 0;
        for (const t of itemTokens) {
            if (rawTokens.has(t)) overlap++;
        }
        return { overlap, exactSub };
    };

    const scored = activePool.map((item) => {
        let score = 0;
        if (item.owners.some((o) => nameSet.has(o))) score += 3;
        if (Array.from(nameSet).some((n) => n && item.text.includes(n))) score += 2;
        const { overlap, exactSub } = calcTextOverlap(item);
        if (exactSub) score += 6;
        if (overlap >= 2) score += 3 + Math.min(3, overlap);
        else if (overlap === 1) score += 1;
        if (item.pinned) score += 0.5;
        return { item, score };
    });

    // 休眠项平时不占轮巡名额，但若本批原文明确重提（精确子串或 >=2 关键词重合），重新拉入本批复核池以便及时核销或推进
    for (const item of dormantPool) {
        const { overlap, exactSub } = calcTextOverlap(item);
        if (exactSub || overlap >= 2) {
            scored.push({
                item,
                score: (exactSub ? 6 : 0) + 3 + Math.min(3, overlap)
            });
        }
    }

    const related = scored
        .filter((x) => x.score > 0)
        .sort((a, b) => (b.score - a.score) || (a.item.lastAuditedFloor - b.item.lastAuditedFloor))
        .slice(0, Math.max(1, maxItems - 1))
        .map((x) => x.item);

    const pickedIds = new Set(related.map((x) => x.id));
    // 给最久未被复核的活跃条目留 1 个轮巡名额，避免长期挂起漏网
    const patrolCandidates = activePool
        .filter((x) => !pickedIds.has(x.id))
        .sort((a, b) => (a.lastAuditedFloor - b.lastAuditedFloor) || (a.createdFloor - b.createdFloor));

    const out = [...related];
    if (patrolCandidates.length > 0 && out.length < maxItems) {
        out.push(patrolCandidates[0]);
    }
    // 如果本批完全无词面/角色命中，也保底挑最久未复核的最多 3 条供轻量排查
    if (out.length === 0) {
        return patrolCandidates.slice(0, Math.min(3, maxItems));
    }
    return out;
}

function normalizeAuditDecisionStatus(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (/^(keep|open|active|unchanged|保持|继续|仍有效|未变)$/.test(s)) return 'keep';
    if (/^(progressed|progress|in_progress|ongoing|update|updated|推进|有进展|进行中)$/.test(s)) return 'progressed';
    if (/^(resolved|resolve|fulfilled|fulfill|done|closed|close|completed|complete|settled|已回收|已完成|已兑现|已解决|回收|兑现|完成)$/.test(s)) return 'resolved';
    if (/^(expired|expire|abandoned|abandon|cancelled|cancel|invalid|obsolete|dropped|void|已作废|已失效|作废|失效|取消)$/.test(s)) return 'expired';
    return '';
}

/** 应用副模型返回的 loop_audit 强制表态结果（keep / progressed / resolved / expired）。 */
export function applyLoopAuditDecisions(ledger, decisions = [], { floorRange = [1, 20], rawRelPath = '' } = {}) {
    const endFloor = Math.max(1, Math.floor(Number(floorRange?.[1]) || 1));
    const applied = [];
    const byId = new Map((ledger?.items || []).map((x) => [x.id.toLowerCase(), x]));
    const openLikeItems = (ledger?.items || []).filter((x) =>
        x.status === 'open' || x.status === 'progressed' || x.status === 'dormant'
    );

    for (const dec of decisions || []) {
        if (!dec || typeof dec !== 'object') continue;
        const idKey = String(dec.id || '').trim().replace(/^\[+|\]+$/g, '').toLowerCase();
        let item = idKey ? byId.get(idKey) : null;
        if (!item) {
            const fallbackQuery = String(dec.text || dec.note || '').trim();
            if (fallbackQuery.length >= 4) {
                const hits = openLikeItems.filter((x) => isSameLoopTopic(x.text, fallbackQuery));
                if (hits.length === 1) item = hits[0];
            }
        }
        if (!item) continue;

        const normSt = normalizeAuditDecisionStatus(dec.status);
        if (!normSt) continue;
        const fl = Math.max(1, Math.floor(Number(dec.floor) || endFloor));
        const note = String(dec.note || '').trim();
        const cite = rawRelPath ? `cite:${rawRelPath}#F${String(fl).padStart(4, '0')}` : item.cite;
        item.lastAuditedFloor = Math.max(item.lastAuditedFloor, endFloor);

        if (normSt === 'keep') {
            applied.push({ id: item.id, action: 'keep' });
        } else if (normSt === 'progressed') {
            item.status = 'progressed';
            item.lastProgressedFloor = Math.max(item.lastProgressedFloor, fl);
            item.evidenceFloor = fl;
            if (note) item.progressNote = note;
            if (cite) item.cite = cite;
            applied.push({ id: item.id, action: 'progressed', floor: fl, note });
        } else if (normSt === 'resolved') {
            item.status = 'resolved';
            item.closedFloor = fl;
            item.evidenceFloor = fl;
            if (note) item.progressNote = note;
            if (cite) item.cite = cite;
            applied.push({ id: item.id, action: 'resolved', floor: fl, note });
        } else if (normSt === 'expired') {
            item.status = 'expired';
            item.closedFloor = fl;
            item.evidenceFloor = fl;
            if (note) item.progressNote = note;
            if (cite) item.cite = cite;
            applied.push({ id: item.id, action: 'expired', floor: fl, note });
        }
    }
    return applied;
}

/** 纯代码确定性热度衰减：超期无进展自动退居 dormant，只影响每轮直通池，绝不删数据。 */
export function applyLoopDecay(ledger, {
    currentFloor = 0,
    immediateDecayFloors = 50,
    arcDecayFloors = 180
} = {}) {
    const cur = Math.max(0, Math.floor(Number(currentFloor) || 0));
    const immLimit = Math.max(0, Math.floor(Number(immediateDecayFloors) || 0));
    const arcLimit = Math.max(0, Math.floor(Number(arcDecayFloors) || 0));
    if (cur <= 0) return [];

    const decayed = [];
    for (const item of ledger?.items || []) {
        if (item.status !== 'open' && item.status !== 'progressed') continue;
        if (item.pinned || item.scope === 'long_term') continue;
        const limit = item.scope === 'immediate' ? immLimit : (item.scope === 'arc' ? arcLimit : 0);
        if (limit <= 0) continue;
        const age = cur - (item.lastProgressedFloor || item.createdFloor || 0);
        if (age >= limit) {
            item.status = 'dormant';
            decayed.push({ id: item.id, age, scope: item.scope });
        }
    }
    return decayed;
}

/** 前台发消息时从账本筛选「活跃相关未了之事」与「近期已完结反向提醒」。 */
export function selectLoopsForInjection(ledger, {
    focusNames = [],
    userQuery = '',
    currentFloor = 0,
    recentClosedWindow = 40,
    maxOpen = 4,
    maxRecentClosed = 3
} = {}) {
    const items = ledger?.items || [];
    if (items.length === 0) {
        return { openItems: [], recentClosedItems: [] };
    }
    const cur = Math.max(0, Math.floor(Number(currentFloor) || Number(ledger?.updatedThrough) || 0));
    const names = (focusNames || []).map((x) => String(x || '').trim()).filter(Boolean);
    const qTokens = extractLoopTokens(normalizeLoopText(userQuery));
    const matchByUserQuery = (item) => {
        if (qTokens.size === 0) return false;
        const itemText = `${item.text} ${item.progressNote || ''}`;
        const itemTokens = extractLoopTokens(normalizeLoopText(itemText));
        let hits = 0;
        for (const t of qTokens) {
            if (itemTokens.has(t)) hits++;
        }
        return hits >= 1;
    };
    const matchByFocus = (item) => names.some((n) => item.owners.includes(n) || item.text.includes(n));

    const openCandidates = [];
    for (const item of items) {
        if (item.status === 'open' || item.status === 'progressed') {
            if (item.pinned || matchByFocus(item) || matchByUserQuery(item)) {
                openCandidates.push(item);
            }
        } else if (item.status === 'dormant') {
            // 休眠项退出默认直通，仅当玩家本轮显式提及关键词时按需召回
            if (matchByUserQuery(item)) {
                openCandidates.push(item);
            }
        }
    }
    openCandidates.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastProgressedFloor - a.lastProgressedFloor);
    });

    const win = Math.max(0, Math.floor(Number(recentClosedWindow) || 0));
    const recentClosedCandidates = [];
    if (win > 0 && cur > 0) {
        for (const item of items) {
            if (item.status !== 'resolved' && item.status !== 'expired') continue;
            const closedAt = item.closedFloor || item.evidenceFloor || 0;
            if (closedAt <= 0) continue;
            const delta = cur - closedAt;
            if (delta < 0 || delta > win) continue;
            if (matchByFocus(item) || matchByUserQuery(item)) {
                recentClosedCandidates.push(item);
            }
        }
        recentClosedCandidates.sort((a, b) => (b.closedFloor - a.closedFloor));
    }

    return {
        openItems: openCandidates.slice(0, maxOpen),
        recentClosedItems: recentClosedCandidates.slice(0, maxRecentClosed)
    };
}

export function formatLoopInjectionLine(item, currentFloor = 0) {
    const tags = [`[${item.id}]`];
    if (item.pinned) tags.push('[置顶]');
    if (item.status === 'dormant') tags.push('[历史休眠]');
    const created = item.createdFloor > 0 ? `立于F${item.createdFloor}` : '';
    const cur = currentFloor > 0 ? `截至F${currentFloor}` : '';
    const ageNote = (created && cur) ? `（${created}，${cur}仍未完结）` : (created ? `（${created}）` : '');
    const prog = item.progressNote ? `｜进展：${item.progressNote}` : '';
    const ownerTag = item.owners.length ? `${item.owners.join('/')}：` : '';
    return `${tags.join('')} ${ownerTag}${item.text}${prog}${ageNote}`;
}

export function formatRecentClosedInjectionLine(item) {
    const verb = item.status === 'expired' ? '已作废失效' : '已履行完结';
    const at = item.closedFloor > 0 ? `于F${item.closedFloor}` : '';
    const note = item.progressNote ? `（${item.progressNote}）` : '';
    const ownerTag = item.owners.length ? `${item.owners.join('/')}：` : '';
    return `[${item.id}] ${ownerTag}${item.text} —— ${at}${verb}${note}`;
}

/** 将统一账本状态同源渲染回未锁定的 foreshadowing.md 与各角色页「未兑现约定」，保证工作台与 Obsidian 导出一致。 */
export function syncLedgerToMarkdownFiles(ledger, filesMap, { protectedLogs = [] } = {}) {
    const items = ledger?.items || [];
    const citeSuffix = (c) => (c ? ` ${c}` : '');

    // 1. 同源渲染 wiki/_meta/foreshadowing.md
    const fsPath = 'wiki/_meta/foreshadowing.md';
    if (filesMap[fsPath]) {
        try {
            const fsPage = parsePageMarkdown(filesMap[fsPath]);
            if (!isPageLocked(fsPage)) {
                const openSec = ensureSection(fsPage, '未回收伏笔');
                const resolvedSec = ensureSection(fsPage, '已回收伏笔');
                const openLines = [];
                const closedLines = [];
                for (const item of items) {
                    const pinTag = item.pinned ? '[置顶]' : '';
                    const dormTag = item.status === 'dormant' ? '[休眠]' : '';
                    const prog = item.progressNote ? `（进展：${item.progressNote}）` : '';
                    const ownerPrefix = item.owners.length && !item.owners.some((o) => item.text.includes(o))
                        ? `${item.owners.join('/')}：`
                        : '';
                    if (item.status === 'open' || item.status === 'progressed' || item.status === 'dormant') {
                        openLines.push(`[${item.id}][F${item.createdFloor || 0}]${pinTag}${dormTag} ${ownerPrefix}${item.text}${prog}${citeSuffix(item.cite)}`);
                    } else if (item.status === 'resolved') {
                        closedLines.push(`[${item.id}][回收于F${item.closedFloor || 0}] ${ownerPrefix}${item.text}${prog}${citeSuffix(item.cite)}`);
                    } else if (item.status === 'expired') {
                        closedLines.push(`[${item.id}][作废于F${item.closedFloor || 0}][已作废] ${ownerPrefix}${item.text}${prog}${citeSuffix(item.cite)}`);
                    }
                }
                if (!isSectionLocked(fsPage, '未回收伏笔')) {
                    openSec.content = formatSectionBullets(openLines);
                } else {
                    protectedLogs.push('小节已锁定，跳过账本同步 [foreshadowing##未回收伏笔]');
                }
                if (!isSectionLocked(fsPage, '已回收伏笔')) {
                    resolvedSec.content = formatSectionBullets(closedLines);
                }
                fsPage.frontmatter.updated_through = Math.max(
                    Number(fsPage.frontmatter.updated_through || 0),
                    Number(ledger.updatedThrough || 0)
                );
                filesMap[fsPath] = serializePageMarkdown(fsPage);
            }
        } catch { /* ignore */ }
    }

    // 2. 同源渲染各角色页「未兑现约定」（只列该角色名下仍未闭环的 promise/foreshadow）
    const activeByOwner = new Map();
    for (const item of items) {
        if (item.status !== 'open' && item.status !== 'progressed' && item.status !== 'dormant') continue;
        for (const owner of item.owners) {
            if (!activeByOwner.has(owner)) activeByOwner.set(owner, []);
            activeByOwner.get(owner).push(item);
        }
    }

    for (const relPath of Object.keys(filesMap)) {
        if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
        try {
            const page = parsePageMarkdown(filesMap[relPath]);
            if (isPageLocked(page) || isSectionLocked(page, '未兑现约定')) continue;
            const title = String(page.frontmatter?.title || '').trim();
            if (!title) continue;
            const owned = activeByOwner.get(title) || [];
            const promSec = page.sections.find((s) => s.heading === '未兑现约定');
            if (!promSec && owned.length === 0) continue;
            const sec = ensureSection(page, '未兑现约定');
            const lines = owned.map((item) => {
                const pinTag = item.pinned ? '[置顶]' : '';
                const dormTag = item.status === 'dormant' ? '[休眠]' : '';
                const prog = item.progressNote ? `（进展：${item.progressNote}）` : '';
                return `[${item.id}][F${item.createdFloor || 0}]${pinTag}${dormTag} ${item.text}${prog}${citeSuffix(item.cite)}`;
            });
            const nextContent = formatSectionBullets(lines);
            if (nextContent !== (sec.content || '')) {
                sec.content = nextContent;
                filesMap[relPath] = serializePageMarkdown(page);
            }
        } catch { /* ignore */ }
    }
}

/** 区间重编或无备份删楼时按楼层范围清理账本：删除创建于区间内的条目，并恢复在区间内被误关的旧条目。 */
export function purgeLedgerFloorRange(ledger, startFloor, endFloor) {
    if (!ledger || !Array.isArray(ledger.items)) return 0;
    const inRange = (n) => n >= startFloor && n <= endFloor;
    let changed = 0;
    const kept = [];
    for (const item of ledger.items) {
        if (item.createdFloor > 0 && inRange(item.createdFloor)) {
            changed++;
            continue;
        }
        if ((item.status === 'resolved' || item.status === 'expired') && item.closedFloor > 0 && inRange(item.closedFloor)) {
            item.status = 'open';
            item.closedFloor = 0;
            item.progressNote = '';
            changed++;
        }
        kept.push(item);
    }
    ledger.items = kept;
    return changed;
}

/** 重命名或合页时同步迁移账本中所有归属人名与文本双链。 */
export function renameOwnerInLedger(ledger, oldName, newName) {
    if (!ledger || !Array.isArray(ledger.items) || !oldName || !newName || oldName === newName) return 0;
    let count = 0;
    for (const item of ledger.items) {
        if (item.owners.includes(oldName)) {
            item.owners = Array.from(new Set(item.owners.map((o) => (o === oldName ? newName : o))));
            count++;
        }
        if (item.text.includes(`[[${oldName}]]`)) {
            item.text = item.text.replaceAll(`[[${oldName}]]`, `[[${newName}]]`);
            count++;
        }
    }
    return count;
}

function splitRenderedLoopLine(rawLine, stripOwners = []) {
    const info = parseWikiBullet(rawLine);
    let body = info.cleanBody;
    let progressNote = '';
    const progMatch = body.match(/（进展：([^）]+)）\s*$/);
    if (progMatch) {
        progressNote = progMatch[1].trim();
        body = body.slice(0, progMatch.index).trim();
    }
    if (Array.isArray(stripOwners) && stripOwners.length > 0) {
        const prefix = `${stripOwners.join('/')}：`;
        if (body.startsWith(prefix)) {
            body = body.slice(prefix.length).trim();
        }
    }
    return {
        ...info,
        text: body,
        progressNote
    };
}

function isCharacterMainPath(relPath) {
    return typeof relPath === 'string'
        && relPath.startsWith('wiki/characters/')
        && relPath.endsWith('.md')
        && !relPath.endsWith('-archive.md');
}

/**
 * 提交前跨入口一致性协调器：
 * 当人工编辑、维护助手、人物画像综合刷新或外部 Obsidian ZIP 导入直接改动了角色页「未兑现约定」或「foreshadowing.md」，
 * 而未同步修改 loops.json 时，自动将 Markdown 侧的增删改与重命名反向归并回统一账本并同源对齐，防止旧约定在下一批编译时复活。
 */
export function reconcileLedgerWithMarkdownDiff(prevFiles = {}, nextFiles = {}, {
    removedPromiseMode = 'delete',
    currentFloor = 0,
    forceMarkdownPriority = false,
    preserveExistingFlags = false,
    onCorrupt = 'preserve'
} = {}) {
    const cleanNext = {};
    for (const [k, v] of Object.entries(nextFiles || {})) {
        if (v !== null && v !== undefined) cleanNext[k] = v;
    }

    const prevHasLedger = Object.prototype.hasOwnProperty.call(prevFiles || {}, LOOPS_LEDGER_PATH) && prevFiles[LOOPS_LEDGER_PATH] !== undefined;
    const nextHasLedger = Object.prototype.hasOwnProperty.call(cleanNext, LOOPS_LEDGER_PATH) && cleanNext[LOOPS_LEDGER_PATH] !== undefined;
    if (!prevHasLedger && !nextHasLedger) {
        return { filesMap: cleanNext, reconciled: false };
    }

    // 损坏账本硬护栏：若原有账本已损坏且新文件未将其修复为合法 JSON，绝不反向重建覆盖原损坏账本
    const prevInspect = inspectLedger(prevFiles?.[LOOPS_LEDGER_PATH]);
    const nextInspect = inspectLedger(cleanNext[LOOPS_LEDGER_PATH]);
    if (prevInspect.status === 'corrupt' && nextInspect.status !== 'valid') {
        if (onCorrupt === 'throw') throw new Error(CORRUPT_WARNING);
        cleanNext[LOOPS_LEDGER_PATH] = prevFiles[LOOPS_LEDGER_PATH];
        return { filesMap: cleanNext, reconciled: false, corruptProtected: true, warning: CORRUPT_WARNING };
    }
    if (nextInspect.status === 'corrupt') {
        if (onCorrupt === 'throw') throw new Error(CORRUPT_WARNING);
        if (prevInspect.status === 'valid') {
            cleanNext[LOOPS_LEDGER_PATH] = prevFiles[LOOPS_LEDGER_PATH];
        }
        return { filesMap: cleanNext, reconciled: false, corruptProtected: true, warning: CORRUPT_WARNING };
    }

    const ledgerExplicitlyEdited = Boolean(
        nextHasLedger
        && prevHasLedger
        && cleanNext[LOOPS_LEDGER_PATH] !== prevFiles[LOOPS_LEDGER_PATH]
    );
    if (ledgerExplicitlyEdited && !forceMarkdownPriority) {
        return { filesMap: cleanNext, reconciled: false };
    }

    // 快速短路：检查是否存在任何角色页或 foreshadowing.md 变动
    const fsPath = 'wiki/_meta/foreshadowing.md';
    const allCharPaths = new Set([
        ...Object.keys(prevFiles || {}).filter(isCharacterMainPath),
        ...Object.keys(cleanNext).filter(isCharacterMainPath)
    ]);
    const fsTouched = forceMarkdownPriority || (prevFiles?.[fsPath] !== cleanNext[fsPath]);
    const changedCharPaths = [];
    for (const cp of allCharPaths) {
        if (forceMarkdownPriority || prevFiles?.[cp] !== cleanNext[cp]) {
            changedCharPaths.push(cp);
        }
    }
    if (!fsTouched && changedCharPaths.length === 0) {
        return { filesMap: cleanNext, reconciled: false };
    }

    const baseSource = prevHasLedger && !forceMarkdownPriority
        ? { ...cleanNext, [LOOPS_LEDGER_PATH]: prevFiles[LOOPS_LEDGER_PATH] }
        : cleanNext;
    const ledger = loadOrBootstrapLedger(baseSource);
    const flFallback = Math.max(0, Math.floor(Number(currentFloor || ledger.updatedThrough) || 0));
    let ledgerChanged = false;
    const touchedFromCharIds = new Set();

    // 1. 自动识别同路径改 title 或路径迁移的角色重命名
    const removedChars = [];
    const addedChars = [];
    for (const cp of changedCharPaths) {
        const oldMd = prevFiles?.[cp];
        const newMd = cleanNext[cp];
        if (oldMd && newMd) {
            const oldTitle = String(parsePageMarkdown(oldMd).frontmatter?.title || '').trim();
            const newTitle = String(parsePageMarkdown(newMd).frontmatter?.title || '').trim();
            if (oldTitle && newTitle && oldTitle !== newTitle) {
                if (renameOwnerInLedger(ledger, oldTitle, newTitle) > 0) ledgerChanged = true;
            }
        } else if (oldMd && !newMd) {
            const oldTitle = String(parsePageMarkdown(oldMd).frontmatter?.title || '').trim();
            if (oldTitle) removedChars.push({ relPath: cp, title: oldTitle });
        } else if (!oldMd && newMd) {
            const parsedNew = parsePageMarkdown(newMd);
            const newTitle = String(parsedNew.frontmatter?.title || '').trim();
            const aliases = Array.isArray(parsedNew.frontmatter?.aliases) ? parsedNew.frontmatter.aliases : [];
            if (newTitle) addedChars.push({ relPath: cp, title: newTitle, aliases });
        }
    }
    const renamedOldTitles = new Set();
    for (const rem of removedChars) {
        const hitAdd = addedChars.find((a) => a.aliases.includes(rem.title));
        if (hitAdd && rem.title !== hitAdd.title) {
            if (renameOwnerInLedger(ledger, rem.title, hitAdd.title) > 0) ledgerChanged = true;
            renamedOldTitles.add(rem.title);
        }
    }

    // 2. 协调被删除的角色页（非重命名）
    for (const rem of removedChars) {
        if (renamedOldTitles.has(rem.title)) continue;
        const keptItems = [];
        for (const item of ledger.items) {
            if (item.owners.includes(rem.title)) {
                item.owners = item.owners.filter((o) => o !== rem.title);
                ledgerChanged = true;
                if (item.owners.length === 0 && item.kind === 'promise') {
                    if (removedPromiseMode === 'resolve') {
                        item.status = 'resolved';
                        item.closedFloor = flFallback || item.lastProgressedFloor || item.createdFloor;
                        keptItems.push(item);
                    }
                    continue;
                }
            }
            keptItems.push(item);
        }
        ledger.items = keptItems;
    }

    // 3. 协调新增或修改了「未兑现约定」小节的角色页
    const isActiveStatus = (st) => st === 'open' || st === 'progressed' || st === 'dormant';
    for (const cp of changedCharPaths) {
        const newMd = cleanNext[cp];
        if (!newMd) continue;
        const newPage = parsePageMarkdown(newMd);
        const ownerTitle = String(newPage.frontmatter?.title || '').trim();
        if (!ownerTitle) continue;
        const newSec = newPage.sections.find((s) => s.heading === '未兑现约定');
        const newContent = String(newSec?.content || '').trim();

        if (!forceMarkdownPriority && prevFiles?.[cp]) {
            const oldPage = parsePageMarkdown(prevFiles[cp]);
            const oldSec = oldPage.sections.find((s) => s.heading === '未兑现约定');
            const oldContent = String(oldSec?.content || '').trim();
            if (oldContent === newContent) continue;
        }

        const oldBullets = prevFiles?.[cp]
            ? parseSectionBullets(parsePageMarkdown(prevFiles[cp]).sections.find((s) => s.heading === '未兑现约定')?.content || '')
            : [];
        const newBullets = parseSectionBullets(newContent);
        const prevOwnedActive = ledger.items.filter((x) => isActiveStatus(x.status) && x.owners.includes(ownerTitle));
        const keptIds = new Set();

        for (let idx = 0; idx < newBullets.length; idx++) {
            const parsedLine = splitRenderedLoopLine(newBullets[idx], [ownerTitle]);
            if (!parsedLine.text) continue;

            let hit = parsedLine.loopId
                ? ledger.items.find((x) => x.id.toLowerCase() === parsedLine.loopId.toLowerCase())
                : null;
            if (!hit) {
                hit = prevOwnedActive.find((x) => !keptIds.has(x.id) && isSameLoopTopic(x.text, parsedLine.text))
                    || ledger.items.find((x) => isActiveStatus(x.status) && !keptIds.has(x.id) && isSameLoopTopic(x.text, parsedLine.text));
            }
            // 同行数原地改写文案兜底：保留原条目 ID 与创建楼层
            if (!hit && oldBullets.length === newBullets.length && oldBullets[idx]) {
                const oldParsed = splitRenderedLoopLine(oldBullets[idx], [ownerTitle]);
                const oldHit = (oldParsed.loopId && prevOwnedActive.find((x) => x.id.toLowerCase() === oldParsed.loopId.toLowerCase()))
                    || prevOwnedActive.find((x) => !keptIds.has(x.id) && isSameLoopTopic(x.text, oldParsed.text));
                if (oldHit && !keptIds.has(oldHit.id)) hit = oldHit;
            }

            if (hit) {
                keptIds.add(hit.id);
                touchedFromCharIds.add(hit.id);
                if (!hit.owners.includes(ownerTitle)) {
                    hit.owners.push(ownerTitle);
                    ledgerChanged = true;
                }
                if (!isActiveStatus(hit.status)) {
                    hit.status = parsedLine.dormant ? 'dormant' : 'open';
                    hit.closedFloor = 0;
                    ledgerChanged = true;
                } else if (parsedLine.dormant && hit.status !== 'dormant') {
                    hit.status = 'dormant';
                    ledgerChanged = true;
                } else if (!preserveExistingFlags && !parsedLine.dormant && hit.status === 'dormant') {
                    hit.status = 'open';
                    ledgerChanged = true;
                }
                if (!preserveExistingFlags && Boolean(hit.pinned) !== Boolean(parsedLine.pinned)) {
                    hit.pinned = Boolean(parsedLine.pinned);
                    ledgerChanged = true;
                } else if (preserveExistingFlags && parsedLine.pinned && !hit.pinned) {
                    hit.pinned = true;
                    ledgerChanged = true;
                }
                if (hit.owners.length <= 1 && hit.text !== parsedLine.text) {
                    hit.text = parsedLine.text;
                    ledgerChanged = true;
                }
                if (parsedLine.progressNote && hit.progressNote !== parsedLine.progressNote) {
                    hit.progressNote = parsedLine.progressNote;
                    ledgerChanged = true;
                }
                if (parsedLine.cite && !hit.cite) {
                    hit.cite = parsedLine.cite;
                    ledgerChanged = true;
                }
            } else {
                const created = upsertLoopItem(ledger, {
                    id: parsedLine.loopId,
                    kind: 'promise',
                    owners: [ownerTitle],
                    text: parsedLine.text,
                    status: parsedLine.dormant ? 'dormant' : 'open',
                    pinned: parsedLine.pinned,
                    floor: parsedLine.floorNum ?? flFallback,
                    cite: parsedLine.cite
                });
                if (created) {
                    if (parsedLine.progressNote) created.progressNote = parsedLine.progressNote;
                    keptIds.add(created.id);
                    touchedFromCharIds.add(created.id);
                    ledgerChanged = true;
                }
            }
        }

        // 处理从该角色「未兑现约定」中被删掉或被画像刷新清掉的旧条目
        if (prevOwnedActive.some((x) => !keptIds.has(x.id))) {
            const nextItems = [];
            for (const item of ledger.items) {
                if (prevOwnedActive.includes(item) && !keptIds.has(item.id)) {
                    item.owners = item.owners.filter((o) => o !== ownerTitle);
                    ledgerChanged = true;
                    if (item.owners.length === 0 && item.kind === 'promise') {
                        if (removedPromiseMode === 'resolve') {
                            item.status = 'resolved';
                            item.closedFloor = flFallback || item.lastProgressedFloor || item.createdFloor;
                            nextItems.push(item);
                        }
                        continue;
                    }
                }
                nextItems.push(item);
            }
            ledger.items = nextItems;
        }
    }

    // 4. 协调全局 wiki/_meta/foreshadowing.md 的直接增删改（仅当 foreshadowing.md 本身被改动时触发）
    const fsActuallyEdited = prevFiles?.[fsPath] !== cleanNext[fsPath];
    if (fsActuallyEdited && cleanNext[fsPath]) {
        const fsPage = parsePageMarkdown(cleanNext[fsPath]);
        const openSec = fsPage.sections.find((s) => s.heading === '未回收伏笔');
        const resolvedSec = fsPage.sections.find((s) => s.heading === '已回收伏笔');
        const openBullets = openSec ? parseSectionBullets(openSec.content || '') : [];
        const closedBullets = resolvedSec ? parseSectionBullets(resolvedSec.content || '') : [];
        const seenFsIds = new Set();

        for (const line of openBullets) {
            const parsed = splitRenderedLoopLine(line);
            if (!parsed.text) continue;
            let hit = parsed.loopId
                ? ledger.items.find((x) => x.id.toLowerCase() === parsed.loopId.toLowerCase())
                : null;
            if (!hit) {
                hit = ledger.items.find((x) => !seenFsIds.has(x.id) && isSameLoopTopic(x.text, parsed.text));
            }
            if (hit) {
                seenFsIds.add(hit.id);
                const stripped = splitRenderedLoopLine(line, hit.owners);
                const nextSt = parsed.dormant ? 'dormant' : (hit.status === 'progressed' ? 'progressed' : 'open');
                if (hit.status !== nextSt) {
                    hit.status = nextSt;
                    hit.closedFloor = 0;
                    ledgerChanged = true;
                }
                if (Boolean(hit.pinned) !== Boolean(parsed.pinned)) {
                    hit.pinned = Boolean(parsed.pinned);
                    ledgerChanged = true;
                }
                if (stripped.text && hit.text !== stripped.text) {
                    hit.text = stripped.text;
                    ledgerChanged = true;
                }
            } else {
                const created = upsertLoopItem(ledger, {
                    id: parsed.loopId,
                    kind: 'foreshadow',
                    text: parsed.text,
                    status: parsed.dormant ? 'dormant' : 'open',
                    pinned: parsed.pinned,
                    floor: parsed.floorNum ?? flFallback,
                    cite: parsed.cite
                });
                if (created) {
                    seenFsIds.add(created.id);
                    ledgerChanged = true;
                }
            }
        }

        for (const line of closedBullets) {
            const parsed = splitRenderedLoopLine(line);
            if (!parsed.text) continue;
            const targetStatus = parsed.expired ? 'expired' : 'resolved';
            let hit = parsed.loopId
                ? ledger.items.find((x) => x.id.toLowerCase() === parsed.loopId.toLowerCase())
                : null;
            if (!hit) {
                hit = ledger.items.find((x) => !seenFsIds.has(x.id) && isSameLoopTopic(x.text, parsed.text));
            }
            if (hit) {
                seenFsIds.add(hit.id);
                if (hit.status !== targetStatus) {
                    hit.status = targetStatus;
                    hit.closedFloor = parsed.floorNum || hit.closedFloor || flFallback || hit.createdFloor;
                    ledgerChanged = true;
                }
            } else {
                const id = parsed.loopId || nextLoopId(ledger, 'fs');
                const created = normalizeItem({
                    id,
                    kind: 'foreshadow',
                    text: parsed.text,
                    status: targetStatus,
                    createdFloor: parsed.floorNum ?? flFallback,
                    closedFloor: parsed.floorNum ?? flFallback,
                    evidenceFloor: parsed.floorNum ?? flFallback,
                    cite: parsed.cite
                }, id);
                ledger.items.push(created);
                seenFsIds.add(created.id);
                ledgerChanged = true;
            }
        }

        // 在 foreshadowing.md 中被彻底删除的条目同步从账本清理，但绝不误删同批刚从角色页归并/新建的约定
        if (ledger.items.some((x) => !seenFsIds.has(x.id) && !touchedFromCharIds.has(x.id))) {
            ledger.items = ledger.items.filter((x) => seenFsIds.has(x.id) || touchedFromCharIds.has(x.id));
            ledgerChanged = true;
        }
    }

    if (!ledgerChanged) {
        return { filesMap: cleanNext, reconciled: false };
    }

    if (flFallback > ledger.updatedThrough) {
        ledger.updatedThrough = flFallback;
    }
    cleanNext[LOOPS_LEDGER_PATH] = serializeLedger(ledger);
    syncLedgerToMarkdownFiles(ledger, cleanNext);
    return { filesMap: cleanNext, reconciled: true, ledger };
}

const LEDGER_STATUS_RANK = { open: 1, progressed: 2, dormant: 2, resolved: 4, expired: 4 };

// 结构化三方合并 wiki/_meta/loops.json：按条目 id（兼同主题）融合两端改动，杜绝被 Markdown 行合并吞掉或拼坏 JSON
export function threeWayMergeLedgerJson(baseStr, currentStr, incomingStr) {
    if (incomingStr === undefined) return currentStr;
    if (currentStr === incomingStr) return currentStr;
    if (inspectLedger(currentStr).status === 'corrupt') throw new Error(CORRUPT_WARNING);
    if (currentStr === baseStr || currentStr === undefined) return incomingStr;

    const emptyLedger = () => ({ version: 1, updatedThrough: 0, items: [] });
    const parseSafe = (raw) => {
        if (!raw || typeof raw !== 'string') return emptyLedger();
        try {
            const obj = JSON.parse(raw);
            if (obj && typeof obj === 'object' && Array.isArray(obj.items)) {
                return {
                    version: 1,
                    updatedThrough: Math.max(0, Number(obj.updatedThrough) || 0),
                    items: obj.items
                        .map((x, idx) => normalizeItem(x, `lp-${String(idx + 1).padStart(3, '0')}`))
                        .filter((x) => x.text.length > 0)
                };
            }
        } catch { /* ignore */ }
        return null;
    };

    const baseL = parseSafe(baseStr) || emptyLedger();
    const curL = parseSafe(currentStr);
    const inL = parseSafe(incomingStr);
    if (!curL) return incomingStr;
    if (!inL) return currentStr;

    const baseById = new Map(baseL.items.map((x) => [x.id, x]));
    const mergedById = new Map(curL.items.map((x) => [x.id, { ...x, owners: [...(x.owners || [])] }]));

    for (const inItem of inL.items) {
        const baseItem = baseById.get(inItem.id);
        let target = mergedById.get(inItem.id);
        if (!target) {
            // 若 base 中原本存在但 current 已显式删除，尊重 current 删除决策；否则属于 incoming 新增条目，合入
            if (baseItem) continue;
            // 防止不同批次对同一主题分配了不同 id
            const sameTopic = Array.from(mergedById.values()).find((x) => isSameLoopTopic(x.text, inItem.text));
            if (sameTopic) {
                target = sameTopic;
            } else {
                mergedById.set(inItem.id, { ...inItem, owners: [...(inItem.owners || [])] });
                continue;
            }
        }

        // 合并 owners 并集
        const ownerSet = new Set([...(target.owners || []), ...(inItem.owners || [])]);
        target.owners = Array.from(ownerSet);

        // 状态按演进级别合并：终态（resolved/expired）与更新楼层更高者胜出
        const curRank = LEDGER_STATUS_RANK[target.status] || 1;
        const inRank = LEDGER_STATUS_RANK[inItem.status] || 1;
        const curFresh = Math.max(target.closedFloor || 0, target.lastProgressedFloor || 0, target.evidenceFloor || 0, target.createdFloor || 0);
        const inFresh = Math.max(inItem.closedFloor || 0, inItem.lastProgressedFloor || 0, inItem.evidenceFloor || 0, inItem.createdFloor || 0);
        if (inRank > curRank || (inRank === curRank && inFresh > curFresh)) {
            target.status = inItem.status;
            target.closedFloor = Math.max(target.closedFloor || 0, inItem.closedFloor || 0);
        }
        target.lastProgressedFloor = Math.max(target.lastProgressedFloor || 0, inItem.lastProgressedFloor || 0);
        target.evidenceFloor = Math.max(target.evidenceFloor || 0, inItem.evidenceFloor || 0);
        if (inItem.pinned && !baseItem?.pinned) target.pinned = true;
        if (inItem.progressNote && inItem.progressNote !== baseItem?.progressNote && (!target.progressNote || inFresh >= curFresh)) {
            target.progressNote = inItem.progressNote;
        }
        if (inItem.cite && !target.cite) target.cite = inItem.cite;
    }

    // 处理 incoming 相对 base 显式删除且 current 未改动的条目
    const inIds = new Set(inL.items.map((x) => x.id));
    for (const [id, bItem] of baseById.entries()) {
        if (!inIds.has(id) && mergedById.has(id)) {
            const curItem = mergedById.get(id);
            if (JSON.stringify(curItem) === JSON.stringify(bItem)) {
                mergedById.delete(id);
            }
        }
    }

    return serializeLedger({
        version: 1,
        updatedThrough: Math.max(curL.updatedThrough || 0, inL.updatedThrough || 0),
        items: Array.from(mergedById.values())
    });
}
