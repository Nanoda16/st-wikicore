// 人物画像综合刷新器（Profile Synthesizer）：
// 与逐批流式抽取彻底解耦——逐批写入只管忠实记录事件与原文，本组件定期或按需对活跃人物
// 通读「旧画像 + 全量/近期已知事实（含归档页）+ 其他角色页里的双向关系 + 未回收伏笔」，
// 整块重综合产出最新、无矛盾、无僵尸键的 4 个核心视图小节：
//   1. ## 核心设定（长期身份、能力、师承、性格）
//   2. ## 当前状态（严格 3–5 条此刻仍成立的现状，淘汰过期瞬时事件）
//   3. ## 人际关系（基于最新互动重塑真实亲密度与阶段标签，与双向记录对齐）
//   4. ## 未兑现约定（尚未兑现的古早/近期承诺独立保活，绝不被流水账冲掉）
//
// 安全约束：
// - 绝不删改 ## 已知事实、## 秘密、## 认知边界、## 非事实记录 及 *-archive.md；
// - 严守整页锁（locked）与小节锁（locked_sections）；
// - 由 CompileJobQueue.runProfileSynthesisPass 以独立 commit（source: 'profile-sync'）落库，随时可回滚。

import {
    ensureSection,
    formatSectionBullets,
    isPageLocked,
    isSectionLocked,
    parsePageMarkdown,
    parseSectionBullets,
    serializePageMarkdown
} from '../engine/markdown-ast.js';
import { readModelResult } from './extractor.js';
import { VALID_ENTITY_STATUSES, canonicalStateField } from './merger.js';
import { composeMessagesWithStPreset } from './st-preset-bridge.js';

export const PROFILE_SYNTH_SYSTEM_PROMPT = `你是长线角色扮演知识库的人物档案整理官。
基于该角色的历史事实、近期互动、他人对TA的最新关系记录与未回收伏笔，重写该角色截至最新楼层的综合画像。

仅输出单个合法 JSON 对象，不附加解释或多余文字：
{
  "status": "alive | dead | missing | sealed",
  "summary": "不超过50字的人物定位简介，体现最新核心身份",
  "core_profile": [
    "长期有效的身份、出身、能力、师承或性格设定，3-6条"
  ],
  "current_state": [
    {
      "field": "状态 | 身体状况 | 所在地 | 目标 | 进度",
      "value": "截至最新楼层此刻仍成立的持续性现状",
      "floor": 100
    }
  ],
  "relations": [
    {
      "target": "对方角色正名",
      "stage": "简短关系阶段标签，如亲密、挚友、师徒、宿敌",
      "value": "综合最新互动后的当下真实关系与相处模式",
      "floor": 100
    }
  ],
  "open_promises": [
    {
      "text": "尚未兑现的小约定、长期承诺或未结人情，写明涉及对象与具体内容",
      "floor": 20
    }
  ]
}

规则：
1. 只依据给出的事实综合，不编造未发生的剧情。
2. status 严格四选一，禁止写剧情长句。
3. current_state 最多 5 条，每个 field 最多 1 条；已结束的行程、脱离的危机或一时情绪必须淘汰。
4. relations 反映最新楼层的真实关系，参考对方页记录保持双向一致。
5. open_promises 保留尚未兑现的古早与近期约定并标原始楼层，已兑现或取消的一律剔除。
6. 多人在场事件中的战绩、次数或约定计数须核对主语，严禁把他人进度写入当前角色。`;

