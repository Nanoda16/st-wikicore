// 可选「条件式决策模型」路由层：
// - 默认关闭；支持工作台内「关闭 / 智能按需 / 始终开启」三档；
// - 静态前缀实体路由表按 Commit 缓存以吃满 Prompt Caching；
// - 单次无重试硬超时（默认 2.8s），输出锁死 120 tokens 极短 JSON（pick / expand / raw）；
// - expand 改写词立刻回喂本地 wikicore.wasm 二次毫秒级检索；
// - 内置 Swipe 内存缓存，重刷零延迟且记忆不抖动；任何异常/超时静默降级放行本地结果。

import { DEFAULT_STRIP_TAGS } from '../config/defaults.js';
import { sha256HexSync } from '../storage/mini-vcs.js';
import { chatCompletion } from '../write-path/api-client.js';
import { computeMessageUid, sanitizeRpMessageForCompile } from '../write-path/extractor.js';

const RECALL_CUE_RE = /还记得|记不记得|当初|当年|以前|上次|那次|答应过|承诺过|说过|留下的|怎么来的|真相|信物|暗号|原话|那件事|那个东西|那个人/;
const DANGLING_PRONOUN_RE = /那个|那件|那把|那枚|那封|那块|那个人|她给的|他给的|她说的|他说的|那句话|这件事/;
const QUESTION_CUE_RE = /[？?]|吗$|呢$|什么|哪|谁|怎么|为何|为什么/;

const MAX_CACHE_ENTRIES = 32;

/** 毫秒级本地唤醒门控：判断本轮是否值得调用决策模型，杜绝普通推进白等。 */
export function evaluateDecisionGate({
    mode = 'off',
    userQuery = '',
    recentTail = '',
    directAliasHits = [],
    wasmHits = [],
    currentFloor = 0,
    dormantGapFloors = 150
} = {}) {
    if (mode === 'off') {
        return { shouldTrigger: false, reasons: [], score: 0 };
    }
    if (mode === 'always') {
        return { shouldTrigger: true, reasons: ['始终开启模式'], score: 10 };
    }

    const q = String(userQuery || '').trim();
    if (!q || q.length < 4) {
        return { shouldTrigger: false, reasons: [], score: 0 };
    }

    let score = 0;
    const reasons = [];

    const hasRecallCue = RECALL_CUE_RE.test(q);
    const hasDangling = DANGLING_PRONOUN_RE.test(q);
    const hasQuestion = QUESTION_CUE_RE.test(q);

    // 信号 1：回忆意图词共现悬空指代或未直点名
    if (hasRecallCue && (hasDangling || directAliasHits.length === 0)) {
        score += 3;
        reasons.push('回忆意图共现隐晦指代');
    } else if (hasRecallCue && hasQuestion) {
        score += 2;
        reasons.push('显式历史回溯追问');
    } else if (hasDangling && directAliasHits.length === 0 && hasQuestion) {
        score += 2;
        reasons.push('无先行词指代疑问');
    }

    // 信号 2：WASM 初筛置信度塌陷或分数极度平坦（且本身带有追问/回忆意图）
    if (hasQuestion || hasRecallCue) {
        const top1 = Number(wasmHits?.[0]?.fused_score || 0);
        const top2 = Number(wasmHits?.[1]?.fused_score || 0);
        if (wasmHits.length === 0 || top1 < 0.25) {
            score += 2;
            reasons.push('本地检索置信度低');
        } else if (top2 > 0 && (top1 - top2) / Math.max(0.001, top1) < 0.08) {
            score += 1;
            reasons.push('本地候选分歧接近');
        }
    }

    // 信号 3：本轮命中的直点名或初筛实体长期沉寂（超 150 楼未出场）
    if (currentFloor > dormantGapFloors && directAliasHits.length > 0) {
        const hasAncient = directAliasHits.some((h) => {
            const lastF = Number(h.updatedThrough || 0);
            return lastF > 0 && (currentFloor - lastF) >= dormantGapFloors;
        });
        if (hasAncient) {
            score += 2;
            reasons.push('命中沉寂古早实体');
        }
    }

    // 信号 4：如果本轮仅是普通推进且近楼文本已含明确主体，不因单个代词误触发
    if (score >= 3) {
        return { shouldTrigger: true, reasons, score };
    }
    if (score >= 2 && recentTail && directAliasHits.length === 0) {
        return { shouldTrigger: true, reasons, score };
    }
    return { shouldTrigger: false, reasons, score };
}

