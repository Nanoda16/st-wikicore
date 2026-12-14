import { povReason } from '../engine/injection-policy.js';
// 可选「条件式决策模型」路由层：
// - 默认关闭；支持工作台内「关闭 / 智能按需 / 始终开启」三档；
// - 静态前缀实体路由表按 Commit 缓存以吃满 Prompt Caching；
// - 单次无重试硬超时（默认 2.8s），输出锁死 120 tokens 极短 JSON（pick / expand / raw）；
// - expand 改写词立刻回喂本地 wikicore.wasm 二次毫秒级检索；
// - 内置 Swipe 内存缓存，重刷零延迟且记忆不抖动；任何异常/超时静默降级放行本地结果。

import { DEFAULT_STRIP_TAGS } from '../config/defaults.js';
import { sha256HexSync } from '../storage/mini-vcs.js';
import { callGeminiDecisionsBatched, chatCompletion } from '../write-path/api-client.js';
import { computeMessageUid, sanitizeRpMessageForCompile } from '../write-path/extractor.js';

const RECALL_CUE_RE = /还记得|记不记得|当初|当年|以前|之前|上次|那次|答应过|承诺过|说过|留下的|怎么来的|真相|信物|暗号|原话|那件事|那个东西|那个人/;
const DANGLING_PRONOUN_RE = /那个|那件|那把|那枚|那封|那块|那位|那个人|她给的|他给的|她说的|他说的|那句话|这件事/;
const QUESTION_CUE_RE = /[？?]|吗$|呢$|什么|哪|谁|怎么|为何|为什么/;

const MAX_CACHE_ENTRIES = 32;

/** 毫秒级本地唤醒门控：判断本轮是否值得调用决策模型，杜绝普通推进白等。 */
export function evaluateDecisionGate({
    mode = 'off',
    userQuery = '',
    recentTail = '',
    directAliasHits = [],
    wasmHits = [],
    currentFloor = 0,
    dormantGapFloors = 150
} = {}) {
    if (mode === 'off') {
        return { shouldTrigger: false, reasons: [], score: 0 };
    }
    if (mode === 'always') {
        return { shouldTrigger: true, reasons: ['始终开启模式'], score: 10 };
    }

    const q = String(userQuery || '').trim();
    if (!q || q.length < 4) {
        return { shouldTrigger: false, reasons: [], score: 0 };
    }

    let score = 0;
    const reasons = [];

    const hasRecallCue = RECALL_CUE_RE.test(q);
    const hasDangling = DANGLING_PRONOUN_RE.test(q);
    const hasQuestion = QUESTION_CUE_RE.test(q);

    // 信号 1：回忆意图词共现悬空指代或未直点名
    if (hasRecallCue && (hasDangling || directAliasHits.length === 0)) {
        score += 3;
        reasons.push('回忆意图共现隐晦指代');
    } else if (hasRecallCue && hasQuestion) {
        score += 2;
        reasons.push('显式历史回溯追问');
    } else if (hasDangling && directAliasHits.length === 0 && hasQuestion) {
        score += 2;
        reasons.push('无先行词指代疑问');
    }

    // 信号 2：WASM 初筛置信度塌陷或分数极度平坦（且本身带有追问/回忆意图）
    // 注意：wikicore.wasm 返回的 fused_score 是 RRF 倒数排名融合分（上限 ~0.033），必须优先以 bm25_score 判断真实词面置信度；
    // 仅在外部桩测试未提供 bm25_score 时回退检查 fused_score。
    if (hasQuestion || hasRecallCue) {
        const hasBm25Field = wasmHits.length > 0 && wasmHits[0] != null && typeof wasmHits[0].bm25_score === 'number';
        if (wasmHits.length === 0) {
            score += 2;
            reasons.push('本地检索置信度低');
        } else if (hasBm25Field) {
            const b1 = Number(wasmHits[0].bm25_score || 0);
            const b2 = Number(wasmHits[1]?.bm25_score || 0);
            if (b1 < 12) {
                score += 2;
                reasons.push('本地检索置信度低');
            } else if (b2 > 0 && (b1 - b2) / Math.max(1, b1) < 0.08) {
                score += 1;
                reasons.push('本地候选分歧接近');
            }
        } else {
            const top1 = Number(wasmHits?.[0]?.fused_score || 0);
            const top2 = Number(wasmHits?.[1]?.fused_score || 0);
            if (top1 < 0.25) {
                score += 2;
                reasons.push('本地检索置信度低');
            } else if (top2 > 0 && (top1 - top2) / Math.max(0.001, top1) < 0.08) {
                score += 1;
                reasons.push('本地候选分歧接近');
            }
        }
    }

    // 信号 3：本轮命中的直点名或初筛实体长期沉寂（超 150 楼未出场）
    if (currentFloor > dormantGapFloors && directAliasHits.length > 0) {
        const hasAncient = directAliasHits.some((h) => {
            const lastF = Number(h.updatedThrough || 0);
            return lastF > 0 && (currentFloor - lastF) >= dormantGapFloors;
        });
        if (hasAncient) {
            score += 2;
            reasons.push('命中沉寂古早实体');
        }
    }

    // 信号 4：如果本轮仅是普通推进且近楼文本已含明确主体，不因单个代词误触发
    if (score >= 3) {
        return { shouldTrigger: true, reasons, score };
    }
    if (score >= 2 && recentTail && directAliasHits.length === 0) {
        return { shouldTrigger: true, reasons, score };
    }
    return { shouldTrigger: false, reasons, score };
}

