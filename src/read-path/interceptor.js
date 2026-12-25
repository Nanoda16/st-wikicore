import { excludedCategories, povReason } from '../engine/injection-policy.js';
// 前台只读检索管线与阶梯式原文窗口裁剪拦截器（零修改原始 chat，最大化 Prompt Cache 命中）

import { AliasMatcher } from './alias-matcher.js';
import { createFloorSpace } from '../engine/floors.js';
import {
    LOOPS_LEDGER_PATH,
    formatLoopInjectionLine,
    formatRecentClosedInjectionLine,
    inspectLedger,
    selectLoopsForInjection
} from '../engine/loop-ledger.js';
import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import {
    detectExplicitFloorRequests,
    hasVerbatimEvidenceIntent,
    loadFloorEvidenceQuotes
} from './evidence-loader.js';
import { evaluateDecisionGate } from './decision-router.js';
import {
    assembleInjectionBlocks,
    estimateTokens,
    inspectCharacterFactsForRerank,
    isRetrospectiveQuery,
    parseActiveCastFromState,
    preparePageForInjection,
    resolveCharacterTierConfig,
    stripCiteSuffix
} from './view-renderer.js';

function extractEndpointHost(rawUrl = '', fallbackHost = '') {
    const s = String(rawUrl || '').trim();
    if (!s) return fallbackHost;
    try {
        return new URL(s).host.toLowerCase();
    } catch {
        return s.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase() || fallbackHost;
    }
}

const LEXICAL_FUNC_SPLIT_RE = /[的了着过吗呢吧啊呀么是在有和跟把被让给这那我你他她它都还也就又才只很太几多什哪怎别向与为替谁]/;
const LEXICAL_STOP_WORDS = new Set([
    '我们', '你们', '他们', '她们', '自己', '这里', '那里', '这个', '那个', '什么', '怎么', '为什么',
    '一些', '一下', '一起', '已经', '现在', '刚才', '今天', '昨天', '明天', '以前', '之后', '时候',
    '因为', '所以', '但是', '不过', '如果', '虽然', '还是', '或者', '而且', '然后', '接着', '就是',
    '不是', '没有', '可以', '应该', '需要', '想要', '知道', '觉得', '看到', '看见', '看着', '听到',
    '听见', '告诉', '说道', '回答', '笑着', '轻轻', '微微', '慢慢', '突然', '忽然', '不由得'
]);

// 通用中文检索词提纯：仅剥离高频语法虚词与标点，保留本轮点名实体与实词短语，防止长 RP 消息中的口语虚词淹没 WASM BM25 信号
function distillLexicalQuery(rawQuery, directAliasHits = []) {
    const raw = String(rawQuery || '').trim();
    if (!raw) return '';
    let remainder = raw;
    const preserved = [];
    const aliasTerms = directAliasHits
        .flatMap((h) => [h.canonicalTitle, ...(h.matchedTerms || [])])
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    for (const term of aliasTerms) {
        if (remainder.includes(term)) {
            if (!preserved.includes(term)) preserved.push(term);
            remainder = remainder.replaceAll(term, ' ');
        }
    }
    const contentSegs = remainder
        .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ')
        .split(/\s+/)
        .flatMap((seg) => seg.split(LEXICAL_FUNC_SPLIT_RE))
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && !LEXICAL_STOP_WORDS.has(s));
    const combined = [...new Set([...preserved, ...contentSegs])].join(' ').trim();
    return combined.length >= 2 ? combined : raw;
}

export function isSameApiEndpointHost(decisionCfg = null, embCfg = null) {
    const decFallback = decisionCfg?.protocol === 'gemini_decisions' ? 'generativelanguage.googleapis.com' : '';
    const decHost = extractEndpointHost(decisionCfg?.profile?.baseUrl, decFallback);
    const embHost = extractEndpointHost(embCfg?.profile?.baseUrl, '');
    if (!decHost || !embHost) return false;
    return decHost === embHost;
}

// 将完整聊天的截点投影到宿主实际传来的消息子序列。倒序匹配相同楼层时
// 偏向保留；若宿主插入/改写了消息导致无法对齐，则不按已编译楼数再裁。
export function projectHistoryStart(full, outgoing, start) {
    if (full === outgoing) return start;
    let j = full.length - 1, count = 0;
    const same = (f, m) => f === m || (f && m && typeof m.mes === 'string' &&
        f.mes === m.mes && f.is_user === m.is_user && f.name === m.name && f.send_date === m.send_date);
    for (let i = outgoing.length - 1; i >= 0; i--) {
        while (j >= 0 && !same(full[j], outgoing[i])) j--;
        if (j < 0) return 0;
        if (j < start) count++;
        j--;
    }
    return count;
}

// 阶梯式原文窗口裁剪：在同批次编译之间 windowStart 钉死不变，仅超过 historyCap 时按 4 楼步长后移
export function computeSteppedWindow(chatMessages, {
    compiledThrough = 0,
    overlap = 4,
    historyCap = 28000,
    takeoverWindow = true
} = {}) {
    const msgs = Array.isArray(chatMessages) ? chatMessages : [];
    const totalFloors = msgs.length;

    if (!takeoverWindow || totalFloors === 0) {
        const totalTokens = msgs.reduce((acc, m) => acc + estimateTokens(m?.mes || m?.content || ''), 0);
        return {
            windowStart: 0,
            windowEnd: totalFloors,
            keptMessages: msgs.slice(),
            trimmedCount: 0,
            windowTokens: totalTokens,
            stepShifted: false
        };
    }

    let windowStart = compiledThrough > 0 ? Math.max(0, compiledThrough - overlap) : 0;
    if (windowStart >= totalFloors) {
        windowStart = Math.max(0, totalFloors - Math.max(1, overlap));
    }

    const tokenAt = msgs.map((m) => estimateTokens(m?.mes || m?.content || '') + 8);
    let windowTokens = 0;
    for (let i = windowStart; i < totalFloors; i++) {
        windowTokens += tokenAt[i];
    }

    let stepShifted = false;
    // 若超出硬上限，按 4 楼固定步长后移起点，保护主模型 Prompt Cache 不因逐楼移动失效；
    // 当下一步会裁光全部消息时停住，兜底至少保留最后一条，避免单条超长消息被裁空。
    while (windowTokens > historyCap && windowStart + 4 < totalFloors) {
        for (let j = windowStart; j < windowStart + 4 && j < totalFloors; j++) {
            windowTokens -= tokenAt[j];
        }
        windowStart += 4;
        stepShifted = true;
    }
    if (windowStart >= totalFloors) {
        windowStart = Math.max(0, totalFloors - 1);
        windowTokens = tokenAt[windowStart] || 0;
    }

    return {
        windowStart,
        windowEnd: totalFloors,
        keptMessages: msgs.slice(windowStart),
        trimmedCount: windowStart,
        windowTokens,
        stepShifted
    };
}

export class ReadPipeline {
    constructor({ vaultManager, vcs, settingsStore, embeddingIndex = null, decisionRouter = null, onStage = null }) {
        this.vaultManager = vaultManager;
        this.vcs = vcs;
        this.settingsStore = settingsStore;
        this.embeddingIndex = embeddingIndex;
        this.decisionRouter = decisionRouter;
        this.aliasMatcher = new AliasMatcher();
        this.lastInspection = null;
        this._stageListener = typeof onStage === 'function' ? onStage : null;
        this._aliasCacheKey = '';
        this._metaCacheKey = '';
        this._metaCache = null;
    }

