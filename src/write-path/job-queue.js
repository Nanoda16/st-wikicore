// 持久化断点异步编译队列与待审队列管理（防切后台丢任务、支持暂停/继续/取消与 WakeLock）

import {
    computeFloorBoundaryAnchor,
    createFloorSpace
} from '../engine/floors.js';
import { LOOPS_LEDGER_PATH } from '../engine/loop-ledger.js';
import { generateId, sha256HexSync } from '../storage/mini-vcs.js';
import { chatCompletion, fetchAtRequestTime } from './api-client.js';
import { runBatchExtractionPipeline } from './extraction-runner.js';
import {
    buildEntityBriefTable,
    buildExtractionMessages,
    formatRawBatchMarkdown,
    makeBatchId,
    makeRawRelPath,
    parseAndValidateChangeset
} from './extractor.js';
import { mergeChangeset, purgeFloorRangeFromFiles } from './merger.js';
import { commitVaultTransaction, formatMergeConflicts, threeWayMergeFileDetailed } from './vault-transaction.js';
import { evaluateReviewGate, runCombinedLint } from './rp-lint.js';
import {
    batchSynthesizeProfiles,
    executeArcCompilationPass,
    executeAutoHideAfterCompile,
    executeCompactionPass,
    executeHideCompiledFloorsNow,
    executeMergeArchivesPass,
    executeProfileSynthesisPass,
    executeTimelineOrganizePass,
    executeUnhideAfterRollback,
    executeUnhideAllByWikicore,
    inspectArcStatus,
    inspectLegacyArchiveStatus,
    inspectProfileSynthesisStatus,
    listProfileCandidates,
    runAutoMaintenanceHooks
} from './vault-maintenance.js';

export { threeWayMergeFile } from './vault-transaction.js';

const QUEUE_STATE_KEY = 'compile_queue_state_v1';
const REVIEWS_KEY = 'pending_reviews_v1';

function diffFileSnapshots(beforeFiles, afterFiles) {
    const paths = new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)]);
    const diffs = [];
    for (const relPath of paths) {
        const before = beforeFiles[relPath] ?? null;
        const after = afterFiles[relPath] ?? null;
        if (before === after) continue;
        diffs.push({
            relPath,
            status: before === null ? 'added' : (after === null ? 'removed' : 'modified'),
            before: before ?? '',
            after: after ?? ''
        });
    }
    return diffs;
}

