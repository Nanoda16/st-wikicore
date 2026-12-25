// 人物画像刷新共享结果文案与按库运行状态管理（供概览调度、二级管理弹窗与百科词条页共享订阅）

export function describeProfileResult(result = {}, requested = 0, now = Date.now()) {
    if (result?.switchedContext) return '聊天已切换，本批未落盘结果已放弃';
    if (result?.conflicted) return '写入冲突，本批未写入，请查看待审或运行日志';
    const updated = Array.isArray(result?.report) ? result.report.length : Number(result?.updated || 0);
    const failures = Array.isArray(result?.failures) ? result.failures : [];
    const totalReq = Math.max(updated + failures.length, Number(requested || 0));
    const unattemptedCount = Array.isArray(result?.unattemptedPaths)
        ? result.unattemptedPaths.length
        : (typeof result?.unattempted === 'number'
            ? result.unattempted
            : Math.max(0, totalReq - updated - failures.length));
    const wait = Math.max(0, Math.ceil(((result?.cooldownUntil || 0) - now) / 1000));
    const prefix = result?.aborted ? '已停止；' : '';
    return `${prefix}已更新 ${updated}/${totalReq} 人，失败 ${failures.length} 人，未执行 ${unattemptedCount} 人`
        + (wait ? `；限流冷却剩余约 ${wait} 秒` : '')
        + (failures.length ? `；首个失败：${failures[0].reason}` : '');
}

const DEFAULT_VAULT_KEY = '__default__';
const stateByVault = new Map();
const globalListeners = new Set();
const vaultListeners = new Map();
const cooldownTimers = new Map();

function normalizeVaultKey(vaultId) {
    return vaultId ? String(vaultId) : DEFAULT_VAULT_KEY;
}

function createEmptyState(vaultId) {
    return {
        vaultId: vaultId || '',
        running: false,
        completed: 0,
        total: 0,
        currentNames: [],
        currentName: '',
        cooldownUntil: 0,
        abortController: null,
        lastResult: null
    };
}

function ensureState(vaultId) {
    const key = normalizeVaultKey(vaultId);
    let st = stateByVault.get(key);
    if (!st) {
        st = createEmptyState(vaultId);
        stateByVault.set(key, st);
    }
    return st;
}

function buildSnapshot(st, now = Date.now()) {
    const cooldownRemainingSec = Math.max(0, Math.ceil(((st.cooldownUntil || 0) - now) / 1000));
    const lastResult = st.lastResult ? { ...st.lastResult } : null;
    return {
        vaultId: st.vaultId,
        running: st.running,
        completed: st.completed,
        total: st.total,
        currentNames: [...st.currentNames],
        currentName: st.currentName,
        cooldownUntil: st.cooldownUntil,
        cooldownRemainingSec,
        canStop: Boolean(st.running && st.abortController),
        lastResult,
        retryPaths: lastResult ? [...(lastResult.retryPaths || [])] : []
    };
}

function notifyVault(vaultId) {
    const key = normalizeVaultKey(vaultId);
    const snap = buildSnapshot(ensureState(vaultId));
    const listeners = vaultListeners.get(key);
    if (listeners) {
        for (const fn of listeners) {
            try { fn(snap); } catch { /* ignore */ }
        }
    }
    for (const fn of globalListeners) {
        try { fn(snap); } catch { /* ignore */ }
    }
}

function scheduleCooldownTick(vaultId) {
    const key = normalizeVaultKey(vaultId);
    const oldTimer = cooldownTimers.get(key);
    if (oldTimer) {
        clearInterval(oldTimer);
        cooldownTimers.delete(key);
    }
    const st = ensureState(vaultId);
    if (!st.cooldownUntil || st.cooldownUntil <= Date.now()) return;
    const timer = setInterval(() => {
        const cur = ensureState(vaultId);
        if (!cur.cooldownUntil || cur.cooldownUntil <= Date.now()) {
            clearInterval(timer);
            cooldownTimers.delete(key);
        }
        notifyVault(vaultId);
    }, 1000);
    if (typeof timer.unref === 'function') timer.unref();
    cooldownTimers.set(key, timer);
}