/** 生成按 Commit 稳定的静态精简实体路由表前缀，吃满主流 API 的 Prompt Caching。 */
export function buildStaticRoutePrefix(pagesList = [], { maxEntities = 150, secretMode = 'gm' } = {}) {
    const eligible = (pagesList || [])
        .filter((p) => p && p.category !== '_meta' && p.category !== 'episode' && p.category !== 'arc' && p.category !== 'archive')
        .sort((a, b) => String(a.title || a.page_id || '').localeCompare(String(b.title || b.page_id || '')))
        .slice(0, maxEntities);

    const codeToPageId = new Map();
    const titleToPageId = new Map();
    const lines = [];
    eligible.forEach((p, idx) => {
        const code = `E${String(idx + 1).padStart(2, '0')}`;
        const pageId = p.id || p.page_id || p.title;
        const title = String(p.title || pageId).trim();
        codeToPageId.set(code, pageId);
        if (title) titleToPageId.set(title.toLowerCase(), pageId);
        if (pageId) titleToPageId.set(String(pageId).toLowerCase(), pageId);
        const aliases = Array.isArray(p.aliases) && p.aliases.length ? ` | 别名:${p.aliases.slice(0, 4).join(',')}` : '';
        const sum = p.summary && !povReason('summary', secretMode) ? ` | ${String(p.summary).replace(/\s+/g, ' ').trim().slice(0, 36)}` : '';
        lines.push(`[${code}] ${title} (${p.category})${aliases}${sum}`);
    });

    const systemPrompt = [
        '你是长篇角色扮演记忆库的极速检索路由器。',
        '【实体目录】',
        lines.join('\n') || '（空）',
        '',
        '根据【实体目录】【近楼对白】【本地初筛候选】与【本轮发言】，完成指代消解与查询改写：',
        '1. pick：仔细比对目录中的简介和别名，选出 1~4 个与本轮暗指、职业、物品或事件直接相关的实体编号或目录正名（如 ["E04"] 或 ["词条名"]）；只有目录中完全无匹配时才留空 []。',
        '2. expand：把本轮发言中的暗喻、代词翻译成 0~2 个简短具体的中文检索词（供本地引擎二次检索）。',
        '3. raw：仅当字面原话、口令、金额会改变回答时，从【允许核对的楼层锚点】中选出最多 2 个数字楼号（如 [312]），严禁编造不在列表中的楼号；普通回忆留空 []。',
        secretMode === 'pov' ? '4. 当前为严格角色视角模式，不得推测或引用角色未知的暗线机密。' : '',
        '严格仅输出单行合法 JSON，禁止输出理由、解释或思考过程。示例：{"pick":["E04"],"expand":["关键词"],"raw":[]}'
    ].filter(Boolean).join('\n');

    return { systemPrompt, codeToPageId, titleToPageId, entityCount: eligible.length };
}

/** 脱水近 2 楼上文：剥离思维链与状态栏，优先保留对白与收尾动作句，控制在 400 字内。 */
export function dehydrateRecentContext(recentMessages = [], { stripTags = DEFAULT_STRIP_TAGS, maxChars = 400 } = {}) {
    const tail = (recentMessages || []).slice(-2);
    const parts = [];
    for (const m of tail) {
        if (!m) continue;
        const speaker = String(m.name || (m.is_user ? '主角' : '角色')).trim();
        const cleaned = sanitizeRpMessageForCompile(m.mes || m.content || '', { maxCharsPerFloor: 1000, stripTags });
        if (!cleaned) continue;
        const clip = cleaned.length > 200 ? `…${cleaned.slice(-200)}` : cleaned;
        parts.push(`${speaker}：${clip.replace(/\s+/g, ' ').trim()}`);
    }
    return parts.join('\n').slice(0, maxChars);
}

/** 解析决策模型返回的极短 JSON，并用本地白名单过滤掉一切幻觉 ID 或非法楼层（同时支持实体编号与目录正名）。 */
export function parseDecisionOutput(rawText, { codeToPageId = new Map(), titleToPageId = new Map(), allowedRawFloors = new Set() } = {}) {
    let s = String(rawText || '').trim();
    s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first < 0 || last <= first) {
        return { ok: false, pickPageIds: [], expandTerms: [], rawFloors: [] };
    }
    let slice = s.slice(first, last + 1);
    // 容错修复部分轻量模型在数组末尾偶发多输出一个引号的情况（例如 "raw":[]"}）
    slice = slice.replace(/\]"\s*\}/g, ']}');
    try {
        const obj = JSON.parse(slice);
        const pickPageIds = [];
        for (const item of Array.isArray(obj.pick) ? obj.pick : []) {
            const rawItem = String(item || '').trim();
            if (!rawItem) continue;
            const mapped = codeToPageId.get(rawItem.toUpperCase())
                || titleToPageId.get(rawItem.toLowerCase());
            if (mapped && !pickPageIds.includes(mapped)) pickPageIds.push(mapped);
            if (pickPageIds.length >= 4) break;
        }
        const expandTerms = [];
        for (const term of Array.isArray(obj.expand) ? obj.expand : []) {
            const clean = String(term || '').replace(/\s+/g, ' ').trim().slice(0, 32);
            if (clean.length >= 2 && !expandTerms.includes(clean)) expandTerms.push(clean);
            if (expandTerms.length >= 2) break;
        }
        const rawFloors = [];
        for (const f of Array.isArray(obj.raw) ? obj.raw : []) {
            const num = Math.floor(Number(String(f).replace(/^F/i, '')) || 0);
            if (num > 0 && allowedRawFloors.has(num) && !rawFloors.includes(num)) {
                rawFloors.push(num);
            }
            if (rawFloors.length >= 2) break;
        }
        return { ok: true, pickPageIds, expandTerms, rawFloors };
    } catch {
        return { ok: false, pickPageIds: [], expandTerms: [], rawFloors: [] };
    }
}