    setStageListener(listener) {
        this._stageListener = typeof listener === 'function' ? listener : null;
    }

    _emitStage(onStage, stage, detail = {}) {
        const fn = typeof onStage === 'function' ? onStage : this._stageListener;
        if (!fn) return;
        try {
            fn(stage, detail);
        } catch {
            // 状态提示回调异常不得影响主发送管线
        }
    }

    syncAliasMatcher(commitId = '') {
        const main = this.vaultManager?.mainVault;
        const settings = this.settingsStore.get();
        const canonicalAliases = settings?.prompts?.canonicalAliases || [];
        const pagesCount = main ? main.stats().page_count : 0;
        const cacheKey = `${commitId || 'none'}::${pagesCount}::${JSON.stringify(canonicalAliases)}`;
        if (commitId && this._aliasCacheKey === cacheKey) {
            return;
        }
        const pagesList = main ? main.listPages() : [];
        this.aliasMatcher.rebuild(pagesList, canonicalAliases);
        this._aliasCacheKey = cacheKey;
    }

    async _loadMetaFiles(head) {
        if (!head?.tree) {
            return { canonMd: '', stateMd: '', fsMd: '', loopsJson: undefined };
        }
        const metaKey = `${head.commitId || ''}::${head.tree['wiki/_meta/canon.md'] || ''}:${head.tree['wiki/_meta/state.md'] || ''}:${head.tree['wiki/_meta/foreshadowing.md'] || ''}:${head.tree[LOOPS_LEDGER_PATH] || ''}`;
        if (this._metaCacheKey === metaKey && this._metaCache) {
            return this._metaCache;
        }
        const metaFiles = typeof this.vcs.readTreePaths === 'function'
            ? await this.vcs.readTreePaths(head.tree, [
                'wiki/_meta/canon.md',
                'wiki/_meta/state.md',
                'wiki/_meta/foreshadowing.md',
                LOOPS_LEDGER_PATH
            ])
            : await this.vcs.readTreeFiles(head.tree);
        const result = {
            canonMd: metaFiles['wiki/_meta/canon.md'] || '',
            stateMd: metaFiles['wiki/_meta/state.md'] || '',
            fsMd: metaFiles['wiki/_meta/foreshadowing.md'] || '',
            loopsJson: metaFiles[LOOPS_LEDGER_PATH] ?? (head.tree[LOOPS_LEDGER_PATH] ? '' : undefined)
        };
        this._metaCacheKey = metaKey;
        this._metaCache = result;
        return result;
    }