export class CompileJobQueue {
    constructor({ storage, settingsStore, vcs, vaultManager, embeddingIndex = null, fetchImpl = fetchAtRequestTime, stContextProvider = null }) {
        this.storage = storage;
        this.settingsStore = settingsStore;
        this.vcs = vcs;
        this.vaultManager = vaultManager;
        this.embeddingIndex = embeddingIndex;
        this.fetchImpl = fetchImpl;
        this.stContextProvider = stContextProvider;

        this.jobs = []; // [{ id, vaultId, startFloor, endFloor, status: 'pending'|'running'|'done'|'paused'|'failed'|'review', ... }]
        this.reviews = []; // [{ id, jobId, vaultId, batchId, floorRange, createdAt, reasons, lintReport, fileDiffs, nextFiles, rawRelPath, changeset, protectedLogs }]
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
        this._activeApiMeta = null;
        this._lastCatchupLimitReached = null;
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
        const pendingCount = vaultJobs.filter((j) => j.status === 'pending' || j.status === 'paused').length;
        const completed = vaultJobs.filter((j) => j.status === 'done' || j.status === 'review').length;
        const current = vaultJobs.find((j) => j.status === 'running') || null;
        const progress = this.activeTaskLabel && this.activeTaskProgress > 0
            ? this.activeTaskProgress
            : (total > 0 ? Math.round((completed / total) * 100) : 0);
        return {
            isRunning: this.isRunning,
            isPaused: this.isPaused,
            activeTaskLabel: this.activeTaskLabel,
            activeApiMeta: this._activeApiMeta
                ? {
                    ...this._activeApiMeta,
                    waitingSeconds: Math.max(0, Math.floor((Date.now() - this._activeApiMeta.startedAt) / 1000))
                }
                : null,
            catchupLimitReached: Boolean(this._lastCatchupLimitReached),
            jobs: vaultJobs,
            reviews: vaultReviews,
            pendingCount,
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
        const savedReviews = await this.storage.get('jobs_reviews', REVIEWS_KEY);
        if (Array.isArray(savedReviews)) this.reviews = savedReviews;
        if (Array.isArray(savedJobs)) {
            // 待审项先于任务状态保存。中途退出时，已有提案的任务无需再次请求副模型。
            const reviewJobIds = new Set(this.reviews.map(r => r.jobId).filter(Boolean));
            this.jobs = savedJobs.map(job => job.status === 'running'
                ? { ...job, status: reviewJobIds.has(job.id) ? 'review' : 'pending' }
                : job);
        }
        this._emit('loaded');
    }

    _saveJobs() {
        return this.storage.set('jobs_reviews', QUEUE_STATE_KEY, this.jobs);
    }

    _saveReviews() {
        return this.storage.set('jobs_reviews', REVIEWS_KEY, this.reviews);
    }

    async _persist() {
        await this._saveJobs();
        await this._saveReviews();
    }

    // 楼层批号只表示区间。旧记录缺少任务 ID 时，仅在所属库和聊天内做唯一匹配。
    async _resolveReview(review, status, summary) {
        this.reviews = this.reviews.filter(r => r.id !== review.id);
        let job;
        if (review.jobId) {
            job = this.jobs.find(j => j.id === review.jobId && j.status === 'review');
        } else if (!Object.hasOwn(review, 'jobId')) {
            const linked = new Set(this.reviews.map(r => r.jobId).filter(Boolean));
            const matches = this.jobs.filter(j => j.status === 'review' && !linked.has(j.id)
                && j.batchId === review.batchId && j.vaultId === review.vaultId
                && (!j.chatId || !review.chatId || j.chatId === review.chatId));
            if (matches.length === 1) job = matches[0];
        }
        if (job) Object.assign(job, { status, summary });
        await this._persist();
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

        if (this.isPaused || this.vcs._bindingDepth) return false;
        const targetVault = this.vcs.activeVaultId, targetHead = this.vcs.activeHeadCommitId, targetChat = this._getCurrentChatId();
        const head = await this.vcs.getHeadCommit();
        const compiledThrough = Number(head?.compiledThrough ?? 0);
        const fs = createFloorSpace(head?.floorOffset || 0);
        const maxLiveWikiFloor = fs.getLiveBounds(messages).maxLiveWikiFloor; // 逻辑坐标系口径，兼容 /hide 与搬家前史偏移
        const batchSize = Math.max(2, Number(settings.runner.batchSize ?? 10));
        const bufferSize = Math.max(0, Number(settings.runner.bufferSize ?? 4));

        if (maxLiveWikiFloor - compiledThrough < batchSize + bufferSize) {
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

        // Calls can overlap across MESSAGE_RECEIVED / generation events while API configuration is loading.
        if (this.isPaused || this.vcs._bindingDepth || targetVault !== this.vcs.activeVaultId || targetHead !== this.vcs.activeHeadCommitId ||
            targetChat !== this._getCurrentChatId() || this.jobs.some(j => j.vaultId === targetVault && ['pending','running','paused'].includes(j.status) &&
                j.startFloor <= endFloor && j.endFloor >= startFloor) ||
            this.reviews.some(r => r.vaultId === targetVault && r.floorRange?.[0] <= endFloor && r.floorRange?.[1] >= startFloor)) return false;
        this._pushLog(`自动编译：已编至 F${compiledThrough}，当前 F${maxLiveWikiFloor}，缓冲 ${bufferSize} 楼，本批 F${startFloor}–F${endFloor}（单批串行）`);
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
        await this._saveJobs();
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
        await this._saveJobs();
        this._pushLog('已取消全部未完成批次');
        this._emit('cancelled');
    }

    async processQueue() {
        if (this.isRunning || this.isPaused) return;
        this.isRunning = true;
        await this._acquireWakeLockIfNeeded();
        this._emit('start');

        let compiledAny = false;
        let switchedOut = false;
        let autoCatchups = 0;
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
                await this._saveJobs();
                this._emit('job-start');

                this._abortController = new AbortController();
                try {
                    const messages = typeof this._messageProvider === 'function' ? this._messageProvider() : [];
                    const result = await this.executeSingleBatch({
                        jobId: nextJob.id,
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
                    await this._saveJobs();
                    if (!result.queuedForReview) compiledAny = true;
                    if (nextJob.source === 'auto' && !result.queuedForReview && !result.switchedContext &&
                        this._messageProvider && this._isSameChatAndVault(activeVaultId, activeChatId)) {
                        // Re-evaluate after slow requests: the last message event might have occurred mid-batch.
                        const latest = await this.vcs.getHeadCommit();
                        if (Number(latest?.compiledThrough) >= nextJob.endFloor) {
                            try {
                                // 每轮排空最多追加 2 个自动追赶批次，避免长积压失控连发
                                const curMsgs = this._messageProvider();
                                if (autoCatchups < 2) {
                                    if (await this.checkAutoTrigger(curMsgs)) {
                                        autoCatchups++;
                                        this._lastCatchupLimitReached = null;
                                    } else {
                                        this._lastCatchupLimitReached = null;
                                    }
                                } else {
                                    const settingsNow = this.settingsStore.get();
                                    const fsNow = createFloorSpace(latest?.floorOffset || 0);
                                    const maxLiveNow = fsNow.getLiveBounds(curMsgs).maxLiveWikiFloor;
                                    const compiledNow = Number(latest?.compiledThrough ?? 0);
                                    const batchSizeNow = Math.max(2, Number(settingsNow?.runner?.batchSize ?? 10));
                                    const bufferSizeNow = Math.max(0, Number(settingsNow?.runner?.bufferSize ?? 4));
                                    if (maxLiveNow - compiledNow >= batchSizeNow + bufferSizeNow) {
                                        this._lastCatchupLimitReached = {
                                            vaultId: activeVaultId,
                                            reachedAt: Date.now(),
                                            limit: 2,
                                            compiledThrough: compiledNow,
                                            maxLiveWikiFloor: maxLiveNow,
                                            batchSize: batchSizeNow,
                                            bufferSize: bufferSizeNow
                                        };
                                        this._pushLog('本轮自动追赶上限为 2 个追加批次；仍有积压未编，可点击「一键补编积压」继续，也可手动选择区间。');
                                    }
                                }
                            } catch (e) {
                                this._pushLog('自动续编暂缓：' + (e.message || e));
                            }
                        }
                    }
                    if (result.switchedContext) {
                        switchedOut = true;
                        break;
                    }
                } catch (err) {
                    if (this.isPaused) {
                        nextJob.status = 'paused';
                        await this._saveJobs();
                        break;
                    }
                    nextJob.status = 'failed';
                    nextJob.error = String(err?.message || err);
                    await this._saveJobs();
                    this._pushLog(`批次 ${nextJob.batchId} 失败：${nextJob.error}`);
                    break;
                } finally {
                    this._abortController = null;
                }
            }

            // 批次跑完且仍在同一聊天时，按用户勾选的后台静默自动维护开关顺序执行（共用本外层独占锁）
            if (compiledAny && !this.isPaused && !switchedOut) {
                await runAutoMaintenanceHooks(this, { allowNested: true });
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
        jobId = null,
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

        // Step 0：经由 FloorSpace 切出只读 raw/chats/fXXXX-YYYY.md，同时清洗文本供副模型抽取
        this._pushLog(`[${batchId}] Step 0: 生成只读原文切片 ${rawRelPath}`);
        const floorOffset = Number(head.floorOffset || 0);
        const fs = createFloorSpace(floorOffset);
        const stripTags = settings?.prompts?.stripTags;
        const rawMarkdown = formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize: false, floorOffset });
        const cleanedBatchForLlm = formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize: true, stripTags, floorOffset });

        // Step 1：副 API 结构化抽取（带失败重试阶梯：拒答/截断时先回退纯净内置框架，再对半切分批次重试，绝不跳楼推进游标）
        const tStep1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        let changeset = customChangeset;
        if (!changeset) {
            this._pushLog(`[${batchId}] Step 1: 调用副模型抽取结构化变更 JSON（清洗后 ${cleanedBatchForLlm.length} 字符）`);
            const headFilesForBrief = await this.vcs.getActiveFiles().catch(() => null);
            const stContext = this.stContextProvider ? this.stContextProvider() : null;
            const extractProfile = this.settingsStore.getProfileForTask('extract');
            const apiKey = await this.settingsStore.getApiKey(extractProfile?.id);

            const isRecompileRange = endFloor <= Number(head.compiledThrough || 0);
            const callAndParse = async (sliceRaw, sliceBatchId, effectiveSettings) => {
                const entityIndex = buildEntityBriefTable(this.vaultManager, 120, headFilesForBrief, {
                    rawBatchText: sliceRaw
                });
                const promptMessages = buildExtractionMessages({
                    rawBatch: sliceRaw,
                    batchId: sliceBatchId,
                    entityIndex,
                    settings: effectiveSettings,
                    stContext,
                    onPreset: ({ name, count, chars }) => {
                        this._pushLog(`[${sliceBatchId}] 抽取合入预设「${name}」${count} 条，共 ${chars} 字符`);
                    }
                });
                const rawJsonText = await (async () => {
                    this._activeApiMeta = {
                        startedAt: Date.now(),
                        taskType: 'extract',
                        profileName: extractProfile?.name || '默认接口',
                        model: extractProfile?.model || '',
                        batchId: sliceBatchId,
                        startFloor,
                        endFloor
                    };
                    this._emit('state');
                    try {
                        return await chatCompletion({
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
                    } finally {
                        this._activeApiMeta = null;
                        this._emit('state');
                    }
                })();
                return parseAndValidateChangeset(rawJsonText, sliceBatchId, { allowLossy: !isRecompileRange });
            };

            changeset = await runBatchExtractionPipeline({
                startFloor,
                endFloor,
                cleanedFullBatch: cleanedBatchForLlm,
                formatSliceFn: (segStart, segEnd) => formatRawBatchMarkdown(messages, segStart, segEnd, { sanitize: true, stripTags, floorOffset }),
                callAndParseFn: callAndParse,
                settings,
                signal,
                pushLog: (msg) => this._pushLog(msg)
            });
        }
        const step1Sec = (((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tStep1) / 1000).toFixed(1);

        // Step 2：代码级确定性合并（含 🔒 锁保护、witnesses 防全知推导、非事实物理隔离；
        // 批量跑批期间使用本地毫秒级确定性折叠，避免多角色串行重调 API 导致耗时雪崩）
        const tStep2 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._pushLog(`[${batchId}] Step 2: 代码确定性合并与防全知校验（Step 1 用时 ${step1Sec}s）`);
        const baseFiles = await this.vcs.readTreeFiles(head.tree);
        let currentFiles = baseFiles;

        // 区间重编：目标区间已在 compiledThrough 之内（以前编过），先按楼层标记摘除该区间的
        // 旧事实再合并新 changeset，否则旧错事实永不消失、新旧还会重复累积。
        // 只摘引用楼层落在区间内的行，别区间的事实一条不动。
        const isRecompileRange = endFloor <= Number(head.compiledThrough || 0);
        if (isRecompileRange) {
            const purged = purgeFloorRangeFromFiles(currentFiles, startFloor, endFloor, { preserveOverwriteSections: true });
            if (purged.removed > 0) {
                this._pushLog(`[${batchId}] 区间重编：已先摘除旧区间 ${purged.removed} 条历史追加记录（保留既有状态与待办账本），再写入新结果`);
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
            const icon = pLog.startsWith('非人物细节归属提示') ? 'ℹ️' : '🔒';
            this._pushLog(`[${batchId}] ${icon} ${pLog}`);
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
            changeset: merged.normalizedChangeset || changeset,
            maxValidFloor: Math.max(endFloor, fs.getLiveBounds(messages).maxLiveWikiFloor),
            canonicalAliases: settings?.prompts?.canonicalAliases || []
        });

        const gate = evaluateReviewGate({
            combinedLint,
            mergerRiskSignals: merged.riskSignals,
            settings
        });

        const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
        const compiledThrough = Math.max(Number(head.compiledThrough || 0), endFloor);
        const fileDiffs = currentFiles === baseFiles ? merged.fileDiffs : diffFileSnapshots(baseFiles, merged.nextFiles);

        const queueForReview = async (reasons, { switchedContext = false, conflicts = [] } = {}) => {
            const reviewItem = {
                id: generateId('rev'),
                jobId,
                vaultId: head.vaultId,
                chatId: targetChatId,
                parentCommitId: head.commitId,
                batchId,
                floorRange: [startFloor, endFloor],
                compiledThrough,
                source,
                createdAt: Date.now(),
                reasons,
                conflicts,
                lintReport: combinedLint,
                fileDiffs,
                protectedLogs: merged.protectedLogs,
                changeset
            };
            this.reviews.unshift(reviewItem);
            await this._saveReviews();
            this._pushLog(`[${batchId}] 已封存至原库待审队列（${reasons[0]}）`);
            this._emit('review-added');
            return {
                queuedForReview: true,
                switchedContext,
                conflicted: conflicts.length > 0,
                conflicts,
                reviewItem,
                lintReport: combinedLint,
                protectedLogs: merged.protectedLogs,
                elapsedMs,
                summary: switchedContext ? '已切聊安全转待审' : `待人工审核：${reasons[0]}`
            };
        };

        // 切聊后将结果封存至原库待审，避免激活旧库或写入新聊天。
        const switchedContext = !this._isSameChatAndVault(targetVaultId, targetChatId);
        const switchedReason = '编译期间检测到已切换聊天，为防串库已安全封存至原聊天待审队列';
        if (gate.needsReview || switchedContext) {
            staging.dispose();
            const reasons = switchedContext ? [switchedReason, ...gate.reasons] : gate.reasons;
            return queueForReview(reasons, { switchedContext });
        }

        // 统一事务落盘：自动处理并发 HEAD 漂移三方合并、切聊防串库、原子提交与受控后置副作用
        const boundaryAnchor = computeFloorBoundaryAnchor(messages, compiledThrough, floorOffset);
        const txRes = await commitVaultTransaction({
            vcs: this.vcs,
            baseHead: head,
            baseFiles,
            nextFiles: merged.nextFiles,
            isContextValid: () => this._isSameChatAndVault(targetVaultId, targetChatId),
            onMergeConflict: 'abort',
            onRebased: () => {
                this._pushLog(`[${batchId}] 检测到编译期间有手动编辑，已自动三方合并保留你的修改`);
            },
            commitMeta: {
                vaultId: head.vaultId,
                parentId: head.commitId,
                chatId: targetChatId,
                floorRange: [startFloor, endFloor],
                compiledThrough,
                floorOffset,
                source,
                summary: `${batchId}：${(changeset.episode_summary || '增量编译入库').slice(0, 70)}`,
                changeset,
                boundaryAnchor,
                stagingVault: staging,
                activate: true
            },
            afterCommit: {
                onPersisted: async (c) => {
                    if (typeof this._onCommitPersisted === 'function') {
                        await this._onCommitPersisted(c);
                    }
                },
                onAutoHide: async (c) => {
                    await this._autoHideAfterCompile(c, batchId, { targetVaultId, targetChatId });
                },
                syncEmbeddings: (vaultId, committedFiles) => {
                    this._syncEmbeddingsBackground(vaultId, committedFiles, batchId);
                }
            }
        });
        if (txRes.conflicted) {
            return queueForReview([`写入冲突：${formatMergeConflicts(txRes.conflicts)}`], { conflicts: txRes.conflicts });
        }
        if (txRes.switchedContext) return queueForReview([switchedReason], { switchedContext: true });
        const commit = txRes.commit;
        this._pushLog(`[${batchId}] 编译完成并自动入库（${elapsedMs}ms，变更 ${fileDiffs.length} 个文件）`);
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
    // 2. 合入以「当前主库」为底，逐文件检查三方合并，冲突时保留整个待审项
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
        const conflicts = [];
        const sibling = Boolean(rev.parentCommitId && head?.reviewBaseCommitId === rev.parentCommitId);
        const liveFloor = Number(head?.compiledThrough || 0);
        const start = Number(rev.floorRange?.[0]);
        const adjacent = sibling && start === liveFloor + 1;
        const priorApproval = sibling || (head?.parentId === rev.parentCommitId && head?.summary?.startsWith('[已审] '));
        if (priorApproval && start > liveFloor + 1) {
            throw new Error(`前批合入后仍缺 F${liveFloor + 1}–F${start - 1}，请先补编该区间；本批保留待审，未推进游标`);
        }
        const mergePending = (relPath, before, incoming) => {
            const result = threeWayMergeFileDetailed(before, baseFiles[relPath], incoming, relPath, {
                orderedScene: adjacent && !editedSelection
            });
            if (result.conflict || result.atomicAborted) {
                conflicts.push({ relPath, reasons: result.reasons, lockedSections: result.lockedSections });
            } else if (result.content == null) {
                delete finalFiles[relPath];
            } else {
                finalFiles[relPath] = result.content;
            }
        };
        const rejectConflicts = (details) => {
            throw new Error(`审批合入冲突，待审项已保留：${formatMergeConflicts(details)}`);
        };

        let pendingDiffs = rev.fileDiffs || [];
        if (!pendingDiffs.length && rev.nextFiles) {
            // 旧版待审项只存整库快照，从基准树恢复逐文件增删。
            const parent = rev.parentCommitId && await this.vcs.getCommit(rev.parentCommitId);
            if (!parent?.tree) throw new Error('旧版待审项缺少原始基准，无法安全合入，请重新编译该批次');
            const originalFiles = await this.vcs.readTreeFiles(parent.tree);
            pendingDiffs = diffFileSnapshots(originalFiles, rev.nextFiles);
        }
        const editedSelection = approvedDiffsMap != null && (
            Object.keys(approvedDiffsMap).length !== pendingDiffs.length ||
            pendingDiffs.some(d => !Object.hasOwn(approvedDiffsMap, d.relPath) || approvedDiffsMap[d.relPath] !== d.after)
        );
        if (approvedDiffsMap && typeof approvedDiffsMap === 'object') {
            // UI 勾选模式：approvedDiffsMap 是用户确认后的文件全文（以待审生成时为底）。
            // 仍须与当前主库按文件类型三方合并，不能直接覆盖主库里更新的版本。
            const diffByPath = new Map(pendingDiffs.map((d) => [d.relPath, d]));
            for (const [relPath, content] of Object.entries(approvedDiffsMap)) {
                const d = diffByPath.get(relPath);
                const before = d ? (d.status === 'added' ? undefined : d.before) : baseFiles[relPath];
                mergePending(relPath, before, d?.status === 'removed' && content === '' ? null : content);
            }
        } else {
            for (const d of pendingDiffs) {
                mergePending(d.relPath, d.status === 'added' ? undefined : d.before, d.status === 'removed' ? null : d.after);
            }
        }
        if (conflicts.length) rejectConflicts(conflicts);

        const nextCompiled = Math.max(Number(head?.compiledThrough || 0), Number(rev.compiledThrough || 0));
        const headOffset = Number(head?.floorOffset || 0);
        // 审批时实际修改了 Markdown 一侧，或取消勾选了账本时，以最终 Markdown 协调账本。
        const preferMarkdown = approvedDiffsMap && pendingDiffs.some(({ relPath, after }) => {
            if (relPath === LOOPS_LEDGER_PATH) return !Object.hasOwn(approvedDiffsMap, relPath);
            const projectsLoops = relPath === 'wiki/_meta/foreshadowing.md'
                || (relPath.startsWith('wiki/characters/') && relPath.endsWith('.md') && !relPath.endsWith('-archive.md'));
            return projectsLoops && approvedDiffsMap[relPath] !== after;
        });
        const curMsgs = typeof this._messageProvider === 'function' ? this._messageProvider() : [];
        const boundaryAnchor = computeFloorBoundaryAnchor(curMsgs, nextCompiled, headOffset) || head?.boundaryAnchor || null;
        const txRes = await commitVaultTransaction({
            vcs: this.vcs,
            baseHead: head,
            baseFiles,
            nextFiles: finalFiles,
            onMergeConflict: 'abort',
            isContextValid: () => this._isSameChatAndVault(rev.vaultId || head?.vaultId, rev.chatId || head?.chatId),
            reconcileLedger: {
                enabled: true,
                removedPromiseMode: 'delete',
                currentFloor: nextCompiled,
                forceMarkdownPriority: preferMarkdown,
                onCorrupt: 'preserve'
            },
            commitMeta: {
                vaultId: rev.vaultId || head?.vaultId,
                parentId: head?.commitId || rev.parentCommitId,
                chatId: rev.chatId || this._getCurrentChatId(),
                floorRange: rev.floorRange,
                compiledThrough: nextCompiled,
                floorOffset: headOffset,
                source: rev.source || 'auto',
                summary: `[已审] ${rev.batchId}：${(rev.changeset?.episode_summary || '人工审核入库').slice(0, 64)}`,
                changeset: rev.changeset,
                // Provenance of an unedited approval chain; dropped on other writes or a racing rebase.
                reviewBaseCommitId: !editedSelection && (rev.parentCommitId === head?.commitId || adjacent)
                    ? rev.parentCommitId : null,
                boundaryAnchor,
                activate: true
            }
        });
        if (txRes.conflicted) rejectConflicts(txRes.conflicts);
        if (!txRes.committed) throw new Error('审批落盘前聊天已切换，待审项已保留');
        const commit = txRes.commit;
        if (txRes.ledgerCorruptProtected && txRes.ledgerWarning) {
            this._pushLog(`[${rev.batchId}] ${txRes.ledgerWarning}`);
        }

        await this._resolveReview(rev, 'done', `已审批合入 ${rev.batchId}`);
        if (typeof this._onCommitPersisted === 'function') {
            await this._onCommitPersisted(commit);
        }
        await this._autoHideAfterCompile(commit, rev.batchId, {
            targetVaultId: commit.vaultId,
            targetChatId: commit.chatId || this._getCurrentChatId()
        });
        this._syncEmbeddingsBackground(commit.vaultId, txRes.finalFiles, rev.batchId);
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

    // 以下低频版本库维护动作与宿主隐藏协调统一委托给独立模块 vault-maintenance.js

    async _autoHideAfterCompile(commit, label = '', guard = {}) {
        return executeAutoHideAfterCompile(this, commit, label, guard);
    }

    async hideCompiledFloorsNow() {
        return executeHideCompiledFloorsNow(this);
    }

    async unhideAfterRollback(targetCommit) {
        return executeUnhideAfterRollback(this, targetCommit);
    }

    async unhideAllByWikicore() {
        return executeUnhideAllByWikicore(this);
    }

    async runCompactionPass(options = {}) {
        return executeCompactionPass(this, options);
    }

    async getLegacyArchiveStatus() {
        return inspectLegacyArchiveStatus(this);
    }

    async runMergeArchivesPass() {
        return executeMergeArchivesPass(this);
    }

    async getArcStatus(options = {}) {
        return inspectArcStatus(this, options);
    }

    async runArcCompilationPass(options = {}) {
        return executeArcCompilationPass(this, options);
    }

    async getProfileSynthesisStatus(options = {}) {
        return inspectProfileSynthesisStatus(this, options);
    }

    async getProfileCandidates(options = {}) {
        const head = await this.vcs.getHeadCommit();
        if (!head) return [];
        const files = await this.vcs.readTreeFiles(head.tree);
        return listProfileCandidates(files, {
            settings: this.settingsStore.get(),
            ...options
        });
    }

    async runProfileSynthesisPass(options = {}) {
        return executeProfileSynthesisPass(this, options);
    }

    async batchSynthesizeProfiles(options = {}) {
        return batchSynthesizeProfiles(this, options);
    }

    /** 诊断当前自动增量编译是否积压、为何暂未触发，以及是否可一键补编。 */
    async getBacklogStatus(messagesOverride = null) {
        const settings = this.settingsStore.get();
        const activeVault = this.vcs.activeVaultId;
        const messages = Array.isArray(messagesOverride)
            ? messagesOverride
            : (typeof this._messageProvider === 'function' ? this._messageProvider() : []);
        const head = this.vcs.activeHeadCommitId ? await this.vcs.getHeadCommit() : null;
        const batchSize = Math.max(2, Number(settings?.runner?.batchSize ?? 10));
        const bufferSize = Math.max(0, Number(settings?.runner?.bufferSize ?? 4));
        const threshold = batchSize + bufferSize;
        const compiledThrough = Number(head?.compiledThrough ?? 0);
        const fs = createFloorSpace(head?.floorOffset || 0);
        const maxLiveWikiFloor = fs.getLiveBounds(messages).maxLiveWikiFloor;
        const backlog = Math.max(0, maxLiveWikiFloor - compiledThrough);
        const vaultJobs = activeVault ? this.jobs.filter((j) => !j.vaultId || j.vaultId === activeVault) : this.jobs;
        const vaultReviews = activeVault ? this.reviews.filter((r) => !r.vaultId || r.vaultId === activeVault) : this.reviews;
        const pendingJobs = vaultJobs.filter((j) => j.status === 'pending' || j.status === 'paused' || j.status === 'running');

        const base = {
            compiledThrough,
            maxLiveWikiFloor,
            backlog,
            batchSize,
            bufferSize,
            threshold,
            pendingJobCount: pendingJobs.length,
            pendingReviewCount: vaultReviews.length,
            waitingSeconds: 0,
            apiProfileName: '',
            apiModel: '',
            catchupLimit: 2,
            needsCatchup: false,
            canTriggerCatchup: false
        };

        if (!head) {
            return { ...base, code: 'no_vault', reason: '当前聊天尚未绑定记忆库，先建立空白库或启动冷启动向导。' };
        }
        if (this._activeApiMeta) {
            const waitingSeconds = Math.max(0, Math.floor((Date.now() - this._activeApiMeta.startedAt) / 1000));
            const apiProfileName = this._activeApiMeta.profileName || '默认接口';
            const apiModel = this._activeApiMeta.model || '';
            return {
                ...base,
                code: 'waiting_slow_api',
                waitingSeconds,
                apiProfileName,
                apiModel,
                reason: `正在等待副模型响应（已等待 ${waitingSeconds} 秒，接口：${apiProfileName}${apiModel ? ` / ${apiModel}` : ''}）。`
            };
        }
        if (this.isPaused) {
            return { ...base, code: 'paused', reason: '编译队列已暂停，恢复后会继续处理待编批次。' };
        }
        if (pendingJobs.length > 0) {
            return { ...base, code: 'queued', reason: `当前有 ${pendingJobs.length} 个编译批次正在排队或执行。` };
        }
        if (vaultReviews.length > 0) {
            return {
                ...base,
                code: 'blocked_by_review',
                reason: `存在 ${vaultReviews.length} 个未处理待审批次，已暂缓自动编译，请先前往「待审回滚」处理。`
            };
        }
        if (!settings?.enabled) {
            return { ...base, code: 'disabled', reason: '记忆引擎已关闭，暂不执行自动增量编译。' };
        }
        if (settings?.runner?.mode === 'frozen') {
            return { ...base, code: 'frozen', reason: '当前为只读冻结模式，不自动触发增量编译。' };
        }
        if (settings?.runner?.mode !== 'auto') {
            const canCatchup = backlog >= threshold;
            return {
                ...base,
                code: 'manual_mode',
                needsCatchup: canCatchup,
                canTriggerCatchup: canCatchup,
                reason: `当前为仅手动模式，待编积压 ${backlog} 楼，需要时可手动执行或一键补编。`
            };
        }
        const limitHit = this._lastCatchupLimitReached
            && (!this._lastCatchupLimitReached.vaultId || this._lastCatchupLimitReached.vaultId === activeVault);
        if (limitHit && backlog >= threshold) {
            return {
                ...base,
                code: 'catchup_limit_reached',
                needsCatchup: true,
                canTriggerCatchup: true,
                reason: `已达本轮自动追赶上限（2 批），剩余积压 ${backlog} 楼，点击「一键补编积压」继续。`
            };
        }
        if (backlog <= 0) {
            return { ...base, code: 'idle', reason: '当前已同步至最新楼层，没有待编积压。' };
        }
        if (backlog < threshold) {
            return {
                ...base,
                code: 'below_threshold',
                reason: `当前新增 ${backlog} 楼，尚未达到触发阈值 ${threshold} 楼（跨度 ${batchSize} + 缓冲 ${bufferSize}）。`
            };
        }
        return {
            ...base,
            code: 'ready_to_trigger',
            needsCatchup: true,
            canTriggerCatchup: true,
            reason: `已积压 ${backlog} 楼（达到阈值 ${threshold} 楼），可点击「一键补编积压」立即补编。`
        };
    }

    /** 一键补编当前超出防重 Roll 缓冲的积压楼层，不受本轮 2 批自动追赶上限限制。 */
    async triggerCatchupNow(messagesOverride = null) {
        if (this.isRunning) {
            return { triggered: false, reason: '当前有任务正在执行，请等待完成后再试' };
        }
        if (this.isPaused) {
            return { triggered: false, reason: '编译队列已暂停，请先点击继续' };
        }
        const head = this.vcs.activeHeadCommitId ? await this.vcs.getHeadCommit() : null;
        if (!head) {
            return { triggered: false, reason: '当前聊天尚未绑定记忆库' };
        }
        const activeVault = this.vcs.activeVaultId;
        const vaultReviews = activeVault ? this.reviews.filter((r) => !r.vaultId || r.vaultId === activeVault) : this.reviews;
        if (vaultReviews.length > 0) {
            return { triggered: false, reason: `存在 ${vaultReviews.length} 个待审批次未处理，请先处理待审后再补编` };
        }
        if (!(await this.settingsStore.hasConfiguredApi())) {
            return { triggered: false, reason: '尚未配置副模型 API' };
        }
        const settings = this.settingsStore.get();
        const batchSize = Math.max(2, Number(settings?.runner?.batchSize ?? 10));
        const bufferSize = Math.max(0, Number(settings?.runner?.bufferSize ?? 4));
        const messages = Array.isArray(messagesOverride)
            ? messagesOverride
            : (typeof this._messageProvider === 'function' ? this._messageProvider() : []);
        const compiledThrough = Number(head.compiledThrough ?? 0);
        const fs = createFloorSpace(head.floorOffset || 0);
        const maxLiveWikiFloor = fs.getLiveBounds(messages).maxLiveWikiFloor;
        const endFloor = maxLiveWikiFloor - bufferSize;
        if (endFloor <= compiledThrough) {
            return { triggered: false, reason: `扣除防重 Roll 缓冲（${bufferSize} 楼）后暂无可补编楼层` };
        }
        this._lastCatchupLimitReached = null;
        const startFloor = compiledThrough + 1;
        const jobs = await this.enqueueRange({
            startFloor,
            endFloor,
            batchSize,
            source: 'manual',
            autoStart: true
        });
        this._pushLog(`一键补编积压：已加入 F${startFloor}–F${endFloor}（共 ${jobs.length} 批，已保留最近 ${bufferSize} 楼缓冲）`);
        return { triggered: true, startFloor, endFloor, jobs };
    }

    async runTimelineOrganizePass(options = {}) {
        return executeTimelineOrganizePass(this, options);
    }

    // 全量清理配套：清空全部批次记录与待审队列（全量重建时用）
    async clearAllHistory() {
        this.jobs = [];
        this.reviews = [];
        await this._persist();
        this._emit('state');
    }

    async rejectReview(reviewId) {
        const removed = this.reviews.find(r => r.id === reviewId);
        if (!removed) return false;
        await this._resolveReview(removed, 'failed', `已驳回 ${removed.batchId}，可重新编译该区间`);
        this._pushLog(`已驳回待审批次 ${removed.batchId}`);
        this._emit('review-resolved');
        return true;
    }
}
