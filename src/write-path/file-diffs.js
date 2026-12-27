// 仅缺失或 null 表示文件不存在。空文本是有效内容，供编译、区间重编和旧版待审恢复共用。
export function diffFileSnapshots(beforeFiles, afterFiles) {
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

export async function readReviewDiffs(vcs, review) {
    const diffs = review.fileDiffs || [];
    if (diffs.length || !review.nextFiles) return diffs;
    // 旧版待审项只存整库快照，从基准树恢复逐文件增删。
    const parent = review.parentCommitId && await vcs.getCommit(review.parentCommitId);
    if (!parent?.tree) throw new Error('旧版待审项缺少原始基准，无法安全合入，请重新编译该批次');
    return diffFileSnapshots(await vcs.readTreeFiles(parent.tree), review.nextFiles);
}
