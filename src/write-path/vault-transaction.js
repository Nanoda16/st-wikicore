// 轻量统一事务提交器：
// 收口自动编译、人工审批、低频维护任务与工作台/维护助手的多文件落盘提交，
// 统一执行切聊防串库校验、空键清理、待办账本一致性协调（含损坏账本保护）、
// 并发 HEAD 漂移三方合并与受控后置副作用（指针持久化、楼层隐藏、向量同步、事件广播）。

import { EVENT_LINKS_PATH, inspectEventLinks, threeWayMergeEventLinksJson } from '../engine/event-links.js';
import {
    LOOPS_LEDGER_PATH, inspectLedger, reconcileLedgerWithMarkdownDiff, syncLedgerToMarkdownFiles, threeWayMergeLedgerJson
} from '../engine/loop-ledger.js';
import { isPageLocked, parsePageMarkdown, serializePageMarkdown } from '../engine/markdown-ast.js';

// 用出现序号区分同名小节。页首正文也参与比较，避免无标题内容的删除被吞掉。
function indexSections(page) {
    const sections = new Map([['intro', { content: page.intro }]]);
    const occurrences = new Map();
    for (const sec of page.sections) {
        const occurrence = occurrences.get(sec.heading) || 0;
        occurrences.set(sec.heading, occurrence + 1);
        sections.set(occurrence + ':' + sec.heading, sec);
    }
    return sections;
}

// 保留行的顺序和重复次数，以便精确摘除旧条目。
function lineDiff(before, after) {
    const counts = new Map();
    for (const line of after) counts.set(line, (counts.get(line) || 0) + 1);
    return before.filter((line) => {
        const count = counts.get(line) || 0;
        if (count === 0) return true;
        counts.set(line, count - 1);
        return false;
    });
}

function sectionLines(section) {
    return (section?.content || '').split('\n').filter((line) => line.trim());
}

function uniqueAdditions(current, incoming, base) {
    return [...new Set(lineDiff(incoming, base))].filter((line) => !current.includes(line));
}

function sameSection(a, b) {
    return a?.content === b?.content;
}

function hasAbsentSectionLock(page, heading) {
    return page.frontmatter.locked_sections.includes(heading) && !page.sections.some((sec) => sec.heading === heading);
}

function sameList(a, b) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function parseFloor(value) {
    const text = value.trim();
    const floor = Number(text);
    return /^\d*$/.test(text) && Number.isSafeInteger(floor) ? floor : NaN;
}

