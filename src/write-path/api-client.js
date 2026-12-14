// OpenAI 兼容 API 客户端：直连、/models 拉取、连通测试、酒馆代理/Profile 复用、超时重试与可选 Embedding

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

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = 60000, externalSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${timeoutMs}ms)`)), timeoutMs);
    const onExternalAbort = () => controller.abort(externalSignal.reason || new Error('已取消'));
    if (externalSignal) {
        if (externalSignal.aborted) {
            clearTimeout(timer);
            throw new Error('任务已取消');
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
        return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
}

async function dispatchHttp({ url, method = 'GET', headers = {}, body = undefined, useStProxy = false, timeoutMs = 60000, fetchImpl = globalThis.fetch, signal = null }) {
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

    const res = await fetchWithTimeout(fetchImpl, targetUrl, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
    }, timeoutMs, signal);

    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }

    if (!res.ok) {
        const detail = json?.error?.message || json?.message || text.slice(0, 240) || `HTTP ${res.status}`;
        const err = new Error(`API 请求失败 (${res.status}): ${detail}`);
        err.status = res.status;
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

export async function fetchModels({ baseUrl, apiKey = '', useStProxy = false, timeoutMs = 20000, fetchImpl = globalThis.fetch }) {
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

export async function testConnection({ baseUrl, apiKey = '', model, useStProxy = false, timeoutMs = 25000, fetchImpl = globalThis.fetch }) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) throw new Error('请先填写 API Base URL');
    if (!model) throw new Error('请先选择或填写模型 ID');

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const { json } = await dispatchHttp({
        url: `${base}/chat/completions`,
        method: 'POST',
        headers,
        body: {
            model,
            temperature: 0,
            max_tokens: 64,
            messages: [
                { role: 'system', content: '只输出合法 JSON 对象：{"ok":true}' },
                { role: 'user', content: 'ping' }
            ]
        },
        useStProxy,
        timeoutMs,
        fetchImpl
    });

    const latencyMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    const content = json?.choices?.[0]?.message?.content ?? '';
    let jsonValid = false;
    try {
        const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        jsonValid = Boolean(parsed && typeof parsed === 'object');
    } catch {
        jsonValid = false;
    }

    return {
        ok: true,
        latencyMs,
        jsonValid,
        replyPreview: content.slice(0, 120),
        modelUsed: json?.model || model
    };
}

/**
 * 结构化单轮对话调用：原生保留 OpenAI tool_calls 数组（含 id 与多工具并行调用）及网关协议降级状态，
 * 避免将结构化工具调用压扁为字符串再反序列化的无谓折返。
 */
/** 判断当前配置是否适合启用原生 OpenAI tools（宿主纯文本通道与推理模型直接前置走纯文本协议，避免首轮撞墙）。 */
export function supportsNativeTools(profile = null, connectionMode = 'direct') {
    if (connectionMode === 'st_main' || connectionMode === 'st_profile') return false;
    const model = String(profile?.model || '').trim();
    if (!model) return false;
    if (/(?:reasoner|deepseek-r1|\bo1\b|\bo3\b)/i.test(model)) return false;
    return true;
}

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
    fetchImpl = globalThis.fetch,
    signal = null,
    minTimeoutMs = 10000,
    minMaxTokens = 512
}) {
    // 模式 2 / 3：复用酒馆主 API 或酒馆 Connection Profile（宿主通道仅返回纯文本）
    if (connectionMode === 'st_main' || connectionMode === 'st_profile') {
        const ctx = stContext || (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null);
        if (connectionMode === 'st_profile' && ctx?.ConnectionManagerRequestService?.sendRequest) {
            const resp = await ctx.ConnectionManagerRequestService.sendRequest(
                profile?.stProfileId || '',
                messages,
                profile?.maxTokens || 4096
            );
            const content = typeof resp === 'string' ? resp : (resp?.content || resp?.choices?.[0]?.message?.content || '');
            return { content: String(content || ''), toolCalls: [], usedNativeTools: false, finishReason: 'stop', model: profile?.model || '' };
        }
        if (typeof ctx?.generateQuietPrompt === 'function') {
            const flatPrompt = messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n');
            const out = await ctx.generateQuietPrompt(flatPrompt, false, false);
            return { content: String(out || ''), toolCalls: [], usedNativeTools: false, finishReason: 'stop', model: profile?.model || '' };
        }
        throw new Error('当前宿主未暴露 SillyTavern 生成接口，请切换为“自定义 OpenAI 兼容直连”模式');
    }

    // 模式 1：自定义 OpenAI 兼容直连
    const base = normalizeBaseUrl(profile?.baseUrl);
    if (!base) throw new Error('API Base URL 未配置');
    if (!profile?.model) throw new Error('模型 ID 未配置');

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const maxRetries = Math.max(0, Number(profile?.retries ?? 2));
    const timeoutMs = Math.max(minTimeoutMs, Number(profile?.timeoutMs ?? 90000));
    const isReasoner = /(?:reasoner|deepseek-r1|\bo1\b|\bo3\b)/i.test(String(profile.model || ''));

    const payload = {
        model: profile.model,
        max_tokens: Math.max(minMaxTokens, Number(profile.maxTokens ?? 8192)),
        messages
    };
    let hasNativeToolsInPayload = false;
    // 推理模型（如 deepseek-reasoner）不支持部分采样参数与 json_object 约束，自动跳过以防空回/400
    if (!isReasoner) {
        payload.temperature = Number(profile.temperature ?? 0.2);
        if (responseFormatJson) {
            payload.response_format = { type: 'json_object' };
        }
        if (Array.isArray(tools) && tools.length > 0) {
            payload.tools = tools;
            payload.tool_choice = toolChoice || 'auto';
            hasNativeToolsInPayload = true;
        }
    }

    let lastErr = null;
    let downgradedProtocol = false;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const { json, text } = await dispatchHttp({
                url: `${base}/chat/completions`,
                method: 'POST',
                headers,
                body: payload,
                useStProxy,
                timeoutMs,
                fetchImpl,
                signal
            });
            const choice = json?.choices?.[0];
            const finishReason = choice?.finish_reason || '';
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
                return {
                    content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
                    toolCalls,
                    usedNativeTools: true,
                    finishReason: finishReason || 'tool_calls',
                    model: json?.model || profile.model
                };
            }

            const content = choice?.message?.content;
            if (typeof content !== 'string' || !content.trim()) {
                const hasReasoning = Boolean(choice?.message?.reasoning_content);
                if (hasReasoning && finishReason === 'length') {
                    throw new Error('推理模型思考链耗尽了 Max Tokens 导致正文为空：请将 Max Tokens 调大至 8192+ 或改用 deepseek-chat');
                }
                const preview = (text || '').slice(0, 160);
                throw new Error(`接口返回空正文（finish_reason=${finishReason || 'unknown'}，原始片段：${preview || '空响应'}）`);
            }
            return {
                content,
                toolCalls: [],
                usedNativeTools: hasNativeToolsInPayload,
                finishReason,
                model: json?.model || profile.model
            };
        } catch (err) {
            lastErr = err;
            // 若兼容网关不支持 response_format 或原生 tools，与 maxRetries 解耦：即便 retries===0 也保证剥离字段降级重发一次
            if (!downgradedProtocol && (payload.response_format || payload.tools) && (err.status === 400 || err.status === 422)) {
                delete payload.response_format;
                delete payload.tools;
                delete payload.tool_choice;
                hasNativeToolsInPayload = false;
                downgradedProtocol = true;
                attempt -= 1;
                continue;
            }
            // 明确的鉴权/路径配置错误、内容安全拦截或畸形函数调用直接早退，交由上层立刻拆分或纠偏重试
            if (err.status === 401 || err.status === 403 || err.status === 404) {
                throw err;
            }
            if (/MALFORMED_FUNCTION_CALL|function_call_filter/i.test(String(err?.message || ''))) {
                throw err;
            }
            if (!payload.response_format && /prohibited|prohibited_content|content_filter|block_reason|finish_reason=SAFETY/i.test(String(err?.message || ''))) {
                throw err;
            }
            if (signal?.aborted || attempt >= maxRetries) {
                throw err;
            }
            const delayMs = err.status === 429
                ? (err.retryAfterMs || Math.min(20000, 2500 * Math.pow(2, attempt)))
                : (600 * Math.pow(2, attempt));
            await sleep(delayMs);
        }
    }
    throw lastErr || new Error('未知 API 调用错误');
}

export async function chatCompletion(options) {
    const turn = await chatCompletionTurn(options);
    if (turn.toolCalls.length > 0) {
        const first = turn.toolCalls[0];
        return JSON.stringify({ tool: first.name, args: first.args || {} });
    }
    return turn.content;
}

export async function testEmbeddingConnection({ baseUrl, apiKey = '', model, useStProxy = false, timeoutMs = 25000, fetchImpl = globalThis.fetch }) {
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
    fetchImpl = globalThis.fetch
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
    fetchImpl = globalThis.fetch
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

/** 识别专化决策接口所属协议厂商（google 使用 input + x-goog-api-key；openrouter / systemone 使用 state + Bearer）。 */
export function detectDecisionsVendor(rawUrl = '', model = '') {
    const u = String(rawUrl || '').trim().toLowerCase();
    const m = String(model || '').trim().toLowerCase();
    if (u.includes('openrouter.ai') || u.includes('/api/alpha/decisions')) return 'openrouter';
    if (u.includes('typesafe.ai') || u.includes('/systemone')) return 'systemone';
    if (u.includes('googleapis.com') || u.includes('/v1beta/decisions')) return 'google';
    if (m.includes('pplx-decider') || m.includes('lingdt-decision') || m.includes(':free') || m.includes('jev') || m.includes('liquid/d1')) {
        return u.includes('/systemone') ? 'systemone' : 'openrouter';
    }
    return 'google';
}

/** 规范化专化 Decisions API 端点地址（兼容 Google /v1beta/decisions、OpenRouter /api/alpha/decisions 与 TypeSafe/OpenJev /v1/systemone）。 */
export function normalizeGeminiDecisionsUrl(rawUrl = '', { vendor = '' } = {}) {
    let url = String(rawUrl || '').trim();
    const v = vendor || detectDecisionsVendor(url);
    if (!url) {
        if (v === 'openrouter') return 'https://openrouter.ai/api/alpha/decisions';
        if (v === 'systemone') return 'https://api.typesafe.ai/v1/systemone';
        return 'https://generativelanguage.googleapis.com/v1beta/decisions';
    }
    url = url.replace(/\/+$/, '');
    if (/\/decisions$/i.test(url) || /\/systemone$/i.test(url)) return url;
    if (/openrouter\.ai/i.test(url)) {
        const origin = url.replace(/\/api(?:\/(?:v1|alpha))?$/i, '');
        return `${origin}/api/alpha/decisions`;
    }
    if (/typesafe\.ai/i.test(url)) {
        return /\/v1$/i.test(url) ? `${url}/systemone` : `${url}/v1/systemone`;
    }
    if (/\/v1beta$/i.test(url) || /\/v1alpha$/i.test(url) || /\/v1$/i.test(url)) {
        return `${url}/decisions`;
    }
    return `${url}/v1beta/decisions`;
}

export const normalizeDecisionsUrl = normalizeGeminiDecisionsUrl;

/** 拉取专化决策模型列表（OpenRouter 自动走 ?output_modalities=decisions 并将 :free 免费模型置顶）。 */
export async function fetchDecisionModels({
    baseUrl = '',
    apiKey = '',
    useStProxy = false,
    timeoutMs = 15000,
    fetchImpl = globalThis.fetch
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
    fetchImpl = globalThis.fetch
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

    const defaultModel = vendor === 'openrouter' ? 'perplexity/pplx-decider-v1.3:free' : 'gemini-decision-1';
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
    fetchImpl = globalThis.fetch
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
    fetchImpl = globalThis.fetch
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
