import { povReason, sectionKind } from './injection-policy.js';
// 外接远端 Embedding 本地向量索引器（内容寻址缓存 + 极速 Float32 余弦相似度语义补位）
// 工作流：
//   1. 写侧/预热：为每页非 _meta 词条提炼语义摘要文本，按内容短哈希增量调用 /embeddings，
//      缓存于 storage('embeddings')，内容未变永不重复调 API，切换模型自动隔离重建。
//   2. 读侧发消息：将「用户本轮提问 + 近楼上文」调一次 /embeddings（短超时 4s 容错降级），
//      与全库缓存向量算余弦相似度，捞回字面零重合的隐喻/同义词条补充进候选池。

import { parsePageMarkdown } from './markdown-ast.js';
import { normalizePageId } from './vault-manager.js';
import { sha256HexSync } from '../storage/mini-vcs.js';
import { createEmbedding, createEmbeddingsBatch } from '../write-path/api-client.js';

const BATCH_SIZE = 12;
const MAX_PAGE_TEXT_CHARS = 3200;
const MAX_QUERY_CHARS = 800;
const MIN_COSINE_SCORE = 0.22;

function float32ToBytes(f32) {
    if (!(f32 instanceof Float32Array)) return new Uint8Array(0);
    return new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
}

function bytesToFloat32(bytes) {
    if (bytes instanceof Float32Array) return bytes;
    if (bytes instanceof Uint8Array && bytes.byteLength >= 4 && bytes.byteLength % 4 === 0) {
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return new Float32Array(copy);
    }
    if (Array.isArray(bytes) && bytes.length > 0) {
        return new Float32Array(bytes);
    }
    return null;
}

export function cosineSimilarity(a, b) {
    if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
        const x = a[i];
        const y = b[i];
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom > 1e-12 ? dot / denom : 0;
}

export function isIndexableWikiPath(relPath) {
    if (!relPath || !relPath.startsWith('wiki/') || !relPath.endsWith('.md')) return false;
    if (relPath.startsWith('wiki/_meta/')) return false;
    if (relPath.endsWith('-archive.md')) return false;
    return true;
}

/** 提取适合向量化的干净词条语义文本：严格 POV 模式下物理剥离秘密与私人认知边界，防止秘密外发与旁路召回。 */
export function buildPageEmbeddingText(relPath, markdown, { secretMode = 'gm' } = {}) {
    const isPov = secretMode === 'pov';
    try {
        const parsed = parsePageMarkdown(markdown || '', { title: normalizePageId(relPath) });
        const fm = parsed.frontmatter || {};
        const parts = [];
        if (fm.title) parts.push(`标题：${fm.title}`);
        if (Array.isArray(fm.aliases) && fm.aliases.length) parts.push(`别名：${fm.aliases.join('、')}`);
        if (fm.category) parts.push(`分类：${fm.category}`);
        if (fm.summary && !povReason('summary', secretMode)) parts.push(`摘要：${fm.summary}`);
        for (const sec of parsed.sections || []) {
            if (!sec.content || !sec.content.trim()) continue;
            if (povReason(sectionKind(sec.heading), secretMode)) continue;
            const cleanBody = sec.content.replace(/\s+cite:\S+/g, '').trim();
            if (cleanBody) parts.push(`${sec.heading}：${cleanBody}`);
        }
        return parts.join('\n').slice(0, MAX_PAGE_TEXT_CHARS).trim();
    } catch {
        if (isPov) return '';
        return String(markdown || '')
            .replace(/^---[\s\S]*?---\s*/, '')
            .replace(/\s+cite:\S+/g, '')
            .trim()
            .slice(0, MAX_PAGE_TEXT_CHARS);
    }
}

export class EmbeddingIndex {
    constructor({ storage, settingsStore, fetchImpl = globalThis.fetch }) {
        this.storage = storage;
        this.settingsStore = settingsStore;
        this.fetchImpl = fetchImpl;
        this._memCache = new Map(); // cacheKey -> { modelKey, dim, entries: Map<relPath, { hash, vec: Float32Array }> }
    }

    getActiveEmbeddingConfig() {
        const settings = this.settingsStore?.get?.();
        const embProfileId = settings?.api?.activeProfiles?.embedding || '';
        if (!embProfileId) return null;
        const profile = this.settingsStore.getProfileById(embProfileId);
        if (!profile || !profile.baseUrl || !profile.model) return null;
        return {
            profile,
            useStProxy: Boolean(settings?.api?.useStProxy),
            modelKey: `${String(profile.baseUrl).trim().toLowerCase()}::${String(profile.model).trim()}`
        };
    }

    isEnabled() {
        return Boolean(this.getActiveEmbeddingConfig());
    }

    _resolveSecretMode(explicitMode = null) {
        const mode = explicitMode || this.settingsStore?.get?.()?.injection?.secretMode || 'gm';
        return mode === 'pov' ? 'pov' : 'gm';
    }

    _cacheStorageKey(vaultId, modelKey, secretMode = 'gm') {
        const shortModel = sha256HexSync(modelKey).slice(0, 12);
        const suffix = secretMode === 'pov' ? '_pov' : '';
        return `emb_${vaultId || 'default'}_${shortModel}${suffix}`;
    }