function mergeFrontmatter(base, current, incoming, respectWriteLocks, reasons) {
    const frontmatter = { ...current, extra: { ...current.extra } };
    let changed = false;
    let destructive = false;
    const set = (target, key, value) => {
        if (target[key] === value) return;
        if (value === undefined) delete target[key];
        else target[key] = value;
        changed = true;
    };
    const mergeValue = (before, live, proposed) => {
        if (proposed === before || proposed === live) return live;
        if (live === before) return proposed;
        reasons.add('frontmatter-conflict');
        return live;
    };
    const mergeScalar = (target, key, before, live, proposed) => {
        destructive ||= proposed !== before;
        set(target, key, mergeValue(before, live, proposed));
    };
    const mergeList = (key) => {
        const before = base[key];
        const live = current[key];
        const proposed = incoming[key];
        if (sameList(proposed, before)) return;
        const removed = lineDiff(before, proposed);
        destructive ||= removed.length > 0;
        if (sameList(live, before)) {
            set(frontmatter, key, proposed);
            return;
        }
        if (removed.length && lineDiff(before, live).length) {
            reasons.add('frontmatter-conflict');
            return;
        }
        const kept = removed.length ? lineDiff(live, removed) : live;
        const added = uniqueAdditions(kept, proposed, before);
        if (removed.length || added.length) set(frontmatter, key, [...kept, ...added]);
    };

    for (const key of ['title', 'category', 'summary', 'status', 'tier', 'first_floor']) {
        mergeScalar(frontmatter, key, base[key], current[key], incoming[key]);
    }
    for (const key of new Set([...Object.keys(base.extra), ...Object.keys(incoming.extra)])) {
        const read = (extra) => Object.hasOwn(extra, key) ? extra[key] : undefined;
        mergeScalar(frontmatter.extra, key, read(base.extra), read(current.extra), read(incoming.extra));
    }
    for (const key of ['aliases', 'sources', 'tags']) mergeList(key);

    const before = base.updated_through;
    const live = current.updated_through;
    const proposed = incoming.updated_through;
    if (proposed !== before) {
        const baselineFloor = parseFloor(before);
        const liveFloor = parseFloor(live);
        const proposedFloor = parseFloor(proposed);
        const advances = proposedFloor >= baselineFloor;
        destructive ||= !advances;
        const mergedFloor = live !== before && advances && liveFloor >= baselineFloor
            ? String(Math.max(liveFloor, proposedFloor))
            : mergeValue(before, live, proposed);
        set(frontmatter, 'updated_through', mergedFloor);
    }

    if (respectWriteLocks) {
        if (!base.locked && incoming.locked) set(frontmatter, 'locked', true);
        const addedLocks = uniqueAdditions(current.locked_sections, incoming.locked_sections, base.locked_sections);
        if (addedLocks.length) set(frontmatter, 'locked_sections', [...current.locked_sections, ...addedLocks]);
    } else {
        mergeScalar(frontmatter, 'locked', base.locked, current.locked, incoming.locked);
        mergeList('locked_sections');
    }
    return { frontmatter, changed, destructive };
}

export function threeWayMergeFile(base, current, incoming, relPath = '', options) {
    return threeWayMergeFileDetailed(base, current, incoming, relPath, options).content;
}

