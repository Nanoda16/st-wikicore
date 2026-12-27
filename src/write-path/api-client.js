// OpenAI 兼容 API 客户端：直连、/models 拉取、连通测试、酒馆代理/Profile 复用、超时重试与可选 Embedding

import { chatPolicy, nowMs, runChatAttempts, withRequestDeadline } from './request-lifecycle.js';
import { getPromptMetadata } from './st-preset-bridge.js';
import {
    detectDecisionsVendor,
    getDefaultDecisionModel,
    normalizeDecisionsUrl
} from '../config/profile-protocol.js';
import { getContentRefusalError, hasModelError } from '../engine/llm-output.js';
import { isInputContextLimitError } from '../engine/input-context-limit.js';

export { detectDecisionsVendor, normalizeDecisionsUrl };

export {
    clearRequestDiagnostics, formatDiagnosticsForCopy, getRecentRequestDiagnostics, recordRequestDiagnostic
} from './request-diagnostics.js';

// 酒馆助手脚本可能晚于扩展加载，也可能在运行中卸载或重挂 fetch。
export function fetchAtRequestTime(...args) {
    return globalThis.fetch(...args);
}
export const normalizeGeminiDecisionsUrl = normalizeDecisionsUrl;

export function normalizeBaseUrl(rawUrl) {
    let url = String(rawUrl || '').trim();
    if (!url) return '';
    url = url.replace(/\/+$/, '');
    // 如果用户填了完整 endpoint（如 .../chat/completions 或 .../models），自动剥离尾部路径
    url = url.replace(/\/(chat\/completions|models|embeddings)$/i, '');
    // 若路径不含版本号段（如 /v1 /v2 /v3 /openai/v1），默认补 /v1
    try {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/\/+$/, '');
        if (!path || path === '') {
            return `${url}/v1`;
        }
        return url;
    } catch {
        return url;
    }
}

async function dispatchHttp({ url, method = 'GET', headers = {}, body = undefined, useStProxy = false, timeoutMs = 60000, fetchImpl = fetchAtRequestTime, signal = null, checkContentRefusal = false, trace = null }) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('当前环境缺少 fetch 实现');
    }

    // 若用户开启经酒馆后端代理绕过手机 CORS（标准 SillyTavern 提供 /proxy/:url）
    let targetUrl = url;
    const reqHeaders = { ...headers };
    if (useStProxy && typeof window !== 'undefined' && !url.startsWith('/')) {
        try {
            const stHeaders = typeof window.SillyTavern?.getContext === 'function'
                ? window.SillyTavern.getContext()?.getRequestHeaders?.()
                : null;
            if (stHeaders && typeof stHeaders === 'object') {
                Object.assign(reqHeaders, stHeaders);
            }
            targetUrl = `/proxy/${encodeURIComponent(url)}`;
        } catch {
            targetUrl = url;
        }
    }

    if (trace) trace.route = targetUrl === url ? 'direct' : 'st_proxy';
    const init = {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
    };
    const { res, text } = await withRequestDeadline(timeoutMs, signal, async attemptSignal => {
        const res = await fetchImpl(targetUrl, { ...init, signal: attemptSignal });
        if (attemptSignal.aborted) throw attemptSignal.reason;
        if (trace) trace.httpStatus = res.status;
        // 响应头与整个非流式响应体共用一次时限。
        return { res, text: await res.text() };
    });

    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }

    if (!res.ok) {
        const refusal = checkContentRefusal && getContentRefusalError(text, json);
        if (refusal) throw refusal;
        const detail = json?.error?.message || json?.message || text.slice(0, 240) || `HTTP ${res.status}`;
        const err = new Error(`API 请求失败 (${res.status}): ${detail}`);
        err.status = res.status;
        if (isInputContextLimitError({ ...err, code: json?.error?.code, message: err.message })) err.code = 'context_length_exceeded';
        const retryAfterRaw = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
        if (retryAfterRaw) {
            const sec = Number(retryAfterRaw);
            if (Number.isFinite(sec) && sec > 0) {
                err.retryAfterMs = Math.min(30000, Math.round(sec * 1000));
            } else {
                const dateMs = Date.parse(retryAfterRaw);
                if (Number.isFinite(dateMs) && dateMs > Date.now()) {
                    err.retryAfterMs = Math.min(30000, dateMs - Date.now());
                }
            }
        }
        throw err;
    }

    return { status: res.status, text, json };
}

