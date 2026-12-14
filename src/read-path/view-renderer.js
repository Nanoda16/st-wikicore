import { sectionReason, povReason } from '../engine/injection-policy.js';
// 视角化精简视图渲染器：Token 估算、GM/POV 秘密隔离、非事实强标注与 <memory_archive> 组装

import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { normalizePageId } from '../engine/vault-manager.js';

import { estimateTokens, units, planRecall } from './recall-budget.js';
export { estimateTokens };

export function truncateByTokens(text, maxTokens) {
    const s = String(text || '');
    if (maxTokens <= 0) return '';
    if (estimateTokens(s) <= maxTokens) return s;
    const lines = s.split('\n');
    const kept = [];
    let used = 0;
    for (const line of lines) {
        const t = estimateTokens(line) + 1;
        if (used + t > maxTokens) break;
        kept.push(line);
        used += t;
    }
    if (kept.length === 0) {
        return s.slice(0, Math.max(20, Math.floor(maxTokens * 1.3))) + '…';
    }
    return kept.join('\n') + '\n…（已按预算截断）';
}

export function parseActiveCastFromState(stateMarkdown) {
    if (!stateMarkdown) return [];
    const parsed = parsePageMarkdown(stateMarkdown);
    const castSec = parsed.sections.find((s) => s.heading.includes('在场'));
    if (!castSec) return [];
    const names = [];
    const linkRe = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
    let m;
    while ((m = linkRe.exec(castSec.content)) !== null) {
        const n = m[1].trim();
        if (n && !names.includes(n)) names.push(n);
    }
    if (names.length === 0) {
        for (const item of parseSectionBullets(castSec.content)) {
            const clean = item.replace(/（.*?）|\(.*?\)/g, '').trim();
            if (clean && !names.includes(clean)) names.push(clean);
        }
    }
    return names.map((name) => ({ name, pageId: normalizePageId(name) }));
}

export const DEFAULT_TIER_BUDGETS = Object.freeze({
    core: { label: '核心人物', tokenBudget: 3500, maxFacts: 15, foldFacts: 36 },
    major: { label: '主要角色', tokenBudget: 1600, maxFacts: 8, foldFacts: 20 },
    minor: { label: '次要配角', tokenBudget: 600, maxFacts: 4, foldFacts: 10 }
});

export function resolveCharacterTierConfig(rawTier, characterTiers = null, fallbackMaxFacts = 8) {
    const key = ['core', 'major', 'minor'].includes(String(rawTier || '').toLowerCase())
        ? String(rawTier).toLowerCase()
        : 'major';
    const def = DEFAULT_TIER_BUDGETS[key];
    const custom = characterTiers?.[key] || {};
    return {
        tier: key,
        label: custom.label || def.label,
        tokenBudget: Math.max(150, Number(custom.tokenBudget ?? def.tokenBudget)),
        maxFacts: Math.max(1, Number(custom.maxFacts ?? (key === 'major' ? fallbackMaxFacts : def.maxFacts))),
        foldFacts: Math.max(6, Number(custom.foldFacts ?? def.foldFacts))
    };
}

/** 剥离仅用于 Wiki 溯源的 cite:raw/... 后缀，减少主模型无效路径 Token 消耗。 */
export function stripCiteSuffix(bullet) {
    return String(bullet || '').replace(/\s+cite:\S+/g, '').trim();
}

/** 生成事实条目的跨页去重指纹（忽略 cite 后缀与空白差异），避免同时召回多位同行角色时把同一件事发两三遍。 */
export function normalizeFactDedupKey(bullet) {
    const clean = stripCiteSuffix(bullet).replace(/\s+/g, '').trim();
    if (!clean) return '';
    return clean;
}

const QUERY_STOP_GRAMS = new Set([
    '我们', '你们', '他们', '她们', '自己', '这里', '那里', '这个', '那个', '什么', '怎么', '为什么',
    '多少', '一些', '一下', '一起', '已经', '现在', '刚才', '今天', '昨天', '明天', '以前', '之后',
    '时候', '因为', '所以', '但是', '不过', '如果', '虽然', '还是', '或者', '而且', '然后', '接着',
    '就是', '不是', '没有', '可以', '应该', '需要', '想要', '知道', '觉得', '看到', '看见', '看着',
    '听到', '听见', '问了', '询问', '告诉', '说道', '回答', '笑着', '轻轻', '微微', '慢慢', '突然',
    '陷入', '沉思', '回到', '回来', '家里', '里面', '外面', '一边', '分别', '都是', '都有', '记得',
    '还记', '得的', '的吗', '一下', '一场', '几次', '几场', '下过', '过的', '和我', '跟我', '一起'
]);

const RETROSPECTIVE_QUERY_RE = /几[次场回盘个项件段]|多少[次场回盘个项件]|分别|哪些|所有|全部|一共|历次|过往|曾经|以前.*都|记得.*吗|都[有是]什么|清单|盘点|汇总/;

const FOLLOWUP_CONTINUATION_RE = /约定|承诺|要求|条件|赌约|封存|暂存|留着|兑现|答应|赔|交换|回礼|规矩|提醒|补充|追问|结果|后来/;

export function isRetrospectiveQuery(queryText) {
    return RETROSPECTIVE_QUERY_RE.test(String(queryText || ''));
}

