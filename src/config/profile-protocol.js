// 公共接口协议识别与默认端点/模型配置单一事实源：
// 统一管理 OpenAI 兼容对话协议与专化 Decisions 协议的厂商识别、默认端点、默认模型与地址规范化，
// 避免 api-client / decision-router / tab-api / tab-injection / tab-guide 多处判断漂移。

export const DEFAULT_DECISION_ENDPOINTS = Object.freeze({
    google: 'https://generativelanguage.googleapis.com/v1beta/decisions',
    openrouter: 'https://openrouter.ai/api/alpha/decisions',
    systemone: 'https://api.typesafe.ai/v1/systemone'
});

export const DEFAULT_DECISION_MODELS = Object.freeze({
    google: 'gemini-decision-1',
    openrouter: 'perplexity/pplx-decider-v1.3:free',
    systemone: 'typesafe/jev-1'
});

export function getDefaultDecisionEndpoint(vendor = 'google') {
    return DEFAULT_DECISION_ENDPOINTS[vendor] || DEFAULT_DECISION_ENDPOINTS.google;
}

export function getDefaultDecisionModel(vendor = 'google') {
    return DEFAULT_DECISION_MODELS[vendor] || DEFAULT_DECISION_MODELS.google;
}

/** 识别某配置条目应走专化 Decisions 协议还是普通 OpenAI 兼容对话协议。 */
export function resolveDecisionProtocol(profile = null) {
    if (!profile) return 'openai_chat';
    if (profile.protocol === 'gemini_decisions' || profile.protocol === 'decisions' || profile.kind === 'decision') {
        return 'gemini_decisions';
    }
    const model = String(profile.model || '');
    const baseUrl = String(profile.baseUrl || '');
    if (/gemini-decision|pplx-decider|lingdt-decision|typesafe\/jev|liquid\/d1/i.test(model)
        || /\/decisions$|\/systemone$/i.test(baseUrl)) {
        return 'gemini_decisions';
    }
    return 'openai_chat';
}

/** 识别专化决策接口所属协议厂商（google 使用 input + x-goog-api-key；openrouter / systemone 默认 state + Bearer）。 */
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
export function normalizeDecisionsUrl(rawUrl = '', { vendor = '' } = {}) {
    let url = String(rawUrl || '').trim();
    const v = vendor || detectDecisionsVendor(url);
    if (!url) {
        return getDefaultDecisionEndpoint(v);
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
