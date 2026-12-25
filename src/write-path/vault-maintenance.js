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

// ==================== 4. 人物画像综合刷新（策略配置 / 白黑名单 / 并发限速 / 429 熔断 / 分段提交） ====================

export const PROFILE_LISTS_PATH = 'meta/profile-lists.json';

export const DEFAULT_PROFILE_SYNTH_CONFIG = Object.freeze({
    concurrency: 1,
    requestIntervalSec: 2,
    rateLimitCooldownSec: 60,
    maxManualBatch: 15,
    autoEnabled: false,
    autoMaxPerDrain: 2,
    minFacts: 4,
    commitEvery: 5
});

function clampInt(raw, fallback, min, max) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampFloat(raw, fallback, min, max) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function normalizeNameList(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const s = String(item || '').trim();
        if (!s) continue;
        const key = s.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
    return out;
}

/** 防御性解析人物画像策略配置，兼容缺少 profileSynth 字段的老存档与 autoProfileSynthesis 开关。 */
export function resolveProfileSynthConfig(settings = null) {
    const runner = settings?.runner || {};
    const raw = runner.profileSynth && typeof runner.profileSynth === 'object' ? runner.profileSynth : {};
    const autoEnabled = typeof raw.autoEnabled === 'boolean'
        ? raw.autoEnabled
        : Boolean(runner.autoProfileSynthesis);
    return {
        concurrency: clampInt(raw.concurrency, DEFAULT_PROFILE_SYNTH_CONFIG.concurrency, 1, 6),
        requestIntervalSec: clampFloat(raw.requestIntervalSec, DEFAULT_PROFILE_SYNTH_CONFIG.requestIntervalSec, 0, 120),
        rateLimitCooldownSec: clampFloat(raw.rateLimitCooldownSec, DEFAULT_PROFILE_SYNTH_CONFIG.rateLimitCooldownSec, 5, 600),
        maxManualBatch: clampInt(raw.maxManualBatch, DEFAULT_PROFILE_SYNTH_CONFIG.maxManualBatch, 0, 500),
        autoEnabled,
        autoMaxPerDrain: clampInt(raw.autoMaxPerDrain, DEFAULT_PROFILE_SYNTH_CONFIG.autoMaxPerDrain, 1, 50),
        minFacts: clampInt(raw.minFacts, DEFAULT_PROFILE_SYNTH_CONFIG.minFacts, 0, 100),
        commitEvery: clampInt(raw.commitEvery, DEFAULT_PROFILE_SYNTH_CONFIG.commitEvery, 1, 50)
    };
}

/** 规范化画像白/黑名单对象，默认黑名单模式。 */
export function normalizeProfileLists(raw) {
    let obj = raw;
    if (typeof raw === 'string') {
        try {
            obj = JSON.parse(raw);
        } catch {
            obj = null;
        }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return { mode: 'blacklist', blacklist: [], whitelist: [] };
    }
    const mode = obj.mode === 'whitelist' ? 'whitelist' : 'blacklist';
    return {
        mode,
        blacklist: normalizeNameList(obj.blacklist),
        whitelist: normalizeNameList(obj.whitelist)
    };
}

/** 从记忆库文件映射读取并规范化 meta/profile-lists.json，缺失或损坏时回退默认值。 */
export function loadProfileLists(files = {}) {
    if (!files || typeof files !== 'object') {
        return { mode: 'blacklist', blacklist: [], whitelist: [] };
    }
    if (typeof files[PROFILE_LISTS_PATH] === 'string') {
        return normalizeProfileLists(files[PROFILE_LISTS_PATH]);
    }
    return { mode: 'blacklist', blacklist: [], whitelist: [] };
}

