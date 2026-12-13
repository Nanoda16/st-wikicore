// 持久化断点异步编译队列与待审队列管理（防切后台丢任务、支持暂停/继续/取消与 WakeLock）

import { DEFAULT_PROMPTS, resolveAutoHideKeepFloors } from '../config/defaults.js';
import {
    totalFloors,
    applyAutoHideInHost,
    applyUnhideRangesInHost,
    computeFloorBoundaryAnchor,
    extractRangesFrom,
    formatAutoHideRanges
} from '../engine/floors.js';
import { generateId, sha256HexSync } from '../storage/mini-vcs.js';
import { chatCompletion } from './api-client.js';
import {
    buildEntityBriefTable,
    buildExtractionMessages,
    formatRawBatchMarkdown,
    makeBatchId,
    makeRawRelPath,
    parseAndValidateChangeset
} from './extractor.js';
import { mergeChangeset, purgeFloorRangeFromFiles } from './merger.js';
import { compactVaultFiles, listLegacyArchivePaths, mergeArchivesIntoMainPages } from './compactor.js';
import { planArcGroups, compileArcGroup, buildArcLoopAuditMessages, parseArcLoopAuditResult } from './arc-compiler.js';
import { LOOPS_LEDGER_PATH, applyLoopAuditDecisions, loadOrBootstrapLedger, reconcileLedgerWithMarkdownDiff, serializeLedger, syncLedgerToMarkdownFiles } from '../engine/loop-ledger.js';
import { listSynthesisCandidates, synthesizeCharacterProfile } from './profile-synthesizer.js';
import { evaluateReviewGate, runCombinedLint } from './rp-lint.js';
import { parsePageMarkdown, serializePageMarkdown } from '../engine/markdown-ast.js';

// 待审合入时的三方合并（base=生成待审时的旧版，current=当前主库，incoming=待审的新版）：
// - current 与 base 相同（没人动过）-> 直接用 incoming
// - current 已等于 incoming -> 跳过
// - 两边都改过同一页 -> 按小节做行级并集合并：保留 current 的全部行，
//   把 incoming 中相对 base 新增、且 current 没有的行按小节追加进去。
// 这样乱序/迟到审批也不会再用旧快照整页覆盖新内容。
export function threeWayMergeFile(base, current, incoming) {
    if (incoming === undefined) return current;
    if (current === incoming) return current;
    if (current === base || current === undefined) return incoming;
    try {
        const basePage = parsePageMarkdown(base || '');
        const curPage = parsePageMarkdown(current);
        const inPage = parsePageMarkdown(incoming);
        const baseSecs = new Map(basePage.sections.map((s) => [s.heading, s.content || '']));
        let changed = false;
        for (const inSec of inPage.sections) {
            const curSec = curPage.sections.find((s) => s.heading === inSec.heading);
            const baseLines = new Set((baseSecs.get(inSec.heading) || '').split('\n').map((l) => l.trim()));
            const addedLines = (inSec.content || '').split('\n').filter((l) => l.trim() && !baseLines.has(l.trim()));
            if (!curSec) {
                if (addedLines.length) { curPage.sections.push({ heading: inSec.heading, content: addedLines.join('\n'), locked: false }); changed = true; }
                continue;
            }
            const curLines = new Set((curSec.content || '').split('\n').map((l) => l.trim()));
            const toAppend = addedLines.filter((l) => !curLines.has(l.trim()));
            if (toAppend.length) {
                curSec.content = [curSec.content, ...toAppend].filter((x) => x !== '').join('\n');
                changed = true;
            }
        }
        // 合并 frontmatter 中可累加的数组字段（aliases / sources），避免仅改元数据却无小节新增时丢失
        for (const listKey of ['aliases', 'sources']) {
            const baseArr = new Set(Array.isArray(basePage.frontmatter?.[listKey]) ? basePage.frontmatter[listKey] : []);
            const curArr = Array.isArray(curPage.frontmatter?.[listKey]) ? [...curPage.frontmatter[listKey]] : [];
            const curSet = new Set(curArr);
            const inArr = Array.isArray(inPage.frontmatter?.[listKey]) ? inPage.frontmatter[listKey] : [];
            for (const item of inArr) {
                if (item && !baseArr.has(item) && !curSet.has(item)) {
                    curArr.push(item);
                    curSet.add(item);
                    changed = true;
                }
            }
            if (curArr.length && curPage.frontmatter) curPage.frontmatter[listKey] = curArr;
        }
        return changed ? serializePageMarkdown(curPage) : current;
    } catch { /* 解析失败走行级兜底 */ }
    const baseSet = new Set(String(base || '').split('\n').map((l) => l.trim()));
    const curSet = new Set(String(current).split('\n').map((l) => l.trim()));
    const extra = String(incoming).split('\n').filter((l) => l.trim() && !baseSet.has(l.trim()) && !curSet.has(l.trim()));
    return extra.length ? `${current}\n${extra.join('\n')}` : current;
}

const QUEUE_STATE_KEY = 'compile_queue_state_v1';
const REVIEWS_KEY = 'pending_reviews_v1';

export class CompileJobQueue {
    constructor({ storage, settingsStore, vcs, vaultManager, embeddingIndex = null, fetchImpl = globalThis.fetch, stContextProvider = null }) {
        this.storage = storage;
        this.settingsStore = settingsStore;
        this.vcs = vcs;
        this.vaultManager = vaultManager;
        this.embeddingIndex = embeddingIndex;
        this.fetchImpl = fetchImpl;
        this.stContextProvider = stContextProvider;

        this.jobs = []; // [{ id, vaultId, startFloor, endFloor, status: 'pending'|'running'|'done'|'paused'|'failed'|'review', ... }]
        this.reviews = []; // [{ id, vaultId, batchId, floorRange, createdAt, reasons, lintReport, fileDiffs, nextFiles, rawRelPath, changeset, protectedLogs }]
        this.logs = [];
        this.isRunning = false;
        this.isPaused = false;
        this.activeTaskLabel = '';
        this.activeTaskProgress = 0;
        this._abortController = null;
        this._wakeLockSentinel = null;
        this._listeners = new Set();
        this._messageProvider = null;
        this._onCommitPersisted = null;
    }

    setMessageProvider(fn) {
        this._messageProvider = fn;
    }

    setCommitPersistCallback(fn) {
        this._onCommitPersisted = fn;
    }

    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    _emit(type = 'update') {
        const snapshot = this.getState();
        for (const fn of this._listeners) {
            try {
                fn({ type, ...snapshot });
            } catch (err) {
                console.error('[ST-WikiCore] queue subscriber error:', err);
            }
        }
    }

    _pushLog(msg) {
        const ts = new Date().toTimeString().slice(0, 8);
        this.logs.push(`[${ts}] ${msg}`);
        if (this.logs.length > 120) this.logs.shift();
        this._emit('log');
    }

    _getCurrentChatId() {
        const ctx = this.stContextProvider ? this.stContextProvider() : null;
        if (!ctx) return '';
        try {
            if (typeof ctx.getCurrentChatId === 'function') {
                return String(ctx.getCurrentChatId() || '');
            }
        } catch { /* ignore */ }
        return String(ctx.chatId || ctx.chatMetadata?.chat_id || '');
    }

    _isSameChatAndVault(targetVaultId, targetChatId = '') {
        if (targetVaultId && this.vcs.activeVaultId !== targetVaultId) return false;
        if (targetChatId) {
            const nowChatId = this._getCurrentChatId();
            if (nowChatId && nowChatId !== targetChatId) return false;
        }
        return true;
    }

