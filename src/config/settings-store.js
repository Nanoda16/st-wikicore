import { resolveTaskProfile } from './task-profile.js';
import { createDefaultSettings } from './defaults.js';

const SETTINGS_KEY = 'global_settings_v1';

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, source) {
    if (!isPlainObject(source)) return target;
    const out = { ...target };
    for (const [k, v] of Object.entries(source)) {
        if (isPlainObject(v) && isPlainObject(out[k])) {
            out[k] = deepMerge(out[k], v);
        } else if (v !== undefined) {
            out[k] = v;
        }
    }
    return out;
}

// 递归剥离任何密钥字段，确保脱敏配置与导出物物理不含 API Key
export function stripSecretsDeep(obj) {
    if (Array.isArray(obj)) {
        return obj.map((item) => stripSecretsDeep(item));
    }
    if (!isPlainObject(obj)) return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        const lk = k.toLowerCase();
        if (lk.includes('apikey') || lk.includes('api_key') || lk === 'secret' || lk === 'secrets') {
            continue;
        }
        out[k] = stripSecretsDeep(v);
    }
    return out;
}

export class SettingsStore {
    constructor(storageAdapter) {
        this.storage = storageAdapter;
        this.state = createDefaultSettings();
        this._listeners = new Set();
        this._writeChain = Promise.resolve();
    }

    _enqueueWrite(taskFn) {
        const next = this._writeChain.catch(() => {}).then(() => taskFn());
        this._writeChain = next;
        return next;
    }

    async load() {
        const saved = await this.storage.get('settings', SETTINGS_KEY);
        if (saved && isPlainObject(saved)) {
            this.state = deepMerge(createDefaultSettings(), stripSecretsDeep(saved));
        } else {
            this.state = createDefaultSettings();
        }
        // 确保至少保留一个默认 Profile
        if (!Array.isArray(this.state.api.profiles) || this.state.api.profiles.length === 0) {
            this.state.api.profiles = createDefaultSettings().api.profiles;
        }
        this._notify();
        return this.state;
    }

    get() {
        return this.state;
    }

    async update(updater) {
        return await this._enqueueWrite(async () => {
            const next = typeof updater === 'function'
                ? updater(structuredClone(this.state))
                : deepMerge(this.state, updater);
            this.state = stripSecretsDeep(next);
            await this.storage.set('settings', SETTINGS_KEY, this.state);
            this._notify();
            return this.state;
        });
    }

    // 探测不走此入口。密钥仍独立存储，任务只在用户明确指定时改绑。
    async saveApiProfile({ id, key, ...profile }, tasks = []) {
        if (!id || !profile.baseUrl || !profile.model) throw new Error('请先填写接口地址和模型 ID');
        return this._enqueueWrite(async () => {
            const current = this.state.api.profiles.find(p => p.id === id);
            if (!current && !profile.kind) throw new Error('接口已删除');
            const next = structuredClone(this.state);
            const target = next.api.profiles.find(p => p.id === id);
            if (target) {
                if (profile.baseUrl !== target.baseUrl) target.cachedModels = [];
                Object.assign(target, profile);
            } else next.api.profiles.push({ id, ...profile });
            for (const task of tasks) next.api.activeProfiles[task] = id;
            const clean = stripSecretsDeep(next);
            const previous = await this.getApiKey(id);
            await this._writeKey(id, key);
            try {
                await this.storage.set('settings', SETTINGS_KEY, clean);
            } catch (err) {
                await this._writeKey(id, previous);
                throw err;
            }
            this.state = clean;
            this._notify();
        });
    }

    async setPath(path, value) {
        const parts = path.split('.');
        return await this.update((draft) => {
            let cur = draft;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
                cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = value;
            return draft;
        });
    }

    // 密钥独立表 secrets（物理与 settings/blobs/commits 隔离）
    async getApiKey(profileId) {
        if (!profileId) return '';
        const val = await this.storage.get('secrets', `apikey:${profileId}`);
        return typeof val === 'string' ? val : '';
    }

    async _writeKey(id, value) {
        const key = String(value || '').trim();
        if (key) await this.storage.set('secrets', 'apikey:' + id, key);
        else await this.storage.del('secrets', 'apikey:' + id);
    }

    async setApiKey(profileId, apiKey) {
        if (!profileId) return;
        await this._enqueueWrite(async () => {
            await this._writeKey(profileId, apiKey);
            this._notify();
        });
    }

    async deleteApiKey(profileId) {
        if (!profileId) return;
        await this._enqueueWrite(async () => {
            await this.storage.del('secrets', `apikey:${profileId}`);
        });
    }

    async hasConfiguredApi() {
        const mode = this.state.api.connectionMode;
        if (mode === 'st_main' || mode === 'st_profile') return true;
        const profile = this.getProfileForTask('extract');
        if (!profile || !profile.baseUrl || !profile.model) return false;
        const key = await this.getApiKey(profile.id);
        return Boolean(key || profile.baseUrl.includes('localhost') || profile.baseUrl.includes('127.0.0.1'));
    }

    getProfileById(id, { fallbackFirst = true } = {}) {
        const found = this.state.api.profiles.find((p) => p.id === id);
        if (found) return found;
        return fallbackFirst ? (this.state.api.profiles[0] || null) : null;
    }

    getProfileForTask(task = 'extract', overrideId = '') {
        return resolveTaskProfile(this.state.api, task, overrideId);
    }

    exportSanitizedConfig() {
        return JSON.stringify({
            schema: 'st-wikicore-config-v1',
            exportedAt: new Date().toISOString(),
            settings: stripSecretsDeep(this.state)
        }, null, 2);
    }

    async importSanitizedConfig(jsonText) {
        return await this._enqueueWrite(async () => {
            const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
            const incoming = parsed?.settings || parsed;
            if (!isPlainObject(incoming)) {
                throw new Error('无效的配置文件格式');
            }
            const merged = deepMerge(createDefaultSettings(), stripSecretsDeep(incoming));
            this.state = merged;
            await this.storage.set('settings', SETTINGS_KEY, this.state);
            this._notify();
            return this.state;
        });
    }

    subscribe(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    _notify() {
        for (const fn of this._listeners) {
            try {
                fn(this.state);
            } catch (err) {
                console.error('[ST-WikiCore] settings subscriber error:', err);
            }
        }
    }
}