function extractFloorNumber(line) {
    const s = String(line || '');
    const m = s.match(/\[F(\d+)/) || s.match(/[（(]F(\d+)[）)]/) || s.match(/#F(\d+)/);
    return m ? Number(m[1]) : 0;
}

function stripCiteTail(line) {
    return String(line || '').replace(/\s+cite:\S+/g, '').trim();
}

export function archivePathForCharacter(relPath) {
    return String(relPath || '').replace(/\.md$/, '-archive.md');
}

/** 诊断人物页是否存在“画像陈旧/脏状态”问题，便于 UI 展示待刷新提示与自动排序。 */
export function inspectCharacterProfileHealth(relPath, files = {}) {
    const md = files[relPath];
    if (!md || !relPath.startsWith('wiki/characters/') || relPath.endsWith('-archive.md')) return null;
    const page = parsePageMarkdown(md);
    if (page.frontmatter.category !== 'character') return null;

    const factSec = page.sections.find((s) => s.heading === '已知事实');
    const mainFacts = factSec ? parseSectionBullets(factSec.content || '') : [];
    const arcMd = files[archivePathForCharacter(relPath)];
    let arcFacts = [];
    if (arcMd) {
        const arcPage = parsePageMarkdown(arcMd);
        const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
        arcFacts = arcSec ? parseSectionBullets(arcSec.content || '') : [];
    }
    const allFacts = [...arcFacts, ...mainFacts];
    const factFloors = allFacts.map(extractFloorNumber).filter((n) => n > 0);
    const maxFloor = Math.max(Number(page.frontmatter.updated_through || 0), ...(factFloors.length ? factFloors : [0]));

    const problems = [];
    const rawStatus = String(page.frontmatter.status || '').trim().toLowerCase();
    if (rawStatus && !VALID_ENTITY_STATUSES.has(rawStatus)) {
        problems.push('status 字段含非枚举剧情脏文案');
    }
    const coreSec = page.sections.find((s) => s.heading === '核心设定');
    const coreBullets = coreSec ? parseSectionBullets(coreSec.content || '') : [];
    if (allFacts.length >= 5 && coreBullets.length === 0) {
        problems.push('核心设定为空');
    }
    const stateSec = page.sections.find((s) => s.heading === '当前状态');
    const stateBullets = stateSec ? parseSectionBullets(stateSec.content || '') : [];
    if (stateBullets.length > 5) {
        problems.push(`当前状态堆积 ${stateBullets.length} 条僵尸键`);
    } else if (stateBullets.some((b) => /^(?:status|state|form|identity)\s*[：:]/i.test(b))) {
        problems.push('当前状态含英文未归一旧键');
    }
    const relSec = page.sections.find((s) => s.heading === '人际关系');
    const relBullets = relSec ? parseSectionBullets(relSec.content || '') : [];
    const synthesizedThrough = Number(page.frontmatter.extra?.synthesized_through || 0);
    const recentlySynthesized = synthesizedThrough > 0 && (maxFloor - synthesizedThrough < 60);

    // 仅在「尚未做过综合刷新」或「自上次综合刷新后又推进了 >=60 楼」时才检测关系滞后；
    // 且进一步核对：只有该关系对象在停滞楼层之后仍在本角色事实里出现过，才算真正漏更（避免长期未登场的老熟人反复误报）。
    if (!recentlySynthesized) {
        const staleRelCount = relBullets.filter((b) => {
            const f = extractFloorNumber(b);
            if (!(f > 0 && maxFloor - f >= 120)) return false;
            const tm = String(b).match(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/);
            if (!tm) return true;
            const targetName = tm[1].trim();
            if (!targetName) return true;
            // 若该目标在 f 楼之后从未在本页/归档事实里再出现，说明两人确实久未碰面，不视为过时
            const seenLater = allFacts.some((fact) => {
                const ff = extractFloorNumber(fact);
                return ff > f + 20 && fact.includes(targetName);
            });
            return seenLater;
        }).length;
        if (staleRelCount > 0) {
            problems.push(`${staleRelCount} 条人际关系落后超 120 楼`);
        }
    }

    return {
        relPath,
        title: page.frontmatter.title || relPath,
        aliases: Array.isArray(page.frontmatter.aliases) ? page.frontmatter.aliases : [],
        tier: page.frontmatter.tier || 'major',
        locked: isPageLocked(page),
        totalFacts: allFacts.length,
        maxFloor,
        synthesizedThrough,
        problems,
        isStale: problems.length > 0
    };
}

/** 列出适合执行画像综合刷新的候选角色（按脏污度 + 事实活跃度排序）。 */
export function listSynthesisCandidates(files = {}, {
    minFacts = 4,
    onlyStale = false,
    maxCharacters = 20,
    includeLocked = false,
    ignoreMinFacts = false,
    filterFn = null
} = {}) {
    const list = [];
    for (const relPath of Object.keys(files || {})) {
        if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
        const h = inspectCharacterProfileHealth(relPath, files);
        if (!h) continue;
        if (!includeLocked && h.locked) continue;
        if (!ignoreMinFacts && h.totalFacts < minFacts && !h.isStale) continue;
        if (onlyStale && !h.isStale) continue;
        if (typeof filterFn === 'function' && !filterFn(h)) continue;
        list.push(h);
    }
    const tierWeight = { core: 3, major: 2, minor: 1 };
    list.sort((a, b) =>
        (b.problems.length - a.problems.length)
        || ((tierWeight[b.tier] || 1) - (tierWeight[a.tier] || 1))
        || (b.totalFacts - a.totalFacts)
        || (b.maxFloor - a.maxFloor)
    );
    return maxCharacters > 0 ? list.slice(0, maxCharacters) : list;
}

/** 收集单个角色的完整综合上下文（旧画像 + 归档与近期事实 + 其他角色页对TA的双向关系 + 相关未回收伏笔）。 */
export function collectCharacterSynthesisContext(relPath, files = {}, { headFacts = 8, tailFacts = 36 } = {}) {
    const md = files[relPath];
    if (!md) throw new Error(`找不到人物页：${relPath}`);
    const page = parsePageMarkdown(md);
    const title = page.frontmatter.title || relPath;
    const aliases = page.frontmatter.aliases || [];
    const nameTokens = Array.from(new Set([title, ...aliases].map((x) => String(x || '').trim()).filter((x) => x.length >= 1)));

    // 1. 合并归档页与主页面的全部已知事实，按楼层升序排列
    const arcMd = files[archivePathForCharacter(relPath)];
    const arcFacts = [];
    if (arcMd) {
        const arcPage = parsePageMarkdown(arcMd);
        const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
        if (arcSec) arcFacts.push(...parseSectionBullets(arcSec.content || ''));
    }
    const factSec = page.sections.find((s) => s.heading === '已知事实');
    const mainFacts = factSec ? parseSectionBullets(factSec.content || '') : [];
    const seenFact = new Set();
    const allFacts = [];
    for (const raw of [...arcFacts, ...mainFacts]) {
        const clean = stripCiteTail(raw);
        if (!clean || seenFact.has(clean)) continue;
        seenFact.add(clean);
        allFacts.push({ text: clean, floor: extractFloorNumber(clean) });
    }
    allFacts.sort((a, b) => (a.floor || 999999) - (b.floor || 999999));

    // 头尾采样 + 中段高信号转折保活（约定/关系转折/重大状态变动）+ 长中段等距抽样兜底，避免长线中段关键转折被漏掉
    let sampledFacts;
    if (allFacts.length <= headFacts + tailFacts + 6) {
        sampledFacts = allFacts;
    } else {
        const head = allFacts.slice(0, headFacts);
        const tail = allFacts.slice(-tailFacts);
        const middle = allFacts.slice(headFacts, allFacts.length - tailFacts);
        const keyMiddleRe = /约定|承诺|答应|保证|赌约|欠|约好|下次|拜师|同意书|决裂|和解|同居|搬|表白|亲吻|订婚|结婚|结盟|背叛|仇敌|身亡|去世|失踪|重伤|突破|晋升|离开|解除|真相|秘密|坦白|道歉/;
        const pickedSet = new Set();
        const keyMiddle = middle.filter((f) => keyMiddleRe.test(f.text)).slice(-16);
        for (const f of keyMiddle) pickedSet.add(f);

        // 若中段跨度超过 24 条，按等距均匀补抽最多 6 条里程碑覆盖无显式关键词的剧情过渡
        if (middle.length > 24) {
            const stride = Math.max(1, Math.floor(middle.length / 6));
            for (let i = Math.floor(stride / 2); i < middle.length && pickedSet.size < 22; i += stride) {
                pickedSet.add(middle[i]);
            }
        }
        const mergedMiddle = middle.filter((f) => pickedSet.has(f));
        sampledFacts = [...head, ...mergedMiddle, ...tail];
    }

    // 2. 收集其他人物页中对本角色的「人际关系」双向参考
    const incomingRelations = [];
    for (const [otherPath, otherMd] of Object.entries(files || {})) {
        if (otherPath === relPath || !otherPath.startsWith('wiki/characters/') || !otherPath.endsWith('.md') || otherPath.endsWith('-archive.md')) continue;
        const otherPage = parsePageMarkdown(otherMd);
        const otherTitle = otherPage.frontmatter.title || otherPath;
        const relSec = otherPage.sections.find((s) => s.heading === '人际关系');
        if (!relSec) continue;
        for (const b of parseSectionBullets(relSec.content || '')) {
            const clean = stripCiteTail(b);
            if (nameTokens.some((tok) => clean.includes(`[[${tok}]]`) || clean.startsWith(`${tok}：`))) {
                incomingRelations.push(`「${otherTitle}」眼中的「${title}」：${clean}`);
            }
        }
    }

    // 3. 收集全局未回收伏笔中与本角色相关的条目
    const relatedLoops = [];
    const fsMd = files['wiki/_meta/foreshadowing.md'];
    if (fsMd) {
        try {
            const fsPage = parsePageMarkdown(fsMd);
            const openSec = fsPage.sections.find((s) => s.heading === '未回收伏笔');
            for (const b of parseSectionBullets(openSec?.content || '')) {
                const clean = stripCiteTail(b);
                if (nameTokens.some((tok) => clean.includes(tok))) {
                    relatedLoops.push(clean);
                }
            }
        } catch { /* ignore */ }
    }

    const sectionText = (heading) => {
        const sec = page.sections.find((s) => s.heading === heading);
        const bullets = sec ? parseSectionBullets(sec.content || '').map(stripCiteTail) : [];
        return bullets.length ? bullets.map((b) => `- ${b}`).join('\n') : '（空）';
    };

    const maxFloor = Math.max(
        Number(page.frontmatter.updated_through || 0),
        ...allFacts.map((f) => f.floor).filter((n) => n > 0),
        0
    );

    return {
        relPath,
        title,
        aliases,
        maxFloor,
        totalFacts: allFacts.length,
        currentSummary: page.frontmatter.summary || '',
        currentStatus: page.frontmatter.status || 'alive',
        existingCore: sectionText('核心设定'),
        existingState: sectionText('当前状态'),
        existingRelations: sectionText('人际关系'),
        existingPromises: sectionText('未兑现约定'),
        sampledFacts,
        incomingRelations,
        relatedLoops
    };
}

export function buildSynthesisMessages(ctx, settings = null, stContext = null) {
    const customRules = (settings?.prompts?.customRules || '').trim();
    const userParts = [
        `请综合整理人物【${ctx.title}】的最新档案。别名：${ctx.aliases.join('、') || '无'}；最新楼层：F${ctx.maxFloor}；相关事实共 ${ctx.totalFacts} 条。`,
        customRules ? `## 自定义编译纪律\n${customRules}` : '',
        `## 现有旧档案\n- 旧简介：${ctx.currentSummary || '空'}\n- 旧 status：${ctx.currentStatus}\n### 旧核心设定\n${ctx.existingCore}\n### 旧当前状态\n${ctx.existingState}\n### 旧人际关系\n${ctx.existingRelations}\n### 旧未兑现约定\n${ctx.existingPromises}`,
        ctx.incomingRelations.length
            ? `## 其他角色页对【${ctx.title}】的最新关系记录\n${ctx.incomingRelations.map((x) => `- ${x}`).join('\n')}`
            : '',
        ctx.relatedLoops.length
            ? `## 涉及【${ctx.title}】的未回收伏笔\n${ctx.relatedLoops.map((x) => `- ${x}`).join('\n')}`
            : '',
        `## 按时间顺序排列的已知事实（${ctx.sampledFacts.length}/${ctx.totalFacts} 条）\n${ctx.sampledFacts.map((f) => `- ${f.text}`).join('\n') || '暂无事实'}`,
        `基于截至 F${ctx.maxFloor} 的全部依据输出单个合法 JSON 对象。`
    ].filter(Boolean);

    return composeMessagesWithStPreset({
        baseSystemContent: PROFILE_SYNTH_SYSTEM_PROMPT,
        userTaskContent: userParts.join('\n\n'),
        settings,
        stContext,
        stage: 'synthesis'
    });
}

export function parseSynthesisResult(rawText, fallbackMaxFloor = 0) {
    const { value: obj, repaired } = typeof rawText === 'string' ? readModelResult(rawText) : { value: rawText };
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('人物画像综合刷新返回的 JSON 不合法');
    }
    const rawStatus = String(obj.status || '').trim().toLowerCase();
    const status = VALID_ENTITY_STATUSES.has(rawStatus) ? rawStatus : null;
    const summary = String(obj.summary || '').trim().slice(0, 80);

    const core_profile = Array.isArray(obj.core_profile)
        ? obj.core_profile.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
        : [];

    // 当前状态按标准槽位去重，最多 5 条，确保彻底消灭僵尸键
    const stateByField = new Map();
    for (const item of Array.isArray(obj.current_state) ? obj.current_state : []) {
        if (!item || typeof item !== 'object') continue;
        const val = String(item.value || '').trim();
        if (!val) continue;
        const field = canonicalStateField(item.field || '状态');
        const floor = Math.max(0, Math.floor(Number(item.floor) || fallbackMaxFloor || 0));
        stateByField.set(field, { field, value: val, floor });
    }
    const current_state = Array.from(stateByField.values()).slice(0, 5);

    // 人际关系按 target 去重
    const relByTarget = new Map();
    for (const item of Array.isArray(obj.relations) ? obj.relations : []) {
        if (!item || typeof item !== 'object') continue;
        const target = String(item.target || '').replace(/^\[\[|\]\]$/g, '').trim();
        const val = String(item.value || '').trim();
        if (!target || !val) continue;
        const stage = String(item.stage || '').trim();
        const floor = Math.max(0, Math.floor(Number(item.floor) || fallbackMaxFloor || 0));
        relByTarget.set(target.toLowerCase(), { target, stage, value: val, floor });
    }
    const relations = Array.from(relByTarget.values());

    // 未兑现约定去重
    const seenProm = new Set();
    const open_promises = [];
    for (const item of Array.isArray(obj.open_promises) ? obj.open_promises : []) {
        const text = typeof item === 'string' ? item.trim() : String(item?.text || '').trim();
        if (!text || seenProm.has(text)) continue;
        seenProm.add(text);
        const floor = typeof item === 'object' ? Math.max(0, Math.floor(Number(item?.floor) || 0)) : extractFloorNumber(text);
        open_promises.push({ text, floor });
    }

    const clearPromises = !repaired && Array.isArray(obj.open_promises) && obj.open_promises.length === 0;
    return { status, summary, core_profile, current_state, relations, open_promises, clearPromises };
}

/** 纯函数：将综合刷新结果安全应用到目标人物页（严守整页锁与小节锁，绝不碰已知事实与归档页）。 */
export function applySynthesisToPage(oldMarkdown, synth, { maxFloor = 0 } = {}) {
    const page = parsePageMarkdown(oldMarkdown);
    if (isPageLocked(page)) {
        return { markdown: oldMarkdown, skippedLocked: true, updatedSections: [] };
    }

    const updatedSections = [];
    if (synth.status && VALID_ENTITY_STATUSES.has(synth.status)) {
        page.frontmatter.status = synth.status;
    }
    if (synth.summary) {
        page.frontmatter.summary = synth.summary;
    }
    if (maxFloor > 0) {
        page.frontmatter.updated_through = Math.max(Number(page.frontmatter.updated_through || 0), maxFloor);
        if (!page.frontmatter.extra || typeof page.frontmatter.extra !== 'object') {
            page.frontmatter.extra = {};
        }
        page.frontmatter.extra.synthesized_through = String(maxFloor);
    }

    if (synth.core_profile.length > 0 && !isSectionLocked(page, '核心设定')) {
        const sec = ensureSection(page, '核心设定');
        sec.content = formatSectionBullets(synth.core_profile);
        updatedSections.push('核心设定');
    }

    if (synth.current_state.length > 0 && !isSectionLocked(page, '当前状态')) {
        const sec = ensureSection(page, '当前状态');
        const lines = synth.current_state.map((s) => `${s.field}：${s.value}${s.floor > 0 ? `（F${s.floor}）` : ''}`);
        sec.content = formatSectionBullets(lines);
        updatedSections.push('当前状态');
    }

    if (synth.relations.length > 0 && !isSectionLocked(page, '人际关系')) {
        const sec = ensureSection(page, '人际关系');
        const lines = synth.relations.map((r) => {
            const stagePrefix = r.stage ? `【${r.stage}】` : '';
            return `[[${r.target}]]：${stagePrefix}${r.value}${r.floor > 0 ? `（F${r.floor}）` : ''}`;
        });
        sec.content = formatSectionBullets(lines);
        updatedSections.push('人际关系');
    }

    if (!isSectionLocked(page, '未兑现约定')) {
        const existingSec = page.sections.find((s) => s.heading === '未兑现约定');
        if (synth.open_promises.length > 0) {
            const sec = ensureSection(page, '未兑现约定');
            const lines = synth.open_promises.map((p) => {
                const hasFloorTag = /^\[F\d+\]/.test(p.text);
                return hasFloorTag || p.floor <= 0 ? p.text : `[F${p.floor}] ${p.text}`;
            });
            sec.content = formatSectionBullets(lines);
            updatedSections.push('未兑现约定');
        } else if (synth.clearPromises && existingSec && existingSec.content.trim()) {
            // 模型明确确认已全部兑现时清空旧约定
            existingSec.content = '';
            updatedSections.push('未兑现约定');
        }
    }

    return {
        markdown: serializePageMarkdown(page),
        skippedLocked: false,
        updatedSections
    };
}

/** 刷新单个角色画像（callModel 由调用方注入，便于生产与单测解耦）。 */
export async function synthesizeCharacterProfile({ relPath, files, settings, callModel, stContext = null, signal = null }) {
    if (typeof callModel !== 'function') throw new Error('缺少副模型调用函数');
    const ctx = collectCharacterSynthesisContext(relPath, files);
    const messages = buildSynthesisMessages(ctx, settings, stContext);
    const rawText = await callModel({ messages, context: ctx, signal });
    const synth = parseSynthesisResult(rawText, ctx.maxFloor);
    const applied = applySynthesisToPage(files[relPath], synth, { maxFloor: ctx.maxFloor });
    return {
        relPath,
        title: ctx.title,
        maxFloor: ctx.maxFloor,
        totalFacts: ctx.totalFacts,
        synth,
        markdown: applied.markdown,
        skippedLocked: applied.skippedLocked,
        updatedSections: applied.updatedSections
    };
}