function extractFloorNumFromBullet(bullet) {
    const m = String(bullet || '').match(/^\[F(\d+)/);
    return m ? Number(m[1]) : 0;
}

// 白话语法胶水字：含此类字的滑窗 n-gram（如“的是什么”“和我下过”“问小爱”）属于句法连接碎片，不应被当作实词短语给高权
const FUNC_CHAR_RE = /[的了着过吗呢吧啊呀么是在有和跟把被让给这那我你他她它都还也就又才只很太几多什哪怎别]/;

function extractWeightedTerms(text, { maxTerms = 240, excludeTerms = null } = {}) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const seen = new Map();
    // 按标点拆分子句；含疑问/回溯词的焦点子句权重更高，避免前面场景铺垫冲淡后面真正的问题
    const clauses = raw.split(/[，,。！？!?；;\n]+/).map((s) => s.trim()).filter(Boolean);
    const questionClauseRe = /[吗呢么？?]|几[次场回盘个项]|多少|分别|哪些|什么|记得|约定|曾经|以前|怎么/;

    for (let ci = clauses.length - 1; ci >= 0; ci--) {
        const clause = clauses[ci];
        const isFocusClause = questionClauseRe.test(clause) || ci === clauses.length - 1;
        const clauseWeight = isFocusClause ? 1.45 : 0.8;
        // 先按白话功能字切分出纯实词片段，彻底消除“的是什么 / 分别都是 / 看着忙碌”等跨词垃圾短语
        const contentRuns = clause
            .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ')
            .split(/\s+/)
            .flatMap((seg) => seg.split(FUNC_CHAR_RE))
            .map((s) => s.trim())
            .filter((s) => s.length >= 2);

        for (const seg of contentRuns) {
            if (/^[a-zA-Z0-9]{2,}$/.test(seg)) {
                const low = seg.toLowerCase();
                if (!excludeTerms?.has(low) && !seen.has(low)) {
                    seen.set(low, { term: low, len: low.length, isPhrase: low.length >= 4, clauseWeight });
                }
                continue;
            }
            for (let len = 4; len >= 2; len--) {
                if (seg.length < len) continue;
                for (let i = 0; i + len <= seg.length; i++) {
                    const g = seg.slice(i, i + len);
                    if (!/^[\u4e00-\u9fa5a-zA-Z0-9]+$/.test(g)) continue;
                    if (len === 2 && QUERY_STOP_GRAMS.has(g)) continue;
                    if (excludeTerms?.has(g)) continue;
                    const prev = seen.get(g);
                    if (!prev) {
                        seen.set(g, { term: g, len, isPhrase: len >= 3, clauseWeight });
                    } else if (clauseWeight > prev.clauseWeight) {
                        prev.clauseWeight = clauseWeight;
                    }
                    if (seen.size >= maxTerms) break;
                }
                if (seen.size >= maxTerms) break;
            }
            if (seen.size >= maxTerms) break;
        }
        if (seen.size >= maxTerms) break;
    }
    // 严格按词长降序排列（4-gram -> 3-gram -> 2-gram），保证后续最长短语匹配优先去重
    return Array.from(seen.values()).sort((a, b) => (b.len - a.len) || (b.clauseWeight - a.clauseWeight));
}