    async retrieveAndAssemble({
        queryText = '',
        recentMessages = [],
        allMessages = [],
        liveMessages = null,
        compiledThrough = null,
        windowCompiledThrough = null,
        onStage = null
    } = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._emitStage(onStage, 'retrieve');
        await this.vaultManager.init();

        const settings = this.settingsStore.get();
        const inj = settings.injection;
        const main = this.vaultManager.mainVault;

        // 同步权重配置与别名词典
        this.vaultManager.setHybridConfig({
            bm25_weight: Number(inj.bm25Weight ?? 1.0),
            vector_weight: Number(inj.vectorWeight ?? 0.6),
            graph_neighbor_boost: Number(inj.graphNeighborBoost ?? 0.20)
        });
        const head = await this.vcs.getHeadCommit();
        this.syncAliasMatcher(head?.commitId || '');
        const floorSpace = createFloorSpace(head?.floorOffset || 0);
        const effCompiled = compiledThrough !== null ? compiledThrough : Number(head?.compiledThrough ?? 0);
        const fullLiveMessages = Array.isArray(liveMessages) && liveMessages.length > 0 ? liveMessages : allMessages;
        const liveBounds = floorSpace.getLiveBounds(fullLiveMessages);
        const effWindowCompiled = windowCompiledThrough !== null
            ? windowCompiledThrough
            : floorSpace.wikiFloorToLocalFloor(effCompiled);

        const overlap = Number(inj.overlap ?? 4);
        const projected = fullLiveMessages !== allMessages && windowCompiledThrough == null;
        const windowInfo = computeSteppedWindow(allMessages, {
            compiledThrough: projected ? projectHistoryStart(fullLiveMessages, allMessages, Math.max(0, Math.min(effWindowCompiled, fullLiveMessages.length) - overlap)) : effWindowCompiled,
            overlap: projected ? 0 : overlap,
            historyCap: Number(inj.historyCap ?? 28000),
            takeoverWindow: Boolean(inj.takeoverWindow)
        });

        // 仅按需读取常驻 _meta 元数据，绝不读取全库 raw/chats/* 与未命中词条
        const { canonMd, stateMd, fsMd, loopsJson } = await this._loadMetaFiles(head);

        // 区分用户本轮显式提问（userQuery）与最近 2 楼辅助上下文，截短近楼尾巴避免上一楼数千字长文冲散本轮话题
        const userQuery = String(queryText || '').trim();
        const recentTail = (recentMessages.length ? recentMessages : allMessages.slice(-2))
            .map((m) => String(m?.mes || m?.content || '').slice(-400))
            .join('\n');
        const combinedQuery = [userQuery, recentTail].filter(Boolean).join('\n').trim();
        const retrospectiveQuery = isRetrospectiveQuery(userQuery || combinedQuery);

        const candidateMap = new Map(); // pageId -> { pageId, priorityTier, reasons, score, relPath, title, category }

        const injectEpisodeSummaries = inj.injectEpisodeSummaries !== false;
        const characterStateOnly = !injectEpisodeSummaries;
        const wasmExcludeCategories = excludedCategories(characterStateOnly);
        const filters = new Set();
        const onFilter = reason => filters.add(reason);
        const skipPage = category => {
            if (!wasmExcludeCategories.includes(category)) return false;
            if (category !== '_meta') onFilter('共存模式跳过幕、卷和人物归档');
            return true;
        };
        const TIER_RANK = { core: 0, major: 1, minor: 2 };
        const addCandidate = (pageId, tier, reason, score = 0) => {
            const pageMeta = main.getPage(pageId);
            if (!pageMeta?.found || skipPage(pageMeta.category)) return;
            const charTierCfg = pageMeta.category === 'character'
                ? resolveCharacterTierConfig(pageMeta.frontmatter?.tier, inj.characterTiers, Number(inj.maxFactsPerCharacter ?? 8))
                : null;
            const prev = candidateMap.get(pageMeta.page_id);
            if (!prev) {
                candidateMap.set(pageMeta.page_id, {
                    pageId: pageMeta.page_id,
                    relPath: pageMeta.rel_path,
                    title: pageMeta.title,
                    category: pageMeta.category,
                    charTier: charTierCfg?.tier || '',
                    charTierLabel: charTierCfg?.label || '',
                    charTokenBudget: charTierCfg?.tokenBudget || 0,
                    charTierRank: charTierCfg ? (TIER_RANK[charTierCfg.tier] ?? 1) : 1,
                    priorityTier: tier,
                    reasons: [reason],
                    score
                });
            } else {
                prev.priorityTier = Math.min(prev.priorityTier, tier);
                if (!prev.reasons.includes(reason)) prev.reasons.push(reason);
                prev.score = Math.max(prev.score, score);
            }
        };

        // 路 1：别名词典确定性直中
        // - 本轮用户直接点名（userQuery 命中，含单字正名受控边界直中）排 Tier 1 最高优先；
        // - 仅在近楼上下文中提及的排 Tier 2（低于当前在场角色，绝不抢占本轮点名与在场名额）。
        const directAliasHits = userQuery ? this.aliasMatcher.matchText(userQuery) : [];
        const directHitIds = new Set(directAliasHits.map((ah) => ah.pageId));
        for (const ah of directAliasHits) {
            addCandidate(ah.pageId, 1, `本轮点名(${ah.matchedTerms.join('/')})`, 1.0);
        }
        const contextAliasHits = this.aliasMatcher.matchText(combinedQuery);
        for (const ah of contextAliasHits) {
            if (!directHitIds.has(ah.pageId)) {
                addCandidate(ah.pageId, 2, `近楼别名(${ah.matchedTerms.join('/')})`, 0.8);
            }
        }
        const aliasHits = directAliasHits.length ? directAliasHits : contextAliasHits;

        // 路 2：当前在场角色（Tier 2 最高权重，稳居近楼顺口提及与全文检索补位之前）
        const activeCast = parseActiveCastFromState(stateMd);
        const presentSet = new Set(activeCast.map((x) => x.pageId));
        for (const actor of activeCast) {
            addCandidate(actor.pageId, 2, '当前在场', 0.9);
        }

        // 路 3：WASM 混合检索补位（本轮 userQuery 进 Tier 3，近楼混合文本进 Tier 4，显式排除 _meta 枢纽页；
        // 若命中人物归档页 *-archive.md，反向映射回对应人物主页面，由主页面按话题精准抽取归档中的古早条目）
        const topK = Math.max(1, Number(inj.topK ?? 4));
        let initialWasmHits = [];
        const mergeWasmHits = (hits, reasonBuilder, tier = 3) => {
            for (const h of hits || []) {
                const hitMeta = main.getPage(h.page_id);
                if (hitMeta?.found && hitMeta.category === 'archive' && String(hitMeta.rel_path || '').endsWith('-archive.md')) {
                    if (skipPage(hitMeta.category)) continue;
                    const parentRel = hitMeta.rel_path.replace(/-archive\.md$/, '.md');
                    const parentPage = main.listPages().find((p) => (p.relPath || p.rel_path) === parentRel);
                    if (parentPage) {
                        addCandidate(parentPage.id || parentPage.page_id, tier, `古早归档命中(BM25:${h.bm25_score.toFixed(2)})`, h.fused_score);
                    }
                    continue;
                }
                addCandidate(h.page_id, tier, reasonBuilder(h), h.fused_score);
            }
        };
        // 优先用本轮去噪后的 userQuery 单独跑一次极快 WASM 检索（<0.5ms），避免长句口语虚词和上一楼长回复冲淡当前话题；再用 combinedQuery 进 Tier 4 补位
        let bestLocalEpisodeId = '';
        let bestLocalEpisodeBm25 = 0;
        const distilledUserQuery = distillLexicalQuery(userQuery, directAliasHits);
        if (distilledUserQuery) {
            const userSearchRes = main.search(distilledUserQuery, Math.max(topK * 3, 12), {
                exclude_categories: wasmExcludeCategories
            });
            initialWasmHits = userSearchRes.hits || [];
            mergeWasmHits(initialWasmHits, (h) => (
                h.graph_boost > 0 && h.bm25_score === 0
                    ? `图一跳扩展(${h.graph_boost.toFixed(3)})`
                    : `本轮混合检索(BM25:${h.bm25_score.toFixed(2)} / 图:${h.graph_boost.toFixed(3)})`
            ), 3);

            // 通用检索显著度晋升：结合头部比例与背景基线尖峰比（Peak-to-Baseline），
            // 仅将显著高出本轮背景噪声的头部词法命中晋升 Tier 2 与在场角色公平竞争；日常泛句分布平坦时零误晋升。
            const positiveBm25 = initialWasmHits.map((h) => Number(h.bm25_score || 0)).filter((v) => v > 0).sort((a, b) => b - a);
            const topOverallBm25 = positiveBm25[0] || 0;
            const bgBm25 = positiveBm25.length >= 6 ? positiveBm25[Math.min(7, positiveBm25.length - 1)] : 0;
            const episodeBm25Floor = retrospectiveQuery
                ? Math.max(2.0, topOverallBm25 * 0.40, bgBm25 * 1.12)
                : Math.max(3.5, topOverallBm25 * 0.55, bgBm25 * 1.18);
            const entityBm25Floor = Math.max(3.0, topOverallBm25 * 0.55, bgBm25 * 1.18);

            const lexicalEntityHits = [];
            for (const h of initialWasmHits) {
                if (!(h.bm25_score > 0)) continue;
                const hitMeta = main.getPage(h.page_id);
                if (!hitMeta?.found || skipPage(hitMeta.category)) continue;
                if (hitMeta.category === 'episode') {
                    if (injectEpisodeSummaries && h.bm25_score >= episodeBm25Floor && h.bm25_score > bestLocalEpisodeBm25) {
                        bestLocalEpisodeId = hitMeta.page_id;
                        bestLocalEpisodeBm25 = h.bm25_score;
                    }
                    continue;
                }
                if (hitMeta.category === 'arc' || hitMeta.category === '_meta') continue;
                let targetId = hitMeta.page_id;
                if (hitMeta.category === 'archive' && String(hitMeta.rel_path || '').endsWith('-archive.md')) {
                    const parentRel = hitMeta.rel_path.replace(/-archive\.md$/, '.md');
                    const parentPage = main.listPages().find((p) => (p.relPath || p.rel_path) === parentRel);
                    if (!parentPage) continue;
                    targetId = parentPage.id || parentPage.page_id;
                }
                lexicalEntityHits.push({ pageId: targetId, bm25: h.bm25_score });
            }
            if (topOverallBm25 >= entityBm25Floor) {
                let promotedLexical = 0;
                const promotedIds = new Set();
                for (const item of lexicalEntityHits.sort((a, b) => b.bm25 - a.bm25)) {
                    if (promotedLexical >= 2) break;
                    if (promotedIds.has(item.pageId)) continue;
                    if (item.bm25 < entityBm25Floor) continue;
                    const ratio = Math.min(1, item.bm25 / topOverallBm25);
                    const boostedScore = 0.91 + 0.06 * ratio;
                    addCandidate(item.pageId, 2, `本轮强检索(BM25:${item.bm25.toFixed(2)})`, boostedScore);
                    promotedIds.add(item.pageId);
                    promotedLexical += 1;
                }
            }
        }
        if (combinedQuery && combinedQuery !== userQuery) {
            const searchRes = main.search(combinedQuery, topK * 2, {
                exclude_categories: wasmExcludeCategories
            });
            if (initialWasmHits.length === 0) initialWasmHits = searchRes.hits || [];
            mergeWasmHits(searchRes.hits || [], (h) => (
                h.graph_boost > 0 && h.bm25_score === 0
                    ? `图一跳扩展(${h.graph_boost.toFixed(3)})`
                    : `混合检索(BM25:${h.bm25_score.toFixed(2)} / 图:${h.graph_boost.toFixed(3)})`
            ), 4);
        }

        // 路 3.2：可选「条件式决策模型」路由（默认关闭；满足门控时做指代消解与查询改写，将 expand 回喂本地 WASM 二次检索）
        const decisionCfg = this.decisionRouter?.getConfig?.() || { mode: 'off', skipEmbeddingWhenTriggered: true };
        const currentFloorEst = Math.max(effCompiled, liveBounds.maxLiveWikiFloor);
        const directHitsWithAge = directAliasHits.map((ah) => {
            const meta = main.getPage(ah.pageId);
            return { ...ah, updatedThrough: Number(meta?.frontmatter?.updated_through || 0) };
        });
        const gateRes = this.decisionRouter?.isReady?.()
            ? evaluateDecisionGate({
                mode: decisionCfg.mode,
                userQuery,
                recentTail,
                directAliasHits: directHitsWithAge,
                wasmHits: initialWasmHits,
                currentFloor: currentFloorEst
            })
            : { shouldTrigger: false, reasons: [], score: 0 };

        let decisionInfo = {
            mode: decisionCfg.mode || 'off',
            triggered: false,
            fromCache: false,
            degraded: false,
            elapsedMs: 0,
            gateReasons: gateRes.reasons || [],
            pickPageIds: [],
            expandTerms: [],
            rawFloors: [],
            error: ''
        };
        const decisionRawFloors = [];

        if (gateRes.shouldTrigger && this.decisionRouter) {
            this._emitStage(onStage, 'decision', { reasons: gateRes.reasons });
            const allPagesList = main ? main.listPages() : [];
            const candidateSnippets = Array.from(candidateMap.values())
                .slice(0, 12)
                .map((c) => {
                    const pm = main.getPage(c.pageId);
                    const sum = pm?.summary && !povReason('summary', inj.secretMode) ? `：${String(pm.summary).slice(0, 48)}` : '';
                    const up = pm?.frontmatter?.updated_through ? `[F${pm.frontmatter.updated_through}]` : '';
                    return `- ${c.title}(${c.category})${up}${sum}`;
                });
            const allowedRawFloors = new Set(detectExplicitFloorRequests(userQuery, 2));
            for (const c of Array.from(candidateMap.values()).slice(0, 10)) {
                const pm = main.getPage(c.pageId);
                const ff = Number(pm?.frontmatter?.first_floor || 0);
                const uf = Number(pm?.frontmatter?.updated_through || 0);
                if (ff > 0) allowedRawFloors.add(ff);
                if (uf > 0) allowedRawFloors.add(uf);
            }
            const stablePrevMsg = allMessages.length >= 2
                ? allMessages[allMessages.length - 2]
                : (allMessages[0] || null);
            const priorityPageIds = Array.from(candidateMap.values())
                .sort((a, b) => (a.priorityTier - b.priorityTier) || (b.score - a.score))
                .map((c) => c.pageId);
            const routeRes = await this.decisionRouter.route({
                commitId: head?.commitId || '',
                pagesList: allPagesList,
                priorityPageIds,
                candidateSnippets,
                allowedRawFloors,
                userQuery: userQuery || combinedQuery.slice(0, 200),
                recentMessages: recentMessages.length ? recentMessages : allMessages.slice(-2),
                lastStableMessage: stablePrevMsg,
                secretMode: inj.secretMode || 'gm',
                gateReasons: gateRes.reasons
            });
            decisionInfo = {
                mode: decisionCfg.mode,
                protocol: routeRes.protocol || decisionCfg.protocol || 'openai_chat',
                triggered: Boolean(routeRes.triggered),
                fromCache: Boolean(routeRes.fromCache),
                degraded: Boolean(routeRes.degraded),
                elapsedMs: Number(routeRes.elapsedMs || 0),
                gateReasons: gateRes.reasons || [],
                model: routeRes.model || '',
                pickPageIds: routeRes.pickPageIds || [],
                pickScores: routeRes.pickScores || {},
                expandTerms: routeRes.expandTerms || [],
                rawFloors: routeRes.rawFloors || [],
                error: routeRes.error || ''
            };
            // 本地代码掌握最终排序与预算权：决策明确点选（pick）晋升 Tier 1，避免被近楼无关 core 主角挤死；expand 回喂本地 WASM 二次检索进 Tier 2
            for (const pid of routeRes.pickPageIds || []) {
                const prob = Number(routeRes.pickScores?.[pid] || 0);
                const label = routeRes.protocol === 'gemini_decisions' && prob > 0
                    ? `Gemini Decisions(${(prob * 100).toFixed(0)}%)`
                    : '决策模型指名';
                addCandidate(pid, 1, label, prob > 0 ? Math.max(0.92, prob) : 0.94);
            }
            for (const term of routeRes.expandTerms || []) {
                const expRes = main.search(term, Math.max(3, topK), { exclude_categories: wasmExcludeCategories });
                mergeWasmHits(expRes.hits || [], (h) => `决策改写检索(${term}:${h.fused_score.toFixed(2)})`, 2);
            }
            for (const rf of routeRes.rawFloors || []) {
                if (!decisionRawFloors.includes(rf)) decisionRawFloors.push(rf);
            }
        }

        // 路 3.5：可选外接远端 Embedding 语义向量补位（仅在决策与向量同属同一端点主机且开启防 429 保护时跳过，跨厂商自动双开）
        let embeddingInfo = { active: false, degraded: false, hitCount: 0, model: '', dim: 0 };
        const activeEmbCfg = this.embeddingIndex?.getActiveEmbeddingConfig?.() || null;
        const sameVendorAsDecision = isSameApiEndpointHost(decisionCfg, activeEmbCfg);
        const skipEmbForDecision = Boolean(
            decisionInfo.triggered
            && !decisionInfo.fromCache
            && decisionCfg.skipEmbeddingWhenTriggered
            && sameVendorAsDecision
        );
        let bestRetroEpisodeId = '';
        let bestRetroEpisodeSim = 0;
        if (!skipEmbForDecision && this.embeddingIndex?.isEnabled() && combinedQuery && head?.vaultId) {
            const vecWeight = Math.max(0.1, Number(inj.vectorWeight ?? 0.6));
            const embTimeoutMs = Math.max(800, Math.min(30000, Number(inj.embeddingTimeoutMs ?? 5000) || 5000));
            const embRes = await this.embeddingIndex.searchByQuery({
                vaultId: head.vaultId,
                treeHashes: head.tree || {},
                secretMode: inj.secretMode || 'gm',
                queryText: userQuery || combinedQuery,
                topK: characterStateOnly ? Math.max(topK * 3, 16) : (topK * 2),
                timeoutMs: embTimeoutMs
            });
            embeddingInfo = {
                active: Boolean(embRes.active),
                degraded: Boolean(embRes.degraded),
                needsWarmup: Boolean(embRes.needsWarmup),
                staleCount: Number(embRes.staleCount || 0),
                hitCount: embRes.hits?.length || 0,
                model: embRes.model || '',
                dim: embRes.dim || 0,
                error: embRes.error || ''
            };
            let highVecPromoted = 0;
            const episodeThreshold = retrospectiveQuery ? 0.42 : 0.56;
            for (const eh of embRes.hits || []) {
                const hitMeta = main.getPage(eh.pageId);
                if (!hitMeta?.found || hitMeta.category === '_meta') continue;
                if (skipPage(hitMeta.category)) continue;
                // 高置信实体页外接语义命中（>=0.55，最多前 2 条）晋升 Tier 1；其余语义命中进 Tier 3 补位，绝不抢占当前在场角色
                const isNarrativeSummary = hitMeta.category === 'episode' || hitMeta.category === 'arc' || hitMeta.category === 'archive';
                const isHighSemantic = !isNarrativeSummary && eh.similarity >= 0.55 && highVecPromoted < 2;
                if (isHighSemantic) highVecPromoted += 1;
                if (injectEpisodeSummaries && hitMeta.category === 'episode' && eh.similarity >= episodeThreshold && eh.similarity > bestRetroEpisodeSim) {
                    bestRetroEpisodeId = eh.pageId;
                    bestRetroEpisodeSim = eh.similarity;
                }
                const tier = isHighSemantic ? 1 : 3;
                const boostedScore = isHighSemantic ? (0.86 + eh.similarity * 0.1) : (eh.similarity * vecWeight);
                addCandidate(eh.pageId, tier, `外接向量(${eh.similarity.toFixed(2)})`, boostedScore);
            }
        }

        // 统一幕摘要补位目标：外接高置信语义幕优先，其次本地 WASM 高分词法幕；
        // 若该幕在图谱中通过 [[WikiLink]] 关联了本轮已有检索正分的人物，按本轮检索得分降序顺带做一次零读盘图谱一跳加权。
        const spotlightEpisodeId = bestRetroEpisodeId || bestLocalEpisodeId;
        const spotlightEpisodeReason = bestRetroEpisodeId
            ? `回忆幕摘要补位(${bestRetroEpisodeSim.toFixed(2)})`
            : (bestLocalEpisodeId ? `本轮幕摘要补位(BM25:${bestLocalEpisodeBm25.toFixed(2)})` : '');
        if (spotlightEpisodeId && injectEpisodeSummaries) {
            const epMeta = main.getPage(spotlightEpisodeId);
            const linkedIds = Array.isArray(epMeta?.out_links) ? epMeta.out_links : [];
            if (linkedIds.length > 0 && initialWasmHits.length > 0) {
                const hitScoreMap = new Map(initialWasmHits.map((h) => [h.page_id, h]));
                const rankedLinked = linkedIds
                    .map((linkedId) => {
                        const h = hitScoreMap.get(linkedId);
                        if (!h || !(h.bm25_score > 0 || h.graph_boost > 0)) return null;
                        const lm = main.getPage(linkedId);
                        if (!lm?.found || lm.category !== 'character') return null;
                        return { linkedId, bm25: Number(h.bm25_score || 0), fused: Number(h.fused_score || 0) };
                    })
                    .filter(Boolean)
                    .sort((a, b) => (b.bm25 - a.bm25) || (b.fused - a.fused));
                let graphLinkedPromoted = 0;
                for (const item of rankedLinked) {
                    if (graphLinkedPromoted >= 2) break;
                    const existing = candidateMap.get(item.linkedId);
                    const alreadyHigh = existing && (existing.priorityTier === 1 || (existing.priorityTier === 2 && existing.score > 0.90));
                    addCandidate(item.linkedId, 2, '幕图谱关联人物', 0.915);
                    if (!alreadyHigh) graphLinkedPromoted += 1;
                }
            }
        }

        // 按 4 档优先级阶梯排序并截取 topK：
        // Tier 1 本轮显式目标/决策指名/高分向量 > Tier 2 本轮强检索/当前在场/近楼别名/决策改写 > Tier 3 本轮检索补位 > Tier 4 近楼上下文弱补位
        // 同档内以真实相关性分数为主，不再允许非在场 core 角色凭 charTierRank 压死在场 major/minor 角色或精准命中的设定页；
        // 仅在分数接近时以 charTierRank 作为温和决胜。
        this._emitStage(onStage, 'assemble', { candidateCount: candidateMap.size });
        const ordered = Array.from(candidateMap.values())
            .sort((a, b) => {
                if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
                if (Math.abs(b.score - a.score) > 0.015) return b.score - a.score;
                if (a.priorityTier > 1 && a.charTierRank !== b.charTierRank) return a.charTierRank - b.charTierRank;
                if (b.score !== a.score) return b.score - a.score;
                return a.pageId.localeCompare(b.pageId);
            }).slice(0, topK);
        // 完整模式下命中高相关幕摘要时，为最高分 episode 保留 1 个不挤占核心角色的专属补位槽
        if (spotlightEpisodeId && !ordered.some((c) => c.pageId === spotlightEpisodeId)) {
            const epCand = candidateMap.get(spotlightEpisodeId);
            if (epCand) {
                epCand.reasons.push(spotlightEpisodeReason);
                ordered.push(epCand);
            }
        }

        // 焦点人物集合：若本轮用户已直接点名特定角色，则以本轮点名对象为主（避免上一楼离场角色把无关旧事顶上高分）
        const focusNames = directAliasHits.length > 0
            ? directAliasHits.map((h) => h.canonicalTitle || h.pageId).filter(Boolean)
            : [
                ...aliasHits.map((h) => h.canonicalTitle || h.pageId),
                ...activeCast.map((a) => a.name || a.pageId)
            ].filter(Boolean);
        // 仅按需读取入选 topK 页面及其对应人物归档页，彻底避免全树读盘；人物状态共存模式跳过归档事实页
        const neededPaths = [];
        for (const cand of ordered) {
            if (cand.relPath) neededPaths.push(cand.relPath);
            if (!characterStateOnly && cand.category === 'character' && cand.relPath?.endsWith('.md')) {
                neededPaths.push(cand.relPath.replace(/\.md$/, '-archive.md'));
            }
        }
        const selectedFiles = head?.tree
            ? (typeof this.vcs.readTreePaths === 'function'
                ? await this.vcs.readTreePaths(head.tree, neededPaths)
                : await this.vcs.readTreeFiles(head.tree))
            : {};

        const recallBudgetTotal = Math.max(0, Math.floor(Number(inj.recallBudget ?? 6000) || 0));
        const baseMaxFactsSetting = Number(inj.maxFactsPerCharacter ?? 8);
        const extraQueryTerms = Array.isArray(decisionInfo.expandTerms) ? decisionInfo.expandTerms : [];

        // 第 1 层大预算自适应：当总回忆预算充裕（>6500）时，为直接点名人物动态释放额外事实条数与单页上限，
        // 避免总预算空置上万却仍被固定 8 条提前截断；低预算与默认 6000 预算保持零膨胀。
        const perPageBudgetEst = Math.floor(recallBudgetTotal / Math.max(1, ordered.length));
        const planCharHeadroom = (cand) => {
            const isDirectFocus = directHitIds.has(cand.pageId);
            const baseCharBudget = cand.charTokenBudget || 1600;
            let tokenBudgetOverride = (!characterStateOnly && cand.category === 'character' && isDirectFocus && retrospectiveQuery)
                ? Math.max(baseCharBudget, Math.min(Math.round(recallBudgetTotal * 0.7), Math.max(baseCharBudget, 4200)))
                : 0;
            let dynamicFactHeadroom = 0;
            if (!characterStateOnly && cand.category === 'character' && isDirectFocus && recallBudgetTotal > 6500) {
                const targetCharBudget = Math.min(Math.round(recallBudgetTotal * 0.6), Math.round(perPageBudgetEst * 1.15));
                const extraBudget = Math.max(0, targetCharBudget - baseCharBudget);
                if (extraBudget >= 500) {
                    const page = parsePageMarkdown(selectedFiles[cand.relPath] || '');
                    const factSec = page.sections.find((s) => s.heading === '已知事实');
                    const facts = parseSectionBullets(factSec?.content || '');
                    const factTokens = facts.reduce((total, fact) => total + estimateTokens('- ' + stripCiteSuffix(fact)), 0);
                    const avgFactTokens = factTokens / Math.max(1, facts.length);
                    dynamicFactHeadroom = Math.min(28, Math.floor(extraBudget / Math.max(24, avgFactTokens)));
                    tokenBudgetOverride = Math.max(tokenBudgetOverride, targetCharBudget);
                }
            }
            const tierCfg = cand.category === 'character'
                ? resolveCharacterTierConfig(cand.charTier, inj.characterTiers, baseMaxFactsSetting)
                : null;
            const effectiveMaxFacts = (tierCfg ? tierCfg.maxFacts : baseMaxFactsSetting) + dynamicFactHeadroom;
            return { tokenBudgetOverride, dynamicFactHeadroom, effectiveMaxFacts };
        };
        const charHeadroom = new Map(ordered.map((cand) => [cand.pageId, planCharHeadroom(cand)]));

        // 第 3 层按需深度语义精排：
        // 当决策模型已开启且焦点人物存在超配额历史事实时，对同义/概括词漏筛做单跳并行语义精排（含历史幕补位），
        // auto 模式下若本地字面已有强短语命中则直接跳过，零额外网络延迟；异常或超时静默降级本地结果。
        let deepFactScoresByPage = new Map();
        if (!characterStateOnly
            && userQuery.length >= 4
            && this.decisionRouter?.isReady?.()
            && typeof this.decisionRouter.rerankFocusCandidates === 'function'
        ) {
            const directFocusChars = ordered.filter((c) => c.category === 'character' && directHitIds.has(c.pageId));
            const focusChars = (directFocusChars.length > 0
                ? directFocusChars
                : ordered.filter((c) => c.category === 'character').slice(0, 1)
            ).slice(0, 2);

            const factGroups = [];
            let anyNeedsSemanticAssist = false;
            for (const cand of focusChars) {
                const rawMd = selectedFiles[cand.relPath] || '';
                const archiveRel = cand.relPath?.endsWith('.md') ? cand.relPath.replace(/\.md$/, '-archive.md') : '';
                const archiveMd = archiveRel ? (selectedFiles[archiveRel] || '') : '';
                const { effectiveMaxFacts } = charHeadroom.get(cand.pageId);
                const isDecisionsProto = decisionCfg.protocol === 'gemini_decisions';
                const maxCandForChar = isDecisionsProto
                    ? (focusChars.length > 1 ? 48 : 80)
                    : (focusChars.length > 1 ? 30 : 48);
                const probe = inspectCharacterFactsForRerank(rawMd, {
                    archiveMarkdown: archiveMd,
                    userQuery,
                    extraQueryTerms,
                    focusNames,
                    maxFacts: effectiveMaxFacts,
                    skipHistorySections: characterStateOnly,
                    maxCandidates: maxCandForChar
                });
                if (probe.needsRerank && probe.candidates.length > 0) {
                    if (decisionCfg.mode === 'always' || !probe.hasStrongLexicalHit) {
                        anyNeedsSemanticAssist = true;
                        factGroups.push({
                            pageId: cand.pageId,
                            title: probe.title || cand.title,
                            facts: probe.candidates
                        });
                    }
                }
            }

            // 仅在非 strict POV 且尚无高分幕补位时，顺带带上最多 20 条历史幕摘要同跳精排
            const episodeCandidates = [];
            if (injectEpisodeSummaries && !spotlightEpisodeId && !povReason('summary', inj.secretMode || 'gm')) {
                const focusLower = focusNames.map((n) => String(n || '').toLowerCase()).filter(Boolean);
                const epPages = (main ? main.listPages() : [])
                    .filter((p) => p && p.category === 'episode' && p.summary)
                    .map((p) => {
                        const sumStr = String(p.summary || '');
                        const low = `${p.title || ''} ${sumStr}`.toLowerCase();
                        const linked = focusLower.some((fn) => low.includes(fn)) ? 1 : 0;
                        const up = Number(p.frontmatter?.updated_through || p.updated_through || 0);
                        return { pageId: p.id || p.page_id, title: p.title || p.page_id, summary: sumStr, linked, up };
                    })
                    .sort((a, b) => (b.linked - a.linked) || (b.up - a.up))
                    .slice(0, 20);
                episodeCandidates.push(...epPages);
            }

            const shouldRunDeepRerank = anyNeedsSemanticAssist
                || (decisionCfg.mode === 'always' && episodeCandidates.length > 0 && (retrospectiveQuery || directFocusChars.length > 0));
            if (shouldRunDeepRerank && (factGroups.length > 0 || episodeCandidates.length > 0)) {
                this._emitStage(onStage, 'decision', { reasons: ['页内事实深度精排'] });
                const stablePrevMsg = allMessages.length >= 2
                    ? allMessages[allMessages.length - 2]
                    : (allMessages[0] || null);
                const deepRes = await this.decisionRouter.rerankFocusCandidates({
                    commitId: head?.commitId || '',
                    factGroups,
                    episodeCandidates,
                    userQuery,
                    recentMessages: recentMessages.length ? recentMessages : allMessages.slice(-2),
                    lastStableMessage: stablePrevMsg,
                    secretMode: inj.secretMode || 'gm',
                    timeoutOverrideMs: Math.max(1200, Math.min(30000, Number(decisionCfg.timeoutMs || 4500)))
                });
                decisionInfo = {
                    ...decisionInfo,
                    triggered: decisionInfo.triggered || Boolean(deepRes.triggered),
                    deepRerankTriggered: Boolean(deepRes.triggered),
                    deepRerankFromCache: Boolean(deepRes.fromCache),
                    deepRerankDegraded: Boolean(deepRes.degraded),
                    deepRerankElapsedMs: Number(deepRes.elapsedMs || 0),
                    deepRerankFactHits: Number(deepRes.factHitCount || 0),
                    deepRerankEpisodeId: deepRes.topEpisodes?.[0]?.pageId || ''
                };
                if (!deepRes.degraded && deepRes.factScoresByPage instanceof Map) {
                    deepFactScoresByPage = deepRes.factScoresByPage;
                }
                const pickedEp = !deepRes.degraded ? deepRes.topEpisodes?.[0] : null;
                if (pickedEp?.pageId && !ordered.some((c) => c.pageId === pickedEp.pageId)) {
                    const epMeta = main.getPage(pickedEp.pageId);
                    if (epMeta?.found && !skipPage(epMeta.category) && epMeta.rel_path) {
                        if (!selectedFiles[epMeta.rel_path] && head?.tree) {
                            const extraRead = typeof this.vcs.readTreePaths === 'function'
                                ? await this.vcs.readTreePaths(head.tree, [epMeta.rel_path])
                                : {};
                            Object.assign(selectedFiles, extraRead);
                        }
                        if (selectedFiles[epMeta.rel_path]) {
                            ordered.push({
                                pageId: epMeta.page_id,
                                relPath: epMeta.rel_path,
                                title: epMeta.title,
                                category: epMeta.category,
                                charTier: '',
                                charTierLabel: '',
                                charTokenBudget: 0,
                                charTierRank: 1,
                                priorityTier: 2,
                                reasons: [`决策精排幕补位(${Math.round(pickedEp.prob * 100)}%)`],
                                score: pickedEp.prob
                            });
                        }
                    }
                }
            }
        }

        const source = inspectLedger(loopsJson);
        const hasLoopsLedger = source.status === 'valid';
        if (source.status === 'corrupt') onFilter('待办账本损坏，改用人物约定和伏笔页，不覆盖原账本');
        const recalledEntries = ordered.map(cand => {
            const rawMd = selectedFiles[cand.relPath] || '';
            const archiveRel = !characterStateOnly && cand.category === 'character' && cand.relPath.endsWith('.md')
                ? cand.relPath.replace(/\.md$/, '-archive.md')
                : '';
            const archiveMd = archiveRel ? (selectedFiles[archiveRel] || '') : '';
            const { tokenBudgetOverride = 0, dynamicFactHeadroom = 0 } = charHeadroom.get(cand.pageId) || {};
            const semanticFactScores = deepFactScoresByPage.get(cand.pageId) || null;
            const page = preparePageForInjection(rawMd, {
                secretMode: inj.secretMode || 'gm',
                maxFactsPerCharacter: baseMaxFactsSetting,
                characterTiers: inj.characterTiers,
                isPresentInScene: presentSet.has(cand.pageId),
                userQuery,
                factQuery: combinedQuery,
                extraQueryTerms,
                semanticFactScores,
                dynamicFactHeadroom,
                focusNames,
                archiveMarkdown: archiveMd,
                onFilter,
                skipHistorySections: characterStateOnly,
                skipRedundantPromises: characterStateOnly && hasLoopsLedger,
                tokenBudgetOverride
            });
            return { ...cand, page, retroFocus: Boolean(tokenBudgetOverride) };
        });

        // 路 4：未了之事通道（优先走统一状态账本 loops.json，含年龄标尺与近期已完结反向提醒；无账本时回退 foreshadowing.md）
        if (hasLoopsLedger) {
            try {
                const ledger = source.ledger;
                const currentFloor = Math.max(effCompiled, liveBounds.maxLiveWikiFloor);
                const { openItems, recentClosedItems } = selectLoopsForInjection(ledger, {
                    focusNames,
                    userQuery,
                    currentFloor,
                    recentClosedWindow: Number(inj.recentClosedLoopWindow ?? 40),
                    maxOpen: 4,
                    maxRecentClosed: 3
                });
                if (openItems.length > 0) {
                    recalledEntries.push({
                        pageId: '__open_loops__',
                        relPath: LOOPS_LEDGER_PATH,
                        title: '未了之事',
                        category: '_meta',
                        priorityTier: 2,
                        reasons: ['未回收伏笔/约定'],
                        score: 0,
                        header: '### 未了之事（尚未回收的伏笔与约定）',
                        lines: openItems.map(it => '- ' + formatLoopInjectionLine(it, currentFloor))
                    });
                }
                if (recentClosedItems.length > 0) {
                    recalledEntries.push({
                        pageId: '__recent_closed_loops__',
                        relPath: LOOPS_LEDGER_PATH,
                        title: '近期已完结事项',
                        category: '_meta',
                        priorityTier: 2,
                        reasons: ['防重提反向记忆'],
                        score: 0,
                        header: '### 近期已完结事项（以下约定/伏笔已履行或作废，切勿再作为未完成待办重提）',
                        lines: recentClosedItems.map(it => '- ' + formatRecentClosedInjectionLine(it))
                    });
                }
            } catch { /* 账本解析失败不阻断注入 */ }
        } else if (fsMd) {
            try {
                const fsPage = parsePageMarkdown(fsMd);
                const openSec = fsPage.sections.find((s) => s.heading === '未回收伏笔');
                const openLoops = openSec ? parseSectionBullets(openSec.content || '') : [];
                if (openLoops.length) {
                    const userTerms = Array.from(new Set(
                        (userQuery.match(/[\u4e00-\u9fff]{2,}|[a-zA-Z0-9]{3,}/g) || [])
                            .filter((w) => w.length >= 2)
                    ));
                    const pickedLoops = openLoops.filter((l) => {
                        if (/\[置顶\]|📌/.test(l)) return true;
                        if (focusNames.some((n) => n && l.includes(n))) return true;
                        if (userTerms.some((t) => l.includes(t))) return true;
                        return false;
                    }).slice(0, 4);
                    if (pickedLoops.length) {
                        recalledEntries.push({
                            pageId: '__open_loops__',
                            relPath: 'wiki/_meta/foreshadowing.md',
                            title: '未了之事',
                            category: '_meta',
                            priorityTier: 2,
                            reasons: ['未回收伏笔/约定'],
                            score: 0,
                            header: '### 未了之事（尚未回收的伏笔与约定）',
                            lines: pickedLoops.map(l => '- ' + l)
                        });
                    }
                }
            } catch { /* 伏笔页解析失败不阻断注入 */ }
        }

        // 路 5：本地原文证据穿透（仅在用户显式点明楼层号、追问字面原话口令金额，或后续由决策模型指定合法锚点时按需读单文件）
        const explicitFloors = detectExplicitFloorRequests(userQuery, 2);
        // 仅读取通过可见性策略的候选正文，不为寻找楼层锚点提前渲染整页。
        function* visibleLines(entry) {
            if (!entry.page) {
                yield* entry.lines || [];
                return;
            }
            for (const section of entry.page.sections) {
                for (const item of section.items) yield item.content;
            }
        }
        const visibleFactFloors = new Set();
        const autoEvidenceFloors = Array.from(new Set([...explicitFloors, ...decisionRawFloors])).slice(0, 2);
        if (autoEvidenceFloors.length === 0 && hasVerbatimEvidenceIntent(userQuery)) {
            // 从本轮已经过 POV 过滤并选入的 Wiki 事实中，取与本轮提问关键词重合最高的 1 个楼层锚点
            const qBigrams = new Set(
                (userQuery.match(/[\u4e00-\u9fff]{2,}/g) || [])
                    .flatMap((run) => Array.from({ length: Math.max(0, run.length - 1) }, (_, i) => run.slice(i, i + 2)))
            );
            let bestFloor = 0;
            let bestScore = 0;
            for (const entry of recalledEntries) {
                for (const line of visibleLines(entry)) {
                    const fm = line.match(/\[F0*(\d+)\]/i);
                    if (!fm) continue;
                    const fl = Number(fm[1]);
                    if (fl <= 0) continue;
                    let sc = 0;
                    for (const bg of qBigrams) {
                        if (line.includes(bg)) sc++;
                    }
                    if (sc > bestScore) {
                        bestScore = sc;
                        bestFloor = fl;
                    }
                }
            }
            if (bestFloor > 0 && bestScore >= 1) {
                autoEvidenceFloors.push(bestFloor);
            }
        }

        let evidenceInfo = { requestedFloors: [], quotes: [], blocked: [], totalTokens: 0 };
        if (autoEvidenceFloors.length > 0 && head?.tree && typeof this.vcs.readTreePaths === 'function') {
            if (inj.secretMode === 'pov') {
                for (const entry of recalledEntries) {
                    for (const line of visibleLines(entry)) {
                        for (const m of line.matchAll(/\[F0*(\d+)\]/gi)) {
                            if (Number(m[1]) > 0) visibleFactFloors.add(Number(m[1]));
                        }
                    }
                }
            }
            evidenceInfo = await loadFloorEvidenceQuotes({
                requestedFloors: autoEvidenceFloors,
                tree: head.tree,
                readTreePathsFn: (t, ps) => this.vcs.readTreePaths(t, ps),
                allMessages: fullLiveMessages,
                floorOffset: floorSpace.offset,
                queryText: userQuery || combinedQuery,
                secretMode: inj.secretMode || 'gm',
                povVisibleFloors: visibleFactFloors,
                stripTags: settings?.prompts?.stripTags,
                maxFloors: 2,
                maxTotalTokens: 280
            });
            if (evidenceInfo.renderedText) {
                recalledEntries.push({
                    pageId: '__raw_evidence__',
                    relPath: evidenceInfo.quotes[0]?.relPath || 'raw/chats/',
                    title: `原话核对（${evidenceInfo.quotes.map((q) => `F${q.floor}`).join('/')})`,
                    category: '_evidence',
                    priorityTier: 2,
                    reasons: ['本地原文引文查证'],
                    score: 1.0,
                    requiredFloors: inj.secretMode === 'pov' ? evidenceInfo.quotes.map(q => q.floor) : [],
                    renderedText: evidenceInfo.renderedText
                });
            }
        }

        const assembled = assembleInjectionBlocks({
            canonMarkdown: canonMd,
            stateMarkdown: stateMd,
            recalledEntries,
            injectionSettings: inj,
            onFilter
        });

        if (evidenceInfo.quotes.length && !assembled.includedEntries.some(e => e.category === '_evidence')) {
            evidenceInfo.blocked.push(...evidenceInfo.quotes.map(q => ({ floor: q.floor, reason: '原文或其可见性依据未能进入预算' })));
            evidenceInfo = { ...evidenceInfo, quotes: [], renderedText: '', totalTokens: 0 };
        }
        const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

        for (const block of evidenceInfo.blocked || []) onFilter(block.reason);
        const inspection = {
            ledgerStatus: source.status,
            filterReasons: [...filters],
            timestamp: Date.now(),
            elapsedMs,
            queryPreview: combinedQuery.slice(0, 160),
            secretMode: inj.secretMode || 'gm',
            depth: Number(inj.depth ?? 2),
            windowInfo: {
                windowStart: windowInfo.windowStart,
                windowEnd: windowInfo.windowEnd,
                trimmedCount: windowInfo.trimmedCount,
                windowTokens: windowInfo.windowTokens,
                stepShifted: windowInfo.stepShifted,
                keptCount: Math.max(0, windowInfo.windowEnd - windowInfo.windowStart),
                overlap,
                historyCap: Number(inj.historyCap ?? 28000),
                takeoverWindow: Boolean(inj.takeoverWindow)
            },
            pinnedText: assembled.pinnedText,
            pinnedTokens: assembled.pinnedTokens,
            pinnedBudget: Number(inj.pinnedBudget ?? 3500),
            recallText: assembled.recallText,
            recallTokens: assembled.recallTokens,
            recallBudget: recallBudgetTotal,
            totalInjectionTokens: assembled.totalTokens,
            estimatedContextTokens: windowInfo.windowTokens + assembled.totalTokens,
            hits: assembled.includedEntries.map(({ renderedText, ...rest }) => rest),
            droppedHits: (assembled.droppedEntries || []).map(({ renderedText, ...rest }) => rest),
            embeddingInfo,
            decisionInfo,
            evidenceInfo,
            finalPromptPreview: [assembled.pinnedText, assembled.recallText].filter(Boolean).join('\n\n')
        };

        return {
            inspection,
            windowInfo,
            pinnedText: assembled.pinnedText,
            recallText: assembled.recallText
        };
    }

