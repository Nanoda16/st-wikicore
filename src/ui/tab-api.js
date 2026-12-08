// 页签：接口连接与模型配置（对话模型接口与外接远端向量接口独立分区管理、/models 拉取过滤、连通测试、任务绑定与 CORS 代理）

import { classifyApiProfile } from '../config/defaults.js';
import { generateId } from '../storage/mini-vcs.js';
import { fetchModels, testConnection, testEmbeddingConnection } from '../write-path/api-client.js';
import { showToast } from './workspace-dialog.js';

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function createApiTab(app) {
    let selectedChatId = '';
    let selectedEmbedId = '';
    let showChatKey = false;
    let showEmbedKey = false;
    let chatModelFilter = '';
    let embedModelFilter = '';
    let chatTestStatus = null; // { tone: 'ok' | 'danger' | 'warn', text: string }
    let embedTestStatus = null;

    return async function renderApi(container) {
        const settings = app.settingsStore.get();
        const allProfiles = settings.api.profiles || [];
        const activeProfiles = settings.api.activeProfiles || {};

        const chatProfiles = allProfiles.filter((p) => classifyApiProfile(p, activeProfiles) !== 'embedding');
        const embedProfiles = allProfiles.filter((p) => classifyApiProfile(p, activeProfiles) === 'embedding');

        if (!selectedChatId || !chatProfiles.some((p) => p.id === selectedChatId)) {
            selectedChatId = chatProfiles.find((p) => p.id === activeProfiles.extract)?.id || chatProfiles[0]?.id || '';
        }
        if (!selectedEmbedId || !embedProfiles.some((p) => p.id === selectedEmbedId)) {
            selectedEmbedId = embedProfiles.find((p) => p.id === activeProfiles.embedding)?.id || embedProfiles[0]?.id || '';
        }

        const chatProfile = chatProfiles.find((p) => p.id === selectedChatId) || chatProfiles[0] || null;
        const embedProfile = embedProfiles.find((p) => p.id === selectedEmbedId) || embedProfiles[0] || null;

        const currentChatKey = chatProfile ? await app.settingsStore.getApiKey(chatProfile.id) : '';
        const currentEmbedKey = embedProfile ? await app.settingsStore.getApiKey(embedProfile.id) : '';

        const chatCachedModels = Array.isArray(chatProfile?.cachedModels) ? chatProfile.cachedModels : [];
        const chatFilteredModels = chatModelFilter.trim()
            ? chatCachedModels.filter((m) => m.toLowerCase().includes(chatModelFilter.trim().toLowerCase()))
            : chatCachedModels;

        const embedCachedModels = Array.isArray(embedProfile?.cachedModels) ? embedProfile.cachedModels : [];
        const embedFilteredModels = embedModelFilter.trim()
            ? embedCachedModels.filter((m) => m.toLowerCase().includes(embedModelFilter.trim().toLowerCase()))
            : embedCachedModels;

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

        // 2. 对话模型接口独立管理区（抽取 / 画像刷新 / 整卷归档）
        const chatSec = document.createElement('section');
        chatSec.className = 'wc-section';
        chatSec.innerHTML = `
            <div class="wc-section-head">
                <div class="wc-grow">
                    <h3 class="wc-section-title">对话模型接口</h3>
                    <div class="wc-muted" style="font-size:12px;">仅管理用于抽取、画像刷新与整卷归档的对话接口，与向量接口完全分开。</div>
                </div>
                <div class="wc-row">
                    ${chatProfiles.length > 0 ? `
                        <select class="wc-select" id="wc-chat-profile-select" style="width:auto;min-width:180px;" aria-label="选择对话接口">
                            ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === chatProfile?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                        </select>
                    ` : ''}
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-chat-profile-btn">新建对话接口</button>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-chat-profile-btn" ${chatProfiles.length <= 1 ? 'disabled' : ''}>删除</button>
                </div>
            </div>
            ${chatProfile ? `
                <div class="wc-grid-2">
                    <label class="wc-field">
                        <span class="wc-label">接口名称</span>
                        <input class="wc-input" id="wc-chat-name" value="${esc(chatProfile.name)}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">API Base URL（自动规范 /v1）</span>
                        <input class="wc-input" id="wc-chat-url" type="url" value="${esc(chatProfile.baseUrl)}" placeholder="https://api.deepseek.com/v1" />
                    </label>
                </div>
                <div class="wc-field">
                    <span class="wc-label">API Key（独立存于本地 secrets 表，导出配置/Vault 时物理剥离）</span>
                    <div class="wc-row-nowrap">
                        <input class="wc-input wc-grow" id="wc-chat-key" type="${showChatKey ? 'text' : 'password'}" value="${esc(currentChatKey)}" placeholder="sk-..." autocomplete="off" />
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-chat-key">${showChatKey ? '隐藏' : '显示'}</button>
                    </div>
                </div>
                <div class="wc-field">
                    <span class="wc-label">对话模型 ID（支持手动输入或点右侧拉取 /models）</span>
                    <div class="wc-row">
                        <input class="wc-input wc-grow" id="wc-chat-model" value="${esc(chatProfile.model || '')}" placeholder="如 deepseek-chat / gpt-4o-mini / gemini-2.5-flash" />
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-chat-fetch-models">拉取模型列表</button>
                        <button type="button" class="wc-btn" id="wc-chat-test-conn">测试连接</button>
                    </div>
                </div>
                ${chatTestStatus ? `
                    <div class="wc-banner" id="wc-chat-conn-result" data-tone="${esc(chatTestStatus.tone)}">
                        <span>${esc(chatTestStatus.text)}</span>
                    </div>
                ` : '<div id="wc-chat-conn-result" hidden></div>'}
                ${chatCachedModels.length > 0 ? `
                    <div class="wc-field">
                        <div class="wc-row">
                            <input class="wc-input wc-grow" id="wc-chat-model-filter" type="search" placeholder="筛选已拉取的 ${chatCachedModels.length} 个模型…" value="${esc(chatModelFilter)}" />
                            <select class="wc-select wc-grow" id="wc-chat-model-picker" aria-label="从拉取结果中选择对话模型">
                                <option value="">选择模型 (${chatFilteredModels.length})</option>
                                ${chatFilteredModels.map((m) => `<option value="${esc(m)}" ${m === chatProfile.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                            </select>
                        </div>
                    </div>
                ` : ''}
                <div class="wc-grid-3">
                    <label class="wc-field">
                        <span class="wc-label">Temperature</span>
                        <input class="wc-input" id="wc-chat-temp" type="number" step="0.05" min="0" max="2" value="${chatProfile.temperature ?? 0.2}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">Max Tokens</span>
                        <input class="wc-input" id="wc-chat-maxtok" type="number" step="256" min="256" value="${chatProfile.maxTokens ?? 8192}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">超时(ms) / 重试 / 并发</span>
                        <div class="wc-row-nowrap">
                            <input class="wc-input" id="wc-chat-timeout" type="number" step="5000" min="5000" value="${chatProfile.timeoutMs ?? 90000}" aria-label="超时毫秒" />
                            <input class="wc-input" id="wc-chat-retries" type="number" min="0" max="5" value="${chatProfile.retries ?? 2}" style="max-width:72px;" aria-label="重试次数" />
                            <input class="wc-input" id="wc-chat-conc" type="number" min="1" max="3" value="${chatProfile.concurrency ?? 1}" style="max-width:72px;" aria-label="并发度" />
                        </div>
                    </label>
                </div>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-primary" id="wc-save-chat-profile">保存当前对话接口</button>
                </div>
                <div class="wc-api-bind-bar">
                    <div class="wc-grid-2">
                        <label class="wc-field">
                            <span class="wc-label">日常结构化抽取使用</span>
                            <select class="wc-select" id="wc-bind-extract">
                                ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.extract === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                            </select>
                        </label>
                        <label class="wc-field">
                            <span class="wc-label">画像刷新与结卷归档使用</span>
                            <select class="wc-select" id="wc-bind-polish">
                                ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.polish === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                            </select>
                        </label>
                    </div>
                    <label class="wc-field" style="margin-top:8px;">
                        <span class="wc-label">前台决策路由模型（可选，推荐绑极速轻量非推理模型，开启方式见「注入与透视镜」）</span>
                        <select class="wc-select" id="wc-bind-decision">
                            <option value="" ${!activeProfiles.decision ? 'selected' : ''}>停用（默认仅走本地 WASM 检索）</option>
                            ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.decision === p.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
                        </select>
                    </label>
                </div>
            ` : `
                <div class="wc-muted" style="padding:8px 0;">当前没有对话接口，点击右上角「新建对话接口」添加。</div>
            `}
        `;

        const collectChatForm = async () => {
            if (!chatProfile) return null;
            const name = chatSec.querySelector('#wc-chat-name').value.trim() || chatProfile.name;
            const baseUrl = chatSec.querySelector('#wc-chat-url').value.trim();
            const model = chatSec.querySelector('#wc-chat-model').value.trim();
            const apiKey = chatSec.querySelector('#wc-chat-key').value.trim();
            const temperature = Number(chatSec.querySelector('#wc-chat-temp').value);
            const maxTokens = Number(chatSec.querySelector('#wc-chat-maxtok').value) || 8192;
            const timeoutMs = Number(chatSec.querySelector('#wc-chat-timeout').value) || 90000;
            const retries = Math.max(0, Number(chatSec.querySelector('#wc-chat-retries').value) || 0);
            const concurrency = Math.min(3, Math.max(1, Number(chatSec.querySelector('#wc-chat-conc').value) || 1));

            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === chatProfile.id);
                if (target) {
                    Object.assign(target, { kind: 'chat', name, baseUrl, model, temperature, maxTokens, timeoutMs, retries, concurrency });
                }
                return draft;
            });
            await app.settingsStore.setApiKey(chatProfile.id, apiKey);
            app.syncStatus();
            return { baseUrl, apiKey, model };
        };

        chatSec.querySelector('#wc-chat-profile-select')?.addEventListener('change', (e) => {
            selectedChatId = e.target.value;
            chatTestStatus = null;
            chatModelFilter = '';
            renderApi(container);
        });
        chatSec.querySelector('#wc-new-chat-profile-btn').addEventListener('click', async () => {
            const newId = generateId('prof');
            await app.settingsStore.update((draft) => {
                const chatCount = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) !== 'embedding').length;
                draft.api.profiles.push({
                    id: newId,
                    kind: 'chat',
                    name: `对话接口 ${chatCount + 1}`,
                    baseUrl: 'https://api.openai.com/v1',
                    model: '',
                    cachedModels: [],
                    temperature: 0.2,
                    maxTokens: 8192,
                    timeoutMs: 90000,
                    retries: 2,
                    concurrency: 1
                });
                if (!draft.api.activeProfiles.extract) draft.api.activeProfiles.extract = newId;
                if (!draft.api.activeProfiles.polish) draft.api.activeProfiles.polish = newId;
                return draft;
            });
            selectedChatId = newId;
            chatTestStatus = null;
            chatModelFilter = '';
            renderApi(container);
        });
        chatSec.querySelector('#wc-del-chat-profile-btn').addEventListener('click', async () => {
            if (!chatProfile || chatProfiles.length <= 1) return;
            await app.settingsStore.deleteApiKey(chatProfile.id);
            await app.settingsStore.update((draft) => {
                draft.api.profiles = draft.api.profiles.filter((p) => p.id !== chatProfile.id);
                const remainingChats = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) !== 'embedding');
                const fallbackId = remainingChats[0]?.id || '';
                if (draft.api.activeProfiles.extract === chatProfile.id) draft.api.activeProfiles.extract = fallbackId;
                if (draft.api.activeProfiles.polish === chatProfile.id) draft.api.activeProfiles.polish = fallbackId;
                if (draft.api.activeProfiles.decision === chatProfile.id) draft.api.activeProfiles.decision = '';
                return draft;
            });
            selectedChatId = '';
            chatTestStatus = null;
            renderApi(container);
        });
        chatSec.querySelector('#wc-toggle-chat-key')?.addEventListener('click', () => {
            showChatKey = !showChatKey;
            renderApi(container);
        });
        chatSec.querySelector('#wc-save-chat-profile')?.addEventListener('click', async () => {
            await collectChatForm();
            showToast('对话接口已保存', 'ok');
            renderApi(container);
        });
        chatSec.querySelector('#wc-chat-fetch-models')?.addEventListener('click', async () => {
            const btn = chatSec.querySelector('#wc-chat-fetch-models');
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const { baseUrl, apiKey } = await collectChatForm();
                const models = await fetchModels({
                    baseUrl,
                    apiKey,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === chatProfile.id);
                    if (target) {
                        target.cachedModels = models;
                        if (!target.model && models.length > 0) target.model = models[0];
                    }
                    return draft;
                });
                chatTestStatus = { tone: 'ok', text: `成功拉取 ${models.length} 个模型` };
                showToast(chatTestStatus.text, 'ok');
                renderApi(container);
            } catch (err) {
                chatTestStatus = { tone: 'danger', text: `拉取失败：${err.message}` };
                showToast(chatTestStatus.text, 'danger');
                renderApi(container);
            }
        });
        chatSec.querySelector('#wc-chat-test-conn')?.addEventListener('click', async () => {
            const btn = chatSec.querySelector('#wc-chat-test-conn');
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const { baseUrl, apiKey, model } = await collectChatForm();
                const res = await testConnection({
                    baseUrl,
                    apiKey,
                    model,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                chatTestStatus = {
                    tone: res.jsonValid ? 'ok' : 'warn',
                    text: `连通正常 · ${res.latencyMs}ms · JSON ${res.jsonValid ? '有效' : '非标准'} (${res.modelUsed})`
                };
                showToast(chatTestStatus.text, res.jsonValid ? 'ok' : 'default');
                renderApi(container);
            } catch (err) {
                chatTestStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(chatTestStatus.text, 'danger');
                renderApi(container);
            }
        });
        chatSec.querySelector('#wc-chat-model-filter')?.addEventListener('input', (e) => {
            chatModelFilter = e.target.value;
            renderApi(container);
            const ref = container.querySelector('#wc-chat-model-filter');
            if (ref) {
                ref.focus();
                ref.setSelectionRange(chatModelFilter.length, chatModelFilter.length);
            }
        });
        chatSec.querySelector('#wc-chat-model-picker')?.addEventListener('change', async (e) => {
            if (!e.target.value || !chatProfile) return;
            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === chatProfile.id);
                if (target) target.model = e.target.value;
                return draft;
            });
            app.syncStatus();
            showToast(`已选定对话模型：${e.target.value}`);
            renderApi(container);
        });
        chatSec.querySelector('#wc-bind-extract')?.addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.extract', e.target.value));
        chatSec.querySelector('#wc-bind-polish')?.addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.polish', e.target.value));
        chatSec.querySelector('#wc-bind-decision')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('api.activeProfiles.decision', e.target.value);
            showToast(e.target.value ? '已绑定前台决策路由模型' : '已解除前台决策路由绑定');
        });
        container.appendChild(chatSec);

        // 3. 外接远端向量接口独立管理区（可选，走 /embeddings）
        const headCommit = await app.vcs.getHeadCommit().catch(() => null);
        const headFiles = headCommit ? await app.vcs.readTreeFiles(headCommit.tree).catch(() => ({})) : {};
        const embStatus = app.embeddingIndex
            ? await app.embeddingIndex.getStatus(headCommit?.vaultId, headFiles).catch(() => null)
            : null;

        const embedSec = document.createElement('section');
        embedSec.className = 'wc-section';
        embedSec.innerHTML = `
            <div class="wc-section-head">
                <div class="wc-grow">
                    <h3 class="wc-section-title">外接向量模型接口（可选 · /embeddings）</h3>
                    <div class="wc-muted" style="font-size:12px;">独立管理语义检索向量接口，不与对话接口混排；未启用时默认仅使用本地 WASM 混合检索。</div>
                </div>
                <div class="wc-row">
                    ${embedProfiles.length > 0 ? `
                        <select class="wc-select" id="wc-embed-profile-select" style="width:auto;min-width:180px;" aria-label="选择向量接口">
                            ${embedProfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === embedProfile?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                        </select>
                    ` : ''}
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-embed-profile-btn">新建向量接口</button>
                    ${embedProfiles.length > 0 ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-embed-profile-btn">删除</button>' : ''}
                </div>
            </div>

            ${embedProfile ? `
                <div class="wc-grid-2">
                    <label class="wc-field">
                        <span class="wc-label">向量接口名称</span>
                        <input class="wc-input" id="wc-embed-name" value="${esc(embedProfile.name)}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">API Base URL（自动规范 /v1）</span>
                        <input class="wc-input" id="wc-embed-url" type="url" value="${esc(embedProfile.baseUrl)}" placeholder="https://api.openai.com/v1" />
                    </label>
                </div>
                <div class="wc-field">
                    <span class="wc-label">API Key（独立存于本地 secrets 表）</span>
                    <div class="wc-row-nowrap">
                        <input class="wc-input wc-grow" id="wc-embed-key" type="${showEmbedKey ? 'text' : 'password'}" value="${esc(currentEmbedKey)}" placeholder="sk-..." autocomplete="off" />
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-embed-key">${showEmbedKey ? '隐藏' : '显示'}</button>
                    </div>
                </div>
                <div class="wc-field">
                    <span class="wc-label">向量模型 ID（如 text-embedding-3-small / BAAI/bge-m3，走 /embeddings）</span>
                    <div class="wc-row">
                        <input class="wc-input wc-grow" id="wc-embed-model" value="${esc(embedProfile.model || '')}" placeholder="如 text-embedding-3-small / BAAI/bge-m3" />
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-embed-fetch-models">拉取模型列表</button>
                        <button type="button" class="wc-btn" id="wc-embed-test-conn">测试向量连通</button>
                    </div>
                </div>
                ${embedTestStatus ? `
                    <div class="wc-banner" id="wc-embed-conn-result" data-tone="${esc(embedTestStatus.tone)}">
                        <span>${esc(embedTestStatus.text)}</span>
                    </div>
                ` : '<div id="wc-embed-conn-result" hidden></div>'}
                ${embedCachedModels.length > 0 ? `
                    <div class="wc-field">
                        <div class="wc-row">
                            <input class="wc-input wc-grow" id="wc-embed-model-filter" type="search" placeholder="筛选已拉取的 ${embedCachedModels.length} 个模型…" value="${esc(embedModelFilter)}" />
                            <select class="wc-select wc-grow" id="wc-embed-model-picker" aria-label="从拉取结果中选择向量模型">
                                <option value="">选择模型 (${embedFilteredModels.length})</option>
                                ${embedFilteredModels.map((m) => `<option value="${esc(m)}" ${m === embedProfile.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                            </select>
                        </div>
                    </div>
                ` : ''}
                <div class="wc-row">
                    <label class="wc-field" style="max-width:220px;">
                        <span class="wc-label">请求超时(ms)</span>
                        <input class="wc-input" id="wc-embed-timeout" type="number" step="5000" min="5000" value="${embedProfile.timeoutMs ?? 30000}" />
                    </label>
                    <div style="align-self:flex-end;">
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-save-embed-profile">保存当前向量接口</button>
                    </div>
                </div>
            ` : `
                <div class="wc-hide-config-box">
                    <div class="wc-row" style="justify-content:space-between;align-items:center;">
                        <span class="wc-muted" style="font-size:13px;">尚未添加外接向量接口。当前仅使用本地单线程 WASM 混合检索，零额外费用。</span>
                        <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-empty-new-embed-btn">立即新建向量接口</button>
                    </div>
                </div>
            `}

            <div class="wc-api-bind-bar">
                <label class="wc-field">
                    <span class="wc-label">语义检索启用状态</span>
                    <select class="wc-select" id="wc-bind-embed">
                        <option value="" ${!activeProfiles.embedding ? 'selected' : ''}>停用（默认本地 WASM 混合检索）</option>
                        ${embedProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.embedding === p.id ? 'selected' : ''}>启用：${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
                    </select>
                </label>
                <div class="wc-hide-config-box" style="margin-top:8px;">
                    <div class="wc-row" style="justify-content:space-between;align-items:center;">
                        <div class="wc-grow" style="font-size:12.5px;line-height:1.55;">
                            ${embStatus?.enabled
                                ? `<strong>外接向量索引状态：</strong>当前模型 <span class="wc-mono">${esc(embStatus.model)}</span>${embStatus.dim ? `（${embStatus.dim} 维）` : ''} · 已缓存 <strong>${embStatus.indexedPages} / ${embStatus.totalPages}</strong> 页${embStatus.stalePages > 0 ? `，另有 ${embStatus.stalePages} 页待构建` : '（已全部同步）'}。`
                                : '<strong>默认模式：</strong>当前仅使用内置单线程 WASM（BM25 + 本地轻量向量 + 图谱），零外部向量开销。新建并启用向量接口后，可在此一键构建或增量同步向量索引。'
                            }
                        </div>
                        ${embStatus?.enabled ? `<button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-sync-embed-btn" ${!headCommit ? 'disabled' : ''}>立即构建/同步向量索引</button>` : ''}
                    </div>
                </div>
            </div>
        `;

        const collectEmbedForm = async () => {
            if (!embedProfile) return null;
            const name = embedSec.querySelector('#wc-embed-name').value.trim() || embedProfile.name;
            const baseUrl = embedSec.querySelector('#wc-embed-url').value.trim();
            const model = embedSec.querySelector('#wc-embed-model').value.trim();
            const apiKey = embedSec.querySelector('#wc-embed-key').value.trim();
            const timeoutMs = Number(embedSec.querySelector('#wc-embed-timeout').value) || 30000;

            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === embedProfile.id);
                if (target) {
                    Object.assign(target, { kind: 'embedding', name, baseUrl, model, timeoutMs });
                }
                return draft;
            });
            await app.settingsStore.setApiKey(embedProfile.id, apiKey);
            app.syncStatus();
            return { baseUrl, apiKey, model };
        };

        const createNewEmbedProfile = async () => {
            const newId = generateId('emb');
            await app.settingsStore.update((draft) => {
                const embCount = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'embedding').length;
                draft.api.profiles.push({
                    id: newId,
                    kind: 'embedding',
                    name: `向量接口 ${embCount + 1}`,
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
            selectedEmbedId = newId;
            embedTestStatus = null;
            embedModelFilter = '';
            showToast('已新建向量接口，填好地址、Key 和向量模型 ID 后可点「测试向量连通」');
            renderApi(container);
        };

        embedSec.querySelector('#wc-embed-profile-select')?.addEventListener('change', (e) => {
            selectedEmbedId = e.target.value;
            embedTestStatus = null;
            embedModelFilter = '';
            renderApi(container);
        });
        embedSec.querySelector('#wc-new-embed-profile-btn').addEventListener('click', createNewEmbedProfile);
        embedSec.querySelector('#wc-empty-new-embed-btn')?.addEventListener('click', createNewEmbedProfile);
        embedSec.querySelector('#wc-del-embed-profile-btn')?.addEventListener('click', async () => {
            if (!embedProfile) return;
            await app.settingsStore.deleteApiKey(embedProfile.id);
            await app.settingsStore.update((draft) => {
                draft.api.profiles = draft.api.profiles.filter((p) => p.id !== embedProfile.id);
                if (draft.api.activeProfiles.embedding === embedProfile.id) {
                    const nextEmb = draft.api.profiles.find((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'embedding');
                    draft.api.activeProfiles.embedding = nextEmb?.id || '';
                }
                return draft;
            });
            selectedEmbedId = '';
            embedTestStatus = null;
            renderApi(container);
        });
        embedSec.querySelector('#wc-toggle-embed-key')?.addEventListener('click', () => {
            showEmbedKey = !showEmbedKey;
            renderApi(container);
        });
        embedSec.querySelector('#wc-save-embed-profile')?.addEventListener('click', async () => {
            await collectEmbedForm();
            showToast('向量接口已保存', 'ok');
            renderApi(container);
        });
        embedSec.querySelector('#wc-embed-fetch-models')?.addEventListener('click', async () => {
            const btn = embedSec.querySelector('#wc-embed-fetch-models');
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const { baseUrl, apiKey } = await collectEmbedForm();
                const models = await fetchModels({
                    baseUrl,
                    apiKey,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === embedProfile.id);
                    if (target) {
                        target.cachedModels = models;
                        if (!target.model && models.length > 0) {
                            const embHint = models.find((m) => /(?:embed|bge-|m3e|e5-)/i.test(m));
                            target.model = embHint || models[0];
                        }
                    }
                    return draft;
                });
                embedTestStatus = { tone: 'ok', text: `成功拉取 ${models.length} 个模型` };
                showToast(embedTestStatus.text, 'ok');
                renderApi(container);
            } catch (err) {
                embedTestStatus = { tone: 'danger', text: `拉取失败：${err.message}` };
                showToast(embedTestStatus.text, 'danger');
                renderApi(container);
            }
        });
        embedSec.querySelector('#wc-embed-test-conn')?.addEventListener('click', async () => {
            const btn = embedSec.querySelector('#wc-embed-test-conn');
            btn.disabled = true;
            btn.textContent = '测试中…';
            try {
                const { baseUrl, apiKey, model } = await collectEmbedForm();
                const res = await testEmbeddingConnection({
                    baseUrl,
                    apiKey,
                    model,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                embedTestStatus = {
                    tone: 'ok',
                    text: `向量接口连通正常 · ${res.latencyMs}ms · ${res.dim} 维 (${res.modelUsed})`
                };
                showToast(embedTestStatus.text, 'ok');
                renderApi(container);
            } catch (err) {
                embedTestStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(embedTestStatus.text, 'danger');
                renderApi(container);
            }
        });
        embedSec.querySelector('#wc-embed-model-filter')?.addEventListener('input', (e) => {
            embedModelFilter = e.target.value;
            renderApi(container);
            const ref = container.querySelector('#wc-embed-model-filter');
            if (ref) {
                ref.focus();
                ref.setSelectionRange(embedModelFilter.length, embedModelFilter.length);
            }
        });
        embedSec.querySelector('#wc-embed-model-picker')?.addEventListener('change', async (e) => {
            if (!e.target.value || !embedProfile) return;
            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === embedProfile.id);
                if (target) target.model = e.target.value;
                return draft;
            });
            app.syncStatus();
            showToast(`已选定向量模型：${e.target.value}`);
            renderApi(container);
        });
        embedSec.querySelector('#wc-bind-embed').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.activeProfiles.embedding', e.target.value);
            renderApi(container);
        });
        embedSec.querySelector('#wc-sync-embed-btn')?.addEventListener('click', async () => {
            const btn = embedSec.querySelector('#wc-sync-embed-btn');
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
        container.appendChild(embedSec);
    };
}
