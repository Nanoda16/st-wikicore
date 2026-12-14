// 轻量统一事务提交器：
// 收口自动编译、人工审批、低频维护任务与工作台/维护助手的多文件落盘提交，
// 统一执行切聊防串库校验、空键清理、待办账本一致性协调（含损坏账本保护）、
// 并发 HEAD 漂移三方合并与受控后置副作用（指针持久化、楼层隐藏、向量同步、事件广播）。

import { EVENT_LINKS_PATH, threeWayMergeEventLinksJson } from '../engine/event-links.js';
import { LOOPS_LEDGER_PATH, reconcileLedgerWithMarkdownDiff, threeWayMergeLedgerJson } from '../engine/loop-ledger.js';
import { isPageLocked, parsePageMarkdown, serializePageMarkdown } from '../engine/markdown-ast.js';

// 待审与并发合入时的类型感知三方合并（按文件类型分派：loops.json 走结构化账本合并，.md 走 Markdown AST 行级并集合并）：
// - current 与 base 相同 -> 接受 incoming 中允许写入的修改
// - current 已等于 incoming -> 跳过
// - 两边都改过同一页 -> 按类型合并，杜绝把 JSON 喂给 Markdown 解析器静默吞变更或拼坏语法。
export function threeWayMergeFile(base, current, incoming, relPath = '', { respectWriteLocks = true } = {}) {
    if (incoming === undefined) return current;
    if (current === incoming) return current;
    if (current === undefined) return incoming;
    const fastForward = current === base;
    const isLedgerJson = relPath === LOOPS_LEDGER_PATH
        || (!relPath && typeof incoming === 'string' && incoming.trim().startsWith('{') && incoming.includes('"items"') && incoming.includes('"updatedThrough"'));
    if (isLedgerJson) {
        return fastForward ? incoming : threeWayMergeLedgerJson(base, current, incoming);
    }
    const isEventLinksJson = relPath === EVENT_LINKS_PATH
        || (!relPath && typeof incoming === 'string' && incoming.trim().startsWith('{') && incoming.includes('"events"') && incoming.includes('"updatedThrough"'));
    if (isEventLinksJson) {
        return fastForward ? incoming : threeWayMergeEventLinksJson(base, current, incoming);
    }
    if (fastForward && (!respectWriteLocks || (relPath && !relPath.endsWith('.md')))) {
        return incoming;
    }
    try {
        const curPage = parsePageMarkdown(current);
        if (respectWriteLocks && isPageLocked(curPage)) return current;
        if (fastForward) {
            if (!curPage.sections.some((sec) => sec.locked)) return incoming;
            if (incoming === null) return current;
            const inPage = parsePageMarkdown(incoming);
            return restoreLockedSections(curPage, inPage, curPage).size ? serializePageMarkdown(inPage) : incoming;
        }
        const inPage = parsePageMarkdown(incoming);
        const basePage = parsePageMarkdown(base || '');
        const baseSecs = new Map(basePage.sections.map((s) => [s.heading, s.content || '']));
        let changed = false;
        for (const inSec of inPage.sections) {
            const curSec = curPage.sections.find((s) => s.heading === inSec.heading);
            if (respectWriteLocks && curSec?.locked) continue;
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

function isWikiMarkdownPath(relPath) {
    return relPath.startsWith('wiki/') && relPath.endsWith('.md');
}

function restoreLockedSections(referencePage, draftPage, restorePage) {
    const restored = new Set();
    const occurrences = new Map();
    const draftSections = [...draftPage.sections];
    for (const sec of referencePage.sections) {
        const { heading } = sec;
        const occurrence = occurrences.get(heading) || 0;
        occurrences.set(heading, occurrence + 1);
        if (!sec.locked) continue;

        const saved = restorePage?.sections.filter((s) => s.heading === heading)[occurrence];
        const draft = draftSections.filter((s) => s.heading === heading)[occurrence];
        if (draft?.content === saved?.content && draft?.locked === saved?.locked) continue;
        if (draft && saved) {
            Object.assign(draft, saved);
        } else if (saved) {
            draftPage.sections.splice(restorePage.sections.indexOf(saved), 0, { ...saved });
        } else {
            draftPage.sections.splice(draftPage.sections.indexOf(draft), 1);
            if (!draftPage.sections.some((s) => s.heading === heading && s.locked)) {
                draftPage.frontmatter.locked_sections = draftPage.frontmatter.locked_sections.filter((h) => h !== heading);
            }
        }
        restored.add(heading);
    }
    return restored;
}

function enforceWriteLocks(referenceFiles, files, protectedPaths, protectedSections, restoreFrom = referenceFiles) {
    for (const [relPath, content] of Object.entries(referenceFiles || {})) {
        const saved = restoreFrom?.[relPath];
        const draft = files[relPath];
        if (!isWikiMarkdownPath(relPath) || draft === saved || typeof content !== 'string') continue;
        const referencePage = parsePageMarkdown(content);
        if (isPageLocked(referencePage)) {
            if (saved === undefined) delete files[relPath];
            else files[relPath] = saved;
            protectedPaths.add(relPath);
            continue;
        }
        const lockedSections = referencePage.sections.filter((sec) => sec.locked);
        if (!lockedSections.length) continue;
        if (draft === undefined) {
            files[relPath] = saved;
            protectedPaths.add(relPath);
            for (const sec of lockedSections) protectedSections.add(`${relPath}##${sec.heading}`);
            continue;
        }

        const draftPage = parsePageMarkdown(draft);
        const restorePage = saved === content ? referencePage : saved && parsePageMarkdown(saved);
        const restored = restoreLockedSections(referencePage, draftPage, restorePage);
        if (restored.size) {
            files[relPath] = serializePageMarkdown(draftPage);
            protectedPaths.add(relPath);
            for (const heading of restored) protectedSections.add(`${relPath}##${heading}`);
        }
    }
}

export async function commitVaultTransaction({
    vcs,
    baseHead = null,
    baseFiles = null,
    nextFiles = {},
    isContextValid = null,
    reconcileLedger = null,
    threeWayMergeFile: mergeFile = threeWayMergeFile,
    onHeadConflict = 'merge',
    onRebased = null,
    commitMeta = {},
    afterCommit = null
} = {}) {
    if (!vcs || typeof vcs.createCommit !== 'function') {
        throw new Error('事务提交器缺少有效的 vcs 实例');
    }
    const checkCtx = typeof isContextValid === 'function' ? isContextValid : () => true;
    let effectiveStaging = commitMeta.stagingVault || null;
    const discardStaging = () => {
        disposeStagingSafe(effectiveStaging);
        effectiveStaging = null;
    };

    if (!checkCtx()) {
        discardStaging();
        return {
            committed: false,
            switchedContext: true,
            commit: null,
            finalFiles: null,
            rebased: false,
            ledgerCorruptProtected: false,
            lockedProtectedPaths: [],
            lockedProtectedSections: []
        };
    }

    let liveHead = null;
    try {
        if (baseHead) liveHead = await vcs.getHeadCommit();
    } catch (err) {
        discardStaging();
        throw err;
    }
    if (baseHead?.vaultId && liveHead?.vaultId && liveHead.vaultId !== baseHead.vaultId) {
        discardStaging();
        const err = new Error(`事务提交跨库冲突：活跃记忆库已从 ${baseHead.vaultId} 切换为 ${liveHead.vaultId}，已阻止写入`);
        err.code = 'VAULT_CONFLICT';
        throw err;
    }
    const headDrifted = Boolean(liveHead && liveHead.vaultId === baseHead.vaultId && liveHead.commitId !== baseHead.commitId);
    const headConflict = (detail, cause) => {
        discardStaging();
        return new Error(`事务提交并发冲突：HEAD 已从 ${baseHead.commitId} 变为 ${liveHead.commitId}，${detail}`, { cause });
    };
    if (headDrifted && onHeadConflict === 'throw') throw headConflict('请基于最新版本重试');
    if (headDrifted && (typeof mergeFile !== 'function' || typeof vcs.readTreeFiles !== 'function' || !liveHead.tree)) {
        throw headConflict('无法安全执行三方合并');
    }

    let baseline = baseFiles;
    let liveFiles = null;
    try {
        if (!baseline && baseHead?.tree && typeof vcs.readTreeFiles === 'function') {
            baseline = await vcs.readTreeFiles(baseHead.tree);
        }
        if (headDrifted) liveFiles = await vcs.readTreeFiles(liveHead.tree);
    } catch (err) {
        if (headDrifted) throw headConflict('无法读取三方合并所需的文件', err);
        discardStaging();
        throw err;
    }
    if (headDrifted && (!baseline || !liveFiles)) throw headConflict('缺少三方合并所需的文件');

    let finalFiles = cleanFilesMap(nextFiles);
    let ledgerCorruptProtected = false;
    let ledgerWarning = '';
    const lockedPaths = new Set();
    const lockedSections = new Set();
    const respectWriteLocks = commitMeta.source !== 'manual-edit';
    const enforceBeforeMerge = () => {
        if (!respectWriteLocks) return;
        enforceWriteLocks(baseline, finalFiles, lockedPaths, lockedSections);
        // 先按基准撤销本次事务对并发侧新锁内容的改动，再协调账本。
        if (liveFiles) enforceWriteLocks(liveFiles, finalFiles, lockedPaths, lockedSections, baseline);
        if (lockedPaths.size) discardStaging();
    };
    enforceBeforeMerge();

    if (reconcileLedger?.enabled) {
        const rec = reconcileLedgerWithMarkdownDiff(baseline || {}, finalFiles, {
            removedPromiseMode: reconcileLedger.removedPromiseMode || 'delete',
            currentFloor: Number(reconcileLedger.currentFloor ?? commitMeta.compiledThrough ?? baseHead?.compiledThrough ?? 0),
            forceMarkdownPriority: Boolean(reconcileLedger.forceMarkdownPriority),
            preserveExistingFlags: Boolean(reconcileLedger.preserveExistingFlags),
            onCorrupt: reconcileLedger.onCorrupt || 'preserve'
        });
        finalFiles = rec.filesMap;
        enforceBeforeMerge();
        if (rec.corruptProtected) {
            ledgerCorruptProtected = true;
            ledgerWarning = rec.warning || '';
        }
    }

    let effectiveParentId = commitMeta.parentId !== undefined
        ? commitMeta.parentId
        : (baseHead?.commitId || null);
    const rebased = headDrifted;
    if (rebased) {
        const reconciled = { ...liveFiles };
        const changedKeys = new Set([...Object.keys(finalFiles), ...Object.keys(baseline)]);
        for (const k of changedKeys) {
            if (finalFiles[k] === baseline[k]) continue;
            // 仅在并发侧未修改该文件时接受本次删除。
            if (!(k in finalFiles) && (k in baseline)) {
                if (liveFiles[k] === baseline[k]) delete reconciled[k];
                continue;
            }
            const mergedVal = mergeFile === threeWayMergeFile
                ? mergeFile(baseline[k], liveFiles[k], finalFiles[k], k, { respectWriteLocks })
                : mergeFile(baseline[k], liveFiles[k], finalFiles[k], k);
            if (mergedVal === undefined || mergedVal === null) {
                delete reconciled[k];
            } else {
                reconciled[k] = mergedVal;
            }
        }
        finalFiles = reconciled;
        if (respectWriteLocks) {
            // 合并后以并发侧原文为恢复来源，保留用户在新 HEAD 上的手工修改。
            enforceWriteLocks(baseline, finalFiles, lockedPaths, lockedSections, liveFiles);
            enforceWriteLocks(liveFiles, finalFiles, lockedPaths, lockedSections);
        }
        effectiveParentId = liveHead.commitId;
        discardStaging();
        if (typeof onRebased === 'function') onRebased({ liveHead, baseHead });
    }

    const lockedProtectedPaths = [...lockedPaths].sort();
    const lockedProtectedSections = [...lockedSections].sort();
    if (!checkCtx()) {
        discardStaging();
        return {
            committed: false,
            switchedContext: true,
            commit: null,
            finalFiles: null,
            rebased,
            ledgerCorruptProtected,
            ledgerWarning,
            lockedProtectedPaths,
            lockedProtectedSections
        };
    }

    let commit;
    try {
        commit = await vcs.createCommit({
            ...commitMeta,
            parentId: effectiveParentId,
            filesMap: finalFiles,
            stagingVault: effectiveStaging,
            expectedHeadCommitId: baseHead ? (liveHead?.commitId ?? null) : undefined
        });
    } catch (err) {
        if (err.code === 'HEAD_CONFLICT') discardStaging();
        throw err;
    }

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
        ledgerWarning,
        lockedProtectedPaths,
        lockedProtectedSections
    };
}