    getState() {
        const activeVault = this.vcs.activeVaultId;
        const vaultJobs = activeVault ? this.jobs.filter((j) => !j.vaultId || j.vaultId === activeVault) : this.jobs;
        const vaultReviews = activeVault ? this.reviews.filter((r) => !r.vaultId || r.vaultId === activeVault) : this.reviews;
        const total = vaultJobs.length;
        const completed = vaultJobs.filter((j) => j.status === 'done' || j.status === 'review').length;
        const current = vaultJobs.find((j) => j.status === 'running') || null;
        const progress = this.activeTaskLabel && this.activeTaskProgress > 0
            ? this.activeTaskProgress
            : (total > 0 ? Math.round((completed / total) * 100) : 0);
        return {
            isRunning: this.isRunning,
            isPaused: this.isPaused,
            activeTaskLabel: this.activeTaskLabel,
            jobs: vaultJobs,
            reviews: vaultReviews,
            pendingReviewCount: vaultReviews.length,
            progress,
            completedCount: completed,
            totalCount: total,
            currentJob: current,
            logs: this.logs.slice(-60)
        };
    }

    async loadPersisted() {
        const savedJobs = await this.storage.get('jobs_reviews', QUEUE_STATE_KEY);
        if (Array.isArray(savedJobs)) {
            // 上次切后台/崩溃前停在 running 的任务自动恢复为 pending，支持断点续跑
            this.jobs = savedJobs.map((j) => (j.status === 'running' ? { ...j, status: 'pending' } : j));
        }
        const savedReviews = await this.storage.get('jobs_reviews', REVIEWS_KEY);
        if (Array.isArray(savedReviews)) {
            this.reviews = savedReviews;
        }
        this._emit('loaded');
    }

    async _persist() {
        await this.storage.set('jobs_reviews', QUEUE_STATE_KEY, this.jobs);
        await this.storage.set('jobs_reviews', REVIEWS_KEY, this.reviews);
    }