    // SillyTavern generate_interceptor 钩子调用入口（异常自动降级，绝不阻塞主模型发送）
    async interceptGeneration(chat, _contextSize, _abort, type, stContext = null) {
        const isQuiet = type === 'quiet';
        try {
            const settings = this.settingsStore.get();
            if (!settings.enabled || isQuiet) {
                return { bypassed: true };
            }
            if (!Array.isArray(chat) || chat.length === 0) {
                this._emitStage(null, 'waiting', { bypassed: true });
                return { bypassed: true };
            }

            // 防切换聊天竞态串库：
            // 1) 若正在执行 bindChatContext 切聊绑定，直接安全跳过注入（覆盖新聊天无 chatMetadata.wikicore 的极窄窗口）；
            // 2) 若当前聊天元数据明确指向另一记忆库（兼容 vault_id 与 vaultId 键），直接跳过注入。
            if (typeof this.vcs?.isBinding === 'function' && this.vcs.isBinding()) {
                this._emitStage(null, 'waiting', { bypassed: true });
                return { bypassed: true, reason: 'chat-binding' };
            }
            const expectedVaultId = stContext?.chatMetadata?.wikicore?.vault_id
                || stContext?.chatMetadata?.wikicore?.vaultId;
            if (expectedVaultId && this.vcs?.activeVaultId && expectedVaultId !== this.vcs.activeVaultId) {
                this._emitStage(null, 'waiting', { bypassed: true });
                return { bypassed: true, reason: 'vault-mismatch' };
            }

            const lastUserMsg = [...chat].reverse().find((m) => m?.is_user);
            const queryText = lastUserMsg?.mes || chat[chat.length - 1]?.mes || '';

            // 区分「传给生成管线的 chat 副本（可能已被宿主预过滤 /hide 隐藏楼）」与「宿主完整实时聊天 stContext.chat」：
            // 1) 原话 UID 校验与账本年龄始终用完整 liveMessages + FloorSpace，避免隐藏楼导致绝对楼层错位；
            // 2) 阶梯窗口裁剪仅作用于 chat 副本，若宿主预过滤了隐藏楼则投影完整时间线截点，防对近期原文二次误切。
            const fullHostMessages = Array.isArray(stContext?.chat) && stContext.chat.length >= chat.length
                ? stContext.chat
                : chat;
            const res = await this.retrieveAndAssemble({
                queryText,
                recentMessages: chat.slice(-2),
                allMessages: chat,
                liveMessages: fullHostMessages
            });

            this.lastInspection = res.inspection;

            // 阶梯式裁剪本次传给生成管线的 chat 副本（注意：ST 的 interceptor 传入的是临时数组，严禁改写 ST 全局 context.chat）
            if (chat !== stContext?.chat && settings.injection.takeoverWindow && res.windowInfo.trimmedCount > 0) {
                const kept = res.windowInfo.keptMessages;
                chat.splice(0, chat.length, ...kept);
            }

            // 若宿主提供 setExtensionPrompt，将常驻块置顶、动态块注入到指定 depth
            if (stContext && typeof stContext.setExtensionPrompt === 'function') {
                const IN_CHAT = 1;
                const BEFORE_MAIN = 0;
                stContext.setExtensionPrompt(
                    'st_wikicore_pinned',
                    res.pinnedText,
                    BEFORE_MAIN,
                    0,
                    false
                );
                stContext.setExtensionPrompt(
                    'st_wikicore_recall',
                    res.recallText,
                    IN_CHAT,
                    Number(settings.injection.depth ?? 2),
                    false
                );
            }

            this._emitStage(null, 'waiting', {
                bypassed: false,
                hitCount: res.inspection?.hits?.length || 0,
                totalTokens: res.inspection?.totalInjectionTokens || 0,
                retrieveMs: Math.round(res.inspection?.elapsedMs || 0)
            });

            return {
                bypassed: false,
                inspection: res.inspection
            };
        } catch (err) {
            console.error('[ST-WikiCore] generate_interceptor 异常降级放行:', err);
            if (!isQuiet) {
                this._emitStage(null, 'waiting', {
                    bypassed: true,
                    degraded: true,
                    error: String(err?.message || err)
                });
            }
            return { bypassed: true, error: String(err?.message || err) };
        }
    }
}