export async function fetchModels({ baseUrl, apiKey = '', useStProxy = false, timeoutMs = 20000, fetchImpl = fetchAtRequestTime }) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) throw new Error('请先填写 API Base URL');

    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const { json } = await dispatchHttp({
        url: `${base}/models`,
        method: 'GET',
        headers,
        useStProxy,
        timeoutMs,
        fetchImpl
    });

    const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
    const ids = list
        .map((item) => (typeof item === 'string' ? item : item?.id || item?.name))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));

    return Array.from(new Set(ids));
}

export async function testConnection({
    baseUrl, apiKey = '', model, useStProxy = false, timeoutMs = 25000, fetchImpl = fetchAtRequestTime,
    profileName = 'testConnection', signal = null
}) {
    if (!normalizeBaseUrl(baseUrl)) throw new Error('请先填写 API Base URL');
    if (!model) throw new Error('请先选择或填写模型 ID');
    const t0 = nowMs();
    const turn = await chatCompletionTurn({
        profile: { name: profileName, baseUrl, model, temperature: 0, maxTokens: 64, retries: 0, timeoutMs },
        messages: [
            { role: 'system', content: '只输出合法 JSON 对象：{"ok":true}' },
            { role: 'user', content: 'ping' }
        ],
        taskType: 'test_connection', minMaxTokens: 64, minTimeoutMs: 1, checkReplyJson: true,
        apiKey, useStProxy, fetchImpl, signal
    });
    return {
        ok: true,
        latencyMs: Math.round(nowMs() - t0),
        jsonValid: turn.jsonValid,
        replyPreview: turn.content.slice(0, 120),
        modelUsed: turn.model
    };
}

function isReasonerModel(model) {
    return /(?:reasoner|deepseek-r1|\bo1\b|\bo3\b)/i.test(model);
}

/** 判断当前配置是否适合启用原生 OpenAI tools（宿主纯文本通道与推理模型直接前置走纯文本协议，避免首轮撞墙）。 */
export function supportsNativeTools(profile = null, connectionMode = 'direct') {
    if (connectionMode === 'st_main' || connectionMode === 'st_profile') return false;
    const model = String(profile?.model || '').trim();
    if (!model) return false;
    return !isReasonerModel(model);
}

function checkCompletionEnvelope(text, response) {
    const refusal = getContentRefusalError(text, response);
    if (refusal) throw refusal;
    if (hasModelError(response)) {
        if (isInputContextLimitError({ code: response?.error?.code, message: response?.error?.message })) {
            throw Object.assign(new Error('接口返回输入上下文超限'), { code: 'context_length_exceeded' });
        }
        throw Object.assign(new Error('接口返回上游错误信封'), { code: 'INVALID_MODEL_JSON' });
    }
}

