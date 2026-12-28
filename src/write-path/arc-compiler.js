// 整卷归档编译器：把已完成的幕摘要（wiki/episodes/ep-XXXX-YYYY.md）按卷成组，
// 用提示词模板 ③（整卷归档提炼）调用副模型提炼成一页整卷归档（wiki/arcs/arc-XXXX-YYYY.md）。
//
// 设计约束（与用户定下的原则一致）：
// - 只读幕摘要，不碰原始楼层与实体页；归档页是新增的汇总层，旧内容一条不动。
// - 一卷默认 = runner.arcRemindEpisodes 幕（默认 8 幕，约 160 楼）；不满一卷的幕先留着，
// 等攒够再结卷，不硬凑。
// - 已归档过的区间跳过（按 arc 页文件名区间判断）；想重编某卷时删掉对应 arc 页再跑即可。
// - 归档是一笔独立 commit（见 CompileJobQueue.runArcCompilationPass），错了单独回滚，不伤正文。

import { DEFAULT_PROMPTS } from '../config/defaults.js';
import { parseJsonObjectFromLlm, stripReasoningTags, unwrapCodeFence } from '../engine/llm-output.js';
import {
    EVENT_LINKS_PATH,
    computeEventFingerprint,
    computeLegacyEventFingerprint,
    inspectEventLinks,
    locateEventLinkByTimelineLine,
    matchIndexedEventBullet,
    matchesEventQuery,
    normalizeEventBody,
    serializeEventLinks,
    stripLeadingEntityName,
    upsertEventLink
} from '../engine/event-links.js';
import {
    ensureSection,
    extractBulletFloor,
    formatSectionBullets,
    isPageLocked,
    isSectionLocked,
    parseBulletFloorPrefix,
    parsePageMarkdown,
    parseSectionBullets,
    serializePageMarkdown
} from '../engine/markdown-ast.js';
import { padFloor, repairTruncatedJson } from './extractor.js';
import { organizeTimelineBullets } from './merger.js';
import { composeMessagesWithStPreset } from './st-preset-bridge.js';

export const ARC_DIR = 'wiki/arcs';
export const EPISODE_DIR = 'wiki/episodes';
export const ARC_DEFAULT_EPISODES_PER_VOLUME = 8;
// 每幕喂给归档模型的摘要上限（字符）：8 幕 × 800 字 ≈ 6.4k 字，留足提示词余量。
export const ARC_EPISODE_TEXT_BUDGET = 800;

export function makeArcRelPath(startFloor, endFloor) {
return `${ARC_DIR}/arc-${padFloor(startFloor)}-${padFloor(endFloor)}.md`;
}

export function makeArcTitle(startFloor, endFloor) {
return `整卷归档 F${startFloor}–F${endFloor}`;
}

function parseRangeFromPath(relPath, dir, prefix) {
const re = new RegExp(`^${dir.replace(/\//g, '\\/')}\\/${prefix}-(\\d+)-(\\d+)\\.md$`);
const m = String(relPath || '').match(re);
if (!m) return null;
const start = Number(m[1]);
const end = Number(m[2]);
if (!Number.isFinite(start) ||!Number.isFinite(end) || end < start) return null;
return [start, end];
}

export function parseEpisodeRangeFromPath(relPath) {
return parseRangeFromPath(relPath, EPISODE_DIR, 'ep');
}

export function parseArcRangeFromPath(relPath) {
return parseRangeFromPath(relPath, ARC_DIR, 'arc');
}

// 从 filesMap（relPath -> markdown）里列出全部幕摘要页，按起始楼层升序。
// 摘要正文取「客观剧情摘要」小节；没有该小节时退回整页去 frontmatter 后的正文前 800 字。
export function listEpisodePages(files) {
const out = [];
for (const [relPath, markdown] of Object.entries(files || {})) {
const range = parseEpisodeRangeFromPath(relPath);
if (!range) continue;
let title = '';
let summaryText = '';
try {
const page = parsePageMarkdown(markdown || '');
title = page.frontmatter?.title || '';
const sec = (page.sections || []).find((s) => s.heading === '客观剧情摘要')
|| (page.sections || []).find((s) => s.heading === '关键事件索引');
summaryText = String(sec?.content || '').trim();
if (!summaryText && page.intro) summaryText = String(page.intro).trim();
} catch {
// 解析失败也不丢这一幕：用原始文本兜底
summaryText = String(markdown || '').replace(/^---[\s\S]*?---/, '').trim().slice(0, ARC_EPISODE_TEXT_BUDGET);
}
out.push({
relPath,
startFloor: range[0],
endFloor: range[1],
title,
summaryText: summaryText.slice(0, ARC_EPISODE_TEXT_BUDGET)
});
}
out.sort((a, b) => a.startFloor - b.startFloor || a.endFloor - b.endFloor);
return out;
}

// 已有归档页覆盖的楼层区间（按文件名区间算）。
export function listArcRanges(files) {
const out = [];
for (const relPath of Object.keys(files || {})) {
const range = parseArcRangeFromPath(relPath);
if (range) out.push({ relPath, startFloor: range[0], endFloor: range[1]});
}
out.sort((a, b) => a.startFloor - b.startFloor);
return out;
}