export function resolveDecisionProtocol(profile = null) {
    if (!profile) return 'openai_chat';
    if (profile.protocol === 'gemini_decisions' || profile.protocol === 'decisions' || profile.kind === 'decision') {
        return 'gemini_decisions';
    }
    const model = String(profile.model || '');
    const baseUrl = String(profile.baseUrl || '');
    if (/gemini-decision|pplx-decider|lingdt-decision|typesafe\/jev|liquid\/d1/i.test(model)
        || /\/decisions$|\/systemone$/i.test(baseUrl)) {
        return 'gemini_decisions';
    }
    return 'openai_chat';
}

/** 构造 Gemini Decisions API (/v1beta/decisions) 的共享上下文与并行 noul 评分题，0 输出 token，零 JSON 幻觉。 */
export function buildGeminiDecisionsPayload({
    pagesList = [],
    priorityPageIds = [],
    candidateSnippets = [],
    allowedRawFloors = new Set(),
    userQuery = '',
    recentText = '',
    secretMode = 'gm',
    maxEntities = 120
} = {}) {
    const prioRank = new Map();
    (priorityPageIds || []).forEach((id, idx) => {
        if (id && !prioRank.has(id)) prioRank.set(id, idx);
    });
    const tierWeight = (p) => {
        const t = String(p?.frontmatter?.tier || p?.tier || '').toLowerCase();
        if (t === 'core') return 3;
        if (t === 'major') return 2;
        if (p?.category === 'character') return 1;
        return 0;
    };
    const eligible = (pagesList || [])
        .filter((p) => p && p.category !== '_meta' && p.category !== 'episode' && p.category !== 'arc' && p.category !== 'archive')
        .sort((a, b) => {
            const idA = a.id || a.page_id || a.title;
            const idB = b.id || b.page_id || b.title;
            const pA = prioRank.has(idA) ? prioRank.get(idA) : 1e9;
            const pB = prioRank.has(idB) ? prioRank.get(idB) : 1e9;
            if (pA !== pB) return pA - pB;
            const twDiff = tierWeight(b) - tierWeight(a);
            if (twDiff !== 0) return twDiff;
            const upDiff = Number(b.frontmatter?.updated_through || b.updated_through || 0)
                - Number(a.frontmatter?.updated_through || a.updated_through || 0);
            if (upDiff !== 0) return upDiff;
            const inDiff = Number(b.in_degree || b.inDegree || 0) - Number(a.in_degree || a.inDegree || 0);
            if (inDiff !== 0) return inDiff;
            return String(a.title || a.page_id || '').localeCompare(String(b.title || b.page_id || ''));
        })
        .slice(0, maxEntities);

    const keyToPageId = new Map();
    const entityLines = [];
    const questions = {};

    eligible.forEach((p, idx) => {
        const qKey = `ent_${String(idx + 1).padStart(2, '0')}`;
        const pageId = p.id || p.page_id || p.title;
        const title = p.title || pageId;
        keyToPageId.set(qKey, pageId);
        const aliases = Array.isArray(p.aliases) && p.aliases.length ? ` | 别名:${p.aliases.slice(0, 4).join(',')}` : '';
        const sum = p.summary && !povReason('summary', secretMode) ? ` | ${String(p.summary).replace(/\s+/g, ' ').trim().slice(0, 56)}` : '';
        entityLines.push(`[${qKey}] ${title} (${p.category})${aliases}${sum}`);
        questions[qKey] = {
            type: 'noul',
            instructions: `[${qKey}]「${title}」是否与本轮发言或暗指直接相关？`
        };
    });

    const rawFloorList = Array.from(allowedRawFloors || [])
        .map((n) => Math.floor(Number(n) || 0))
        .filter((n) => n > 0)
        .slice(0, 6);
    for (const fl of rawFloorList) {
        questions[`raw_${fl}`] = {
            type: 'noul',
            instructions: `本轮是否在追问 F${fl} 的字面原话、口令或数字？`
        };
    }

    const input = [
        secretMode === 'pov' ? '视角限制：严格角色视角模式，不得关联角色未知的暗线机密。' : '',
        recentText ? `【近楼对白】\n${recentText}` : '',
        `【本轮发言】\n${String(userQuery || '').slice(0, 400)}`,
        candidateSnippets?.length ? `【本地初筛摘要】\n${candidateSnippets.slice(0, 10).join('\n')}` : '',
        `【候选记忆条目】\n${entityLines.join('\n') || '（空）'}`
    ].filter(Boolean).join('\n\n');

    return { input, questions, keyToPageId, rawFloorList };
}