// 事实级相关性挑选：支持「主页面已知事实 + 归档页历史事实」联合挑选 + 跨页去重 + 语料内 IDF 打分 + 盘点扩容 + 相邻楼层配对补齐 + 决策语义精排加权。
export function selectFactsForInjection(bullets, {
    maxFacts = 8,
    userQuery = '',
    factQuery = '',
    extraQueryTerms = [],
    semanticFactScores = null,
    focusNames = [],
    selfNames = [],
    archiveBullets = [],
    excludeFactKeys = null,
    onReserve = null,
    allowRetrospectiveExpand = true
} = {}) {
    const isExcluded = (b) => {
        if (!excludeFactKeys || excludeFactKeys.size === 0) return false;
        const k = normalizeFactDedupKey(b);
        return Boolean(k && excludeFactKeys.has(k));
    };
    const rawMain = Array.isArray(bullets) ? bullets : [];
    const rawArc = Array.isArray(archiveBullets) ? archiveBullets : [];
    const mainList = rawMain.filter(b => !isExcluded(b));
    const arcList = rawArc.filter((b) => !isExcluded(b));

    const normSet = (arr) => new Set((arr || []).map((x) => String(x || '').trim()).filter(Boolean));
    const selfSet = normSet(selfNames);
    const otherNames = Array.from(normSet(focusNames)).filter((n) => !selfSet.has(n));

    // 将用户本轮直接输入与辅上下文分离，防止上一楼长文冲散当前提问关键词
    // 排除自身正名/别名，避免当前角色页高频自指稀释真正的话题关键词
    const extraClean = Array.isArray(extraQueryTerms)
        ? extraQueryTerms.map((x) => String(x || '').trim()).filter((x) => x.length >= 2)
        : [];
    const primaryQuery = [String(userQuery || factQuery || '').trim(), ...extraClean].filter(Boolean).join(' ').trim();
    const contextOnlyQuery = userQuery && factQuery && factQuery !== userQuery
        ? String(factQuery).slice(0, 400)
        : '';
    const primaryTerms = extractWeightedTerms(primaryQuery, { maxTerms: 240, excludeTerms: selfSet });
    const contextTerms = contextOnlyQuery
        ? extractWeightedTerms(contextOnlyQuery, { maxTerms: 80, excludeTerms: selfSet }).filter(
            (ct) => !primaryTerms.some((pt) => pt.term === ct.term)
        )
        : [];
    const retrospective = Boolean(allowRetrospectiveExpand && primaryTerms.length > 0 && isRetrospectiveQuery(primaryQuery));

    const getSemanticProb = (bullet) => {
        if (!semanticFactScores) return 0;
        const k = normalizeFactDedupKey(bullet);
        if (!k) return 0;
        const val = semanticFactScores instanceof Map ? semanticFactScores.get(k) : semanticFactScores[k];
        const num = Number(val || 0);
        return Number.isFinite(num) && num > 0 ? num : 0;
    };

    // 在当前角色的全部事实池上实时计算 IDF，并过滤掉在事实池中 df=0 的伪滑窗组合
    const allPool = [...arcList, ...mainList];
    const totalDocs = Math.max(1, allPool.length);
    const dfMap = new Map();
    const activePrimaryTerms = [];
    for (const t of primaryTerms) {
        let df = 0;
        for (let i = 0; i < allPool.length; i++) {
            if (allPool[i].includes(t.term)) df++;
        }
        if (df > 0) {
            dfMap.set(t.term, df);
            activePrimaryTerms.push(t);
        }
    }
    const activeContextTerms = [];
    for (const t of contextTerms) {
        let df = 0;
        for (let i = 0; i < allPool.length; i++) {
            if (allPool[i].includes(t.term)) df++;
        }
        if (df > 0) {
            dfMap.set(t.term, df);
            activeContextTerms.push(t);
        }
    }

    const computeIdf = (term) => {
        const df = dfMap.get(term) || 0;
        if (df === 0) return 0;
        // 超过 55% 事实都出现的泛词降为近 0 权重；平滑 df 防止 df=1 偶发杂词虚高盖过 df=20 的核心主题词
        if (totalDocs >= 10 && df / totalDocs > 0.55) return 0.12;
        return Math.log((totalDocs + 12) / (df + 6)) + 0.85;
    };

    const scoreBullet = (b, idx, total, isArchive) => {
        const s = String(b || '');
        const clean = stripCiteSuffix(s);
        const recency = total > 0 ? (idx / total) : 0;
        const selfHit = selfSet.size > 0 && Array.from(selfSet).some((n) => clean.includes(n));
        let otherHits = 0;
        for (const n of otherNames) {
            if (clean.includes(n)) otherHits++;
        }

        // 计算主查询与辅助上下文的 IDF 加权主题分（多字短语与疑问子句优先，不被粗暴封顶）
        let primaryTopicScore = 0;
        let primaryHitCount = 0;
        let primaryPhraseHits = 0;
        const matchedPrimary = [];
        for (const t of activePrimaryTerms) {
            if (!clean.includes(t.term)) continue;
            // 若命中了更长短语，避免其内部子 2-gram 重复叠加虚高分
            if (matchedPrimary.some((longer) => longer.includes(t.term))) continue;
            const idf = computeIdf(t.term);
            const lenMul = t.len >= 4 ? 2.8 : (t.len === 3 ? 1.8 : 1.0);
            primaryTopicScore += idf * lenMul * (t.clauseWeight || 1);
            primaryHitCount += 1;
            if (t.isPhrase) primaryPhraseHits += 1;
            matchedPrimary.push(t.term);
        }

        let contextTopicScore = 0;
        for (const t of activeContextTerms) {
            if (!clean.includes(t.term)) continue;
            const idf = computeIdf(t.term);
            contextTopicScore += idf * (t.isPhrase ? 0.45 : 0.25);
        }
        // 当用户本轮输入本身已经给出明确主题词时，强压上一楼残留上下文的权重，避免上一幕离场剧情抢占当前提问名额
        contextTopicScore = Math.min(primaryTopicScore > 0 ? 0.5 : 2.5, contextTopicScore);

        // 真正的双人同框作为适度辅助加分，不再碾压用户本轮明确提出的话题关键词
        // 注意：中文摘要常以代词“她/他”或简称指代本页主角，因此不因未出现完整正名而倒扣分
        const semanticProb = getSemanticProb(s);
        const semanticBoost = semanticProb > 0 ? semanticProb * 18 : 0;
        const coOccurrence = (selfHit && otherHits >= 1) || otherHits >= 2;
        const recencyWeight = (primaryTopicScore > 0 || semanticBoost > 0) ? (retrospective ? 0.15 : 0.45) : 1.0;
        let score = isArchive ? 0 : recency * recencyWeight;
        score += primaryTopicScore;
        score += semanticBoost;
        score += contextTopicScore;
        if (otherHits > 0) score += Math.min(2.4, otherHits * 1.1);
        if (coOccurrence) score += 1.2;
        if (selfSet.size === 0 && otherHits === 1) score += 0.4;
        if ((primaryTopicScore > 0 || semanticBoost > 0) && selfHit) score += 0.35;

        return {
            b: s,
            idx,
            floor: extractFloorNumFromBullet(clean),
            isArchive,
            score,
            otherHits,
            gramHits: primaryHitCount,
            primaryTopicScore,
            primaryPhraseHits,
            semanticProb
        };
    };

    const mainScored = mainList.map((b, idx) => scoreBullet(b, idx, mainList.length, false));
    const arcScored = arcList.map((b, idx) => scoreBullet(b, idx, arcList.length, true));

    // 盘点/历史回溯查询自适应扩容：高相关条目多于常规上限时动态释放更多名额，绝不反向截断用户设定的大上限
    const strongHitThreshold = 2.6;
    const strongHitsCount = mainScored.filter((x) => x.primaryTopicScore >= strongHitThreshold || x.semanticProb >= 0.5).length
        + arcScored.filter((x) => x.primaryTopicScore >= strongHitThreshold || x.semanticProb >= 0.5).length;
    const retroCap = Math.max(24, maxFacts * 2);
    const effectiveMaxFacts = retrospective && strongHitsCount > maxFacts
        ? Math.min(retroCap, Math.max(maxFacts * 2, strongHitsCount + 2))
        : maxFacts;

    // 1. 从归档页捞取高相关古早事实（必须明确命中本轮关键词或决策语义精排，避免平时塞进无关旧账）
    const maxArchiveRecall = Math.max(1, Math.min(retrospective ? 6 : 3, Math.floor(effectiveMaxFacts * 0.4)));
    const arcPicked = arcScored.length > 0 && (primaryTerms.length > 0 || Boolean(semanticFactScores))
        ? arcScored
            .filter((x) => x.semanticProb >= 0.5 || x.primaryTopicScore >= 2.2 || x.gramHits >= 2 || (x.otherHits >= 1 && x.gramHits >= 1))
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, maxArchiveRecall)
        : [];

    if (mainList.length + arcPicked.length <= effectiveMaxFacts) {
        const seen = new Set();
        const merged = [];
        for (const x of [...arcPicked.sort((a, b) => a.idx - b.idx).map((i) => i.b), ...mainList]) {
            if (!seen.has(x)) { seen.add(x); merged.push(x); }
        }
        return merged;
    }

    const mainBudget = Math.max(1, effectiveMaxFacts - arcPicked.length);
    // 平时保底留 2 条最新事实；盘点/回溯查询时只保底 1 条最新状态，把名额集中留给历史命中
    const recentReserve = Math.min(retrospective ? 1 : 2, mainBudget, mainScored.length);
    const reservedSet = new Set();
    for (let i = mainScored.length - recentReserve; i < mainScored.length; i++) {
        if (i >= 0) reservedSet.add(i);
    }

    // 相邻楼层配对补齐：仅当上一条确实命中多字实词短语且下一条楼层紧邻（<=3）并包含约定/兑现/结果承接词时才补齐，避免拉入无关插曲
    if (activePrimaryTerms.length > 0) {
        for (let i = 0; i < mainScored.length - 1; i++) {
            const cur = mainScored[i];
            if (cur.primaryTopicScore < strongHitThreshold || cur.primaryPhraseHits <= 0) continue;
            const next = mainScored[i + 1];
            const floorGap = (cur.floor > 0 && next.floor > 0) ? (next.floor - cur.floor) : 1;
            if (floorGap >= 0 && floorGap <= 3 && FOLLOWUP_CONTINUATION_RE.test(next.b) && next.primaryTopicScore > 0) {
                next.score = Math.max(next.score, cur.score * 0.9);
            }
        }
    }

    const mainPicked = [
        ...mainScored.filter((x) => reservedSet.has(x.idx)),
        ...mainScored
            .filter((x) => !reservedSet.has(x.idx))
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, Math.max(0, mainBudget - reservedSet.size))
    ].sort((a, b) => a.idx - b.idx);

    if (onReserve) {
        const chosen = new Set(mainPicked.map(x => x.idx));
        onReserve(() => mainScored.filter(x => !chosen.has(x.idx))
            .sort((a, b) => b.score - a.score || b.idx - a.idx).map(x => x.b));
    }
    const seen = new Set();
    const out = [];
    for (const x of [...arcPicked.sort((a, b) => a.idx - b.idx).map((i) => i.b), ...mainPicked.map((i) => i.b)]) {
        if (!seen.has(x)) { seen.add(x); out.push(x); }
    }
    return out;
}

