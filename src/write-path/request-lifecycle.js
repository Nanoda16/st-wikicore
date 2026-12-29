// 每轮调用有一组重试预算。一次实际发送对应一条诊断，协议协商不消耗重试预算。
import { DEFAULT_CHAT_TIMEOUT_MS } from '../config/defaults.js';
import { parseJsonObjectFromLlm } from '../engine/llm-output.js';
import { isInputContextLimitError } from '../engine/input-context-limit.js';
import { cancelPendingRetry, recordRequestDiagnostic } from './request-diagnostics.js';

export function nowMs() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function boundedNumber(value, fallback, min, max) {
    const n = Number(value ?? fallback);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function chatPolicy(profile, minTimeoutMs, host) {
    return {
        timeoutMs: boundedNumber(profile?.timeoutMs, DEFAULT_CHAT_TIMEOUT_MS, minTimeoutMs, 2147483647),
        // 无法保证宿主停止了底层生成，不自动重复提交。
        maxRetries: host ? 0 : boundedNumber(profile?.retries, 2, 0, 5)
    };
}

function cancelReason(signal) {
    return signal.reason ?? new Error('任务已取消');
}

// 即使宿主或 fetch 插件忽略 signal，也要停止等待且不采纳迟到的结果。
export async function withRequestDeadline(timeoutMs, signal, send) {
    if (signal?.aborted) throw cancelReason(signal);
    const controller = new AbortController();
    let stop;
    const interrupted = new Promise((_, reject) => { stop = reject; });
    const abort = reason => {
        stop(reason);
        controller.abort(reason);
    };
    const onCancel = () => abort(cancelReason(signal));
    const timer = setTimeout(() => abort(Object.assign(
        new Error(`请求超时 (${timeoutMs}ms)`), { code: 'WIKI_REQUEST_TIMEOUT' }
    )), timeoutMs);
    signal?.addEventListener('abort', onCancel, { once: true });
    try {
        const pending = Promise.resolve().then(() => {
            if (controller.signal.aborted) throw controller.signal.reason;
            return send(controller.signal);
        });
        return await Promise.race([interrupted, pending]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCancel);
    }
}

function waitForRetry(ms, signal) {
    if (signal?.aborted) return Promise.reject(cancelReason(signal));
    return new Promise((resolve, reject) => {
        const onCancel = () => {
            clearTimeout(timer);
            reject(cancelReason(signal));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onCancel);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onCancel, { once: true });
    });
}

function failureKind(err, signal) {
    if (signal?.aborted) return 'cancelled';
    if (err?.code === 'WIKI_REQUEST_TIMEOUT') return 'timeout';
    if (err?.code === 'CONTENT_REFUSAL') return 'refusal';
    if (isInputContextLimitError(err)) return 'context';
    if (err?.code === 'EMPTY_MODEL_RESPONSE') return 'empty';
    if (err?.code === 'REASONING_TRUNCATED') return 'truncated';
    if (err?.code === 'INVALID_MODEL_JSON') return 'envelope';
    if (/MALFORMED_FUNCTION_CALL|function_call_filter/i.test(String(err?.message || ''))) return 'tool_error';
    return err?.status ? 'http_error' : 'error';
}

// 错误正文可能回显整段提示或密钥。异常原样交给上层，诊断只用本地生成的摘要。
const summaries = {
    cancelled: '已取消', refusal: '内容安全拦截', context: '输入上下文超限',
    empty: '接口返回空正文', truncated: '推理模型耗尽输出额度', envelope: '上游返回错误信封',
    tool_error: '工具调用错误', http_error: 'HTTP 请求失败', error: '调用失败'
};

// HTTP 状态与 200 错误信封共用不可重试分类。协议协商仍优先处理。
const permanentErrors = new Set([
    '400', '401', '403', '404', '422', 'auth_error', 'authentication_error',
    'invalid_api_key', 'invalid_request_error', 'permission_denied', 'model_not_found'
]);

export function isPermanentRequestError(value) {
    return permanentErrors.has(String(value).toLowerCase());
}