    async _loadCache(vaultId, modelKey, secretMode = 'gm') {
        const key = this._cacheStorageKey(vaultId, modelKey, secretMode);
        if (this._memCache.has(key)) {
            return this._memCache.get(key);
        }
        let record = null;
        try {
            record = await this.storage.get('embeddings', key);
        } catch {
            record = null;
        }
        const entries = new Map();
        let dim = Number(record?.dim || 0);
        if (record && record.modelKey === modelKey && record.entries && typeof record.entries === 'object') {
            for (const [rp, item] of Object.entries(record.entries)) {
                const vec = bytesToFloat32(item?.vecBytes || item?.vec);
                if (vec && vec.length > 0 && item?.hash) {
                    if (!dim) dim = vec.length;
                    entries.set(rp, {
                        hash: String(item.hash),
                        blobSha: item?.blobSha ? String(item.blobSha) : '',
                        vec
                    });
                }
            }
        }
        const state = { key, modelKey, secretMode, dim, entries };
        this._memCache.set(key, state);
        return state;
    }

    async _saveCache(state) {
        const plainEntries = {};
        for (const [rp, item] of state.entries.entries()) {
            plainEntries[rp] = {
                hash: item.hash,
                blobSha: item.blobSha || '',
                vecBytes: float32ToBytes(item.vec)
            };
        }
        await this.storage.set('embeddings', state.key, {
            modelKey: state.modelKey,
            secretMode: state.secretMode || 'gm',
            dim: state.dim,
            updatedAt: Date.now(),
            entries: plainEntries
        });
    }

    /** 统计当前 Vault 在当前外接向量模型与可见性模式下的索引覆盖情况。 */
    async getStatus(vaultId, filesMap = {}, { secretMode = null } = {}) {
        const cfg = this.getActiveEmbeddingConfig();
        const mode = this._resolveSecretMode(secretMode);
        const indexablePaths = Object.keys(filesMap || {}).filter(isIndexableWikiPath);
        if (!cfg) {
            return {
                enabled: false,
                model: '',
                dim: 0,
                secretMode: mode,
                totalPages: indexablePaths.length,
                indexedPages: 0,
                stalePages: indexablePaths.length
            };
        }
        const state = await this._loadCache(vaultId, cfg.modelKey, mode);
        let indexedPages = 0;
        let stalePages = 0;
        for (const rp of indexablePaths) {
            const text = buildPageEmbeddingText(rp, filesMap[rp], { secretMode: mode });
            const hash = sha256HexSync(`${mode}::${text}`).slice(0, 16);
            const cached = state.entries.get(rp);
            if (cached && cached.hash === hash && cached.vec?.length > 0) {
                indexedPages++;
            } else {
                stalePages++;
            }
        }
        return {
            enabled: true,
            model: cfg.profile.model,
            dim: state.dim,
            secretMode: mode,
            totalPages: indexablePaths.length,
            indexedPages,
            stalePages
        };
    }

    /** 增量同步当前 Vault 缺失或内容已变的页面向量（后台静默或手动全量预热，严禁阻塞前台发消息）。 */
    async syncVaultEmbeddings({
        vaultId,
        filesMap = {},
        treeHashes = null,
        secretMode = null,
        maxToCompute = 0,
        timeoutMs = 30000,
        onProgress = null,
        signal = null
    } = {}) {
        const cfg = this.getActiveEmbeddingConfig();
        if (!cfg) {
            return { ok: false, reason: '未绑定远端向量模型', computed: 0, skipped: 0, total: 0, dim: 0 };
        }
        const mode = this._resolveSecretMode(secretMode);
        const apiKey = await this.settingsStore.getApiKey(cfg.profile.id);
        const state = await this._loadCache(vaultId, cfg.modelKey, mode);

        const indexablePaths = Object.keys(filesMap || {}).filter(isIndexableWikiPath);
        const validSet = new Set(indexablePaths);
        let dirty = false;
        for (const cachedPath of Array.from(state.entries.keys())) {
            if (!validSet.has(cachedPath)) {
                state.entries.delete(cachedPath);
                dirty = true;
            }
        }

        const pending = [];
        let skipped = 0;
        for (const rp of indexablePaths) {
            const rawContent = String(filesMap[rp] ?? '');
            const text = buildPageEmbeddingText(rp, rawContent, { secretMode: mode });
            if (!text) continue;
            const hash = sha256HexSync(`${mode}::${text}`).slice(0, 16);
            const blobSha = treeHashes?.[rp] || sha256HexSync(rawContent);
            const existing = state.entries.get(rp);
            if (existing && existing.hash === hash && existing.vec?.length > 0) {
                if (existing.blobSha !== blobSha) {
                    existing.blobSha = blobSha;
                    dirty = true;
                }
                skipped++;
            } else {
                pending.push({ relPath: rp, hash, blobSha, text });
            }
        }

        const targets = maxToCompute > 0 ? pending.slice(0, maxToCompute) : pending;
        let computed = 0;

        for (let i = 0; i < targets.length; i += BATCH_SIZE) {
            const slice = targets.slice(i, i + BATCH_SIZE);
            const vecs = await createEmbeddingsBatch({
                profile: cfg.profile,
                apiKey,
                inputs: slice.map((x) => x.text),
                useStProxy: cfg.useStProxy,
                timeoutMs,
                signal,
                fetchImpl: this.fetchImpl
            });
            for (let j = 0; j < slice.length; j++) {
                const vec = vecs[j];
                if (vec && vec.length > 0) {
                    if (!state.dim || state.dim !== vec.length) {
                        state.dim = vec.length;
                    }
                    state.entries.set(slice[j].relPath, {
                        hash: slice[j].hash,
                        blobSha: slice[j].blobSha,
                        vec
                    });
                    computed++;
                    dirty = true;
                }
            }
            if (typeof onProgress === 'function') {
                try {
                    onProgress({ computed, totalPending: targets.length, totalPages: indexablePaths.length, dim: state.dim });
                } catch { /* ignore */ }
            }
        }

        if (dirty) {
            await this._saveCache(state);
        }

        return {
            ok: true,
            computed,
            skipped,
            remaining: Math.max(0, pending.length - targets.length),
            total: indexablePaths.length,
            dim: state.dim,
            secretMode: mode,
            model: cfg.profile.model
        };
    }

