/** Shared result summary for both manual portrait entry points. */
export function describeProfileResult(result, requested, now = Date.now()) {
    if (result.switchedContext) return '聊天已切换，本批结果未写入';
    if (result.conflicted) return '写入冲突，本批未写入，请查看待审或运行日志';
    const updated = result.report?.length || 0;
    const failures = result.failures || [];
    const pending = Math.max(0, requested - updated - failures.length);
    const wait = Math.max(0, Math.ceil(((result.cooldownUntil || 0) - now) / 1000));
    return `已更新 ${updated}/${requested} 人，失败 ${failures.length} 人，未更新/未执行 ${pending} 人` +
        (wait ? `；限流冷却剩余约 ${wait} 秒` : '') +
        (failures.length ? `；首个失败：${failures[0].reason}（详情见概览调度日志）` : '');
}
