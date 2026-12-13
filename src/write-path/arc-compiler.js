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
import {
    ensureSection,
    formatSectionBullets,
    isPageLocked,
    isSectionLocked,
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
let s = String(rawText || '').trim();
s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
const fence = s.match(/```(?:markdown|md)?\s*([\s\S]*?)```/i);
if (fence) s = fence[1].trim();
else if (/^```/i.test(s)) s = s.replace(/^```[^\n]*\n?/i, '').replace(/\s*```$/i, '').trim();
return s;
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
    let s = String(rawText || '').trim();
    const tagMatches = Array.from(s.matchAll(/<wikicore_json>([\s\S]*?)<\/wikicore_json>/gi));
    if (tagMatches.length > 0) s = tagMatches[tagMatches.length - 1][1].trim();
    s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first < 0 || last <= first) return [];
    try {
        const parsed = JSON.parse(s.slice(first, last + 1));
        const arr = Array.isArray(parsed?.loop_audit) ? parsed.loop_audit : [];
        return arr
            .filter((x) => x && typeof x === 'object' && x.id && x.status)
            .map((x) => ({
                id: String(x.id).trim(),
                status: String(x.status).trim().toLowerCase(),
                note: String(x.note || '').trim(),
                floor: Number(x.floor) || 0
            }));
    } catch {
        return [];
    }
}

// ==================== 编年史时间线智能梳理（划分过往回忆 + 整合同步平行视角，支持单批近期与分批全量） ====================

export function chunkTimelineEvents(eventLines = [], chunkSize = 100) {
    const safeSize = Math.max(20, Math.floor(Number(chunkSize) || 100));
    const list = Array.isArray(eventLines) ? eventLines : [];
    const chunks = [];
    for (let i = 0; i < list.length; i += safeSize) {
        chunks.push(list.slice(i, i + safeSize));
    }
    return chunks;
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
        ? `（当前为全量时间线分批梳理第 ${chunkIndex + 1}/${chunkTotal} 批，仅处理下方这一批待梳理事件，已有回忆列表仅作去重参考，不必把未在本批出现过的旧回忆整段重复抄入 flashbacks）`
        : '';

    const userContent = [
        `你是长篇角色扮演编年史时间线整理器。${chunkNote}`,
        '请整理下方【待梳理事件年表】与【已有过往回忆】，解决两类常见问题：',
        '1. 若事件年表中混入了回忆/插叙/前史事件（提到过去发生的事），请移入 flashbacks 数组，并用 [F原楼层][过往回忆·剧情时间] 标注；',
        '2. 若不同楼层记述了同一剧情时间段内同步进行的平行视角，请在 events 数组中为它们统一标注相同的剧情时间坐标（如 [F310][第3天·夜] 与 [F315][同步视角·第3天·夜]），按故事内真实时间顺序排列；',
        '3. 严禁编造新事件，严禁删除原有关键事实，务必完整保留每条原有的 [Fxxx] 楼层号与末尾 cite:... 溯源标签。',
        '',
        '严格输出单个 JSON 对象：',
        '{"flashbacks":["[F500][过往回忆·三年前] ... cite:..."],"events":["[F310][第3天·夜] ... cite:...","[F315][同步视角·第3天·夜] ... cite:..."]}',
        '',
        '【用户自定义约束】',
        customRules,
        '',
        '【已有过往回忆与前史补完】',
        fbLines.slice(-40).map((l) => `- ${l}`).join('\n') || '（无）',
        '',
        '【待梳理事件年表】',
        targetEvents.map((l) => `- ${l}`).join('\n') || '（无）'
    ].join('\n');

    return composeMessagesWithStPreset({
        baseSystemContent: '你是长篇编年史时间线整理器，只输出合法 JSON 对象，不加解释。',
        userTaskContent: userContent,
        settings,
        stContext,
        stage: 'extract'
    });
}

export function parseTimelineOrganizeResult(rawText) {
    let obj = null;
    try {
        obj = typeof rawText === 'string' ? repairTruncatedJson(rawText) : rawText;
    } catch {
        return null;
    }
    if (!obj || typeof obj !== 'object') return null;
    const cleanLines = (arr) => (Array.isArray(arr) ? arr : [])
        .map((x) => String(x || '').replace(/^\s*[-*]\s+/, '').trim())
        .filter(Boolean);
    const flashbacks = cleanLines(obj.flashbacks);
    const events = cleanLines(obj.events);
    if (flashbacks.length === 0 && events.length === 0) return null;
    return { flashbacks, events };
}

/** 将模型梳理后的回忆与年表安全写回 timeline.md（支持 recent 近期窗口与 all 全量分批替换，严格防缩水与遵守锁保护）。 */
export function applyTimelineOrganizationToPage(timelineMarkdown = '', organized = null, { compiledThrough = 0, scope = 'recent' } = {}) {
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
    const prefixOlder = (!isAllScope && oldEvents.length > 120) ? oldEvents.slice(0, oldEvents.length - 120) : [];

    // 防止模型抽风把原本大量事件删空（至少保留原条目 50% 以上才接受替换）
    const totalInput = isAllScope
        ? (oldFlashbacks.length + oldEvents.length)
        : (oldFlashbacks.length + Math.min(oldEvents.length, 120));
    const mergedFbCandidates = isAllScope
        ? Array.from(new Set([...oldFlashbacks, ...(organized.flashbacks || [])]))
        : (organized.flashbacks || []);
    const totalOutput = mergedFbCandidates.length + (organized.events || []).length;
    if (totalInput >= 6 && totalOutput < Math.floor(totalInput * 0.5)) {
        return { changed: false, skippedLocked: false, markdown: timelineMarkdown, flashbackCount: oldFlashbacks.length, eventCount: oldEvents.length, rejectedShrink: true };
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