function isCoveredByArcs(episode, arcRanges) {
return arcRanges.some((a) => episode.startFloor >= a.startFloor && episode.endFloor <= a.endFloor);
}

// 把未归档的幕按顺序切成卷：每卷 episodesPerArc 幕；尾部不满一卷的幕留在 pending 里等攒够。
// 返回 { readyGroups: [{ episodes, startFloor, endFloor}], pendingEpisodes, archivedCount}。
export function planArcGroups(files, { episodesPerArc = ARC_DEFAULT_EPISODES_PER_VOLUME} = {}) {
const perArc = Math.max(2, Number(episodesPerArc) || ARC_DEFAULT_EPISODES_PER_VOLUME);
const episodes = listEpisodePages(files);
const arcs = listArcRanges(files);
const archivedCount = episodes.filter((ep) => isCoveredByArcs(ep, arcs)).length;
const unarchived = episodes.filter((ep) =>!isCoveredByArcs(ep, arcs));
const readyGroups = [];
for (let i = 0; i + perArc <= unarchived.length; i += perArc) {
const group = unarchived.slice(i, i + perArc);
readyGroups.push({
episodes: group,
startFloor: group[0].startFloor,
endFloor: group[group.length - 1].endFloor
});
}
const consumed = readyGroups.length * perArc;
return {
readyGroups,
pendingEpisodes: unarchived.slice(consumed),
archivedCount,
totalEpisodes: episodes.length
};
}

// 拼模板 ③ 的消息：{{custom_rules}} / {{arc_range}} / {{episodes_text}}。
// 归档输出是散文（非 JSON），所以不加 response_format 约束。
export function buildArcMessages({ arcRange, episodes, settings, stContext = null }) {
const tpl = settings?.prompts?.templates?.arc || DEFAULT_PROMPTS.arc;
const customRules = (settings?.prompts?.customRules || '').trim() || '（无额外自定义约束）';
const rangeText = `F${arcRange[0]}–F${arcRange[1]}（共 ${episodes.length} 幕）`;
const episodesText = episodes
.map((ep, idx) => `### 第 ${idx + 1} 幕（F${ep.startFloor}–F${ep.endFloor}${ep.title ? ` · ${ep.title}` : ''}）\n${ep.summaryText || '（本幕无摘要）'}`)
.join('\n\n');
const userContent = tpl
.replaceAll('{{custom_rules}}', customRules)
.replaceAll('{{arc_range}}', rangeText)
.replaceAll('{{episodes_text}}', episodesText);
return composeMessagesWithStPreset({
baseSystemContent: '',
userTaskContent: userContent,
settings,
stContext,
stage: 'arc'
});
}

// 清洗归档模型回文：去 <think|thinking|thought> 推理段与 ``` 围栏，取正文。
export function cleanArcText(rawText) {
    const stripped = stripReasoningTags(rawText, { includeExtended: true });
    return unwrapCodeFence(stripped, { allowMarkdown: true });
}

// 生成一页整卷归档 Markdown：摘要是模型正文原样落库（不二次压缩），
// 另附来源幕摘要清单，方便回查与重编。
export function buildArcPageMarkdown({ startFloor, endFloor, summary, episodes}) {
const cleanSummary = cleanArcText(summary);
if (!cleanSummary) throw new Error('整卷归档内容为空，无法落库');
const title = makeArcTitle(startFloor, endFloor);
return serializePageMarkdown({
frontmatter: {
title,
category: 'arc',
summary: cleanSummary.replace(/\s+/g, ' ').slice(0, 100),
tags: ['arc'],
first_floor: startFloor,
updated_through: endFloor,
sources: (episodes || []).map((ep) => ep.relPath)
},
intro: '',
sections: [
{
heading: '整卷归档摘要',
locked: false,
content: cleanSummary
},
{
heading: '来源幕摘要',
locked: false,
content: formatSectionBullets((episodes || []).map((ep) => {
const link = ep.title? `[[${ep.title}]]`: ep.relPath;
return `${link}（F${ep.startFloor}–F${ep.endFloor}）`;
}))
}
]
});
}

// 编一卷：拼消息 -> 调模型 -> 落页。callModel 由调用方注入
// （生产走 chatCompletion；单测注入 stub），签名 ({ messages}) => rawText。
export async function compileArcGroup({ group, settings, callModel, stContext = null }) {
if (typeof callModel!== 'function') throw new Error('缺少副模型调用函数');
const messages = buildArcMessages({ arcRange: [group.startFloor, group.endFloor], episodes: group.episodes, settings, stContext });
const rawText = await callModel({ messages});
const summary = cleanArcText(rawText);
if (!summary) throw new Error(`整卷归档 F${group.startFloor}–F${group.endFloor} 模型返回为空`);
const relPath = makeArcRelPath(group.startFloor, group.endFloor);
    return {
        relPath,
        markdown: buildArcPageMarkdown({
            startFloor: group.startFloor,
            endFloor: group.endFloor,
            summary,
            episodes: group.episodes
        }),
        summary
    };
}