/**
 * 纯本地快速探测单个人物页的事实池是否超配额且缺少强词面命中，
 * 供第 3 层决策模型按需决定是否触发深度语义精排，并生成受控规模的待精排事实列表。
 */
export function inspectCharacterFactsForRerank(markdown, {
    archiveMarkdown = '',
    userQuery = '',
    extraQueryTerms = [],
    focusNames = [],
    maxFacts = 8,
    skipHistorySections = false,
    maxCandidates = 80
} = {}) {
    if (!markdown || skipHistorySections) {
        return { totalFacts: 0, needsRerank: false, hasStrongLexicalHit: false, candidates: [], title: '' };
    }
    const parsed = parsePageMarkdown(markdown);
    const fm = parsed.frontmatter || {};
    if (fm.category !== 'character') {
        return { totalFacts: 0, needsRerank: false, hasStrongLexicalHit: false, candidates: [], title: fm.title || '' };
    }
    const factSec = parsed.sections.find((s) => s.heading === '已知事实');
    const mainBullets = factSec ? parseSectionBullets(factSec.content || '') : [];
    let arcBullets = [];
    if (archiveMarkdown) {
        try {
            const arcPage = parsePageMarkdown(archiveMarkdown);
            const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
            if (arcSec) arcBullets = parseSectionBullets(arcSec.content || '');
        } catch { /* ignore */ }
    }
    const allBullets = [...arcBullets, ...mainBullets]
        .filter((b) => b && !/^\[(?:已被F\d+取代|已消解(?:·F\d+)?)\]/.test(String(b).trim()));
    const totalFacts = allBullets.length;
    if (totalFacts <= Math.max(1, Number(maxFacts) || 8)) {
        return { totalFacts, needsRerank: false, hasStrongLexicalHit: true, candidates: [], title: fm.title || '' };
    }

    const selfSet = new Set([fm.title, ...(fm.aliases || [])].map((x) => String(x || '').trim()).filter(Boolean));
    const otherNames = Array.from(new Set(
        (focusNames || []).map((x) => String(x || '').trim()).filter((x) => x && !selfSet.has(x))
    ));
    const extraClean = Array.isArray(extraQueryTerms)
        ? extraQueryTerms.map((x) => String(x || '').trim()).filter((x) => x.length >= 2)
        : [];
    const primaryQuery = [String(userQuery || '').trim(), ...extraClean].filter(Boolean).join(' ').trim();
    const primaryTerms = extractWeightedTerms(primaryQuery, { maxTerms: 120, excludeTerms: selfSet });
    const dfMap = new Map();
    const activeTerms = [];
    for (const t of primaryTerms) {
        let df = 0;
        for (let i = 0; i < allBullets.length; i++) {
            if (allBullets[i].includes(t.term)) df++;
        }
        if (df > 0) {
            dfMap.set(t.term, df);
            activeTerms.push(t);
        }
    }
    const totalDocs = Math.max(1, allBullets.length);
    const computeIdf = (term) => {
        const df = dfMap.get(term) || 0;
        if (!df) return 0;
        if (totalDocs >= 10 && df / totalDocs > 0.55) return 0.12;
        return Math.log((totalDocs + 12) / (df + 6)) + 0.85;
    };

    let bestLexicalScore = 0;
    let bestPhraseHits = 0;
    const scored = allBullets.map((b, idx) => {
        const clean = stripCiteSuffix(b);
        let lexScore = 0;
        let phraseHits = 0;
        const matched = [];
        for (const t of activeTerms) {
            if (!clean.includes(t.term)) continue;
            if (matched.some((longer) => longer.includes(t.term))) continue;
            const lenMul = t.len >= 4 ? 2.8 : (t.len === 3 ? 1.8 : 1.0);
            lexScore += computeIdf(t.term) * lenMul * (t.clauseWeight || 1);
            if (t.isPhrase) phraseHits += 1;
            matched.push(t.term);
        }
        let peerHits = 0;
        for (const n of otherNames) {
            if (clean.includes(n)) peerHits += 1;
        }
        if (lexScore > bestLexicalScore) bestLexicalScore = lexScore;
        if (phraseHits > bestPhraseHits) bestPhraseHits = phraseHits;
        return {
            idx,
            key: normalizeFactDedupKey(b),
            text: clean,
            floor: extractFloorNumFromBullet(clean),
            lexScore,
            peerHits
        };
    }).filter((x) => x.key && x.text);

    // 若本地字面已经命中强多字短语或高 IDF 主题分（如用户直接说了原文核心词），说明无需额外调远端精排
    const hasStrongLexicalHit = bestPhraseHits >= 1 && bestLexicalScore >= 3.2;

    // 事实池不超过上限时全量无损送入；超上限时优先保留焦点同伴共现与弱词面命中，再补近期与均匀历史覆盖
    let chosen = scored;
    const cap = Math.max(12, Math.floor(Number(maxCandidates) || 80));
    if (scored.length > cap) {
        const compareByTime = (a, b) => (a.floor - b.floor)
            || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
        const chronological = [...scored].sort(compareByTime);
        const pickedIdx = new Set();
        const peerCap = Math.floor(cap * 0.55);
        for (const item of scored
            .filter((x) => x.peerHits > 0)
            .sort((a, b) => (b.peerHits - a.peerHits) || (b.lexScore - a.lexScore) || compareByTime(b, a))
            .slice(0, peerCap)) {
            if (pickedIdx.size >= cap) break;
            pickedIdx.add(item.idx);
        }
        for (const item of scored
            .filter((x) => x.lexScore > 0 && !pickedIdx.has(x.idx))
            .sort((a, b) => (b.lexScore - a.lexScore) || compareByTime(b, a))
            .slice(0, 18)) {
            if (pickedIdx.size >= cap) break;
            pickedIdx.add(item.idx);
        }
        const recentKeep = Math.min(16, Math.floor(cap / 4));
        for (let i = chronological.length - 1; i >= chronological.length - recentKeep; i--) {
            if (pickedIdx.size >= cap) break;
            pickedIdx.add(chronological[i].idx);
        }
        const remaining = chronological.filter((x) => !pickedIdx.has(x.idx));
        const needMore = Math.max(0, cap - pickedIdx.size);
        if (needMore > 0 && remaining.length > 0) {
            const step = remaining.length / needMore;
            for (let i = 0; i < needMore; i++) {
                if (pickedIdx.size >= cap) break;
                const pick = remaining[Math.min(remaining.length - 1, Math.floor(i * step))];
                if (pick) pickedIdx.add(pick.idx);
            }
        }
        chosen = chronological.filter((x) => pickedIdx.has(x.idx));
    }

    return {
        totalFacts,
        needsRerank: true,
        hasStrongLexicalHit,
        bestLexicalScore,
        title: String(fm.title || '').trim(),
        candidates: chosen.map((x) => ({ key: x.key, text: x.text }))
    };
}