/** 解析 Gemini Decisions API 返回的 calibrated noul 概率分布，提取高置信度实体与原话楼层。 */
export function parseGeminiDecisionsAnswers(answers = {}, {
    keyToPageId = new Map(),
    rawFloorList = [],
    entityThreshold = 0.55,
    rawThreshold = 0.65,
    maxPicks = 4,
    maxRawFloors = 2
} = {}) {
    const extractNoulProb = (ans) => {
        if (typeof ans === 'number') return ans;
        if (!ans || typeof ans !== 'object') return NaN;
        return Number(ans.noul ?? ans.probability ?? ans.yes);
    };
    const scoredEntities = [];
    for (const [qKey, pageId] of keyToPageId.entries()) {
        const ans = answers?.[qKey];
        const prob = extractNoulProb(ans);
        if (Number.isFinite(prob) && prob >= entityThreshold) {
            scoredEntities.push({ pageId, prob, confidence: Number(ans?.confidence || 0) });
        }
    }
    scoredEntities.sort((a, b) => (b.prob - a.prob) || (b.confidence - a.confidence));
    const pickPageIds = scoredEntities.slice(0, maxPicks).map((x) => x.pageId);
    const pickScores = Object.fromEntries(scoredEntities.slice(0, maxPicks).map((x) => [x.pageId, x.prob]));

    const scoredRaw = [];
    for (const fl of rawFloorList || []) {
        const ans = answers?.[`raw_${fl}`];
        const prob = extractNoulProb(ans);
        if (Number.isFinite(prob) && prob >= rawThreshold) {
            scoredRaw.push({ floor: fl, prob });
        }
    }
    scoredRaw.sort((a, b) => b.prob - a.prob);
    const rawFloors = scoredRaw.slice(0, maxRawFloors).map((x) => x.floor);

    return { pickPageIds, pickScores, rawFloors };
}