/** 生成按 Commit 稳定的静态精简实体路由表前缀，吃满主流 API 的 Prompt Caching。 */
export function buildStaticRoutePrefix(pagesList = [], { maxEntities = 150, secretMode = 'gm' } = {}) {
    const eligible = (pagesList || [])
        .filter((p) => p && p.category !== '_meta' && p.category !== 'episode' && p.category !== 'arc' && p.category !== 'archive')
        .sort((a, b) => String(a.title || a.page_id || '').localeCompare(String(b.title || b.page_id || '')))
        .slice(0, maxEntities);

    const codeToPageId = new Map();
    const lines = [];
    eligible.forEach((p, idx) => {
        const code = `E${String(idx + 1).padStart(2, '0')}`;
        const pageId = p.id || p.page_id || p.title;
        codeToPageId.set(code, pageId);
        const aliases = Array.isArray(p.aliases) && p.aliases.length ? ` | 别名:${p.aliases.slice(0, 4).join(',')}` : '';
        const sum = p.summary ? ` | ${String(p.summary).replace(/\s+/g, ' ').trim().slice(0, 36)}` : '';
        lines.push(`[${code}] ${p.title || pageId} (${p.category})${aliases}${sum}`);
    });

    const systemPrompt = [
        '你是长篇角色扮演记忆库的极速检索路由器。',
        '根据【实体目录】【近楼对白】【本地初筛候选】与【本轮发言】，完成指代消解与查询改写：',
        '1. pick：从目录中挑选最多 4 个本轮隐晦指代或关联的实体编号（如 ["E04"]），无需要则留空 []。',
        '2. expand：把本轮发言中的暗喻、代词翻译成最多 2 个简短具体的中文检索词（供本地引擎二次检索），无需要则留空 []。',
        '3. raw：仅当字面原话、口令、金额会改变回答时，从【允许核对的楼层锚点】中选出最多 2 个数字楼号（如 [312]），严禁编造不在列表中的楼号；普通回忆留空 []。',
        secretMode === 'pov' ? '4. 当前为严格角色视角模式，不得推测或引用角色未知的暗线机密。' : '',
        '严格仅输出单行合法 JSON，禁止输出理由、解释或思考过程：',
        '{"pick":[],"expand":[],"raw":[]}',
        '',
        '【实体目录】',
        lines.join('\n') || '（空）'
    ].filter(Boolean).join('\n');

    return { systemPrompt, codeToPageId, entityCount: eligible.length };
}

/** 脱水近 2 楼上文：剥离思维链与状态栏，优先保留对白与收尾动作句，控制在 400 字内。 */
export function dehydrateRecentContext(recentMessages = [], { stripTags = DEFAULT_STRIP_TAGS, maxChars = 400 } = {}) {
    const tail = (recentMessages || []).slice(-2);
    const parts = [];
    for (const m of tail) {
        if (!m) continue;
        const speaker = String(m.name || (m.is_user ? '主角' : '角色')).trim();
        const cleaned = sanitizeRpMessageForCompile(m.mes || m.content || '', { maxCharsPerFloor: 1000, stripTags });
        if (!cleaned) continue;
        const clip = cleaned.length > 200 ? `…${cleaned.slice(-200)}` : cleaned;
        parts.push(`${speaker}：${clip.replace(/\s+/g, ' ').trim()}`);
    }
    return parts.join('\n').slice(0, maxChars);
}