function classifyPrunableOrder(heading = '') {
    const h = String(heading || '').trim();
    // 优先保留人物核心资料和当前状态。
    if (/^(?:核心设定|当前状态|状态|基础档案|基本信息)$/.test(h)) {
        return 0;
    }
    // 1. 最优先瘦身：长篇历史/历程/归档 与 非事实记录（梦境/传言/谣言）
    if (/过往|历程|历史|履历|年表|时间线|归档|往事|事件|非事实记录/.test(h)) return 1;
    // 2. 次优先瘦身：角色页内冗余的旧约定列表（主通道已有 loops.json 精准筛选活跃待办）
    if (h === '未兑现约定') return 2;
    // 3. 再次瘦身：多条累积的认知边界与秘密（按与本轮相关性和最新楼层精选）
    if (h === '认知边界' || h === '秘密') return 3;
    // 4. 已知事实（已经过 selectFactsForInjection 精选，超预算时继续淘汰低分旧条）
    if (h === '已知事实') return 4;
    // 5. 人际关系（保留当前焦点人物与本轮相关角色）
    if (/人际|关系|关联|社交/.test(h)) return 5;
    // 6. 其他一般小节
    return 6;
}

function scorePruneBullet(bullet, idx, total, { queryTerms = [], focusNames = [] } = {}) {
    const clean = stripCiteSuffix(bullet);
    let score = total > 1 ? (idx / (total - 1)) * 2.5 : 2.5; // 新鲜度基础分：越靠后越新
    // 楼层号越新加分
    const fm = clean.match(/[（(\[]F0*(\d+)[）)\]]/i);
    if (fm) {
        score += Math.min(3.0, Number(fm[1]) / 300);
    }
    // 命中当前焦点人物大幅加分
    for (const fn of focusNames) {
        if (fn && clean.includes(fn)) score += 4.5;
    }
    // 命中本轮提问关键词大幅加分
    let kwHits = 0;
    for (const t of queryTerms) {
        if (clean.includes(t.term)) {
            score += t.len >= 3 ? 5.0 : 2.8;
            kwHits++;
            if (kwHits >= 4) break;
        }
    }
    return score;
}

