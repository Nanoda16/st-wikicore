// 轻量事件身份索引（wiki/_meta/event-links.json）：
// 仅在写路径编译、时间线梳理回写、删楼清理、合页重命名与三方合并时按需加载；
// 前台读路径绝不读取此文件，保证读路径毫秒级响应且 Markdown 页面保持纯粹可读。

import { extractBulletFloor, parsePageMarkdown, parseSectionBullets } from './markdown-ast.js';
import { normalizePageId } from './vault-manager.js';

export const EVENT_LINKS_PATH = 'wiki/_meta/event-links.json';
const EVENT_LINKS_VERSION = 1;

/** 确定性 8 位 16 进制 FNV-1a 哈希，用于生成跨运行时一致的事件正文指纹。 */
export function fnv1a8(text = '') {
    const s = String(text || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

/** 剥离楼层号、回忆/同步视角/取代/消解/时间坐标标签与 cite 溯源，提取纯净事件语义正文。 */
export function normalizeEventBody(rawLine = '') {
    return stripEventMetadata(rawLine, /^\[(?!\[)[^\]]{1,48}\]\s*/);
}

function stripEventMetadata(rawLine, leadingTagRe) {
    let s = String(rawLine || '').trim();
    s = s.replace(/^[-*]\s+/, '');
    s = s.replace(/\s+cite:\S+/gi, '').trim();
    // 剥离开头所有连续方括号元数据标签（如 [F12] [同步视角·夜] [过往回忆·三年前] [已被F24取代]）
    while (leadingTagRe.test(s)) {
        s = s.replace(leadingTagRe, '');
    }
    return s.replace(/\s+/g, ' ').trim();
}

/** 按最长正名或别名剥离一次句首主语（忽略单字别名以防误切普通句首），保留正文中的其余人名。 */
export function stripLeadingEntityName(body = '', names = []) {
    const text = String(body ?? '');
    const start = text.replace(/^[\s"'“”‘’「」『』]+/, '');
    const name = names.map((value) => String(value ?? '').trim()).filter((value) => value.length >= 2)
        .sort((a, b) => b.length - a.length)
        .find((candidate) => start.startsWith(candidate));
    return name ? start.slice(name.length).replace(/^[\s:：,，、]+/, '') : text;
}

function canonicalizeEventBody(body) {
    return body.replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·—]/g, '').toLowerCase();
}

function canonicalizeLegacyEventBody(body) {
    return body.replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, '').toLowerCase();
}

/** 计算事件纯净正文指纹（忽略装饰标点、书名号与空白差异，保留正负号等语义符号）。 */
export function computeEventFingerprint(rawLine = '') {
    const body = canonicalizeEventBody(normalizeEventBody(rawLine));
    return body ? fnv1a8(body) : '';
}

/** 重现旧版的句首标签剥离与标点清洗行为，仅用于读取历史索引。 */
export function computeLegacyEventFingerprint(rawLine = '') {
    const body = canonicalizeLegacyEventBody(stripEventMetadata(rawLine, /^\[[^\]]{1,48}\]\s*/));
    return body ? fnv1a8(body) : '';
}

const NON_TIME_EVENT_TAG_RE = /^(?:F0*\d+|dream|imagination|lie|rumor|flashback|过往回忆|同步视角|秘密已曝光|已消解(?:·F\d+)?|已被F\d+取代|lp-[^\]]+|fs-[^\]]+|回收于F\d+|作废于F\d+)$/i;

/** 提取事件行句首元标签中的剧情时间坐标（如 [晨]、[同步视角·夜]、[过往回忆·三年前]）。 */
export function extractEventTimeTag(rawLine = '') {
    let s = String(rawLine || '').trim().replace(/^[-*]\s+/, '');
    while (/^\[(?!\[)[^\]]{1,48}\]\s*/.test(s)) {
        const m = s.match(/^\[(?!\[)([^\]]{1,48})\]\s*/);
        if (!m) break;
        const inner = m[1].trim();
        s = s.slice(m[0].length);
        const compound = inner.match(/^(?:同步视角|过往回忆)[·•]\s*(.+)$/);
        if (compound) return compound[1].trim();
        if (inner && !NON_TIME_EVENT_TAG_RE.test(inner)) return inner;
    }
    return '';
}