function normalizeRerankInputs({
    factGroups = [],
    episodeCandidates = [],
    secretMode = 'gm',
    maxFactsTotal = 60,
    maxEpisodes = 20
} = {}) {
    const factItems = [];
    const perGroupCap = factGroups.length > 1
        ? Math.max(12, Math.floor(maxFactsTotal / factGroups.length))
        : maxFactsTotal;
    for (const grp of factGroups || []) {
        if (!grp?.pageId || !Array.isArray(grp.facts) || grp.facts.length === 0) continue;
        const slice = grp.facts.slice(0, perGroupCap);
        for (const f of slice) {
            if (factItems.length >= maxFactsTotal) break;
            const text = String(f?.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            if (!text || !f?.key) continue;
            factItems.push({
                pageId: grp.pageId,
                title: String(grp.title || grp.pageId).trim(),
                factKey: String(f.key),
                text
            });
        }
        if (factItems.length >= maxFactsTotal) break;
    }

    // 严格 POV 模式下禁止向决策模型暴露未分视角的自由幕摘要
    const allowEpisodeSummary = !povReason('summary', secretMode);
    const epItems = [];
    if (allowEpisodeSummary) {
        for (const ep of (episodeCandidates || []).slice(0, maxEpisodes)) {
            if (!ep?.pageId) continue;
            const summary = String(ep.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            if (!summary) continue;
            epItems.push({
                pageId: ep.pageId,
                title: String(ep.title || ep.pageId).trim(),
                summary
            });
        }
    }
    return { factItems, epItems };
}

/** 构造第 3 层「焦点人物超配额事实 + 历史幕摘要」并行 Decisions API 精排请求（0 输出 token）。 */
export function buildDeepRerankDecisionsPayload({
    factGroups = [],
    episodeCandidates = [],
    userQuery = '',
    recentText = '',
    secretMode = 'gm',
    maxFactsTotal = 96,
    maxEpisodes = 20
} = {}) {
    const { factItems, epItems } = normalizeRerankInputs({
        factGroups,
        episodeCandidates,
        secretMode,
        maxFactsTotal,
        maxEpisodes
    });
    const factKeyMap = new Map();
    const episodeKeyMap = new Map();
    const factLines = [];
    const epLines = [];
    const questions = {};

    factItems.forEach((item, idx) => {
        const code = `F${String(idx + 1).padStart(2, '0')}`;
        const qKey = `fact_${String(idx + 1).padStart(2, '0')}`;
        factKeyMap.set(qKey, { code, pageId: item.pageId, factKey: item.factKey });
        factLines.push(`[${code}] (${item.title}) ${item.text}`);
        questions[qKey] = {
            type: 'noul',
            instructions: `[${code}] 这条关于「${item.title}」的过往经历，是否与本轮发言或提问的话题、细节、同义物品或事件直接相关？`
        };
    });

    epItems.forEach((ep, idx) => {
        const code = `EP${String(idx + 1).padStart(2, '0')}`;
        const qKey = `ep_${String(idx + 1).padStart(2, '0')}`;
        episodeKeyMap.set(qKey, { code, pageId: ep.pageId });
        epLines.push(`[${code}] ${ep.title}：${ep.summary}`);
        questions[qKey] = {
            type: 'noul',
            instructions: `[${code}] 这一幕剧情摘要是否包含本轮发言或提问涉及的具体事件或细节？`
        };
    });

    const input = [
        secretMode === 'pov' ? '视角限制：严格角色视角模式，仅基于给定公开事实判断，不得推测角色未知机密。' : '',
        recentText ? `【近楼对白】\n${recentText}` : '',
        `【本轮发言】\n${String(userQuery || '').slice(0, 400)}`,
        factLines.length ? `【候选人物过往事实】\n${factLines.join('\n')}` : '',
        epLines.length ? `【候选历史幕摘要】\n${epLines.join('\n')}` : ''
    ].filter(Boolean).join('\n\n');

    return { input, questions, factKeyMap, episodeKeyMap };
}

/** 解析深度精排 Decisions API 返回的概率分布，按人物页整理高分事实与最相关历史幕。 */
export function parseDeepRerankDecisionsAnswers(answers = {}, {
    factKeyMap = new Map(),
    episodeKeyMap = new Map(),
    factThreshold = 0.50,
    episodeThreshold = 0.58,
    maxFactsPerPage = 6,
    maxEpisodes = 1
} = {}) {
    const extractProb = (ans) => {
        if (typeof ans === 'number') return ans;
        if (!ans || typeof ans !== 'object') return NaN;
        return Number(ans.noul ?? ans.probability ?? ans.yes);
    };

    const groupedFacts = new Map();
    for (const [qKey, meta] of factKeyMap.entries()) {
        const ans = answers?.[qKey];
        const prob = extractProb(ans);
        if (!Number.isFinite(prob) || prob < factThreshold) continue;
        if (!groupedFacts.has(meta.pageId)) groupedFacts.set(meta.pageId, []);
        groupedFacts.get(meta.pageId).push({
            factKey: meta.factKey,
            prob,
            confidence: Number(ans?.confidence || 0)
        });
    }

    const factScoresByPage = new Map();
    let factHitCount = 0;
    for (const [pageId, list] of groupedFacts.entries()) {
        list.sort((a, b) => (b.prob - a.prob) || (b.confidence - a.confidence));
        const topMap = new Map();
        for (const item of list.slice(0, maxFactsPerPage)) {
            topMap.set(item.factKey, item.prob);
            factHitCount += 1;
        }
        if (topMap.size > 0) factScoresByPage.set(pageId, topMap);
    }

    const epScored = [];
    for (const [qKey, meta] of episodeKeyMap.entries()) {
        const ans = answers?.[qKey];
        const prob = extractProb(ans);
        if (Number.isFinite(prob) && prob >= episodeThreshold) {
            epScored.push({ pageId: meta.pageId, prob, confidence: Number(ans?.confidence || 0) });
        }
    }
    epScored.sort((a, b) => (b.prob - a.prob) || (b.confidence - a.confidence));
    const topEpisodes = epScored.slice(0, maxEpisodes);

    return { factScoresByPage, topEpisodes, factHitCount };
}

/** 构造 OpenAI 兼容对话模型的页内事实与历史幕编号精排消息。 */
export function buildDeepRerankChatMessages({
    factGroups = [],
    episodeCandidates = [],
    userQuery = '',
    recentText = '',
    secretMode = 'gm',
    maxFactsTotal = 60,
    maxEpisodes = 20
} = {}) {
    const { factItems, epItems } = normalizeRerankInputs({
        factGroups,
        episodeCandidates,
        secretMode,
        maxFactsTotal,
        maxEpisodes
    });
    const codeToFact = new Map();
    const codeToEpisode = new Map();
    const factLines = [];
    const epLines = [];

    factItems.forEach((item, idx) => {
        const code = `F${String(idx + 1).padStart(2, '0')}`;
        codeToFact.set(code, { pageId: item.pageId, factKey: item.factKey });
        factLines.push(`[${code}] (${item.title}) ${item.text}`);
    });
    epItems.forEach((ep, idx) => {
        const code = `EP${String(idx + 1).padStart(2, '0')}`;
        codeToEpisode.set(code, { pageId: ep.pageId });
        epLines.push(`[${code}] ${ep.title}：${ep.summary}`);
    });

    const systemPrompt = [
        '你是长篇角色扮演记忆库的细粒度记忆精排器。',
        '请根据【本轮发言】与【近楼对白】，从候选编号中挑出语义最相关（包括同义表述、概括词对应的具体物品或旧事件）的条目：',
        '1. facts：按相关度从高到低选出 0~6 个事实编号（如 ["F08","F19"]）；若无相关条则留空 []。',
        '2. episodes：仅在有明确对应事件时选出 0~1 个历史幕编号（如 ["EP03"]）；否则留空 []。',
        secretMode === 'pov' ? '3. 当前为严格角色视角模式，只依据已提供条目判断，不得推测角色未知机密。' : '',
        '严格仅输出单行合法 JSON，禁止输出理由或思考过程。示例：{"facts":["F08"],"episodes":[]}'
    ].filter(Boolean).join('\n');

    const userContent = [
        recentText ? `【近楼对白】\n${recentText}` : '',
        `【本轮发言】\n${String(userQuery || '').slice(0, 400)}`,
        factLines.length ? `【候选人物过往事实】\n${factLines.join('\n')}` : '',
        epLines.length ? `【候选历史幕摘要】\n${epLines.join('\n')}` : ''
    ].filter(Boolean).join('\n\n');

    return {
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
        ],
        codeToFact,
        codeToEpisode,
        totalCandidates: factItems.length + epItems.length
    };
}

/** 解析对话模型返回的深度精排编号 JSON（严格白名单校验）。 */
export function parseDeepRerankChatOutput(rawText, {
    codeToFact = new Map(),
    codeToEpisode = new Map(),
    maxFactsPerPage = 6,
    maxEpisodes = 1
} = {}) {
    let s = String(rawText || '').trim();
    s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first < 0 || last <= first) {
        return { ok: false, factScoresByPage: new Map(), topEpisodes: [], factHitCount: 0 };
    }
    const slice = s.slice(first, last + 1).replace(/\]"\s*\}/g, ']}');
    try {
        const obj = JSON.parse(slice);
        const factScoresByPage = new Map();
        const seenFacts = new Set();
        let rank = 0;
        let factHitCount = 0;
        for (const rawCode of Array.isArray(obj.facts) ? obj.facts : []) {
            const code = String(rawCode || '').trim().replace(/^\[|\]$/g, '').toUpperCase();
            const hit = codeToFact.get(code);
            if (!hit || seenFacts.has(code)) continue;
            seenFacts.add(code);
            if (!factScoresByPage.has(hit.pageId)) factScoresByPage.set(hit.pageId, new Map());
            const pageMap = factScoresByPage.get(hit.pageId);
            if (pageMap.size >= maxFactsPerPage) continue;
            const prob = Math.max(0.60, 0.95 - rank * 0.05);
            pageMap.set(hit.factKey, prob);
            rank += 1;
            factHitCount += 1;
        }
        const topEpisodes = [];
        const seenEps = new Set();
        for (const rawCode of Array.isArray(obj.episodes) ? obj.episodes : []) {
            const code = String(rawCode || '').trim().replace(/^\[|\]$/g, '').toUpperCase();
            const hit = codeToEpisode.get(code);
            if (!hit || seenEps.has(hit.pageId)) continue;
            seenEps.add(hit.pageId);
            topEpisodes.push({ pageId: hit.pageId, prob: 0.85 });
            if (topEpisodes.length >= maxEpisodes) break;
        }
        return { ok: true, factScoresByPage, topEpisodes, factHitCount };
    } catch {
        return { ok: false, factScoresByPage: new Map(), topEpisodes: [], factHitCount: 0 };
    }
}