function filterPinned(markdown, category, settings, onFilter) {
    const raw = String(markdown || '').trim();
    if (!raw) return '';
    if (settings?.secretMode !== 'pov' && (category !== 'scene' || settings?.injectEpisodeSummaries !== false)) {
        return raw.replace(/^---[\s\S]*?---\s*/, '').trim();
    }
    const parsed = parsePageMarkdown(raw);
    const kept = parsed.intro ? [parsed.intro] : [];
    let filtered = false;
    for (const sec of parsed.sections) {
        const reason = sectionReason(sec.heading, {
            category, secretMode: settings?.secretMode,
            skipHistorySections: settings?.injectEpisodeSummaries === false
        });
        if (reason) {
            filtered = true;
            onFilter?.(reason);
            continue;
        }
        const body = String(sec.content || '').trim();
        if (!body) continue;
        kept.push(`## ${sec.heading}\n${body}`);
    }
    if (!filtered) return raw.replace(/^---[\s\S]*?---\s*/, '').trim();
    return kept.join('\n\n').trim();
}

const CHAR_SECTION_ITEM_LIMITS = Object.freeze({
    core: Object.freeze({ 人际关系: 12, 认知边界: 8, 秘密: 8 }),
    major: Object.freeze({ 人际关系: 8, 认知边界: 5, 秘密: 5 }),
    minor: Object.freeze({ 人际关系: 5, 认知边界: 3, 秘密: 3 })
});