/** 读取指定记忆库的画像刷新实时状态快照（含限流冷却剩余秒数与待重试列表）。 */
export function getProfileRunState(vaultId, now = Date.now()) {
    return buildSnapshot(ensureState(vaultId), now);
}

/** 订阅画像刷新状态变化；支持 (fn) 全局订阅或 (vaultId, fn) 按库订阅。 */
export function subscribeProfileRunState(vaultIdOrListener, maybeListener) {
    if (typeof vaultIdOrListener === 'function') {
        globalListeners.add(vaultIdOrListener);
        return () => globalListeners.delete(vaultIdOrListener);
    }
    const key = normalizeVaultKey(vaultIdOrListener);
    if (typeof maybeListener !== 'function') return () => {};
    let set = vaultListeners.get(key);
    if (!set) {
        set = new Set();
        vaultListeners.set(key, set);
    }
    set.add(maybeListener);
    return () => {
        set.delete(maybeListener);
        if (!set.size) vaultListeners.delete(key);
    };
}

/** 合并更新指定记忆库的画像刷新状态并广播给所有订阅者。 */
export function updateProfileRunState(vaultId, patch = {}) {
    const st = ensureState(vaultId);
    Object.assign(st, patch);
    if (Array.isArray(patch.currentNames)) {
        st.currentName = patch.currentNames.join('、');
    }
    if (Object.hasOwn(patch, 'cooldownUntil')) {
        scheduleCooldownTick(vaultId);
    }
    notifyVault(vaultId);
    return buildSnapshot(st);
}

/** 标记一轮画像刷新开始并挂接可取消的 AbortController。 */
export function startProfileRun(vaultId, { total = 0, abortController = null } = {}) {
    const st = ensureState(vaultId);
    st.running = true;
    st.completed = 0;
    st.total = Math.max(0, Number(total) || 0);
    st.currentNames = [];
    st.currentName = '';
    st.abortController = abortController || new AbortController();
    notifyVault(vaultId);
    return st.abortController;
}

/** 触发停止当前正在执行的画像刷新。 */
export function stopProfileRun(vaultId, jobQueue = null) {
    const st = ensureState(vaultId);
    let stopped = false;
    if (st.abortController && !st.abortController.signal.aborted) {
        st.abortController.abort(new Error('用户手动停止人物画像刷新'));
        stopped = true;
    }
    if (jobQueue?._abortController && !jobQueue._abortController.signal.aborted && st.running) {
        jobQueue._abortController.abort(new Error('用户手动停止人物画像刷新'));
        stopped = true;
    }
    if (stopped) notifyVault(vaultId);
    return stopped;
}

/** 写入本轮刷新结果，提取失败与未执行角色名单供冷却后一键续跑重试。 */
export function finishProfileRun(vaultId, result = {}, requested = 0, now = Date.now()) {
    const st = ensureState(vaultId);
    const updated = Array.isArray(result?.report) ? result.report.length : 0;
    const failures = Array.isArray(result?.failures) ? result.failures : [];
    const failedPaths = failures.map((f) => f?.relPath).filter(Boolean);
    const unattemptedPaths = Array.isArray(result?.unattemptedPaths) ? result.unattemptedPaths.filter(Boolean) : [];
    const retryPaths = Array.from(new Set([...failedPaths, ...unattemptedPaths]));
    const unattemptedCount = Array.isArray(result?.unattemptedPaths)
        ? unattemptedPaths.length
        : (typeof result?.unattempted === 'number'
            ? result.unattempted
            : Math.max(0, Number(requested || 0) - updated - failures.length));
    const cooldownUntil = Math.max(st.cooldownUntil || 0, Number(result?.cooldownUntil || 0));

    st.running = false;
    st.currentNames = [];
    st.currentName = '';
    st.abortController = null;
    st.cooldownUntil = cooldownUntil;
    st.lastResult = {
        requested: Math.max(updated + failures.length, Number(requested || 0)),
        updated,
        failedCount: failures.length,
        unattemptedCount,
        failures: failures.slice(0, 12),
        failedPaths,
        unattemptedPaths,
        retryPaths,
        firstFailure: failures[0]?.reason || '',
        cooldownUntil,
        aborted: Boolean(result?.aborted),
        rateLimited: Boolean(result?.rateLimited),
        switchedContext: Boolean(result?.switchedContext),
        conflicted: Boolean(result?.conflicted),
        summary: describeProfileResult(result, requested, now),
        finishedAt: now
    };
    scheduleCooldownTick(vaultId);
    notifyVault(vaultId);
    return buildSnapshot(st, now);
}