function leadingLinkedSubject(line) {
    return normalizeEventBody(line).match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/)?.[1]?.trim() || '';
}

function completeEventSummary(summary) {
    const body = normalizeEventBody(summary);
    return body.startsWith(']') ? '' : body;
}

function supportsLegacySubject(event, line, sameFloor = []) {
    const subject = normalizePageId(leadingLinkedSubject(line));
    if (!subject) return false;
    const actors = new Set((event.actors || []).map(normalizePageId).filter(Boolean));
    if (actors.size) return actors.size === 1 && actors.has(subject);
    const targets = new Set((event.targets || []).map((target) => target.relPath).filter(Boolean));
    return targets.size === 1 && normalizePageId([...targets][0]) === subject
        && !sameFloor.some((other) => other !== event && (other.fingerprint === event.fingerprint
            || computeLegacyEventFingerprint(other.summary) === event.fingerprint));
}

function canReuseEventId(event, summary, fingerprint, sameFloor) {
    const indexedSummary = completeEventSummary(event.summary);
    if (indexedSummary) return computeEventFingerprint(indexedSummary) === fingerprint;
    if (!event.summary) return !event.fingerprint || event.fingerprint === fingerprint;
    if (event.summary === summary) return event.fingerprint === fingerprint;
    return event.fingerprint === computeLegacyEventFingerprint(summary) && supportsLegacySubject(event, summary, sameFloor);
}

function splitEventSubject(line, names) {
    const text = normalizeEventBody(line);
    const link = text.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/);
    if (link) return { subject: normalizePageId(link[1]), body: text.slice(link[0].length).trim() };
    const body = stripLeadingEntityName(text, names);
    const subject = body === text ? '' : text.slice(0, text.length - body.length).replace(/[\s:：,，、]+$/, '');
    return { subject: normalizePageId(subject), body };
}

/** 查询可省略已知主语，或精确引用事实的起始分句。 */
export function matchesEventQuery(query, bullet, names = [], { allowExcerpt = false } = {}) {
    const source = normalizeEventBody(query);
    const fact = normalizeEventBody(bullet);
    if (!source || !fact) return false;
    if (canonicalizeEventBody(source) === canonicalizeEventBody(fact)) return true;
    const knownNames = [...names, leadingLinkedSubject(source), leadingLinkedSubject(fact)];
    const a = splitEventSubject(source, knownNames);
    const b = splitEventSubject(fact, knownNames);
    if (a.subject && b.subject && a.subject !== b.subject) return false;
    if (a.subject && !b.subject && !names.some((name) => normalizePageId(name) === a.subject)) return false;
    const action = canonicalizeEventBody(a.body);
    if (!action) return false;
    if (action === canonicalizeEventBody(b.body)) return true;
    if (!allowExcerpt || action.length < 4 || (a.subject && !b.subject)) return false;
    const [clause] = b.body.split(/[，,。；;！？!?]/, 1);
    return canonicalizeEventBody(clause) === action;
}

