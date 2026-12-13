// MainVault / StagingVault 封装：加载单线程 wikicore.wasm，管理快照恢复与索引重建

let wasmModulePromise = null;

export async function loadWikiCoreWasm(moduleFactoryOverride = null) {
    if (moduleFactoryOverride) {
        return await moduleFactoryOverride();
    }
    if (!wasmModulePromise) {
        wasmModulePromise = import('../../vendor/wikicore.mjs').then((m) => {
            const factory = m.default || m.createWikiCoreModule;
            return factory();
        });
    }
    return await wasmModulePromise;
}

export function normalizePageId(raw) {
    let s = String(raw || '').trim();
    const hashPos = s.indexOf('#');
    if (hashPos >= 0) s = s.slice(0, hashPos).trim();
    s = s.replace(/\\/g, '/');
    if (s.toLowerCase().endsWith('.md')) s = s.slice(0, -3);
    const slash = s.lastIndexOf('/');
    if (slash >= 0) s = s.slice(slash + 1);
    return s
        .replace(/[\s_]+/g, '-')
        .replace(/[A-Z]/g, (c) => c.toLowerCase())
        .replace(/-+$/g, '');
}

export class VaultHandle {
    constructor(nativeVault) {
        this._v = nativeVault;
        this._disposed = false;
    }

    _ensureAlive() {
        if (this._disposed || !this._v) {
            throw new Error('VaultHandle has been disposed');
        }
    }

    clear() {
        this._ensureAlive();
        this._v.clear();
    }

    stagePage(relPath, markdown, externalEmbedding = undefined) {
        this._ensureAlive();
        const raw = externalEmbedding
            ? this._v.stagePage(relPath, markdown, externalEmbedding)
            : this._v.stagePage(relPath, markdown);
        return JSON.parse(raw);
    }

    upsertPage(relPath, markdown, externalEmbedding = undefined) {
        this._ensureAlive();
        const raw = externalEmbedding
            ? this._v.upsertPage(relPath, markdown, externalEmbedding)
            : this._v.upsertPage(relPath, markdown);
        return JSON.parse(raw);
    }

    removePage(pageId) {
        this._ensureAlive();
        return Boolean(this._v.removePage(pageId));
    }

    upsertRawSource(relPath, sha256, byteSize) {
        this._ensureAlive();
        this._v.upsertRawSource(relPath, sha256, byteSize);
    }

    rebuildIndex(hnswDim = 0) {
        this._ensureAlive();
        const raw = hnswDim > 0 ? this._v.rebuildIndex(hnswDim) : this._v.rebuildIndex();
        return JSON.parse(raw);
    }

    setHybridConfig(cfg) {
        this._ensureAlive();
        return Boolean(this._v.setHybridConfig(JSON.stringify(cfg)));
    }

    search(query, topK = 6, options = {}, queryEmbedding = undefined) {
        this._ensureAlive();
        const optJson = JSON.stringify(options || {});
        const raw = queryEmbedding
            ? this._v.search(query, topK, optJson, queryEmbedding)
            : this._v.search(query, topK, optJson);
        return JSON.parse(raw);
    }

    getPage(pageId) {
        this._ensureAlive();
        return JSON.parse(this._v.getPage(pageId));
    }

    listPages() {
        this._ensureAlive();
        return JSON.parse(this._v.listPages());
    }

    analyzeImpact(target, maxDepth = 4) {
        this._ensureAlive();
        return JSON.parse(this._v.analyzeImpact(target, maxDepth));
    }

    runLint(ignoreCircular = true) {
        this._ensureAlive();
        return JSON.parse(this._v.runLint(Boolean(ignoreCircular)));
    }

    generateIndexMarkdown() {
        this._ensureAlive();
        return this._v.generateIndexMarkdown();
    }

    stats() {
        this._ensureAlive();
        return JSON.parse(this._v.stats());
    }

    exportSnapshot() {
        this._ensureAlive();
        return this._v.exportSnapshot();
    }

    importSnapshot(uint8Array) {
        this._ensureAlive();
        return Boolean(this._v.importSnapshot(uint8Array));
    }

    dispose() {
        if (!this._disposed && this._v) {
            this._v.delete();
            this._v = null;
            this._disposed = true;
        }
    }
}

export class VaultManager {
    constructor(options = {}) {
        this._moduleFactory = options.moduleFactory || null;
        this._mod = null;
        this.mainVault = null;
        this._hybridConfig = {
            bm25_weight: 1.0,
            vector_weight: 0.6,
            graph_neighbor_boost: 0.20
        };
    }

    async init() {
        if (!this._mod) {
            this._mod = await loadWikiCoreWasm(this._moduleFactory);
        }
        if (!this.mainVault) {
            this.mainVault = new VaultHandle(new this._mod.InMemoryWikiVault());
            this.mainVault.setHybridConfig(this._hybridConfig);
        }
        return this;
    }

    setHybridConfig(cfg) {
        this._hybridConfig = { ...this._hybridConfig, ...cfg };
        if (this.mainVault) {
            this.mainVault.setHybridConfig(this._hybridConfig);
        }
    }

    createStagingVault() {
        if (!this._mod) {
            throw new Error('VaultManager not initialized');
        }
        const staging = new VaultHandle(new this._mod.InMemoryWikiVault());
        staging.setHybridConfig(this._hybridConfig);
        return staging;
    }

    // 从文件映射 { relPath: utf8Content } + rawHashes 构建任意 Vault 实例（单次全量 rebuildIndex，自动忽略 null/undefined 删除标记）
    loadFilesIntoVault(vaultHandle, filesMap, rawHashes = {}) {
        vaultHandle.clear();
        for (const [relPath, content] of Object.entries(filesMap || {})) {
            if (content === null || content === undefined) continue;
            if (relPath.startsWith('raw/')) {
                const byteSize = new TextEncoder().encode(content).byteLength;
                const sha = rawHashes[relPath] || '';
                vaultHandle.upsertRawSource(relPath, sha, byteSize);
            } else if (relPath.startsWith('wiki/') && relPath.endsWith('.md')) {
                vaultHandle.stagePage(relPath, content);
            }
        }
        return vaultHandle.rebuildIndex();
    }

    async loadMainFromSnapshotOrFiles(snapshotBytes, filesMap, rawHashes = {}) {
        await this.init();
        if (snapshotBytes instanceof Uint8Array && snapshotBytes.byteLength > 32) {
            if (this.mainVault.importSnapshot(snapshotBytes)) {
                this.mainVault.setHybridConfig(this._hybridConfig);
                return { loadedFromSnapshot: true, stats: this.mainVault.stats() };
            }
        }
        const stats = this.loadFilesIntoVault(this.mainVault, filesMap, rawHashes);
        return { loadedFromSnapshot: false, stats };
    }

    // 将通过校验的 StagingVault 原子切换为 MainVault（无阻塞替换前台只读实例）
    promoteStagingToMain(stagingVault) {
        const old = this.mainVault;
        this.mainVault = stagingVault;
        this.mainVault.setHybridConfig(this._hybridConfig);
        if (old && old !== stagingVault) {
            old.dispose();
        }
    }

    dispose() {
        if (this.mainVault) {
            this.mainVault.dispose();
            this.mainVault = null;
        }
    }
}