// undefined 表示没有提交该文件的改动，null 表示显式删除。
export function threeWayMergeFileDetailed(base, current, incoming, relPath = '', { respectWriteLocks = true } = {}) {
    const reasons = new Set();
    const lockedSections = new Set();
    let hasDestructiveChange = incoming === null && base != null;
    const finish = (content = current, atomicAborted = false) => {
        const hasConflictReason = [...reasons].some((reason) => reason !== 'section-locked');
        return {
            content,
            changed: content !== current,
            conflict: atomicAborted || hasConflictReason,
            atomicAborted,
            reasons: [...reasons],
            lockedSections: [...lockedSections],
            hasDestructiveChange
        };
    };

    if (incoming === undefined || incoming === base) return finish();
    const fastForward = current === base;
    const looksLikeIndex = (key) => !relPath && typeof incoming === 'string' && incoming.trim().startsWith('{')
        && incoming.includes('"' + key + '"') && incoming.includes('"updatedThrough"');
    const isLedger = relPath === LOOPS_LEDGER_PATH || looksLikeIndex('items');
    const isEventLinks = relPath === EVENT_LINKS_PATH || looksLikeIndex('events');
    if (isLedger || isEventLinks) {
        try {
            const inspect = isLedger ? inspectLedger : inspectEventLinks;
            if (inspect(current ?? undefined).status === 'corrupt' || inspect(incoming ?? undefined).status === 'corrupt') {
                reasons.add('corrupt-json');
                return finish();
            }
            if (incoming !== null) {
                const merge = isLedger ? threeWayMergeLedgerJson : threeWayMergeEventLinksJson;
                return finish(fastForward || current == null || current === incoming ? incoming : merge(base, current, incoming));
            }
        } catch {
            reasons.add('corrupt-json');
            return finish();
        }
    }
    if ((relPath && !relPath.endsWith('.md')) || isLedger || isEventLinks) {
        if (current == null && incoming === null) return finish();
        if (fastForward || current === incoming) return finish(incoming);
        reasons.add('file-conflict');
        return finish();
    }

    const basePage = parsePageMarkdown(base);
    const curPage = parsePageMarkdown(current);
    const inPage = parsePageMarkdown(incoming);
    const baseSecs = indexSections(basePage);
    const originalCurSecs = indexSections(curPage);
    const curSecs = new Map(originalCurSecs);
    const inSecs = indexSections(inPage);
    // 文件缺失或两侧已一致时，以基准识别传入版的变更意图。
    const currentMetadata = current == null || current === incoming ? basePage.frontmatter : curPage.frontmatter;
    const metadata = incoming === null ? null
        : mergeFrontmatter(basePage.frontmatter, currentMetadata, inPage.frontmatter, respectWriteLocks, reasons);
    hasDestructiveChange ||= Boolean(metadata?.destructive);
    const changes = [];
    for (const key of new Set([...baseSecs.keys(), ...inSecs.keys()])) {
        const baseSec = baseSecs.get(key);
        const inSec = inSecs.get(key);
        if (sameSection(baseSec, inSec)) continue;
        const baseLines = sectionLines(baseSec);
        const inLines = sectionLines(inSec);
        const removed = lineDiff(baseLines, inLines);
        hasDestructiveChange ||= !inSec || removed.length > 0;
        changes.push({ key, baseSec, inSec, baseLines, inLines, removed });
    }

    if (respectWriteLocks && isPageLocked(curPage)) {
        reasons.add('page-locked');
        return finish(current, true);
    }
    if (current === incoming || (current == null && incoming === null)) return finish();
    if (!fastForward && (incoming === null || (base != null && current == null))) {
        reasons.add('line-conflict');
        if (incoming !== null) return finish(current, hasDestructiveChange);
    }

    let changed = Boolean(metadata?.changed);
    for (const { key, baseSec, inSec, baseLines, inLines, removed } of changes) {
        const curSec = curSecs.get(key);
        const heading = inSec?.heading ?? baseSec?.heading;
        if (respectWriteLocks && (curSec?.locked ?? hasAbsentSectionLock(curPage, heading))) {
            reasons.add('section-locked');
            lockedSections.add(heading);
            continue;
        }
        if (sameSection(curSec, baseSec)) {
            if (inSec) curSecs.set(key, inSec);
            else curSecs.delete(key);
            changed = true;
            continue;
        }
        if (sameSection(curSec, inSec)) continue;

        const curLines = sectionLines(curSec);
        if ((!inSec || removed.length) && (!curSec || lineDiff(baseLines, curLines).length)) {
            reasons.add('line-conflict');
            continue;
        }
        // 当前侧保留了所有基准行时，摘除旧行并保留其新增内容。
        // 若当前侧已删节，纯新增只携带 incoming 新写的行。
        const kept = removed.length ? lineDiff(curLines, removed) : curLines;
        const added = uniqueAdditions(kept, inLines, baseLines);
        if (removed.length || added.length) {
            if (!inSec && !kept.length) curSecs.delete(key);
            else curSecs.set(key, { ...(curSec || inSec), content: [...kept, ...added].join('\n') });
            changed = true;
        }
    }

    if (reasons.has('frontmatter-conflict') || (hasDestructiveChange && reasons.size)) return finish(current, true);
    if (incoming === null) return finish(fastForward ? null : current);

    // 保留同名小节各自的锁标记，锁定列表无法单独表达这种情况。
    let preservedSectionLock = false;
    for (const [key, sec] of curSecs) {
        if (key === 'intro') continue;
        const baseLocked = baseSecs.get(key)?.locked ?? hasAbsentSectionLock(basePage, sec.heading);
        const curLocked = originalCurSecs.get(key)?.locked ?? hasAbsentSectionLock(curPage, sec.heading);
        const inLocked = inSecs.get(key)?.locked ?? hasAbsentSectionLock(inPage, sec.heading);
        const locked = (respectWriteLocks && curLocked) || (inLocked === baseLocked ? curLocked : inLocked);
        preservedSectionLock ||= locked && !inLocked;
        if (locked !== sec.locked) {
            curSecs.set(key, { ...sec, locked });
            changed = true;
        }
    }
    preservedSectionLock ||= respectWriteLocks && curPage.frontmatter.locked_sections.some((heading) =>
        !inPage.frontmatter.locked_sections.includes(heading));
    if (fastForward && !reasons.size && !preservedSectionLock) return finish(incoming);
    if (!changed) return finish();
    // 保留并发侧的小节顺序，快进时沿用传入版顺序。
    const keys = fastForward ? new Set([...inSecs.keys(), ...curSecs.keys()]) : curSecs.keys();
    curPage.frontmatter = metadata.frontmatter;
    curPage.intro = curSecs.get('intro').content;
    curPage.sections = [...keys].filter((key) => key !== 'intro' && curSecs.has(key)).map((key) => curSecs.get(key));
    return finish(serializePageMarkdown(curPage));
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

function setMergedFile(files, relPath, content) {
    if (content == null) delete files[relPath];
    else files[relPath] = content;
}

export function formatMergeConflicts(conflicts) {
    return conflicts.map(({ relPath, reasons, lockedSections }) =>
        relPath + '（' + [...reasons, ...lockedSections].join('、') + '）').join('；');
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
    onMergeConflict = 'keep-current',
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
            conflicted: false,
            conflicts: [],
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
    const conflictByPath = new Map();
    const respectWriteLocks = commitMeta.source !== 'manual-edit';
    const recordConflict = (relPath, result) => {
        if (result.reasons.includes('page-locked') || result.lockedSections.length) {
            lockedPaths.add(relPath);
            for (const heading of result.lockedSections) lockedSections.add(relPath + '##' + heading);
            discardStaging();
        }
        if (!result.conflict) return;
        const previous = conflictByPath.get(relPath);
        const reasons = [...new Set([...(previous?.reasons || []), ...result.reasons])];
        const sections = [...new Set([...(previous?.lockedSections || []), ...result.lockedSections])];
        conflictByPath.set(relPath, {
            relPath, reasons, atomicAborted: result.atomicAborted || Boolean(previous?.atomicAborted), lockedSections: sections
        });
    };
    const enforceWriteLocks = (referenceFiles) => {
        if (!respectWriteLocks) return;
        for (const [relPath, current] of Object.entries(referenceFiles || {})) {
            if (!relPath.endsWith('.md') || finalFiles[relPath] === current) continue;
            const guarded = threeWayMergeFileDetailed(current, current, finalFiles[relPath] ?? null, relPath);
            recordConflict(relPath, guarded);
            if (guarded.changed && guarded.content !== finalFiles[relPath]) discardStaging();
            setMergedFile(finalFiles, relPath, guarded.content);
        }
    };

    let effectiveParentId = commitMeta.parentId !== undefined
        ? commitMeta.parentId
        : (baseHead?.commitId || null);
    const rebased = headDrifted;
    const customMerge = mergeFile !== threeWayMergeFile;
    if (rebased) {
        const reconciled = { ...liveFiles };
        const changedKeys = new Set([...Object.keys(finalFiles), ...Object.keys(baseline)]);
        for (const k of changedKeys) {
            if (finalFiles[k] === baseline[k]) continue;
            // 完整保留提交意图，直到合并器检查删除、改写以及跨小节动作的两端。
            const incoming = finalFiles[k] ?? null;
            const detailed = threeWayMergeFileDetailed(baseline[k], liveFiles[k], incoming, k, { respectWriteLocks });
            let content = detailed.content;
            const protectedChange = detailed.reasons.includes('frontmatter-conflict')
                || detailed.reasons.includes('page-locked') || detailed.lockedSections.length > 0;
            if (!customMerge || incoming === null || protectedChange) recordConflict(k, detailed);
            if (customMerge && incoming !== null && !(protectedChange && detailed.atomicAborted)) {
                content = mergeFile(baseline[k], liveFiles[k], incoming, k);
            }
            setMergedFile(reconciled, k, content);
        }
        finalFiles = reconciled;
        if (customMerge) enforceWriteLocks(liveFiles);
        effectiveParentId = liveHead.commitId;
        discardStaging();
    } else {
        enforceWriteLocks(baseline);
    }

    const resultDetails = () => ({
        rebased,
        ledgerCorruptProtected,
        ledgerWarning,
        lockedProtectedPaths: [...lockedPaths].sort(),
        lockedProtectedSections: [...lockedSections].sort(),
        conflicted: conflictByPath.size > 0,
        conflicts: [...conflictByPath.values()]
    });
    const abort = (switchedContext = false) => {
        discardStaging();
        return {
            committed: false,
            switchedContext,
            commit: null,
            finalFiles: null,
            ...resultDetails()
        };
    };
    const shouldAbort = () => onMergeConflict === 'abort' && conflictByPath.size > 0;
    if (shouldAbort()) return abort();

    const parentFiles = liveFiles || baseline || {};
    if (reconcileLedger?.enabled) {
        try {
            const rec = reconcileLedgerWithMarkdownDiff(parentFiles, finalFiles, {
                removedPromiseMode: reconcileLedger.removedPromiseMode || 'delete',
                currentFloor: Number(reconcileLedger.currentFloor ?? commitMeta.compiledThrough ?? baseHead?.compiledThrough ?? 0),
                forceMarkdownPriority: Boolean(reconcileLedger.forceMarkdownPriority),
                preserveExistingFlags: Boolean(reconcileLedger.preserveExistingFlags),
                onCorrupt: reconcileLedger.onCorrupt || 'preserve'
            });
            if (Object.keys(rec.filesMap).some((key) => rec.filesMap[key] !== finalFiles[key])) discardStaging();
            finalFiles = rec.filesMap;
            enforceWriteLocks(parentFiles);
            ledgerCorruptProtected = Boolean(rec.corruptProtected);
            ledgerWarning = rec.warning || '';
        } catch (err) {
            discardStaging();
            throw err;
        }
        if (shouldAbort()) return abort();
    }

    // 结构化合并可能保留 Markdown 草稿里还没有的并发待办变更，统一从合并后的账本生成投影。
    if ((rebased || reconcileLedger?.enabled) && !conflictByPath.size
        && finalFiles[LOOPS_LEDGER_PATH] !== parentFiles[LOOPS_LEDGER_PATH]) {
        const { status, ledger } = inspectLedger(finalFiles[LOOPS_LEDGER_PATH]);
        if (status === 'valid') {
            const projected = { ...finalFiles };
            syncLedgerToMarkdownFiles(ledger, projected);
            if (Object.keys(projected).some((key) => projected[key] !== finalFiles[key])) discardStaging();
            finalFiles = projected;
            enforceWriteLocks(parentFiles);
            if (shouldAbort()) return abort();
        }
    }

    if (!checkCtx()) return abort(true);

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
        if (err.code === 'HEAD_CONFLICT') {
            discardStaging();
            if (onMergeConflict === 'abort') {
                const changedPaths = [...new Set([...Object.keys(parentFiles), ...Object.keys(finalFiles)])]
                    .filter((key) => parentFiles[key] !== finalFiles[key]);
                for (const relPath of changedPaths.length ? changedPaths : ['HEAD']) {
                    recordConflict(relPath, {
                        conflict: true, reasons: ['head-conflict'], atomicAborted: true, lockedSections: []
                    });
                }
                return abort();
            }
        }
        throw err;
    }

    if (rebased && typeof onRebased === 'function') onRebased({ liveHead, baseHead });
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
        ...resultDetails()
    };
}