function readDirectCompletion({ text, json }, payload, trace) {
    const choice = json?.choices?.[0];
    const finishReason = choice?.finish_reason || choice?.finishReason || '';
    trace.finishReason = finishReason;
    checkCompletionEnvelope(text, json);
    const rawToolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
    const toolCalls = [];
    for (let i = 0; i < rawToolCalls.length; i++) {
        const tc = rawToolCalls[i];
        const fnName = String(tc?.function?.name || '').trim();
        if (!fnName) continue;
        const rawArgs = tc.function?.arguments;
        let parsedArgs = {};
        let rawArguments = '{}';
        if (rawArgs && typeof rawArgs === 'object') {
            parsedArgs = rawArgs;
            rawArguments = JSON.stringify(rawArgs);
        } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
            try {
                parsedArgs = JSON.parse(rawArgs);
                rawArguments = rawArgs;
            } catch {
                // 非法 JSON 参数绝不原样透传回下一轮 assistant.tool_calls，避免严格网关报 400
                parsedArgs = {};
                rawArguments = '{}';
            }
        }
        toolCalls.push({
            id: String(tc.id || `call_${Date.now().toString(36)}_${i}`),
            name: fnName,
            args: parsedArgs || {},
            rawArguments
        });
    }
    if (toolCalls.length > 0) {
        const resolvedModel = json?.model || payload.model;
        const resolvedFinish = finishReason || 'tool_calls';
        return {
            content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
            toolCalls,
            usedNativeTools: true,
            finishReason: resolvedFinish,
            model: resolvedModel
        };
    }

    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
        const hasReasoning = Boolean(choice?.message?.reasoning_content);
        if (hasReasoning && finishReason === 'length') {
            throw Object.assign(new Error('推理模型思考链耗尽了 Max Tokens 导致正文为空：请将 Max Tokens 调大至 8192+ 或改用 deepseek-chat'), {
                code: 'REASONING_TRUNCATED'
            });
        }
        const preview = (text || '').slice(0, 160);
        throw Object.assign(new Error(`接口返回空正文（finish_reason=${finishReason || 'unknown'}，原始片段：${preview || '空响应'}）`), {
            code: 'EMPTY_MODEL_RESPONSE'
        });
    }
    const resolvedModel = json?.model || payload.model;
    return {
        content,
        toolCalls: [],
        usedNativeTools: Boolean(payload.tools),
        finishReason,
        model: resolvedModel
    };
}

function resolveHostProfile(ctx, value) {
    const id = String(value || '').trim();
    const profiles = ctx.extensionSettings?.connectionManager?.profiles;
    if (!id || !Array.isArray(profiles) || profiles.some(p => p.id === id)) return id;
    const matches = profiles.filter(p => p.name === id);
    if (matches.length > 1) throw new Error('酒馆 Profile 名称重复，请填写 ID');
    return matches[0]?.id || id;
}

async function sendHostCompletion(ctx, profile, messages, trace, signal) {
    const service = ctx?.ConnectionManagerRequestService;
    let response;
    if (trace.requestedMode === 'st_profile' && typeof service?.sendRequest === 'function') {
        const id = resolveHostProfile(ctx, profile?.stProfileId);
        response = await service.sendRequest(id, messages, profile?.maxTokens || 4096, { signal });
    } else if (typeof ctx?.generateQuietPrompt === 'function') {
        // 兼容没有 Connection Manager 的旧宿主。此接口不支持独立停止生成。
        trace.route = 'st_main';
        const flatPrompt = messages.map(m => `[${m.role}]\n${m.content}`).join('\n\n');
        response = await ctx.generateQuietPrompt(flatPrompt, false, false);
    } else {
        throw new Error('当前宿主未暴露 SillyTavern 生成接口，请切换为“自定义 OpenAI 兼容直连”模式');
    }
    if (signal.aborted) throw signal.reason;
    const choice = response?.choices?.[0];
    const finishReason = choice?.finish_reason || choice?.finishReason || response?.finish_reason || response?.finishReason || '';
    trace.finishReason = finishReason;
    if (response && typeof response === 'object') checkCompletionEnvelope(JSON.stringify(response), response);
    const content = typeof response === 'string'
        ? response
        : response?.content || choice?.message?.content || response?.message?.content || '';
    if (!String(content).trim()) throw Object.assign(new Error('宿主返回空正文'), { code: 'EMPTY_MODEL_RESPONSE' });
    return {
        content: String(content), toolCalls: [], usedNativeTools: false,
        finishReason: finishReason || 'stop', model: response?.model || ''
    };
}

function buildChatPayload({ profile, minMaxTokens, messages, responseFormatJson, tools, toolChoice }) {
    const payload = {
        model: profile.model,
        max_tokens: Math.max(minMaxTokens, Number(profile.maxTokens ?? 8192)),
        messages
    };
    // 推理模型（如 deepseek-reasoner）不支持部分采样参数与 json_object 约束，自动跳过以防空回/400
    if (!isReasonerModel(profile.model)) {
        payload.temperature = Number(profile.temperature ?? 0.2);
        if (responseFormatJson && !profile?.disableResponseFormatJson) {
            payload.response_format = { type: 'json_object' };
        }
        if (Array.isArray(tools) && tools.length > 0) {
            payload.tools = tools;
            payload.tool_choice = toolChoice || 'auto';
        }
    }

    return payload;
}

