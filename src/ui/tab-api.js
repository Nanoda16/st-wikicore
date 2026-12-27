// 页签：接口连接（渐进披露版：首屏只放主力副模型必填 4 项，外接向量、前台决策路由与多接口高级项收进带状态摘要的折叠面板）

import { DEFAULT_CHAT_TIMEOUT_MS, classifyApiProfile } from '../config/defaults.js';
import {
    detectDecisionsVendor,
    normalizeDecisionsUrl as normalizeGeminiDecisionsUrl,
    resolveDecisionProtocol
} from '../config/profile-protocol.js';
import { generateId } from '../storage/mini-vcs.js';
import {
    clearRequestDiagnostics,
    fetchDecisionModels,
    fetchModels,
    formatDiagnosticsForCopy,
    getRecentRequestDiagnostics,
    testConnection,
    testEmbeddingConnection,
    testGeminiDecisionsConnection
} from '../write-path/api-client.js';
import { esc, triggerDownload } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';

const routeLabels = {
    direct: '直连', st_proxy: '酒馆代理', st_main: '酒馆主 API', st_profile: '酒馆 Profile', unknown: '通道未知'
};

export function formatAttemptLabel(item) {
    const requested = routeLabels[item.requestedMode];
    const route = routeLabels[item.route] || routeLabels.unknown;
    const path = requested && requested !== route ? `${requested} → ${route}` : route;
    const status = item.httpStatus ? `HTTP ${item.httpStatus}` : '无 HTTP 状态';
    const next = item.action === 'downgrade' ? ' · 协议降级'
        : item.action === 'retry' ? ` · 计划等待 ${item.delayMs}ms 重试` : '';
    return `${path} · ${status} · 本次 ${item.elapsedMs}ms${next}`;
}

