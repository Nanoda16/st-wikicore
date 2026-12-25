// 页签：Wiki 维护助手（Agent）——完整对话式核查/修正工作台
// 布局：顶栏 1 行会话与权限控制 + 独立带边框对话消息窗（空态引导 + 气泡流 + 内联工具轨迹 + 实时工作气泡）+ 待确认卡片 + 贴底输入栏

import { classifyApiProfile } from '../config/defaults.js';
import { findOverlappingRawPaths } from '../engine/raw-slice.js';
import { commitVaultTransaction } from '../write-path/vault-transaction.js';
import { chatCompletionTurn, supportsNativeTools } from '../write-path/api-client.js';
import {
    createConflict, WikiAgentTools,
    runAgentTurn,
    createAgentSession,
    estimateAgentContext,
    compactAgentSession,
    extractRawFloorRange
} from '../agent/wiki-agent.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';

const PERMISSION_LABELS = {
    readonly: '只读核查',
    ask: '改前问我',
    auto: '自动落盘'
};

const QUICK_PROMPTS = [
    '检查目前哪些人物的人际关系或状态和最新剧情脱节，列出来给我看看',
    '核对某个角色页与对应楼层原文的差异，找出写错或漏记的地方',
    '列出当前 Wiki 里重复、碎片化或明显路人的词条，给出整理建议'
];

function summarizeToolArgs(callJson) {
    if (!callJson) return '';
    try {
        const obj = JSON.parse(callJson);
        const args = obj.args || {};
        if (args.page) {
            const extra = args.section ? `#${args.section}` : (args.pattern ? `/${args.pattern}` : '');
            return `${String(args.page)}${extra}`;
        }
        if (args.query) return `「${args.query}」`;
        if (args.startFloor !== undefined) return `F${args.startFloor}–F${args.endFloor ?? args.startFloor}`;
        if (args.category) return String(args.category);
    } catch { /* ignore */ }
    return '';
}