function collectCandidateNameKeys(nameOrCandidate) {
    const keys = new Set();
    const push = (v) => {
        const s = String(v || '').trim().toLowerCase();
        if (s) keys.add(s);
    };
    if (typeof nameOrCandidate === 'string') {
        push(nameOrCandidate);
        if (nameOrCandidate.includes('/')) {
            push(nameOrCandidate.split('/').pop().replace(/\.md$/i, ''));
        }
        return keys;
    }
    if (nameOrCandidate && typeof nameOrCandidate === 'object') {
        push(nameOrCandidate.title);
        push(nameOrCandidate.name);
        if (typeof nameOrCandidate.relPath === 'string') {
            push(nameOrCandidate.relPath.split('/').pop().replace(/\.md$/i, ''));
        }
        if (Array.isArray(nameOrCandidate.aliases)) {
            for (const a of nameOrCandidate.aliases) push(a);
        }
    }
    return keys;
}

/** 判断角色在当前白/黑名单模式下是否允许执行画像综合刷新。 */
export function isCharacterAllowedForProfile(nameOrCandidate, rawLists = null) {
    const lists = normalizeProfileLists(rawLists);
    const candidateKeys = collectCandidateNameKeys(nameOrCandidate);
    if (!candidateKeys.size) return lists.mode === 'blacklist';
    const targetList = lists.mode === 'whitelist' ? lists.whitelist : lists.blacklist;
    const matched = targetList.some((entry) => candidateKeys.has(entry.toLowerCase()));
    return lists.mode === 'whitelist' ? matched : !matched;
}

function isCharacterInActiveList(nameOrCandidate, rawLists = null) {
    const lists = normalizeProfileLists(rawLists);
    const candidateKeys = collectCandidateNameKeys(nameOrCandidate);
    const targetList = lists.mode === 'whitelist' ? lists.whitelist : lists.blacklist;
    return targetList.some((entry) => candidateKeys.has(entry.toLowerCase()));
}

/** 列出画像候选角色并附加白/黑名单状态；maxCharacters=0 表示不截断。 */
export function listProfileCandidates(files = {}, {
    settings = null,
    minFacts = null,
    onlyStale = false,
    maxCharacters = 0,
    profileLists = null,
    includeFiltered = false,
    includeLocked = false,
    ignoreMinFacts = false
} = {}) {
    const cfg = resolveProfileSynthConfig(settings);
    const effMinFacts = minFacts === null || minFacts === undefined ? cfg.minFacts : clampInt(minFacts, cfg.minFacts, 0, 100);
    const lists = profileLists !== null && profileLists !== undefined
        ? normalizeProfileLists(profileLists)
        : loadProfileLists(files);
    const rawList = listSynthesisCandidates(files, {
        minFacts: effMinFacts,
        onlyStale: false,
        maxCharacters: 0,
        includeLocked,
        ignoreMinFacts
    });
    const annotated = rawList.map((c) => {
        const inList = isCharacterInActiveList(c, lists);
        const allowed = isCharacterAllowedForProfile(c, lists);
        const belowMinFacts = c.totalFacts < effMinFacts && !c.isStale;
        return {
            ...c,
            inList,
            allowed,
            belowMinFacts,
            filterReason: allowed ? '' : (lists.mode === 'whitelist' ? '不在白名单中' : '已在黑名单中')
        };
    });
    const filtered = annotated.filter((c) => {
        if (!includeFiltered && !c.allowed) return false;
        if (onlyStale && !c.isStale) return false;
        return true;
    });
    return maxCharacters > 0 ? filtered.slice(0, maxCharacters) : filtered;
}