/** 记录非正常抛出错误（如尚未配置 API 或冷却中点击）到状态条。 */
export function failProfileRun(vaultId, err, now = Date.now()) {
    const st = ensureState(vaultId);
    st.running = false;
    st.currentNames = [];
    st.currentName = '';
    st.abortController = null;
    const message = String(err?.message || err || '未知错误');
    st.lastResult = {
        requested: 0,
        updated: 0,
        failedCount: 1,
        unattemptedCount: 0,
        failures: [{ relPath: '', title: '', reason: message }],
        failedPaths: [],
        unattemptedPaths: [],
        retryPaths: [],
        firstFailure: message,
        cooldownUntil: st.cooldownUntil || 0,
        aborted: false,
        rateLimited: false,
        switchedContext: false,
        conflicted: false,
        summary: `画像刷新未执行：${message}`,
        finishedAt: now
    };
    notifyVault(vaultId);
    return buildSnapshot(st, now);
}

/** 清除当前记忆库的常驻结果条。 */
export function clearProfileRunResult(vaultId) {
    const st = ensureState(vaultId);
    st.lastResult = null;
    notifyVault(vaultId);
}

/** 统一运行入口：负责挂接进度状态、停止控制器与结果记录，供多个页签复用。 */
export async function runTrackedProfileRefresh(app, {
    relPaths = null,
    onlyStale = false,
    maxCharacters = null,
    minFacts = null,
    ignoreLists = false,
    requestedCount = null
} = {}) {
    const vaultId = app?.vcs?.activeVaultId || '';
    const totalGuess = Array.isArray(relPaths) ? relPaths.length : Number(requestedCount || 0);
    const controller = startProfileRun(vaultId, { total: totalGuess });
    const runner = typeof app?.jobQueue?.batchSynthesizeProfiles === 'function'
        ? (opts) => app.jobQueue.batchSynthesizeProfiles(opts)
        : (opts) => app.jobQueue.runProfileSynthesisPass(opts);
    try {
        const result = await runner({
            relPaths,
            onlyStale,
            maxCharacters,
            minFacts,
            ignoreLists,
            signal: controller.signal,
            onProgress: (ev) => {
                updateProfileRunState(vaultId, {
                    total: Number(ev?.total || totalGuess),
                    completed: Number(ev?.completed ?? ev?.index ?? 0),
                    currentNames: Array.isArray(ev?.currentNames)
                        ? ev.currentNames
                        : (ev?.title ? [ev.title] : []),
                    ...(ev?.cooldownUntil ? { cooldownUntil: ev.cooldownUntil } : {})
                });
            }
        });
        const actualRequested = Array.isArray(relPaths)
            ? relPaths.length
            : Math.max(
                totalGuess,
                (result?.report?.length || 0) + (result?.failures?.length || 0) + (result?.unattempted || 0)
            );
        finishProfileRun(vaultId, result, actualRequested);
        return result;
    } catch (err) {
        if (controller.signal.aborted) {
            finishProfileRun(vaultId, { aborted: true, report: [], failures: [], unattemptedPaths: Array.isArray(relPaths) ? relPaths : [] }, totalGuess);
        } else {
            failProfileRun(vaultId, err);
        }
        throw err;
    }
}