/** 搭车整卷归档做低频宏观待办审计：将本卷摘要与长期悬而未决的 open/dormant 条目对照批量核销或作废。 */
export function buildArcLoopAuditMessages({ arcSummary = '', arcRange = [1, 100], openLoops = [], settings = null, stContext = null } = {}) {
    const listText = (openLoops || [])
        .slice(0, 40)
        .map((it) => `- [${it.id}][F${it.createdFloor || 0}][${it.status}]${it.owners?.length ? `[${it.owners.join('/')}]` : ''} ${it.text}`)
        .join('\n');
    const userContent = [
        `请根据下方【整卷剧情摘要 F${arcRange[0]}–F${arcRange[1]}】，批量核查【当前未完结待办与伏笔列表】，找出已在本卷中履行揭晓、或因剧情大幅转向而彻底过期作废的旧条目。`,
        '仅对确定发生变化（resolved / expired / progressed）的条目输出记录，仍有效或无关的无需输出。',
        '严格输出单个 JSON 对象：{"loop_audit":[{"id":"原id","status":"resolved | expired | progressed","note":"简短依据","floor":100}]}',
        '',
        '【整卷剧情摘要】',
        String(arcSummary || '').slice(0, 2400),
        '',
        '【当前未完结待办与伏笔列表】',
        listText || '（无）'
    ].join('\n');
    return composeMessagesWithStPreset({
        baseSystemContent: '你是长篇档案宏观审计器，只输出合法 JSON 对象，不加解释。',
        userTaskContent: userContent,
        settings,
        stContext,
        stage: 'arc'
    });
}

export function parseArcLoopAuditResult(rawText) {
    const parsed = parseJsonObjectFromLlm(rawText, { tagName: 'wikicore_json' });
    if (!parsed) return [];
    const arr = Array.isArray(parsed?.loop_audit) ? parsed.loop_audit : [];
    return arr
        .filter((x) => x && typeof x === 'object' && x.id && x.status)
        .map((x) => ({
            id: String(x.id).trim(),
            status: String(x.status).trim().toLowerCase(),
            note: String(x.note || '').trim(),
            floor: Number(x.floor) || 0
        }));
}

// ==================== 编年史时间线智能梳理（轻量索引标注 + 划分过往回忆 + 整合同步平行视角） ====================

export function chunkTimelineEvents(eventLines = [], chunkSize = 60) {
    const safeSize = Math.max(20, Math.floor(Number(chunkSize) || 60));
    const list = Array.isArray(eventLines) ? eventLines : [];
    const chunks = [];
    for (let i = 0; i < list.length; i += safeSize) {
        chunks.push(list.slice(i, i + safeSize));
    }
    return chunks;
}

const MAX_TIMELINE_TAG_LEN = 32;
const TIMELINE_TAG_RE = new RegExp(String.raw`^\[(?!\[)([^\[\]\n]{1,${MAX_TIMELINE_TAG_LEN}})\]\s*`);
const FLASHBACK_TAG_RE = new RegExp(String.raw`^\[过往回忆(?:·([^\[\]\n]{1,${MAX_TIMELINE_TAG_LEN}}))?\]\s*`);
const PARALLEL_TAG_RE = new RegExp(String.raw`^\[同步视角(?:·([^\[\]\n]{1,${MAX_TIMELINE_TAG_LEN}}))?\]\s*`);
const NON_TIME_TAG_RE = /^(?:dream|rumor|lie|hallucination|置顶)$/i;

function sanitizeTimelineTagText(raw = '') {
    return String(raw || '')
        .replace(/[\r\n\[\]]+/g, ' ')
        .replace(/^(?:过往回忆|同步视角)\s*[·:：\-]?\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_TIMELINE_TAG_LEN);
}

/** 在保留原始 [Fxxx]、正文与末尾 cite:... 一字不差的前提下，为单条时间线注入或更新过往回忆/剧情时间/同步视角标签。 */
export function decorateTimelineBullet(rawLine = '', { kind = 'event', time = '', parallel = false } = {}) {
    const line = String(rawLine || '').trim();
    if (!line) return '';
    const cleanTime = sanitizeTimelineTagText(time);
    const isFlashback = String(kind || '').toLowerCase() === 'flashback';
    const isParallel = !isFlashback && Boolean(parallel);

    let tag = '';
    if (isFlashback) {
        tag = cleanTime ? `[过往回忆·${cleanTime}]` : '[过往回忆]';
    } else if (isParallel) {
        tag = cleanTime ? `[同步视角·${cleanTime}]` : '[同步视角]';
    } else if (cleanTime) {
        tag = `[${cleanTime}]`;
    } else {
        return line;
    }

    const floorMatch = parseBulletFloorPrefix(line);
    const bulletMarker = line.match(/^[-*]\s+/)?.[0] || '';
    const rest = floorMatch?.rest ?? line.slice(bulletMarker.length);
    const oldTag = rest.match(FLASHBACK_TAG_RE) || rest.match(PARALLEL_TAG_RE)
        || (extractBulletFloor(line, 0) > 0 && rest.match(TIMELINE_TAG_RE));
    const body = oldTag && !NON_TIME_TAG_RE.test(oldTag[1]?.trim()) ? rest.slice(oldTag[0].length) : rest;
    return `${floorMatch?.prefix ?? bulletMarker}${tag} ${body.trim()}`.trim();
}

