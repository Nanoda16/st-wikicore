// 调度只使用 Wiki 逻辑楼层。自动增量取一个整批，一键补编可包含不足一批的尾段。
import { DEFAULT_BATCH_SIZE, DEFAULT_BUFFER_SIZE } from '../config/defaults.js';
import { createFloorSpace } from '../engine/floors.js';

export const AUTO_CATCHUP_LIMIT = 2;

export function floorCount(value, min, fallback = min) {
    const n = Number(value);
    return String(value ?? '').trim() && Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

export function compileWindow(head, messages, runner = {}) {
    const batchSize = floorCount(runner.batchSize, 2, DEFAULT_BATCH_SIZE);
    const bufferSize = floorCount(runner.bufferSize, 0, DEFAULT_BUFFER_SIZE);
    const compiledThrough = Number(head?.compiledThrough ?? 0);
    const { maxLiveWikiFloor } = createFloorSpace(head?.floorOffset).getLiveBounds(messages);
    const backlog = Math.max(0, maxLiveWikiFloor - compiledThrough);
    const threshold = batchSize + bufferSize;
    const startFloor = compiledThrough + 1;
    return {
        compiledThrough, maxLiveWikiFloor, backlog, batchSize, bufferSize, threshold,
        autoRange: backlog >= threshold ? { startFloor, endFloor: compiledThrough + batchSize } : null,
        catchupRange: backlog > bufferSize ? { startFloor, endFloor: maxLiveWikiFloor - bufferSize } : null
    };
}

export function isUnfinishedJob(job) {
    return job.status === 'pending' || job.status === 'running' || job.status === 'paused';
}

// 手动补编覆盖整个可用区间，先处理本库待审。自动增量仅检查下一批是否相交。
export function planBacklog(bounds, { automatic, vaultId, jobs, reviews }) {
    const range = automatic ? bounds.autoRange : bounds.catchupRange;
    if (!range) return { reason: `扣除防重 Roll 缓冲（${bounds.bufferSize} 楼）后暂无可编译批次` };
    const sameVault = item => !item.vaultId || item.vaultId === vaultId;
    const overlaps = (start, end) => start <= range.endFloor && end >= range.startFloor;
    if (jobs.some(j => isUnfinishedJob(j) && sameVault(j) && overlaps(j.startFloor, j.endFloor))) {
        return { reason: '该区间已有编译任务，请先处理队列中的批次' };
    }
    if (reviews.some(r => sameVault(r) && (!automatic || overlaps(r.floorRange?.[0], r.floorRange?.[1])))) {
        return { reason: '存在未处理待审批次，请先处理待审后再补编' };
    }
    return { range, bounds };
}