/** 完整正文可消歧历史指纹。同一楼层内仍有多条命中时可结合剧情时间标签消歧，仍不唯一则停止。 */
export function matchBulletFingerprint(bullets, fingerprint, { floor = 0, sourceText = '', storyTime = '' } = {}) {
    const sourceFp = computeEventFingerprint(sourceText);
    if (sourceFp && sourceFp !== fingerprint && computeLegacyEventFingerprint(sourceText) !== fingerprint) {
        return { status: 'conflict', index: -1 };
    }
    const wantedTime = String(storyTime || '').trim();
    const passes = sourceFp
        ? [[computeEventFingerprint, sourceFp]]
        : [[computeEventFingerprint, fingerprint], [computeLegacyEventFingerprint, fingerprint]];
    for (const [compute, expected] of passes) {
        const hits = [];
        for (let i = 0; expected && i < bullets.length; i++) {
            if ((floor > 0 && extractBulletFloor(bullets[i], 0) !== floor) || compute(bullets[i]) !== expected) continue;
            hits.push(i);
        }
        if (hits.length === 1) {
            const bTime = extractEventTimeTag(bullets[hits[0]]);
            if (wantedTime && bTime && bTime !== wantedTime) continue;
            return { status: 'matched', index: hits[0] };
        }
        if (hits.length > 1) {
            if (wantedTime) {
                const timeHits = hits.filter((idx) => extractEventTimeTag(bullets[idx]) === wantedTime);
                if (timeHits.length === 1) return { status: 'matched', index: timeHits[0] };
            }
            return { status: 'ambiguous', index: -1 };
        }
    }
    return { status: sourceFp ? 'conflict' : 'none', index: -1 };
}

/** 已知事件 ID 时只允许通过事件身份定位，楼层与正文冲突都会终止匹配。 */
export function matchIndexedEventBullet(bullets, event, {
    fingerprint = event.fingerprint, sourceText = '', floor = 0, names = [], sameFloor = []
} = {}) {
    const summary = completeEventSummary(event.summary);
    const conflict = { status: 'conflict', index: -1 };
    if (floor > 0 && event.floor > 0 && floor !== event.floor) return conflict;
    const query = normalizeEventBody(sourceText);
    const queryTime = extractEventTimeTag(sourceText);
    const eventTime = String(event.storyTime || '').trim();
    if (queryTime && eventTime && queryTime !== eventTime) return conflict;
    const knownNames = [...names, ...(event.actors || []), ...(event.witnesses || [])];
    const explains = (text) => fingerprint && (computeEventFingerprint(text) === fingerprint
        || computeLegacyEventFingerprint(text) === fingerprint);
    const source = [summary, query].find(explains) || '';
    const eventFloor = event.floor || floor;
    if (!summary && normalizeEventBody(event.summary).startsWith(']')) {
        const matches = [];
        for (let i = 0; i < bullets.length; i++) {
            const bullet = bullets[i];
            if ((eventFloor > 0 && extractBulletFloor(bullet, 0) !== eventFloor) || !explains(bullet)
                || !supportsLegacySubject(event, bullet, sameFloor)) continue;
            matches.push(i);
        }
        if (matches.length > 1) return { status: 'ambiguous', index: -1 };
        if (!matches.length || (query && !matchesEventQuery(query, bullets[matches[0]], knownNames, { allowExcerpt: true }))) return conflict;
        return { status: 'matched', index: matches[0] };
    }
    const match = matchBulletFingerprint(bullets, fingerprint, { floor: eventFloor, sourceText: source, storyTime: queryTime || eventTime });
    if (match.status === 'matched' && query && !matchesEventQuery(query, bullets[match.index], knownNames, { allowExcerpt: true })) return conflict;
    return match;
}

function sameSemanticEventBody(a, b) {
    const norm = (text) => normalizeEventBody(text)
        .replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·—]/g, '')
        .toLowerCase();
    const na = norm(a);
    const nb = norm(b);
    return Boolean(na && nb && na === nb);
}

function isCompatibleEventRecord(existing, { summary = '', reality = '', storyTime = '', allowTimeUpdate = false } = {}) {
    if (!existing) return false;
    const existingComplete = completeEventSummary(existing.summary);
    if (existingComplete && summary && !sameSemanticEventBody(existingComplete, summary)) {
        return false;
    }
    if (reality && existing.reality && existing.reality !== reality) return false;
    if (!allowTimeUpdate) {
        const aTime = String(existing.storyTime || '').trim();
        const bTime = String(storyTime || '').trim();
        if (aTime && bTime && aTime !== bTime) return false;
    }
    return true;
}