export async function inspectProfileSynthesisStatus(queue, { minFacts = null, includeAll = false } = {}) {
    const head = await queue.vcs.getHeadCommit();
    const settings = queue.settingsStore.get();
    const config = resolveProfileSynthConfig(settings);
    const effMinFacts = minFacts === null || minFacts === undefined ? config.minFacts : minFacts;
    if (!head) {
        return {
            candidates: [],
            allCandidates: [],
            staleCount: 0,
            totalCandidates: 0,
            filteredCount: 0,
            profileLists: { mode: 'blacklist', blacklist: [], whitelist: [] },
            config
        };
    }
    const files = await queue.vcs.readTreeFiles(head.tree);
    const profileLists = loadProfileLists(files);
    const allCandidates = listProfileCandidates(files, {
        settings,
        minFacts: effMinFacts,
        onlyStale: false,
        maxCharacters: 0,
        profileLists,
        includeFiltered: true,
        includeLocked: includeAll,
        ignoreMinFacts: includeAll
    });
    const eligible = allCandidates.filter((c) => !c.locked && !c.belowMinFacts);
    const allowedCandidates = eligible.filter((c) => c.allowed);
    const staleCount = allowedCandidates.filter((c) => c.isStale).length;
    return {
        candidates: allowedCandidates,
        allCandidates,
        staleCount,
        totalCandidates: allowedCandidates.length,
        filteredCount: eligible.length - allowedCandidates.length,
        profileLists,
        config
    };
}

function readHeaderValue(headers, targetName) {
    if (!headers) return null;
    if (typeof headers.get === 'function') {
        const val = headers.get(targetName) ?? headers.get(targetName.toLowerCase());
        if (val !== null && val !== undefined && String(val).trim() !== '') return String(val).trim();
    }
    if (typeof headers === 'object') {
        const targetLower = targetName.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === targetLower && v !== null && v !== undefined && String(v).trim() !== '') {
                return String(v).trim();
            }
        }
    }
    return null;
}

function parseRetryAfterHeaderValue(raw) {
    if (raw === null || raw === undefined) return 0;
    const str = String(raw).trim();
    if (!str) return 0;
    const sec = Number(str);
    if (Number.isFinite(sec) && sec > 0) {
        return Math.min(3600000, Math.round(sec * 1000));
    }
    const ts = Date.parse(str);
    if (Number.isFinite(ts) && ts > Date.now()) {
        return Math.min(3600000, ts - Date.now());
    }
    return 0;
}

function isRateLimitError(err) {
    const status = Number(err?.status ?? err?.response?.status ?? 0);
    if (status === 429) return true;
    const msg = String(err?.message || err || '');
    return /\b429\b|rate[\s._-]*limit|too many requests|限流/i.test(msg);
}

function resolveRateLimitCooldownMs(err, fallbackCooldownSec) {
    const rawHeader = readHeaderValue(err?.headers, 'retry-after')
        || readHeaderValue(err?.response?.headers, 'retry-after');
    const fromHeader = parseRetryAfterHeaderValue(rawHeader);
    if (fromHeader > 0) return { ms: fromHeader, fromRetryAfter: true };

    if (Number.isFinite(Number(err?.retryAfterSec)) && Number(err.retryAfterSec) > 0) {
        return { ms: Math.min(3600000, Math.round(Number(err.retryAfterSec) * 1000)), fromRetryAfter: true };
    }
    const fromDirect = parseRetryAfterHeaderValue(err?.retryAfter);
    if (fromDirect > 0) return { ms: fromDirect, fromRetryAfter: true };

    if (Number.isFinite(Number(err?.retryAfterMs)) && Number(err.retryAfterMs) > 0) {
        return { ms: Math.min(3600000, Math.round(Number(err.retryAfterMs))), fromRetryAfter: true };
    }
    return { ms: Math.max(1000, Math.round(fallbackCooldownSec * 1000)), fromRetryAfter: false };
}

function isTransientProfileError(err) {
    if (!err) return false;
    if (isRateLimitError(err)) return false;
    if (err.code === 'CONTENT_REFUSAL') return false;
    const status = Number(err?.status ?? err?.response?.status ?? 0);
    if (status >= 400 && status < 500) return false;
    if (status >= 500 && status <= 599) return true;
    const msg = String(err?.message || err || '');
    return /timeout|timed out|超时|network|fetch failed|econnreset|etimedout|eai_again|socket hang up|temporary|502|503|504/i.test(msg);
}

