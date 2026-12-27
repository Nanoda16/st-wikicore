// 内存环形缓冲诊断：仅保留最近 5 次请求脱敏元数据，绝不落盘、绝不记录密钥或聊天正文
const MAX_REQUEST_DIAGNOSTICS = 5;
const requestDiagnostics = [];

function redactSecretText(raw, knownSecret = '') {
    let text = String(raw ?? '');
    if (!text) return '';
    // 先移除可能附带的原始返回片段，防止聊天正文或模型正文进入诊断信息
    text = text.split(/(?:返回|原始)片段\s*[:：]/, 1)[0];
    const secret = String(knownSecret || '').trim();
    if (secret.length >= 6) {
        text = text.split(secret).join('[REDACTED]');
    }
    text = text
        .replace(/\b(authorization|x-goog-api-key|api[_-]?key)\s*[:=]\s*(?:Bearer\s+)?[^\s"',;)\]]+/gi, '$1=[REDACTED]')
        .replace(/\bBearer\s+[^\s"',;)\]]+/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9._-]{4,}/g, '[REDACTED]')
        .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
        .replace(/\s+/g, ' ')
        .trim();
    return text;
}

function sanitizeDiagnosticField(raw, maxLen = 64, knownSecret = '') {
    const cleaned = redactSecretText(raw, knownSecret);
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

const count = v => Number.isSafeInteger(v) && v >= 0 ? v : 0;
const routes = ['direct', 'st_proxy', 'st_main', 'st_profile'];

function sanitizeDiagnosticEntry(entry = {}, knownSecret = '') {
    const rawStatus = entry?.httpStatus;
    const statusNum = rawStatus === null || rawStatus === undefined || rawStatus === ''
        ? null
        : Number(rawStatus);
    return {
        ts: sanitizeDiagnosticField(entry?.ts || new Date().toISOString(), 32, knownSecret),
        taskType: sanitizeDiagnosticField(entry?.taskType || 'chat', 48, knownSecret),
        route: routes.includes(entry.route) ? entry.route : 'unknown',
        requestedMode: routes.includes(entry.requestedMode) ? entry.requestedMode : 'unknown',
        requestId: count(entry.requestId),
        attempt: count(entry.attempt),
        retry: count(entry.retry),
        maxRetries: count(entry.maxRetries),
        timeoutMs: count(entry.timeoutMs),
        totalElapsedMs: Math.max(0, Math.round(Number(entry.totalElapsedMs) || 0)),
        delayMs: count(entry.delayMs),
        action: sanitizeDiagnosticField(entry.action, 16, knownSecret),
        outcome: sanitizeDiagnosticField(entry.outcome, 24, knownSecret),
        sentTools: Boolean(entry.sentTools),
        taskSource: ['stage', 'default'].includes(entry.taskSource) ? entry.taskSource : 'explicit',
        profileName: sanitizeDiagnosticField(entry?.profileName || '', 64, knownSecret),
        model: sanitizeDiagnosticField(entry?.model || '', 80, knownSecret),
        sentResponseFormat: Boolean(entry?.sentResponseFormat),
        presetApplied: Boolean(entry?.presetApplied),
        presetEntryCount: Math.max(0, Math.floor(Number(entry?.presetEntryCount) || 0)),
        httpStatus: Number.isFinite(statusNum) && statusNum > 0 ? Math.floor(statusNum) : null,
        finishReason: sanitizeDiagnosticField(entry?.finishReason || '', 48, knownSecret),
        elapsedMs: Math.max(0, Math.round(Number(entry?.elapsedMs) || 0)),
        errorSummary: sanitizeDiagnosticField(entry?.errorSummary || '', 160, knownSecret)
    };
}

/** 写入一条内存脱敏请求诊断元数据（最多保留最近 5 条）。 */
export function recordRequestDiagnostic(entry = {}, { knownSecret = '' } = {}) {
    const sanitized = sanitizeDiagnosticEntry(entry, knownSecret);
    requestDiagnostics.push(sanitized);
    while (requestDiagnostics.length > MAX_REQUEST_DIAGNOSTICS) {
        requestDiagnostics.shift();
    }
    return { ...sanitized };
}

// 取消发生在退避期时没有新的发送。只标记原记录，不恢复已清空或已淘汰的条目。
export function cancelPendingRetry(requestId, attempt, totalElapsedMs) {
    const pending = requestDiagnostics.find(item => item.requestId === requestId && item.attempt === attempt);
    if (!pending) return;
    pending.action = 'cancelled';
    pending.totalElapsedMs = Math.round(totalElapsedMs);
    pending.errorSummary = '等待重试时已取消';
}

/** 返回最近 5 次请求脱敏元数据副本（最新在前）。 */
export function getRecentRequestDiagnostics() {
    return requestDiagnostics.map((item) => ({ ...item })).reverse();
}

/** 清空内存中的最近请求诊断缓冲。 */
export function clearRequestDiagnostics() {
    requestDiagnostics.length = 0;
}

/** 格式化诊断条目为可安全复制分享的纯文本报告（再次白名单脱敏兜底）。 */
export function formatDiagnosticsForCopy(entries = undefined) {
    const rawList = Array.isArray(entries) ? entries : getRecentRequestDiagnostics();
    if (rawList.length === 0) {
        return 'ST-WikiCore 最近请求诊断（无记录）';
    }
    const header = `ST-WikiCore 最近请求诊断（共 ${rawList.length} 条，已脱敏，不含密钥与聊天正文）`;
    const lines = rawList.slice(0, MAX_REQUEST_DIAGNOSTICS).map((raw, idx) => {
        const item = sanitizeDiagnosticEntry(raw);
        const parts = [
            `#${idx + 1} ${item.ts}`,
            `task=${item.taskType || 'chat'}`,
            `source=${item.taskSource}`,
            `request=${item.requestId || '-'}`,
            `route=${item.route}`,
            `requested=${item.requestedMode}`,
            `attempt=${item.attempt || '-'}`,
            `retry=${item.retry}/${item.maxRetries}`,
            `timeout=${item.timeoutMs}ms`,
            `outcome=${item.outcome || '-'}`,
            `action=${item.action || '-'}`,
            `delay=${item.delayMs}ms`,
            `total=${item.totalElapsedMs}ms`,
            `tools=${item.sentTools ? 'on' : 'off'}`,
            `profile=${item.profileName || '-'}`,
            `model=${item.model || '-'}`,
            `response_format=${item.sentResponseFormat ? 'on' : 'off'}`,
            `preset=${item.presetApplied ? `on(${item.presetEntryCount})` : 'off'}`,
            `http=${item.httpStatus ?? '-'}`,
            `finish=${item.finishReason || '-'}`,
            `elapsed=${item.elapsedMs}ms`
        ];
        if (item.errorSummary) parts.push(`summary=${item.errorSummary}`);
        return parts.join(' | ');
    });
    return [header, ...lines].join('\n');
}