/** 保留 OpenAI 原生 tool_calls；所有通道共用尝试计数、超时、取消及诊断。 */
export async function chatCompletionTurn({
    profile,
    apiKey = '',
    messages,
    responseFormatJson = false,
    tools = null,
    toolChoice = 'auto',
    connectionMode = 'direct',
    stContext = null,
    useStProxy = false,
    fetchImpl = fetchAtRequestTime,
    signal = null,
    minTimeoutMs = 5000,
    minMaxTokens = 512,
    taskType,
    checkReplyJson = false,
    presetApplied,
    presetEntryCount
}) {
    const prompt = getPromptMetadata(messages);
    const count = presetApplied === false ? 0 : (presetEntryCount ?? prompt?.count ?? 0);
    const host = connectionMode === 'st_main' || connectionMode === 'st_profile';
    const policy = chatPolicy(profile, minTimeoutMs, host);
    const meta = {
        taskType: taskType || prompt?.stage || 'chat',
        taskSource: taskType ? 'explicit' : (prompt ? 'stage' : 'default'),
        profileName: profile?.name || '',
        model: host ? '' : profile?.model,
        requestedMode: host ? connectionMode : (useStProxy ? 'st_proxy' : 'direct'),
        route: host ? connectionMode : 'direct',
        presetApplied: presetApplied ?? count > 0,
        presetEntryCount: count
    };
    if (host) {
        const turn = await runChatAttempts({
            meta, policy, signal, apiKey, checkReplyJson,
            send: trace => withRequestDeadline(policy.timeoutMs, signal, attemptSignal =>
                sendHostCompletion(stContext || globalThis.window?.SillyTavern?.getContext?.(),
                    profile, messages, trace, attemptSignal))
        });
        // 保留调用方依赖的配置模型兜底；诊断仅记录宿主实际报告的模型。
        return { ...turn, model: turn.model || profile?.model || '' };
    }

    const base = normalizeBaseUrl(profile?.baseUrl);
    if (!base) throw new Error('API Base URL 未配置');
    if (!profile?.model) throw new Error('模型 ID 未配置');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return runChatAttempts({
        meta, policy, signal, apiKey, checkReplyJson,
        payload: buildChatPayload({ profile, minMaxTokens, messages, responseFormatJson, tools, toolChoice }),
        send: async (trace, payload) => {
            const response = await dispatchHttp({
                url: `${base}/chat/completions`, method: 'POST', headers, body: payload,
                useStProxy, timeoutMs: policy.timeoutMs, fetchImpl, signal, checkContentRefusal: true, trace
            });
            return readDirectCompletion(response, payload, trace);
        }
    });
}

export async function chatCompletion(options) {
    const turn = await chatCompletionTurn(options);
    if (turn.toolCalls.length > 0) {
        const first = turn.toolCalls[0];
        return JSON.stringify({ tool: first.name, args: first.args || {} });
    }
    return turn.content;
}

export async function testEmbeddingConnection({ baseUrl, apiKey = '', model, useStProxy = false, timeoutMs = 25000, fetchImpl = fetchAtRequestTime }) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) throw new Error('请先填写 API Base URL');
    if (!model) throw new Error('请先选择或填写向量模型 ID');

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const { json } = await dispatchHttp({
        url: `${base}/embeddings`,
        method: 'POST',
        headers,
        body: {
            model,
            input: 'ping'
        },
        useStProxy,
        timeoutMs,
        fetchImpl
    });

    const latencyMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    const vec = json?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('接口已返回 200，但未在 data[0].embedding 中找到合法向量数组');
    }

    return {
        ok: true,
        latencyMs,
        dim: vec.length,
        modelUsed: json?.model || model
    };
}