function findIndexedFingerprint(events, line, fp, meta = null) {
    const exact = events.filter((e) => {
        const complete = completeEventSummary(e.summary);
        return e.fingerprint === fp
            && computeEventFingerprint(complete) === fp
            && sameSemanticEventBody(complete, line)
            && (!meta || isCompatibleEventRecord(e, { ...meta, summary: line }));
    });
    if (exact.length) return { status: exact.length === 1 ? 'matched' : 'ambiguous', event: exact.length === 1 ? exact[0] : null };

    const legacyFp = computeLegacyEventFingerprint(line);
    if (legacyFp && legacyFp !== fp) {
        const legacy = events.filter((e) => e.fingerprint === legacyFp);
        if (legacy.length > 1) return { status: 'ambiguous', event: null };
        const [event] = legacy;
        if (event) {
            const summary = completeEventSummary(event.summary);
            const matches = (summary
                ? (computeEventFingerprint(summary) === fp && sameSemanticEventBody(summary, line))
                : supportsLegacySubject(event, line, events))
                && (!meta || isCompatibleEventRecord(event, { ...meta, summary: line }));
            return { status: matches ? 'matched' : 'conflict', event: matches ? event : null };
        }
    }
    return { status: events.some((e) => e.fingerprint === fp) ? 'conflict' : 'none', event: null };
}

/** 生成稳定事件 ID：同楼层同指纹事件重试或拆批时复用同一 ID。 */
export function makeEventId(floor, summaryOrLine) {
    const fl = String(Math.max(0, Math.floor(Number(floor) || 0))).padStart(4, '0');
    const fp = computeEventFingerprint(summaryOrLine) || fnv1a8(`${fl}:${summaryOrLine}`);
    return `evt_${fl}_${fp}`;
}

function allocateEventId(baseId, hasId) {
    let id = baseId;
    for (let suffix = 2; hasId(id); suffix++) id = `${baseId}_${suffix}`;
    return id;
}

export function createEmptyEventLinks(updatedThrough = 0) {
    return {
        version: EVENT_LINKS_VERSION,
        updatedThrough: Math.max(0, Number(updatedThrough) || 0),
        events: []
    };
}

/** 区分缺失、损坏、正常三种状态；损坏时绝不静默返回空索引去覆盖原文件。 */
export function inspectEventLinks(rawJson) {
    if (rawJson === undefined || rawJson === null || String(rawJson).trim() === '') {
        return { status: 'missing', index: createEmptyEventLinks(0), error: '' };
    }
    try {
        const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.events)) {
            return { status: 'corrupt', index: null, error: '事件索引缺少 events 数组' };
        }
        const events = [];
        for (const item of parsed.events) {
            if (!item || typeof item !== 'object' || !item.id) continue;
            events.push({
                id: String(item.id),
                floor: Math.max(0, Math.floor(Number(item.floor) || 0)),
                reality: String(item.reality || 'fact'),
                temporal: String(item.temporal || 'present'),
                storyTime: String(item.storyTime || ''),
                summary: String(item.summary || ''),
                fingerprint: String(item.fingerprint || computeEventFingerprint(item.summary || '')),
                actors: Array.isArray(item.actors) ? item.actors.map(String).filter(Boolean) : [],
                witnesses: Array.isArray(item.witnesses) ? item.witnesses.map(String).filter(Boolean) : [],
                targets: Array.isArray(item.targets)
                    ? item.targets
                        .filter((t) => t && t.relPath)
                        .map((t) => ({
                            relPath: String(t.relPath),
                            section: String(t.section || '已知事实'),
                            fingerprint: String(t.fingerprint || item.fingerprint || '')
                        }))
                    : [],
                supersededByFloor: Number(item.supersededByFloor || 0) || 0
            });
        }
        return {
            status: 'valid',
            index: {
                version: EVENT_LINKS_VERSION,
                updatedThrough: Math.max(0, Number(parsed.updatedThrough) || 0),
                events
            },
            error: ''
        };
    } catch (err) {
        return { status: 'corrupt', index: null, error: err?.message || 'JSON 解析失败' };
    }
}