export class DecisionRouter {
    constructor({ settingsStore, fetchImpl = globalThis.fetch, stContextProvider = null } = {}) {
        this.settingsStore = settingsStore;
        this.fetchImpl = fetchImpl;
        this.stContextProvider = stContextProvider;
        this._prefixCacheKey = '';
        this._prefixCache = null;
        this._swipeCache = new Map(); // swipeKey -> decisionResult
        this._deepRerankCache = new Map(); // swipeKey -> deepRerankResult
    }

    getConfig() {
        const settings = this.settingsStore?.get?.();
        const dec = settings?.injection?.decision || {};
        const mode = ['off', 'auto', 'always'].includes(dec.mode) ? dec.mode : 'off';
        const profileId = settings?.api?.activeProfiles?.decision || '';
        const profiles = Array.isArray(settings?.api?.profiles) ? settings.api.profiles : [];
        const profile = profileId ? (profiles.find((p) => p.id === profileId) || null) : null;
        const protocol = resolveDecisionProtocol(profile);
        return {
            mode,
            profile,
            protocol,
            timeoutMs: Math.max(800, Math.min(8000, Number(dec.timeoutMs ?? 2800))),
            skipEmbeddingWhenTriggered: dec.skipEmbeddingWhenTriggered !== false,
            connectionMode: settings?.api?.connectionMode || 'direct',
            useStProxy: Boolean(settings?.api?.useStProxy),
            stripTags: settings?.prompts?.stripTags || DEFAULT_STRIP_TAGS
        };
    }

    isReady() {
        const cfg = this.getConfig();
        if (cfg.mode === 'off' || !cfg.profile) return false;
        if (cfg.protocol === 'gemini_decisions') {
            return Boolean(cfg.profile.model || 'gemini-decision-1');
        }
        return Boolean(cfg.profile.baseUrl && cfg.profile.model);
    }

    _getOrBuildPrefix(commitId, pagesList, secretMode) {
        const key = `${commitId || 'none'}::${pagesList.length}::${secretMode}`;
        if (this._prefixCacheKey === key && this._prefixCache) {
            return this._prefixCache;
        }
        const built = buildStaticRoutePrefix(pagesList, { maxEntities: 150, secretMode });
        this._prefixCacheKey = key;
        this._prefixCache = built;
        return built;
    }

    _rememberSwipeCache(key, value) {
        if (this._swipeCache.has(key)) this._swipeCache.delete(key);
        this._swipeCache.set(key, value);
        while (this._swipeCache.size > MAX_CACHE_ENTRIES) {
            const oldestKey = this._swipeCache.keys().next().value;
            this._swipeCache.delete(oldestKey);
        }
    }

    _rememberDeepRerankCache(key, value) {
        if (this._deepRerankCache.has(key)) this._deepRerankCache.delete(key);
        this._deepRerankCache.set(key, value);
        while (this._deepRerankCache.size > MAX_CACHE_ENTRIES) {
            const oldestKey = this._deepRerankCache.keys().next().value;
            this._deepRerankCache.delete(oldestKey);
        }
    }