/** 将模型返回的轻量索引指令应用到原始事件列表，物理保证零丢条、零篡改正文与 cite 溯源。 */
export function applyTimelineIndexPatch(sourceEvents = [], items = []) {
    const src = Array.isArray(sourceEvents) ? sourceEvents : [];
    const patchMap = new Map();
    for (const it of Array.isArray(items) ? items : []) {
        if (!it || typeof it !== 'object') continue;
        const id = Math.floor(Number(it.id));
        if (!Number.isFinite(id) || id < 1 || id > src.length) continue;
        const kindRaw = String(it.kind || it.type || 'event').trim().toLowerCase();
        const kind = (kindRaw === 'flashback' || kindRaw === 'memory' || kindRaw === 'past') ? 'flashback' : 'event';
        const time = String(it.time || it.story_time || '').trim();
        const parallel = Boolean(it.parallel || kindRaw === 'parallel');
        patchMap.set(id, { kind, time, parallel });
    }

    const flashbacks = [];
    const events = [];
    const annotations = [];
    for (let i = 0; i < src.length; i++) {
        const raw = String(src[i] || '').trim();
        if (!raw) continue;
        const patch = patchMap.get(i + 1);
        if (!patch) {
            events.push(raw);
            continue;
        }
        const decorated = decorateTimelineBullet(raw, patch);
        const floor = extractBulletFloor(raw, 0);
        if (floor > 0 && (patch.kind === 'flashback' || patch.time || patch.parallel)) {
            annotations.push({
                floor,
                kind: patch.kind,
                time: sanitizeTimelineTagText(patch.time),
                parallel: patch.kind !== 'flashback' && Boolean(patch.parallel),
                sourceLine: raw
            });
        }
        if (patch.kind === 'flashback') {
            flashbacks.push(decorated);
        } else {
            events.push(decorated);
        }
    }
    return {
        flashbacks,
        events,
        annotations,
        mode: 'index',
        matchedCount: patchMap.size
    };
}

/** 从带标签的时间线条目中提取结构化标注（兼容旧协议返回或已整理年表回填人物页）。 */
export function extractTimelineAnnotationsFromLines(flashbacks = [], events = []) {
    const out = [];
    const parseOne = (line, forceFlashback = false) => {
        const s = String(line || '').trim();
        const prefix = parseBulletFloorPrefix(s);
        const floor = prefix?.floor ?? extractBulletFloor(s, 0);
        const rest = prefix?.rest ?? s.replace(/^[-*]\s+/, '');
        if (!floor) return;

        const fbTag = rest.match(FLASHBACK_TAG_RE);
        if (forceFlashback || fbTag) {
            out.push({
                floor,
                kind: 'flashback',
                time: sanitizeTimelineTagText(fbTag?.[1] || ''),
                parallel: false,
                sourceLine: s
            });
            return;
        }
        const parTag = rest.match(PARALLEL_TAG_RE);
        if (parTag) {
            out.push({
                floor,
                kind: 'event',
                time: sanitizeTimelineTagText(parTag[1] || ''),
                parallel: true,
                sourceLine: s
            });
            return;
        }
        const timeTag = rest.match(TIMELINE_TAG_RE);
        if (timeTag) {
            const inner = timeTag[1].trim();
            if (!NON_TIME_TAG_RE.test(inner)) {
                out.push({
                    floor,
                    kind: 'event',
                    time: sanitizeTimelineTagText(inner),
                    parallel: false,
                    sourceLine: s
                });
            }
        }
    };
    for (const l of Array.isArray(flashbacks) ? flashbacks : []) parseOne(l, true);
    for (const l of Array.isArray(events) ? events : []) parseOne(l, false);
    return out;
}

const TIMELINE_NOISE_WORDS_RE = /(?:今天|昨天|明天|昨日|今日|次日|当时|当夜|此时|这时|随后|后来|突然|忽然|已经|正在|自己|我们|你们|他们|她们)/g;