export function serializeEventLinks(index) {
    const clean = {
        version: EVENT_LINKS_VERSION,
        updatedThrough: Math.max(0, Number(index?.updatedThrough) || 0),
        events: Array.isArray(index?.events)
            ? [...index.events].sort((a, b) => (a.floor - b.floor) || String(a.id).localeCompare(String(b.id)))
            : []
    };
    return JSON.stringify(clean, null, 2);
}

/** 幂等写入或更新单条事件记录，保留已有 targets 与 ID，支持重试/拆批复用。 */
export function upsertEventLink(index, {
    id = '',
    floor = 0,
    reality = 'fact',
    temporal = 'present',
    storyTime = '',
    summary = '',
    actors = [],
    witnesses = [],
    targets = [],
    supersededByFloor = 0
} = {}) {
    if (!index || !Array.isArray(index.events)) return null;
    const fl = Math.max(0, Math.floor(Number(floor) || 0));
    const cleanSummary = normalizeEventBody(summary);
    if (!fl || !cleanSummary) return null;
    const fp = computeEventFingerprint(cleanSummary);
    const sameFloor = index.events.filter((e) => e.floor === fl);
    const byId = id && index.events.find((e) => e.id === id);
    if (byId && byId.floor !== fl) return null;
    const legacyFp = computeLegacyEventFingerprint(summary);
    const meta = { reality: reality || 'fact', storyTime: storyTime || '', allowTimeUpdate: Boolean(byId) };
    const acceptsId = byId && canReuseEventId(byId, cleanSummary, fp, sameFloor) && isCompatibleEventRecord(byId, { ...meta, summary: cleanSummary });
    const indexedLookup = acceptsId ? { status: 'matched', event: byId } : findIndexedFingerprint(sameFloor, summary, fp, { ...meta, allowTimeUpdate: false });
    let existing = indexedLookup.event;
    const mergeUnique = (a = [], b = []) => Array.from(new Set([...a, ...b].map(String).filter(Boolean)));
    const mergeTargets = (oldList = [], newList = []) => {
        const map = new Map();
        for (const t of oldList) {
            if (t?.relPath) map.set(t.relPath, { relPath: t.relPath, section: t.section || '已知事实', fingerprint: t.fingerprint || fp });
        }
        for (const t of newList) {
            if (t?.relPath) map.set(t.relPath, { relPath: t.relPath, section: t.section || '已知事实', fingerprint: t.fingerprint || fp });
        }
        return Array.from(map.values());
    };

    if (existing) {
        const migrate = legacyFp && legacyFp !== fp && existing.fingerprint === legacyFp;
        existing.reality = reality || existing.reality;
        existing.temporal = temporal || existing.temporal;
        if (storyTime) existing.storyTime = storyTime;
        if (migrate || cleanSummary.length >= String(existing.summary || '').length) existing.summary = cleanSummary;
        if (migrate || !existing.fingerprint) existing.fingerprint = fp;
        if (migrate) {
            for (const target of existing.targets || []) {
                if (target.fingerprint === legacyFp) target.fingerprint = fp;
            }
        }
        existing.actors = mergeUnique(existing.actors, actors);
        existing.witnesses = mergeUnique(existing.witnesses, witnesses);
        existing.targets = mergeTargets(existing.targets, targets);
        if (supersededByFloor > 0) existing.supersededByFloor = supersededByFloor;
    } else {
        if (sameFloor.some((e) => e.fingerprint === fp
            && computeEventFingerprint(completeEventSummary(e.summary)) === fp
            && isCompatibleEventRecord(e, { ...meta, summary: cleanSummary, allowTimeUpdate: false }))) {
            return null;
        }
        // 已迁移事件或同指纹不同语义/时间事件需要独立的 ID 才能安全共存与重试。
        const baseId = (byId ? '' : id) || makeEventId(fl, cleanSummary);
        const eventId = allocateEventId(baseId, (candidate) => index.events.some((e) => e.id === candidate));
        existing = {
            id: eventId,
            floor: fl,
            reality: reality || 'fact',
            temporal: temporal || 'present',
            storyTime: storyTime || '',
            summary: cleanSummary,
            fingerprint: fp,
            actors: mergeUnique([], actors),
            witnesses: mergeUnique([], witnesses),
            targets: mergeTargets([], targets),
            supersededByFloor: Number(supersededByFloor || 0) || 0
        };
        index.events.push(existing);
    }
    index.updatedThrough = Math.max(Number(index.updatedThrough || 0), fl);
    return existing;
}