    bindVisibilityRecovery() {
        if (typeof document === 'undefined') return;
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && !this.isRunning && !this.isPaused) {
                const hasPending = this.jobs.some((j) => j.status === 'pending');
                if (hasPending) {
                    this._pushLog('回到前台，自动续跑中断的编译批次…');
                    this.processQueue();
                }
            }
        });
    }

    async _acquireWakeLockIfNeeded() {
        const enabled = this.settingsStore.get()?.runner?.wakeLock;
        if (!enabled || typeof navigator === 'undefined' || !navigator.wakeLock) return;
        try {
            this._wakeLockSentinel = await navigator.wakeLock.request('screen');
        } catch {
            // 浏览器不支持或无权限时静默忽略
        }
    }

    async _releaseWakeLock() {
        if (this._wakeLockSentinel) {
            try {
                await this._wakeLockSentinel.release();
            } catch {
                // ignore
            }
            this._wakeLockSentinel = null;
        }
    }

    // 检查是否触发自动后台增量编译
    async checkAutoTrigger(messages) {
        const settings = this.settingsStore.get();
        if (!settings.enabled || settings.runner.mode !== 'auto') return false;
        if (!this.vcs.activeHeadCommitId) return false;

        const head = await this.vcs.getHeadCommit();
        const compiledThrough = Number(head?.compiledThrough ?? 0);
        const validCount = totalFloors(messages); // 楼层口径 = chat 数组位置；/hide 楼也要计入，否则 compiledThrough 与切片下标错位
        const batchSize = Math.max(2, Number(settings.runner.batchSize ?? 20));
        const bufferSize = Math.max(0, Number(settings.runner.bufferSize ?? 4));

        if (validCount - compiledThrough < batchSize + bufferSize) {
            return false;
        }

        const startFloor = compiledThrough + 1;
        const endFloor = compiledThrough + batchSize;
        const alreadyQueued = this.jobs.some(
            (j) =>
                j.vaultId === this.vcs.activeVaultId &&
                (j.status === 'pending' || j.status === 'running') &&
                j.startFloor === startFloor
        );
        if (alreadyQueued) return false;

        const hasApi = await this.settingsStore.hasConfiguredApi();
        if (!hasApi) {
            this._pushLog('检测到待编译积压，但尚未配置副模型 API，跳过自动触发。');
            return false;
        }

        await this.enqueueRange({ startFloor, endFloor, source: 'auto' });
        return true;
    }

    // 任意区间跑批（自动按 batchSize 切片并持久化，支持断点续跑）
    async enqueueRange({ startFloor, endFloor, batchSize = null, source = 'manual', autoStart = true }) {
        const settings = this.settingsStore.get();
        const step = Math.max(1, Number(batchSize ?? settings.runner.batchSize ?? 20));
        const s = Math.max(1, Number(startFloor) || 1);
        const e = Math.max(s, Number(endFloor) || s);

        const curVaultId = this.vcs.activeVaultId;
        const curChatId = this._getCurrentChatId();
        const newJobs = [];
        for (let cur = s; cur <= e; cur += step) {
            const batchEnd = Math.min(e, cur + step - 1);
            newJobs.push({
                id: generateId('job'),
                vaultId: curVaultId,
                chatId: curChatId,
                startFloor: cur,
                endFloor: batchEnd,
                batchId: makeBatchId(cur, batchEnd),
                source,
                status: 'pending',
                error: '',
                createdAt: Date.now()
            });
        }

        this.jobs.push(...newJobs);
        this.isPaused = false;
        await this._persist();
        this._pushLog(`已加入 ${newJobs.length} 个编译批次（F${s}–F${e}）`);
        this._emit('enqueued');

        if (autoStart && !this.isRunning) {
            this.processQueue();
        }
        return newJobs;
    }

    pause() {
        this.isPaused = true;
        if (this._abortController) {
            this._abortController.abort(new Error('用户暂停'));
        }
        this._pushLog('已暂停后续批次');
        this._emit('paused');
    }

    resume() {
        this.isPaused = false;
        for (const j of this.jobs) {
            if (j.status === 'paused') j.status = 'pending';
        }
        this._pushLog('继续执行待处理批次');
        this.processQueue();
    }

    async cancelAll() {
        this.isPaused = false;
        if (this._abortController) {
            this._abortController.abort(new Error('用户取消'));
        }
        this.jobs = this.jobs.filter((j) => j.status === 'done' || j.status === 'review');
        await this._persist();
        this._pushLog('已取消全部未完成批次');
        this._emit('cancelled');
    }

    async processQueue() {
        if (this.isRunning || this.isPaused) return;
        this.isRunning = true;
        await this._acquireWakeLockIfNeeded();
        this._emit('start');

        try {
            while (!this.isPaused) {
                const activeVaultId = this.vcs.activeVaultId;
                const activeChatId = this._getCurrentChatId();
                // 严禁跨聊天取任务：只执行属于当前激活记忆库与当前聊天的待处理批次
                const nextJob = this.jobs.find((j) =>
                    j.status === 'pending'
                    && (!j.vaultId || j.vaultId === activeVaultId)
                    && (!j.chatId || !activeChatId || j.chatId === activeChatId)
                );
                if (!nextJob) break;

                nextJob.status = 'running';
                await this._persist();
                this._emit('job-start');

                this._abortController = new AbortController();
                try {
                    const messages = typeof this._messageProvider === 'function' ? this._messageProvider() : [];
                    const result = await this.executeSingleBatch({
                        startFloor: nextJob.startFloor,
                        endFloor: nextJob.endFloor,
                        messages,
                        source: nextJob.source,
                        expectedVaultId: nextJob.vaultId || activeVaultId,
                        expectedChatId: nextJob.chatId || activeChatId,
                        signal: this._abortController.signal
                    });

                    nextJob.status = result.queuedForReview ? 'review' : 'done';
                    nextJob.elapsedMs = result.elapsedMs;
                    nextJob.summary = result.summary;
                    await this._persist();
                    if (result.switchedContext) break;
                } catch (err) {
                    if (this.isPaused) {
                        nextJob.status = 'paused';
                        await this._persist();
                        break;
                    }
                    nextJob.status = 'failed';
                    nextJob.error = String(err?.message || err);
                    await this._persist();
                    this._pushLog(`批次 ${nextJob.batchId} 失败：${nextJob.error}`);
                    break;
                } finally {
                    this._abortController = null;
                }
            }
        } finally {
            this.isRunning = false;
            await this._releaseWakeLock();
            this._emit('idle');
        }
    }

    // 核心四段式编译执行器（也可在单测中注入 customChangeset 或 mock fetchImpl 直接测试）
    async executeSingleBatch({
        startFloor,
        endFloor,
        messages = [],
        source = 'auto',
        customChangeset = null,
        expectedVaultId = null,
        expectedChatId = '',
        signal = null
    }) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const settings = this.settingsStore.get();
        const batchId = makeBatchId(startFloor, endFloor);
        const rawRelPath = makeRawRelPath(startFloor, endFloor);

        await this.vaultManager.init();
        const head = await this.vcs.getHeadCommit();
        if (!head) {
            throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
        }
        const targetVaultId = expectedVaultId || head.vaultId;
        const targetChatId = expectedChatId || this._getCurrentChatId();
        if (!this._isSameChatAndVault(targetVaultId, targetChatId)) {
            throw new Error('当前聊天已切换，取消执行旧聊天编译任务以防串库');
        }

        // Step 0：切出只读 raw/chats/fXXXX-YYYY.md，同时按自定义闭合标签过滤清洗文本供副模型抽取
        this._pushLog(`[${batchId}] Step 0: 生成只读原文切片 ${rawRelPath}`);
        const stripTags = settings?.prompts?.stripTags;
        const rawMarkdown = formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize: false });
        const cleanedBatchForLlm = formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize: true, stripTags });

        // Step 1：副 API 结构化抽取（带失败重试阶梯：拒答/截断时先回退纯净内置框架，再对半切分批次重试，绝不跳楼推进游标）
        const tStep1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let changeset = customChangeset;
        if (!changeset) {
            this._pushLog(`[${batchId}] Step 1: 调用副模型抽取结构化变更 JSON（清洗后 ${cleanedBatchForLlm.length} 字符）`);
            const headFilesForBrief = await this.vcs.getActiveFiles().catch(() => null);
            const stContext = this.stContextProvider ? this.stContextProvider() : null;
            const extractProfile = this.settingsStore.getProfileForTask('extract');
            const apiKey = await this.settingsStore.getApiKey(extractProfile?.id);

            const callAndParse = async (sliceRaw, sliceBatchId, effectiveSettings) => {
                const entityIndex = buildEntityBriefTable(this.vaultManager, 120, headFilesForBrief, {
                    rawBatchText: sliceRaw
                });
                const promptMessages = buildExtractionMessages({
                    rawBatch: sliceRaw,
                    batchId: sliceBatchId,
                    entityIndex,
                    settings: effectiveSettings,
                    stContext
                });
                const rawJsonText = await chatCompletion({
                    profile: extractProfile,
                    apiKey,
                    messages: promptMessages,
                    responseFormatJson: true,
                    connectionMode: effectiveSettings.api.connectionMode,
                    stContext,
                    useStProxy: effectiveSettings.api.useStProxy,
                    fetchImpl: this.fetchImpl,
                    signal
                });
                return parseAndValidateChangeset(rawJsonText, sliceBatchId);
            };

            const isContentRefusalErr = (err) => {
                const m = String(err?.message || err || '');
                return /prohibited|prohibited_content|recitation|block_reason|content_filter|safety|policy|blocked|refus|拒绝|审查|拦截/i.test(m);
            };
            const isFormatOrEmptyErr = (err) => {
                const m = String(err?.message || err || '');
                return /JSON|为空|截断|不完整|格式不合法/i.test(m);
            };

            const mergeSplitChangesets = (firstCs, secondCs, mergedBatchId) => ({
                batch_id: mergedBatchId,
                story_time: {
                    start: firstCs.story_time?.start || secondCs.story_time?.start || '',
                    end: secondCs.story_time?.end || firstCs.story_time?.end || ''
                },
                locations: Array.from(new Set([...(firstCs.locations || []), ...(secondCs.locations || [])])),
                episode_summary: [firstCs.episode_summary, secondCs.episode_summary].filter(Boolean).join('\n'),
                active_cast: secondCs.active_cast?.length ? secondCs.active_cast : (firstCs.active_cast || []),
                events: [...(firstCs.events || []), ...(secondCs.events || [])],
                entity_ops: [...(firstCs.entity_ops || []), ...(secondCs.entity_ops || [])],
                new_entities: [...(firstCs.new_entities || []), ...(secondCs.new_entities || [])],
                foreshadowing_ops: [...(firstCs.foreshadowing_ops || []), ...(secondCs.foreshadowing_ops || [])],
                loop_audit: [...(firstCs.loop_audit || []), ...(secondCs.loop_audit || [])],
                conflicts: [...(firstCs.conflicts || []), ...(secondCs.conflicts || [])]
            });

            // 递归对半拆分抽取（最多拆 2 层，例如 20 -> 10 -> 5 楼），打散高密度敏感段落或长输出截断
            const extractWithSplit = async (segStart, segEnd, effSettings, depth = 0) => {
                const segId = makeBatchId(segStart, segEnd);
                const segRaw = (segStart === startFloor && segEnd === endFloor)
                    ? cleanedBatchForLlm
                    : formatRawBatchMarkdown(messages, segStart, segEnd, { sanitize: true, stripTags });
                try {
                    return await callAndParse(segRaw, segId, effSettings);
                } catch (segErr) {
                    if (signal?.aborted || depth >= 2 || (segEnd - segStart + 1) < 4) {
                        throw segErr;
                    }
                    if (!isContentRefusalErr(segErr) && !isFormatOrEmptyErr(segErr)) {
                        throw segErr;
                    }
                    const mid = Math.floor((segStart + segEnd) / 2);
                    const idA = makeBatchId(segStart, mid);
                    const idB = makeBatchId(mid + 1, segEnd);
                    this._pushLog(`[${segId}] ⚠ 自动对半切分为 ${idA} 与 ${idB} 重试抽取`);
                    const csA = await extractWithSplit(segStart, mid, effSettings, depth + 1);
                    const csB = await extractWithSplit(mid + 1, segEnd, effSettings, depth + 1);
                    return mergeSplitChangesets(csA, csB, segId);
                }
            };

            try {
                changeset = await callAndParse(cleanedBatchForLlm, batchId, settings);
            } catch (firstErr) {
                const refusal = isContentRefusalErr(firstErr);
                const fmtErr = isFormatOrEmptyErr(firstErr);
                if (signal?.aborted || (!refusal && !fmtErr)) throw firstErr;

                const hasStPreset = Boolean(settings?.prompts?.stPreset?.enabled);
                const fallbackSettings = hasStPreset
                    ? { ...settings, prompts: { ...settings.prompts, stPreset: { ...settings.prompts.stPreset, enabled: false } } }
                    : settings;

                let recovered = false;
                if (refusal) {
                    // 内容审查/PROHIBITED_CONTENT 拒答：优先保留当前预设对半切分打散密度，避免直接关闭破甲预设裸奔
                    if ((endFloor - startFloor + 1) >= 4) {
                        const mid = Math.floor((startFloor + endFloor) / 2);
                        const idA = makeBatchId(startFloor, mid);
                        const idB = makeBatchId(mid + 1, endFloor);
                        this._pushLog(`[${batchId}] ⚠ 触发内容安全拦截（${firstErr.message.slice(0, 60)}），保留当前预设对半切分为 ${idA} 与 ${idB} 重试`);
                        try {
                            const csA = await extractWithSplit(startFloor, mid, settings, 1);
                            const csB = await extractWithSplit(mid + 1, endFloor, settings, 1);
                            changeset = mergeSplitChangesets(csA, csB, batchId);
                            recovered = true;
                        } catch { /* 若仍被拒再进入兜底 */ }
                    }
                    if (!recovered && hasStPreset) {
                        this._pushLog(`[${batchId}] ⚠ 保留预设对半重试仍被拦截，尝试回退纯净编目框架兜底`);
                        try {
                            changeset = await extractWithSplit(startFloor, endFloor, fallbackSettings, 0);
                            recovered = true;
                        } catch { /* throw firstErr below */ }
                    }
                } else {
                    // JSON 格式损坏或 Max Tokens 截断：优先关闭主预设排除文风干扰，再按需对半切分
                    if (hasStPreset) {
                        this._pushLog(`[${batchId}] ⚠ 主预设模式抽取失败（${firstErr.message.slice(0, 60)}），自动回退纯净编目框架重试`);
                        try {
                            changeset = await callAndParse(cleanedBatchForLlm, batchId, fallbackSettings);
                            recovered = true;
                        } catch { /* 继续进入对半切分重试 */ }
                    }
                    if (!recovered && (endFloor - startFloor + 1) >= 4) {
                        const mid = Math.floor((startFloor + endFloor) / 2);
                        const idA = makeBatchId(startFloor, mid);
                        const idB = makeBatchId(mid + 1, endFloor);
                        this._pushLog(`[${batchId}] ⚠ 自动对半切分为 ${idA} 与 ${idB} 重试抽取`);
                        const csA = await extractWithSplit(startFloor, mid, fallbackSettings, 1);
                        const csB = await extractWithSplit(mid + 1, endFloor, fallbackSettings, 1);
                        changeset = mergeSplitChangesets(csA, csB, batchId);
                        recovered = true;
                    }
                }

                if (!recovered) throw firstErr;
            }
        }
        const step1Sec = (((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tStep1) / 1000).toFixed(1);

        // Step 2：代码级确定性合并（含 🔒 锁保护、witnesses 防全知推导、非事实物理隔离；
        // 批量跑批期间使用本地毫秒级确定性折叠，避免多角色串行重调 API 导致耗时雪崩）
        const tStep2 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._pushLog(`[${batchId}] Step 2: 代码确定性合并与防全知校验（Step 1 用时 ${step1Sec}s）`);
        let currentFiles = await this.vcs.readTreeFiles(head.tree);

        // 区间重编：目标区间已在 compiledThrough 之内（以前编过），先按楼层标记摘除该区间的
        // 旧事实再合并新 changeset，否则旧错事实永不消失、新旧还会重复累积。
        // 只摘引用楼层落在区间内的行，别区间的事实一条不动。
        const isRecompileRange = endFloor <= Number(head.compiledThrough || 0);
        if (isRecompileRange) {
            const purged = purgeFloorRangeFromFiles(currentFiles, startFloor, endFloor);
            if (purged.removed > 0) {
                this._pushLog(`[${batchId}] 区间重编：已先摘除旧区间 ${purged.removed} 条带楼层标记的内容，再写入新结果`);
                currentFiles = purged.files;
            }
        }

        // Step 2 必须是纯代码合并：不再传 polishFn，副模型润色/折叠已拆到独立预算整理组件
        const polishFn = null;

        const merged = await mergeChangeset({
            currentFiles,
            changeset,
            rawRelPath,
            rawMarkdown,
            floorRange: [startFloor, endFloor],
            settings,
            polishFn,
            recompileRange: isRecompileRange
        });

        for (const pLog of merged.protectedLogs) {
            this._pushLog(`[${batchId}] 🔒 ${pLog}`);
        }
        const step2Ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tStep2);

        // Step 3：影子库双重体检（C++ wiki_lint + JS rp_lint）与风控分流
        this._pushLog(`[${batchId}] Step 3: StagingVault 影子库双重体检（Step 2 用时 ${step2Ms}ms）`);
        const staging = this.vaultManager.createStagingVault();
        const rawHashes = {};
        for (const [k, v] of Object.entries(merged.nextFiles)) {
            if (k.startsWith('raw/')) rawHashes[k] = sha256HexSync(v);
        }
        this.vaultManager.loadFilesIntoVault(staging, merged.nextFiles, rawHashes);

        const combinedLint = runCombinedLint({
            stagingVault: staging,
            currentFiles,
            nextFiles: merged.nextFiles,
            changeset,
            maxValidFloor: Math.max(endFloor, messages.length),
            canonicalAliases: settings?.prompts?.canonicalAliases || []
        });

        const gate = evaluateReviewGate({
            combinedLint,
            mergerRiskSignals: merged.riskSignals,
            settings
        });

        const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
        const compiledThrough = Math.max(Number(head.compiledThrough || 0), endFloor);

        // 落盘前硬校验：编译期间若切换了聊天，绝不激活旧库、绝不写新聊天的 chatMetadata、绝不隐藏新聊天的楼层；
        // 把成果安全封存至原 vault 的待审队列，切回原聊天后一键合入不浪费 API 费用。
        const switchedContext = !this._isSameChatAndVault(targetVaultId, targetChatId);
        if (gate.needsReview || switchedContext) {
            // 绝不移动主库 HEAD！销毁影子实例，存入原库待审队列等待人工确认
            staging.dispose();
            const reasons = switchedContext
                ? ['编译期间检测到已切换聊天，为防串库已安全封存至原聊天待审队列', ...(gate.reasons || [])]
                : gate.reasons;
            const reviewItem = {
                id: generateId('rev'),
                vaultId: head.vaultId,
                chatId: targetChatId,
                parentCommitId: head.commitId,
                batchId,
                floorRange: [startFloor, endFloor],
                compiledThrough,
                source,
                createdAt: Date.now(),
                reasons,
                lintReport: combinedLint,
                fileDiffs: merged.fileDiffs,
                protectedLogs: merged.protectedLogs,
                changeset
            };
            this.reviews.unshift(reviewItem);
            await this._persist();
            this._pushLog(`[${batchId}] ${switchedContext ? '检测到聊天已切换，已安全封存至原库待审（未改动当前聊天）' : `命中审核规则，已转入【待审队列】（${reasons[0]}）`}`);
            this._emit('review-added');
            return {
                queuedForReview: true,
                switchedContext,
                reviewItem,
                lintReport: combinedLint,
                protectedLogs: merged.protectedLogs,
                elapsedMs,
                summary: switchedContext ? '已切聊安全转待审' : `待人工审核：${reasons[0]}`
            };
        }

        // 落盘前并发冲突护栏：若编译期间用户在同聊天手动编辑了词条（HEAD 已移动），自动走三方行级合并保留人工修改
        let finalFilesToCommit = merged.nextFiles;
        let effectiveParentId = head.commitId;
        let effectiveStaging = staging;
        const liveHead = await this.vcs.getHeadCommit();
        if (liveHead && liveHead.vaultId === head.vaultId && liveHead.commitId !== head.commitId) {
            const liveFiles = await this.vcs.readTreeFiles(liveHead.tree);
            const reconciled = { ...liveFiles };
            const allKeys = new Set([...Object.keys(liveFiles), ...Object.keys(merged.nextFiles)]);
            for (const k of allKeys) {
                if (merged.nextFiles[k] === currentFiles[k]) continue;
                reconciled[k] = threeWayMergeFile(currentFiles[k], liveFiles[k], merged.nextFiles[k]);
            }
            finalFilesToCommit = reconciled;
            effectiveParentId = liveHead.commitId;
            staging.dispose();
            effectiveStaging = null;
            this._pushLog(`[${batchId}] 检测到编译期间有手动编辑，已自动三方合并保留你的修改`);
        }

        // 无高风险 & 0 ERROR & 仍在同一聊天：自动晋升 StagingVault -> MainVault，生成新 Commit 与二进制快照
        const boundaryAnchor = computeFloorBoundaryAnchor(messages, compiledThrough);
        const commit = await this.vcs.createCommit({
            vaultId: head.vaultId,
            parentId: effectiveParentId,
            chatId: targetChatId,
            filesMap: finalFilesToCommit,
            floorRange: [startFloor, endFloor],
            compiledThrough,
            source,
            summary: `${batchId}：${(changeset.episode_summary || '增量编译入库').slice(0, 70)}`,
            changeset,
            boundaryAnchor,
            stagingVault: effectiveStaging,
            activate: true
        });

        if (this._isSameChatAndVault(targetVaultId, targetChatId)) {
            if (typeof this._onCommitPersisted === 'function') {
                await this._onCommitPersisted(commit);
            }
            await this._autoHideAfterCompile(commit, batchId, { targetVaultId, targetChatId });
            this._syncEmbeddingsBackground(commit.vaultId, merged.nextFiles, batchId);
        }
        this._pushLog(`[${batchId}] 编译完成并自动入库（${elapsedMs}ms，变更 ${merged.fileDiffs.length} 个文件）`);
        return {
            queuedForReview: false,
            commit,
            lintReport: combinedLint,
            protectedLogs: merged.protectedLogs,
            elapsedMs,
            summary: commit.summary
        };
    }

    // 人工审批通过某条待审变更（支持按文件勾选与行内微调后的文件内容）
    // 安全约束：
    // 1. 强制按楼层顺序审批：同库还有更早的待审批次时拒绝合入，防止旧快照覆盖新内容
    // 2. 合入以「当前主库」为底，按文件做三方合并（见 threeWayMergeFile），绝不整库覆盖
    // 3. 合入/驳回后同步更新对应批次任务状态，避免概览里永远挂着 review
    async approveReview(reviewId, approvedDiffsMap = null, { force = false } = {}) {
        const idx = this.reviews.findIndex((r) => r.id === reviewId);
        if (idx < 0) throw new Error('待审项不存在');
        const rev = this.reviews[idx];
        if (rev.vaultId && this.vcs.activeVaultId && rev.vaultId !== this.vcs.activeVaultId) {
            throw new Error('该待审项属于其他聊天记忆库，请先切回对应聊天后再审批合入');
        }

        if (!force) {
            const earlier = this.reviews.filter((r) => r.id !== reviewId
                && (!r.vaultId || !rev.vaultId || r.vaultId === rev.vaultId)
                && Number(r.floorRange?.[0] ?? Infinity) < Number(rev.floorRange?.[0] ?? Infinity));
            if (earlier.length) {
                throw new Error(`请先审批更早的批次 ${earlier.map((r) => r.batchId).join('、')}，乱序审批会让旧内容覆盖新内容`);
            }
        }

        const head = await this.vcs.getHeadCommit();
        const baseFiles = head ? await this.vcs.readTreeFiles(head.tree) : {};
        const finalFiles = { ...baseFiles };
        const conflictPaths = [];

        if (approvedDiffsMap && typeof approvedDiffsMap === 'object') {
            // UI 勾选模式：approvedDiffsMap 是用户确认后的文件全文（以待审生成时为底）。
            // 仍须与当前主库三方合并，不能直接覆盖主库里更新的版本。
            const diffByPath = new Map((rev.fileDiffs || []).map((d) => [d.relPath, d]));
            for (const [relPath, content] of Object.entries(approvedDiffsMap)) {
                if (content === null) { delete finalFiles[relPath]; continue; }
                const d = diffByPath.get(relPath);
                const merged = d ? threeWayMergeFile(d.before, baseFiles[relPath], content) : content;
                if (d && baseFiles[relPath] !== undefined && baseFiles[relPath] !== d.before && merged !== content) conflictPaths.push(relPath);
                finalFiles[relPath] = merged;
            }
        } else if (Array.isArray(rev.fileDiffs) && rev.fileDiffs.length) {
            for (const d of rev.fileDiffs) {
                const merged = threeWayMergeFile(d.before, baseFiles[d.relPath], d.after);
                if (baseFiles[d.relPath] !== undefined && baseFiles[d.relPath] !== d.before && merged !== d.after) conflictPaths.push(d.relPath);
                if (merged === undefined) delete finalFiles[d.relPath];
                else finalFiles[d.relPath] = merged;
            }
        } else if (rev.nextFiles) {
            // 旧版待审项（存有整库快照）：逐文件三方合并兜底，避免整库 Object.assign 覆盖
            for (const [relPath, content] of Object.entries(rev.nextFiles)) {
                if (baseFiles[relPath] === content) continue;
                finalFiles[relPath] = threeWayMergeFile(undefined, baseFiles[relPath], content);
            }
        }

        if (conflictPaths.length) {
            this._pushLog(`[${rev.batchId}] 有 ${conflictPaths.length} 个文件与当前主库有分叉，已按小节并集合入：${conflictPaths.join('、')}`);
        }

        const nextCompiled = Math.max(Number(head?.compiledThrough || 0), Number(rev.compiledThrough || 0));
        const { filesMap: reconciledFiles } = reconcileLedgerWithMarkdownDiff(baseFiles, finalFiles, {
            removedPromiseMode: 'delete',
            currentFloor: nextCompiled
        });
        const curMsgs = typeof this._messageProvider === 'function' ? this._messageProvider() : [];
        const boundaryAnchor = computeFloorBoundaryAnchor(curMsgs, nextCompiled) || head?.boundaryAnchor || null;
        const commit = await this.vcs.createCommit({
            vaultId: rev.vaultId || head?.vaultId,
            parentId: head?.commitId || rev.parentCommitId,
            chatId: rev.chatId || this._getCurrentChatId(),
            filesMap: reconciledFiles,
            floorRange: rev.floorRange,
            compiledThrough: nextCompiled,
            source: rev.source || 'auto',
            summary: `[已审] ${rev.batchId}：${(rev.changeset?.episode_summary || '人工审核入库').slice(0, 64)}`,
            changeset: rev.changeset,
            boundaryAnchor,
            activate: true
        });

        this.reviews.splice(idx, 1);
        const job = this.jobs.find((j) => j.batchId === rev.batchId && j.status === 'review');
        if (job) { job.status = 'done'; job.summary = `已审批合入 ${rev.batchId}`; }
        await this._persist();
        if (typeof this._onCommitPersisted === 'function') {
            await this._onCommitPersisted(commit);
        }
        await this._autoHideAfterCompile(commit, rev.batchId, {
            targetVaultId: commit.vaultId,
            targetChatId: commit.chatId || this._getCurrentChatId()
        });
        this._syncEmbeddingsBackground(commit.vaultId, reconciledFiles, rev.batchId);
        this._pushLog(`已审批合入 ${rev.batchId}`);
        this._emit('review-resolved');
        return commit;
    }

    // 编译/审批落盘后，若用户已绑定外接远端向量模型，则在后台静默增量补算新增/变更页面的向量索引
    _syncEmbeddingsBackground(vaultId, filesMap, label = '') {
        if (!this.embeddingIndex?.isEnabled() || !vaultId || !filesMap) return;
        this.embeddingIndex.syncVaultEmbeddings({
            vaultId,
            filesMap,
            maxToCompute: 24,
            timeoutMs: 25000
        }).then((res) => {
            if (res?.ok && res.computed > 0) {
                const prefix = label ? `[${label}] ` : '';
                this._pushLog(`${prefix}外接向量增量同步完成：新增/更新 ${res.computed} 页（${res.dim} 维）`);
            }
        }).catch((err) => {
            this._pushLog(`外接向量增量同步跳过：${err?.message || err}`);
        });
    }

    // 编译/审批落盘后，按开关自动隐藏已总结且超出 overlap 缓冲的旧楼层（对应酒馆 /hide）并记账
    async _autoHideAfterCompile(commit, label = '', { targetVaultId = null, targetChatId = '' } = {}) {
        const settings = this.settingsStore.get();
        if (settings?.runner?.autoHideCompiledFloors === false) return null;
        if (!this._isSameChatAndVault(targetVaultId || commit?.vaultId, targetChatId || commit?.chatId || '')) {
            return null;
        }
        const compiledThrough = Number(commit?.compiledThrough ?? 0);
        if (compiledThrough <= 0) return null;
        const stContext = this.stContextProvider ? this.stContextProvider() : null;
        if (!stContext || !Array.isArray(stContext.chat)) return null;
        const keepFloors = resolveAutoHideKeepFloors(settings);
        try {
            const res = await applyAutoHideInHost(stContext, { compiledThrough, overlap: keepFloors });
            if (res.ok && res.hiddenCount > 0) {
                if (commit?.commitId) {
                    await this.vcs.recordHiddenRanges(commit.commitId, res.ranges);
                }
                const rangeText = formatAutoHideRanges(res.ranges);
                const prefix = label ? `[${label}] ` : '';
                this._pushLog(`${prefix}已自动隐藏 ${res.hiddenCount} 楼（酒馆 ${rangeText}，保留最近 ${keepFloors} 楼不隐藏）`);
            }
            return { ...res, keepFloors, overlap: keepFloors };
        } catch (err) {
            this._pushLog(`自动隐藏已编译楼层跳过：${err?.message || err}`);
            return null;
        }
    }

    // 手动一键按当前编译进度隐藏已总结楼层（保留最近 autoHideKeepFloors 楼）
    async hideCompiledFloorsNow() {
        const head = await this.vcs.getHeadCommit();
        const compiledThrough = Number(head?.compiledThrough ?? 0);
        if (compiledThrough <= 0) {
            return { ok: false, hiddenCount: 0, ranges: [], reason: '尚无已编译楼层' };
        }
        const stContext = this.stContextProvider ? this.stContextProvider() : null;
        if (!stContext || !Array.isArray(stContext.chat)) {
            return { ok: false, hiddenCount: 0, ranges: [], reason: '未检测到酒馆聊天上下文' };
        }
        const keepFloors = resolveAutoHideKeepFloors(this.settingsStore.get());
        const res = await applyAutoHideInHost(stContext, { compiledThrough, overlap: keepFloors });
        if (res.ok && res.hiddenCount > 0) {
            await this.vcs.recordHiddenRanges(head.commitId, res.ranges);
            this._pushLog(`手动隐藏已编译楼层：共 ${res.hiddenCount} 楼（酒馆 ${formatAutoHideRanges(res.ranges)}，保留最近 ${keepFloors} 楼不隐藏）`);
        }
        return { ...res, keepFloors, overlap: keepFloors };
    }

    // 时光机回滚到更早版本时，自动取消本插件超出新 compiledThrough-keepFloors 的差额隐藏，防止 Wiki 与原文两头盲区
    async unhideAfterRollback(targetCommit) {
        if (!targetCommit?.vaultId) return { ok: true, unhiddenCount: 0, ranges: [] };
        const stContext = this.stContextProvider ? this.stContextProvider() : null;
        if (!stContext || !Array.isArray(stContext.chat)) return { ok: false, unhiddenCount: 0, ranges: [] };
        const pluginHidden = await this.vcs.getVaultHiddenRanges(targetCommit.vaultId);
        if (!pluginHidden.length) return { ok: true, unhiddenCount: 0, ranges: [] };
        const keepFloors = resolveAutoHideKeepFloors(this.settingsStore.get());
        const keepHiddenBeforeIdx = Math.max(0, Number(targetCommit.compiledThrough || 0) - keepFloors);
        const deltaRanges = extractRangesFrom(pluginHidden, keepHiddenBeforeIdx);
        if (!deltaRanges.length) return { ok: true, unhiddenCount: 0, ranges: [] };
        const res = await applyUnhideRangesInHost(stContext, deltaRanges);
        if (res.ok && res.unhiddenCount > 0) {
            // 从插件独立隐藏账本中扣减已恢复的区间，避免用户日后手动 /hide 该区间时被插件误恢复
            await this.vcs.removeVaultHiddenRanges(targetCommit.vaultId, res.ranges);
            this._pushLog(`回滚联动：已自动恢复 ${res.unhiddenCount} 楼原文显示（酒馆 ${formatAutoHideRanges(res.ranges)}）`);
        }
        return res;
    }

    // 一键撤销本插件在当前聊天中造成的全部隐藏（绝不碰用户手动 /hide 的楼层）
    async unhideAllByWikicore() {
        const vaultId = this.vcs.activeVaultId;
        if (!vaultId) return { ok: false, unhiddenCount: 0, ranges: [], reason: '当前聊天未绑定记忆库' };
        const stContext = this.stContextProvider ? this.stContextProvider() : null;
        if (!stContext || !Array.isArray(stContext.chat)) {
            return { ok: false, unhiddenCount: 0, ranges: [], reason: '未检测到酒馆聊天上下文' };
        }
        const pluginHidden = await this.vcs.getVaultHiddenRanges(vaultId);
        if (!pluginHidden.length) {
            return { ok: true, unhiddenCount: 0, ranges: [], reason: '本插件尚未隐藏过当前聊天的楼层' };
        }
        const res = await applyUnhideRangesInHost(stContext, pluginHidden);
        await this.vcs.clearVaultHiddenRanges(vaultId);
        if (res.ok && res.unhiddenCount > 0) {
            this._pushLog(`已恢复本插件隐藏的全部 ${res.unhiddenCount} 楼（酒馆 ${formatAutoHideRanges(res.ranges)}）`);
        }
        return res;
    }

    // 独立预算整理（与批次写入完全分离）：把超预算人物页的最旧事实无损搬到归档页，
    // 以一笔独立 commit 落库。budgets 支持 byTitle 点名 / byTier / byCategory / defaultKeepFacts。
    async runCompactionPass({ budgets = {} } = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) return { report: [], commit: null };
        const files = await this.vcs.readTreeFiles(head.tree);
        const { files: nextFiles, report } = compactVaultFiles(files, budgets);
        if (!report.length) {
            this._pushLog('预算整理：没有页面超预算，未做任何变更');
            return { report, commit: null };
        }
        const commit = await this.vcs.createCommit({
            vaultId: head.vaultId,
            parentId: head.commitId,
            filesMap: nextFiles,
            floorRange: [0, Number(head.compiledThrough || 0)],
            compiledThrough: Number(head.compiledThrough || 0),
            source: 'compaction',
            summary: `预算整理：${report.map((r) => `${r.title} 搬归档 ${r.moved} 条`).join('；').slice(0, 64)}`,
            activate: true
        });
        if (typeof this._onCommitPersisted === 'function') {
            await this._onCommitPersisted(commit);
        }
        this._syncEmbeddingsBackground(commit.vaultId, nextFiles, '预算整理');
        this._pushLog(`预算整理完成：${report.length} 页已整理（无损搬家，可单独回滚此 commit）`);
        this._emit('compaction-done');
        return { report, commit };
    }

    // 检查是否存在旧版拆分产生的 *-archive.md 人物归档页
    async getLegacyArchiveStatus() {
        const head = await this.vcs.getHeadCommit();
        if (!head) return { count: 0, paths: [] };
        const files = await this.vcs.readTreeFiles(head.tree);
        const paths = listLegacyArchivePaths(files);
        return { count: paths.length, paths };
    }

    // 将旧版 *-archive.md 无损合回对应人物主页「已知事实」，独立 commit 落库可随时回滚
    async runMergeArchivesPass() {
        const head = await this.vcs.getHeadCommit();
        if (!head) return { report: [], commit: null };
        const files = await this.vcs.readTreeFiles(head.tree);
        const { files: nextFiles, report } = mergeArchivesIntoMainPages(files);
        if (!report.length) {
            this._pushLog('归档合并：当前没有可合并的旧版归档页');
            return { report, commit: null };
        }
        const totalRestored = report.reduce((acc, r) => acc + r.restored, 0);
        const commit = await this.vcs.createCommit({
            vaultId: head.vaultId,
            parentId: head.commitId,
            filesMap: nextFiles,
            floorRange: head.floorRange || [0, Number(head.compiledThrough || 0)],
            compiledThrough: Number(head.compiledThrough || 0),
            source: 'merge-archive',
            summary: `合并旧归档页回主页：${report.length} 名角色（恢复 ${totalRestored} 条）`,
            activate: true
        });
        if (typeof this._onCommitPersisted === 'function') {
            await this._onCommitPersisted(commit);
        }
        this._syncEmbeddingsBackground(commit.vaultId, nextFiles, '归档合并');
        this._pushLog(`已将 ${report.length} 个旧归档页无损合回人物主页（共 ${totalRestored} 条，可在时光机回滚）`);
        this._emit('compaction-done');
        return { report, commit };
    }

    // 整卷归档（与批次写入完全分离）：把攒够一卷的幕摘要交给副模型（模板 ③），
    // 提炼成一页 wiki/arcs/arc-XXXX-YYYY.md，以一笔独立 commit 落库。
    // 只读幕摘要、不碰实体页与原始楼层；已归档区间自动跳过，错了可单独回滚此 commit。
    async getArcStatus({ episodesPerArc = null } = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) return { totalEpisodes: 0, archivedCount: 0, readyGroups: [], pendingEpisodes: [] };
        const settings = this.settingsStore.get();
        const perArc = Math.max(2, Number(episodesPerArc ?? settings?.runner?.arcRemindEpisodes ?? 8));
        const files = await this.vcs.readTreeFiles(head.tree);
        const plan = planArcGroups(files, { episodesPerArc: perArc });
        return { ...plan, episodesPerArc: perArc };
    }

    async runArcCompilationPass({ episodesPerArc = null } = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
        const settings = this.settingsStore.get();
        const perArc = Math.max(2, Number(episodesPerArc ?? settings?.runner?.arcRemindEpisodes ?? 8));
        const files = await this.vcs.readTreeFiles(head.tree);
        const plan = planArcGroups(files, { episodesPerArc: perArc });
        if (!plan.readyGroups.length) {
            const msg = plan.totalEpisodes === 0
                ? '整卷归档：还没有幕摘要，先跑几批编译再来结卷'
                : `整卷归档：未归档 ${plan.pendingEpisodes.length} 幕，未满一卷（${perArc} 幕），再攒攒`;
            this._pushLog(msg);
            return { report: [], commit: null, plan };
        }
        if (!(await this.settingsStore.hasConfiguredApi())) {
            throw new Error('整卷归档需要副模型 API，请先在 API 页签配好再结卷');
        }
        const extractProfile = this.settingsStore.getProfileForTask('extract');
        const apiKey = await this.settingsStore.getApiKey(extractProfile?.id);
        const nextFiles = { ...files };
        const report = [];
        const wasRunning = this.isRunning;
        this.isRunning = true;
        this.activeTaskLabel = `整卷归档 (0/${plan.readyGroups.length})`;
        this.activeTaskProgress = 1;
        this._emit('state');
        try {
            for (let gi = 0; gi < plan.readyGroups.length; gi++) {
                const group = plan.readyGroups[gi];
                this.activeTaskLabel = `整卷归档 (${gi + 1}/${plan.readyGroups.length}) · F${group.startFloor}–F${group.endFloor}`;
                this.activeTaskProgress = Math.round(((gi + 0.5) / plan.readyGroups.length) * 100);
                this._pushLog(`[整卷归档] 正在提炼 F${group.startFloor}–F${group.endFloor}（${group.episodes.length} 幕）…`);
                const stContext = this.stContextProvider ? this.stContextProvider() : null;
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
                        fetchImpl: this.fetchImpl
                    })
                });
                nextFiles[built.relPath] = built.markdown;
                report.push({ relPath: built.relPath, startFloor: group.startFloor, endFloor: group.endFloor, episodes: group.episodes.length, summary: built.summary });
                this.activeTaskProgress = Math.round(((gi + 1) / plan.readyGroups.length) * 100);
                this._pushLog(`[整卷归档] F${group.startFloor}–F${group.endFloor} 已生成`);
            }
            // 搭车整卷归档做一次低频宏观待办清理：对照本卷摘要批量核销或作废翻篇旧账，异常绝不阻断结卷
            let arcCleanedLoops = 0;
            try {
                const ledger = loadOrBootstrapLedger(nextFiles);
                const pendingLoops = (ledger.items || []).filter((x) => x.status === 'open' || x.status === 'progressed' || x.status === 'dormant');
                if (pendingLoops.length > 0) {
                    const combinedSummary = report.map((r) => `【F${r.startFloor}–F${r.endFloor}】\n${r.summary || ''}`).join('\n\n');
                    const stContext = this.stContextProvider ? this.stContextProvider() : null;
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
                        fetchImpl: this.fetchImpl
                    });
                    const auditDecisions = parseArcLoopAuditResult(rawAudit);
                    if (auditDecisions.length > 0) {
                        const applied = applyLoopAuditDecisions(ledger, auditDecisions, {
                            floorRange: [report[0].startFloor, report[report.length - 1].endFloor]
                        });
                        arcCleanedLoops = applied.filter((x) => x.action === 'resolved' || x.action === 'expired').length;
                        if (applied.length > 0) {
                            nextFiles[LOOPS_LEDGER_PATH] = serializeLedger(ledger);
                            syncLedgerToMarkdownFiles(ledger, nextFiles);
                            this._pushLog(`[整卷归档] 宏观待办审计完成：清理 ${arcCleanedLoops} 条已完结/作废旧项`);
                        }
                    }
                }
            } catch (auditErr) {
                this._pushLog(`[整卷归档] 宏观待办审计跳过（不影响结卷）：${auditErr?.message || auditErr}`);
            }

            const commit = await this.vcs.createCommit({
                vaultId: head.vaultId,
                parentId: head.commitId,
                filesMap: nextFiles,
                floorRange: [report[0].startFloor, report[report.length - 1].endFloor],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'arc',
                summary: `整卷归档：${report.map((r) => `F${r.startFloor}–F${r.endFloor}`).join('、')}${arcCleanedLoops ? `（清理 ${arcCleanedLoops} 条旧待办）` : ''}`,
                activate: true
            });
            if (typeof this._onCommitPersisted === 'function') {
                await this._onCommitPersisted(commit);
            }
            this._syncEmbeddingsBackground(commit.vaultId, nextFiles, '整卷归档');
            this._pushLog(`整卷归档完成：${report.length} 卷已落库（可去时光机单独回滚此笔）`);
            this._emit('arc-done');
            return { report, commit, plan };
        } finally {
            this.isRunning = wasRunning;
            this.activeTaskLabel = '';
            this.activeTaskProgress = 0;
            this._emit('state');
        }
    }

    // 人物画像综合刷新（与逐批流式写入彻底解耦）：
    // 通读角色全部/近期已知事实（含归档页）+ 其他角色对 TA 的双向关系 + 未回收伏笔，
    // 整块重写「核心设定 / 当前状态 / 人际关系 / 未兑现约定」，自动清理僵尸键、脏 status 与化石关系，
    // 绝不修改原始事实，以一笔独立 commit（source: 'profile-sync'）落库，随时可回滚。
    async getProfileSynthesisStatus({ minFacts = 4 } = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) return { candidates: [], staleCount: 0, totalCandidates: 0 };
        const files = await this.vcs.readTreeFiles(head.tree);
        const candidates = listSynthesisCandidates(files, { minFacts, onlyStale: false, maxCharacters: 0 });
        const staleCount = candidates.filter((c) => c.isStale).length;
        return { candidates, staleCount, totalCandidates: candidates.length };
    }

    async runProfileSynthesisPass({
        relPaths = null,
        minFacts = 4,
        maxCharacters = 15,
        onlyStale = false,
        callModelOverride = null,
        onProgress = null
    } = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) throw new Error('当前未初始化记忆库，请先初始化或启动冷启动向导');
        const settings = this.settingsStore.get();
        const files = await this.vcs.readTreeFiles(head.tree);

        let targetPaths;
        if (Array.isArray(relPaths) && relPaths.length > 0) {
            targetPaths = relPaths.filter((p) => typeof files[p] === 'string');
        } else {
            const cands = listSynthesisCandidates(files, { minFacts, onlyStale, maxCharacters });
            targetPaths = cands.map((c) => c.relPath);
        }
        if (!targetPaths.length) {
            this._pushLog('人物画像刷新：没有需要刷新的活跃人物页');
            return { report: [], commit: null };
        }

        let callModel = callModelOverride;
        if (!callModel) {
            if (!(await this.settingsStore.hasConfiguredApi())) {
                throw new Error('人物画像综合刷新需要副模型 API，请先在 API 页签配好再运行');
            }
            const profile = this.settingsStore.getProfileForTask('polish') || this.settingsStore.getProfileForTask('extract');
            const apiKey = await this.settingsStore.getApiKey(profile?.id);
            callModel = async ({ messages }) => chatCompletion({
                profile,
                apiKey,
                messages,
                responseFormatJson: true,
                connectionMode: settings.api.connectionMode,
                stContext: this.stContextProvider ? this.stContextProvider() : null,
                useStProxy: settings.api.useStProxy,
                fetchImpl: this.fetchImpl
            });
        }

        const nextFiles = { ...files };
        const report = [];
        const wasRunning = this.isRunning;
        this.isRunning = true;
        this.activeTaskLabel = `人物画像刷新 (0/${targetPaths.length})`;
        this.activeTaskProgress = 1;
        this._emit('state');
        try {
            for (let i = 0; i < targetPaths.length; i++) {
                const rp = targetPaths[i];
                const shortName = rp.split('/').pop().replace(/\.md$/, '');
                this.activeTaskLabel = `人物画像刷新 (${i + 1}/${targetPaths.length}) · ${shortName}`;
                this.activeTaskProgress = Math.round(((i + 0.5) / targetPaths.length) * 100);
                if (typeof onProgress === 'function') {
                    try { onProgress({ index: i, total: targetPaths.length, relPath: rp }); } catch { /* ignore */ }
                }
                this._pushLog(`[画像综合] (${i + 1}/${targetPaths.length}) 正在综合整理 ${shortName} …`);
                // 传入实时更新的 nextFiles，使后刷新的角色（如主角）可看到刚刷新好的对方双向关系
                const res = await synthesizeCharacterProfile({
                    relPath: rp,
                    files: nextFiles,
                    settings,
                    stContext: this.stContextProvider ? this.stContextProvider() : null,
                    callModel
                });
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
                    this.activeTaskProgress = Math.round(((i + 1) / targetPaths.length) * 100);
                    this._pushLog(`[画像综合] ${res.title} 已刷新（${res.updatedSections.join('/')}，未兑现约定 ${res.synth.open_promises.length} 条）`);
                } else {
                    this._pushLog(`[画像综合] 跳过已锁定整页：${res.title}`);
                }
            }

            if (!report.length) {
                return { report, commit: null };
            }
            const { filesMap: finalFiles } = reconcileLedgerWithMarkdownDiff(files, nextFiles, {
                removedPromiseMode: 'resolve',
                currentFloor: Number(head.compiledThrough || 0)
            });
            const commit = await this.vcs.createCommit({
                vaultId: head.vaultId,
                parentId: head.commitId,
                filesMap: finalFiles,
                floorRange: head.floorRange || [0, Number(head.compiledThrough || 0)],
                compiledThrough: Number(head.compiledThrough || 0),
                source: 'profile-sync',
                summary: `人物画像综合刷新：${report.map((r) => r.title).slice(0, 5).join('、')}${report.length > 5 ? ` 等 ${report.length} 人` : ''}`,
                activate: true
            });
            if (typeof this._onCommitPersisted === 'function') {
                await this._onCommitPersisted(commit);
            }
            this._syncEmbeddingsBackground(commit.vaultId, finalFiles, '画像刷新');
            this._pushLog(`人物画像综合刷新完成：共更新 ${report.length} 名角色（独立提交，可在时光机回滚）`);
            this._emit('profile-sync-done');
            return { report, commit };
        } finally {
            this.isRunning = wasRunning;
            this.activeTaskLabel = '';
            this.activeTaskProgress = 0;
            this._emit('state');
        }
    }

    // 全量清理配套：清空全部批次记录与待审队列（全量重建时用）
    async clearAllHistory() {
        this.jobs = [];
        this.reviews = [];
        await this._persist();
        this._emit('state');
    }

    async rejectReview(reviewId) {
        const idx = this.reviews.findIndex((r) => r.id === reviewId);
        if (idx < 0) return false;
        const [removed] = this.reviews.splice(idx, 1);
        const job = this.jobs.find((j) => j.batchId === removed.batchId && j.status === 'review');
        if (job) { job.status = 'failed'; job.summary = `已驳回 ${removed.batchId}，可重新编译该区间`; }
        await this._persist();
        this._pushLog(`已驳回待审批次 ${removed.batchId}`);
        this._emit('review-resolved');
        return true;
    }
}