function sleepAbortable(ms, signal) {
    if (!(ms > 0)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('人物画像刷新已取消'));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || new Error('人物画像刷新已取消'));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

// 同一队列实例保持单飞互斥锁与共享发车限速节流器，防止重复并发排队轰炸接口。
const portraitGates = new WeakMap();
function getPortraitGate(queue) {
    let gate = portraitGates.get(queue);
    if (!gate) {
        gate = { busy: false, nextAt: 0, blockedUntil: 0 };
        portraitGates.set(queue, gate);
    }
    return gate;
}

export async function executeProfileSynthesisPass(queue, options = {}) {
    const gate = getPortraitGate(queue);
    if (gate.busy) throw new Error('已有画像刷新进行中，请等待完成，未重复排队');
    if (Date.now() < gate.blockedUntil) {
        const leftSec = Math.max(1, Math.ceil((gate.blockedUntil - Date.now()) / 1000));
        throw new Error(`画像接口限流冷却中（剩余约 ${leftSec} 秒），请稍后重试`);
    }
    gate.busy = true;
    try {
        return await runPortraitPass(queue, gate, options);
    } finally {
        gate.busy = false;
    }
}

export async function batchSynthesizeProfiles(queue, options = {}) {
    return executeProfileSynthesisPass(queue, options);
}

