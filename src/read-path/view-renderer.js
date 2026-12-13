// 视角化精简视图渲染器：Token 估算、GM/POV 秘密隔离、非事实强标注与 <memory_archive> 组装

import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { normalizePageId } from '../engine/vault-manager.js';

// 快速准确的混合中英文 Token 估算器（无需在前端加载 tiktoken 大词表）
export function estimateTokens(text) {
    const s = String(text || '');
    if (!s) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f)) {
            cjk++;
        } else {
            other++;
        }
    }
    return Math.ceil(cjk * 0.72 + other * 0.28);
}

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
    return clean.slice(0, 48);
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

// 事实级相关性挑选：支持「主页面已知事实 + 归档页历史事实」联合挑选 + 跨页去重 + 语料内 IDF 打分 + 盘点扩容 + 相邻楼层配对补齐。
export function selectFactsForInjection(bullets, {
    maxFacts = 8,
    userQuery = '',
    factQuery = '',
    focusNames = [],
    selfNames = [],
    archiveBullets = [],
    excludeFactKeys = null,
    allowRetrospectiveExpand = true
} = {}) {
    const isExcluded = (b) => {
        if (!excludeFactKeys || excludeFactKeys.size === 0) return false;
        const k = normalizeFactDedupKey(b);
        return Boolean(k && excludeFactKeys.has(k));
    };
    const rawMain = Array.isArray(bullets) ? bullets : [];
    const rawArc = Array.isArray(archiveBullets) ? archiveBullets : [];
    const filteredMain = rawMain.filter((b) => !isExcluded(b));
    const mainList = filteredMain.length > 0 ? filteredMain : rawMain.slice(-Math.min(2, maxFacts));
    const arcList = rawArc.filter((b) => !isExcluded(b));

    const normSet = (arr) => new Set((arr || []).map((x) => String(x || '').trim()).filter(Boolean));
    const selfSet = normSet(selfNames);
    const otherNames = Array.from(normSet(focusNames)).filter((n) => !selfSet.has(n));

    // 将用户本轮直接输入与辅上下文分离，防止上一楼长文冲散当前提问关键词
    // 排除自身正名/别名，避免当前角色页高频自指稀释真正的话题关键词
    const primaryQuery = String(userQuery || factQuery || '').trim();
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
        const coOccurrence = (selfHit && otherHits >= 1) || otherHits >= 2;
        const recencyWeight = primaryTopicScore > 0 ? (retrospective ? 0.15 : 0.45) : 1.0;
        let score = isArchive ? 0 : recency * recencyWeight;
        score += primaryTopicScore;
        score += contextTopicScore;
        if (otherHits > 0) score += Math.min(2.4, otherHits * 1.1);
        if (coOccurrence) score += 1.2;
        if (selfSet.size === 0 && otherHits === 1) score += 0.4;
        if (primaryTopicScore > 0 && selfHit) score += 0.35;

        return {
            b: s,
            idx,
            floor: extractFloorNumFromBullet(clean),
            isArchive,
            score,
            otherHits,
            gramHits: primaryHitCount,
            primaryTopicScore,
            primaryPhraseHits
        };
    };

    const mainScored = mainList.map((b, idx) => scoreBullet(b, idx, mainList.length, false));
    const arcScored = arcList.map((b, idx) => scoreBullet(b, idx, arcList.length, true));

    // 盘点/历史回溯查询自适应扩容：高相关条目多于常规上限时动态释放更多名额，绝不反向截断用户设定的大上限
    const strongHitThreshold = 2.6;
    const strongHitsCount = mainScored.filter((x) => x.primaryTopicScore >= strongHitThreshold).length
        + arcScored.filter((x) => x.primaryTopicScore >= strongHitThreshold).length;
    const retroCap = Math.max(24, maxFacts * 2);
    const effectiveMaxFacts = retrospective && strongHitsCount > maxFacts
        ? Math.min(retroCap, Math.max(maxFacts * 2, strongHitsCount + 2))
        : maxFacts;

    // 1. 从归档页捞取高相关古早事实（必须明确命中本轮关键词，避免平时塞进无关旧账）
    const maxArchiveRecall = Math.max(1, Math.min(retrospective ? 6 : 3, Math.floor(effectiveMaxFacts * 0.4)));
    const arcPicked = arcScored.length > 0 && primaryTerms.length > 0
        ? arcScored
            .filter((x) => x.primaryTopicScore >= 2.2 || x.gramHits >= 2 || (x.otherHits >= 1 && x.gramHits >= 1))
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

    const seen = new Set();
    const out = [];
    for (const x of [...arcPicked.sort((a, b) => a.idx - b.idx).map((i) => i.b), ...mainPicked.map((i) => i.b)]) {
        if (!seen.has(x)) { seen.add(x); out.push(x); }
    }
    return out;
}

