// 轻量统一事务提交器：
// 收口自动编译、人工审批、低频维护任务与工作台/维护助手的多文件落盘提交，
// 统一执行切聊防串库校验、空键清理、待办账本一致性协调（含损坏账本保护）、
// 并发 HEAD 漂移三方合并与受控后置副作用（指针持久化、楼层隐藏、向量同步、事件广播）。

import { reconcileLedgerWithMarkdownDiff } from '../engine/loop-ledger.js';

export function cleanFilesMap(filesMap = {}) {
    const out = {};
    for (const [k, v] of Object.entries(filesMap || {})) {
        if (v !== null && v !== undefined) out[k] = v;
    }
    return out;
}

function disposeStagingSafe(stagingVault) {
    if (stagingVault && typeof stagingVault.dispose === 'function') {
        try { stagingVault.dispose(); } catch { /* ignore */ }
    }
}

export async function commitVaultTransaction({
    vcs,
    baseHead = null,
    baseFiles = null,
    nextFiles = {},
    isContextValid = null,
    reconcileLedger = null,
    threeWayMergeFile = null,
    onRebased = null,
    commitMeta = {},
    afterCommit = null
} = {}) {
    if (!vcs || typeof vcs.createCommit !== 'function') {
        throw new Error('事务提交器缺少有效的 vcs 实例');
    }
    const checkCtx = typeof isContextValid === 'function' ? isContextValid : () => true;
    let effectiveStaging = commitMeta.stagingVault || null;

    if (!checkCtx()) {
        disposeStagingSafe(effectiveStaging);
        return {
            committed: false,
            switchedContext: true,
            commit: null,
            finalFiles: null,
            rebased: false,
            ledgerCorruptProtected: false
        };
    }

    let finalFiles = cleanFilesMap(nextFiles);
    let ledgerCorruptProtected = false;
    let ledgerWarning = '';

    if (reconcileLedger?.enabled) {
        const prev = baseFiles || (baseHead ? await vcs.readTreeFiles(baseHead.tree) : {});
        const rec = reconcileLedgerWithMarkdownDiff(prev, finalFiles, {
            removedPromiseMode: reconcileLedger.removedPromiseMode || 'delete',
            currentFloor: Number(reconcileLedger.currentFloor ?? commitMeta.compiledThrough ?? baseHead?.compiledThrough ?? 0),
            forceMarkdownPriority: Boolean(reconcileLedger.forceMarkdownPriority),
            preserveExistingFlags: Boolean(reconcileLedger.preserveExistingFlags),
            onCorrupt: reconcileLedger.onCorrupt || 'preserve'
        });
        finalFiles = rec.filesMap;
        if (rec.corruptProtected) {
            ledgerCorruptProtected = true;
            ledgerWarning = rec.warning || '';
        }
    }

    let effectiveParentId = commitMeta.parentId !== undefined
        ? commitMeta.parentId
        : (baseHead?.commitId || null);
    let rebased = false;

    if (baseHead && baseFiles && typeof threeWayMergeFile === 'function') {
        const liveHead = await vcs.getHeadCommit();
        if (liveHead && liveHead.vaultId === baseHead.vaultId && liveHead.commitId !== baseHead.commitId) {
            const liveFiles = await vcs.readTreeFiles(liveHead.tree);
            const reconciled = { ...liveFiles };
            const allKeys = new Set([...Object.keys(liveFiles), ...Object.keys(finalFiles), ...Object.keys(baseFiles)]);
            for (const k of allKeys) {
                if (finalFiles[k] === baseFiles[k]) continue;
                // 若本次事务显式删除了 base 中存在的文件且并发侧未修改该文件，尊重删除而不复活
                if (!(k in finalFiles) && (k in baseFiles)) {
                    if (liveFiles[k] === baseFiles[k]) {
                        delete reconciled[k];
                    }
                    continue;
                }
                const mergedVal = threeWayMergeFile(baseFiles[k], liveFiles[k], finalFiles[k], k);
                if (mergedVal === undefined || mergedVal === null) {
                    delete reconciled[k];
                } else {
                    reconciled[k] = mergedVal;
                }
            }
            finalFiles = reconciled;
            effectiveParentId = liveHead.commitId;
            disposeStagingSafe(effectiveStaging);
            effectiveStaging = null;
            rebased = true;
            if (typeof onRebased === 'function') {
                onRebased({ liveHead, baseHead });
            }
        }
    }

    if (!checkCtx()) {
        disposeStagingSafe(effectiveStaging);
        return {
            committed: false,
            switchedContext: true,
            commit: null,
            finalFiles: null,
            rebased,
            ledgerCorruptProtected,
            ledgerWarning
        };
    }

    const commit = await vcs.createCommit({
        ...commitMeta,
        parentId: effectiveParentId,
        filesMap: finalFiles,
        stagingVault: effectiveStaging
    });

    if (checkCtx() && afterCommit) {
        if (typeof afterCommit.onPersisted === 'function') {
            await afterCommit.onPersisted(commit, finalFiles);
        }
        if (typeof afterCommit.onAutoHide === 'function') {
            await afterCommit.onAutoHide(commit, finalFiles);
        }
        if (typeof afterCommit.syncEmbeddings === 'function') {
            afterCommit.syncEmbeddings(commit.vaultId, finalFiles);
        }
        if (typeof afterCommit.onEvent === 'function') {
            await afterCommit.onEvent(commit, finalFiles);
        }
    }

    return {
        committed: true,
        switchedContext: false,
        commit,
        finalFiles,
        rebased,
        ledgerCorruptProtected,
        ledgerWarning
    };
}