function recovery(kind, err, payload, retry, maxRetries) {
    if (err?.permanent || ['cancelled', 'context', 'refusal', 'tool_error'].includes(kind)) return { action: 'stop' };
    if ([400, 422].includes(err?.status) && (payload?.response_format || payload?.tools)) {
        const stripped = ['response_format', 'tools'].filter(k => payload[k]);
        return { action: 'downgrade', stripped };
    }
    if (retry >= maxRetries || isPermanentRequestError(err?.status)) return { action: 'stop' };
    const delayMs = err?.status === 429
        ? (err.retryAfterMs || Math.min(20000, 2500 * 2 ** retry))
        : 600 * 2 ** retry;
    return { action: 'retry', delayMs };
}

let requestSequence = 0;

export async function runChatAttempts({ meta, policy, payload, signal, apiKey, checkReplyJson, onRetry, fallbackMessages = null, send }) {
    const started = nowMs();
    const requestId = ++requestSequence;
    const { timeoutMs, maxRetries } = policy;
    let retry = 0;
    let usedFallbackMessages = false;
    for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw cancelReason(signal);
        const t0 = nowMs();
        const trace = {
            ...meta, requestId, attempt, retry, maxRetries, timeoutMs,
            sentResponseFormat: Boolean(payload?.response_format),
            sentTools: Boolean(payload?.tools)
        };
        const record = (outcome, errorSummary, action = 'stop', delayMs = 0) => {
            const end = nowMs();
            recordRequestDiagnostic({
                ...trace, outcome, errorSummary, action, delayMs,
                elapsedMs: end - t0, totalElapsedMs: end - started
            }, { knownSecret: apiKey });
        };
        try {
            const result = await send(trace, payload);
            trace.model = result.model;
            trace.finishReason = result.finishReason;
            if (checkReplyJson) result.jsonValid = Boolean(parseJsonObjectFromLlm(result.content, { tagName: '' }));
            if (result.finishReason === 'length') record('truncated', '输出达到长度上限截断');
            else if (result.jsonValid === false) record('non_json', '返回非纯 JSON');
            else record('ok', '');
            return usedFallbackMessages ? { ...result, usedFallbackMessages: true } : result;
        } catch (err) {
            const kind = failureKind(err, signal);
            let plan = recovery(kind, err, payload, retry, maxRetries);
            // Native history cannot be sent to a no-tools endpoint. The conversational caller
            // supplies its canonical textual projection for capability negotiation.
            const hasFallback = typeof fallbackMessages === 'function' || Array.isArray(fallbackMessages);
            if (plan.action === 'downgrade' && payload?.tools && !hasFallback &&
                payload.messages?.some(m => m.role === 'tool' || m.tool_calls?.length)) {
                plan = { action: 'stop' };
            }
            trace.httpStatus ??= err?.status ?? err?.cause?.status;
            let summary = summaries[kind];
            if (kind === 'timeout') {
                summary = `请求超时 (${timeoutMs}ms) · 第 ${retry + 1}/${maxRetries + 1} 次尝试，${plan.action === 'retry' ? '即将重试' : '已结束'}`;
                const elapsed = Math.round(nowMs() - started);
                err = Object.assign(new Error(`${summary} · 本轮累计 ${elapsed}ms`, { cause: err }), {
                    code: 'WIKI_REQUEST_TIMEOUT'
                });
            }
            if (plan.action === 'downgrade') summary = `已降级剥离 ${plan.stripped.join('/')} 重试`;
            record(kind, summary, plan.action, plan.delayMs);
            if (plan.action === 'stop') throw err;
            if (plan.action === 'downgrade') {
                const { response_format, tools, tool_choice, ...fallback } = payload;
                if (tools && hasFallback) {
                    fallback.messages = typeof fallbackMessages === 'function' ? fallbackMessages() : fallbackMessages;
                    usedFallbackMessages = true;
                }
                payload = fallback;
                continue;
            }
            try {
                onRetry?.({ status: trace.httpStatus, retry: retry + 1, maxRetries, delayMs: plan.delayMs });
                await waitForRetry(plan.delayMs, signal);
                onRetry?.(null);
            } catch (cancelled) {
                cancelPendingRetry(requestId, attempt, nowMs() - started);
                throw cancelled;
            }
            retry++;
        }
    }
}