/** 按时间线行（floor + sourceLine）在事件索引中查找精确匹配的事件记录。 */
export function findEventLinkByTimelineLine(index, floor, sourceLine) {
    return locateEventLinkByTimelineLine(index, floor, sourceLine).event;
}

export function locateEventLinkByTimelineLine(index, floor, sourceLine) {
    const none = { status: 'none', event: null };
    if (!index || !Array.isArray(index.events)) return none;
    const fl = Math.max(0, Math.floor(Number(floor) || 0));
    const fp = computeEventFingerprint(sourceLine);
    if (!fl || !fp) return none;
    const sameFloor = index.events.filter((e) => e.floor === fl);
    if (sameFloor.length === 0) return none;
    const sourceTime = extractEventTimeTag(sourceLine);
    const indexed = findIndexedFingerprint(sameFloor, sourceLine, fp, sourceTime ? { storyTime: sourceTime } : null);
    if (indexed.status !== 'none') return indexed;
    // 兼容仅省略事件主语正名的精确匹配（且必须唯一）
    const matchedByStrip = sameFloor.filter((e) => {
        const names = [...(e.actors || []), ...(e.witnesses || [])];
        const summary = completeEventSummary(e.summary);
        const timeOk = !sourceTime || !e.storyTime || e.storyTime === sourceTime;
        return summary && timeOk && matchesEventQuery(sourceLine, summary, names);
    });
    if (matchedByStrip.length > 1) return { status: 'ambiguous', event: null };
    return matchedByStrip.length === 1 ? { status: 'matched', event: matchedByStrip[0] } : none;
}

/** 按楼层范围清理事件索引（用于删楼漂移对齐与区间重编）。 */
export function purgeEventLinksFloorRange(index, startFloor, endFloor) {
    if (!index || !Array.isArray(index.events)) return 0;
    const before = index.events.length;
    index.events = index.events.filter((e) => !(e.floor >= startFloor && e.floor <= endFloor));
    if (index.updatedThrough >= startFloor && index.updatedThrough <= endFloor) {
        index.updatedThrough = Math.max(0, startFloor - 1);
    }
    return before - index.events.length;
}

/** 实体合页或重命名时同步迁移事件索引里的目标路径与人物正名。 */
export function remapEventLinksEntity(index, { oldRelPath = '', newRelPath = '', oldTitle = '', newTitle = '' } = {}) {
    if (!index || !Array.isArray(index.events)) return 0;
    let touched = 0;
    for (const ev of index.events) {
        let evChanged = false;
        if (oldTitle && newTitle && oldTitle !== newTitle) {
            for (const field of ['actors', 'witnesses']) {
                if (Array.isArray(ev[field]) && ev[field].includes(oldTitle)) {
                    ev[field] = Array.from(new Set(ev[field].map((n) => (n === oldTitle ? newTitle : n))));
                    evChanged = true;
                }
            }
        }
        if (oldRelPath && newRelPath && oldRelPath !== newRelPath && Array.isArray(ev.targets)) {
            const map = new Map();
            let pathHit = false;
            for (const t of ev.targets) {
                const rp = t.relPath === oldRelPath ? newRelPath : t.relPath;
                if (t.relPath === oldRelPath) pathHit = true;
                if (!map.has(rp)) map.set(rp, { ...t, relPath: rp });
            }
            if (pathHit) {
                ev.targets = Array.from(map.values());
                evChanged = true;
            }
        }
        if (evChanged) touched += 1;
    }
    return touched;
}