/** 解析决策模型返回的极短 JSON，并用本地白名单过滤掉一切幻觉 ID 或非法楼层。 */
export function parseDecisionOutput(rawText, { codeToPageId = new Map(), allowedRawFloors = new Set() } = {}) {
    let s = String(rawText || '').trim();
    s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first < 0 || last <= first) {
        return { ok: false, pickPageIds: [], expandTerms: [], rawFloors: [] };
    }
    try {
        const obj = JSON.parse(s.slice(first, last + 1));
        const pickPageIds = [];
        for (const code of Array.isArray(obj.pick) ? obj.pick : []) {
            const mapped = codeToPageId.get(String(code || '').trim().toUpperCase());
            if (mapped && !pickPageIds.includes(mapped)) pickPageIds.push(mapped);
            if (pickPageIds.length >= 4) break;
        }
        const expandTerms = [];
        for (const term of Array.isArray(obj.expand) ? obj.expand : []) {
            const clean = String(term || '').replace(/\s+/g, ' ').trim().slice(0, 32);
            if (clean.length >= 2 && !expandTerms.includes(clean)) expandTerms.push(clean);
            if (expandTerms.length >= 2) break;
        }
        const rawFloors = [];
        for (const f of Array.isArray(obj.raw) ? obj.raw : []) {
            const num = Math.floor(Number(String(f).replace(/^F/i, '')) || 0);
            if (num > 0 && allowedRawFloors.has(num) && !rawFloors.includes(num)) {
                rawFloors.push(num);
            }
            if (rawFloors.length >= 2) break;
        }
        return { ok: true, pickPageIds, expandTerms, rawFloors };
    } catch {
        return { ok: false, pickPageIds: [], expandTerms: [], rawFloors: [] };
    }
}

export class DecisionRouter {
    constructor({ settingsStore, fetchImpl = globalThis.fetch, stContextProvider = null } = {}) {
        this.settingsStore = settingsStore;
        this.fetchImpl = fetchImpl;
        this.stContextProvider = stContextProvider;
        this._prefixCacheKey = '';
        this._prefixCache = null;
        this._swipeCache = new Map(); // swipeKey -> decisionResult
    }

    getConfig() {
        const settings = this.settingsStore?.get?.();
        const dec = settings?.injection?.decision || {};
        const mode = ['off', 'auto', 'always'].includes(dec.mode) ? dec.mode : 'off';
        const profileId = settings?.api?.activeProfiles?.decision || '';
        const profile = profileId ? this.settingsStore.getProfileById(profileId) : null;
        return {
            mode,
            profile,
            timeoutMs: Math.max(800, Math.min(8000, Number(dec.timeoutMs ?? 2800))),
            skipEmbeddingWhenTriggered: dec.skipEmbeddingWhenTriggered !== false,
            connectionMode: settings?.api?.connectionMode || 'direct',
            useStProxy: Boolean(settings?.api?.useStProxy),
            stripTags: settings?.prompts?.stripTags || DEFAULT_STRIP_TAGS
        };
    }

    isReady() {
        const cfg = this.getConfig();
        return cfg.mode !== 'off' && Boolean(cfg.profile && cfg.profile.baseUrl && cfg.profile.model);
    }

    _getOrBuildPrefix(commitId, pagesList, secretMode) {
        const key = `${commitId || 'none'}::${pagesList.length}::${secretMode}`;
        if (this._prefixCacheKey === key && this._prefixCache) {
            return this._prefixCache;
        }
        const built = buildStaticRoutePrefix(pagesList, { maxEntities: 150, secretMode });
        this._prefixCacheKey = key;
        this._prefixCache = built;
        return built;
    }

    _rememberSwipeCache(key, value) {
        if (this._swipeCache.has(key)) this._swipeCache.delete(key);
        this._swipeCache.set(key, value);
        while (this._swipeCache.size > MAX_CACHE_ENTRIES) {
            const oldestKey = this._swipeCache.keys().next().value;
            this._swipeCache.delete(oldestKey);
        }
    }

