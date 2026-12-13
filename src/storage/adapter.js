// 多端存储适配器：优先 TauriTavern extension.store，标准网页端自动回退 IndexedDB，Node 测试环境提供内存后端

export const TABLES = Object.freeze([
    'settings',
    'secrets',
    'blobs',
    'commits',
    'snapshots',
    'jobs_reviews',
    'agent_sessions',
    'embeddings'
]);

const DB_NAME = 'st_wikicore_v1';
const DB_VERSION = 3;

function u8ToBase64(u8) {
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
    }
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
        bin += String.fromCharCode(...u8.subarray(i, i + chunk));
    }
    return btoa(bin);
}

function base64ToU8(b64) {
    if (typeof Buffer !== 'undefined') {
        const b = Buffer.from(b64, 'base64');
        return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

function encodeValueForJsonStore(value) {
    if (value instanceof Uint8Array) {
        return { __wc_u8_b64: u8ToBase64(value) };
    }
    if (Array.isArray(value)) {
        return value.map((item) => encodeValueForJsonStore(item));
    }
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = encodeValueForJsonStore(v);
        }
        return out;
    }
    return value;
}

function decodeValueFromJsonStore(value) {
    if (value && typeof value === 'object') {
        if (typeof value.__wc_u8_b64 === 'string' && Object.keys(value).length === 1) {
            return base64ToU8(value.__wc_u8_b64);
        }
        if (Array.isArray(value)) {
            return value.map((item) => decodeValueFromJsonStore(item));
        }
        if (Object.getPrototypeOf(value) === Object.prototype) {
            const out = {};
            for (const [k, v] of Object.entries(value)) {
                out[k] = decodeValueFromJsonStore(v);
            }
            return out;
        }
    }
    return value;
}

function assertValidTable(table) {
    if (!TABLES.includes(table)) {
        throw new Error(`Invalid storage table: ${table}`);
    }
}

export class MemoryStorageAdapter {
    constructor() {
        this.backend = 'memory';
        this._tables = new Map();
        for (const t of TABLES) {
            this._tables.set(t, new Map());
        }
    }

    async init() {
        return this;
    }

    getBackendName() {
        return this.backend;
    }

    async get(table, key) {
        assertValidTable(table);
        const val = this._tables.get(table).get(String(key));
        if (val === undefined) return undefined;
        if (val instanceof Uint8Array) return new Uint8Array(val);
        return typeof structuredClone === 'function' ? structuredClone(val) : JSON.parse(JSON.stringify(val));
    }

    async set(table, key, value) {
        assertValidTable(table);
        const stored = value instanceof Uint8Array
            ? new Uint8Array(value)
            : (typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value)));
        this._tables.get(table).set(String(key), stored);
    }

    async del(table, key) {
        assertValidTable(table);
        this._tables.get(table).delete(String(key));
    }

    async keys(table) {
        assertValidTable(table);
        return Array.from(this._tables.get(table).keys());
    }

    async getAll(table) {
        assertValidTable(table);
        const out = {};
        for (const [k, v] of this._tables.get(table).entries()) {
            out[k] = v instanceof Uint8Array
                ? new Uint8Array(v)
                : (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
        }
        return out;
    }

    async clear(table) {
        assertValidTable(table);
        this._tables.get(table).clear();
    }
}

class IndexedDBStorageAdapter {
    constructor(idb) {
        this.backend = 'indexeddb';
        this._idb = idb;
        this._db = null;
        this._initPromise = null;
    }

    async init() {
        if (this._db) return this;
        if (!this._initPromise) {
            this._initPromise = new Promise((resolve, reject) => {
                const req = this._idb.open(DB_NAME, DB_VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    for (const t of TABLES) {
                        if (!db.objectStoreNames.contains(t)) {
                            db.createObjectStore(t);
                        }
                    }
                };
                req.onsuccess = () => {
                    this._db = req.result;
                    resolve(this);
                };
                req.onerror = () => {
                    this._initPromise = null;
                    reject(req.error || new Error('IndexedDB open failed'));
                };
            });
        }
        return await this._initPromise;
    }

    getBackendName() {
        return this.backend;
    }

    _tx(table, mode, fn) {
        assertValidTable(table);
        return new Promise((resolve, reject) => {
            const tx = this._db.transaction(table, mode);
            const store = tx.objectStore(table);
            let result;
            const req = fn(store);
            req.onsuccess = () => {
                result = req.result;
            };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        });
    }

    async get(table, key) {
        await this.init();
        return this._tx(table, 'readonly', (s) => s.get(String(key)));
    }

    async set(table, key, value) {
        await this.init();
        await this._tx(table, 'readwrite', (s) => s.put(value, String(key)));
    }

    async del(table, key) {
        await this.init();
        await this._tx(table, 'readwrite', (s) => s.delete(String(key)));
    }

    async keys(table) {
        await this.init();
        const ks = await this._tx(table, 'readonly', (s) => s.getAllKeys());
        return (ks || []).map(String);
    }

