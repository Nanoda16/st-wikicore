import { createDrafts } from './drafts.js';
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
    const next = item.action === 'cancelled' || item.outcome === 'cancelled' ? ' · 已取消'
        : item.action === 'downgrade' ? ' · 协议降级'
        : item.action === 'retry' ? ` · 计划等待 ${item.delayMs}ms 重试` : '';
    return `${path} · ${status} · 本次 ${item.elapsedMs}ms${next}`;
}

export function modelsAtUrl(profile, cached, url) {
    if (cached?.url === url) return cached.list;
    return profile?.baseUrl === url ? (profile.cachedModels || []) : [];
}

export function createApiTab(app) {
    let selectedChatId = '';
    let selectedEmbedId = '';
    let showChatKey = false;
    let showEmbedKey = false;
    let showDecKey = false;
    let openChatAdvanced = false;
    let openEmbedPanel = false;
    let openDecisionPanel = false;
    let openAdvancedPanel = false;
    let openDiagPanel = false;
    let chatFormDirty = false;
    let chatSaveNotice = '';
    let decisionUiTab = ''; // '' 自动跟随当前绑定 | 'llm' | 'gemini_decisions'
    const newDecisionId = generateId('dec');

    const drafts = createDrafts();
    const pending = new Map();
    const modelLists = new Map();
    const unsaved = new Map();
    let renderId = 0;
    return async function renderApi(container) {
        const generation = ++renderId;
        for (const controller of pending.values()) controller.abort();
        pending.clear();

        // 表单只提供请求参数。探测不保存配置，也不重绘其他卡片。
        function bindRequest(section, selector, read, request, describe) {
            const button = section.querySelector(selector);
            if (!button) return;
            const label = button.textContent;
            const result = section.querySelector('[data-request-result]');
            const fetching = request === fetchModels || request === fetchDecisionModels;
            const report = (text, tone) => {
                result.textContent = text;
                result.dataset.tone = tone;
                result.hidden = !text;
            };
            button.addEventListener('click', async () => {
                const previous = pending.get(section);
                if (previous) {
                    previous.abort();
                    if (previous.button === button) return;
                }
                const controller = new AbortController();
                controller.button = button;
                pending.set(section, controller);
                const { signal } = controller;
                button.textContent = '取消' + label;
                report('', 'ok');
                try {
                    const form = read();
                    if (!form) return;
                    if (!form.baseUrl) throw new Error('请先填写 API 地址');
                    if (!fetching && !form.model) throw new Error('请先选择或填写模型 ID');
                    if (request === testGeminiDecisionsConnection && !form.key && /googleapis\.com|openrouter\.ai/i.test(form.baseUrl)) {
                        throw new Error('请先填写对应平台的 API Key');
                    }
                    const data = await request({
                        baseUrl: form.baseUrl, apiKey: form.key, model: form.model,
                        useStProxy: app.settingsStore.get().api.useStProxy, fetchImpl: app.fetchImpl,
                        signal, timeoutMs: form.timeoutMs, profileName: form.name
                    });
                    if (signal.aborted || !button.isConnected) return;
                    if (fetching) {
                        modelLists.set(form.id, { url: form.baseUrl, list: data });
                        refreshModels.get(section)();
                        report('已拉取 ' + data.length + ' 个模型', 'ok');
                    } else {
                        report(describe(data), data.jsonValid === false ? 'warn' : 'ok');
                    }
                } catch (err) {
                    if (!signal.aborted) {
                        const hint = err.message === 'Failed to fetch' ? '，请检查地址、跨域设置或酒馆代理' : '';
                        report((fetching ? '拉取失败：' : '连接失败：') + err.message + hint, 'danger');
                    }
                } finally {
                    if (pending.get(section) === controller) {
                        pending.delete(section);
                        if (signal.aborted) report('请求已取消', 'warn');
                    }
                    button.textContent = label;
                }
            });
        }

        function bindFields(section, id, prefix) {
            const fields = [...section.querySelectorAll('input[id^="wc-' + prefix + '-"]:not([type="search"])')];
            const handles = fields.map(field => drafts.bind(field, id + ':' + field.id));
            const banner = section.querySelector('[data-request-result]');
            for (const field of fields) field.addEventListener('input', () => {
                pending.get(section)?.abort();
                if (banner) banner.hidden = true;
            });
            return handles;
        }

        // 表单恢复草稿之后，再按当前地址读取模型。拉取、筛选和切页共用同一入口。
        const refreshModels = new Map();
        function modelsFor(id, baseUrl) {
            return modelsAtUrl(allProfiles.find(p => p.id === id), modelLists.get(id), baseUrl);
        }

        function bindModelPicker(section, prefix, id, readUrl) {
            const picker = section.querySelector('[data-model-picker]');
            if (!picker) return;
            const url = section.querySelector('#wc-' + prefix + '-url');
            const model = section.querySelector('#wc-' + prefix + '-model');
            const filter = section.querySelector('input[type="search"]');
            function refresh() {
                const list = modelsFor(id, readUrl ? readUrl() : url.value.trim());
                const keyword = filter?.value.trim().toLowerCase() || '';
                const options = [];
                for (const item of list) {
                    const value = item.id || item;
                    if (!value.toLowerCase().includes(keyword)) continue;
                    const free = item.isFree || value.endsWith(':free');
                    const context = item.contextLength ? ' (' + Math.round(item.contextLength / 1024) + 'K)' : '';
                    options.push(new Option((free ? '[免费] ' : '') + value + context, value, false, value === model.value));
                }
                picker.replaceChildren(new Option('选择模型 (' + options.length + ')', ''), ...options);
                picker.parentElement.hidden = !list.length;
            }
            filter?.addEventListener('input', refresh);
            picker.addEventListener('change', () => {
                if (!picker.value) return;
                model.value = picker.value;
                model.dispatchEvent(new Event('input'));
            });
            model.addEventListener('input', () => { picker.value = model.value; });
            const reset = () => {
                if (filter) filter.value = '';
                refresh();
            };
            url.addEventListener('input', reset);
            refreshModels.set(section, reset);
            refresh();
        }

        const settings = app.settingsStore.get();
        const allProfiles = [...settings.api.profiles, ...unsaved.values()];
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
        const geminiDecProfile = decisionOnlyProfiles.find(p => p.id === activeProfiles.decision) || decisionOnlyProfiles[0] || null;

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

        if (generation !== renderId) return;
        container.innerHTML = '';

        // ==================== 1. 首屏主区：主力副模型接口（选接口 -> 改内容 -> 改高级参数 -> 保存同卡闭环） ====================
        const mainSec = document.createElement('section');
        mainSec.className = 'wc-section';
        const taskName = task => app.settingsStore.getProfileForTask(task)?.name || '未配置';
        mainSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">主力副模型接口（整理记忆用）</h3>
                <span class="wc-tag" data-chat-model-badge></span>
            </div>
            <div class="wc-row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <div class="wc-row" style="gap:6px;flex:1;min-width:200px;">
                    <span class="wc-label" style="margin:0;white-space:nowrap;">编辑接口</span>
                    <select class="wc-select wc-grow" id="wc-chat-profile-select" aria-label="选择要编辑的对话接口">
                        ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === chatProfile?.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`).join('')}
                    </select>
                </div>
                <div class="wc-row" style="gap:6px;">
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-new-chat-profile-btn">新建接口</button>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-del-chat-profile-btn" ${chatProfiles.length <= 1 ? 'disabled' : ''}>删除</button>
                </div>
            </div>
            <div class="wc-muted" id="wc-active-tasks">抽取：${esc(taskName('extract'))} · 画像、结卷与时间线：${esc(taskName('polish'))}。选择仅切换编辑对象，测试不会保存。可在下方「任务分工」分别绑定。</div>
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
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-save-chat-profile">仅保存</button>
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-use-chat-profile">保存并用于抽取和画像归档</button>
                    </div>
                </div>
                <div class="wc-banner" data-request-result id="wc-chat-conn-result" role="status" hidden></div>

                    <div class="wc-row" style="margin-top:4px;" hidden>
                        <input class="wc-input wc-grow" id="wc-chat-model-filter" type="search" placeholder="筛选已拉取的模型…" />
                        <select class="wc-select wc-grow" data-model-picker id="wc-chat-model-picker" aria-label="从拉取结果中选择对话模型">
                        </select>
                    </div>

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
                <div class="wc-muted">直连每次等待至响应体接收完成。重试 2 次会额外等待最多 2 轮，设为 0 可关闭失败重试。网关拒绝格式或工具参数时仍可能降级重发一次。测试直连只发一次。</div>
                <label class="wc-check-row">
                    <input id="wc-chat-disable-response-format-json" type="checkbox" ${chatProfile.disableResponseFormatJson ? 'checked' : ''} />
                    <span>关闭强制 <code>response_format: json_object</code></span>
                </label>
                <div class="wc-muted">勾选并保存后生效。仍通过提示词与 <code>&lt;wikicore_json&gt;</code> 协议返回 JSON，兼容不支持该参数的网关及拦截 <code>fetch</code> 的酒馆扩展。</div>
                <div class="wc-save-hint" id="wc-chat-save-hint" data-state="${chatFormDirty ? 'dirty' : (chatSaveNotice ? 'saved' : 'idle')}" aria-live="polite">
                    ${chatFormDirty ? '有未保存更改。保留当前绑定请点「仅保存」，切换接口请点「保存并用于抽取和画像归档」' : (chatSaveNotice ? esc(chatSaveNotice) : '「仅保存」保留当前绑定。要切换接口，请选择「保存并用于抽取和画像归档」')}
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

        async function saveForm(form, fields, activate) {
            if (!form) return;
            const { id, key, ...values } = form;
            if (!values.baseUrl || !values.model) {
                showToast('请先填写接口地址和模型 ID', 'warn');
                return;
            }
            values.cachedModels = modelsFor(id, values.baseUrl);
            try {
                await app.settingsStore.saveApiProfile({ ...unsaved.get(id), id, key, ...values },
                    activate ? ['extract', 'polish'] : []);
            } catch (err) {
                showToast('保存失败：' + err.message, 'danger');
                return;
            }
            unsaved.delete(id);
            fields.forEach(f => f.clear());
            if (id === chatProfile?.id) {
                chatFormDirty = false;
                chatSaveNotice = activate ? '已绑定抽取和画像归档' : '已保存，任务绑定未变';
            }
            app.syncStatus();
            showToast(activate ? '已保存并绑定抽取、画像、结卷和时间线' : '配置已保存，任务绑定未变', 'ok');
            renderApi(container);
        }

        const collectChatForm = () => {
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
            return { id: chatProfile.id, name, baseUrl, key, model, temperature, maxTokens, timeoutMs, retries, concurrency, disableResponseFormatJson };
        };

        const markChatDirty = () => {
            if (!chatProfile) return;
            chatFormDirty = true;
            chatSaveNotice = '';
            const hint = mainSec.querySelector('#wc-chat-save-hint');
            if (hint) {
                hint.dataset.state = 'dirty';
                hint.textContent = '有未保存更改。保留当前绑定请点「仅保存」，切换接口请点「保存并用于抽取和画像归档」';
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
            chatFormDirty = false;
            chatSaveNotice = '';
            renderApi(container);
        });
        mainSec.querySelector('#wc-new-chat-profile-btn')?.addEventListener('click', async () => {
            const newId = generateId('prof');
            const cnt = chatProfiles.length;
            unsaved.set(newId, {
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
            selectedChatId = newId;
            chatFormDirty = false;
            chatSaveNotice = '';
            showToast('新接口尚未启用，填写后可保存并绑定任务');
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
            unsaved.delete(chatProfile.id);
            modelLists.delete(chatProfile.id);
            chatFields.forEach(f => f.clear());
            await app.settingsStore.deleteApiKey(chatProfile.id);
            selectedChatId = '';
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
        const chatFields = bindFields(mainSec, chatProfile?.id, 'chat');
        const modelInput = mainSec.querySelector('#wc-chat-model');
        const modelBadge = mainSec.querySelector('[data-chat-model-badge]');
        const updateModelBadge = () => {
            const model = modelInput?.value.trim();
            modelBadge.textContent = model || '待填写模型';
            modelBadge.classList.toggle('wc-tag-ok', Boolean(model));
        };
        modelInput?.addEventListener('input', updateModelBadge);
        updateModelBadge();
        if (unsaved.has(chatProfile?.id) || chatFields.some(f => f.restored)) markChatDirty();
        mainSec.querySelector('#wc-save-chat-profile')?.addEventListener('click', () =>
            saveForm(collectChatForm(), chatFields, false));
        mainSec.querySelector('#wc-use-chat-profile')?.addEventListener('click', () => saveForm(collectChatForm(), chatFields, true));
        bindRequest(mainSec, '#wc-chat-fetch-models', collectChatForm, fetchModels);
        bindRequest(mainSec, '#wc-chat-test-conn', collectChatForm, testConnection, res => '连通成功 · ' + res.latencyMs + 'ms · ' + res.modelUsed + (res.jsonValid ? ' · JSON 正常' : ' · 返回非纯 JSON'));
        bindModelPicker(mainSec, 'chat', chatProfile?.id);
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
                        <div class="wc-banner" data-request-result id="wc-embed-conn-result" role="status" hidden></div>

                            <div class="wc-row" hidden>
                                <input class="wc-input wc-grow" id="wc-embed-model-filter" type="search" placeholder="筛选向量模型…" />
                                <select class="wc-select wc-grow" data-model-picker id="wc-embed-model-picker" aria-label="选择向量模型">
                                </select>
                            </div>

                        <div class="wc-row" style="margin-top:6px;">
                            <label class="wc-field wc-grow">
                                <span class="wc-label">当前启用状态</span>
                                <select class="wc-select" id="wc-bind-embedding">
                                    <option value="" ${!activeProfiles.embedding ? 'selected' : ''}>停用（仅走本地 WASM）</option>
                                    ${embedProfiles.filter(p => !unsaved.has(p.id)).map((p) => `<option value="${esc(p.id)}" ${activeProfiles.embedding === p.id ? 'selected' : ''}>启用：${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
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

        const collectEmbedForm = () => {
            if (!embedProfile) return null;
            const baseUrl = embSec.querySelector('#wc-embed-url').value.trim();
            const key = embSec.querySelector('#wc-embed-key').value.trim();
            const model = embSec.querySelector('#wc-embed-model').value.trim();
            return { id: embedProfile.id, baseUrl, key, model, timeoutMs: embedProfile.timeoutMs || 30000 };
        };

        embSec.querySelector('#wc-embed-profile-select')?.addEventListener('change', (e) => {
            selectedEmbedId = e.target.value;
            renderApi(container);
        });
        embSec.querySelector('#wc-new-embed-profile-btn')?.addEventListener('click', async () => {
            const newId = generateId('emb');
            openEmbedPanel = true;
            const n = embedProfiles.length;
            unsaved.set(newId, {
                id: newId,
                kind: 'embedding',
                name: n === 0 ? '硅基流动向量' : `向量接口 ${n + 1}`,
                baseUrl: 'https://api.siliconflow.cn/v1',
                model: 'BAAI/bge-m3',
                cachedModels: [],
                timeoutMs: 30000
            });
            selectedEmbedId = newId;
            showToast('已新建草稿，保存后可在「当前启用状态」绑定');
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
            unsaved.delete(embedProfile.id);
            modelLists.delete(embedProfile.id);
            embedFields.forEach(f => f.clear());
            await app.settingsStore.deleteApiKey(embedProfile.id);
            selectedEmbedId = '';
            renderApi(container);
        });
        embSec.querySelector('#wc-toggle-embed-key')?.addEventListener('click', (ev) => {
            showEmbedKey = !showEmbedKey;
            const input = embSec.querySelector('#wc-embed-key');
            if (input) input.type = showEmbedKey ? 'text' : 'password';
            ev.currentTarget.textContent = showEmbedKey ? '隐藏' : '显示';
        });
        const embedFields = bindFields(embSec, embedProfile?.id, 'embed');

        embSec.querySelector('#wc-save-embed-profile')?.addEventListener('click', () =>
            saveForm(collectEmbedForm(), embedFields, false));

        bindRequest(embSec, '#wc-embed-fetch-models', collectEmbedForm, fetchModels);
        bindRequest(embSec, '#wc-embed-test-conn', collectEmbedForm, testEmbeddingConnection, res => '向量连通成功 · ' + res.latencyMs + 'ms · ' + res.dim + ' 维');
        bindModelPicker(embSec, 'embed', embedProfile?.id);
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
                                ${chatProfiles.filter(p => !unsaved.has(p.id)).map((p) => `<option value="${esc(p.id)}" ${activeProfiles.decision === p.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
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

                            <label class="wc-field" hidden>
                                <span class="wc-label">选择决策模型</span>
                                <select class="wc-select" data-model-picker id="wc-dec-model-select">
                                </select>
                            </label>
                        <div class="wc-banner" data-request-result id="wc-dec-conn-result" role="status" hidden></div>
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

        const targetId = geminiDecProfile?.id || newDecisionId;
        const decisionFields = bindFields(decSec, targetId, 'dec');
        const readDecision = () => {
            const rawUrl = decSec.querySelector('#wc-dec-url')?.value?.trim() ?? '';
            const rawModel = decSec.querySelector('#wc-dec-model')?.value?.trim() ?? '';
            const vendor = detectDecisionsVendor(rawUrl, rawModel);
            const baseUrl = normalizeGeminiDecisionsUrl(rawUrl, { vendor });
            const key = (decSec.querySelector('#wc-dec-key')?.value?.trim() ?? '');
            const defaultModel = vendor === 'openrouter'
                ? 'perplexity/pplx-decider-v1.3:free'
                : (vendor === 'systemone' ? 'jev-latest' : 'gemini-decision-1');
            const model = rawModel || defaultModel;
            const profileName = vendor === 'openrouter'
                ? 'OpenRouter 专化决策'
                : (vendor === 'systemone' ? 'SystemOne 专化决策' : 'Gemini Decisions 专化');
            return { id: targetId, baseUrl, model, key, profileName };
        };
        const saveGeminiDecProfile = async () => {
            const { baseUrl, model, key, profileName } = readDecision();
            await app.settingsStore.saveApiProfile({
                id: targetId, key, kind: 'decision', protocol: 'gemini_decisions',
                name: profileName, baseUrl, model, timeoutMs: 4500,
                cachedModels: modelsFor(targetId, baseUrl).map(m => m.id || m)
            }, ['decision']);
            decisionFields.forEach(f => f.clear());
            return { model };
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
                modelLists.delete(targetId);
                urlInput?.dispatchEvent(new Event('input'));
                modelInput?.dispatchEvent(new Event('input'));
            });
        });

        bindModelPicker(decSec, 'dec', targetId, () => readDecision().baseUrl);
        bindRequest(decSec, '#wc-dec-fetch-models', readDecision, fetchDecisionModels);
        bindRequest(decSec, '#wc-dec-test-conn', readDecision, testGeminiDecisionsConnection, res => '决策连通成功 · ' + res.vendor + ' · ' + res.latencyMs + 'ms');
        decSec.querySelector('#wc-save-dec-gemini')?.addEventListener('click', async () => {
            const saved = await saveGeminiDecProfile().catch(err => showToast('保存失败：' + err.message, 'danger'));
            if (!saved) return;
            showToast(`已保存并绑定专化决策接口（${saved.model}）`, 'ok');
            renderApi(container);
        });
        decSec.querySelector('#wc-unbind-dec')?.addEventListener('click', async () => {
            await app.settingsStore.setPath('api.activeProfiles.decision', '');
            showToast('已解除决策路由绑定');
            renderApi(container);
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
                                    ${chatProfiles.filter(p => !unsaved.has(p.id)).map((p) => `<option value="${esc(p.id)}" ${activeProfiles.extract === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                                </select>
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">画像刷新与结卷归档绑定</span>
                                <select class="wc-select" id="wc-bind-polish">
                                    <option value="" ${!activeProfiles.polish ? 'selected' : ''}>跟随抽取接口</option>
                                    ${chatProfiles.filter(p => !unsaved.has(p.id)).map((p) => `<option value="${esc(p.id)}" ${activeProfiles.polish === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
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
        advSec.querySelector('#wc-bind-extract')?.addEventListener('change', async e => { await app.settingsStore.setPath('api.activeProfiles.extract', e.target.value); renderApi(container); });
        advSec.querySelector('#wc-bind-polish')?.addEventListener('change', async e => { await app.settingsStore.setPath('api.activeProfiles.polish', e.target.value); renderApi(container); });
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
