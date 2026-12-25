// 独立版本库维护任务与宿主楼层隐藏协调模块（从 CompileJobQueue 剥离的低频维护过程）：
// 包含自动/手动隐藏与回滚恢复、独立预算归档、旧归档合并、整卷归档（含宏观待办审计）与人物画像综合刷新。

import { resolveAutoHideKeepFloors } from '../config/defaults.js';
import {
    applyAutoHideInHost,
    applyUnhideRangesInHost,
    createFloorSpace,
    extractRangesFrom,
    formatAutoHideRanges
} from '../engine/floors.js';
import {
    applyAuditToLedgerFiles,
    inspectLedger,
    loadOrBootstrapLedger
} from '../engine/loop-ledger.js';
import { commitVaultTransaction, formatMergeConflicts } from './vault-transaction.js';
import { isPageLocked, parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { chatCompletion } from './api-client.js';
import {
    applyTimelineOrganizationToPage,
    buildArcLoopAuditMessages,
    buildTimelineOrganizeMessages,
    chunkTimelineEvents,
    compileArcGroup,
    extractTimelineAnnotationsFromLines,
    parseArcLoopAuditResult,
    parseTimelineOrganizeResult,
    planArcGroups,
    syncTimelineAnnotationsToCharacters
} from './arc-compiler.js';
import {
    compactVaultFiles,
    listLegacyArchivePaths,
    mergeArchivesIntoMainPages
} from './compactor.js';
import {
    listSynthesisCandidates,
    synthesizeCharacterProfile
} from './profile-synthesizer.js';

/**
 * 统一独占事务执行门面：
 * - 排他锁：默认禁止与后台编译或其他维护任务并发踩踏同一 HEAD（仅允许内部自动钩子传 allowNested=true 复用外层锁）；
 * - 取消信号：自动挂接 AbortController 并透传 signal；
 * - 切聊护栏：捕获入场时的 (vaultId, chatId)，落盘前由 isStillSameContext() 校验，绝不跨聊串库。
 */
export async function runExclusiveVaultTask(queue, initialLabel, { allowNested = false } = {}, fn) {
    if (!allowNested && (queue.isRunning || queue.vcs?.isWriting?.())) {
        throw new Error('当前有编译或维护任务正在执行，请等待完成后再试');
    }
    const targetVaultId = queue.vcs?.activeVaultId || null;
    const targetChatId = typeof queue._getCurrentChatId === 'function' ? queue._getCurrentChatId() : '';
    const isStillSameContext = () => queue._isSameChatAndVault(targetVaultId, targetChatId);

    const prevRunning = queue.isRunning;
    const prevAbort = queue._abortController;
    const localAbort = new AbortController();
    queue.isRunning = true;
    queue._abortController = localAbort;
    queue.activeTaskLabel = initialLabel;
    queue.activeTaskProgress = 1;
    queue._emit('state');
    try {
        return await fn({
            signal: localAbort.signal,
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
    } finally {
        queue._abortController = prevAbort || null;
        queue.isRunning = allowNested ? prevRunning : false;
        queue.activeTaskLabel = '';
        queue.activeTaskProgress = 0;
        queue._emit('state');
    }
}

/** 统一维护任务提交与后置同步辅助：复用 commitVaultTransaction 保证切聊防串库与后置钩子一致。 */
async function commitMaintenanceChanges(queue, {
    baseHead,
    baseFiles = null,
    nextFiles,
    reconcileLedger = null,
    commitMeta = {},
    label = '',
    eventName = '',
    targetVaultId = null,
    targetChatId = '',
    isStillSameContext
}) {
    const checkCtx = typeof isStillSameContext === 'function'
        ? isStillSameContext
        : () => queue._isSameChatAndVault(targetVaultId || baseHead?.vaultId, targetChatId || baseHead?.chatId || '');
    const tx = await commitVaultTransaction({
        vcs: queue.vcs,
        baseHead,
        baseFiles,
        nextFiles,
        isContextValid: checkCtx,
        reconcileLedger,
        onMergeConflict: 'abort',
        commitMeta: {
            vaultId: baseHead.vaultId,
            parentId: baseHead.commitId,
            chatId: targetChatId || baseHead.chatId || '',
            activate: true,
            ...commitMeta
        },
        afterCommit: {
            onPersisted: async (commit) => {
                if (typeof queue._onCommitPersisted === 'function') {
                    await queue._onCommitPersisted(commit);
                }
            },
            syncEmbeddings: (vaultId, committedFiles) => {
                queue._syncEmbeddingsBackground(vaultId, committedFiles, label);
            },
            onEvent: () => {
                if (eventName) queue._emit(eventName);
            }
        }
    });
    if (tx.conflicted) {
        queue._pushLog(`[${label}] 提交因写入冲突中止：${formatMergeConflicts(tx.conflicts)}`);
        return { committed: false, conflicted: true, conflicts: tx.conflicts };
    }
    return tx;
}

// ==================== 1. 宿主楼层自动隐藏与回滚恢复协调 ====================

export async function executeAutoHideAfterCompile(queue, commit, label = '', { targetVaultId = null, targetChatId = '' } = {}) {
    const settings = queue.settingsStore.get();
    if (settings?.runner?.autoHideCompiledFloors === false) return null;
    if (!queue._isSameChatAndVault(targetVaultId || commit?.vaultId, targetChatId || commit?.chatId || '')) {
        return null;
    }
    const compiledThrough = Number(commit?.compiledThrough ?? 0);
    if (compiledThrough <= 0) return null;
    const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
    if (!stContext || !Array.isArray(stContext.chat)) return null;
    const keepFloors = resolveAutoHideKeepFloors(settings);
    const floorOffset = Number(commit?.floorOffset || 0);
    try {
        const res = await applyAutoHideInHost(stContext, { compiledThrough, overlap: keepFloors, floorOffset });
        if (res.ok && res.hiddenCount > 0) {
            if (commit?.commitId) {
                await queue.vcs.recordHiddenRanges(commit.commitId, res.ranges);
            }
            const rangeText = formatAutoHideRanges(res.ranges);
            const prefix = label ? `[${label}] ` : '';
            queue._pushLog(`${prefix}已自动隐藏 ${res.hiddenCount} 楼（酒馆 ${rangeText}，保留最近 ${keepFloors} 楼不隐藏）`);
        }
        return { ...res, keepFloors, overlap: keepFloors };
    } catch (err) {
        queue._pushLog(`自动隐藏已编译楼层跳过：${err?.message || err}`);
        return null;
    }
}

export async function executeHideCompiledFloorsNow(queue) {
    const head = await queue.vcs.getHeadCommit();
    const compiledThrough = Number(head?.compiledThrough ?? 0);
    if (compiledThrough <= 0) {
        return { ok: false, hiddenCount: 0, ranges: [], reason: '尚无已编译楼层' };
    }
    const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
    if (!stContext || !Array.isArray(stContext.chat)) {
        return { ok: false, hiddenCount: 0, ranges: [], reason: '未检测到酒馆聊天上下文' };
    }
    const keepFloors = resolveAutoHideKeepFloors(queue.settingsStore.get());
    const floorOffset = Number(head?.floorOffset || 0);
    const res = await applyAutoHideInHost(stContext, { compiledThrough, overlap: keepFloors, floorOffset });
    if (res.ok && res.hiddenCount > 0) {
        await queue.vcs.recordHiddenRanges(head.commitId, res.ranges);
        queue._pushLog(`手动隐藏已编译楼层：共 ${res.hiddenCount} 楼（酒馆 ${formatAutoHideRanges(res.ranges)}，保留最近 ${keepFloors} 楼不隐藏）`);
    }
    return { ...res, keepFloors, overlap: keepFloors };
}

export async function executeUnhideAfterRollback(queue, targetCommit) {
    if (!targetCommit?.vaultId) return { ok: true, unhiddenCount: 0, ranges: [] };
    const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
    if (!stContext || !Array.isArray(stContext.chat)) return { ok: false, unhiddenCount: 0, ranges: [] };
    const pluginHidden = await queue.vcs.getVaultHiddenRanges(targetCommit.vaultId);
    if (!pluginHidden.length) return { ok: true, unhiddenCount: 0, ranges: [] };
    const keepFloors = resolveAutoHideKeepFloors(queue.settingsStore.get());
    const fs = createFloorSpace(targetCommit.floorOffset || 0);
    const localThrough = fs.wikiFloorToLocalFloor(Number(targetCommit.compiledThrough || 0));
    const keepHiddenBeforeIdx = Math.max(0, localThrough - keepFloors);
    const deltaRanges = extractRangesFrom(pluginHidden, keepHiddenBeforeIdx);
    if (!deltaRanges.length) return { ok: true, unhiddenCount: 0, ranges: [] };
    const res = await applyUnhideRangesInHost(stContext, deltaRanges);
    if (res.ok && res.unhiddenCount > 0) {
        await queue.vcs.removeVaultHiddenRanges(targetCommit.vaultId, res.ranges);
        queue._pushLog(`回滚联动：已自动恢复 ${res.unhiddenCount} 楼原文显示（酒馆 ${formatAutoHideRanges(res.ranges)}）`);
    }
    return res;
}

export async function executeUnhideAllByWikicore(queue) {
    const vaultId = queue.vcs.activeVaultId;
    if (!vaultId) return { ok: false, unhiddenCount: 0, ranges: [], reason: '当前聊天未绑定记忆库' };
    const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
    if (!stContext || !Array.isArray(stContext.chat)) {
        return { ok: false, unhiddenCount: 0, ranges: [], reason: '未检测到酒馆聊天上下文' };
    }
    const pluginHidden = await queue.vcs.getVaultHiddenRanges(vaultId);
    if (!pluginHidden.length) {
        return { ok: true, unhiddenCount: 0, ranges: [], reason: '本插件尚未隐藏过当前聊天的楼层' };
    }
    const res = await applyUnhideRangesInHost(stContext, pluginHidden);
    await queue.vcs.clearVaultHiddenRanges(vaultId);
    if (res.ok && res.unhiddenCount > 0) {
        queue._pushLog(`已恢复本插件隐藏的全部 ${res.unhiddenCount} 楼（酒馆 ${formatAutoHideRanges(res.ranges)}）`);
    }
    return res;
}

// ==================== 2. 预算归档与旧归档页合并 ====================

export async function executeCompactionPass(queue, { budgets = {}, allowNested = false } = {}) {
    return await runExclusiveVaultTask(queue, '预算归档整理', { allowNested }, async ({ targetVaultId, targetChatId, isStillSameContext }) => {
        const head = await queue.vcs.getHeadCommit();
        if (!head) return { report: [], commit: null };
        const files = await queue.vcs.readTreeFiles(head.tree);
        const { files: nextFiles, report } = compactVaultFiles(files, budgets);
        if (!report.length) {
            queue._pushLog('预算整理：没有页面超预算，未做任何变更');
            return { report, commit: null };
        }
        const tx = await commitMaintenanceChanges(queue, {
            baseHead: head,
            nextFiles,
            commitMeta: {
                floorRange: [0, Number(head.compiledThrough || 0)],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'compaction',
                summary: `预算整理：${report.map((r) => `${r.title} 搬归档 ${r.moved} 条`).join('；').slice(0, 64)}`
            },
            label: '预算整理',
            eventName: 'compaction-done',
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
        if (tx.conflicted) return { ...tx, report: [], commit: null };
        if (tx.switchedContext) {
            queue._pushLog('预算整理取消：检测到聊天已切换，跳过落盘以防串库');
            return { report: [], commit: null, switchedContext: true };
        }
        queue._pushLog(`预算整理完成：${report.length} 页已整理（无损搬家，可单独回滚此 commit）`);
        return { report, commit: tx.commit };
    });
}

export async function inspectLegacyArchiveStatus(queue) {
    const head = await queue.vcs.getHeadCommit();
    if (!head) return { count: 0, paths: [] };
    const files = await queue.vcs.readTreeFiles(head.tree);
    const paths = listLegacyArchivePaths(files);
    return { count: paths.length, paths };
}

export async function executeMergeArchivesPass(queue, { allowNested = false } = {}) {
    return await runExclusiveVaultTask(queue, '合并旧归档页', { allowNested }, async ({ targetVaultId, targetChatId, isStillSameContext }) => {
        const head = await queue.vcs.getHeadCommit();
        if (!head) return { report: [], commit: null };
        const files = await queue.vcs.readTreeFiles(head.tree);
        const { files: nextFiles, report } = mergeArchivesIntoMainPages(files);
        if (!report.length) {
            queue._pushLog('归档合并：当前没有可合并的旧版归档页');
            return { report, commit: null };
        }
        const totalRestored = report.reduce((acc, r) => acc + r.restored, 0);
        const tx = await commitMaintenanceChanges(queue, {
            baseHead: head,
            nextFiles,
            commitMeta: {
                floorRange: head.floorRange || [0, Number(head.compiledThrough || 0)],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'merge-archive',
                summary: `合并旧归档页回主页：${report.length} 名角色（恢复 ${totalRestored} 条）`
            },
            label: '归档合并',
            eventName: 'compaction-done',
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
        if (tx.conflicted) return { ...tx, report: [], commit: null };
        if (tx.switchedContext) {
            queue._pushLog('归档合并取消：检测到聊天已切换，跳过落盘以防串库');
            return { report: [], commit: null, switchedContext: true };
        }
        queue._pushLog(`已将 ${report.length} 个旧归档页无损合回人物主页（共 ${totalRestored} 条，可在时光机回滚）`);
        return { report, commit: tx.commit };
    });
}

// ==================== 3. 整卷归档与宏观待办审计 ====================

export async function inspectArcStatus(queue, { episodesPerArc = null } = {}) {
    const head = await queue.vcs.getHeadCommit();
    if (!head) return { totalEpisodes: 0, archivedCount: 0, readyGroups: [], pendingEpisodes: [] };
    const settings = queue.settingsStore.get();
    const perArc = Math.max(2, Number(episodesPerArc ?? settings?.runner?.arcRemindEpisodes ?? 8));
    const files = await queue.vcs.readTreeFiles(head.tree);
    const plan = planArcGroups(files, { episodesPerArc: perArc });
    return { ...plan, episodesPerArc: perArc };
}

export async function executeArcCompilationPass(queue, { episodesPerArc = null, allowNested = false } = {}) {
    const head = await queue.vcs.getHeadCommit();
    if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
    const settings = queue.settingsStore.get();
    const perArc = Math.max(2, Number(episodesPerArc ?? settings?.runner?.arcRemindEpisodes ?? 8));
    const files = await queue.vcs.readTreeFiles(head.tree);
    const plan = planArcGroups(files, { episodesPerArc: perArc });
    if (!plan.readyGroups.length) {
        const msg = plan.totalEpisodes === 0
            ? '整卷归档：还没有幕摘要，先跑几批编译再来结卷'
            : `整卷归档：未归档 ${plan.pendingEpisodes.length} 幕，未满一卷（${perArc} 幕），再攒攒`;
        queue._pushLog(msg);
        return { report: [], commit: null, plan };
    }
    if (!(await queue.settingsStore.hasConfiguredApi())) {
        throw new Error('整卷归档需要副模型 API，请先在 API 页签配好再结卷');
    }
    const extractProfile = queue.settingsStore.getProfileForTask('polish') || queue.settingsStore.getProfileForTask('extract');
    const apiKey = await queue.settingsStore.getApiKey(extractProfile?.id);
    const nextFiles = { ...files };
    const report = [];

    return await runExclusiveVaultTask(queue, `整卷归档 (0/${plan.readyGroups.length})`, { allowNested }, async ({ signal, targetVaultId, targetChatId, isStillSameContext }) => {
        for (let gi = 0; gi < plan.readyGroups.length; gi++) {
            if (signal.aborted) throw new Error('整卷归档已取消');
            if (!isStillSameContext()) {
                queue._pushLog('[整卷归档] 检测到聊天已切换，中止归档以防串库');
                return { report: [], commit: null, plan, switchedContext: true };
            }
            const group = plan.readyGroups[gi];
            queue.activeTaskLabel = `整卷归档 (${gi + 1}/${plan.readyGroups.length}) · F${group.startFloor}–F${group.endFloor}`;
            queue.activeTaskProgress = Math.round(((gi + 0.5) / plan.readyGroups.length) * 100);
            queue._pushLog(`[整卷归档] 正在提炼 F${group.startFloor}–F${group.endFloor}（${group.episodes.length} 幕）…`);
            const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
            const built = await compileArcGroup({
                group,
                settings,
                stContext,
                callModel: async ({ messages }) => chatCompletion({
                    profile: extractProfile,
                    apiKey,
                    messages,
                    responseFormatJson: false,
                    connectionMode: settings.api.connectionMode,
                    stContext,
                    useStProxy: settings.api.useStProxy,
                    fetchImpl: queue.fetchImpl,
                    signal
                })
            });
            nextFiles[built.relPath] = built.markdown;
            report.push({ relPath: built.relPath, startFloor: group.startFloor, endFloor: group.endFloor, episodes: group.episodes.length, summary: built.summary });
            queue.activeTaskProgress = Math.round(((gi + 1) / plan.readyGroups.length) * 100);
            queue._pushLog(`[整卷归档] F${group.startFloor}–F${group.endFloor} 已生成`);
        }

        // 搭车整卷归档做一次低频宏观待办清理：对照本卷摘要批量核销或作废翻篇旧账，损坏账本自动保护且异常绝不阻断结卷
        let arcCleanedLoops = 0;
        if (!signal.aborted && isStillSameContext()) {
            try {
                const ledgerState = inspectLedger(nextFiles['wiki/_meta/loops.json']);
                if (ledgerState.status === 'corrupt') {
                    queue._pushLog('[整卷归档] 待办账本损坏，跳过宏观待办审计以保护原文件');
                } else {
                    const ledger = ledgerState.status === 'valid' ? ledgerState.ledger : loadOrBootstrapLedger(nextFiles);
                    const pendingLoops = (ledger.items || []).filter((x) => x.status === 'open' || x.status === 'progressed' || x.status === 'dormant');
                    if (pendingLoops.length > 0) {
                        const combinedSummary = report.map((r) => `【F${r.startFloor}–F${r.endFloor}】\n${r.summary || ''}`).join('\n\n');
                        const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
                        const auditMsgs = buildArcLoopAuditMessages({
                            arcSummary: combinedSummary,
                            arcRange: [report[0].startFloor, report[report.length - 1].endFloor],
                            openLoops: pendingLoops,
                            settings,
                            stContext
                        });
                        const rawAudit = await chatCompletion({
                            profile: extractProfile,
                            apiKey,
                            messages: auditMsgs,
                            responseFormatJson: true,
                            connectionMode: settings.api.connectionMode,
                            stContext,
                            useStProxy: settings.api.useStProxy,
                            fetchImpl: queue.fetchImpl,
                            signal
                        });
                        const auditDecisions = parseArcLoopAuditResult(rawAudit);
                        if (auditDecisions.length > 0) {
                            const auditRes = applyAuditToLedgerFiles(nextFiles, auditDecisions, {
                                floorRange: [report[0].startFloor, report[report.length - 1].endFloor],
                                allowBootstrap: true,
                                onCorrupt: 'preserve'
                            });
                            const applied = auditRes.result?.applied || [];
                            arcCleanedLoops = applied.filter((x) => x.action === 'resolved' || x.action === 'expired').length;
                            if (auditRes.changed) {
                                queue._pushLog(`[整卷归档] 宏观待办审计完成：清理 ${arcCleanedLoops} 条已完结/作废旧项`);
                            }
                        }
                    }
                }
            } catch (auditErr) {
                queue._pushLog(`[整卷归档] 宏观待办审计跳过（不影响结卷）：${auditErr?.message || auditErr}`);
            }
        }

        const tx = await commitMaintenanceChanges(queue, {
            baseHead: head,
            nextFiles,
            commitMeta: {
                floorRange: [report[0].startFloor, report[report.length - 1].endFloor],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'arc',
                summary: `整卷归档：${report.map((r) => `F${r.startFloor}–F${r.endFloor}`).join('、')}${arcCleanedLoops ? `（清理 ${arcCleanedLoops} 条旧待办）` : ''}`
            },
            label: '整卷归档',
            eventName: 'arc-done',
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
        if (tx.conflicted) return { ...tx, report: [], commit: null, plan };
        if (tx.switchedContext) {
            queue._pushLog('[整卷归档] 落盘前检测到聊天已切换，跳过提交以防串库');
            return { report: [], commit: null, plan, switchedContext: true };
        }
        queue._pushLog(`整卷归档完成：${report.length} 卷已落库（可去时光机单独回滚此笔）`);
        return { report, commit: tx.commit, plan };
    });
}

// ==================== 4. 人物画像综合刷新 ====================

export async function inspectProfileSynthesisStatus(queue, { minFacts = 4 } = {}) {
    const head = await queue.vcs.getHeadCommit();
    if (!head) return { candidates: [], staleCount: 0, totalCandidates: 0 };
    const files = await queue.vcs.readTreeFiles(head.tree);
    const candidates = listSynthesisCandidates(files, { minFacts, onlyStale: false, maxCharacters: 0 });
    const staleCount = candidates.filter((c) => c.isStale).length;
    return { candidates, staleCount, totalCandidates: candidates.length };
}

// One active portrait pass across all entry points; never enqueue an unbounded backlog.
const portraitGates = new WeakMap();
export async function executeProfileSynthesisPass(queue, options = {}) {
    let gate = portraitGates.get(queue);
    if (!gate) portraitGates.set(queue, gate = { busy: false, nextAt: 0, blockedUntil: 0 });
    if (gate.busy) throw new Error('已有画像刷新进行中，请等待完成，未重复排队');
    if (Date.now() < gate.blockedUntil) throw new Error('画像接口限流冷却中，请稍后重试');
    gate.busy = true;
    try { return await runPortraitPass(queue, gate, options); }
    finally { gate.busy = false; }
}
async function runPortraitPass(queue, gate, {
    relPaths = null,
    minFacts = 4,
    maxCharacters = 15,
    onlyStale = false,
    callModelOverride = null,
    onProgress = null,
    allowNested = false
} = {}) {
    const originVault = queue.vcs.activeVaultId || null;
    const originChat = queue._getCurrentChatId?.() || '';
    const same = () => queue._isSameChatAndVault(originVault, originChat);
    const head = await queue.vcs.getHeadCommit();
    if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
    const settings = queue.settingsStore.get();
    const files = await queue.vcs.readTreeFiles(head.tree);

    let targetPaths;
    if (Array.isArray(relPaths)) {
        targetPaths = [...new Set(relPaths)].filter((p) => typeof p === 'string' && p.startsWith('wiki/characters/') && !p.endsWith('-archive.md') && typeof files[p] === 'string' && !isPageLocked(parsePageMarkdown(files[p])));
    } else {
        const cands = listSynthesisCandidates(files, { minFacts, onlyStale, maxCharacters });
        targetPaths = cands.map((c) => c.relPath);
    }
    if (targetPaths.length > 15) throw new Error('每批最多刷新 15 人，请分批选择');
    if (!targetPaths.length) {
        queue._pushLog('人物画像刷新：没有需要刷新的活跃人物页');
        return { report: [], commit: null };
    }

    const needDefaultModel = !callModelOverride;
    let profile = null;
    let apiKey = '';
    if (needDefaultModel) {
        if (!(await queue.settingsStore.hasConfiguredApi())) {
            throw new Error('人物画像综合刷新需要副模型 API，请先在 API 页签配好再运行');
        }
        profile = queue.settingsStore.getProfileForTask('polish') || queue.settingsStore.getProfileForTask('extract');
        apiKey = await queue.settingsStore.getApiKey(profile?.id);
    }

    if (!same()) return { report: [], commit: null, switchedContext: true };
    const failures = [];
    const nextFiles = { ...files };
    const report = [];

    return await runExclusiveVaultTask(queue, `人物画像刷新 (0/${targetPaths.length})`, { allowNested }, async ({ signal, targetVaultId, targetChatId, isStillSameContext }) => {
        const callModel = callModelOverride || (async ({ messages }) => chatCompletion({
            profile: { ...profile, retries: 0 },
            apiKey,
            messages,
            responseFormatJson: true,
            connectionMode: settings.api.connectionMode,
            stContext: queue.stContextProvider ? queue.stContextProvider() : null,
            useStProxy: settings.api.useStProxy,
            fetchImpl: queue.fetchImpl,
            signal
        }));

        for (let i = 0; i < targetPaths.length; i++) {
            if (signal.aborted) throw new Error('人物画像刷新已取消');
            if (!isStillSameContext()) {
                queue._pushLog('[画像综合] 检测到聊天已切换，中止刷新以防串库');
                return { report: [], commit: null, switchedContext: true };
            }
            const rp = targetPaths[i];
            const shortName = rp.split('/').pop().replace(/\.md$/, '');
            queue.activeTaskLabel = `人物画像刷新 (${i + 1}/${targetPaths.length}) · ${shortName}`;
            queue.activeTaskProgress = Math.round(((i + 0.5) / targetPaths.length) * 100);
            if (typeof onProgress === 'function') {
                try { onProgress({ index: i, total: targetPaths.length, relPath: rp }); } catch { /* ignore */ }
            }
            queue._pushLog(`[画像综合] (${i + 1}/${targetPaths.length}) 正在综合整理 ${shortName} …`);
            const wait = gate.nextAt - Date.now();
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
            if (signal.aborted) throw new Error('人物画像刷新已取消');
            if (!same()) return { report: [], commit: null, switchedContext: true };
            gate.nextAt = Date.now() + 2000;
            let res;
            try { res = await synthesizeCharacterProfile({
                relPath: rp,
                files: nextFiles,
                settings,
                stContext: queue.stContextProvider ? queue.stContextProvider() : null,
                callModel
            }); } catch (err) {
                if (signal.aborted) throw err;
                const reason = String(err?.message || err).slice(0, 200);
                failures.push({ relPath: rp, reason });
                queue._pushLog(`[画像综合] ${shortName} 刷新失败：${reason}`);
                if (err?.status === 429 || /429|rate.limit|too many requests|限流/i.test(reason)) {
                    gate.blockedUntil = Date.now() + 60000;
                    queue._pushLog('[画像综合] 服务限流，本批剩余角色未请求，至少 60 秒后可手动重试');
                    break;
                }
                continue;
            }
            if (signal.aborted) throw new Error('人物画像刷新已取消');
            if (!same()) return { report: [], commit: null, switchedContext: true };
            if (!res.skippedLocked) {
                nextFiles[rp] = res.markdown;
                report.push({
                    relPath: rp,
                    title: res.title,
                    maxFloor: res.maxFloor,
                    updatedSections: res.updatedSections,
                    promisesCount: res.synth.open_promises.length,
                    relationsCount: res.synth.relations.length
                });
                queue.activeTaskProgress = Math.round(((i + 1) / targetPaths.length) * 100);
                queue._pushLog(`[画像综合] ${res.title} 已刷新（${res.updatedSections.join('/')}，未兑现约定 ${res.synth.open_promises.length} 条）`);
            } else {
                queue._pushLog(`[画像综合] 跳过已锁定整页：${res.title}`);
            }
        }

        if (!report.length) {
            return { report, failures, cooldownUntil: gate.blockedUntil, unattempted: Math.max(0, targetPaths.length - report.length - failures.length), commit: null };
        }
        // 保留既有置顶与休眠标记，防止画像模型简化文本时静默取消置顶或唤醒休眠约定；原账本损坏时自动保护
        const tx = await commitMaintenanceChanges(queue, {
            baseHead: head,
            baseFiles: files,
            nextFiles,
            reconcileLedger: {
                enabled: true,
                removedPromiseMode: 'resolve',
                currentFloor: Number(head.compiledThrough || 0),
                preserveExistingFlags: true,
                onCorrupt: 'preserve'
            },
            commitMeta: {
                floorRange: head.floorRange || [0, Number(head.compiledThrough || 0)],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'profile-sync',
                summary: `人物画像综合刷新：${report.map((r) => r.title).slice(0, 5).join('、')}${report.length > 5 ? ` 等 ${report.length} 人` : ''}`
            },
            label: '画像刷新',
            eventName: 'profile-sync-done',
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
        if (tx.conflicted) return { ...tx, report: [], commit: null };
        if (tx.switchedContext) {
            queue._pushLog('[画像综合] 落盘前检测到聊天已切换，跳过提交以防串库');
            return { report: [], commit: null, switchedContext: true };
        }
        queue._pushLog(`人物画像综合刷新完成：共更新 ${report.length} 名角色（独立提交，可在时光机回滚）`);
        return { report, failures, cooldownUntil: gate.blockedUntil, unattempted: Math.max(0, targetPaths.length - report.length - failures.length), commit: tx.commit };
    });
}

// ==================== 5. 编年史时间线智能梳理（回忆分区 + 同步平行视角整合） ====================

const TIMELINE_PATH = 'wiki/_meta/timeline.md';

export async function executeTimelineOrganizePass(queue, {
    allowNested = false,
    mode = 'recent', // 'recent'（最近 120 条）| 'all'（全量按 chunkSize 分批梳理）
    chunkSize = 60,
    minEvents = 4,
    minNewFloors = 0,
    callModelOverride = null
} = {}) {
    const head = await queue.vcs.getHeadCommit();
    if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
    const files = await queue.vcs.readTreeFiles(head.tree);
    const tlMd = files[TIMELINE_PATH] || '';
    if (!tlMd.trim()) {
        queue._pushLog('时间线梳理：尚无事件年表记录，跳过');
        return { changed: false, commit: null };
    }
    const parsed = parsePageMarkdown(tlMd);
    const fbSec = parsed.sections.find((s) => s.heading === '过往回忆与前史补完');
    const evSec = parsed.sections.find((s) => s.heading === '事件年表');
    const oldFlashbacks = fbSec ? parseSectionBullets(fbSec.content || '') : [];
    const oldEvents = evSec ? parseSectionBullets(evSec.content || '') : [];
    const evCount = oldEvents.length;
    const compiledThrough = Number(head.compiledThrough || 0);
    const lastOrgThrough = Number(parsed.frontmatter?.timeline_organized_through || 0);
    if (evCount < minEvents) {
        queue._pushLog(`时间线梳理：事件年表仅 ${evCount} 条，未达梳理门槛（${minEvents} 条）`);
        return { changed: false, commit: null };
    }
    if (minNewFloors > 0 && compiledThrough - lastOrgThrough < minNewFloors) {
        return { changed: false, commit: null, skippedInterval: true };
    }

    const settings = queue.settingsStore.get();
    let profile = null;
    let apiKey = '';
    if (!callModelOverride) {
        if (!(await queue.settingsStore.hasConfiguredApi())) {
            throw new Error('时间线梳理需要副模型 API，请先在 API 页签配好再运行');
        }
        profile = queue.settingsStore.getProfileForTask('polish') || queue.settingsStore.getProfileForTask('extract');
        apiKey = await queue.settingsStore.getApiKey(profile?.id);
    }

    const useAllMode = mode === 'all';
    const safeChunkSize = Math.max(20, Math.floor(Number(chunkSize) || 60));
    const targetEvents = useAllMode ? oldEvents : oldEvents.slice(-120);
    const chunks = chunkTimelineEvents(targetEvents, safeChunkSize);
    const taskPrefix = useAllMode ? '时间线全量梳理' : '时间线梳理';
    const taskTitle = chunks.length > 1 ? `${taskPrefix} (0/${chunks.length})` : taskPrefix;

    return await runExclusiveVaultTask(queue, taskTitle, { allowNested }, async ({ signal, targetVaultId, targetChatId, isStillSameContext }) => {
        const invokeModel = async (messages) => (
            callModelOverride
                ? await callModelOverride({ messages, signal })
                : await chatCompletion({
                    profile,
                    apiKey,
                    messages,
                    responseFormatJson: true,
                    connectionMode: settings.api.connectionMode,
                    stContext: queue.stContextProvider ? queue.stContextProvider() : null,
                    useStProxy: settings.api.useStProxy,
                    fetchImpl: queue.fetchImpl,
                    signal
                })
        );

        let organizedCombined = null;
        let collectedAnnotations = [];
        if (chunks.length === 1) {
            const seg = chunks[0];
            queue.activeTaskProgress = 35;
            queue._pushLog(`[${taskPrefix}] 正在标注 ${seg.length} 条事件（识别过往回忆与同步平行视角）…`);
            const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
            const messages = buildTimelineOrganizeMessages({
                timelineMarkdown: tlMd,
                eventLines: seg,
                flashbackLines: oldFlashbacks,
                chunkIndex: 0,
                chunkTotal: 1,
                settings,
                stContext
            });
            const rawText = await invokeModel(messages);
            if (!isStillSameContext()) {
                queue._pushLog(`[${taskPrefix}] 落盘前检测到聊天已切换，跳过提交以防串库`);
                return { changed: false, commit: null, switchedContext: true };
            }
            organizedCombined = parseTimelineOrganizeResult(rawText, seg);
            if (!organizedCombined) {
                queue._pushLog(`[${taskPrefix}] 模型返回未能解析出有效 JSON 指令，已安全跳过`);
                return { changed: false, commit: null };
            }
            collectedAnnotations = Array.isArray(organizedCombined.annotations)
                ? organizedCombined.annotations
                : extractTimelineAnnotationsFromLines(organizedCombined.flashbacks, organizedCombined.events);
        } else {
            // 多批模式（覆盖全量梳理与 >chunkSize 条的近期梳理）：逐批轻量索引标注并单批防缩水校验，某批异常时原样保留该批不丢记录
            const collectedFlashbacks = [...oldFlashbacks];
            const collectedEvents = [];
            let successChunks = 0;
            for (let ci = 0; ci < chunks.length; ci++) {
                if (signal.aborted) throw new Error(`${taskPrefix}已取消`);
                if (!isStillSameContext()) {
                    queue._pushLog(`[${taskPrefix}] 检测到聊天已切换，中止整理以防串库`);
                    return { changed: false, commit: null, switchedContext: true };
                }
                const seg = chunks[ci];
                queue.activeTaskLabel = `${taskPrefix} (${ci + 1}/${chunks.length})`;
                queue.activeTaskProgress = Math.round(((ci + 0.5) / chunks.length) * 100);
                queue._pushLog(`[${taskPrefix}] (${ci + 1}/${chunks.length}) 正在标注 ${seg.length} 条事件…`);
                try {
                    const stContext = queue.stContextProvider ? queue.stContextProvider() : null;
                    const messages = buildTimelineOrganizeMessages({
                        timelineMarkdown: tlMd,
                        eventLines: seg,
                        flashbackLines: collectedFlashbacks,
                        chunkIndex: ci,
                        chunkTotal: chunks.length,
                        settings,
                        stContext
                    });
                    const rawText = await invokeModel(messages);
                    const parsedChunk = parseTimelineOrganizeResult(rawText, seg);
                    const outCount = (parsedChunk?.flashbacks?.length || 0) + (parsedChunk?.events?.length || 0);
                    if (!parsedChunk || (seg.length >= 6 && outCount < Math.floor(seg.length * 0.5))) {
                        queue._pushLog(`[${taskPrefix}] 第 ${ci + 1}/${chunks.length} 批返回异常或缩水过多（输入 ${seg.length} 条，返回 ${outCount} 条），已原样保留该批`);
                        collectedEvents.push(...seg);
                    } else {
                        for (const fb of parsedChunk.flashbacks) {
                            if (!collectedFlashbacks.includes(fb)) collectedFlashbacks.push(fb);
                        }
                        collectedEvents.push(...parsedChunk.events);
                        const chunkAnns = Array.isArray(parsedChunk.annotations)
                            ? parsedChunk.annotations
                            : extractTimelineAnnotationsFromLines(parsedChunk.flashbacks, parsedChunk.events);
                        if (chunkAnns.length > 0) collectedAnnotations.push(...chunkAnns);
                        successChunks += 1;
                    }
                } catch (chunkErr) {
                    if (signal.aborted) throw chunkErr;
                    queue._pushLog(`[${taskPrefix}] 第 ${ci + 1}/${chunks.length} 批调用失败（${chunkErr?.message || chunkErr}），原样保留该批 ${seg.length} 条`);
                    collectedEvents.push(...seg);
                }
                queue.activeTaskProgress = Math.round(((ci + 1) / chunks.length) * 100);
            }
            if (successChunks === 0) {
                queue._pushLog(`[${taskPrefix}] 所有分批均未产生有效更新，未做变更`);
                return { changed: false, commit: null, chunksTotal: chunks.length, chunksSucceeded: 0 };
            }
            organizedCombined = { flashbacks: collectedFlashbacks, events: collectedEvents };
        }

        if (!isStillSameContext()) {
            queue._pushLog(`[${taskPrefix}] 落盘前检测到聊天已切换，跳过提交以防串库`);
            return { changed: false, commit: null, switchedContext: true };
        }
        const applied = applyTimelineOrganizationToPage(tlMd, organizedCombined, {
            compiledThrough,
            scope: useAllMode ? 'all' : 'recent',
            recentWindowSize: targetEvents.length
        });
        if (applied.skippedLocked) {
            queue._pushLog(`[${taskPrefix}] timeline.md 已锁定，跳过写入`);
            return { changed: false, commit: null, skippedLocked: true };
        }
        if (applied.rejectedShrink) {
            queue._pushLog(`[${taskPrefix}] 检测到模型缩减条目过多（输入 ${applied.inputCount ?? targetEvents.length} 条，仅返回 ${applied.outputCount ?? 0} 条），已触发防丢失拦截跳过`);
            return { changed: false, commit: null, rejectedShrink: true };
        }

        // 将本次识别出的剧情时间、同步视角与过往回忆，以及已有年表中的已标坐标，精准同步回写到对应人物页
        const existingAnns = extractTimelineAnnotationsFromLines(oldFlashbacks, targetEvents);
        const charSync = syncTimelineAnnotationsToCharacters(files, [...existingAnns, ...collectedAnnotations]);

        if (!applied.changed && charSync.updatedCharacters === 0) {
            queue._pushLog(`[${taskPrefix}] 当前时间线与人物档案均无需变更`);
            return { changed: false, commit: null };
        }
        const nextFiles = {
            ...files,
            ...(applied.changed ? { [TIMELINE_PATH]: applied.markdown } : {}),
            ...charSync.updatedFiles
        };
        const skipNotes = [];
        if (charSync.skippedAmbiguous > 0) skipNotes.push(`跳过低置信/多目标 ${charSync.skippedAmbiguous} 条`);
        if (charSync.skippedConflict > 0) skipNotes.push(`保护手改冲突 ${charSync.skippedConflict} 条`);
        const skipSuffix = skipNotes.length > 0 ? ` · ${skipNotes.join(' / ')}` : '';
        const charSummaryPart = charSync.updatedCharacters > 0
            ? ` · 回写 ${charSync.updatedCharacters} 位角色（补标 ${charSync.taggedFacts} 条 / 移入回忆 ${charSync.movedFlashbacks} 条${skipSuffix}）`
            : (skipSuffix ? `（${skipNotes.join(' / ')}）` : '');
        const tx = await commitMaintenanceChanges(queue, {
            baseHead: head,
            nextFiles,
            commitMeta: {
                floorRange: head.floorRange || [0, compiledThrough],
                compiledThrough,
                source: 'timeline-organize',
                summary: `${chunks.length > 1 ? `${taskPrefix}（${chunks.length}批）` : taskPrefix}：过往回忆 ${applied.flashbackCount} 条 · 年表 ${applied.eventCount} 条${charSummaryPart}`
            },
            label: taskPrefix,
            eventName: 'timeline-organize-done',
            targetVaultId,
            targetChatId,
            isStillSameContext
        });
        if (tx.conflicted) return { ...tx, changed: false, commit: null };
        if (tx.switchedContext) {
            queue._pushLog(`[${taskPrefix}] 落盘前检测到聊天已切换，跳过提交以防串库`);
            return { changed: false, commit: null, switchedContext: true };
        }
        queue.activeTaskProgress = 100;
        queue._pushLog(`${taskPrefix}完成：过往回忆 ${applied.flashbackCount} 条，事件年表 ${applied.eventCount} 条${charSummaryPart}（可在时光机单独回滚）`);
        return {
            changed: true,
            commit: tx.commit,
            mode: useAllMode ? 'all' : 'recent',
            chunksTotal: chunks.length,
            flashbackCount: applied.flashbackCount,
            eventCount: applied.eventCount,
            updatedCharacters: charSync.updatedCharacters,
            taggedFacts: charSync.taggedFacts,
            movedFlashbacks: charSync.movedFlashbacks
        };
    });
}

// ==================== 6. 统一后台静默自动维护钩子（后置低优先级，共用独占锁与切聊护栏） ====================

export async function runAutoMaintenanceHooks(queue, { allowNested = true } = {}) {
    const settings = queue.settingsStore.get();
    const runner = settings?.runner || {};
    if (!settings?.enabled || runner.mode === 'frozen') return { ran: [] };
    if (!runner.autoArcCompile && !runner.autoProfileSynthesis) return { ran: [] };
    if (queue.isPaused) return { ran: [] };
    if (!(await queue.settingsStore.hasConfiguredApi())) return { ran: [] };

    const ran = [];

    if (runner.autoArcCompile && !queue.isPaused) {
        try {
            const arcStatus = await inspectArcStatus(queue);
            if (arcStatus.readyGroups?.length > 0) {
                queue._pushLog(`[自动维护] 检测到 ${arcStatus.readyGroups.length} 卷已满阈值，开始后台静默整卷归档…`);
                const res = await executeArcCompilationPass(queue, { allowNested });
                if (res?.commit) ran.push('arc');
                if (res?.switchedContext) return { ran, switchedContext: true };
            }
        } catch (err) {
            queue._pushLog(`[自动维护] 后台整卷归档跳过（不影响正文）：${err?.message || err}`);
        }
    }

    if (runner.autoProfileSynthesis && !queue.isPaused) {
        try {
            const synthStatus = await inspectProfileSynthesisStatus(queue);
            if (synthStatus.staleCount > 0) {
                queue._pushLog(`[自动维护] 检测到 ${synthStatus.staleCount} 位角色画像待刷新，开始后台静默综合整理…`);
                const res = await executeProfileSynthesisPass(queue, {
                    onlyStale: true,
                    maxCharacters: 2,
                    allowNested
                });
                if (res?.commit) ran.push('profile-sync');
                if (res?.switchedContext) return { ran, switchedContext: true };
            }
        } catch (err) {
            queue._pushLog(`[自动维护] 后台人物画像刷新跳过（不影响正文）：${err?.message || err}`);
        }
    }

    return { ran };
}