    async getAll(table) {
        await this.init();
        assertValidTable(table);
        return await new Promise((resolve, reject) => {
            const out = {};
            const tx = this._db.transaction(table, 'readonly');
            const store = tx.objectStore(table);
            const req = store.openCursor();
            req.onsuccess = (ev) => {
                const cursor = ev.target.result;
                if (cursor) {
                    out[String(cursor.key)] = cursor.value;
                    cursor.continue();
                }
            };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        });
    }

    async clear(table) {
        await this.init();
        await this._tx(table, 'readwrite', (s) => s.clear());
    }
}

class TauriTavernStorageAdapter {
    constructor(storeApi) {
        this.backend = 'tauritavern';
        this._store = storeApi;
        this._prefix = 'st_wikicore::';
        this._tableLocks = new Map();
    }

    // 按表维度串行化写操作，杜绝 __index__ 读-改-写并发竞态导致的键丢失与 GC 误删
    _enqueueTableWrite(table, taskFn) {
        assertValidTable(table);
        const prev = this._tableLocks.get(table) || Promise.resolve();
        const next = prev.catch(() => {}).then(() => taskFn());
        this._tableLocks.set(table, next);
        return next;
    }

    async init() {
        return this;
    }

    getBackendName() {
        return this.backend;
    }

    _fullKey(table, key) {
        assertValidTable(table);
        return `${this._prefix}${table}::${String(key)}`;
    }

    _indexKey(table) {
        assertValidTable(table);
        return `${this._prefix}__index__::${table}`;
    }

    async _rawGet(k) {
        if (typeof this._store.get === 'function') return await this._store.get(k);
        if (typeof this._store.read === 'function') return await this._store.read(k);
        throw new Error('TauriTavern extension.store missing get/read');
    }

    async _rawSet(k, v) {
        if (typeof this._store.set === 'function') return await this._store.set(k, v);
        if (typeof this._store.write === 'function') return await this._store.write(k, v);
        throw new Error('TauriTavern extension.store missing set/write');
    }

    async _rawDel(k) {
        if (typeof this._store.delete === 'function') return await this._store.delete(k);
        if (typeof this._store.remove === 'function') return await this._store.remove(k);
        return await this._rawSet(k, null);
    }

    async _loadIndex(table) {
        const idx = await this._rawGet(this._indexKey(table));
        return Array.isArray(idx) ? idx : [];
    }

    async _saveIndex(table, list) {
        await this._rawSet(this._indexKey(table), Array.from(new Set(list)));
    }

    async get(table, key) {
        const val = await this._rawGet(this._fullKey(table, key));
        if (val === null || val === undefined) return undefined;
        return decodeValueFromJsonStore(val);
    }

    async set(table, key, value) {
        return await this._enqueueTableWrite(table, async () => {
            const sk = String(key);
            await this._rawSet(this._fullKey(table, sk), encodeValueForJsonStore(value));
            const idx = await this._loadIndex(table);
            if (!idx.includes(sk)) {
                idx.push(sk);
                await this._saveIndex(table, idx);
            }
        });
    }

    async del(table, key) {
        return await this._enqueueTableWrite(table, async () => {
            const sk = String(key);
            await this._rawDel(this._fullKey(table, sk));
            const idx = await this._loadIndex(table);
            const next = idx.filter((x) => x !== sk);
            if (next.length !== idx.length) {
                await this._saveIndex(table, next);
            }
        });
    }

    async keys(table) {
        return await this._loadIndex(table);
    }

    async getAll(table) {
        const ks = await this.keys(table);
        const out = {};
        for (const k of ks) {
            const v = await this.get(table, k);
            if (v !== undefined) out[k] = v;
        }
        return out;
    }

    async clear(table) {
        return await this._enqueueTableWrite(table, async () => {
            const ks = await this._loadIndex(table);
            for (const k of ks) {
                await this._rawDel(this._fullKey(table, k));
            }
            await this._saveIndex(table, []);
        });
    }
}

export async function createStorageAdapter(options = {}) {
    if (options.forceMemory) {
        return await new MemoryStorageAdapter().init();
    }

    const win = typeof window !== 'undefined' ? window : null;
    if (win && win.__TAURITAVERN__) {
        try {
            const tt = win.__TAURITAVERN__;
            const readyPromise = tt.ready ?? win.__TAURITAVERN_MAIN_READY__;
            if (readyPromise && typeof readyPromise.then === 'function') {
                await readyPromise;
            }
            const extStore = tt?.api?.extension?.store;
            if (extStore && (typeof extStore.get === 'function' || typeof extStore.read === 'function')) {
                return await new TauriTavernStorageAdapter(extStore).init();
            }
        } catch (err) {
            console.warn('[ST-WikiCore] TauriTavern extension.store 探测失败，自动回退 IndexedDB:', err);
        }
    }

    if (typeof indexedDB !== 'undefined') {
        try {
            return await new IndexedDBStorageAdapter(indexedDB).init();
        } catch (err) {
            console.warn('[ST-WikiCore] IndexedDB 打开失败，回退内存存储:', err);
        }
    }

    return await new MemoryStorageAdapter().init();
}