    /** 执行一次单跳、无重试、带硬超时的决策模型路由调用（含 Swipe 内存缓存）。 */
    async route({
        commitId = '',
        pagesList = [],
        candidateSnippets = [],
        allowedRawFloors = new Set(),
        userQuery = '',
        recentMessages = [],
        lastStableMessage = null,
        secretMode = 'gm',
        gateReasons = [],
        signal = null
    } = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const cfg = this.getConfig();
        if (cfg.mode === 'off' || !cfg.profile) {
            return {
                triggered: false,
                fromCache: false,
                degraded: false,
                elapsedMs: 0,
                gateReasons,
                pickPageIds: [],
                expandTerms: [],
                rawFloors: []
            };
        }

        const stableUid = lastStableMessage ? computeMessageUid(lastStableMessage) : 'none';
        const swipeKey = sha256HexSync(`${commitId}|${stableUid}|${userQuery}|${secretMode}|${cfg.mode}|${cfg.profile.model}`).slice(0, 20);
        if (this._swipeCache.has(swipeKey)) {
            const cached = this._swipeCache.get(swipeKey);
            return {
                ...cached,
                fromCache: true,
                elapsedMs: Math.max(0, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
            };
        }

        try {
            const apiKey = await this.settingsStore.getApiKey(cfg.profile.id);
            const prefix = this._getOrBuildPrefix(commitId, pagesList, secretMode);
            const recentText = dehydrateRecentContext(recentMessages, { stripTags: cfg.stripTags, maxChars: 400 });
            const candLines = (candidateSnippets || []).slice(0, 14).join('\n');
            const floorList = Array.from(allowedRawFloors || []).slice(0, 16).join(', ');

            const userContent = [
                recentText ? `【近楼对白】\n${recentText}` : '',
                candLines ? `【本地初筛候选】\n${candLines}` : '',
                floorList ? `【允许核对的楼层锚点】${floorList}` : '【允许核对的楼层锚点】无',
                `【本轮发言】\n${String(userQuery || '').slice(0, 400)}`
            ].filter(Boolean).join('\n\n');

            // 单次无重试、低温、限短输出（120 tokens）与硬超时
            const routeProfile = {
                ...cfg.profile,
                temperature: 0,
                maxTokens: 120,
                timeoutMs: cfg.timeoutMs,
                retries: 0
            };

            const rawText = await chatCompletion({
                profile: routeProfile,
                apiKey,
                messages: [
                    { role: 'system', content: prefix.systemPrompt },
                    { role: 'user', content: userContent }
                ],
                responseFormatJson: true,
                connectionMode: cfg.connectionMode,
                stContext: this.stContextProvider ? this.stContextProvider() : null,
                useStProxy: cfg.useStProxy,
                fetchImpl: this.fetchImpl,
                signal
            });

            const parsed = parseDecisionOutput(rawText, {
                codeToPageId: prefix.codeToPageId,
                allowedRawFloors
            });
            const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            if (!parsed.ok) {
                return {
                    triggered: true,
                    fromCache: false,
                    degraded: true,
                    error: '决策模型返回非合法 JSON，已降级本地结果',
                    elapsedMs,
                    gateReasons,
                    model: cfg.profile.model,
                    pickPageIds: [],
                    expandTerms: [],
                    rawFloors: []
                };
            }

            const result = {
                triggered: true,
                fromCache: false,
                degraded: false,
                elapsedMs,
                gateReasons,
                model: cfg.profile.model,
                pickPageIds: parsed.pickPageIds,
                expandTerms: parsed.expandTerms,
                rawFloors: parsed.rawFloors
            };
            this._rememberSwipeCache(swipeKey, result);
            return result;
        } catch (err) {
            return {
                triggered: true,
                fromCache: false,
                degraded: true,
                error: String(err?.message || err),
                elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
                gateReasons,
                model: cfg.profile.model,
                pickPageIds: [],
                expandTerms: [],
                rawFloors: []
            };
        }
    }
}