export async function createEmbedding({
    profile,
    apiKey = '',
    input,
    useStProxy = false,
    timeoutMs = 0,
    signal = null,
    fetchImpl = fetchAtRequestTime
}) {
    const base = normalizeBaseUrl(profile?.baseUrl);
    if (!base || !profile?.model) return null;

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const { json } = await dispatchHttp({
        url: `${base}/embeddings`,
        method: 'POST',
        headers,
        body: { model: profile.model, input },
        useStProxy,
        timeoutMs: timeoutMs > 0 ? timeoutMs : Number(profile.timeoutMs ?? 20000),
        signal,
        fetchImpl
    });

    const vec = json?.data?.[0]?.embedding;
    return Array.isArray(vec) && vec.length > 0 ? new Float32Array(vec) : null;
}

export async function createEmbeddingsBatch({
    profile,
    apiKey = '',
    inputs = [],
    useStProxy = false,
    timeoutMs = 0,
    signal = null,
    fetchImpl = fetchAtRequestTime
}) {
    const list = Array.isArray(inputs) ? inputs.map((x) => String(x || '')) : [];
    if (list.length === 0) return [];
    if (list.length === 1) {
        const single = await createEmbedding({ profile, apiKey, input: list[0], useStProxy, timeoutMs, signal, fetchImpl });
        return [single];
    }

    const base = normalizeBaseUrl(profile?.baseUrl);
    if (!base || !profile?.model) return list.map(() => null);

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const effTimeout = timeoutMs > 0 ? timeoutMs : Number(profile.timeoutMs ?? 30000);

    try {
        const { json } = await dispatchHttp({
            url: `${base}/embeddings`,
            method: 'POST',
            headers,
            body: { model: profile.model, input: list },
            useStProxy,
            timeoutMs: effTimeout,
            signal,
            fetchImpl
        });
        const items = Array.isArray(json?.data) ? json.data : [];
        const out = new Array(list.length).fill(null);
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const idx = typeof item?.index === 'number' ? item.index : i;
            if (idx >= 0 && idx < out.length && Array.isArray(item?.embedding) && item.embedding.length > 0) {
                out[idx] = new Float32Array(item.embedding);
            }
        }
        return out;
    } catch (err) {
        // 部分兼容网关不支持数组 batch input，遇到 400/422 时优雅回退为逐条请求
        if (err?.status === 400 || err?.status === 422) {
            const out = [];
            for (const text of list) {
                out.push(await createEmbedding({ profile, apiKey, input: text, useStProxy, timeoutMs: effTimeout, signal, fetchImpl }));
            }
            return out;
        }
        throw err;
    }
}

/** 拉取专化决策模型列表（OpenRouter 自动走 ?output_modalities=decisions 并将 :free 免费模型置顶）。 */
export async function fetchDecisionModels({
    baseUrl = '',
    apiKey = '',
    useStProxy = false,
    timeoutMs = 15000,
    fetchImpl = fetchAtRequestTime
} = {}) {
    const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
    const vendor = detectDecisionsVendor(raw);
    let modelsUrl = '';
    if (vendor === 'openrouter' || /openrouter\.ai/i.test(raw)) {
        const origin = raw ? raw.replace(/\/api(?:\/.*)?$/i, '') : 'https://openrouter.ai';
        modelsUrl = `${origin}/api/v1/models?output_modalities=decisions`;
    } else if (/googleapis\.com/i.test(raw)) {
        return [
            { id: 'gemini-decision-1', name: 'Google Gemini Decision 1', isFree: false, contextLength: 262144 }
        ];
    } else {
        const origin = raw.replace(/\/(?:v1beta|v1alpha|v1|api\/alpha)\/(?:decisions|systemone)$/i, '');
        modelsUrl = /\/v1$/i.test(origin) ? `${origin}/models` : `${origin}/v1/models`;
    }

    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const { json } = await dispatchHttp({
        url: modelsUrl,
        method: 'GET',
        headers,
        useStProxy,
        timeoutMs,
        fetchImpl
    });

    const rawList = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
    const mapped = rawList
        .map((m) => {
            const id = String(m?.id || m?.name || '').trim();
            if (!id) return null;
            const outMods = Array.isArray(m?.architecture?.output_modalities) ? m.architecture.output_modalities : [];
            const isDecisionMod = outMods.includes('decisions') || /decision|decider|jev|kev|clef|d1/i.test(id);
            const promptPrice = Number(m?.pricing?.prompt);
            const reqPrice = Number(m?.pricing?.request || 0);
            const isFree = id.endsWith(':free') || (Number.isFinite(promptPrice) && promptPrice === 0 && reqPrice === 0);
            return {
                id,
                name: String(m?.name || id),
                isFree,
                isDecisionMod,
                contextLength: Number(m?.context_length || 0)
            };
        })
        .filter(Boolean);

    const decisionOnly = mapped.filter((m) => m.isDecisionMod);
    const finalList = decisionOnly.length > 0 ? decisionOnly : mapped;
    finalList.sort((a, b) => {
        if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
        return a.id.localeCompare(b.id);
    });
    return finalList;
}