export function createApiTab(app) {
    let selectedChatId = '';
    let selectedEmbedId = '';
    let showChatKey = false;
    let showEmbedKey = false;
    let showDecKey = false;
    let chatModelFilter = '';
    let embedModelFilter = '';
    let chatTestStatus = null;
    let embedTestStatus = null;
    let decTestStatus = null;
    let openChatAdvanced = false;
    let openEmbedPanel = false;
    let openDecisionPanel = false;
    let openAdvancedPanel = false;
    let openDiagPanel = false;
    let chatFormDirty = false;
    let chatSaveNotice = '';
    let decisionUiTab = ''; // '' 自动跟随当前绑定 | 'llm' | 'gemini_decisions'
    let decFetchedModels = []; // [{ id, name, isFree, contextLength }]

    return async function renderApi(container) {
        const settings = app.settingsStore.get();
        const allProfiles = settings.api.profiles || [];
        const activeProfiles = settings.api.activeProfiles || {};

        const chatProfiles = allProfiles.filter((p) => classifyApiProfile(p, activeProfiles) === 'chat');
        const embedProfiles = allProfiles.filter((p) => classifyApiProfile(p, activeProfiles) === 'embedding');
        const decisionOnlyProfiles = allProfiles.filter((p) => classifyApiProfile(p, activeProfiles) === 'decision');

        if (!selectedChatId || !chatProfiles.some((p) => p.id === selectedChatId)) {
            selectedChatId = chatProfiles.find((p) => p.id === activeProfiles.extract)?.id || chatProfiles[0]?.id || '';
        }
        if (!selectedEmbedId || !embedProfiles.some((p) => p.id === selectedEmbedId)) {
            selectedEmbedId = embedProfiles.find((p) => p.id === activeProfiles.embedding)?.id || embedProfiles[0]?.id || '';
        }

        const chatProfile = chatProfiles.find((p) => p.id === selectedChatId) || chatProfiles[0] || null;
        const embedProfile = embedProfiles.find((p) => p.id === selectedEmbedId) || embedProfiles[0] || null;
        const geminiDecProfile = decisionOnlyProfiles[0] || null;

        const boundDecProfile = activeProfiles.decision
            ? (allProfiles.find((p) => p.id === activeProfiles.decision) || null)
            : null;
        const boundDecProtocol = boundDecProfile ? resolveDecisionProtocol(boundDecProfile) : '';
        if (!decisionUiTab) {
            decisionUiTab = boundDecProtocol === 'gemini_decisions' ? 'gemini_decisions' : 'llm';
        }

        const currentChatKey = chatProfile ? await app.settingsStore.getApiKey(chatProfile.id) : '';
        const currentEmbedKey = embedProfile ? await app.settingsStore.getApiKey(embedProfile.id) : '';
        const currentDecKey = geminiDecProfile ? await app.settingsStore.getApiKey(geminiDecProfile.id) : '';

        const chatCachedModels = Array.isArray(chatProfile?.cachedModels) ? chatProfile.cachedModels : [];
        const chatFilteredModels = chatModelFilter.trim()
            ? chatCachedModels.filter((m) => m.toLowerCase().includes(chatModelFilter.trim().toLowerCase()))
            : chatCachedModels;
        const embedCachedModels = Array.isArray(embedProfile?.cachedModels) ? embedProfile.cachedModels : [];
        const embedFilteredModels = embedModelFilter.trim()
            ? embedCachedModels.filter((m) => m.toLowerCase().includes(embedModelFilter.trim().toLowerCase()))
            : embedCachedModels;

        const headCommit = await app.vcs.getHeadCommit().catch(() => null);
        // 仅按需读取 wiki/ 路径计算向量索引覆盖率，绝不把全库 raw/chats/* 读入内存
        const wikiTreePaths = headCommit?.tree
            ? Object.keys(headCommit.tree).filter((p) => p.startsWith('wiki/') && p.endsWith('.md'))
            : [];
        const headWikiFiles = (headCommit && wikiTreePaths.length)
            ? await app.vcs.readTreePaths(headCommit.tree, wikiTreePaths).catch(() => ({}))
            : {};
        const embStatus = app.embeddingIndex
            ? await app.embeddingIndex.getStatus(headCommit?.vaultId, headWikiFiles).catch(() => null)
            : null;

        const connModeLabel = {
            direct: '直连 OpenAI 兼容',
            st_profile: '酒馆 Profile',
            st_main: '酒馆主 API'
        }[settings.api.connectionMode] || '直连';

        container.innerHTML = '';

        // ==================== 1. 首屏主区：主力副模型接口（选接口 -> 改内容 -> 改高级参数 -> 保存同卡闭环） ====================
        const mainSec = document.createElement('section');
        mainSec.className = 'wc-section';
        const chatReady = Boolean(chatProfile?.baseUrl && chatProfile?.model);
        mainSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">主力副模型接口（整理记忆用）</h3>
                <span class="wc-tag ${chatReady ? 'wc-tag-ok' : ''}">${chatReady ? esc(chatProfile.model) : '待填写模型'}</span>
            </div>
            <div class="wc-row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <div class="wc-row" style="gap:6px;flex:1;min-width:200px;">
                    <span class="wc-label" style="margin:0;white-space:nowrap;">选择接口</span>
                    <select class="wc-select wc-grow" id="wc-chat-profile-select" aria-label="选择要编辑的对话接口">
                        ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === chatProfile?.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`).join('')}
                    </select>
                </div>
                <div class="wc-row" style="gap:6px;">
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-chat-profile-btn">新建接口</button>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-chat-profile-btn" ${chatProfiles.length <= 1 ? 'disabled' : ''}>删除</button>
                </div>
            </div>
            ${settings.api.connectionMode !== 'direct' ? `
                <div class="wc-banner" data-tone="warn">
                    <span>当前连接方式为「${esc(connModeLabel)}」，宿主通道沿用绑定接口的单次等待时限，不自动重试。取消或超时后，宿主可能仍在生成。下方拉取和测试仅访问表单中的直连接口。</span>
                </div>
            ` : ''}
            ${chatProfile ? `
                <div class="wc-grid-2">
                    <label class="wc-field">
                        <span class="wc-label">API Base URL</span>
                        <input class="wc-input" id="wc-chat-url" type="url" value="${esc(chatProfile.baseUrl)}" placeholder="https://api.deepseek.com/v1" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">API Key（仅存本机，导出时自动剔除）</span>
                        <div class="wc-row-nowrap">
                            <input class="wc-input wc-grow" id="wc-chat-key" type="${showChatKey ? 'text' : 'password'}" value="${esc(currentChatKey)}" placeholder="sk-..." autocomplete="off" />
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-chat-key">${showChatKey ? '隐藏' : '显示'}</button>
                        </div>
                    </label>
                </div>
                <div class="wc-field">
                    <span class="wc-label">模型 ID</span>
                    <div class="wc-row">
                        <input class="wc-input wc-grow" id="wc-chat-model" value="${esc(chatProfile.model || '')}" placeholder="如 deepseek-chat / gemini-2.5-flash / gpt-4.1-mini" />
                        <button type="button" class="wc-btn" id="wc-chat-fetch-models">拉取模型</button>
                        <button type="button" class="wc-btn" id="wc-chat-test-conn">测试直连</button>
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-save-chat-profile">保存</button>
                    </div>
                </div>
                ${chatTestStatus ? `
                    <div class="wc-banner" id="wc-chat-conn-result" data-tone="${esc(chatTestStatus.tone)}">
                        <span>${esc(chatTestStatus.text)}</span>
                    </div>
                ` : '<div id="wc-chat-conn-result" hidden></div>'}
                ${chatCachedModels.length > 0 ? `
                    <div class="wc-row" style="margin-top:4px;">
                        <input class="wc-input wc-grow" id="wc-chat-model-filter" type="search" placeholder="筛选已拉取的 ${chatCachedModels.length} 个模型…" value="${esc(chatModelFilter)}" />
                        <select class="wc-select wc-grow" id="wc-chat-model-picker" aria-label="从拉取结果中选择对话模型">
                            <option value="">选择模型 (${chatFilteredModels.length})</option>
                            ${chatFilteredModels.map((m) => `<option value="${esc(m)}" ${m === chatProfile.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                        </select>
                    </div>
                ` : ''}
                <div class="wc-grid-2">
                    <label class="wc-field">
                        <span class="wc-label">单次请求超时（秒）</span>
                        <input class="wc-input" id="wc-chat-timeout" type="number" step="any" min="5" max="2147483.647" value="${(chatProfile.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS) / 1000}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">失败后重试次数</span>
                        <input class="wc-input" id="wc-chat-retries" type="number" step="1" min="0" max="5" value="${chatProfile.retries ?? 2}" />
                    </label>
                </div>
                <div class="wc-muted">直连每次等待至响应体接收完成。重试 2 次会额外等待最多 2 轮，设为 0 可关闭失败重试。网关拒绝格式或工具参数时仍可能降级重发一次。测试直连只发一次。修改后点击「保存」。</div>
                <label class="wc-check-row">
                    <input id="wc-chat-disable-response-format-json" type="checkbox" ${chatProfile.disableResponseFormatJson ? 'checked' : ''} />
                    <span>关闭强制 <code>response_format: json_object</code></span>
                </label>
                <div class="wc-muted">勾选后点击本接口的「保存」。仍通过提示词与 <code>&lt;wikicore_json&gt;</code> 协议返回 JSON，兼容不支持该参数的网关及拦截 <code>fetch</code> 的酒馆扩展。</div>
                <div class="wc-save-hint" id="wc-chat-save-hint" data-state="${chatFormDirty ? 'dirty' : (chatSaveNotice ? 'saved' : 'idle')}" aria-live="polite">
                    ${chatFormDirty ? '有未保存更改，请点击「保存」' : (chatSaveNotice ? esc(chatSaveNotice) : '修改当前接口参数后请点击「保存」')}
                </div>
                <details class="wc-disclosure" id="wc-chat-adv-details" ${openChatAdvanced ? 'open' : ''}>
                    <summary>当前接口别名与高级参数（温度 / Max Tokens / 并发）</summary>
                    <div class="wc-disclosure-body">
                        <div class="wc-grid-2">
                            <label class="wc-field">
                                <span class="wc-label">接口别名</span>
                                <input class="wc-input" id="wc-chat-name" value="${esc(chatProfile.name)}" />
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">Temperature / Max Tokens</span>
                                <div class="wc-row-nowrap">
                                    <input class="wc-input" id="wc-chat-temp" type="number" step="0.05" min="0" max="2" value="${chatProfile.temperature ?? 0.2}" style="max-width:90px;" />
                                    <input class="wc-input" id="wc-chat-maxtok" type="number" step="256" min="256" value="${chatProfile.maxTokens ?? 8192}" />
                                </div>
                            </label>
                        </div>
                        <div class="wc-grid-3">
                            <label class="wc-field">
                                <span class="wc-label">并发度</span>
                                <input class="wc-input" id="wc-chat-conc" type="number" min="1" max="3" value="${chatProfile.concurrency ?? 1}" />
                            </label>
                        </div>

                    </div>
                </details>
            ` : '<div class="wc-muted">暂无对话接口，请点击上方「新建接口」。</div>'}
        `;

        const collectChatForm = async () => {
            if (!chatProfile) return null;
            const name = mainSec.querySelector('#wc-chat-name')?.value?.trim() || chatProfile.name || '默认接口';
            const baseUrl = mainSec.querySelector('#wc-chat-url').value.trim();
            const key = mainSec.querySelector('#wc-chat-key').value.trim();
            const model = mainSec.querySelector('#wc-chat-model').value.trim();
            const temperature = Number(mainSec.querySelector('#wc-chat-temp')?.value ?? chatProfile.temperature ?? 0.2);
            const maxTokens = Math.max(256, Number(mainSec.querySelector('#wc-chat-maxtok')?.value ?? chatProfile.maxTokens ?? 8192));
            const timeoutInput = mainSec.querySelector('#wc-chat-timeout');
            const retryInput = mainSec.querySelector('#wc-chat-retries');
            for (const field of [timeoutInput, retryInput]) {
                if (field && field.value !== '' && !field.reportValidity()) return null;
            }
            const timeoutMs = timeoutInput?.value ? Math.round(Number(timeoutInput.value) * 1000) : (chatProfile.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS);
            const retries = retryInput?.value ? Number(retryInput.value) : (chatProfile.retries ?? 2);
            const concurrency = Math.max(1, Number(mainSec.querySelector('#wc-chat-conc')?.value ?? chatProfile.concurrency ?? 1));
            const disableResponseFormatJson = Boolean(mainSec.querySelector('#wc-chat-disable-response-format-json')?.checked ?? chatProfile.disableResponseFormatJson ?? false);
            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === chatProfile.id);
                if (target) {
                    Object.assign(target, { kind: 'chat', name, baseUrl, model, temperature, maxTokens, timeoutMs, retries, concurrency, disableResponseFormatJson });
                }
                return draft;
            });
            await app.settingsStore.setApiKey(chatProfile.id, key);
            chatFormDirty = false;
            chatSaveNotice = '已保存';
            app.syncStatus();
            return { name, baseUrl, key, model, timeoutMs };
        };

        const markChatDirty = () => {
            if (!chatProfile) return;
            chatFormDirty = true;
            chatSaveNotice = '';
            const hint = mainSec.querySelector('#wc-chat-save-hint');
            if (hint) {
                hint.dataset.state = 'dirty';
                hint.textContent = '有未保存更改，请点击「保存」';
            }
        };

        [
            '#wc-chat-url',
            '#wc-chat-key',
            '#wc-chat-model',
            '#wc-chat-name',
            '#wc-chat-temp',
            '#wc-chat-maxtok',
            '#wc-chat-timeout',
            '#wc-chat-retries',
            '#wc-chat-conc'
        ].forEach((sel) => {
            mainSec.querySelector(sel)?.addEventListener('input', markChatDirty);
        });
        mainSec.querySelector('#wc-chat-disable-response-format-json')?.addEventListener('change', markChatDirty);

        mainSec.querySelector('#wc-chat-adv-details')?.addEventListener('toggle', (e) => {
            openChatAdvanced = e.target.open;
        });
        mainSec.querySelector('#wc-chat-profile-select')?.addEventListener('change', (e) => {
            selectedChatId = e.target.value;
            chatTestStatus = null;
            chatModelFilter = '';
            chatFormDirty = false;
            chatSaveNotice = '';
            renderApi(container);
        });
        mainSec.querySelector('#wc-new-chat-profile-btn')?.addEventListener('click', async () => {
            const newId = generateId('prof');
            await app.settingsStore.update((draft) => {
                const cnt = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'chat').length;
                draft.api.profiles.push({
                    id: newId,
                    kind: 'chat',
                    name: `对话接口 ${cnt + 1}`,
                    baseUrl: 'https://api.openai.com/v1',
                    model: '',
                    cachedModels: [],
                    disableResponseFormatJson: false,
                    temperature: 0.2,
                    maxTokens: 8192,
                    timeoutMs: DEFAULT_CHAT_TIMEOUT_MS,
                    retries: 2,
                    concurrency: 1
                });
                return draft;
            });
            selectedChatId = newId;
            chatTestStatus = null;
            chatFormDirty = false;
            chatSaveNotice = '';
            showToast('已新建对话接口，可直接在本卡片填写地址与模型并保存');
            renderApi(container);
        });
        mainSec.querySelector('#wc-del-chat-profile-btn')?.addEventListener('click', async () => {
            if (!chatProfile || chatProfiles.length <= 1) return;
            if (!window.confirm(`确认删除对话接口「${chatProfile.name}」？`)) return;
            await app.settingsStore.update((draft) => {
                draft.api.profiles = draft.api.profiles.filter((p) => p.id !== chatProfile.id);
                const rem = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'chat');
                const fallbackId = rem[0]?.id || '';
                if (draft.api.activeProfiles.extract === chatProfile.id) draft.api.activeProfiles.extract = fallbackId;
                if (draft.api.activeProfiles.polish === chatProfile.id) draft.api.activeProfiles.polish = fallbackId;
                if (draft.api.activeProfiles.decision === chatProfile.id) draft.api.activeProfiles.decision = '';
                return draft;
            });
            await app.settingsStore.deleteApiKey(chatProfile.id);
            selectedChatId = '';
            chatTestStatus = null;
            chatFormDirty = false;
            chatSaveNotice = '';
            showToast('已删除对话接口');
            renderApi(container);
        });

        mainSec.querySelector('#wc-toggle-chat-key')?.addEventListener('click', (ev) => {
            showChatKey = !showChatKey;
            const input = mainSec.querySelector('#wc-chat-key');
            if (input) input.type = showChatKey ? 'text' : 'password';
            ev.currentTarget.textContent = showChatKey ? '隐藏' : '显示';
        });
        mainSec.querySelector('#wc-save-chat-profile')?.addEventListener('click', async () => {
            if (!await collectChatForm()) return;
            showToast('主力接口已保存', 'ok');
            renderApi(container);
        });
        mainSec.querySelector('#wc-chat-fetch-models')?.addEventListener('click', async () => {
            const btn = mainSec.querySelector('#wc-chat-fetch-models');
            const saved = await collectChatForm();
            if (!saved) return;
            if (!saved.baseUrl) { showToast('请先填写 API Base URL', 'danger'); return; }
            btn.disabled = true;
            btn.textContent = '拉取中…';
            try {
                const list = await fetchModels({
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === chatProfile.id);
                    if (target) target.cachedModels = list;
                    return draft;
                });
                chatModelFilter = '';
                showToast(`已拉取 ${list.length} 个模型`, 'ok');
                renderApi(container);
            } catch (err) {
                chatTestStatus = { tone: 'danger', text: `拉取失败：${err.message}` };
                showToast(`拉取失败：${err.message}`, 'danger');
                renderApi(container);
            }
        });
        mainSec.querySelector('#wc-chat-test-conn')?.addEventListener('click', async () => {
            const btn = mainSec.querySelector('#wc-chat-test-conn');
            const saved = await collectChatForm();
            if (!saved) return;
            if (!saved.baseUrl || !saved?.model) { showToast('请先填写 Base URL 和模型 ID', 'danger'); return; }
            btn.disabled = true;
            btn.textContent = '测试中…';
            chatTestStatus = null;
            try {
                const res = await testConnection({
                    timeoutMs: saved.timeoutMs,
                    profileName: saved.name,
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    model: saved.model,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                const okText = `连通成功 · ${res.latencyMs}ms · 模型 ${res.modelUsed}${res.jsonValid ? ' · JSON 正常' : ' · 返回非纯 JSON'}`;
                chatTestStatus = { tone: res.jsonValid ? 'ok' : 'warn', text: okText };
                showToast(okText, res.jsonValid ? 'ok' : 'warn');
                renderApi(container);
            } catch (err) {
                chatTestStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(`连接失败：${err.message}`, 'danger');
                renderApi(container);
            }
        });
        mainSec.querySelector('#wc-chat-model-filter')?.addEventListener('input', (e) => {
            chatModelFilter = e.target.value;
            const picker = mainSec.querySelector('#wc-chat-model-picker');
            if (!picker) return;
            const kw = chatModelFilter.trim().toLowerCase();
            const list = kw ? chatCachedModels.filter((m) => m.toLowerCase().includes(kw)) : chatCachedModels;
            picker.innerHTML = `<option value="">选择模型 (${list.length})</option>` +
                list.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
        });
        mainSec.querySelector('#wc-chat-model-picker')?.addEventListener('change', (e) => {
            if (e.target.value) {
                mainSec.querySelector('#wc-chat-model').value = e.target.value;
                markChatDirty();
            }
        });
        container.appendChild(mainSec);

        // ==================== 2. 可选增强 1：外接向量模型（折叠面板） ====================
        const embSec = document.createElement('section');
        embSec.className = 'wc-section';
        const embBadgeText = embStatus?.enabled
            ? `已启用 · ${embStatus.model}${embStatus.totalPages ? ` · ${embStatus.indexedPages}/${embStatus.totalPages} 页` : ''}`
            : '未启用（默认本地极速检索）';
        embSec.innerHTML = `
            <details class="wc-disclosure" id="wc-embed-details" ${openEmbedPanel ? 'open' : ''}>
                <summary>
                    <span>可选增强：外接向量模型（语义补位）</span>
                    <span class="wc-tag ${embStatus?.enabled ? 'wc-tag-ok' : ''}" style="margin-left:auto;">${esc(embBadgeText)}</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-row" style="justify-content:space-between;">
                        <span class="wc-muted" style="font-size:12px;">填硅基流动免费模型 <span class="wc-mono">BAAI/bge-m3</span> 即可零成本补齐同义词与模糊描写召回。</span>
                        <div class="wc-row" style="gap:6px;">
                            ${embedProfiles.length > 1 ? `
                                <select class="wc-select" id="wc-embed-profile-select" style="width:auto;min-width:150px;" aria-label="选择向量接口">
                                    ${embedProfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === embedProfile?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                                </select>
                            ` : ''}
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-new-embed-profile-btn">新建向量接口</button>
                            ${embedProfile ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-embed-profile-btn">删除</button>' : ''}
                        </div>
                    </div>
                    ${embedProfile ? `
                        <div class="wc-grid-2">
                            <label class="wc-field">
                                <span class="wc-label">向量 API Base URL</span>
                                <input class="wc-input" id="wc-embed-url" type="url" value="${esc(embedProfile.baseUrl)}" placeholder="https://api.siliconflow.cn/v1" />
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">向量 API Key</span>
                                <div class="wc-row-nowrap">
                                    <input class="wc-input wc-grow" id="wc-embed-key" type="${showEmbedKey ? 'text' : 'password'}" value="${esc(currentEmbedKey)}" placeholder="sk-..." autocomplete="off" />
                                    <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-embed-key">${showEmbedKey ? '隐藏' : '显示'}</button>
                                </div>
                            </label>
                        </div>
                        <div class="wc-field">
                            <span class="wc-label">向量模型 ID</span>
                            <div class="wc-row">
                                <input class="wc-input wc-grow" id="wc-embed-model" value="${esc(embedProfile.model || '')}" placeholder="BAAI/bge-m3" />
                                <button type="button" class="wc-btn" id="wc-embed-fetch-models">拉取列表</button>
                                <button type="button" class="wc-btn" id="wc-embed-test-conn">测试连通</button>
                                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-embed-profile">保存</button>
                            </div>
                        </div>
                        ${embedTestStatus ? `
                            <div class="wc-banner" data-tone="${esc(embedTestStatus.tone)}">
                                <span>${esc(embedTestStatus.text)}</span>
                            </div>
                        ` : ''}
                        ${embedCachedModels.length > 0 ? `
                            <div class="wc-row">
                                <input class="wc-input wc-grow" id="wc-embed-model-filter" type="search" placeholder="筛选向量模型…" value="${esc(embedModelFilter)}" />
                                <select class="wc-select wc-grow" id="wc-embed-model-picker" aria-label="选择向量模型">
                                    <option value="">选择模型 (${embedFilteredModels.length})</option>
                                    ${embedFilteredModels.map((m) => `<option value="${esc(m)}" ${m === embedProfile.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                                </select>
                            </div>
                        ` : ''}
                        <div class="wc-row" style="margin-top:6px;">
                            <label class="wc-field wc-grow">
                                <span class="wc-label">当前启用状态</span>
                                <select class="wc-select" id="wc-bind-embedding">
                                    <option value="" ${!activeProfiles.embedding ? 'selected' : ''}>停用（仅走本地 WASM）</option>
                                    ${embedProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.embedding === p.id ? 'selected' : ''}>启用：${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
                                </select>
                            </label>
                            <button type="button" class="wc-btn" id="wc-sync-embeddings-btn" style="align-self:flex-end;" ${(!embStatus?.enabled || !headCommit) ? 'disabled' : ''}>
                                ${embStatus?.stalePages > 0 ? `立即同步索引（待算 ${embStatus.stalePages} 页）` : '同步向量索引'}
                            </button>
                        </div>
                    ` : '<div class="wc-muted" style="font-size:12px;">点击右上角「新建向量接口」即可快速填入硅基流动等免费向量接口。</div>'}
                </div>
            </details>
        `;
        embSec.querySelector('#wc-embed-details').addEventListener('toggle', (e) => {
            openEmbedPanel = e.target.open;
        });

        const collectEmbedForm = async () => {
            if (!embedProfile) return null;
            const baseUrl = embSec.querySelector('#wc-embed-url').value.trim();
            const key = embSec.querySelector('#wc-embed-key').value.trim();
            const model = embSec.querySelector('#wc-embed-model').value.trim();
            await app.settingsStore.update((draft) => {
                const target = draft.api.profiles.find((p) => p.id === embedProfile.id);
                if (target) Object.assign(target, { kind: 'embedding', baseUrl, model, timeoutMs: target.timeoutMs || 30000 });
                return draft;
            });
            await app.settingsStore.setApiKey(embedProfile.id, key);
            return { baseUrl, key, model };
        };

        embSec.querySelector('#wc-embed-profile-select')?.addEventListener('change', (e) => {
            selectedEmbedId = e.target.value;
            embedTestStatus = null;
            renderApi(container);
        });
        embSec.querySelector('#wc-new-embed-profile-btn')?.addEventListener('click', async () => {
            const newId = generateId('emb');
            openEmbedPanel = true;
            await app.settingsStore.update((draft) => {
                const n = draft.api.profiles.filter((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'embedding').length;
                draft.api.profiles.push({
                    id: newId,
                    kind: 'embedding',
                    name: n === 0 ? '硅基流动向量' : `向量接口 ${n + 1}`,
                    baseUrl: 'https://api.siliconflow.cn/v1',
                    model: 'BAAI/bge-m3',
                    cachedModels: [],
                    timeoutMs: 30000
                });
                if (!draft.api.activeProfiles.embedding) draft.api.activeProfiles.embedding = newId;
                return draft;
            });
            selectedEmbedId = newId;
            showToast('已创建向量接口，填入 Key 保存即可');
            renderApi(container);
        });
        embSec.querySelector('#wc-del-embed-profile-btn')?.addEventListener('click', async () => {
            if (!embedProfile || !window.confirm(`确认删除向量接口「${embedProfile.name}」？`)) return;
            await app.settingsStore.update((draft) => {
                draft.api.profiles = draft.api.profiles.filter((p) => p.id !== embedProfile.id);
                if (draft.api.activeProfiles.embedding === embedProfile.id) {
                    const next = draft.api.profiles.find((p) => classifyApiProfile(p, draft.api.activeProfiles) === 'embedding');
                    draft.api.activeProfiles.embedding = next?.id || '';
                }
                return draft;
            });
            await app.settingsStore.deleteApiKey(embedProfile.id);
            selectedEmbedId = '';
            embedTestStatus = null;
            renderApi(container);
        });
        embSec.querySelector('#wc-toggle-embed-key')?.addEventListener('click', (ev) => {
            showEmbedKey = !showEmbedKey;
            const input = embSec.querySelector('#wc-embed-key');
            if (input) input.type = showEmbedKey ? 'text' : 'password';
            ev.currentTarget.textContent = showEmbedKey ? '隐藏' : '显示';
        });
        embSec.querySelector('#wc-save-embed-profile')?.addEventListener('click', async () => {
            await collectEmbedForm();
            showToast('向量接口已保存', 'ok');
            renderApi(container);
        });
        embSec.querySelector('#wc-embed-fetch-models')?.addEventListener('click', async () => {
            const saved = await collectEmbedForm();
            if (!saved) return;
            if (!saved.baseUrl) { showToast('请先填写向量 API Base URL', 'danger'); return; }
            try {
                const list = await fetchModels({
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                await app.settingsStore.update((draft) => {
                    const target = draft.api.profiles.find((p) => p.id === embedProfile.id);
                    if (target) target.cachedModels = list;
                    return draft;
                });
                showToast(`已拉取 ${list.length} 个模型`, 'ok');
                renderApi(container);
            } catch (err) {
                embedTestStatus = { tone: 'danger', text: `拉取失败：${err.message}` };
                renderApi(container);
            }
        });
        embSec.querySelector('#wc-embed-test-conn')?.addEventListener('click', async () => {
            const saved = await collectEmbedForm();
            if (!saved) return;
            if (!saved.baseUrl || !saved?.model) { showToast('请先填写 Base URL 和向量模型 ID', 'danger'); return; }
            embedTestStatus = null;
            try {
                const res = await testEmbeddingConnection({
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    model: saved.model,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                const okText = `向量接口连通成功 · ${res.latencyMs}ms · ${res.dim} 维`;
                embedTestStatus = { tone: 'ok', text: okText };
                showToast(okText, 'ok');
                renderApi(container);
            } catch (err) {
                embedTestStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(`连接失败：${err.message}`, 'danger');
                renderApi(container);
            }
        });
        embSec.querySelector('#wc-embed-model-filter')?.addEventListener('input', (e) => {
            embedModelFilter = e.target.value;
            const picker = embSec.querySelector('#wc-embed-model-picker');
            if (!picker) return;
            const kw = embedModelFilter.trim().toLowerCase();
            const list = kw ? embedCachedModels.filter((m) => m.toLowerCase().includes(kw)) : embedCachedModels;
            picker.innerHTML = `<option value="">选择模型 (${list.length})</option>` +
                list.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
        });
        embSec.querySelector('#wc-embed-model-picker')?.addEventListener('change', (e) => {
            if (e.target.value) embSec.querySelector('#wc-embed-model').value = e.target.value;
        });
        embSec.querySelector('#wc-bind-embedding')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.activeProfiles.embedding', e.target.value);
            showToast(e.target.value ? '已启用外接向量模型' : '已停用外接向量模型');
            renderApi(container);
        });
        embSec.querySelector('#wc-sync-embeddings-btn')?.addEventListener('click', async () => {
            if (!headCommit || !app.embeddingIndex) return;
            const btn = embSec.querySelector('#wc-sync-embeddings-btn');
            btn.disabled = true;
            btn.textContent = '同步中…';
            try {
                // 同步会清理缺失页面的索引，不能把读取失败当作空库。
                if (wikiTreePaths.some(path => typeof headWikiFiles[path] !== 'string')) {
                    throw new Error('百科页面读取不完整，请重新加载后再试');
                }
                const res = await app.embeddingIndex.syncVaultEmbeddings({
                    vaultId: headCommit.vaultId,
                    filesMap: headWikiFiles,
                    treeHashes: headCommit.tree,
                    onProgress: ({ computed, totalPending }) => {
                        btn.textContent = `同步中 ${computed}/${totalPending}…`;
                    }
                });
                showToast(`同步完成：新增/更新 ${res.computed} 页，跳过 ${res.skipped} 页`, 'ok');
                renderApi(container);
            } catch (err) {
                showToast(`同步失败：${err.message}`, 'danger');
                renderApi(container);
            }
        });
        container.appendChild(embSec);

        // ==================== 3. 可选增强 2：前台决策路由模型（LLM & 专化 Decisions 双协议） ====================
        const decSec = document.createElement('section');
        decSec.className = 'wc-section';
        const decBadge = boundDecProfile
            ? (boundDecProtocol === 'gemini_decisions'
                ? `专化决策 · ${boundDecProfile.model || 'gemini-decision-1'}`
                : `LLM · ${boundDecProfile.model || boundDecProfile.name}`)
            : '未绑定（默认关闭）';
        const curDecUrl = geminiDecProfile?.baseUrl || 'https://openrouter.ai/api/alpha/decisions';
        const curDecVendor = detectDecisionsVendor(curDecUrl, geminiDecProfile?.model || '');
        const curDecModel = geminiDecProfile?.model || (curDecVendor === 'openrouter' ? 'perplexity/pplx-decider-v1.3:free' : 'gemini-decision-1');
        const decModelList = decFetchedModels.length > 0
            ? decFetchedModels
            : (Array.isArray(geminiDecProfile?.cachedModels) ? geminiDecProfile.cachedModels.map((id) => ({ id, name: id, isFree: String(id).endsWith(':free') })) : []);
        decSec.innerHTML = `
            <details class="wc-disclosure" id="wc-dec-details" ${openDecisionPanel ? 'open' : ''}>
                <summary>
                    <span>可选增强：前台决策路由模型（普通 LLM / 专化 Decisions 接口）</span>
                    <span class="wc-tag ${boundDecProfile ? 'wc-tag-ok' : ''}" style="margin-left:auto;">${esc(decBadge)}</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-segmented" role="group" aria-label="决策路由协议类型">
                        <button type="button" class="wc-seg-btn" data-dec-proto="llm" aria-pressed="${decisionUiTab === 'llm'}">普通对话 LLM（OpenAI 兼容）</button>
                        <button type="button" class="wc-seg-btn" data-dec-proto="gemini_decisions" aria-pressed="${decisionUiTab === 'gemini_decisions'}">专化决策接口（OpenRouter 免费 / Google）</button>
                    </div>
                    ${decisionUiTab === 'llm' ? `
                        <div class="wc-muted" style="font-size:12px;">直接选用上方已配好的轻量快模型（如 gemini-3.5-flash-lite / deepseek-chat），负责识别暗喻并改写检索词回喂本地引擎。</div>
                        <label class="wc-field">
                            <span class="wc-label">绑定对话接口作为决策路由</span>
                            <select class="wc-select" id="wc-bind-decision-llm">
                                <option value="" ${!boundDecProfile || boundDecProtocol !== 'openai_chat' ? 'selected' : ''}>不绑定（停用）</option>
                                ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.decision === p.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
                            </select>
                        </label>
                    ` : `
                        <div class="wc-muted" style="font-size:12px;">原生调用专化 Decisions 协议（0 输出 token，并行返回相关性概率，零 JSON 幻觉）。自动适配 OpenRouter（state + Bearer）、Google AI Studio（input + x-goog-api-key）与 TypeSafe/OpenJev（/v1/systemone）。</div>
                        <div class="wc-row" style="gap:6px;flex-wrap:wrap;">
                            <span class="wc-muted" style="font-size:12px;">快捷预设：</span>
                            <button type="button" class="wc-btn wc-btn-sm ${curDecVendor === 'openrouter' ? 'wc-btn-primary' : ''}" data-dec-preset="openrouter">OpenRouter 免费决策</button>
                            <button type="button" class="wc-btn wc-btn-sm ${curDecVendor === 'google' ? 'wc-btn-primary' : ''}" data-dec-preset="google">Google AI Studio</button>
                            <button type="button" class="wc-btn wc-btn-sm ${curDecVendor === 'systemone' ? 'wc-btn-primary' : ''}" data-dec-preset="systemone">TypeSafe / OpenJev</button>
                        </div>
                        <div class="wc-grid-2">
                            <label class="wc-field">
                                <span class="wc-label">Decisions 接口地址</span>
                                <input class="wc-input" id="wc-dec-url" type="url" value="${esc(curDecUrl)}" placeholder="https://openrouter.ai/api/alpha/decisions" />
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">API Key（OpenRouter / Gemini / 自定义）</span>
                                <div class="wc-row-nowrap">
                                    <input class="wc-input wc-grow" id="wc-dec-key" type="${showDecKey ? 'text' : 'password'}" value="${esc(currentDecKey)}" placeholder="${curDecVendor === 'google' ? 'AIza...' : 'sk-or-v1-...'}" autocomplete="off" />
                                    <button type="button" class="wc-btn wc-btn-sm" id="wc-toggle-dec-key">${showDecKey ? '隐藏' : '显示'}</button>
                                </div>
                            </label>
                        </div>
                        <div class="wc-field">
                            <span class="wc-label">专化决策模型 ID（OpenRouter 可点右侧直接抓取免费决策模型）</span>
                            <div class="wc-row">
                                <input class="wc-input wc-grow" id="wc-dec-model" value="${esc(curDecModel)}" placeholder="perplexity/pplx-decider-v1.3:free" />
                                <button type="button" class="wc-btn" id="wc-dec-fetch-models">拉取决策模型</button>
                                <button type="button" class="wc-btn" id="wc-dec-test-conn">测试连通</button>
                                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-dec-gemini">保存并绑定为决策路由</button>
                                ${boundDecProtocol === 'gemini_decisions' ? '<button type="button" class="wc-btn" id="wc-unbind-dec">解除绑定</button>' : ''}
                            </div>
                        </div>
                        ${decModelList.length > 0 ? `
                            <label class="wc-field">
                                <span class="wc-label">从已拉取的决策模型中选择（共 ${decModelList.length} 个，免费模型已置顶）</span>
                                <select class="wc-select" id="wc-dec-model-select">
                                    <option value="">-- 点击选用模型 --</option>
                                    ${decModelList.map((m) => `<option value="${esc(m.id)}" ${m.id === curDecModel ? 'selected' : ''}>${m.isFree ? '[免费] ' : ''}${esc(m.id)}${m.contextLength ? ` (${Math.round(m.contextLength / 1024)}K)` : ''}</option>`).join('')}
                                </select>
                            </label>
                        ` : ''}
                        ${decTestStatus ? `
                            <div class="wc-banner" data-tone="${esc(decTestStatus.tone)}">
                                <span>${esc(decTestStatus.text)}</span>
                            </div>
                        ` : ''}
                    `}
                    <div class="wc-muted" style="font-size:12px;">绑定完成后，前往「注入透视」页将决策模型切到「智能按需」或「始终开启」即可生效。</div>
                </div>
            </details>
        `;
        decSec.querySelector('#wc-dec-details').addEventListener('toggle', (e) => {
            openDecisionPanel = e.target.open;
        });
        decSec.querySelectorAll('[data-dec-proto]').forEach((btn) => {
            btn.addEventListener('click', () => {
                decisionUiTab = btn.dataset.decProto;
                openDecisionPanel = true;
                renderApi(container);
            });
        });
        decSec.querySelector('#wc-bind-decision-llm')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.activeProfiles.decision', e.target.value);
            showToast(e.target.value ? '已绑定对话 LLM 作为决策路由' : '已解除决策路由绑定');
            renderApi(container);
        });
        decSec.querySelector('#wc-toggle-dec-key')?.addEventListener('click', (ev) => {
            showDecKey = !showDecKey;
            const input = decSec.querySelector('#wc-dec-key');
            if (input) input.type = showDecKey ? 'text' : 'password';
            ev.currentTarget.textContent = showDecKey ? '隐藏' : '显示';
        });

        const saveGeminiDecProfile = async (bindNow = true, overrides = null) => {
            const rawUrl = overrides?.baseUrl ?? decSec.querySelector('#wc-dec-url')?.value?.trim() ?? '';
            const rawModel = overrides?.model ?? decSec.querySelector('#wc-dec-model')?.value?.trim() ?? '';
            const vendor = detectDecisionsVendor(rawUrl, rawModel);
            const baseUrl = normalizeGeminiDecisionsUrl(rawUrl, { vendor });
            const key = overrides?.key !== undefined ? overrides.key : (decSec.querySelector('#wc-dec-key')?.value?.trim() ?? '');
            const defaultModel = vendor === 'openrouter'
                ? 'perplexity/pplx-decider-v1.3:free'
                : (vendor === 'systemone' ? 'jev-latest' : 'gemini-decision-1');
            const model = rawModel || defaultModel;
            const profileName = vendor === 'openrouter'
                ? 'OpenRouter 专化决策'
                : (vendor === 'systemone' ? 'SystemOne 专化决策' : 'Gemini Decisions 专化');
            let targetId = geminiDecProfile?.id || generateId('dec');
            const cachedModels = decFetchedModels.length > 0
                ? decFetchedModels.map((m) => m.id)
                : (geminiDecProfile?.cachedModels || []);
            await app.settingsStore.update((draft) => {
                const existing = draft.api.profiles.find((p) => p.id === targetId);
                const payload = { kind: 'decision', protocol: 'gemini_decisions', name: profileName, baseUrl, model, cachedModels, timeoutMs: 4500 };
                if (existing) {
                    Object.assign(existing, payload);
                } else {
                    draft.api.profiles.push({ id: targetId, ...payload });
                }
                if (bindNow) draft.api.activeProfiles.decision = targetId;
                return draft;
            });
            await app.settingsStore.setApiKey(targetId, key);
            return { targetId, baseUrl, key, model, vendor };
        };

        decSec.querySelectorAll('[data-dec-preset]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const preset = btn.dataset.decPreset;
                const urlInput = decSec.querySelector('#wc-dec-url');
                const modelInput = decSec.querySelector('#wc-dec-model');
                if (preset === 'openrouter') {
                    if (urlInput) urlInput.value = 'https://openrouter.ai/api/alpha/decisions';
                    if (modelInput) modelInput.value = 'perplexity/pplx-decider-v1.3:free';
                } else if (preset === 'google') {
                    if (urlInput) urlInput.value = 'https://generativelanguage.googleapis.com/v1beta/decisions';
                    if (modelInput) modelInput.value = 'gemini-decision-1';
                } else if (preset === 'systemone') {
                    if (urlInput) urlInput.value = 'https://api.typesafe.ai/v1/systemone';
                    if (modelInput) modelInput.value = 'jev-latest';
                }
                decFetchedModels = [];
                decTestStatus = null;
                await saveGeminiDecProfile(false);
                renderApi(container);
            });
        });

        decSec.querySelector('#wc-dec-model-select')?.addEventListener('change', (e) => {
            const val = e.target.value;
            const input = decSec.querySelector('#wc-dec-model');
            if (val && input) input.value = val;
        });

        decSec.querySelector('#wc-dec-fetch-models')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            const saved = await saveGeminiDecProfile(false);
            btn.disabled = true;
            const prevText = btn.textContent;
            btn.textContent = '拉取中…';
            try {
                const list = await fetchDecisionModels({
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                decFetchedModels = list;
                await saveGeminiDecProfile(false);
                const freeCount = list.filter((m) => m.isFree).length;
                showToast(`已拉取 ${list.length} 个决策模型${freeCount > 0 ? `（含 ${freeCount} 个免费模型已置顶）` : ''}`, 'ok');
                renderApi(container);
            } catch (err) {
                showToast(`拉取决策模型失败：${err.message}`, 'danger');
                btn.disabled = false;
                btn.textContent = prevText;
            }
        });

        decSec.querySelector('#wc-save-dec-gemini')?.addEventListener('click', async () => {
            const saved = await saveGeminiDecProfile(true);
            showToast(`已保存并绑定专化决策接口（${saved.model}）`, 'ok');
            renderApi(container);
        });
        decSec.querySelector('#wc-unbind-dec')?.addEventListener('click', async () => {
            await app.settingsStore.setPath('api.activeProfiles.decision', '');
            showToast('已解除决策路由绑定');
            renderApi(container);
        });
        decSec.querySelector('#wc-dec-test-conn')?.addEventListener('click', async () => {
            const saved = await saveGeminiDecProfile(false);
            if (!saved.key && (/googleapis\.com/i.test(saved.baseUrl) || /openrouter\.ai/i.test(saved.baseUrl))) {
                showToast('请先填写对应平台的 API Key', 'danger');
                return;
            }
            decTestStatus = null;
            try {
                const res = await testGeminiDecisionsConnection({
                    baseUrl: saved.baseUrl,
                    apiKey: saved.key,
                    model: saved.model,
                    useStProxy: app.settingsStore.get().api.useStProxy,
                    fetchImpl: app.fetchImpl
                });
                const okText = `专化决策连通成功（${res.vendor}）· ${res.latencyMs}ms · noul=${res.probability.toFixed(2)}（0 输出 token）`;
                decTestStatus = { tone: 'ok', text: okText };
                showToast(okText, 'ok');
                renderApi(container);
            } catch (err) {
                decTestStatus = { tone: 'danger', text: `连接失败：${err.message}` };
                showToast(`连接失败：${err.message}`, 'danger');
                renderApi(container);
            }
        });
        container.appendChild(decSec);

        // ==================== 4. 全局连接方式、任务分工与配置备份（不再与卡片 1 跨区耦合） ====================
        const advSec = document.createElement('section');
        advSec.className = 'wc-section';
        advSec.id = 'wc-api-advanced-sec';
        advSec.innerHTML = `
            <details class="wc-disclosure" id="wc-api-adv-details" ${openAdvancedPanel ? 'open' : ''}>
                <summary>
                    <span>全局连接方式、任务分工与配置备份</span>
                    <span class="wc-tag" style="margin-left:auto;">${esc(connModeLabel)} · ${chatProfiles.length} 个对话接口</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-field">
                        <span class="wc-label">副模型连接方式</span>
                        <div class="wc-segmented" role="group" aria-label="API 连接模式">
                            <button type="button" class="wc-seg-btn" data-cmode="direct" aria-pressed="${settings.api.connectionMode === 'direct'}">自定义直连</button>
                            <button type="button" class="wc-seg-btn" data-cmode="st_profile" aria-pressed="${settings.api.connectionMode === 'st_profile'}">酒馆 Profile</button>
                            <button type="button" class="wc-seg-btn" data-cmode="st_main" aria-pressed="${settings.api.connectionMode === 'st_main'}">酒馆主 API</button>
                        </div>
                    </div>
                    ${settings.api.connectionMode === 'st_profile' ? `
                        <label class="wc-field">
                            <span class="wc-label">酒馆 Connection Profile ID</span>
                            <input class="wc-input" id="wc-st-profile-id" value="${esc(settings.api.stProfileId || '')}" placeholder="输入酒馆 Connection Manager Profile 名称或 ID" />
                        </label>
                    ` : ''}
                    <label class="wc-check-row">
                        <input type="checkbox" id="wc-st-proxy" ${settings.api.useStProxy ? 'checked' : ''} />
                        <span>经酒馆后端 /proxy 转发请求（手机跨域报错时开启）</span>
                    </label>
                    ${chatProfiles.length > 0 ? `
                        <hr style="border:none;border-top:1px solid var(--wc-border);margin:6px 0;" />
                        <div class="wc-grid-2">
                            <label class="wc-field">
                                <span class="wc-label">日常结构化抽取绑定</span>
                                <select class="wc-select" id="wc-bind-extract">
                                    ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.extract === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                                </select>
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">画像刷新与结卷归档绑定</span>
                                <select class="wc-select" id="wc-bind-polish">
                                    ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${activeProfiles.polish === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                                </select>
                            </label>
                        </div>
                    ` : ''}
                    <hr style="border:none;border-top:1px solid var(--wc-border);margin:6px 0;" />
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-export-cfg">导出脱敏配置 JSON（不含密钥）</button>
                        <label class="wc-btn wc-btn-sm" style="cursor:pointer;">
                            导入配置 JSON
                            <input type="file" id="wc-import-cfg" accept="application/json" style="display:none;" />
                        </label>
                    </div>
                </div>
            </details>
        `;
        advSec.querySelector('#wc-api-adv-details').addEventListener('toggle', (e) => {
            openAdvancedPanel = e.target.open;
        });
        advSec.querySelectorAll('[data-cmode]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                await app.settingsStore.setPath('api.connectionMode', btn.dataset.cmode);
                app.syncStatus();
                renderApi(container);
            });
        });
        advSec.querySelector('#wc-st-profile-id')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('api.stProfileId', e.target.value.trim());
            showToast('已保存酒馆 Profile');
        });
        advSec.querySelector('#wc-st-proxy')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('api.useStProxy', e.target.checked);
        });
        advSec.querySelector('#wc-bind-extract')?.addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.extract', e.target.value));
        advSec.querySelector('#wc-bind-polish')?.addEventListener('change', (e) => app.settingsStore.setPath('api.activeProfiles.polish', e.target.value));
        advSec.querySelector('#wc-export-cfg')?.addEventListener('click', () => {
            const jsonText = app.settingsStore.exportSanitizedConfig();
            const blob = new Blob([jsonText], { type: 'application/json' });
            triggerDownload(blob, `st-wikicore-config-${new Date().toISOString().slice(0, 10)}.json`);
            showToast('已导出脱敏配置文件');
        });
        advSec.querySelector('#wc-import-cfg')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            try {
                await app.settingsStore.importSanitizedConfig(await file.text());
                showToast('配置导入成功', 'ok');
                renderApi(container);
            } catch (err) {
                showToast(`导入失败：${err.message}`, 'danger');
            }
        });
        container.appendChild(advSec);

        // ==================== 5. 最近请求诊断（默认折叠，内存保留最近 5 条脱敏元数据） ====================
        const diagSec = document.createElement('section');
        diagSec.className = 'wc-section';
        diagSec.id = 'wc-api-diag-sec';
        function renderDiagnostics() {
            const diagEntries = getRecentRequestDiagnostics();
            const diagRowsHtml = diagEntries.length === 0
                ? '<div class="wc-muted" style="font-size:12.5px;">暂无请求记录。点击上方「测试直连」或执行一次记忆整理后，点「刷新」即可查看最近 5 次调用的脱敏元数据。</div>'
                : `<div class="wc-diag-list">${diagEntries.map((item, idx) => {
                    const statusTone = item.errorSummary
                        ? (item.httpStatus === 429 ? 'wc-tag-warn' : 'wc-tag-danger')
                        : (item.outcome === 'ok' ? 'wc-tag-ok' : '');
                    const shortTime = String(item.ts || '').replace('T', ' ').slice(0, 19);
                    return `
                        <div class="wc-diag-item">
                            <div class="wc-row" style="justify-content:space-between;gap:6px;">
                                <strong class="wc-mono" style="font-size:12px;">#${item.requestId || idx + 1} ${item.taskSource === 'stage' ? '阶段 ' : ''}${esc(item.taskType || 'chat')} · ${esc(shortTime)}</strong>
                                <span class="wc-tag ${statusTone}">${esc(formatAttemptLabel(item))}</span>
                            </div>
                            <div class="wc-muted wc-mono" style="font-size:11.5px;word-break:break-word;">
                                第 ${item.attempt} 次发送 · 失败重试 ${item.retry}/${item.maxRetries} · 单次时限 ${item.timeoutMs}ms · 本轮累计 ${item.totalElapsedMs}ms<br>
                                接口 ${esc(item.profileName || '-')} · 模型 ${esc(item.model || '-')} · response_format=${item.sentResponseFormat ? '已发' : '未发'} · tools=${item.sentTools ? '已发' : '未发'} · Wiki 合入预设=${item.presetApplied ? `已应用(${item.presetEntryCount}条)` : '未应用'} · finish=${esc(item.finishReason || '-')}
                            </div>
                            ${item.errorSummary ? `<div class="wc-diag-err">${esc(item.errorSummary)}</div>` : ''}
                        </div>
                    `;
                }).join('')}</div>`;
            diagSec.innerHTML = `
                <details class="wc-disclosure wc-diag-card" id="wc-diag-details" ${openDiagPanel ? 'open' : ''}>
                    <summary>
                        <span>最近请求诊断（仅内存脱敏元数据）</span>
                        <span class="wc-tag" style="margin-left:auto;">${diagEntries.length ? `最近 ${diagEntries.length} 条` : '暂无记录'}</span>
                    </summary>
                    <div class="wc-disclosure-body">
                        <div class="wc-row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                            <span class="wc-muted" style="font-size:12px;">仅保留最近 5 次对话尝试。同一编号的累计耗时含重试等待。预设仅统计 Wiki 合入的条目，参数按交给通道时记录。</span>
                            <div class="wc-row" style="gap:6px;">
                                <button type="button" class="wc-btn wc-btn-sm" id="wc-diag-refresh-btn">刷新</button>
                                <button type="button" class="wc-btn wc-btn-sm" id="wc-diag-copy-btn" ${diagEntries.length === 0 ? 'disabled' : ''}>一键复制脱敏诊断</button>
                                <button type="button" class="wc-btn wc-btn-sm" id="wc-diag-clear-btn" ${diagEntries.length === 0 ? 'disabled' : ''}>清空</button>
                            </div>
                        </div>
                        ${diagRowsHtml}
                    </div>
                </details>
            `;
            diagSec.querySelector('#wc-diag-details')?.addEventListener('toggle', (e) => {
                openDiagPanel = e.target.open;
            });
            diagSec.querySelector('#wc-diag-refresh-btn')?.addEventListener('click', () => {
                openDiagPanel = true;
                renderDiagnostics();
            });
            diagSec.querySelector('#wc-diag-clear-btn')?.addEventListener('click', () => {
                clearRequestDiagnostics();
                openDiagPanel = true;
                showToast('已清空内存中的请求诊断');
                renderDiagnostics();
            });
            diagSec.querySelector('#wc-diag-copy-btn')?.addEventListener('click', async () => {
                const text = formatDiagnosticsForCopy(getRecentRequestDiagnostics());
                try {
                    if (navigator?.clipboard?.writeText) {
                        await navigator.clipboard.writeText(text);
                    } else {
                        const ta = document.createElement('textarea');
                        ta.value = text;
                        ta.style.position = 'fixed';
                        ta.style.opacity = '0';
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand('copy');
                        ta.remove();
                    }
                    showToast('已复制脱敏诊断信息', 'ok');
                } catch (err) {
                    showToast(`复制失败：${err.message}`, 'danger');
                }
            });
        }
        renderDiagnostics();
        container.appendChild(diagSec);
    };
}