function normalizeForStrictMatch(rawLine = '', stripNames = []) {
    const body = stripLeadingEntityName(normalizeEventBody(rawLine), stripNames);
    return body.replace(/[\s「」『』“”"《》()（）\[\]【】,，。！？!?、:：;；·\-—]/g, '').toLowerCase();
}

function extractMatchBigrams(rawLine = '', stripNames = []) {
    const clean = normalizeForStrictMatch(rawLine, stripNames).replace(TIMELINE_NOISE_WORDS_RE, ' ');
    const grams = new Set();
    const runs = clean.match(/[\u4e00-\u9fa5]{2,}|[a-zA-Z0-9]{2,}/g) || [];
    for (const run of runs) {
        if (/^[a-zA-Z0-9]+$/.test(run)) {
            grams.add(run.toLowerCase());
        } else {
            for (let i = 0; i + 2 <= run.length; i++) {
                grams.add(run.slice(i, i + 2));
            }
        }
    }
    return grams;
}

/**
 * 将时间线梳理出的时间坐标、同步视角与过往回忆同步回写到对应人物页（严守整页锁与小节锁）：
 * 1. 优先通过 wiki/_meta/event-links.json 中的稳定事件 ID 精确命中并校验正文指纹未冲突；
 * 2. 旧档允许完整正文或仅剥离句首主语后精确匹配，低置信相似仅用于统计；
 * 3. 同楼层注解与人物事实必须双向唯一，相同回写动作可合并。
 */
export function syncTimelineAnnotationsToCharacters(filesMap = {}, annotations = []) {
    const linkInspect = inspectEventLinks(filesMap?.[EVENT_LINKS_PATH]);
    const canWriteLinks = linkInspect.status !== 'corrupt';
    const eventIndex = canWriteLinks ? linkInspect.index : null;
    let linksTouched = false;
    let skippedAmbiguous = 0;
    let skippedConflict = 0;

    const byFloor = new Map();
    for (const ann of Array.isArray(annotations) ? annotations : []) {
        const floor = Number(ann?.floor || 0);
        if (!floor) continue;
        const kind = ann.kind === 'flashback' ? 'flashback' : 'event';
        const time = sanitizeTimelineTagText(ann.time || '');
        const parallel = kind !== 'flashback' && Boolean(ann.parallel);
        if (kind !== 'flashback' && !time && !parallel) continue;
        const sourceLine = String(ann.sourceLine || '');
        const byId = ann.eventId && eventIndex?.events.find((e) => e.id === ann.eventId);
        const link = byId ? { status: 'matched', event: byId } : locateEventLinkByTimelineLine(eventIndex, floor, sourceLine);
        if (link.status === 'ambiguous') {
            skippedAmbiguous++;
            continue;
        }
        const sourceFloor = extractBulletFloor(sourceLine, 0);
        if ((ann.eventId && !byId) || link.status === 'conflict' || (link.event?.floor > 0 && link.event.floor !== floor)
            || (sourceFloor > 0 && sourceFloor !== floor)) {
            skippedConflict++;
            continue;
        }
        if (!byFloor.has(floor)) byFloor.set(floor, []);
        byFloor.get(floor).push({
            kind,
            time,
            parallel,
            sourceLine,
            fingerprint: computeEventFingerprint(sourceLine),
            linkedEvent: link.event
        });
    }

    const updatedFiles = {};
    let updatedCharacters = 0;
    let taggedFacts = 0;
    let movedFlashbacks = 0;
    if (byFloor.size === 0) {
        return { updatedFiles, updatedCharacters, taggedFacts, movedFlashbacks, skippedAmbiguous, skippedConflict };
    }

    const characters = new Map();
    const factsByFloor = new Map();
    const sortedFileEntries = Object.entries(filesMap || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [relPath, content] of sortedFileEntries) {
        if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
        if (typeof content !== 'string' || !content.trim()) continue;

        const page = parsePageMarkdown(content);
        if (isPageLocked(page) || isSectionLocked(page, '已知事实')) continue;
        const knownSec = page.sections.find((s) => s.heading === '已知事实');
        const charNames = [page.frontmatter?.title, ...(Array.isArray(page.frontmatter?.aliases) ? page.frontmatter.aliases : [])]
            .map((x) => String(x || '').trim())
            .filter(Boolean);
        const facts = parseSectionBullets(knownSec?.content).map((bullet) => {
            const floor = extractBulletFloor(bullet, 0);
            const fact = {
                relPath, floor, bullet, charNames,
                fp: computeEventFingerprint(bullet),
                strictNorm: normalizeForStrictMatch(bullet, charNames)
            };
            if (byFloor.has(floor)) {
                if (!factsByFloor.has(floor)) factsByFloor.set(floor, []);
                factsByFloor.get(floor).push(fact);
            }
            return fact;
        });
        characters.set(relPath, { page, knownSec, facts, charNames });
    }

    const actionsByFact = new Map();
    for (const [floor, candidates] of byFloor) {
        const floorFacts = factsByFloor.get(floor) || [];
        const sameFloor = eventIndex?.events.filter((event) => event.floor === floor) || [];
        for (const c of candidates) {
            const linked = c.linkedEvent;
            const targets = new Map((linked?.targets || []).map((t) => [t.relPath, t]));
            const matchesByChar = new Map();
            const partialByChar = new Set();
            let indexedConflict = false;
            for (const [relPath, target] of targets) {
                const character = characters.get(relPath);
                if (!character || (target.section && target.section !== '已知事实')) continue;
                const match = matchIndexedEventBullet(character.facts.map((fact) => fact.bullet), linked, {
                    fingerprint: target.fingerprint || linked.fingerprint,
                    sourceText: c.sourceLine,
                    names: character.charNames,
                    sameFloor,
                    floor
                });
                if (match.status === 'ambiguous') {
                    skippedAmbiguous += 1;
                    indexedConflict = true;
                } else if (match.status === 'conflict') {
                    skippedConflict += 1;
                    indexedConflict = true;
                } else if (match.status === 'matched') {
                    matchesByChar.set(relPath, [character.facts[match.index]]);
                }
            }
            if (indexedConflict) continue;
            for (const fact of targets.size ? [] : floorFacts) {
                if (linked) {
                    const opts = { sourceText: c.sourceLine, names: fact.charNames, floor, sameFloor };
                    const match = matchIndexedEventBullet([fact.bullet], linked, opts);
                    const names = [...fact.charNames, ...linked.actors, ...linked.witnesses];
                    const summary = normalizeEventBody(linked.summary);
                    const strict = summary && !summary.startsWith(']')
                        && matchesEventQuery(summary, fact.bullet, names)
                        && (!c.sourceLine || matchesEventQuery(c.sourceLine, fact.bullet, names, { allowExcerpt: true }));
                    if (match.status === 'matched' || strict) {
                        if (!matchesByChar.has(fact.relPath)) matchesByChar.set(fact.relPath, []);
                        matchesByChar.get(fact.relPath).push(fact);
                    }
                    continue;
                }
                if (!c.sourceLine) continue;
                const cStrict = normalizeForStrictMatch(c.sourceLine, fact.charNames);
                const exactFp = c.fingerprint && fact.fp === c.fingerprint;
                const exactStripped = cStrict && fact.strictNorm === cStrict;
                if (exactFp || exactStripped) {
                    if (!matchesByChar.has(fact.relPath)) matchesByChar.set(fact.relPath, []);
                    matchesByChar.get(fact.relPath).push(fact);
                } else if (!partialByChar.has(fact.relPath)) {
                    const factGrams = extractMatchBigrams(fact.bullet, fact.charNames);
                    if ([...extractMatchBigrams(c.sourceLine, fact.charNames)].some((gram) => factGrams.has(gram))) {
                        partialByChar.add(fact.relPath);
                    }
                }
            }
            if (linked && !targets.size && floorFacts.length && !matchesByChar.size) skippedConflict += 1;
            for (const charRelPath of partialByChar) {
                if (!matchesByChar.has(charRelPath)) skippedAmbiguous += 1;
            }
            for (const [, charMatches] of matchesByChar) {
                if (charMatches.length > 1) {
                    skippedAmbiguous += 1;
                    continue;
                }
                const [fact] = charMatches;
                if (!actionsByFact.has(fact)) actionsByFact.set(fact, new Map());
                const actions = actionsByFact.get(fact);
                const signature = JSON.stringify([c.kind, c.time, c.parallel]);
                const priority = targets.has(fact.relPath) ? 2 : c.linkedEvent ? 1 : 0;
                const existing = actions.get(signature);
                // 等价动作优先沿用当前文件登记的事件，其次用稳定事件 ID 决定代表项。
                if (!existing || priority > existing.priority
                    || (priority === existing.priority && c.linkedEvent?.id < existing.candidate.linkedEvent?.id)) {
                    actions.set(signature, { candidate: c, priority });
                }
            }
        }
    }

    for (const [relPath, { page, knownSec, facts, charNames }] of characters) {
        if (!facts.some((fact) => actionsByFact.has(fact))) continue;
        const canMoveHistory = !isSectionLocked(page, '过往历程');
        const nextKnown = [];
        const newlyMovedHistory = [];
        let pageChanged = false;
        let pageTagged = 0;
        let pageMoved = 0;

        facts.sort((a, b) => (a.floor - b.floor) || Number(a.bullet > b.bullet) - Number(a.bullet < b.bullet));
        for (const fact of facts) {
            const { bullet, floor, fp: curFp } = fact;
            const actions = actionsByFact.get(fact);
            if (actions?.size !== 1) {
                if (actions?.size > 1) skippedAmbiguous += 1;
                nextKnown.push(bullet);
                continue;
            }
            const [{ candidate: matchedCand }] = actions.values();
            const linked = matchedCand.linkedEvent;
            const summary = linked?.fingerprint === computeLegacyEventFingerprint(bullet) && linked.fingerprint !== curFp
                ? normalizeEventBody(bullet)
                : linked?.summary || normalizeEventBody(bullet);

            if (matchedCand.kind === 'flashback') {
                if (canMoveHistory) {
                    const decorated = decorateTimelineBullet(bullet, { kind: 'flashback', time: matchedCand.time });
                    newlyMovedHistory.push(decorated);
                    pageChanged = true;
                    pageMoved += 1;
                    if (canWriteLinks && eventIndex) {
                        upsertEventLink(eventIndex, {
                            id: matchedCand.linkedEvent?.id || '',
                            floor,
                            reality: 'fact',
                            temporal: 'flashback',
                            storyTime: matchedCand.time || matchedCand.linkedEvent?.storyTime || '',
                            summary,
                            actors: charNames[0] ? [charNames[0]] : [],
                            targets: [{ relPath, section: '过往历程', fingerprint: computeEventFingerprint(decorated) }]
                        });
                        linksTouched = true;
                    }
                    continue;
                }
                nextKnown.push(bullet);
                continue;
            }

            let patchToApply = null;
            if (matchedCand.kind === 'event') {
                if (matchedCand.parallel) {
                    patchToApply = { kind: 'event', time: matchedCand.time, parallel: true };
                } else if (matchedCand.time) {
                    patchToApply = { kind: 'event', time: matchedCand.time, parallel: false };
                }
            }

            if (patchToApply) {
                const decorated = decorateTimelineBullet(bullet, patchToApply);
                if (decorated !== bullet) {
                    nextKnown.push(decorated);
                    pageChanged = true;
                    pageTagged += 1;
                    if (canWriteLinks && eventIndex) {
                        upsertEventLink(eventIndex, {
                            id: matchedCand.linkedEvent?.id || '',
                            floor,
                            reality: 'fact',
                            temporal: patchToApply.parallel ? 'parallel' : 'present',
                            storyTime: patchToApply.time || matchedCand.linkedEvent?.storyTime || '',
                            summary,
                            actors: charNames[0] ? [charNames[0]] : [],
                            targets: [{ relPath, section: '已知事实', fingerprint: computeEventFingerprint(decorated) }]
                        });
                        linksTouched = true;
                    }
                    continue;
                }
            }
            nextKnown.push(bullet);
        }

        if (!pageChanged) continue;

        knownSec.content = formatSectionBullets(organizeTimelineBullets(nextKnown));
        if (newlyMovedHistory.length > 0 && canMoveHistory) {
            const histSec = ensureSection(page, '过往历程');
            const oldHist = parseSectionBullets(histSec.content || '');
            const mergedHist = Array.from(new Set([...oldHist, ...newlyMovedHistory]));
            histSec.content = formatSectionBullets(mergedHist);
        }

        updatedFiles[relPath] = serializePageMarkdown(page);
        updatedCharacters += 1;
        taggedFacts += pageTagged;
        movedFlashbacks += pageMoved;
    }

    if (canWriteLinks && eventIndex && linksTouched) {
        updatedFiles[EVENT_LINKS_PATH] = serializeEventLinks(eventIndex);
    }

    return { updatedFiles, updatedCharacters, taggedFacts, movedFlashbacks, skippedAmbiguous, skippedConflict };
}

export function buildTimelineOrganizeMessages({
    timelineMarkdown = '',
    eventLines = null,
    flashbackLines = null,
    chunkIndex = 0,
    chunkTotal = 1,
    settings = null,
    stContext = null
} = {}) {
    let fbLines = Array.isArray(flashbackLines) ? flashbackLines : null;
    let targetEvents = Array.isArray(eventLines) ? eventLines : null;
    if (!fbLines || !targetEvents) {
        const parsed = parsePageMarkdown(timelineMarkdown || '');
        const fbSec = parsed.sections.find((s) => s.heading === '过往回忆与前史补完');
        const evSec = parsed.sections.find((s) => s.heading === '事件年表');
        if (!fbLines) fbLines = fbSec ? parseSectionBullets(fbSec.content || '') : [];
        if (!targetEvents) {
            const allEv = evSec ? parseSectionBullets(evSec.content || '') : [];
            // 默认仅取最近 120 条事件供近期梳理；全量模式由上层显式传入 eventLines 分片
            targetEvents = allEv.slice(-120);
        }
    }
    const customRules = (settings?.prompts?.customRules || '').trim() || '（无额外自定义约束）';
    const chunkNote = chunkTotal > 1
        ? `当前为分批梳理第 ${chunkIndex + 1}/${chunkTotal} 批，仅处理下方带编号的这一批事件。`
        : '';

    const userContent = [
        `你是长篇角色扮演编年史时间线标注器。${chunkNote}`,
        '请检查下方带编号 #1..#N 的【待梳理事件年表】，只输出需要修正分类或补充剧情时间坐标的索引指令，严禁复写事件正文与 cite 路径：',
        '1. 若某条其实是过往回忆、插叙或前史补完，输出 {"id":编号,"kind":"flashback","time":"简短发生时期"}，系统会自动移入过往回忆区；',
        '2. 若不同楼层记述了同一剧情时间段内同步进行的平行视角，请为它们输出完全一致的 time 坐标，并将后出现视角的 parallel 设为 true，系统会自动把它们聚拢到一起；',
        '3. 若某条主线事件缺少清晰的剧情时间坐标且上下文能明确判断日期/时段，也可补充 {"id":编号,"kind":"event","time":"剧情时间"}；',
        '4. 无需调整的普通主线条目可以直接省略，系统会原样保留其全部正文与 cite 溯源，绝不丢失任何条目；若全部无需改动，输出 {"items":[]}。',
        '',
        '严格输出单个 JSON 对象：',
        '{"items":[{"id":1,"kind":"event","time":"1月21日"},{"id":3,"kind":"event","time":"1月21日","parallel":true},{"id":8,"kind":"flashback","time":"三年前"}]}',
        '',
        '【用户自定义约束】',
        customRules,
        '',
        '【已有过往回忆与前史补完（仅供参照，勿重复输出）】',
        fbLines.slice(-30).map((l) => `- ${l}`).join('\n') || '（无）',
        '',
        '【待梳理事件年表】',
        targetEvents.map((l, idx) => `#${idx + 1} ${l}`).join('\n') || '（无）'
    ].join('\n');

    return composeMessagesWithStPreset({
        baseSystemContent: '你是长篇编年史时间线标注器，只输出紧凑合法的 JSON 对象，不复写原文，不加解释。',
        userTaskContent: userContent,
        settings,
        stContext,
        stage: 'extract'
    });
}

export function parseTimelineOrganizeResult(rawText, sourceEvents = null) {
    let obj = null;
    try {
        obj = typeof rawText === 'string' ? repairTruncatedJson(rawText) : rawText;
    } catch {
        return null;
    }
    if (!obj || typeof obj !== 'object') return null;

    // 优先解析轻量索引标注协议：{ items: [{ id, kind, time, parallel }] }
    if (Array.isArray(obj.items) && Array.isArray(sourceEvents) && sourceEvents.length > 0) {
        return applyTimelineIndexPatch(sourceEvents, obj.items);
    }

    // 向下兼容旧版全量复写协议：{ flashbacks: [...], events: [...] }
    const cleanLines = (arr) => (Array.isArray(arr) ? arr : [])
        .map((x) => String(x || '').replace(/^\s*[-*]\s+/, '').trim())
        .filter(Boolean);
    const flashbacks = cleanLines(obj.flashbacks);
    const events = cleanLines(obj.events);
    if (flashbacks.length === 0 && events.length === 0) return null;
    return {
        flashbacks,
        events,
        annotations: extractTimelineAnnotationsFromLines(flashbacks, events),
        mode: 'legacy'
    };
}

/** 将模型梳理后的回忆与年表安全写回 timeline.md（支持 recent 近期窗口与 all 全量分批替换，严格防缩水与遵守锁保护）。 */
export function applyTimelineOrganizationToPage(timelineMarkdown = '', organized = null, { compiledThrough = 0, scope = 'recent', recentWindowSize = 120 } = {}) {
    if (!organized) return { changed: false, skippedLocked: false, markdown: timelineMarkdown, flashbackCount: 0, eventCount: 0 };
    const page = parsePageMarkdown(timelineMarkdown || '');
    if (isPageLocked(page)) {
        return { changed: false, skippedLocked: true, markdown: timelineMarkdown, flashbackCount: 0, eventCount: 0 };
    }

    const evSec = ensureSection(page, '事件年表');
    const fbSec = ensureSection(page, '过往回忆与前史补完');
    const oldEvents = parseSectionBullets(evSec.content || '');
    const oldFlashbacks = parseSectionBullets(fbSec.content || '');
    const isAllScope = scope === 'all';
    const safeWindow = Math.max(1, Math.floor(Number(recentWindowSize) || 120));
    const prefixOlder = (!isAllScope && oldEvents.length > safeWindow) ? oldEvents.slice(0, oldEvents.length - safeWindow) : [];

    // 无论 recent 还是 all，回忆区始终与已有回忆去重合并，避免 recent 模式清空历史回忆或误触防缩水拦截
    const mergedFbCandidates = Array.from(new Set([...oldFlashbacks, ...(organized.flashbacks || [])]));
    const newFlashbacksAdded = Math.max(0, mergedFbCandidates.length - oldFlashbacks.length);

    // 防止旧协议模型抽风或撞 max_tokens 截断把原本事件删空（至少保留本批输入条目 50% 以上才接受替换）
    const windowInputCount = isAllScope ? oldEvents.length : Math.min(oldEvents.length, safeWindow);
    const windowOutputCount = newFlashbacksAdded + (organized.events || []).length;
    if (windowInputCount >= 6 && windowOutputCount < Math.floor(windowInputCount * 0.5)) {
        return {
            changed: false,
            skippedLocked: false,
            markdown: timelineMarkdown,
            flashbackCount: oldFlashbacks.length,
            eventCount: oldEvents.length,
            rejectedShrink: true,
            inputCount: windowInputCount,
            outputCount: windowOutputCount
        };
    }

    let changed = false;
    if (!isSectionLocked(page, '过往回忆与前史补完') && mergedFbCandidates.length > 0) {
        const nextFb = formatSectionBullets(mergedFbCandidates);
        if (nextFb !== fbSec.content) {
            fbSec.content = nextFb;
            changed = true;
        }
    }
    if (!isSectionLocked(page, '事件年表') && (organized.events || []).length > 0) {
        const mergedEvents = organizeTimelineBullets([...prefixOlder, ...organized.events]);
        const nextEv = formatSectionBullets(mergedEvents);
        if (nextEv !== evSec.content) {
            evSec.content = nextEv;
            changed = true;
        }
    }
    if (compiledThrough > 0) {
        page.frontmatter.timeline_organized_through = compiledThrough;
    }
    // 将「过往回忆与前史补完」置于「事件年表」前，阅读顺序更符合编年史直觉
    const fbIdx = page.sections.findIndex((s) => s.heading === '过往回忆与前史补完');
    const evIdx = page.sections.findIndex((s) => s.heading === '事件年表');
    if (fbIdx > evIdx && evIdx >= 0) {
        const [fbItem] = page.sections.splice(fbIdx, 1);
        page.sections.splice(evIdx, 0, fbItem);
    }

    return {
        changed,
        skippedLocked: false,
        markdown: serializePageMarkdown(page),
        flashbackCount: parseSectionBullets(fbSec.content || '').length,
        eventCount: parseSectionBullets(evSec.content || '').length
    };
}