// 按端点记忆已协商成功的 Decisions 上下文字段名（input / state），避免每次遇到 400/422 都重复探测
const decisionsContextFieldCache = new Map();

function isDecisionsSchemaFieldError(err) {
    if (!err || (err.status !== 400 && err.status !== 422)) return false;
    const msg = String(err.message || '').toLowerCase();
    return /\b(input|state)\b|unknown field|invalid.*field|required|missing|validation|schema|unrecognized/.test(msg);
}

function isDecisionsBatchLimitError(err) {
    if (!err || (err.status !== 400 && err.status !== 413 && err.status !== 422)) return false;
    const msg = String(err.message || '').toLowerCase();
    return /too many|max.*question|limit|payload too large|context.*length|token.*limit|exceed/.test(msg);
}

/** 调用专化 Decisions API（兼容 Google /v1beta/decisions、OpenRouter /api/alpha/decisions 与 TypeSafe/OpenJev /v1/systemone），0 输出 token。 */
export async function callGeminiDecisions({
    baseUrl = '',
    apiKey = '',
    model = 'gemini-decision-1',
    input = '',
    questions = {},
    useStProxy = false,
    timeoutMs = 4500,
    signal = null,
    fetchImpl = fetchAtRequestTime
}) {
    const vendor = detectDecisionsVendor(baseUrl, model);
    const endpoint = normalizeGeminiDecisionsUrl(baseUrl, { vendor });
    const headers = { 'Content-Type': 'application/json' };
    if (vendor === 'openrouter' || vendor === 'systemone') {
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        if (vendor === 'openrouter') {
            headers['X-Title'] = 'ST-WikiCore';
        }
    } else if (apiKey) {
        headers['x-goog-api-key'] = apiKey;
        // 自定义兼容端点可能同时依赖 Bearer 头鉴权；官方 googleapis 仅需 x-goog-api-key
        if (!/googleapis\.com/i.test(endpoint)) {
            headers.Authorization = `Bearer ${apiKey}`;
        }
    }

    const defaultModel = getDefaultDecisionModel(vendor);
    const effModel = String(model || defaultModel).trim() || defaultModel;
    const effTimeout = Math.max(800, Number(timeoutMs || 4500));
    const cacheKey = `${endpoint}::${effModel}`;
    const defaultField = (vendor === 'openrouter' || vendor === 'systemone') ? 'state' : 'input';
    const preferredField = decisionsContextFieldCache.get(cacheKey) || defaultField;

    const sendWithField = async (fieldName, remainTimeoutMs) => {
        const body = {
            model: effModel,
            [fieldName]: String(input || ''),
            questions
        };
        return await dispatchHttp({
            url: endpoint,
            method: 'POST',
            headers,
            body,
            useStProxy,
            timeoutMs: Math.max(800, remainTimeoutMs),
            signal,
            fetchImpl
        });
    };

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let json = null;
    try {
        const resp = await sendWithField(preferredField, effTimeout);
        json = resp.json;
        decisionsContextFieldCache.set(cacheKey, preferredField);
    } catch (err) {
        const altField = preferredField === 'state' ? 'input' : 'state';
        const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        const remain = effTimeout - elapsed;
        if (!signal?.aborted && remain >= 800 && isDecisionsSchemaFieldError(err)) {
            const resp = await sendWithField(altField, remain);
            json = resp.json;
            decisionsContextFieldCache.set(cacheKey, altField);
        } else {
            throw err;
        }
    }

    if (!json || typeof json.answers !== 'object') {
        throw new Error('Decisions API 返回格式异常，缺少 answers 字段');
    }
    return {
        answers: json.answers,
        usage: json.usage || null,
        vendor
    };
}