    /** 前台发消息时的语义向量检索：纯查已缓存向量绝不阻塞补算，超时自动容错静默降级。 */
    async searchByQuery({
        vaultId,
        filesMap = null,
        treeHashes = null,
        secretMode = null,
        queryText = '',
        topK = 6,
        timeoutMs = 5000,
        signal = null
    } = {}) {
        const effTimeoutMs = Math.max(800, Math.min(30000, Number(timeoutMs ?? 5000) || 5000));
        const cfg = this.getActiveEmbeddingConfig();
        const mode = this._resolveSecretMode(secretMode);
        const cleanQuery = String(queryText || '').trim().slice(0, MAX_QUERY_CHARS);
        if (!cfg || !cleanQuery) {
            return { active: false, degraded: false, hits: [], model: '', dim: 0 };
        }

        try {
            const apiKey = await this.settingsStore.getApiKey(cfg.profile.id);
            const state = await this._loadCache(vaultId, cfg.modelKey, mode);

            // 按当前 Commit 树或传入文件清单筛选有效且内容哈希一致的缓存条目，零额外 Blob 读取
            const validPaths = treeHashes
                ? Object.keys(treeHashes).filter(isIndexableWikiPath)
                : (filesMap ? Object.keys(filesMap).filter(isIndexableWikiPath) : null);

            let usableCount = 0;
            let staleCount = 0;
            const eligible = [];
            if (validPaths) {
                for (const relPath of validPaths) {
                    const item = state.entries.get(relPath);
                    if (!item || !item.vec || item.vec.length === 0) {
                        staleCount++;
                        continue;
                    }
                    // 若同时具备 treeHashes 与记录的 blobSha，跳过内容已变更但尚未后台补算的旧向量
                    if (treeHashes && item.blobSha && treeHashes[relPath] && item.blobSha !== treeHashes[relPath]) {
                        staleCount++;
                        continue;
                    }
                    usableCount++;
                    eligible.push([relPath, item]);
                }
            } else {
                for (const [relPath, item] of state.entries.entries()) {
                    if (!item?.vec?.length) continue;
                    usableCount++;
                    eligible.push([relPath, item]);
                }
            }

            if (usableCount === 0) {
                return {
                    active: true,
                    degraded: false,
                    needsWarmup: true,
                    staleCount,
                    hits: [],
                    model: cfg.profile.model,
                    dim: state.dim
                };
            }

            const queryVec = await createEmbedding({
                profile: cfg.profile,
                apiKey,
                input: cleanQuery,
                useStProxy: cfg.useStProxy,
                timeoutMs: effTimeoutMs,
                signal,
                fetchImpl: this.fetchImpl
            });
            if (!queryVec || queryVec.length === 0) {
                return { active: true, degraded: true, error: '远端向量接口返回空向量', hits: [], model: cfg.profile.model, dim: state.dim };
            }

            const scored = [];
            for (const [relPath, item] of eligible) {
                if (item.vec.length !== queryVec.length) continue;
                const sim = cosineSimilarity(queryVec, item.vec);
                if (sim >= MIN_COSINE_SCORE) {
                    scored.push({
                        relPath,
                        pageId: normalizePageId(relPath),
                        similarity: sim
                    });
                }
            }
            scored.sort((a, b) => b.similarity - a.similarity);

            return {
                active: true,
                degraded: false,
                needsWarmup: false,
                staleCount,
                hits: scored.slice(0, Math.max(1, topK)),
                model: cfg.profile.model,
                dim: queryVec.length,
                indexedCount: usableCount
            };
        } catch (err) {
            return {
                active: true,
                degraded: true,
                error: String(err?.message || err),
                hits: [],
                model: cfg.profile.model,
                dim: 0
            };
        }
    }
}