// 面向人物成长型列表小节（人际关系/认知边界/秘密/过往历程）的通用相关性精选：
// 与已知事实共用同一套 IDF 话题打分与焦点人物匹配模型，不按固定楼层一刀切，保护长期核心与置顶条目。
export function selectSectionBulletsForInjection(bullets, {
    heading = '',
    maxItems = 8,
    userQuery = '',
    factQuery = '',
    extraQueryTerms = [],
    focusNames = [],
    selfNames = []
} = {}) {
    const list = Array.isArray(bullets) ? bullets : [];
    const cap = Math.max(1, Number(maxItems) || 8);
    if (list.length <= cap) return list;

    const normSet = (arr) => new Set((arr || []).map((x) => String(x || '').trim()).filter(Boolean));
    const selfSet = normSet(selfNames);
    const otherNames = Array.from(normSet(focusNames)).filter((n) => !selfSet.has(n));
    const otherNameSet = new Set(otherNames);

    const extraClean = Array.isArray(extraQueryTerms)
        ? extraQueryTerms.map((x) => String(x || '').trim()).filter((x) => x.length >= 2)
        : [];
    const primaryQuery = [String(userQuery || factQuery || '').trim(), ...extraClean].filter(Boolean).join(' ').trim();
    const contextOnlyQuery = userQuery && factQuery && factQuery !== userQuery
        ? String(factQuery).slice(0, 400)
        : '';
    const primaryTerms = extractWeightedTerms(primaryQuery, { maxTerms: 120, excludeTerms: selfSet });
    const contextTerms = contextOnlyQuery
        ? extractWeightedTerms(contextOnlyQuery, { maxTerms: 60, excludeTerms: selfSet })
            .filter((ct) => !primaryTerms.some((pt) => pt.term === ct.term))
        : [];

    const totalDocs = Math.max(1, list.length);
    const dfMap = new Map();
    const activePrimary = [];
    for (const t of primaryTerms) {
        let df = 0;
        for (let i = 0; i < list.length; i++) {
            if (list[i].includes(t.term)) df++;
        }
        if (df > 0) {
            dfMap.set(t.term, df);
            activePrimary.push(t);
        }
    }
    const activeContext = [];
    for (const t of contextTerms) {
        let df = 0;
        for (let i = 0; i < list.length; i++) {
            if (list[i].includes(t.term)) df++;
        }
        if (df > 0) {
            dfMap.set(t.term, df);
            activeContext.push(t);
        }
    }
    const computeIdf = (term) => {
        const df = dfMap.get(term) || 0;
        if (!df) return 0;
        if (totalDocs >= 8 && df / totalDocs > 0.6) return 0.15;
        return Math.log((totalDocs + 8) / (df + 4)) + 0.85;
    };

    const floors = list.map((b) => {
        const clean = stripCiteSuffix(b);
        const m = clean.match(/[（(\[]F0*(\d+)[）)\]]/i);
        return m ? Number(m[1]) : 0;
    });
    const maxFloor = floors.reduce((mx, f) => Math.max(mx, f), 0);

    const scored = list.map((b, idx) => {
        const clean = stripCiteSuffix(b);
        const pinned = /\[置顶\]|📌/.test(clean);
        const relTarget = heading === '人际关系' ? (clean.match(/^\[\[([^\]|#]+)/)?.[1]?.trim() || '') : '';
        const directPeer = Boolean(relTarget && otherNameSet.has(relTarget));
        let otherHits = 0;
        for (const n of otherNames) {
            if (clean.includes(n)) otherHits++;
        }

        let primaryScore = 0;
        const matched = [];
        for (const t of activePrimary) {
            if (!clean.includes(t.term)) continue;
            if (matched.some((longer) => longer.includes(t.term))) continue;
            const lenMul = t.len >= 4 ? 2.6 : (t.len === 3 ? 1.7 : 1.0);
            primaryScore += computeIdf(t.term) * lenMul * (t.clauseWeight || 1);
            matched.push(t.term);
        }
        let contextScore = 0;
        for (const t of activeContext) {
            if (!clean.includes(t.term)) continue;
            contextScore += computeIdf(t.term) * (t.isPhrase ? 0.4 : 0.2);
        }
        contextScore = Math.min(primaryScore > 0 ? 0.4 : 1.8, contextScore);

        const posRecency = list.length > 1 ? (idx / (list.length - 1)) : 1;
        const floorRecency = maxFloor > 0 && floors[idx] > 0 ? (floors[idx] / maxFloor) : posRecency;
        const recency = (posRecency * 0.4 + floorRecency * 0.6);

        let score = recency * (primaryScore > 0 ? 0.5 : 1.2);
        score += primaryScore + contextScore;
        if (directPeer) score += 8.0;
        else if (otherHits > 0) score += Math.min(3.6, otherHits * 1.6);
        if (pinned) score += 12.0;

        return { b, idx, pinned, directPeer, primaryScore, score };
    });

    // 确定各小节的保护保底项，绝不靠硬楼层一刀切误杀长期核心设定
    const reserved = new Set();
    for (const x of scored) {
        if (x.pinned || x.directPeer) reserved.add(x.idx);
    }
    if (heading === '秘密' || heading === '认知边界' || heading === '过往历程') {
        reserved.add(floors.lastIndexOf(maxFloor));
    }

    const effectiveCap = Math.max(cap, Math.min(list.length, reserved.size));
    const remainSlots = Math.max(0, effectiveCap - reserved.size);
    const picked = [
        ...scored.filter((x) => reserved.has(x.idx)),
        ...scored
            .filter((x) => !reserved.has(x.idx))
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, remainSlots)
    ].sort((a, b) => a.idx - b.idx);

    return picked.map((x) => x.b);
}

export function preparePageForInjection(markdown, {
    secretMode = 'gm',
    maxFactsPerCharacter = 8,
    characterTiers = null,
    isPresentInScene = true,
    userQuery = '',
    factQuery = '',
    extraQueryTerms = [],
    semanticFactScores = null,
    dynamicFactHeadroom = 0,
    focusNames = [],
    archiveMarkdown = '',
    excludeFactKeys = null,
    onFilter = null,
    skipHistorySections = false,
    skipRedundantPromises = false,
    tokenBudgetOverride = 0,
    maxTokenBudget = 0
} = {}) {
    const parsed = parsePageMarkdown(markdown);
    const fm = parsed.frontmatter;
    const isChar = fm.category === 'character';
    const tierCfg = isChar ? resolveCharacterTierConfig(fm.tier, characterTiers, maxFactsPerCharacter) : null;
    const baseMaxFacts = tierCfg ? tierCfg.maxFacts : maxFactsPerCharacter;
    const headroom = Math.max(0, Math.floor(Number(dynamicFactHeadroom) || 0));
    const effectiveMaxFacts = baseMaxFacts + headroom;
    let effectiveTokenBudget = tierCfg
        ? Math.max(tierCfg.tokenBudget, Number(tokenBudgetOverride) || 0)
        : (Number(tokenBudgetOverride) || 0);
    const capBudget = Number(maxTokenBudget) || 0;
    if (capBudget > 0) {
        effectiveTokenBudget = effectiveTokenBudget > 0
            ? Math.min(effectiveTokenBudget, capBudget)
            : capBudget;
    }

    let archiveBullets = [];
    if (isChar && archiveMarkdown && !skipHistorySections) {
        try {
            const arcPage = parsePageMarkdown(archiveMarkdown);
            const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
            if (arcSec) archiveBullets = parseSectionBullets(arcSec.content || '');
        } catch { /* 归档页解析失败不影响主页面 */ }
    }

    const headerBits = [`### ${fm.title || '未命名词条'}`];
    const metaBadges = [];
    if (fm.category) metaBadges.push(`分类:${fm.category}`);
    if (tierCfg) metaBadges.push(`重要度:${tierCfg.label}`);
    if (fm.status) metaBadges.push(`状态:${fm.status}`);
    if (fm.aliases?.length) metaBadges.push(`别名:${fm.aliases.join('/')}`);
    if (metaBadges.length) headerBits.push(`[${metaBadges.join(' | ')}]`);

    const sections = [];
    const summaryReason = povReason('summary', secretMode) || (isChar && skipHistorySections ? '共存模式跳过人物页摘要' : '');
    if (fm.summary && summaryReason) {
        onFilter?.(summaryReason);
    } else if (fm.summary) {
        sections.push({ heading: '摘要', prefix: '', items: [{ content: '> 摘要：' + fm.summary, priority: 70 }] });
    }

    const policy = { category: fm.category, secretMode, isPresentInScene, skipHistorySections, skipRedundantPromises };
    for (const { heading, content } of parsed.sections) {
        let body = (content || '').trim();
        if (!body) continue;
        const reason = sectionReason(heading, policy);
        if (reason) {
            onFilter?.(reason);
            continue;
        }

        // 明确标记为已被取代或已消解的历史记录保留在 Wiki 中，但不作为当前有效现状注入。
        if (isChar && heading === '过往历程') {
            const original = parseSectionBullets(body);
            const active = original.filter(line => !/^\[(?:已被F\d+取代|已消解(?:·F\d+)?)\]/.test(line));
            if (active.length < original.length) {
                onFilter?.('过往历程：已跳过标记为被取代或已消解的旧记录');
                body = active.map(line => '- ' + line).join('\n');
            }
            if (!body) continue;
        }
        const order = classifyPrunableOrder(heading);
        const core = order === 0;
        const priority = core ? 100 : order * 10;
        const facts = isChar && heading === '已知事实';
        let prefix = '#### ' + heading;
        let items, reserve, countLabel;
        if (facts) {
            const bullets = parseSectionBullets(body);
            const factItem = b => ({ content: '- ' + stripCiteSuffix(b), dedupKey: normalizeFactDedupKey(b), priority });
            const sliced = selectFactsForInjection(bullets, {
                maxFacts: effectiveMaxFacts, userQuery, factQuery, extraQueryTerms, semanticFactScores, focusNames,
                selfNames: [fm.title, ...(fm.aliases || [])], archiveBullets, excludeFactKeys,
                onReserve: load => { reserve = () => load().map(factItem); }
            });
            items = sliced.map(factItem);
            const total = bullets.length + archiveBullets.length;
            if (total > items.length) {
                const archive = archiveBullets.length ? '，含归档 ' + archiveBullets.length + ' 条' : '';
                countLabel = count => '\n（全历史共 ' + total + ' 条' + archive + '，已按相关性精选 ' + count + ' 条）';
            }
        } else {
            // 约束随小节整体计费，不能留下没有警示的秘密或非事实记录。
            if (heading === '秘密') prefix += '\n[叙事层机密：角色本人尚不知情，严禁在台词或心理中直接说破]';
            if (heading === '非事实记录') prefix += '\n[非客观事实：梦境/臆想/谎言/传言，严禁当作真实发生过的事件引用]';
            if (isChar && heading === '未兑现约定') prefix += '（尚未兑现的承诺与小约定）';
            const bullets = core ? [] : parseSectionBullets(body);
            const sectionLimits = isChar ? CHAR_SECTION_ITEM_LIMITS[tierCfg?.tier || 'major'] : null;
            const softLimit = sectionLimits?.[heading] || 0;
            let chosenBullets = bullets;
            if (softLimit > 0 && bullets.length > softLimit) {
                chosenBullets = selectSectionBulletsForInjection(bullets, {
                    heading,
                    maxItems: softLimit,
                    userQuery,
                    factQuery,
                    extraQueryTerms,
                    focusNames,
                    selfNames: [fm.title, ...(fm.aliases || [])]
                });
                if (chosenBullets.length < bullets.length) {
                    const totalSec = bullets.length;
                    countLabel = count => '\n（共 ' + totalSec + ' 条，已按相关性精选 ' + count + ' 条）';
                }
            }
            const texts = chosenBullets.length >= (heading === '未兑现约定' ? 3 : 2)
                ? chosenBullets.map(b => '- ' + stripCiteSuffix(b))
                : stripCiteSuffix(body).split(/\n(?=[-*] )/).filter(Boolean);
            items = texts.map(content => ({ content, core, priority,
                dedupKey: heading === '关键事件索引' ? normalizeFactDedupKey(content.replace(/^- /, '')) : '' }));
        }
        if (items.length) sections.push({ heading, prefix, items, countLabel, reserve });
    }

    // 只有超过份额时才计算相关性。排序只影响选择，输出保持原始小节和条目顺序。
    function rank(candidates) {
        const self = new Set([fm.title, ...(fm.aliases || [])].filter(Boolean));
        const queryTerms = extractWeightedTerms(String(userQuery || factQuery || '').slice(0, 400),
            { maxTerms: 60, excludeTerms: self });
        const otherFocus = focusNames.filter(n => n && !self.has(n));
        for (const item of candidates) {
            const count = item.group.items.length;
            if (item.core || count < 2) continue;
            const score = scorePruneBullet(item.content, item.index, count, { queryTerms, focusNames: otherFocus });
            item.priority += Math.min(8, score / 3) + (item.index === count - 1 ? 1 : 0);
        }
    }
    return { header: headerBits.join(' '), sections, limit: effectiveTokenBudget, rank };
}

// 兼容单页预览调用，和真实发送共用同一个预算规划器。
export function renderPageForInjection(markdown, options = {}) {
    const page = preparePageForInjection(markdown, options);
    const { includedEntries } = planRecall([{ page }], Infinity, options.excludeFactKeys || new Set());
    const entry = includedEntries[0];
    if (options.metaOut) Object.assign(options.metaOut, {
        rawTokens: entry?.rawTokens || 0, finalTokens: entry?.tokens || 0,
        effectiveTokenBudget: page.limit, trimmedBy: entry?.trimmedBy || 'none',
        prunedSections: entry?.prunedSections || []
    });
    return entry?.renderedText || '';
}

export function assembleInjectionBlocks({
    canonMarkdown = '',
    stateMarkdown = '',
    recalledEntries = [],
    injectionSettings,
    onFilter = null
}) {
    const pinnedBudget = Number(injectionSettings?.pinnedBudget ?? 3500);
    const recallBudget = Math.max(0, Math.floor(Number(injectionSettings?.recallBudget ?? 6000) || 0));
    const tag = String(injectionSettings?.wrapperTag || 'memory_archive').replace(/[^a-zA-Z0-9_-]/g, '') || 'memory_archive';
    const instruction = String(injectionSettings?.wrapperInstruction || '').trim();

    // 1. 常驻稳定块（canon + state，置于前部最大化 Prompt Cache 命中）
    const pinnedParts = [];
    const canonBody = filterPinned(canonMarkdown, 'canon', injectionSettings, onFilter);
    if (canonBody) pinnedParts.push('## [常驻设定 · Canon]\n' + canonBody);
    if (stateMarkdown.trim()) {
        const stateBody = filterPinned(stateMarkdown, 'scene', injectionSettings, onFilter);
        if (stateBody) {
            pinnedParts.push('## [当前场景快照 · State]\n' + stateBody);
        }
    }
    const pinnedRaw = pinnedParts.join('\n\n');
    const pinnedText = pinnedRaw
        ? `<${tag}_pinned>\n${truncateByTokens(pinnedRaw, pinnedBudget)}\n</${tag}_pinned>`
        : '';
    const pinnedTokens = estimateTokens(pinnedText);

    // 包装标签、纪律、换行和内容都使用相同的计费单位。
    const opening = '<' + tag + '>\n' + (instruction ? '[档案使用纪律] ' + instruction + '\n' : '');
    const closing = '\n</' + tag + '>';
    const available = recallBudget * 25 - units(opening) - units(closing);
    const { includedEntries, droppedEntries } = planRecall(recalledEntries, available);
    const recallText = includedEntries.length
        ? opening + includedEntries.map(e => e.renderedText).join('\n\n') + closing : '';
    const recallTokens = estimateTokens(recallText);

    return {
        pinnedText,
        pinnedTokens,
        recallText,
        recallTokens,
        includedEntries,
        droppedEntries,
        totalTokens: pinnedTokens + recallTokens
    };
}