/** 结构化三方合并 wiki/_meta/event-links.json，避免被 Markdown 合并器破坏 JSON。 */
export function threeWayMergeEventLinksJson(baseJson, currentJson, incomingJson) {
    const curCheck = inspectEventLinks(currentJson);
    const inCheck = inspectEventLinks(incomingJson);
    if (curCheck.status === 'corrupt') return currentJson;
    if (inCheck.status !== 'valid') return currentJson ?? incomingJson;
    if (curCheck.status !== 'valid') return serializeEventLinks(inCheck.index);

    const baseCheck = inspectEventLinks(baseJson);
    const baseIds = new Set(baseCheck.status === 'valid' ? baseCheck.index.events.map((e) => e.id) : []);
    const merged = createEmptyEventLinks(Math.max(curCheck.index.updatedThrough, inCheck.index.updatedThrough));
    const map = new Map();
    const incomingIds = new Set(inCheck.index.events.map((e) => e.id));
    for (const e of curCheck.index.events) {
        map.set(e.id, { ...e, actors: [...e.actors], witnesses: [...e.witnesses], targets: e.targets.map((t) => ({ ...t })) });
    }
    for (const e of inCheck.index.events) {
        if (map.has(e.id)) {
            const cur = map.get(e.id);
            const summary = completeEventSummary(e.summary);
            const fingerprint = computeEventFingerprint(e.summary);
            const sameFloor = [...map.values()].filter((item) => item.floor === e.floor);
            const diverged = completeEventSummary(cur.summary) && summary && cur.fingerprint !== e.fingerprint;
            const compatible = isCompatibleEventRecord(cur, {
                summary: e.summary,
                reality: e.reality,
                storyTime: e.storyTime,
                allowTimeUpdate: false
            });
            if (!diverged && compatible && cur.floor === e.floor && canReuseEventId(cur, normalizeEventBody(e.summary), fingerprint, sameFloor)) {
                upsertEventLink({ events: [cur] }, e);
            } else if (summary) {
                const baseId = makeEventId(e.floor, e.summary);
                const targets = e.targets.map((target) => target.fingerprint === e.fingerprint
                    ? { ...target, fingerprint } : target);
                const sameEvent = sameFloor.find((item) => item.fingerprint === fingerprint
                    && computeEventFingerprint(completeEventSummary(item.summary)) === fingerprint
                    && isCompatibleEventRecord(item, {
                        summary: e.summary,
                        reality: e.reality,
                        storyTime: e.storyTime,
                        allowTimeUpdate: false
                    }));
                if (sameEvent) {
                    upsertEventLink({ events: [sameEvent] }, { ...e, id: sameEvent.id, targets });
                } else {
                    const id = allocateEventId(baseId, (candidate) => map.has(candidate) || incomingIds.has(candidate));
                    map.set(id, { ...e, id, fingerprint, targets });
                }
            }
        } else if (!baseIds.has(e.id)) {
            map.set(e.id, { ...e, actors: [...e.actors], witnesses: [...e.witnesses], targets: e.targets.map((t) => ({ ...t })) });
        }
    }
    merged.events = Array.from(map.values());
    return serializeEventLinks(merged);
}

/** 校验目标人物页某小节中是否仍存在未改动的指定指纹条目（防止覆盖人工手改）。 */
export function findBulletIndexByFingerprint(pageOrMarkdown, sectionHeading, fingerprint, floor = 0, sourceText = '') {
    const page = typeof pageOrMarkdown === 'string' ? parsePageMarkdown(pageOrMarkdown) : pageOrMarkdown;
    const sec = page?.sections?.find((s) => s.heading === sectionHeading);
    if (!sec || !fingerprint) return -1;
    const bullets = parseSectionBullets(sec.content || '');
    return matchBulletFingerprint(bullets, fingerprint, { floor, sourceText }).index;
}