    /** 执行一次单跳、无重试、带硬超时的决策模型路由调用（含 Swipe 内存缓存）。 */
    async route({
        commitId = '',
        pagesList = [],
        priorityPageIds = [],
        candidateSnippets = [],
        allowedRawFloors = new Set(),
        userQuery = '',
        recentMessages = [],
        lastStableMessage = null,
        secretMode = 'gm',
        gateReasons = [],
        signal = null
    } = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const cfg = this.getConfig();
        if (cfg.mode === 'off' || !cfg.profile) {
            return {
                triggered: false,
                fromCache: false,
                degraded: false,
                elapsedMs: 0,
                gateReasons,
                pickPageIds: [],
                expandTerms: [],
                rawFloors: []
            };
        }

        const stableUid = lastStableMessage ? computeMessageUid(lastStableMessage) : 'none';
        const swipeKey = sha256HexSync(`${commitId}|${stableUid}|${userQuery}|${secretMode}|${cfg.mode}|${cfg.protocol}|${cfg.profile.model}`).slice(0, 20);
        if (this._swipeCache.has(swipeKey)) {
            const cached = this._swipeCache.get(swipeKey);
            return {
                ...cached,
                fromCache: true,
                elapsedMs: Math.max(0, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
            };
        }

        try {
            const apiKey = await this.settingsStore.getApiKey(cfg.profile.id);
            const recentText = dehydrateRecentContext(recentMessages, { stripTags: cfg.stripTags, maxChars: 400 });

            // 通道 A：Google Gemini Decisions API 专化精排（0 输出 token，并行 noul 概率打分，单次最多 120 实体）
            if (cfg.protocol === 'gemini_decisions') {
                const { input, questions, keyToPageId, rawFloorList } = buildGeminiDecisionsPayload({
                    pagesList,
                    priorityPageIds,
                    candidateSnippets,
                    allowedRawFloors,
                    userQuery: userQuery || '',
                    recentText,
                    secretMode,
                    maxEntities: 120
                });
                if (Object.keys(questions).length === 0) {
                    return {
                        triggered: false,
                        fromCache: false,
                        degraded: false,
                        protocol: 'gemini_decisions',
                        elapsedMs: 0,
                        gateReasons,
                        pickPageIds: [],
                        expandTerms: [],
                        rawFloors: []
                    };
                }
                const decResp = await callGeminiDecisionsBatched({
                    baseUrl: cfg.profile.baseUrl,
                    apiKey,
                    model: cfg.profile.model || 'gemini-decision-1',
                    input,
                    questions,
                    maxQuestionsPerBatch: 64,
                    maxSplitDepth: 2,
                    useStProxy: cfg.useStProxy,
                    timeoutMs: cfg.timeoutMs,
                    signal,
                    fetchImpl: this.fetchImpl
                });
                const parsedDec = parseGeminiDecisionsAnswers(decResp.answers, {
                    keyToPageId,
                    rawFloorList
                });
                const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
                const result = {
                    triggered: true,
                    fromCache: false,
                    degraded: false,
                    protocol: 'gemini_decisions',
                    elapsedMs,
                    gateReasons,
                    model: cfg.profile.model || 'gemini-decision-1',
                    pickPageIds: parsedDec.pickPageIds,
                    pickScores: parsedDec.pickScores,
                    expandTerms: [],
                    rawFloors: parsedDec.rawFloors
                };
                this._rememberSwipeCache(swipeKey, result);
                return result;
            }

            // 通道 B：OpenAI 兼容轻量对话 LLM 路由（指代消解 + expand 查询改写）
            const prefix = this._getOrBuildPrefix(commitId, pagesList, secretMode);
            const candLines = (candidateSnippets || []).slice(0, 14).join('\n');
            const floorList = Array.from(allowedRawFloors || []).slice(0, 16).join(', ');

            const userContent = [
                recentText ? `【近楼对白】\n${recentText}` : '',
                candLines ? `【本地初筛候选】\n${candLines}` : '',
                floorList ? `【允许核对的楼层锚点】${floorList}` : '【允许核对的楼层锚点】无',
                `【本轮发言】\n${String(userQuery || '').slice(0, 400)}`
            ].filter(Boolean).join('\n\n');

            // 单次无重试、低温、限短输出（320 tokens，兼顾偶发轻量推理开销）与真实硬超时
            const routeProfile = {
                ...cfg.profile,
                temperature: 0,
                maxTokens: 320,
                timeoutMs: cfg.timeoutMs,
                retries: 0
            };

            const rawText = await chatCompletion({
                profile: routeProfile,
                apiKey,
                messages: [
                    { role: 'system', content: prefix.systemPrompt },
                    { role: 'user', content: userContent }
                ],
                responseFormatJson: true,
                connectionMode: cfg.connectionMode,
                stContext: this.stContextProvider ? this.stContextProvider() : null,
                useStProxy: cfg.useStProxy,
                fetchImpl: this.fetchImpl,
                signal,
                minTimeoutMs: 800,
                minMaxTokens: 120
            });

            const parsed = parseDecisionOutput(rawText, {
                codeToPageId: prefix.codeToPageId,
                titleToPageId: prefix.titleToPageId,
                allowedRawFloors
            });
            const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            if (!parsed.ok) {
                return {
                    triggered: true,
                    fromCache: false,
                    degraded: true,
                    protocol: 'openai_chat',
                    error: '决策模型返回非合法 JSON，已降级本地结果',
                    elapsedMs,
                    gateReasons,
                    model: cfg.profile.model,
                    pickPageIds: [],
                    expandTerms: [],
                    rawFloors: []
                };
            }

            const result = {
                triggered: true,
                fromCache: false,
                degraded: false,
                protocol: 'openai_chat',
                elapsedMs,
                gateReasons,
                model: cfg.profile.model,
                pickPageIds: parsed.pickPageIds,
                expandTerms: parsed.expandTerms,
                rawFloors: parsed.rawFloors
            };
            this._rememberSwipeCache(swipeKey, result);
            return result;
        } catch (err) {
            return {
                triggered: true,
                fromCache: false,
                degraded: true,
                protocol: cfg.protocol,
                error: String(err?.message || err),
                elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
                gateReasons,
                model: cfg.profile.model,
                pickPageIds: [],
                expandTerms: [],
                rawFloors: []
            };
        }
    }

    /**
     * 第 3 层按需深度语义精排：对焦点人物超配额历史事实与候选历史幕做单跳并行精排（含 Swipe 缓存与静默降级）。
     * Decisions 协议走 0 输出 token 并行 noul 评分；对话协议输出极短编号数组。
     */
    async rerankFocusCandidates({
        commitId = '',
        factGroups = [],
        episodeCandidates = [],
        userQuery = '',
        recentMessages = [],
        lastStableMessage = null,
        secretMode = 'gm',
        timeoutOverrideMs = 0,
        signal = null
    } = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const cfg = this.getConfig();
        const emptyResult = {
            triggered: false,
            fromCache: false,
            degraded: false,
            protocol: cfg.protocol,
            elapsedMs: 0,
            model: cfg.profile?.model || '',
            factScoresByPage: new Map(),
            topEpisodes: [],
            factHitCount: 0,
            error: ''
        };
        if (cfg.mode === 'off' || !cfg.profile) return emptyResult;
        const hasFacts = Array.isArray(factGroups) && factGroups.some((g) => Array.isArray(g?.facts) && g.facts.length > 0);
        const hasEpisodes = Array.isArray(episodeCandidates) && episodeCandidates.length > 0;
        if (!hasFacts && !hasEpisodes) return emptyResult;

        const stableUid = lastStableMessage ? computeMessageUid(lastStableMessage) : 'none';
        const scopeSig = [
            ...(factGroups || []).map((g) => `${g.pageId}:${g.facts?.length || 0}`),
            ...(episodeCandidates || []).map((e) => e.pageId)
        ].join(',');
        const swipeKey = sha256HexSync(`deep|${commitId}|${stableUid}|${userQuery}|${secretMode}|${scopeSig}|${cfg.protocol}|${cfg.profile.model}`).slice(0, 20);
        if (this._deepRerankCache.has(swipeKey)) {
            const cached = this._deepRerankCache.get(swipeKey);
            return {
                ...cached,
                fromCache: true,
                elapsedMs: Math.max(0, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
            };
        }

        const effTimeout = timeoutOverrideMs > 0
            ? Math.max(800, Math.min(cfg.timeoutMs, timeoutOverrideMs))
            : cfg.timeoutMs;

        try {
            const apiKey = await this.settingsStore.getApiKey(cfg.profile.id);
            const recentText = dehydrateRecentContext(recentMessages, { stripTags: cfg.stripTags, maxChars: 320 });

            if (cfg.protocol === 'gemini_decisions') {
                const { input, questions, factKeyMap, episodeKeyMap } = buildDeepRerankDecisionsPayload({
                    factGroups,
                    episodeCandidates,
                    userQuery,
                    recentText,
                    secretMode
                });
                if (Object.keys(questions).length === 0) return emptyResult;
                const decResp = await callGeminiDecisionsBatched({
                    baseUrl: cfg.profile.baseUrl,
                    apiKey,
                    model: cfg.profile.model || 'gemini-decision-1',
                    input,
                    questions,
                    maxQuestionsPerBatch: 48,
                    maxSplitDepth: 2,
                    useStProxy: cfg.useStProxy,
                    timeoutMs: effTimeout,
                    signal,
                    fetchImpl: this.fetchImpl
                });
                const parsed = parseDeepRerankDecisionsAnswers(decResp.answers, {
                    factKeyMap,
                    episodeKeyMap
                });
                const result = {
                    triggered: true,
                    fromCache: false,
                    degraded: false,
                    protocol: 'gemini_decisions',
                    elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
                    model: cfg.profile.model || 'gemini-decision-1',
                    factScoresByPage: parsed.factScoresByPage,
                    topEpisodes: parsed.topEpisodes,
                    factHitCount: parsed.factHitCount,
                    error: ''
                };
                this._rememberDeepRerankCache(swipeKey, result);
                return result;
            }

            const built = buildDeepRerankChatMessages({
                factGroups,
                episodeCandidates,
                userQuery,
                recentText,
                secretMode
            });
            if (built.totalCandidates === 0) return emptyResult;

            const rerankProfile = {
                ...cfg.profile,
                temperature: 0,
                maxTokens: 200,
                timeoutMs: effTimeout,
                retries: 0
            };
            const rawText = await chatCompletion({
                profile: rerankProfile,
                apiKey,
                messages: built.messages,
                responseFormatJson: true,
                connectionMode: cfg.connectionMode,
                stContext: this.stContextProvider ? this.stContextProvider() : null,
                useStProxy: cfg.useStProxy,
                fetchImpl: this.fetchImpl,
                signal,
                minTimeoutMs: 800,
                minMaxTokens: 100
            });
            const parsed = parseDeepRerankChatOutput(rawText, {
                codeToFact: built.codeToFact,
                codeToEpisode: built.codeToEpisode
            });
            const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            if (!parsed.ok) {
                return {
                    ...emptyResult,
                    triggered: true,
                    degraded: true,
                    elapsedMs,
                    error: '决策深度精排返回非合法 JSON，已降级本地筛选'
                };
            }
            const result = {
                triggered: true,
                fromCache: false,
                degraded: false,
                protocol: 'openai_chat',
                elapsedMs,
                model: cfg.profile.model || '',
                factScoresByPage: parsed.factScoresByPage,
                topEpisodes: parsed.topEpisodes,
                factHitCount: parsed.factHitCount,
                error: ''
            };
            this._rememberDeepRerankCache(swipeKey, result);
            return result;
        } catch (err) {
            return {
                ...emptyResult,
                triggered: true,
                degraded: true,
                elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
                error: String(err?.message || err)
            };
        }
    }
}