async function runPortraitPass(queue, gate, {
    relPaths = null,
    minFacts = null,
    maxCharacters = null,
    onlyStale = false,
    callModelOverride = null,
    onProgress = null,
    allowNested = false,
    ignoreLists = false,
    retryDelayMs = 1200,
    signal: externalSignal = null
} = {}) {
    const originVault = queue.vcs.activeVaultId || null;
    const originChat = queue._getCurrentChatId?.() || '';
    const same = () => queue._isSameChatAndVault(originVault, originChat);
    const head = await queue.vcs.getHeadCommit();
    if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
    const settings = queue.settingsStore.get();
    const config = resolveProfileSynthConfig(settings);
    const effMinFacts = minFacts === null || minFacts === undefined ? config.minFacts : clampInt(minFacts, config.minFacts, 0, 100);
    const effMaxBatch = maxCharacters === null || maxCharacters === undefined
        ? config.maxManualBatch
        : clampInt(maxCharacters, config.maxManualBatch, 0, 500);
    const intervalMs = Math.max(0, Math.round(config.requestIntervalSec * 1000));
    const concurrency = Math.max(1, config.concurrency);
    const commitEvery = Math.max(1, config.commitEvery);
    const files = await queue.vcs.readTreeFiles(head.tree);
    const profileLists = loadProfileLists(files);

    const skippedByList = [];
    let targetPaths = [];
    if (Array.isArray(relPaths)) {
        const deduped = [...new Set(relPaths)].filter(
            (p) => typeof p === 'string' && p.startsWith('wiki/characters/') && !p.endsWith('-archive.md') && typeof files[p] === 'string'
        );
        for (const p of deduped) {
            const page = parsePageMarkdown(files[p]);
            if (isPageLocked(page)) continue;
            if (!ignoreLists) {
                const candidateInfo = {
                    relPath: p,
                    title: page.frontmatter.title || p.split('/').pop().replace(/\.md$/i, ''),
                    aliases: Array.isArray(page.frontmatter.aliases) ? page.frontmatter.aliases : []
                };
                if (!isCharacterAllowedForProfile(candidateInfo, profileLists)) {
                    skippedByList.push(candidateInfo.title);
                    continue;
                }
            }
            targetPaths.push(p);
        }
        if (effMaxBatch > 0 && targetPaths.length > effMaxBatch) {
            throw new Error(`每批最多刷新 ${effMaxBatch} 人，可在「名单与策略」中调整上限或设为不限`);
        }
    } else {
        const cands = listProfileCandidates(files, {
            settings,
            minFacts: effMinFacts,
            onlyStale,
            maxCharacters: effMaxBatch,
            profileLists,
            includeFiltered: ignoreLists
        });
        targetPaths = cands.map((c) => c.relPath);
    }

    if (skippedByList.length > 0) {
        queue._pushLog(`[画像综合] 按${profileLists.mode === 'whitelist' ? '白名单' : '黑名单'}策略跳过 ${skippedByList.length} 人：${skippedByList.slice(0, 6).join('、')}`);
    }
    if (!targetPaths.length) {
        queue._pushLog('人物画像刷新：没有需要刷新的活跃人物页');
        return {
            report: [],
            failures: [],
            cooldownUntil: gate.blockedUntil,
            unattempted: 0,
            unattemptedPaths: [],
            skippedByList,
            commit: null,
            commits: []
        };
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

    if (!same()) {
        return {
            report: [],
            failures: [],
            cooldownUntil: gate.blockedUntil,
            unattempted: targetPaths.length,
            unattemptedPaths: [...targetPaths],
            skippedByList,
            switchedContext: true,
            commit: null,
            commits: []
        };
    }

    const nameOf = (rp) => {
        try {
            const parsed = parsePageMarkdown(files[rp]);
            return parsed.frontmatter.title || rp.split('/').pop().replace(/\.md$/i, '');
        } catch {
            return rp.split('/').pop().replace(/\.md$/i, '');
        }
    };

    const emitProgress = (payload) => {
        if (typeof onProgress === 'function') {
            try { onProgress(payload); } catch { /* ignore */ }
        }
    };

    return await runExclusiveVaultTask(queue, `人物画像刷新 (0/${targetPaths.length})`, { allowNested }, async ({ signal: taskSignal, targetVaultId, targetChatId, isStillSameContext }) => {
        const localAbort = new AbortController();
        const combinedSignal = localAbort.signal;
        const onTaskAbort = () => localAbort.abort(taskSignal.reason || new Error('人物画像刷新已取消'));
        const onExternalAbort = () => localAbort.abort(externalSignal.reason || new Error('人物画像刷新已取消'));
        taskSignal.addEventListener('abort', onTaskAbort, { once: true });
        if (externalSignal) {
            if (externalSignal.aborted) onExternalAbort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const callModel = callModelOverride || (async ({ messages, signal }) => chatCompletion({
            // 统一由外层画像队列执行单次短退避重试，避免与 chatCompletion 内部重试叠加放大请求量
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

        const allReport = [];
        const committedReport = [];
        const failures = [];
        const commits = [];
        const activeNames = new Set();
        const startedSet = new Set();
        let stopDispatch = false;
        let rateLimited = false;
        let switchedContext = false;
        let aborted = false;
        let conflicted = false;
        let conflicts = [];

        let currentBaseHead = head;
        let currentBaseFiles = files;
        let workingFiles = { ...files };
        let pendingReport = [];
        let pendingDirtyPaths = new Set();
        let commitChain = Promise.resolve();
        let completedCount = 0;

        const flushPendingCommit = (reason = 'segment') => {
            commitChain = commitChain.then(async () => {
                if (!pendingReport.length || switchedContext || conflicted) return;
                if (!isStillSameContext() || !same()) {
                    switchedContext = true;
                    stopDispatch = true;
                    pendingReport = [];
                    pendingDirtyPaths.clear();
                    queue._pushLog('[画像综合] 落盘前检测到聊天已切换，跳过提交以防串库');
                    return;
                }
                const batchReport = pendingReport;
                const batchPaths = [...pendingDirtyPaths];
                pendingReport = [];
                pendingDirtyPaths = new Set();

                const nextSnapshot = { ...currentBaseFiles };
                for (const p of batchPaths) {
                    nextSnapshot[p] = workingFiles[p];
                }
                const tx = await commitMaintenanceChanges(queue, {
                    baseHead: currentBaseHead,
                    baseFiles: currentBaseFiles,
                    nextFiles: nextSnapshot,
                    reconcileLedger: {
                        enabled: true,
                        removedPromiseMode: 'resolve',
                        currentFloor: Number(currentBaseHead.compiledThrough || 0),
                        preserveExistingFlags: true,
                        onCorrupt: 'preserve'
                    },
                    commitMeta: {
                        floorRange: currentBaseHead.floorRange || [0, Number(currentBaseHead.compiledThrough || 0)],
                        compiledThrough: Number(currentBaseHead.compiledThrough || 0),
                        source: 'profile-sync',
                        summary: `人物画像综合刷新${reason === 'segment' ? '（分段）' : ''}：${batchReport.map((r) => r.title).slice(0, 5).join('、')}${batchReport.length > 5 ? ` 等 ${batchReport.length} 人` : ''}`
                    },
                    label: '画像刷新',
                    eventName: 'profile-sync-done',
                    targetVaultId,
                    targetChatId,
                    isStillSameContext
                });
                if (tx.conflicted) {
                    conflicted = true;
                    conflicts = tx.conflicts || [];
                    stopDispatch = true;
                    return;
                }
                if (tx.switchedContext || !tx.commit) {
                    switchedContext = true;
                    stopDispatch = true;
                    queue._pushLog('[画像综合] 落盘前检测到聊天已切换，跳过提交以防串库');
                    return;
                }
                currentBaseHead = tx.commit;
                currentBaseFiles = tx.finalFiles || nextSnapshot;
                commits.push(tx.commit);
                committedReport.push(...batchReport);
                queue._pushLog(`[画像综合] 已分段落盘 ${batchReport.length} 名角色（累计提交 ${commits.length} 笔）`);
                emitProgress({
                    phase: 'commit',
                    completed: completedCount,
                    total: targetPaths.length,
                    committedCount: committedReport.length,
                    currentNames: [...activeNames],
                    commitId: tx.commit.commitId
                });
            });
            return commitChain;
        };

        let nextCursor = 0;
        const workerCount = Math.min(concurrency, targetPaths.length);
        const runWorker = async () => {
            while (true) {
                if (stopDispatch || combinedSignal.aborted) {
                    if (combinedSignal.aborted && !rateLimited && !switchedContext) aborted = true;
                    break;
                }
                if (!isStillSameContext() || !same()) {
                    switchedContext = true;
                    stopDispatch = true;
                    queue._pushLog('[画像综合] 检测到聊天已切换，中止刷新以防串库');
                    break;
                }
                const idx = nextCursor++;
                if (idx >= targetPaths.length) break;
                const rp = targetPaths[idx];
                const shortName = nameOf(rp);

                // 共享发车排程器：并发 > 1 时仍严格遵守每次请求的起始间隔。
                const scheduledAt = Math.max(Date.now(), gate.nextAt);
                gate.nextAt = scheduledAt + intervalMs;
                const waitMs = scheduledAt - Date.now();
                if (waitMs > 0) {
                    try {
                        await sleepAbortable(waitMs, combinedSignal);
                    } catch {
                        if (!rateLimited && !switchedContext) aborted = true;
                        break;
                    }
                }
                if (stopDispatch || combinedSignal.aborted) {
                    if (combinedSignal.aborted && !rateLimited && !switchedContext) aborted = true;
                    break;
                }
                if (!isStillSameContext() || !same()) {
                    switchedContext = true;
                    stopDispatch = true;
                    queue._pushLog('[画像综合] 检测到聊天已切换，中止刷新以防串库');
                    break;
                }

                startedSet.add(rp);
                activeNames.add(shortName);
                queue.activeTaskLabel = `人物画像刷新 (${completedCount + 1}/${targetPaths.length}) · ${shortName}`;
                queue.activeTaskProgress = Math.max(1, Math.round((completedCount / targetPaths.length) * 100));
                emitProgress({
                    phase: 'start',
                    index: idx,
                    completed: completedCount,
                    total: targetPaths.length,
                    relPath: rp,
                    title: shortName,
                    currentNames: [...activeNames]
                });
                queue._pushLog(`[画像综合] (${idx + 1}/${targetPaths.length}) 正在综合整理 ${shortName} …`);

                let res = null;
                let failedErr = null;
                for (let attempt = 0; attempt <= 1; attempt++) {
                    try {
                        res = await synthesizeCharacterProfile({
                            relPath: rp,
                            files: workingFiles,
                            settings,
                            stContext: queue.stContextProvider ? queue.stContextProvider() : null,
                            callModel,
                            signal: combinedSignal
                        });
                        failedErr = null;
                        break;
                    } catch (err) {
                        failedErr = err;
                        if (combinedSignal.aborted || !same() || stopDispatch) break;
                        if (isRateLimitError(err)) break;
                        if (attempt === 0 && isTransientProfileError(err)) {
                            queue._pushLog(`[画像综合] ${shortName} 遇到临时异常，短退避后重试第 1 次：${String(err?.message || err).slice(0, 120)}`);
                            try {
                                await sleepAbortable(retryDelayMs, combinedSignal);
                            } catch {
                                aborted = true;
                                break;
                            }
                            if (combinedSignal.aborted || !same() || stopDispatch) break;
                            continue;
                        }
                        break;
                    }
                }

                activeNames.delete(shortName);

                if (switchedContext || !same()) {
                    switchedContext = true;
                    stopDispatch = true;
                    queue._pushLog('[画像综合] 检测到聊天已切换，放弃本次未落盘结果');
                    break;
                }
                if (combinedSignal.aborted && !rateLimited) {
                    aborted = true;
                    stopDispatch = true;
                    break;
                }

                if (failedErr) {
                    const reason = String(failedErr?.message || failedErr).slice(0, 200);
                    failures.push({ relPath: rp, title: shortName, reason });
                    completedCount += 1;
                    queue._pushLog(`[画像综合] ${shortName} 刷新失败：${reason}`);
                    if (isRateLimitError(failedErr)) {
                        const cool = resolveRateLimitCooldownMs(failedErr, config.rateLimitCooldownSec);
                        gate.blockedUntil = Math.max(gate.blockedUntil, Date.now() + cool.ms);
                        rateLimited = true;
                        stopDispatch = true;
                        const coolSec = Math.ceil(cool.ms / 1000);
                        queue._pushLog(`[画像综合] 触发 429 限流（${cool.fromRetryAfter ? '按 Retry-After' : '按配置冷却'}暂停 ${coolSec} 秒），已停止后续请求并保留未执行名单`);
                        emitProgress({
                            phase: 'rate-limit',
                            index: idx,
                            completed: completedCount,
                            total: targetPaths.length,
                            relPath: rp,
                            title: shortName,
                            currentNames: [...activeNames],
                            cooldownUntil: gate.blockedUntil
                        });
                        break;
                    }
                    emitProgress({
                        phase: 'fail',
                        index: idx,
                        completed: completedCount,
                        total: targetPaths.length,
                        relPath: rp,
                        title: shortName,
                        currentNames: [...activeNames],
                        failuresCount: failures.length
                    });
                    continue;
                }

                completedCount += 1;
                if (res && !res.skippedLocked) {
                    workingFiles[rp] = res.markdown;
                    const item = {
                        relPath: rp,
                        title: res.title,
                        maxFloor: res.maxFloor,
                        updatedSections: res.updatedSections,
                        promisesCount: res.synth.open_promises.length,
                        relationsCount: res.synth.relations.length
                    };
                    allReport.push(item);
                    pendingReport.push(item);
                    pendingDirtyPaths.add(rp);
                    queue.activeTaskProgress = Math.round((completedCount / targetPaths.length) * 100);
                    queue._pushLog(`[画像综合] ${res.title} 已刷新（${res.updatedSections.join('/')}，未兑现约定 ${res.synth.open_promises.length} 条）`);
                    emitProgress({
                        phase: 'done',
                        index: idx,
                        completed: completedCount,
                        total: targetPaths.length,
                        relPath: rp,
                        title: res.title,
                        currentNames: [...activeNames],
                        failuresCount: failures.length
                    });
                    if (pendingReport.length >= commitEvery) {
                        await flushPendingCommit('segment');
                    }
                } else {
                    queue._pushLog(`[画像综合] 跳过已锁定整页：${res?.title || shortName}`);
                }
            }
        };

        try {
            await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
            await commitChain;
            if (pendingReport.length > 0 && !switchedContext && !conflicted) {
                await flushPendingCommit('final');
            }
            await commitChain;
        } finally {
            taskSignal.removeEventListener('abort', onTaskAbort);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        }

        const finalReport = (switchedContext || conflicted) ? committedReport : allReport;
        const doneSet = new Set(finalReport.map((r) => r.relPath));
        const failSet = new Set(failures.map((f) => f.relPath));
        const unattemptedPaths = targetPaths.filter((rp) => !doneSet.has(rp) && !failSet.has(rp));
        const lastCommit = commits.length ? commits[commits.length - 1] : null;
        if (finalReport.length > 0 && !switchedContext && !conflicted) {
            queue._pushLog(`人物画像综合刷新完成：成功 ${finalReport.length}/${targetPaths.length} 人（分 ${commits.length} 笔提交，可在时光机回滚）`);
        }

        return {
            report: finalReport,
            failures,
            cooldownUntil: gate.blockedUntil,
            unattempted: unattemptedPaths.length,
            unattemptedPaths,
            unattemptedItems: unattemptedPaths.map((rp) => ({ relPath: rp, title: nameOf(rp) })),
            skippedByList,
            aborted,
            rateLimited,
            switchedContext,
            conflicted,
            conflicts,
            commit: lastCommit,
            commits
        };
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
    const profileCfg = resolveProfileSynthConfig(settings);
    if (!settings?.enabled || runner.mode === 'frozen') return { ran: [] };
    if (!runner.autoArcCompile && !profileCfg.autoEnabled) return { ran: [] };
    if (queue.isPaused) return { ran: [] };
    // 严格确保当前记忆库编译队列已完全排空再执行后台低频维护
    const activeVaultId = queue.vcs?.activeVaultId;
    const hasPendingJobs = Array.isArray(queue.jobs) && queue.jobs.some(
        (j) => (!j.vaultId || !activeVaultId || j.vaultId === activeVaultId)
            && (j.status === 'pending' || j.status === 'running' || j.status === 'paused')
    );
    if (hasPendingJobs) return { ran: [] };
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

    if (profileCfg.autoEnabled && !queue.isPaused) {
        try {
            const synthStatus = await inspectProfileSynthesisStatus(queue, { minFacts: profileCfg.minFacts });
            if (synthStatus.staleCount > 0) {
                queue._pushLog(`[自动维护] 队列已排空，检测到 ${synthStatus.staleCount} 位允许刷新的角色画像过时，最多自动补刷 ${profileCfg.autoMaxPerDrain} 人…`);
                const res = await executeProfileSynthesisPass(queue, {
                    onlyStale: true,
                    maxCharacters: profileCfg.autoMaxPerDrain,
                    minFacts: profileCfg.minFacts,
                    allowNested
                });
                if (res?.commit || res?.commits?.length) ran.push('profile-sync');
                if (res?.switchedContext) return { ran, switchedContext: true };
            }
        } catch (err) {
            queue._pushLog(`[自动维护] 后台人物画像刷新跳过（不影响正文）：${err?.message || err}`);
        }
    }

    return { ran };
}
