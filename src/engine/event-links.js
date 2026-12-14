// 轻量事件身份索引（wiki/_meta/event-links.json）：
// 仅在写路径编译、时间线梳理回写、删楼清理、合页重命名与三方合并时按需加载；
// 前台读路径绝不读取此文件，保证读路径毫秒级响应且 Markdown 页面保持纯粹可读。

import { parsePageMarkdown, parseSectionBullets } from './markdown-ast.js';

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
    let s = String(rawLine || '').trim();
    s = s.replace(/^[-*]\s+/, '');
    s = s.replace(/\s+cite:\S+/gi, '').trim();
    // 剥离开头所有连续方括号元数据标签（如 [F12] [同步视角·夜] [过往回忆·三年前] [已被F24取代]）
    while (/^\[[^\]]{1,48}\]\s*/.test(s)) {
        s = s.replace(/^\[[^\]]{1,48}\]\s*/, '');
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
    return body.replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, '').toLowerCase();
}

/** 计算事件纯净正文指纹（忽略标点、书名号与空白差异）。 */
export function computeEventFingerprint(rawLine = '') {
    const body = canonicalizeEventBody(normalizeEventBody(rawLine));
    return body ? fnv1a8(body) : '';
}

/** 生成稳定事件 ID：同楼层同指纹事件重试或拆批时复用同一 ID。 */
export function makeEventId(floor, summaryOrLine) {
    const fl = String(Math.max(0, Math.floor(Number(floor) || 0))).padStart(4, '0');
    const fp = computeEventFingerprint(summaryOrLine) || fnv1a8(`${fl}:${summaryOrLine}`);
    return `evt_${fl}_${fp}`;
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
    const eventId = id || makeEventId(fl, cleanSummary);

    let existing = index.events.find((e) => e.id === eventId)
        || index.events.find((e) => e.floor === fl && e.fingerprint && e.fingerprint === fp);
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
        existing.reality = reality || existing.reality;
        existing.temporal = temporal || existing.temporal;
        if (storyTime) existing.storyTime = storyTime;
        if (cleanSummary.length >= existing.summary.length) existing.summary = cleanSummary;
        existing.fingerprint = existing.fingerprint || fp;
        existing.actors = mergeUnique(existing.actors, actors);
        existing.witnesses = mergeUnique(existing.witnesses, witnesses);
        existing.targets = mergeTargets(existing.targets, targets);
        if (supersededByFloor > 0) existing.supersededByFloor = supersededByFloor;
    } else {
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
    if (!index || !Array.isArray(index.events)) return null;
    const fl = Math.max(0, Math.floor(Number(floor) || 0));
    const fp = computeEventFingerprint(sourceLine);
    if (!fl || !fp) return null;
    const sameFloor = index.events.filter((e) => e.floor === fl);
    if (sameFloor.length === 0) return null;
    const exact = sameFloor.filter((e) => e.fingerprint === fp);
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    // 兼容仅省略事件主语正名的精确匹配（且必须唯一）
    const cleanLine = normalizeEventBody(sourceLine);
    const lineBody = canonicalizeEventBody(cleanLine);
    const matchedByStrip = sameFloor.filter((e) => {
        const names = [...(e.actors || []), ...(e.witnesses || [])];
        const summary = normalizeEventBody(e.summary);
        const eventBody = canonicalizeEventBody(summary);
        // 只允许一侧省略主语。两句分别写明不同的人时不能合为同一事件。
        return (lineBody && canonicalizeEventBody(stripLeadingEntityName(summary, names)) === lineBody)
            || (eventBody && canonicalizeEventBody(stripLeadingEntityName(cleanLine, names)) === eventBody);
    });
    return matchedByStrip.length === 1 ? matchedByStrip[0] : null;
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
    for (const e of curCheck.index.events) {
        map.set(e.id, { ...e, actors: [...e.actors], witnesses: [...e.witnesses], targets: e.targets.map((t) => ({ ...t })) });
    }
    for (const e of inCheck.index.events) {
        if (map.has(e.id)) {
            const cur = map.get(e.id);
            upsertEventLink({ events: [cur], updatedThrough: merged.updatedThrough }, e);
        } else if (!baseIds.has(e.id)) {
            map.set(e.id, { ...e, actors: [...e.actors], witnesses: [...e.witnesses], targets: e.targets.map((t) => ({ ...t })) });
        }
    }
    merged.events = Array.from(map.values());
    return serializeEventLinks(merged);
}

/** 校验目标人物页某小节中是否仍存在未改动的指定指纹条目（防止覆盖人工手改）。 */
export function findBulletIndexByFingerprint(pageOrMarkdown, sectionHeading, fingerprint, floor = 0) {
    const page = typeof pageOrMarkdown === 'string' ? parsePageMarkdown(pageOrMarkdown) : pageOrMarkdown;
    const sec = page?.sections?.find((s) => s.heading === sectionHeading);
    if (!sec || !fingerprint) return -1;
    const bullets = parseSectionBullets(sec.content || '');
    return bullets.findIndex((b) => {
        if (floor > 0) {
            const fm = b.match(/^\[F0*(\d+)\]/i);
            if (!fm || Number(fm[1]) !== floor) return false;
        }
        return computeEventFingerprint(b) === fingerprint;
    });
}
