// 页签 3：API 连接与模型配置（OpenAI 兼容直连、/models 一键拉取与搜索过滤、连通测试、多 Profile、任务绑定与 CORS 代理）

import { generateId } from '../storage/mini-vcs.js';
import { fetchModels, testConnection, testEmbeddingConnection } from '../write-path/api-client.js';
import { showToast } from './workspace-dialog.js';

function isEmbeddingLikeProfile(profile, activeProfiles = {}) {
    if (!profile) return false;
    if (profile.kind === 'embedding') return true;
    if (activeProfiles?.embedding === profile.id && activeProfiles?.extract !== profile.id) return true;
    return /(?:embed|bge-|m3e|jina-embeddings|e5-)/i.test(String(profile.model || ''));
}

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function createApiTab(app) {
    let selectedProfileId = '';
    let showKey = false;
    let modelFilter = '';
    let testStatus = null; // { tone: 'ok' | 'danger' | 'warn', text: string }

    return async function renderApi(container) {
        const settings = app.settingsStore.get();
        const profiles = settings.api.profiles;
        if (!selectedProfileId || !profiles.some((p) => p.id === selectedProfileId)) {
            selectedProfileId = settings.api.activeProfiles.extract || profiles[0]?.id || '';
        }
        const profile = profiles.find((p) => p.id === selectedProfileId) || profiles[0];
        const isEmbedProfile = isEmbeddingLikeProfile(profile, settings.api.activeProfiles);
        const currentKey = profile ? await app.settingsStore.getApiKey(profile.id) : '';
        const cachedModels = Array.isArray(profile?.cachedModels) ? profile.cachedModels : [];
        const filteredModels = modelFilter.trim()
            ? cachedModels.filter((m) => m.toLowerCase().includes(modelFilter.trim().toLowerCase()))
            : cachedModels;

        container.innerHTML = '';

        // 1. 连接模式切换
        const modeSec = document.createElement('section');
        modeSec.className = 'wc-section';
        modeSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">副模型连接方式</h3>
            </div>
            <div class="wc-segmented" role="group" aria-label="API 连接模式">
                <button type="button" class="wc-seg-btn" data-cmode="direct" aria-pressed="${settings.api.connectionMode === 'direct'}">自定义 OpenAI 兼容直连</button>
                <button type="button" class="wc-seg-btn" data-cmode="st_profile" aria-pressed="${settings.api.connectionMode === 'st_profile'}">复用酒馆 Connection Profile</button>
                <button type="button" class="wc-seg-btn" data-cmode="st_main" aria-pressed="${settings.api.connectionMode === 'st_main'}">复用酒馆当前主 API</button>
            </div>
            ${settings.api.connectionMode === 'st_profile' ? `
                <label class="wc-field">
                    <span class="wc-label">酒馆 Connection Profile ID</span>
                    <input class="wc-input" id="wc-st-profile-id" value="${esc(settings.api.stProfileId || '')}" placeholder="输入 SillyTavern Connection Manager Profile 名称或 ID" />
                </label>
            ` : ''}
            <label class="wc-check-row">
                <input type="checkbox" id="wc-st-proxy" ${settings.api.useStProxy ? 'checked' : ''} />
                <span>经酒馆后端代理转发请求（/proxy，解决部分手机 WebView 跨域 CORS）</span>
            </label>
        `;
        modeSec.querySelectorAll('[data-cmode]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                await app.settingsStore.setPath('api.connectionMode', btn.dataset.cmode);
                app.syncStatus();
                renderApi(container);
            });
        });
        const stProfInput = modeSec.querySelector('#wc-st-profile-id');
        if (stProfInput) {
            stProfInput.addEventListener('change', async (e) => {
                await app.settingsStore.setPath('api.stProfileId', e.target.value.trim());
                showToast('已保存酒馆 Profile');
            });
        }
        modeSec.querySelector('#wc-st-proxy').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.useStProxy', e.target.checked);
        });
        container.appendChild(modeSec);

        // 2. 多套 Profile 管理与直连表单
        const formSec = document.createElement('section');
        formSec.className = 'wc-section';
        formSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">API Profile 配置</h3>
                <div class="wc-row">
                    <select class="wc-select" id="wc-profile-select" style="width:auto;min-width:190px;">
                        ${profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === profile.id ? 'selected' : ''}>${esc(p.name)}${p.kind === 'embedding' ? ' [向量]' : ''}</option>`).join('')}
                    </select>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-profile-btn">新建对话接口</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-embed-profile-btn">新建向量接口</button>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-profile-btn" ${profiles.length <= 1 ? 'disabled' : ''}>删除</button>
                </div>
            </div>
            <div class="wc-segmented" role="group" aria-label="接口用途类型">
                <button type="button" class="wc-seg-btn" data-pkind="chat" aria-pressed="${!isEmbedProfile}">对话模型（抽取 / 画像 / 结卷）</button>
                <button type="button" class="wc-seg-btn" data-pkind="embedding" aria-pressed="${isEmbedProfile}">向量模型（/embeddings 语义检索）</button>
            </div>
            <div class="wc-grid-2">
                <label class="wc-field">
                    <span class="wc-label">Profile 名称</span>
                    <input class="wc-input" id="wc-prof-name" value="${esc(profile.name)}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label">API Base URL（自动规范 /v1）</span>
                    <input class="wc-input" id="wc-prof-url" type="url" value="${esc(profile.baseUrl)}" placeholder="https://api.deepseek.com/v1" />
                </label>
            </div>
            <div class="wc-field">
                <span class="wc-label">API Key（独立存于本地 secrets 表，导出配置/Vault 时物理剥离）</span>
                <div class="wc-row-nowrap">
                    <input class="wc-input wc-grow" id="wc-prof-key" type="${showKey ? 'text' : 'password'}" value="${esc(currentKey)}" placeholder="sk-..." autocomplete="off" />
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-key">${showKey ? '隐藏' : '显示'}</button>
                </div>
            </div>
            <div class="wc-field">
                <span class="wc-label">${isEmbedProfile ? '向量模型 ID（如 text-embedding-3-small / BAAI/bge-m3，走 /embeddings）' : '模型 ID（支持手动输入或点右侧一键拉取 /models）'}</span>
                <div class="wc-row">
                    <input class="wc-input wc-grow" id="wc-prof-model" value="${esc(profile.model || '')}" placeholder="${isEmbedProfile ? '如 text-embedding-3-small / BAAI/bge-m3' : '如 deepseek-chat / gpt-4o-mini / gemini-2.5-flash'}" />
                    <button type="button" class="wc-btn wc-btn-primary" id="wc-fetch-models-btn">拉取模型列表</button>
                    <button type="button" class="wc-btn" id="wc-test-conn-btn">${isEmbedProfile ? '测试向量连通' : '测试连接'}</button>
                </div>
            </div>
            ${testStatus ? `
                <div class="wc-banner" id="wc-conn-result" data-tone="${esc(testStatus.tone)}">
                    <span>${esc(testStatus.text)}</span>
                </div>
            ` : '<div id="wc-conn-result" hidden></div>'}
            ${cachedModels.length > 0 ? `
                <div class="wc-field">
                    <div class="wc-row">
                        <input class="wc-input wc-grow" id="wc-model-filter" type="search" placeholder="筛选已拉取的 ${cachedModels.length} 个模型…" value="${esc(modelFilter)}" />
                        <select class="wc-select wc-grow" id="wc-model-picker" aria-label="从拉取结果中选择模型">
                            <option value="">选择模型 (${filteredModels.length})</option>
                            ${filteredModels.map((m) => `<option value="${esc(m)}" ${m === profile.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                        </select>
                    </div>
                </div>
            ` : ''}
            <div class="wc-grid-3" ${isEmbedProfile ? 'style="grid-template-columns:1fr;"' : ''}>
                ${!isEmbedProfile ? `
                    <label class="wc-field">
                        <span class="wc-label">Temperature</span>
                        <input class="wc-input" id="wc-prof-temp" type="number" step="0.05" min="0" max="2" value="${profile.temperature}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">Max Tokens</span>
                        <input class="wc-input" id="wc-prof-maxtok" type="number" step="256" min="256" value="${profile.maxTokens}" />
                    </label>
                ` : ''}
                <label class="wc-field">
                    <span class="wc-label">${isEmbedProfile ? '请求超时(ms)' : '超时(ms) / 重试 / 并发'}</span>
                    <div class="wc-row-nowrap">
                        <input class="wc-input" id="wc-prof-timeout" type="number" step="5000" min="5000" value="${profile.timeoutMs}" aria-label="超时毫秒" />
                        ${!isEmbedProfile ? `
                            <input class="wc-input" id="wc-prof-retries" type="number" min="0" max="5" value="${profile.retries}" style="max-width:72px;" aria-label="重试次数" />
                            <input class="wc-input" id="wc-prof-conc" type="number" min="1" max="3" value="${profile.concurrency}" style="max-width:72px;" aria-label="并发度" />
                        ` : ''}
                    </div>
                </label>
            </div>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-profile-btn">保存当前 Profile</button>
            </div>
        `;

        const collectFormIntoProfile = async () => {
            const name = formSec.querySelector('#wc-prof-name').value.trim() || profile.name;
            const baseUrl = formSec.querySelector('#wc-prof-url').value.trim();
            const model = formSec.querySelector('#wc-prof-model').value.trim();
            const apiKey = formSec.querySelector('#wc-prof-key').value.trim();
            const tempEl = formSec.querySelector('#wc-prof-temp');
            const maxTokEl = formSec.querySelector('#wc-prof-maxtok');
            const retriesEl = formSec.querySelector('#wc-prof-retries');
            const concEl = formSec.querySelector('#wc-prof-conc');
            const temperature = tempEl ? Number(tempEl.value) : Number(profile.temperature ?? 0.2);
            const maxTokens = maxTokEl ? (Number(maxTokEl.value) || 4096) : Number(profile.maxTokens ?? 8192);
            const timeoutMs = Number(formSec.querySelector('#wc-prof-timeout').value) || 60000;
            const retries = retriesEl ? Math.max(0, Number(retriesEl.value) || 0) : Number(profile.retries ?? 2);
            const concurrency = concEl ? Math.min(3, Math.max(1, Number(concEl.value) || 1)) : Number(profile.concurrency ?? 1);

            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === profile.id);
                if (target) {
                    Object.assign(target, { name, baseUrl, model, temperature, maxTokens, timeoutMs, retries, concurrency });
                }
                return draft;
            });
            await app.settingsStore.setApiKey(profile.id, apiKey);
            app.syncStatus();
            return { baseUrl, apiKey, model };
        };

        formSec.querySelectorAll('[data-pkind]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const nextKind = btn.dataset.pkind;
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === profile.id);
                    if (target) target.kind = nextKind;
                    return draft;
                });
                testStatus = null;
                renderApi(container);
            });
        });

        formSec.querySelector('#wc-profile-select').addEventListener('change', (e) => {
            selectedProfileId = e.target.value;
            testStatus = null;
            renderApi(container);
        });
        formSec.querySelector('#wc-new-profile-btn').addEventListener('click', async () => {
            const newId = generateId('prof');
            await app.settingsStore.update((draft) => {
                draft.api.profiles.push({
                    id: newId,
                    kind: 'chat',
                    name: `对话接口 ${draft.api.profiles.length + 1}`,
                    baseUrl: 'https://api.openai.com/v1',
                    model: '',
                    cachedModels: [],
                    temperature: 0.2,
                    maxTokens: 8192,
                    timeoutMs: 90000,
                    retries: 2,
                    concurrency: 1
                });
                return draft;
            });
            selectedProfileId = newId;
            testStatus = null;
            renderApi(container);
        });
        formSec.querySelector('#wc-new-embed-profile-btn').addEventListener('click', async () => {
            const newId = generateId('emb');
            await app.settingsStore.update((draft) => {
                draft.api.profiles.push({
                    id: newId,
                    kind: 'embedding',
                    name: `向量接口 ${draft.api.profiles.length + 1}`,
                    baseUrl: 'https://api.openai.com/v1',
                    model: '',
                    cachedModels: [],
                    temperature: 0,
                    maxTokens: 2048,
                    timeoutMs: 30000,
                    retries: 1,
                    concurrency: 1
                });
                if (!draft.api.activeProfiles.embedding) {
                    draft.api.activeProfiles.embedding = newId;
                }
                return draft;
            });
            selectedProfileId = newId;
            testStatus = null;
            showToast('已新建向量接口，填好 Base URL、Key 和向量模型 ID 后可点「测试向量连通」');
            renderApi(container);
        });
        formSec.querySelector('#wc-del-profile-btn').addEventListener('click', async () => {
            if (profiles.length <= 1) return;
            await app.settingsStore.deleteApiKey(profile.id);
            await app.settingsStore.update((draft) => {
                draft.api.profiles = draft.api.profiles.filter((p) => p.id !== profile.id);
                const fallbackId = draft.api.profiles[0].id;
                if (draft.api.activeProfiles.extract === profile.id) draft.api.activeProfiles.extract = fallbackId;
                if (draft.api.activeProfiles.polish === profile.id) draft.api.activeProfiles.polish = fallbackId;
                if (draft.api.activeProfiles.embedding === profile.id) draft.api.activeProfiles.embedding = '';
                return draft;
            });
            selectedProfileId = '';
            renderApi(container);
        });
        formSec.querySelector('#wc-toggle-key').addEventListener('click', () => {
            showKey = !showKey;
            renderApi(container);
        });
        formSec.querySelector('#wc-save-profile-btn').addEventListener('click', async () => {
            await collectFormIntoProfile();
            showToast('API Profile 已保存');
            renderApi(container);
        });

        formSec.querySelector('#wc-fetch-models-btn').addEventListener('click', async () => {
            const btn = formSec.querySelector('#wc-fetch-models-btn');
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const { baseUrl, apiKey } = await collectFormIntoProfile();
                const models = await fetchModels({
                    baseUrl,
                    apiKey,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === profile.id);
                    if (target) {
                        target.cachedModels = models;
                        if (!target.model && models.length > 0) target.model = models[0];
                    }
                    return draft;
                });
                testStatus = { tone: 'ok', text: `成功拉取 ${models.length} 个模型` };
                showToast(testStatus.text, 'ok');
                renderApi(container);
            } catch (err) {
                testStatus = { tone: 'danger', text: `拉取失败：${err.message}` };
                showToast(testStatus.text, 'danger');
                renderApi(container);
            }
        });

        formSec.querySelector('#wc-test-conn-btn').addEventListener('click', async () => {
            const btn = formSec.querySelector('#wc-test-conn-btn');
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const { baseUrl, apiKey, model } = await collectFormIntoProfile();
                const latestProfile = app.settingsStore.getProfileById(profile.id);
                const runEmbedTest = isEmbeddingLikeProfile(latestProfile, app.settingsStore.get().api.activeProfiles);
                if (runEmbedTest) {
                    const res = await testEmbeddingConnection({
                        baseUrl,
                        apiKey,
                        model,
                        useStProxy: app.settingsStore.get().api.useStProxy,
                        fetchImpl: app.fetchImpl
                    });
                    testStatus = {
                        tone: 'ok',
                        text: `向量接口连通正常 · ${res.latencyMs}ms · ${res.dim} 维 (${res.modelUsed})`
                    };
                    showToast(testStatus.text, 'ok');
                } else {
                    const res = await testConnection({
                        baseUrl,
                        apiKey,
                        model,
                        useStProxy: app.settingsStore.get().api.useStProxy,
                        fetchImpl: app.fetchImpl
                    });
                    testStatus = {
                        tone: res.jsonValid ? 'ok' : 'warn',
                        text: `连通正常 · ${res.latencyMs}ms · JSON ${res.jsonValid ? '有效' : '非标准'} (${res.modelUsed})`
                    };
                    showToast(testStatus.text, res.jsonValid ? 'ok' : 'default');
                }
                renderApi(container);
            } catch (err) {
                testStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(testStatus.text, 'danger');
                renderApi(container);
            }
        });

        const filterEl = formSec.querySelector('#wc-model-filter');
        if (filterEl) {
            filterEl.addEventListener('input', (e) => {
                modelFilter = e.target.value;
                renderApi(container);
                const ref = container.querySelector('#wc-model-filter');
                if (ref) {
                    ref.focus();
                    ref.setSelectionRange(modelFilter.length, modelFilter.length);
                }
            });
        }
        const pickerEl = formSec.querySelector('#wc-model-picker');
        if (pickerEl) {
            pickerEl.addEventListener('change', async (e) => {
                if (!e.target.value) return;
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === profile.id);
                    if (target) target.model = e.target.value;
                    return draft;
                });
                app.syncStatus();
                showToast(`已选定模型：${e.target.value}`);
                renderApi(container);
            });
        }
        container.appendChild(formSec);

        // 3. 任务模型绑定（抽取 / 润色与结卷 / 可选外接远端 Embedding 语义检索）
        const headCommit = await app.vcs.getHeadCommit().catch(() => null);
        const headFiles = headCommit ? await app.vcs.readTreeFiles(headCommit.tree).catch(() => ({})) : {};
        const embStatus = app.embeddingIndex
            ? await app.embeddingIndex.getStatus(headCommit?.vaultId, headFiles).catch(() => null)
            : null;

        const bindSec = document.createElement('section');
        bindSec.className = 'wc-section';
        bindSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">按任务分配 Profile</h3>
            </div>
            <div class="wc-grid-3">
                <label class="wc-field">
                    <span class="wc-label">日常结构化抽取</span>
                    <select class="wc-select" id="wc-bind-extract">
                        ${profiles.map((p) => `<option value="${esc(p.id)}" ${settings.api.activeProfiles.extract === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                    </select>
                </label>
                <label class="wc-field">
                    <span class="wc-label">画像刷新与结卷归档</span>
                    <select class="wc-select" id="wc-bind-polish">
                        ${profiles.map((p) => `<option value="${esc(p.id)}" ${settings.api.activeProfiles.polish === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                    </select>
                </label>
                <label class="wc-field">
                    <span class="wc-label">外接远端向量模型（可选）</span>
                    <select class="wc-select" id="wc-bind-embed">
                        <option value="" ${!settings.api.activeProfiles.embedding ? 'selected' : ''}>停用（默认本地 WASM 混合检索）</option>
                        ${profiles.map((p) => `<option value="${esc(p.id)}" ${settings.api.activeProfiles.embedding === p.id ? 'selected' : ''}>${esc(p.name)}${p.kind === 'embedding' ? ' [向量]' : ''}</option>`).join('')}
                    </select>
                </label>
            </div>
            <div class="wc-hide-config-box" style="margin-top:8px;">
                <div class="wc-row" style="justify-content:space-between;align-items:center;">
                    <div class="wc-grow" style="font-size:12.5px;line-height:1.55;">
                        ${embStatus?.enabled
                            ? `<strong>外接向量索引状态：</strong>当前模型 <span class="wc-mono">${esc(embStatus.model)}</span>${embStatus.dim ? `（${embStatus.dim} 维）` : ''} · 已缓存 <strong>${embStatus.indexedPages} / ${embStatus.totalPages}</strong> 页${embStatus.stalePages > 0 ? `，另有 ${embStatus.stalePages} 页待构建` : '（已全部同步）'}。`
                            : '<strong>默认模式：</strong>当前仅使用内置单线程 WASM（BM25 + 本地轻量向量 + 图谱），零外部向量开销。如需在隐喻或零字面重合场景补强语义召回，可上方新建向量接口并在此绑定。'
                        }
                    </div>
                    ${embStatus?.enabled ? `<button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-sync-embed-btn" ${!headCommit ? 'disabled' : ''}>立即构建/同步向量索引</button>` : ''}
                </div>
            </div>
        `;
        bindSec.querySelector('#wc-bind-extract').addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.extract', e.target.value));
        bindSec.querySelector('#wc-bind-polish').addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.polish', e.target.value));
        bindSec.querySelector('#wc-bind-embed').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.activeProfiles.embedding', e.target.value);
            renderApi(container);
        });
        bindSec.querySelector('#wc-sync-embed-btn')?.addEventListener('click', async () => {
            const btn = bindSec.querySelector('#wc-sync-embed-btn');
            if (!headCommit || !app.embeddingIndex) return;
            btn.disabled = true;
            btn.textContent = '构建中…';
            try {
                const res = await app.embeddingIndex.syncVaultEmbeddings({
                    vaultId: headCommit.vaultId,
                    filesMap: headFiles,
                    onProgress: ({ computed, totalPending }) => {
                        btn.textContent = `构建中 (${computed}/${totalPending})…`;
                    }
                });
                if (!res.ok) {
                    showToast(res.reason || '向量索引构建失败', 'danger');
                } else {
                    showToast(`向量索引同步完成：新增/更新 ${res.computed} 页，复用缓存 ${res.skipped} 页（${res.dim} 维）`, 'ok');
                }
            } catch (err) {
                showToast(`向量索引构建失败：${err.message}`, 'danger');
            }
            renderApi(container);
        });
        container.appendChild(bindSec);
    };
}