function classifyPrunableOrder(heading = '') {
    const h = String(heading || '').trim();
    // 铁板核心保底小节：仅核心设定与当前状态永不瘦身（合计约 300~450 tok）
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

function minKeepForPrunableOrder(order) {
    if (order === 1) return 1; // 过往历程 / 非事实记录最少保底 1 条
    if (order === 2) return 2; // 未兑现约定最少保底 2 条
    if (order === 3) return 2; // 认知边界 / 秘密最少保底 2 条
    if (order === 4) return 3; // 已知事实最少保底 3 条
    if (order === 5) return 3; // 人际关系最少保底 3 条
    return 1;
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

function renderSectionBlock(block) {
    const parts = [...block.headerLines];
    if (Array.isArray(block.bullets)) {
        if (block.pruneNote) parts.push(block.pruneNote);
        for (const b of block.bullets) parts.push(`- ${b}`);
    } else if (block.rawBody) {
        parts.push(block.rawBody);
    }
    return parts.join('\n');
}

const CHAR_HISTORY_HEADING_RE = /过往|历程|历史|履历|年表|时间线|归档|往事/;
const STATE_SUMMARY_HEADING_RE = /进行中事件|剧情摘要|近期剧情|剧情进度|故事概要/;

function stripStateSummarySections(stateMarkdown = '') {
    const raw = String(stateMarkdown || '').trim();
    if (!raw) return '';
    const parsed = parsePageMarkdown(raw);
    if (!parsed.sections?.length) {
        return raw.replace(/^---[\s\S]*?---\s*/, '').trim();
    }
    const kept = [];
    if (parsed.preamble && parsed.preamble.trim()) {
        kept.push(parsed.preamble.trim());
    }
    for (const sec of parsed.sections) {
        if (STATE_SUMMARY_HEADING_RE.test(String(sec.heading || '').trim())) continue;
        const body = String(sec.content || '').trim();
        if (!body) continue;
        kept.push(`## ${sec.heading}\n${body}`);
    }
    return kept.join('\n\n').trim();
}

export function renderPageForInjection(markdown, {
    secretMode = 'gm',
    maxFactsPerCharacter = 8,
    characterTiers = null,
    isPresentInScene = true,
    userQuery = '',
    factQuery = '',
    focusNames = [],
    archiveMarkdown = '',
    excludeFactKeys = null,
    skipHistorySections = false,
    skipRedundantPromises = false,
    tokenBudgetOverride = 0,
    maxTokenBudget = 0,
    metaOut = null
} = {}) {
    const parsed = parsePageMarkdown(markdown);
    const fm = parsed.frontmatter;
    const isChar = fm.category === 'character';
    const tierCfg = isChar ? resolveCharacterTierConfig(fm.tier, characterTiers, maxFactsPerCharacter) : null;
    const effectiveMaxFacts = tierCfg ? tierCfg.maxFacts : maxFactsPerCharacter;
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

    const topHeaderLines = [headerBits.join(' ')];
    if (fm.summary) {
        topHeaderLines.push(`> 摘要：${fm.summary}`);
    }

    const sectionBlocks = [];
    let skippedFactsFallback = [];
    for (const sec of parsed.sections) {
        const body = (sec.content || '').trim();
        if (!body) continue;

        // 共存模式（只保留人物状态与设定）：物理跳过由人物引申的历史履历类小节，避免与外部历史记忆插件重复占预算
        if (isChar && skipHistorySections && CHAR_HISTORY_HEADING_RE.test(String(sec.heading || '').trim())) {
            continue;
        }

        // 秘密小节严格遵循 GM 伏笔模式 / 严格 POV 模式（长档多条秘密超预算时可按相关性+最新楼层智能瘦身）
        if (sec.heading === '秘密') {
            if (secretMode === 'pov') {
                continue; // 严格 POV 模式物理剥离
            }
            const secretBullets = parseSectionBullets(body).map((b) => stripCiteSuffix(b));
            sectionBlocks.push({
                heading: sec.heading,
                headerLines: ['#### 秘密', '[叙事层机密：角色本人尚不知情，严禁在台词或心理中直接说破]'],
                bullets: secretBullets.length >= 2 ? secretBullets : null,
                origBulletCount: secretBullets.length,
                rawBody: secretBullets.length >= 2 ? '' : stripCiteSuffix(body),
                prunableOrder: classifyPrunableOrder('秘密')
            });
            continue;
        }

        // 严格 POV 模式下，非在场角色的私人认知边界不暴露
        if (secretMode === 'pov' && !isPresentInScene && sec.heading === '认知边界') {
            continue;
        }

        // 非事实记录强标注（多条旧梦境/传言超预算时优先瘦身，保留最相关或最新条目）
        if (sec.heading === '非事实记录') {
            const nfBullets = parseSectionBullets(body).map((b) => stripCiteSuffix(b));
            sectionBlocks.push({
                heading: sec.heading,
                headerLines: ['#### 非事实记录', '[非客观事实：梦境/臆想/谎言/传言，严禁当作真实发生过的事件引用]'],
                bullets: nfBullets.length >= 2 ? nfBullets : null,
                origBulletCount: nfBullets.length,
                rawBody: nfBullets.length >= 2 ? '' : stripCiteSuffix(body),
                prunableOrder: classifyPrunableOrder('非事实记录')
            });
            continue;
        }

        // 已知事实按该角色级别上限做「IDF 相关性优先 + 盘点自适应扩容 + 邻楼配对补齐 + 归档古早精准捞取 + 跨页去重 + 最近保底」挑选
        if (isChar && sec.heading === '已知事实' && effectiveMaxFacts > 0) {
            const bullets = parseSectionBullets(body);
            if (skipHistorySections) {
                skippedFactsFallback = bullets;
                continue;
            }
            const sliced = selectFactsForInjection(bullets, {
                maxFacts: effectiveMaxFacts,
                userQuery,
                factQuery,
                focusNames,
                selfNames: [fm.title, ...(fm.aliases || [])],
                archiveBullets,
                excludeFactKeys
            });
            if (sliced.length > 0) {
                const totalPool = bullets.length + archiveBullets.length;
                const hLines = ['#### 已知事实'];
                if (totalPool > sliced.length) {
                    hLines.push(`（全历史共 ${totalPool} 条${archiveBullets.length ? `，含归档 ${archiveBullets.length} 条` : ''}，已按相关性精选 ${sliced.length} 条）`);
                }
                const cleanList = [];
                for (const b of sliced) {
                    cleanList.push(stripCiteSuffix(b));
                    if (excludeFactKeys instanceof Set) {
                        const k = normalizeFactDedupKey(b);
                        if (k) excludeFactKeys.add(k);
                    }
                }
                sectionBlocks.push({
                    heading: sec.heading,
                    headerLines: hLines,
                    bullets: cleanList,
                    origBulletCount: cleanList.length,
                    rawBody: '',
                    prunableOrder: classifyPrunableOrder('已知事实')
                });
            }
            continue;
        }

        if (isChar && sec.heading === '未兑现约定') {
            if (skipRedundantPromises) {
                continue;
            }
            const promiseBullets = parseSectionBullets(body).map((b) => stripCiteSuffix(b));
            sectionBlocks.push({
                heading: sec.heading,
                headerLines: ['#### 未兑现约定（尚未兑现的承诺与小约定）'],
                bullets: promiseBullets.length >= 3 ? promiseBullets : null,
                origBulletCount: promiseBullets.length,
                rawBody: promiseBullets.length >= 3 ? '' : body,
                prunableOrder: classifyPrunableOrder('未兑现约定')
            });
            continue;
        }

        const prunableOrder = classifyPrunableOrder(sec.heading);
        const parsedBullets = prunableOrder > 0 ? parseSectionBullets(body) : [];
        if (prunableOrder > 0 && parsedBullets.length >= 2) {
            const cleanBullets = parsedBullets.map((b) => stripCiteSuffix(b));
            sectionBlocks.push({
                heading: sec.heading,
                headerLines: [`#### ${sec.heading}`],
                bullets: cleanBullets,
                origBulletCount: cleanBullets.length,
                rawBody: '',
                prunableOrder
            });
        } else {
            sectionBlocks.push({
                heading: sec.heading,
                headerLines: [`#### ${sec.heading}`],
                bullets: null,
                rawBody: stripCiteSuffix(body),
                prunableOrder
            });
        }
    }

    // 极简兜底：若角色页在共存模式下剥离历史后完全无任何正文与摘要，保底留最近 2 条事实避免空白人物卡
    if (isChar && skipHistorySections && sectionBlocks.length === 0 && !fm.summary && skippedFactsFallback.length > 0) {
        const cleanFallback = skippedFactsFallback.slice(-2).map((b) => stripCiteSuffix(b)).filter(Boolean);
        if (cleanFallback.length > 0) {
            sectionBlocks.push({
                heading: '已知事实',
                headerLines: ['#### 近期关键状态记录'],
                bullets: cleanFallback,
                origBulletCount: cleanFallback.length,
                rawBody: '',
                prunableOrder: classifyPrunableOrder('已知事实')
            });
        }
    }

    const assembleAll = () => [
        topHeaderLines.join('\n'),
        ...sectionBlocks.map(renderSectionBlock)
    ].filter(Boolean).join('\n').trim();

    let rendered = assembleAll();
    const rawTokens = estimateTokens(rendered);
    let trimmedBy = 'none';
    const prunedSections = [];

    // 单页超限时：先按小节优先级智能瘦身最臃肿的历史/关系列表（保住核心设定、当前状态与未兑现约定），万不得已再走硬截断兜底
    if (effectiveTokenBudget > 0 && rawTokens > effectiveTokenBudget) {
        const selfSet = new Set([fm.title, ...(fm.aliases || [])].map((x) => String(x || '').trim()).filter(Boolean));
        const queryTerms = extractWeightedTerms(String(userQuery || factQuery || '').slice(0, 400), {
            maxTerms: 60,
            excludeTerms: selfSet
        });
        const otherFocus = (focusNames || []).filter((n) => n && !selfSet.has(n));

        const prunableBlocks = sectionBlocks
            .filter((b) => b.prunableOrder > 0 && Array.isArray(b.bullets) && b.bullets.length > minKeepForPrunableOrder(b.prunableOrder))
            .sort((a, b) => (a.prunableOrder - b.prunableOrder) || (b.bullets.length - a.bullets.length));

        let currentTokens = rawTokens;
        for (const blk of prunableBlocks) {
            if (currentTokens <= effectiveTokenBudget) break;
            const minKeep = minKeepForPrunableOrder(blk.prunableOrder);
            const origCount = blk.bullets.length;
            const scored = blk.bullets.map((text, idx) => ({
                idx,
                text,
                tok: estimateTokens(`- ${text}`) + 1,
                score: scorePruneBullet(text, idx, origCount, { queryTerms, focusNames: otherFocus })
            }));
            // 按得分从低到高依次淘汰，同时保护最新 1 条不被误删
            const dropOrder = scored
                .slice()
                .sort((a, b) => {
                    const aLatest = a.idx === origCount - 1 ? 1 : 0;
                    const bLatest = b.idx === origCount - 1 ? 1 : 0;
                    if (aLatest !== bLatest) return aLatest - bLatest;
                    return a.score - b.score;
                });

            const droppedIdx = new Set();
            let remainingCount = origCount;
            // 预留约 28 tok 给智能精简提示行，避免加上提示行后微微超线而误入尾部硬截断
            const targetTokens = Math.max(120, effectiveTokenBudget - 28);
            for (const item of dropOrder) {
                if (currentTokens <= targetTokens || remainingCount <= minKeep) break;
                droppedIdx.add(item.idx);
                currentTokens -= item.tok;
                remainingCount--;
            }

            if (droppedIdx.size > 0) {
                const applyDrop = () => {
                    blk.bullets = scored.filter((it) => !droppedIdx.has(it.idx)).map((it) => it.text);
                    blk.pruneNote = `（单页预算智能精简：保留最相关与最新 ${blk.bullets.length}/${origCount} 条）`;
                    rendered = assembleAll();
                    currentTokens = estimateTokens(rendered);
                };
                applyDrop();
                // 精确兜底：若真实重算 token 仍微超单页上限，再顺着最低分多淘汰至满足预算或达到 minKeep
                for (const item of dropOrder) {
                    if (currentTokens <= effectiveTokenBudget || blk.bullets.length <= minKeep) break;
                    if (droppedIdx.has(item.idx)) continue;
                    droppedIdx.add(item.idx);
                    applyDrop();
                }
                prunedSections.push({ heading: blk.heading, kept: blk.bullets.length, total: origCount });
            }
        }

        if (prunedSections.length > 0) {
            trimmedBy = 'smart_prune';
        }

        // 二阶段紧凑瘦身：若第一轮常规保底后仍超预算（例如均衡 6k 预算同时召回 5 位超胖角色，每人仅分到 ~1100 tok），
        // 按优先级先折叠整节低优先次要小节（非事实/过往历程/旧约定/认知边界/秘密），再进一步收紧人际关系与已知事实，
        // 把有限空间留给核心设定、当前状态与最相关条目，彻底避免落入生硬的尾部硬截断。
        if (estimateTokens(rendered) > effectiveTokenBudget) {
            const tightBlocks = sectionBlocks
                .filter((b) => b.prunableOrder > 0)
                .sort((a, b) => a.prunableOrder - b.prunableOrder);

            for (const blk of tightBlocks) {
                if (estimateTokens(rendered) <= effectiveTokenBudget) break;
                // 梯队 1~3（非事实/过往历程/冗余旧约定/认知边界/秘密）在极紧凑预算下允许整节让位
                if (blk.prunableOrder <= 3) {
                    const prevTotal = blk.origBulletCount || (Array.isArray(blk.bullets) ? blk.bullets.length : 1);
                    blk.bullets = [];
                    blk.rawBody = '';
                    blk.headerLines = [];
                    blk.pruneNote = '';
                    const existRec = prunedSections.find((p) => p.heading === blk.heading);
                    if (existRec) existRec.kept = 0;
                    else prunedSections.push({ heading: blk.heading, kept: 0, total: prevTotal });
                    rendered = assembleAll();
                    trimmedBy = 'smart_prune';
                } else if (Array.isArray(blk.bullets) && blk.bullets.length > 1) {
                    // 梯队 4~5（已知事实 / 人际关系）在紧凑模式下压至最少 1~2 条最相关条目
                    const hardMin = blk.heading === '已知事实' ? 2 : 1;
                    const origCount = blk.origBulletCount || blk.bullets.length;
                    const scored = blk.bullets.map((text, idx) => ({
                        idx,
                        text,
                        score: scorePruneBullet(text, idx, blk.bullets.length, { queryTerms, focusNames: otherFocus })
                    }));
                    const dropOrder = scored.slice().sort((a, b) => a.score - b.score);
                    const dropped = new Set();
                    for (const item of dropOrder) {
                        if (estimateTokens(rendered) <= effectiveTokenBudget || (blk.bullets.length - dropped.size) <= hardMin) break;
                        dropped.add(item.idx);
                        blk.bullets = scored.filter((it) => !dropped.has(it.idx)).map((it) => it.text);
                        blk.pruneNote = `（单页预算智能精简：保留最相关与最新 ${blk.bullets.length}/${origCount} 条）`;
                        rendered = assembleAll();
                    }
                    const existRec = prunedSections.find((p) => p.heading === blk.heading);
                    if (existRec) existRec.kept = blk.bullets.length;
                    else prunedSections.push({ heading: blk.heading, kept: blk.bullets.length, total: origCount });
                    trimmedBy = 'smart_prune';
                }
            }
        }

        if (estimateTokens(rendered) > effectiveTokenBudget) {
            rendered = truncateByTokens(rendered, effectiveTokenBudget);
            trimmedBy = 'hard_truncate';
        }
    }

    if (metaOut && typeof metaOut === 'object') {
        metaOut.rawTokens = rawTokens;
        metaOut.finalTokens = estimateTokens(rendered);
        metaOut.effectiveTokenBudget = effectiveTokenBudget;
        metaOut.trimmedBy = trimmedBy;
        metaOut.prunedSections = prunedSections;
    }
    return rendered;
}

export function assembleInjectionBlocks({
    canonMarkdown = '',
    stateMarkdown = '',
    recalledEntries = [],
    injectionSettings
}) {
    const pinnedBudget = Number(injectionSettings?.pinnedBudget ?? 3500);
    const recallBudget = Number(injectionSettings?.recallBudget ?? 4000);
    const tag = String(injectionSettings?.wrapperTag || 'memory_archive').replace(/[^a-zA-Z0-9_-]/g, '') || 'memory_archive';
    const instruction = String(injectionSettings?.wrapperInstruction || '').trim();

    // 1. 常驻稳定块（canon + state，置于前部最大化 Prompt Cache 命中）
    const skipStateSummaries = injectionSettings?.injectEpisodeSummaries === false;
    const pinnedParts = [];
    if (canonMarkdown.trim()) {
        pinnedParts.push('## [常驻设定 · Canon]\n' + canonMarkdown.replace(/^---[\s\S]*?---\s*/, '').trim());
    }
    if (stateMarkdown.trim()) {
        const stateBody = skipStateSummaries
            ? stripStateSummarySections(stateMarkdown)
            : stateMarkdown.replace(/^---[\s\S]*?---\s*/, '').trim();
        if (stateBody) {
            pinnedParts.push('## [当前场景快照 · State]\n' + stateBody);
        }
    }
    const pinnedRaw = pinnedParts.join('\n\n');
    const pinnedText = pinnedRaw
        ? `<${tag}_pinned>\n${truncateByTokens(pinnedRaw, pinnedBudget)}\n</${tag}_pinned>`
        : '';
    const pinnedTokens = estimateTokens(pinnedText);

    // 2. 动态召回块（按预算截断，并记录被截断/挤掉的条目便于透视镜诊断）
    const includedEntries = [];
    const droppedEntries = [];
    let usedRecallTokens = estimateTokens(instruction) + 24;
    const recallBodyParts = [];

    for (let i = 0; i < recalledEntries.length; i++) {
        const entry = recalledEntries[i];
        const rendered = entry.renderedText;
        if (!rendered) continue;
        const tok = estimateTokens(rendered);
        if (usedRecallTokens + tok > recallBudget) {
            const remaining = recallBudget - usedRecallTokens;
            if (remaining >= 120) {
                const clipped = truncateByTokens(rendered, remaining);
                recallBodyParts.push(clipped);
                includedEntries.push({
                    ...entry,
                    tokens: estimateTokens(clipped),
                    truncated: true,
                    truncatedBy: 'recallBudget'
                });
                usedRecallTokens += estimateTokens(clipped);
            } else {
                droppedEntries.push({ ...entry, tokens: tok, droppedBy: 'recallBudget' });
            }
            for (let j = i + 1; j < recalledEntries.length; j++) {
                const rest = recalledEntries[j];
                if (rest?.renderedText) {
                    droppedEntries.push({ ...rest, tokens: estimateTokens(rest.renderedText), droppedBy: 'recallBudget' });
                }
            }
            break;
        }
        recallBodyParts.push(rendered);
        includedEntries.push({
            ...entry,
            tokens: tok,
            truncated: Boolean(entry.charBudgetTruncated || entry.trimmedBy === 'smart_prune' || entry.trimmedBy === 'hard_truncate'),
            truncatedBy: entry.charBudgetTruncated
                ? 'charTokenBudget'
                : (entry.trimmedBy === 'smart_prune' ? 'charSmartPrune' : (entry.trimmedBy === 'hard_truncate' ? 'charTokenBudget' : ''))
        });
        usedRecallTokens += tok;
    }

    const recallText = recallBodyParts.length > 0
        ? [
            `<${tag}>`,
            instruction ? `[档案使用纪律] ${instruction}` : '',
            recallBodyParts.join('\n\n'),
            `</${tag}>`
        ].filter(Boolean).join('\n')
        : '';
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