/** 带深度受限自动拆批的 Decisions API 调用：题量过大或网关报上限时最多拆两层并发求解，不无限递归。 */
export async function callGeminiDecisionsBatched({
    baseUrl = '',
    apiKey = '',
    model = 'gemini-decision-1',
    input = '',
    questions = {},
    maxQuestionsPerBatch = 48,
    maxSplitDepth = 2,
    useStProxy = false,
    timeoutMs = 4500,
    signal = null,
    fetchImpl = fetchAtRequestTime
}) {
    const entries = Object.entries(questions || {});
    if (entries.length === 0) {
        return { answers: {}, usage: null, vendor: detectDecisionsVendor(baseUrl, model), batches: 0 };
    }
    const deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + Math.max(800, Number(timeoutMs || 4500));
    const batchCap = Math.max(8, Math.floor(Number(maxQuestionsPerBatch) || 48));

    const runChunk = async (chunkEntries, depth) => {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const remainMs = Math.max(800, Math.round(deadline - now));
        const chunkQuestions = Object.fromEntries(chunkEntries);
        try {
            return await callGeminiDecisions({
                baseUrl,
                apiKey,
                model,
                input,
                questions: chunkQuestions,
                useStProxy,
                timeoutMs: remainMs,
                signal,
                fetchImpl
            });
        } catch (err) {
            if (!signal?.aborted && depth < maxSplitDepth && chunkEntries.length >= 6 && isDecisionsBatchLimitError(err)) {
                const mid = Math.ceil(chunkEntries.length / 2);
                const [left, right] = await Promise.all([
                    runChunk(chunkEntries.slice(0, mid), depth + 1),
                    runChunk(chunkEntries.slice(mid), depth + 1)
                ]);
                return {
                    answers: { ...(left.answers || {}), ...(right.answers || {}) },
                    usage: right.usage || left.usage || null,
                    vendor: left.vendor || right.vendor
                };
            }
            throw err;
        }
    };

    const chunks = [];
    for (let i = 0; i < entries.length; i += batchCap) {
        chunks.push(entries.slice(i, i + batchCap));
    }
    if (chunks.length === 1) {
        const res = await runChunk(chunks[0], 0);
        return { ...res, batches: 1 };
    }
    const results = await Promise.all(chunks.map((c) => runChunk(c, 0)));
    const mergedAnswers = {};
    let vendor = '';
    let usage = null;
    for (const r of results) {
        Object.assign(mergedAnswers, r.answers || {});
        if (!vendor && r.vendor) vendor = r.vendor;
        if (r.usage) usage = r.usage;
    }
    return { answers: mergedAnswers, usage, vendor, batches: chunks.length };
}

export const callDecisionsApi = callGeminiDecisions;

/** 测试专化 Decisions API 连通性（仅发 1 道 noul 题，0 输出 token）。 */
export async function testGeminiDecisionsConnection({
    baseUrl = '',
    apiKey = '',
    model = 'gemini-decision-1',
    useStProxy = false,
    timeoutMs = 15000,
    fetchImpl = fetchAtRequestTime
}) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const res = await callGeminiDecisions({
        baseUrl,
        apiKey,
        model,
        input: '系统连通测试：今天天气晴朗。',
        questions: {
            ping: {
                type: 'noul',
                instructions: '这段文本是否提到天气晴朗？'
            }
        },
        useStProxy,
        timeoutMs,
        fetchImpl
    });
    const latencyMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    const rawPing = res.answers?.ping;
    const prob = Number(typeof rawPing === 'number' ? rawPing : (rawPing?.noul ?? rawPing?.probability ?? rawPing?.yes));
    if (!Number.isFinite(prob)) {
        throw new Error('Decisions API 未返回有效的 noul 概率值');
    }
    return {
        ok: true,
        latencyMs,
        probability: prob,
        confidence: Number(rawPing?.confidence || 0),
        vendor: res.vendor || 'google',
        modelUsed: String(model || 'gemini-decision-1')
    };
}

export const testDecisionsConnection = testGeminiDecisionsConnection;
