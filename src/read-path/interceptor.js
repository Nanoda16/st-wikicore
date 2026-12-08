// 前台只读检索管线与阶梯式原文窗口裁剪拦截器（零修改原始 chat，最大化 Prompt Cache 命中）

import { AliasMatcher } from './alias-matcher.js';
import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import {
    assembleInjectionBlocks,
    estimateTokens,
    isRetrospectiveQuery,
    parseActiveCastFromState,
    renderPageForInjection,
    resolveCharacterTierConfig
} from './view-renderer.js';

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
    // 若超出硬上限，按 4 楼固定步长后移起点（仍保持阶梯稳定，不逐楼击穿缓存）
    while (windowTokens > historyCap && windowStart + 4 < totalFloors) {
        for (let j = windowStart; j < windowStart + 4 && j < totalFloors; j++) {
            windowTokens -= tokenAt[j];
        }
        windowStart += 4;
        stepShifted = true;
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
    constructor({ vaultManager, vcs, settingsStore, embeddingIndex = null, onStage = null }) {
        this.vaultManager = vaultManager;
        this.vcs = vcs;
        this.settingsStore = settingsStore;
        this.embeddingIndex = embeddingIndex;
        this.aliasMatcher = new AliasMatcher();
        this.lastInspection = null;
        this._stageListener = typeof onStage === 'function' ? onStage : null;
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

    syncAliasMatcher() {
        const main = this.vaultManager?.mainVault;
        const settings = this.settingsStore.get();
        const pagesList = main ? main.listPages() : [];
        this.aliasMatcher.rebuild(pagesList, settings?.prompts?.canonicalAliases || []);
    }

    async retrieveAndAssemble({
        queryText = '',
        recentMessages = [],
        allMessages = [],
        compiledThrough = null,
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
        this.syncAliasMatcher();

        const head = await this.vcs.getHeadCommit();
        const effCompiled = compiledThrough !== null ? compiledThrough : Number(head?.compiledThrough ?? 0);

        const windowInfo = computeSteppedWindow(allMessages, {
            compiledThrough: effCompiled,
            overlap: Number(inj.overlap ?? 4),
            historyCap: Number(inj.historyCap ?? 28000),
            takeoverWindow: Boolean(inj.takeoverWindow)
        });

        const files = head ? await this.vcs.readTreeFiles(head.tree) : {};
        const canonMd = files['wiki/_meta/canon.md'] || '';
        const stateMd = files['wiki/_meta/state.md'] || '';

        // 区分用户本轮显式提问（userQuery）与最近 2 楼辅助上下文，避免上一楼长文冲散本轮话题与点名优先级
        const userQuery = String(queryText || '').trim();
        const recentTail = (recentMessages.length ? recentMessages : allMessages.slice(-2))
            .map((m) => m?.mes || m?.content || '')
            .join('\n');
        const combinedQuery = [userQuery, recentTail].filter(Boolean).join('\n').trim();
        const retrospectiveQuery = isRetrospectiveQuery(userQuery || combinedQuery);

        const candidateMap = new Map(); // pageId -> { pageId, priorityTier, reasons, score, relPath, title, category }

        const TIER_RANK = { core: 0, major: 1, minor: 2 };
        const addCandidate = (pageId, tier, reason, score = 0) => {
            const pageMeta = main.getPage(pageId);
            if (!pageMeta?.found || pageMeta.category === '_meta') return;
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
        // - 本轮用户直接点名（userQuery 命中）排 Tier 1 最高优先；
        // - 仅在上一楼上下文中提及的排 Tier 2（不抢占本轮亲口点名角色的首位名额）。
        const directAliasHits = userQuery ? this.aliasMatcher.matchText(userQuery) : [];
        const directHitIds = new Set(directAliasHits.map((ah) => ah.pageId));
        for (const ah of directAliasHits) {
            addCandidate(ah.pageId, 1, `本轮点名(${ah.matchedTerms.join('/')})`, 1.0);
        }
        const contextAliasHits = this.aliasMatcher.matchText(combinedQuery);
        for (const ah of contextAliasHits) {
            if (!directHitIds.has(ah.pageId)) {
                addCandidate(ah.pageId, 2, `近楼别名(${ah.matchedTerms.join('/')})`, 0.9);
            }
        }
        const aliasHits = directAliasHits.length ? directAliasHits : contextAliasHits;

        // 路 2：当前在场角色（Tier 2）
        const activeCast = parseActiveCastFromState(stateMd);
        const presentSet = new Set(activeCast.map((x) => x.pageId));
        for (const actor of activeCast) {
            addCandidate(actor.pageId, 2, '当前在场', 0.85);
        }

        // 路 3：WASM 混合检索补位（Tier 3，显式排除 _meta 枢纽页；若命中人物归档页 *-archive.md，
        // 反向映射回对应人物主页面，由主页面按话题精准抽取归档中的古早条目，避免 10KB+ 归档页整页占爆预算）
        const topK = Math.max(1, Number(inj.topK ?? 4));
        if (combinedQuery) {
            const searchRes = main.search(combinedQuery, topK * 2, {
                exclude_categories: ['_meta']
            });
            for (const h of searchRes.hits || []) {
                const hitMeta = main.getPage(h.page_id);
                if (hitMeta?.found && hitMeta.category === 'archive' && String(hitMeta.rel_path || '').endsWith('-archive.md')) {
                    const parentRel = hitMeta.rel_path.replace(/-archive\.md$/, '.md');
                    const parentPage = main.listPages().find((p) => (p.relPath || p.rel_path) === parentRel);
                    if (parentPage) {
                        addCandidate(parentPage.id || parentPage.page_id, 3, `古早归档命中(BM25:${h.bm25_score.toFixed(2)})`, h.fused_score);
                    }
                    continue;
                }
                const reason = h.graph_boost > 0 && h.bm25_score === 0
                    ? `图一跳扩展(${h.graph_boost.toFixed(3)})`
                    : `混合检索(BM25:${h.bm25_score.toFixed(2)} / 图:${h.graph_boost.toFixed(3)})`;
                addCandidate(h.page_id, 3, reason, h.fused_score);
            }
        }

        // 路 3.5：可选外接远端 Embedding 语义向量补位（仅当用户在接口页绑定了远端向量模型时触发，4.5s 超时静默降级）
        let embeddingInfo = { active: false, degraded: false, hitCount: 0, model: '', dim: 0 };
        if (this.embeddingIndex?.isEnabled() && combinedQuery && head?.vaultId) {
            const vecWeight = Math.max(0.1, Number(inj.vectorWeight ?? 0.6));
            const embRes = await this.embeddingIndex.searchByQuery({
                vaultId: head.vaultId,
                filesMap: files,
                queryText: userQuery || combinedQuery,
                topK: topK * 2
            });
            embeddingInfo = {
                active: Boolean(embRes.active),
                degraded: Boolean(embRes.degraded),
                needsWarmup: Boolean(embRes.needsWarmup),
                hitCount: embRes.hits?.length || 0,
                model: embRes.model || '',
                dim: embRes.dim || 0,
                error: embRes.error || ''
            };
            for (const eh of embRes.hits || []) {
                const hitMeta = main.getPage(eh.pageId);
                if (!hitMeta?.found || hitMeta.category === '_meta') continue;
                addCandidate(eh.pageId, 3, `外接向量(${eh.similarity.toFixed(2)})`, eh.similarity * vecWeight);
            }
        }

        // 按优先级阶梯（点名 > 在场 > 混合检索/外接向量）+ 同层人物重要度（core > major > minor）排序并截取 topK
        this._emitStage(onStage, 'assemble', { candidateCount: candidateMap.size });
        const ordered = Array.from(candidateMap.values())
            .sort((a, b) => {
                if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
                if (a.charTierRank !== b.charTierRank) return a.charTierRank - b.charTierRank;
                if (b.score !== a.score) return b.score - a.score;
                return a.pageId.localeCompare(b.pageId);
            })
            .slice(0, topK);

        // 焦点人物集合：若本轮用户已直接点名特定角色，则以本轮点名对象为主（避免上一楼离场角色把无关旧事顶上高分）
        const focusNames = directAliasHits.length > 0
            ? directAliasHits.map((h) => h.canonicalTitle || h.pageId).filter(Boolean)
            : [
                ...aliasHits.map((h) => h.canonicalTitle || h.pageId),
                ...activeCast.map((a) => a.name || a.pageId)
            ].filter(Boolean);
        // 跨角色卡片事实去重集合：同时召回多位同行角色时，同一条事实只在首位角色卡片注入一次，
        // 后续角色自动把 maxFacts 名额留给自己的独有事件，避免重复消耗 Token。
        const injectedFactKeys = new Set();
        const recallBudgetTotal = Math.max(200, Number(inj.recallBudget ?? 6000));
        const recalledEntries = ordered.map((cand) => {
            const rawMd = files[cand.relPath] || '';
            const archiveRel = cand.category === 'character' && cand.relPath.endsWith('.md')
                ? cand.relPath.replace(/\.md$/, '-archive.md')
                : '';
            const archiveMd = archiveRel ? (files[archiveRel] || '') : '';
            // 本轮亲口点名角色在触发盘点/历史回溯提问时，弹性放宽单页预算（绝不低于用户已设的单页预算），防止精心捞出的历史条目被腰斩
            const isDirectFocus = directHitIds.has(cand.pageId);
            const baseCharBudget = cand.charTokenBudget || 1600;
            const tokenBudgetOverride = (cand.category === 'character' && isDirectFocus && retrospectiveQuery)
                ? Math.max(baseCharBudget, Math.min(Math.round(recallBudgetTotal * 0.7), Math.max(baseCharBudget, 4200)))
                : 0;
            const renderedText = renderPageForInjection(rawMd, {
                secretMode: inj.secretMode || 'gm',
                maxFactsPerCharacter: Number(inj.maxFactsPerCharacter ?? 8),
                characterTiers: inj.characterTiers,
                isPresentInScene: presentSet.has(cand.pageId),
                userQuery,
                factQuery: combinedQuery,
                focusNames,
                archiveMarkdown: archiveMd,
                excludeFactKeys: injectedFactKeys,
                tokenBudgetOverride
            });
            const charBudgetTruncated = renderedText.endsWith('…（已按预算截断）');
            return {
                ...cand,
                charTokenBudget: tokenBudgetOverride || cand.charTokenBudget,
                charBudgetTruncated,
                renderedText
            };
        });

        // 路 4：未了之事通道——未回收的伏笔/约定优先按相关性捎带注入（不占 topK 页数名额）
        const fsMd = files['wiki/_meta/foreshadowing.md'] || '';
        if (fsMd) {
            try {
                const fsPage = parsePageMarkdown(fsMd);
                const openSec = fsPage.sections.find((s) => s.heading === '未回收伏笔');
                const openLoops = openSec ? parseSectionBullets(openSec.content || '') : [];
                if (openLoops.length) {
                    const relevant = openLoops.filter((l) => focusNames.some((n) => l.includes(n)));
                    const pickedLoops = (relevant.length ? relevant : openLoops.slice(-2)).slice(0, 4);
                    if (pickedLoops.length) {
                        recalledEntries.push({
                            pageId: '__open_loops__',
                            relPath: 'wiki/_meta/foreshadowing.md',
                            title: '未了之事',
                            category: '_meta',
                            priorityTier: 2,
                            reasons: ['未回收伏笔/约定'],
                            score: 0,
                            renderedText: `### 未了之事（尚未回收的伏笔与约定）\n${pickedLoops.map((l) => `- ${l}`).join('\n')}`
                        });
                    }
                }
            } catch { /* 伏笔页解析失败不阻断注入 */ }
        }

        const assembled = assembleInjectionBlocks({
            canonMarkdown: canonMd,
            stateMarkdown: stateMd,
            recalledEntries,
            injectionSettings: inj
        });

        const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

        const inspection = {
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
                stepShifted: windowInfo.stepShifted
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

            // 兼容已 /hide 隐藏楼层：若宿主在传入 interceptor 前已经预过滤掉了 is_system 隐藏楼，
            // 自动扣减已隐藏楼数，避免 computeSteppedWindow 对未隐藏的近期原文二次误切。
            let effectiveCompiledThrough = null;
            if (Array.isArray(stContext?.chat) && stContext.chat.length > chat.length) {
                const hiddenInHost = stContext.chat.reduce((acc, m) => acc + (m?.is_system ? 1 : 0), 0);
                if (hiddenInHost > 0 && stContext.chat.length - hiddenInHost <= chat.length + 1) {
                    const head = await this.vcs.getHeadCommit();
                    const rawCompiled = Number(head?.compiledThrough ?? 0);
                    effectiveCompiledThrough = Math.max(0, rawCompiled - hiddenInHost);
                }
            }

            const res = await this.retrieveAndAssemble({
                queryText,
                recentMessages: chat.slice(-2),
                allMessages: chat,
                compiledThrough: effectiveCompiledThrough
            });

            this.lastInspection = res.inspection;

            // 阶梯式裁剪本次传给生成管线的 chat 副本（注意：ST 的 interceptor 传入的是临时数组，严禁改写 ST 全局 context.chat）
            if (settings.injection.takeoverWindow && res.windowInfo.trimmedCount > 0) {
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