export function createAgentTab(app) {
    let currentId = null;
    let sessions = [];
    let sessionsLoaded = false;
    let busy = false;
    let compacting = false;
    let showSettings = false;
    let lastHitMaxRounds = false;
    let activeAbortController = null;
    let statusText = '';

    const tools = new WikiAgentTools({
        vaultManager: {
            listPages: () => (app.vaultManager.mainVault?.listPages() || []).map((pg) => ({
                ...pg,
                relPath: pg.relPath || pg.rel_path || ''
            }))
        },
        searchFn: async (query) => {
            const main = app.vaultManager.mainVault;
            if (!main) return [];
            const res = main.search(query, 10, {});
            return (res.hits || []).map((h) => {
                let page = null;
                try { page = main.getPage(h.page_id); } catch { /* ignore */ }
                return {
                    title: page?.title || h.page_id,
                    category: page?.category || '',
                    relPath: page?.rel_path || '',
                    summary: page?.summary || ''
                };
            });
        },
        getHeadFiles: () => app.vcs.getActiveFiles(),
        getVaultId: () => app.vcs.activeVaultId,
        saveFiles: async (partial, summary, newTitles = []) => {
            const strictCreate = newTitles.length > 0;
            const expectedHeadId = app.vcs.activeHeadCommitId;
            const expectedVaultId = app.vcs.activeVaultId;
            const driftMessage = 'Wiki 已切换或版本已变化，未创建；请核对后重试';
            const files = await app.vcs.getActiveFiles();
            if (strictCreate && (!expectedVaultId || !expectedHeadId || expectedHeadId !== app.vcs.activeHeadCommitId || expectedVaultId !== app.vcs.activeVaultId)) throw new Error(driftMessage);
            for (const title of newTitles) { const err = createConflict(files, title); if (err) throw new Error(err); }
            const merged = { ...files, ...partial };
            if (typeof app.commitFilesMutation === 'function') {
                await app.commitFilesMutation({
                    ...(strictCreate ? {expectedHeadId, expectedVaultId} : {}),
                    prevFiles: files,
                    filesMap: merged,
                    summary,
                    source: 'agent-edit'
                });
                return;
            }
            const head = await app.vcs.getHeadCommit();
            if (strictCreate && (head?.commitId !== expectedHeadId || head?.vaultId !== expectedVaultId)) throw new Error(driftMessage);
            const result = await commitVaultTransaction({
                ...(strictCreate ? {onHeadConflict: 'throw', isContextValid: () => app.vcs.activeVaultId === expectedVaultId} : {}),
                vcs: app.vcs,
                baseHead: head,
                baseFiles: files,
                nextFiles: merged,
                reconcileLedger: {
                    enabled: true,
                    removedPromiseMode: 'delete',
                    currentFloor: Number(head?.compiledThrough || 0),
                    onCorrupt: 'preserve'
                },
                commitMeta: {
                    vaultId: head?.vaultId || `vault_${Date.now().toString(36)}`,
                    parentId: head?.commitId || null,
                    floorRange: head?.floorRange || [0, 0],
                    compiledThrough: head?.compiledThrough || 0,
                    source: 'agent-edit',
                    summary
                },
                afterCommit: {
                    onPersisted: async (commit) => {
                        await app.persistMetadataPointer(app.vcs.buildMetadataPointer(commit));
                    },
                    onEvent: () => app.syncStatus()
                }
            });
            if (!result.committed) throw new Error(driftMessage);
        },
        readRawRange: async (startFloor, endFloor, { includeRawTags = false } = {}) => {
            const head = await app.vcs.getHeadCommit();
            const tree = head?.tree || {};
            const matchedPaths = findOverlappingRawPaths(tree, startFloor, endFloor);
            const rawFiles = matchedPaths.length > 0
                ? (typeof app.vcs.readTreePaths === 'function'
                    ? await app.vcs.readTreePaths(tree, matchedPaths)
                    : await app.vcs.getActiveFiles())
                : {};
            const liveMessages = app.getMessages ? app.getMessages() : [];
            const stripTags = app.settingsStore?.get?.()?.prompts?.stripTags;
            return extractRawFloorRange({
                files: rawFiles,
                liveMessages,
                floorOffset:head?.floorOffset || 0,
                startFloor,
                endFloor,
                stripTags,
                includeRawTags
            });
        },
        permission: 'ask'
    });

    async function loadSessions() {
        const keys = await app.storage.keys('agent_sessions');
        sessions = [];
        for (const k of keys) {
            const s = await app.storage.get('agent_sessions', k);
            if (s && s.id) sessions.push(s);
        }
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        if (!sessions.length) {
            const s = createAgentSession('新核查会话');
            sessions = [s];
            await persistSession(s);
        }
        if (!currentId || !sessions.some((s) => s.id === currentId)) {
            currentId = sessions[0].id;
        }
        sessionsLoaded = true;
    }

    async function persistSession(session) {
        session.updatedAt = Date.now();
        if (session.messages.length > 200) {
            session.messages = session.messages.slice(-200);
        }
        await app.storage.set('agent_sessions', session.id, session);
    }

    function currentSession() {
        return sessions.find((s) => s.id === currentId) || null;
    }

    async function callModel(messages, { signal = null, tools = null } = {}) {
        const settings = app.settingsStore.get();
        const agentProfileId = settings.agent?.profileId || '';
        const customProfile = agentProfileId
            ? (settings.api.profiles || []).find((p) => p.id === agentProfileId)
            : null;
        const profile = customProfile || app.settingsStore.getProfileForTask('polish') || app.settingsStore.getProfileForTask('extract');
        if (!profile) throw new Error('还没有配置副模型 API（去「接口连接」页签配置）');
        const apiKey = await app.settingsStore.getApiKey(profile.id);
        return chatCompletionTurn({
            profile,
            apiKey,
            messages,
            responseFormatJson: false,
            tools,
            connectionMode: settings.api.connectionMode,
            stContext: app.getStContext ? app.getStContext() : (app.jobQueue?.stContextProvider ? app.jobQueue.stContextProvider() : null),
            useStProxy: settings.api.useStProxy,
            fetchImpl: app.fetchImpl,
            signal
        });
    }

    function renderChatTimeline(session) {
        const msgs = session?.messages || [];
        if (msgs.length === 0 && !busy) {
            return `
                <div class="wc-agent-empty">
                    <div class="wc-agent-empty-title">Wiki 核查与修正助手</div>
                    <p class="wc-muted" style="margin:0;max-width:420px;line-height:1.6;">
                        直接告诉我怀疑哪里写错了。我会自己查 Wiki 页面、读对应楼层原文比对，再按你的权限设定修正（所有修改均可去时光机回滚）。
                    </p>
                    <div class="wc-agent-starters">
                        ${QUICK_PROMPTS.map((q) => `<button type="button" class="wc-agent-starter" data-starter="${esc(q)}">${esc(q)}</button>`).join('')}
                    </div>
                </div>
            `;
        }

        // 按真实对话顺序渲染：相邻的多条工具调用合并为一个紧凑折叠轨迹组，不割裂对话阅读流
        const blocks = [];
        let toolBuf = [];
        const flushTools = () => {
            if (!toolBuf.length) return;
            const summaryNames = toolBuf.map((t) => {
                const detail = summarizeToolArgs(t.callJson);
                return detail ? `${t.tool}(${detail})` : (t.tool || '工具');
            });
            blocks.push(`
                <details class="wc-agent-trace">
                    <summary>已执行 ${toolBuf.length} 步工具：${esc(summaryNames.slice(0, 3).join(' → '))}${summaryNames.length > 3 ? ' …' : ''}</summary>
                    <div class="wc-agent-trace-body">
                        ${toolBuf.map((t) => `
                            <div class="wc-agent-trace-item">
                                <span class="wc-mono">${esc(t.tool || '工具')}${summarizeToolArgs(t.callJson) ? ` · ${esc(summarizeToolArgs(t.callJson))}` : ''}</span>
                                <div class="wc-muted">${esc(String(t.content || '').slice(0, 220))}${String(t.content || '').length > 220 ? '…' : ''}</div>
                            </div>
                        `).join('')}
                    </div>
                </details>
            `);
            toolBuf = [];
        };

        for (const m of msgs) {
            if (m.role === 'tool') {
                toolBuf.push(m);
                continue;
            }
            flushTools();
            if (m.role === 'user') {
                blocks.push(`
                    <div class="wc-agent-bubble wc-agent-bubble-user">
                        <div class="wc-agent-bubble-body">${esc(m.content)}</div>
                    </div>
                `);
            } else if (m.role === 'assistant') {
                blocks.push(`
                    <div class="wc-agent-bubble wc-agent-bubble-assistant">
                        <div class="wc-agent-bubble-role">维护助手</div>
                        <div class="wc-agent-bubble-body">${esc(m.content)}</div>
                    </div>
                `);
            }
        }
        flushTools();

        if (busy) {
            blocks.push(`
                <div class="wc-agent-bubble wc-agent-bubble-assistant wc-agent-thinking" data-agent-live-status role="status">
                    <div class="wc-agent-bubble-role">维护助手 · 工作中</div>
                    <div class="wc-agent-bubble-body">${esc(statusText || '正在查页并比对原文…')}</div>
                </div>
            `);
        }
        return blocks.join('');
    }

    function paint(container) {
        const settings = app.settingsStore.get();
        const agentCfg = {
            permission: 'ask',
            maxRounds: 32,
            contextBudgetTokens: 32000,
            autoCompact: true,
            autoCompactThreshold: 0.8,
            keepRecentMessages: 8,
            profileId: '',
            ...(settings.agent || {})
        };
        const permission = agentCfg.permission || 'ask';
        tools.setPermission(permission);
        const session = currentSession();
        const pending = tools.pendingWrites;
        const ctxStat = estimateAgentContext(session, agentCfg.contextBudgetTokens);
        const pctBar = Math.min(100, ctxStat.percent);
        const pctTone = ctxStat.percent >= 85 ? 'danger' : (ctxStat.percent >= 65 ? 'warn' : 'ok');
        const chatProfiles = (settings.api.profiles || []).filter((p) => classifyApiProfile(p, settings.api.activeProfiles) === 'chat');
        const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);

        container.innerHTML = `
            <div class="wc-agent-shell">
                <div class="wc-agent-topbar">
                    <div class="wc-agent-topbar-row">
                        <select class="wc-select wc-agent-sess-select" data-agent="session-select" aria-label="切换会话">
                            ${sessions.map((s) => `<option value="${esc(s.id)}" ${s.id === currentId ? 'selected' : ''}>${esc(s.title)} (${s.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length})</option>`).join('')}
                        </select>
                        <select class="wc-select wc-agent-perm-select" data-agent="permission" aria-label="修改权限">
                            ${Object.entries(PERMISSION_LABELS).map(([k, v]) => `<option value="${k}" ${k === permission ? 'selected' : ''}>${v}</option>`).join('')}
                        </select>
                    </div>
                    <div class="wc-agent-topbar-row">
                        <div class="wc-row" style="gap:6px;">
                            <button type="button" class="wc-btn wc-btn-sm" data-agent="new-session" ${busy ? 'disabled' : ''}>新建</button>
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-agent="delete-session" ${busy ? 'disabled' : ''}>删除</button>
                            <button type="button" class="wc-btn wc-btn-sm" data-agent="compact-ctx" ${(busy || compacting || !session?.messages?.length) ? 'disabled' : ''}>${compacting ? '压缩中…' : '压缩上下文'}</button>
                            <button type="button" class="wc-btn wc-btn-sm ${showSettings ? 'wc-btn-primary' : ''}" data-agent="toggle-settings">助手设置</button>
                        </div>
                        <div class="wc-agent-ctx-meter" title="当前会话估算 ${ctxStat.tokens} tokens / 预算 ${ctxStat.budgetTokens} tokens（${ctxStat.chars} 字，${ctxStat.toolCount} 次工具调用）">
                            <span class="wc-mono" style="font-size:11.5px;">${fmtK(ctxStat.tokens)} / ${fmtK(ctxStat.budgetTokens)} tok (${ctxStat.percent}%)</span>
                            <div class="wc-agent-ctx-bar"><div class="wc-agent-ctx-fill is-${pctTone}" style="width:${pctBar}%;"></div></div>
                        </div>
                    </div>
                    ${showSettings ? `
                        <div class="wc-agent-settings-drawer">
                            <div class="wc-grid-2">
                                <label class="wc-field">
                                    <span class="wc-label">单轮最大工具步数（默认 32）</span>
                                    <div class="wc-row" style="gap:4px;">
                                        <input class="wc-input" id="wc-agent-max-rounds" type="number" min="4" max="120" step="4" value="${agentCfg.maxRounds}" style="max-width:90px;" />
                                        ${[16, 32, 64, 100].map((v) => `<button type="button" class="wc-ref-chip${agentCfg.maxRounds === v ? ' is-active' : ''}" data-agent-set-rounds="${v}">${v}步</button>`).join('')}
                                    </div>
                                </label>
                                <label class="wc-field">
                                    <span class="wc-label">上下文预算上限（tok）</span>
                                    <div class="wc-row" style="gap:4px;">
                                        <input class="wc-input" id="wc-agent-ctx-budget" type="number" min="4000" max="256000" step="4000" value="${agentCfg.contextBudgetTokens}" style="max-width:105px;" />
                                        ${[16000, 32000, 64000, 128000].map((v) => `<button type="button" class="wc-ref-chip${agentCfg.contextBudgetTokens === v ? ' is-active' : ''}" data-agent-set-budget="${v}">${v / 1000}k</button>`).join('')}
                                    </div>
                                </label>
                            </div>
                            <div class="wc-grid-2">
                                <label class="wc-field">
                                    <span class="wc-label">维护助手专用模型（可选）</span>
                                    <select class="wc-select" id="wc-agent-profile">
                                        <option value="" ${!agentCfg.profileId ? 'selected' : ''}>默认跟随画像/抽取接口</option>
                                        ${chatProfiles.map((p) => `<option value="${esc(p.id)}" ${agentCfg.profileId === p.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ` (${esc(p.model)})` : ''}</option>`).join('')}
                                    </select>
                                </label>
                                <label class="wc-check-row" style="align-self:flex-end;">
                                    <input type="checkbox" id="wc-agent-auto-compact" ${agentCfg.autoCompact !== false ? 'checked' : ''} />
                                    <span>上下文达 80% 时自动压缩早期工具记录</span>
                                </label>
                            </div>
                        </div>
                    ` : ''}
                </div>

                <details class="wc-agent-create"><summary>手动新建词条</summary>
                    <form data-create-form><select aria-label="分类" name="category"><option value="character">人物</option><option value="location">地点</option><option value="item">物品</option><option value="faction">势力</option><option value="lore">设定</option></select>
                    <input name="title" aria-label="标题" placeholder="词条名称" required maxlength="100"><input name="summary" aria-label="摘要" placeholder="单行摘要" required maxlength="2000">
                    <textarea name="body" aria-label="正文" placeholder="已知细节（可选）" maxlength="20000"></textarea>
                    <button type="submit" class="wc-btn" ${busy || permission === 'readonly' ? 'disabled' : ''}>新建词条</button></form></details>
                <div class="wc-agent-chat" data-agent-chat>
                    ${renderChatTimeline(session)}
                </div>

                ${pending.length ? `
                    <div class="wc-agent-pending">
                        <div class="wc-section-head">
                            <span class="wc-section-title">待确认修改（${pending.length}）</span>
                            ${pending.length > 1 ? `
                                <div class="wc-row">
                                    <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-agent="confirm-all">全部同意</button>
                                    <button type="button" class="wc-btn wc-btn-sm" data-agent="reject-all">全部放弃</button>
                                </div>
                            ` : ''}
                        </div>
                        <div class="wc-agent-pending-list">
                            ${pending.map((p) => `
                                <div class="wc-agent-pending-item">
                                    <div class="wc-grow" style="min-width:0;">
                                        <strong>${esc(p.pageTitle)}</strong>
                                        <div class="wc-muted" style="font-size:12px;word-break:break-word;">${esc(p.preview)}</div>
                                    </div>
                                    <div class="wc-row" style="flex-shrink:0;">
                                        <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-agent="confirm-write" data-id="${esc(p.id)}">同意</button>
                                        <button type="button" class="wc-btn wc-btn-sm" data-agent="reject-write" data-id="${esc(p.id)}">放弃</button>
                                    </div>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                ` : ''}

                ${(lastHitMaxRounds && !busy) ? `
                    <div class="wc-row" style="justify-content:flex-end;margin-bottom:4px;">
                        <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-agent="continue-turn">接着继续执行</button>
                    </div>
                ` : ''}

                <div class="wc-agent-composer">
                    <textarea class="wc-textarea wc-agent-input" rows="1" data-agent="input" placeholder="输入核查或修改指令，例如：核对某角色页与对应原文…" ${busy ? 'disabled' : ''}></textarea>
                    ${busy
                        ? '<button type="button" class="wc-btn wc-btn-danger wc-agent-send" data-agent="stop">停止</button>'
                        : '<button type="button" class="wc-btn wc-btn-primary wc-agent-send" data-agent="send">发送</button>'}
                </div>
            </div>
        `;

        const chatEl = container.querySelector('[data-agent-chat]');
        if (chatEl) {
            const hasContent = (session?.messages?.length || 0) > 0 || busy;
            chatEl.scrollTop = hasContent ? chatEl.scrollHeight : 0;
        }

        const rerender = () => paint(container);
        const q = (sel) => container.querySelector(sel);

        q('[data-create-form]')?.addEventListener('submit', async e => {
            e.preventDefault();
            const form = e.currentTarget;
            const btn = form.querySelector('button');
            btn.disabled = true;
            try {
                const result = await tools.run('create_page', Object.fromEntries(new FormData(form)));
                showToast(result.text);
                if (result.ok) rerender();
            } catch (err) { showToast(String(err?.message || err)); }
            finally { btn.disabled = false; }
        });
        q('[data-agent="session-select"]')?.addEventListener('change', (e) => {
            currentId = e.target.value;
            rerender();
        });
        q('[data-agent="new-session"]')?.addEventListener('click', async () => {
            const s = createAgentSession('新核查会话');
            sessions.unshift(s);
            currentId = s.id;
            await persistSession(s);
            rerender();
        });
        q('[data-agent="delete-session"]')?.addEventListener('click', async () => {
            const s = currentSession();
            if (!s) return;
            if (!window.confirm(`删除会话「${s.title}」？对话记录会一并删除（不影响 Wiki 本身）。`)) return;
            await app.storage.del('agent_sessions', s.id);
            sessions = sessions.filter((x) => x.id !== s.id);
            currentId = null;
            sessionsLoaded = false;
            await loadSessions();
            showToast('会话已删除');
            rerender();
        });
        q('[data-agent="permission"]')?.addEventListener('change', async (e) => {
            const value = e.target.value;
            await app.settingsStore.update((draft) => {
                draft.agent = draft.agent || {};
                draft.agent.permission = value;
                return draft;
            });
            tools.setPermission(value);
            showToast(`修改权限：${PERMISSION_LABELS[value]}`);
            rerender();
        });
        q('[data-agent="toggle-settings"]')?.addEventListener('click', () => {
            showSettings = !showSettings;
            rerender();
        });
        q('[data-agent="compact-ctx"]')?.addEventListener('click', async () => {
            const s = currentSession();
            if (!s || busy || compacting) return;
            compacting = true;
            rerender();
            try {
                const cfg = app.settingsStore.get().agent || {};
                const res = await compactAgentSession({
                    session: s,
                    callModel,
                    keepRecent: cfg.keepRecentMessages ?? 8
                });
                await persistSession(s);
                if (res.compacted) {
                    showToast(`上下文已压缩：${res.beforeTokens} → ${res.afterTokens} tok`, 'ok');
                } else {
                    showToast('当前上下文已经很精简，无需压缩');
                }
            } catch (err) {
                showToast(`压缩失败：${err?.message || err}`, 'danger');
            } finally {
                compacting = false;
                rerender();
            }
        });
        q('#wc-agent-max-rounds')?.addEventListener('change', async (e) => {
            const v = Math.max(4, Math.min(120, Math.floor(Number(e.target.value) || 32)));
            await app.settingsStore.setPath('agent.maxRounds', v);
            rerender();
        });
        container.querySelectorAll('[data-agent-set-rounds]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('agent.maxRounds', Number(b.dataset.agentSetRounds));
                rerender();
            });
        });
        q('#wc-agent-ctx-budget')?.addEventListener('change', async (e) => {
            const v = Math.max(4000, Math.min(256000, Math.floor(Number(e.target.value) || 32000)));
            await app.settingsStore.setPath('agent.contextBudgetTokens', v);
            rerender();
        });
        container.querySelectorAll('[data-agent-set-budget]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('agent.contextBudgetTokens', Number(b.dataset.agentSetBudget));
                rerender();
            });
        });
        q('#wc-agent-profile')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('agent.profileId', e.target.value);
            showToast(e.target.value ? '已切换维护助手专用模型' : '已设为跟随主力接口');
            rerender();
        });
        q('#wc-agent-auto-compact')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('agent.autoCompact', e.target.checked);
        });

        container.querySelectorAll('[data-starter]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const input = q('[data-agent="input"]');
                if (!input) return;
                input.value = btn.dataset.starter || '';
                input.focus();
            });
        });

        q('[data-agent="confirm-all"]')?.addEventListener('click', async () => {
            const s = currentSession();
            let batchRes;
            try { batchRes = await tools.confirmAllPendingWrites(); }
            catch (err) { rerender(); showToast(String(err?.message || err), 'danger'); return; }
            if (s) {
                for (const r of batchRes.results) {
                    s.messages.push({ role: 'tool', tool: '用户确认修改', content: r.text, ts: Date.now() });
                }
                await persistSession(s);
            }
            showToast(`已单笔合并落盘 ${batchRes.okCount}/${batchRes.total} 处修改`);
            rerender();
        });
        q('[data-agent="reject-all"]')?.addEventListener('click', async () => {
            const ids = tools.pendingWrites.map((p) => p.id);
            const s = currentSession();
            for (const id of ids) {
                const res = tools.rejectPendingWrite(id);
                if (s) s.messages.push({ role: 'tool', tool: '用户放弃修改', content: res.text, ts: Date.now() });
            }
            if (s) await persistSession(s);
            showToast(`已放弃 ${ids.length} 处修改`);
            rerender();
        });
        container.querySelectorAll('[data-agent="confirm-write"]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                let res;
                try { res = await tools.confirmPendingWrite(btn.dataset.id); }
                catch (err) { rerender(); showToast(String(err?.message || err), 'danger'); return; }
                const s = currentSession();
                if (s) {
                    s.messages.push({ role: 'tool', tool: '用户确认修改', content: res.text, ts: Date.now() });
                    await persistSession(s);
                }
                showToast(res.text);
                rerender();
            });
        });
        container.querySelectorAll('[data-agent="reject-write"]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const res = tools.rejectPendingWrite(btn.dataset.id);
                const s = currentSession();
                if (s) {
                    s.messages.push({ role: 'tool', tool: '用户放弃修改', content: res.text, ts: Date.now() });
                    await persistSession(s);
                }
                showToast(res.text);
                rerender();
            });
        });

        const sendText = async (rawText) => {
            const text = String(rawText || '').trim();
            const s = currentSession();
            if (!text || !s || busy) return;
            busy = true;
            lastHitMaxRounds = false;
            activeAbortController = new AbortController();
            statusText = '正在查页并比对原文…';
            rerender();
            try {
                const fullSettings = app.settingsStore.get();
                const cfg = fullSettings.agent || {};
                const customProfile = cfg.profileId
                    ? (fullSettings.api.profiles || []).find((p) => p.id === cfg.profileId)
                    : null;
                const activeProfile = customProfile || app.settingsStore.getProfileForTask('polish') || app.settingsStore.getProfileForTask('extract');
                const canNative = supportsNativeTools(activeProfile, fullSettings.api.connectionMode);
                const resolvedInitialProtocol = !canNative
                    ? 'fallback'
                    : (s.protocol === 'fallback' && s.protocolProfileId === activeProfile?.id ? 'fallback' : 'native');

                tools.setPermission(cfg.permission || 'ask');
                const turnRes = await runAgentTurn({
                    session: s,
                    userText: text,
                    callModel,
                    tools,
                    maxRounds: Number(cfg.maxRounds ?? 32),
                    contextBudgetTokens: Number(cfg.contextBudgetTokens ?? 32000),
                    autoCompact: cfg.autoCompact !== false,
                    autoCompactThreshold: Number(cfg.autoCompactThreshold ?? 0.8),
                    keepRecentMessages: Number(cfg.keepRecentMessages ?? 8),
                    initialProtocol: resolvedInitialProtocol,
                    signal: activeAbortController.signal,
                    onActivity: (t) => {
                        statusText = t;
                        const liveBody = container.querySelector('[data-agent-live-status] .wc-agent-bubble-body');
                        if (liveBody) {
                            liveBody.textContent = statusText;
                        } else {
                            paint(container);
                        }
                    }
                });
                if (turnRes?.protocol) {
                    s.protocol = turnRes.protocol;
                    s.protocolProfileId = activeProfile?.id || '';
                }
                lastHitMaxRounds = Boolean(turnRes?.hitMaxRounds);
                if (s.messages.filter((m) => m.role === 'user').length === 1 && s.title === '新核查会话') {
                    s.title = text.slice(0, 20);
                }
                await persistSession(s);
            } catch (err) {
                if (activeAbortController?.signal?.aborted) {
                    s.messages.push({ role: 'assistant', content: '已停止本轮执行，前面查到的信息已保留。', ts: Date.now() });
                } else {
                    s.messages.push({ role: 'assistant', content: `执行出错：${err?.message || err}`, ts: Date.now() });
                }
                await persistSession(s);
            } finally {
                busy = false;
                activeAbortController = null;
                statusText = '';
                rerender();
            }
        };
        const send = () => {
            const input = q('[data-agent="input"]');
            return sendText(input?.value || '');
        };
        q('[data-agent="send"]')?.addEventListener('click', send);
        q('[data-agent="stop"]')?.addEventListener('click', () => {
            activeAbortController?.abort();
            showToast('正在停止本轮执行…');
        });
        q('[data-agent="continue-turn"]')?.addEventListener('click', () => {
            sendText('请接着上面未完成的核查与修改继续执行，直到全部完成后汇总。');
        });
        q('[data-agent="input"]')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
        });
        return { sendText };
    }

    return async function renderAgentTab(container, payload = null) {
        if (!busy && !sessionsLoaded) {
            await loadSessions();
        }
        // 支持从「全库体检」等页签一键带入核查任务（自动新建会话并可直接开跑）
        if (payload && typeof payload.prompt === 'string' && payload.prompt.trim()) {
            const promptText = payload.prompt.trim();
            if (busy) {
                paint(container);
                const input = container.querySelector('[data-agent="input"]');
                if (input) input.value = promptText;
                showToast('维护助手正在处理上一条任务，已把体检清单填入输入框');
                return;
            }
            const cur = currentSession();
            if (payload.newSession && cur && cur.messages.length > 0) {
                const s = createAgentSession(payload.title || '体检问题核查');
                sessions.unshift(s);
                currentId = s.id;
                await persistSession(s);
            } else if (cur && cur.messages.length === 0 && payload.title) {
                cur.title = payload.title;
                await persistSession(cur);
            }
            const api = paint(container);
            if (payload.autoSend) {
                api.sendText(promptText);
            } else {
                const input = container.querySelector('[data-agent="input"]');
                if (input) {
                    input.value = promptText;
                    input.focus();
                }
            }
            return;
        }
        paint(container);
    };
}
