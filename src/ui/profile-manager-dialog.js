export function planProfileSelection(rows, selected, limit) {
    const available = rows.filter(r => r.allowed && !r.locked && !selected.has(r.relPath));
    const remaining = limit > 0 ? Math.max(0, limit - selected.size) : Infinity;
    const paths = available.slice(0, remaining).map(r => r.relPath);
    const label = !remaining ? '已达上限'
        : !available.length ? '无更多可选人物'
        : paths.length < available.length ? `按顺序选前 ${paths.length} 人`
        : `全选剩余 ${paths.length} 人`;
    return { paths, label };
}

// 独立二级原生 <dialog>「人物画像管理」及白/黑名单读写辅助模块
// 注意：模块顶层绝不访问 document/window，以便 Node 单测直接引入数据与持久化逻辑。

import {
    PROFILE_LISTS_PATH,
    isCharacterAllowedForProfile,
    listProfileCandidates,
    loadProfileLists,
    normalizeProfileLists,
    resolveProfileSynthConfig
} from '../write-path/vault-maintenance.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';
import {
    getProfileRunState,
    runTrackedProfileRefresh,
    stopProfileRun,
    subscribeProfileRunState
} from './profile-result.js';

const CLOSE_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"/></svg>`;

/** 从当前记忆库 HEAD 读取并规范化 meta/profile-lists.json。 */
export async function readProfileListsFromApp(app) {
    const head = await app?.vcs?.getHeadCommit?.();
    if (!head) return { mode: 'blacklist', blacklist: [], whitelist: [] };
    const files = await app.vcs.readTreeFiles(head.tree);
    return loadProfileLists(files);
}

/** 仅修改 meta/profile-lists.json 并通过 app.commitFilesMutation 提交，保留原 commit 与版本保护。 */
export async function saveProfileListsToApp(app, nextLists) {
    if (typeof app?.commitFilesMutation !== 'function') {
        throw new Error('当前环境缺少安全提交接口 commitFilesMutation，无法保存名单');
    }
    const head = await app?.vcs?.getHeadCommit?.();
    if (!head) throw new Error('当前尚未绑定记忆库，请先初始化或等待加载完成');
    const normalized = normalizeProfileLists(nextLists);
    const files = await app.vcs.readTreeFiles(head.tree);
    const nextFiles = {
        ...files,
        [PROFILE_LISTS_PATH]: `${JSON.stringify(normalized, null, 2)}\n`
    };
    const label = normalized.mode === 'whitelist' ? '白名单' : '黑名单';
    await app.commitFilesMutation({
        prevFiles: files,
        expectedHeadId: head.commitId,
        expectedVaultId: head.vaultId,
        filesMap: nextFiles,
        summary: `更新人物画像${label}（黑 ${normalized.blacklist.length} / 白 ${normalized.whitelist.length}）`,
        source: 'manual-edit',
        syncEmbeddings: false
    });
    return normalized;
}

/** 在当前模式下切换指定角色的名单状态：黑名单模式切拉黑/解除，白名单模式切加白/移出。 */
export async function toggleCharacterProfileListState(app, name) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('角色名称不能为空');
    const current = await readProfileListsFromApp(app);
    const targetKey = current.mode === 'whitelist' ? 'whitelist' : 'blacklist';
    const list = [...current[targetKey]];
    const lower = cleanName.toLowerCase();
    const existIdx = list.findIndex((item) => item.toLowerCase() === lower);
    let inList;
    if (existIdx >= 0) {
        list.splice(existIdx, 1);
        inList = false;
    } else {
        list.push(cleanName);
        inList = true;
    }
    const nextLists = normalizeProfileLists({
        ...current,
        [targetKey]: list
    });
    const saved = await saveProfileListsToApp(app, nextLists);
    const allowed = isCharacterAllowedForProfile(cleanName, saved);
    return {
        mode: saved.mode,
        inList,
        skipped: !allowed,
        lists: saved
    };
}

/** 将策略补丁保存到 settings.runner.profileSynth 并同步兼容字段 autoProfileSynthesis。 */
async function saveProfileSynthPatch(app, patch = {}) {
    const current = app.settingsStore.get();
    const merged = resolveProfileSynthConfig({
        ...current,
        runner: {
            ...(current?.runner || {}),
            profileSynth: {
                ...(current?.runner?.profileSynth || {}),
                ...patch
            },
            ...(Object.hasOwn(patch, 'autoEnabled') ? { autoProfileSynthesis: Boolean(patch.autoEnabled) } : {})
        }
    });
    if (typeof app.settingsStore.update === 'function') {
        await app.settingsStore.update((draft) => {
            if (!draft.runner || typeof draft.runner !== 'object') draft.runner = {};
            draft.runner.profileSynth = { ...merged };
            draft.runner.autoProfileSynthesis = merged.autoEnabled;
            return draft;
        });
    } else {
        await app.settingsStore.setPath('runner.profileSynth', { ...merged });
        await app.settingsStore.setPath('runner.autoProfileSynthesis', merged.autoEnabled);
    }
    return merged;
}

function renderNumField({ id, label, value, min = 0, step = 1, unit = '', hint = '', refs = [] }) {
    const numVal = Number(value);
    return `
        <div class="wc-field wc-num-ref-field">
            <label class="wc-label" for="${id}">
                <span>${esc(label)}</span>
                ${unit ? `<span class="wc-label-value">${esc(unit)}</span>` : ''}
            </label>
            <div class="wc-num-ref-row">
                <input class="wc-input wc-num-input" type="number" id="${id}" min="${min}" step="${step}" value="${esc(value)}" />
                <div class="wc-ref-chips" role="group" aria-label="${esc(label)}快捷预设">
                    ${refs.map((r) => {
                        const rv = typeof r === 'object' ? r.value : r;
                        const rl = typeof r === 'object' ? r.label : String(r);
                        const active = Number.isFinite(numVal) && Math.abs(numVal - rv) < 1e-6;
                        return `<button type="button" class="wc-ref-chip${active ? ' is-active' : ''}" data-ref-for="${id}" data-ref-val="${rv}">${esc(rl)}</button>`;
                    }).join('')}
                </div>
            </div>
            ${hint ? `<span class="wc-muted" style="font-size:12px;">${esc(hint)}</span>` : ''}
        </div>
    `;
}

/** 打开二级原生 <dialog>「人物画像管理」。 */
export async function openProfileManagerDialog(app, { onDone = null } = {}) {
    if (typeof document === 'undefined') return null;

    // 避免重复叠加弹窗
    document.querySelectorAll('dialog.wc-profile-dialog').forEach((n) => n.remove());

    const head = await app.vcs.getHeadCommit();
    if (!head) {
        showToast('当前尚未绑定记忆库，请先初始化记忆库', 'warn');
        return null;
    }

    let activePane = 'lists'; // 'lists' | 'policy'
    let filterMode = 'all'; // 'all' | 'stale'
    let searchText = '';
    const selectedPaths = new Set();
    let lists = await readProfileListsFromApp(app);
    let config = resolveProfileSynthConfig(app.settingsStore.get());
    let files = await app.vcs.readTreeFiles(head.tree);
    let allRows = listProfileCandidates(files, {
        settings: app.settingsStore.get(),
        minFacts: config.minFacts,
        profileLists: lists,
        includeFiltered: true,
        includeLocked: true,
        ignoreMinFacts: true
    });
    let busySavingList = false;
    let saveHintText = '改动即时保存';

    const dialog = document.createElement('dialog');
    dialog.className = 'wc-dialog wc-profile-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-label', '人物画像管理');
    const inheritedTheme = document.querySelector('dialog.wc-workspace')?.getAttribute('data-wc-theme')
        || app.settingsStore.get()?.theme
        || 'auto';
    dialog.setAttribute('data-wc-theme', inheritedTheme);

    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
        dialog.addEventListener('click', (e) => {
            if (e.target !== dialog) return;
            const rect = dialog.getBoundingClientRect();
            const inside = e.clientX >= rect.left && e.clientX <= rect.right
                && e.clientY >= rect.top && e.clientY <= rect.bottom;
            if (!inside) dialog.close();
        });
    }

    const vaultId = app.vcs.activeVaultId || '';
    const unsubscribe = subscribeProfileRunState(vaultId, () => {
        if (!dialog.isConnected) return;
        updateStickyBarAndStatus();
    });

    const reloadData = async () => {
        const freshHead = await app.vcs.getHeadCommit();
        if (!freshHead) return;
        files = await app.vcs.readTreeFiles(freshHead.tree);
        lists = loadProfileLists(files);
        config = resolveProfileSynthConfig(app.settingsStore.get());
        allRows = listProfileCandidates(files, {
            settings: app.settingsStore.get(),
            minFacts: config.minFacts,
            profileLists: lists,
            includeFiltered: true,
            includeLocked: true,
            ignoreMinFacts: true
        });
        for (const p of [...selectedPaths]) {
            const found = allRows.find((r) => r.relPath === p);
            if (!found || found.locked || !found.allowed) selectedPaths.delete(p);
        }
    };

    const getVisibleRows = () => {
        const q = searchText.trim().toLowerCase();
        return allRows.filter((row) => {
            if (filterMode === 'stale' && !row.isStale) return false;
            if (!q) return true;
            const hay = [row.title, ...(row.aliases || []), row.relPath].join(' ').toLowerCase();
            return hay.includes(q);
        });
    };

    const updateStickyBarAndStatus = () => {
        const runState = getProfileRunState(vaultId);
        const barEl = dialog.querySelector('[data-pm-run-status]');
        if (barEl) {
            if (runState.running) {
                barEl.hidden = false;
                barEl.textContent = `正在刷新 ${runState.completed}/${runState.total || selectedPaths.size}${runState.currentName ? ` · ${runState.currentName}` : ''}`;
            } else if (runState.lastResult) {
                barEl.hidden = false;
                barEl.textContent = runState.lastResult.summary + (runState.cooldownRemainingSec > 0 ? `（冷却剩余 ${runState.cooldownRemainingSec} 秒）` : '');
            } else if (runState.cooldownRemainingSec > 0) {
                barEl.hidden = false;
                barEl.textContent = `限流冷却中，剩余 ${runState.cooldownRemainingSec} 秒`;
            } else {
                barEl.hidden = true;
                barEl.textContent = '';
            }
        }
        const hintEl = dialog.querySelector('[data-pm-save-hint]');
        if (hintEl) hintEl.textContent = saveHintText;

        const sticky = dialog.querySelector('[data-profile-sticky]');
        if (!sticky) return;
        const selectButton = sticky.querySelector('#wc-pm-select-visible');
        if (selectButton) {
            const plan = planProfileSelection(getVisibleRows(), selectedPaths, config.maxManualBatch);
            selectButton.textContent = plan.label;
            selectButton.disabled = !plan.paths.length;
        }
        const limitLabel = config.maxManualBatch > 0 ? `${config.maxManualBatch} 人` : '不限';
        const overLimit = config.maxManualBatch > 0 && selectedPaths.size > config.maxManualBatch;
        const countEl = sticky.querySelector('[data-selected-count]');
        if (countEl) {
            countEl.textContent = `已选 ${selectedPaths.size} 人（单次上限 ${limitLabel}）`;
            countEl.classList.toggle('wc-profile-tag', overLimit);
        }
        const runBtn = sticky.querySelector('#wc-pm-run-selected');
        const stopBtn = sticky.querySelector('#wc-pm-stop-btn');
        if (runBtn) {
            runBtn.hidden = runState.running;
            runBtn.disabled = !selectedPaths.size || overLimit || runState.cooldownRemainingSec > 0;
            runBtn.textContent = runState.cooldownRemainingSec > 0
                ? `冷却中 ${runState.cooldownRemainingSec}s`
                : '立即刷新所选';
        }
        if (stopBtn) {
            stopBtn.hidden = !runState.running;
        }
    };

    let listOptionsOpen = !window.matchMedia('(max-width: 600px)').matches;
    const renderBody = () => {
        const oldBody = dialog.querySelector('.wc-dialog-body');
        const bodyScroll = oldBody?.dataset.pane === activePane ? oldBody.scrollTop : 0;
        const oldOptions = dialog.querySelector('[data-pm-list-options]');
        if (oldOptions) listOptionsOpen = oldOptions.open;
        const listScroll = dialog.querySelector('.wc-profile-list')?.scrollTop || 0;
        const activeListName = lists.mode === 'whitelist' ? 'whitelist' : 'blacklist';
        const activeItems = lists[activeListName];
        const visibleRows = getVisibleRows();
        const runState = getProfileRunState(vaultId);
        const limitLabel = config.maxManualBatch > 0 ? `${config.maxManualBatch} 人` : '不限';

        dialog.innerHTML = `
            <div class="wc-dialog-head">
                <div>
                    <h3 class="wc-title">人物画像管理</h3>
                    <div class="wc-muted" style="font-size:12px;">管理黑白名单、手动批量刷新与接口限速策略</div>
                </div>
                <button type="button" class="wc-icon-btn" data-pm-close aria-label="关闭弹窗">${CLOSE_SVG}</button>
            </div>
            <div class="wc-dialog-body" data-pane="${activePane}">
                <div class="wc-segmented" role="group" aria-label="管理分区">
                    <button type="button" class="wc-seg-btn" data-pm-pane="lists" aria-pressed="${activePane === 'lists'}">名单与手动批量</button>
                    <button type="button" class="wc-seg-btn" data-pm-pane="policy" aria-pressed="${activePane === 'policy'}">限速与策略</button>
                </div>

                <div class="wc-profile-status-bar" data-pm-run-status ${runState.running || runState.lastResult || runState.cooldownRemainingSec > 0 ? '' : 'hidden'}></div>

                ${activePane === 'lists' ? `
                    <details class="wc-disclosure wc-profile-list-options" data-pm-list-options ${listOptionsOpen ? 'open' : ''}>
                      <summary>名单设置 · ${lists.mode === 'whitelist' ? '白名单' : '黑名单'}（${activeItems.length}）</summary>
                      <div class="wc-disclosure-body">
                    <div class="wc-row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
                        <div class="wc-segmented" role="group" aria-label="黑白名单模式">
                            <button type="button" class="wc-seg-btn" data-pm-list-mode="blacklist" aria-pressed="${lists.mode === 'blacklist'}">黑名单模式（默认）</button>
                            <button type="button" class="wc-seg-btn" data-pm-list-mode="whitelist" aria-pressed="${lists.mode === 'whitelist'}">白名单模式</button>
                        </div>
                        <span class="wc-muted" style="font-size:12px;">
                            ${lists.mode === 'whitelist'
                                ? '仅刷新白名单内的角色，名单为空时全部跳过。'
                                : '默认刷新所有达标角色，跳过黑名单内的角色。'}
                        </span>
                    </div>

                    <div class="wc-profile-chips" aria-label="${lists.mode === 'whitelist' ? '当前白名单' : '当前黑名单'}">
                        <span class="wc-muted" style="font-size:12px;flex-shrink:0;">${lists.mode === 'whitelist' ? '已加白' : '已拉黑'} (${activeItems.length})：</span>
                        ${activeItems.length
                            ? activeItems.map((name) => `
                                <span class="wc-tag">
                                    <span>${esc(name)}</span>
                                    <button type="button" class="wc-btn-ghost" style="border:none;padding:0 3px;cursor:pointer;color:inherit;font-size:14px;line-height:1;" data-pm-remove-chip="${esc(name)}" aria-label="移出 ${esc(name)}">×</button>
                                </span>
                            `).join('')
                            : '<span class="wc-muted" style="font-size:12px;">暂无</span>'}
                    </div>

                      </div>
                    </details>
                    <div class="wc-profile-sticky-bar" data-profile-sticky>
                        <span data-selected-count class="wc-muted" style="font-size:13px;">已选 ${selectedPaths.size} 人（单次上限 ${limitLabel}）</span>
                        <div class="wc-profile-actions">
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-pm-select-visible" disabled>选择人物</button>
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" id="wc-pm-clear-sel">清空选择</button>
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-pm-stop-btn" ${runState.running ? '' : 'hidden'}>停止</button>
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-pm-run-selected" ${runState.running ? 'hidden' : ''}>立即刷新所选</button>
                        </div>
                    </div>

                    <div class="wc-row" style="gap:8px;flex-wrap:wrap;">
                        <input type="search" class="wc-input wc-grow" id="wc-pm-search" placeholder="搜索正名或别名…" value="${esc(searchText)}" style="min-width:160px;" />
                        <div class="wc-segmented" role="group" aria-label="筛选条件">
                            <button type="button" class="wc-seg-btn" data-pm-filter="all" aria-pressed="${filterMode === 'all'}">全部 (${allRows.length})</button>
                            <button type="button" class="wc-seg-btn" data-pm-filter="stale" aria-pressed="${filterMode === 'stale'}">仅过时 (${allRows.filter((r) => r.isStale).length})</button>
                        </div>
                    </div>

                    <div class="wc-profile-list" role="list" tabindex="0" aria-label="可滚动的人物名单">
                        ${visibleRows.length ? visibleRows.map((row) => {
                            const disabledCheck = row.locked || !row.allowed;
                            const checked = selectedPaths.has(row.relPath) && !disabledCheck;
                            const toggleLabel = lists.mode === 'whitelist'
                                ? (row.inList ? '移出白名单' : '加入白名单')
                                : (row.inList ? '解除拉黑' : '拉黑跳过');
                            const statusTag = row.locked
                                ? '<span class="wc-profile-tag wc-tag">已锁定</span>'
                                : (row.isStale
                                    ? '<span class="wc-profile-tag wc-tag wc-tag-warn">过时</span>'
                                    : (row.belowMinFacts
                                        ? `<span class="wc-profile-tag wc-tag">不足 ${config.minFacts} 条</span>`
                                        : '<span class="wc-profile-tag wc-tag wc-tag-ok">已同步</span>'));
                            const filterTag = !row.allowed
                                ? `<span class="wc-profile-tag wc-tag">${lists.mode === 'whitelist' ? '未加白' : '已跳过'}</span>`
                                : '';
                            return `
                                <div class="wc-profile-row" role="listitem">
                                    <label class="wc-check-row wc-grow" style="min-width:0;min-height:36px;cursor:${disabledCheck ? 'not-allowed' : 'pointer'};">
                                        <input type="checkbox" data-pm-check="${esc(row.relPath)}" ${checked ? 'checked' : ''} ${disabledCheck ? 'disabled' : ''} />
                                        <div style="min-width:0;display:flex;flex-direction:column;gap:2px;">
                                            <div class="wc-row" style="gap:6px;flex-wrap:wrap;">
                                                <strong>${esc(row.title)}</strong>
                                                ${statusTag}
                                                ${filterTag}
                                            </div>
                                            <div class="wc-muted" style="font-size:12px;">
                                                事实 ${row.totalFacts} 条 · 最新 F${row.maxFloor || 0}${row.problems?.length ? ` · ${esc(row.problems[0])}` : ''}
                                            </div>
                                        </div>
                                    </label>
                                    <div class="wc-profile-actions">
                                        <button type="button" class="wc-btn wc-btn-sm ${row.inList ? 'wc-btn-danger' : ''}" data-pm-toggle-name="${esc(row.title)}" ${busySavingList ? 'disabled' : ''}>${toggleLabel}</button>
                                    </div>
                                </div>
                            `;
                        }).join('') : '<div class="wc-muted" style="padding:18px;text-align:center;">没有匹配的角色</div>'}
                    </div>
                ` : `
                    <div style="display:flex;flex-direction:column;gap:14px;">
                        ${renderNumField({
                            id: 'wc-pm-concurrency',
                            label: '并发数',
                            value: config.concurrency,
                            min: 1,
                            step: 1,
                            unit: '路',
                            refs: [1, 2, 3],
                            hint: '公益站或易封号接口强烈建议保持 1。'
                        })}
                        ${renderNumField({
                            id: 'wc-pm-interval',
                            label: '请求起始间隔',
                            value: config.requestIntervalSec,
                            min: 0,
                            step: 1,
                            unit: '秒',
                            refs: [{ value: 0, label: '0s' }, { value: 2, label: '2s' }, { value: 5, label: '5s' }, { value: 10, label: '10s' }]
                        })}
                        ${renderNumField({
                            id: 'wc-pm-cooldown',
                            label: '429 限流冷却时间',
                            value: config.rateLimitCooldownSec,
                            min: 5,
                            step: 5,
                            unit: '秒',
                            refs: [{ value: 30, label: '30s' }, { value: 60, label: '60s' }, { value: 120, label: '120s' }, { value: 300, label: '300s' }],
                            hint: '响应头带有 Retry-After 时优先按服务端要求等待。'
                        })}
                        ${renderNumField({
                            id: 'wc-pm-max-batch',
                            label: '单次手动刷新上限',
                            value: config.maxManualBatch,
                            min: 0,
                            step: 1,
                            unit: '人，0 为不限',
                            refs: [5, 10, 15, 30, { value: 0, label: '不限' }]
                        })}
                        ${renderNumField({
                            id: 'wc-pm-min-facts',
                            label: '进入候选的最低事实条数',
                            value: config.minFacts,
                            min: 0,
                            step: 1,
                            unit: '条',
                            refs: [2, 4, 8, 12]
                        })}
                        ${renderNumField({
                            id: 'wc-pm-commit-every',
                            label: '分段增量提交人数',
                            value: config.commitEvery,
                            min: 1,
                            step: 1,
                            unit: '人/笔',
                            refs: [1, 3, 5, 10],
                            hint: '每完成指定人数即提交一笔版本快照，中途限流或停止也不白跑。'
                        })}
                        <div class="wc-hide-config-box">
                            <label class="wc-check-row" style="min-height:36px;">
                                <input type="checkbox" id="wc-pm-auto-enabled" ${config.autoEnabled ? 'checked' : ''} />
                                <span>开启自动画像刷新</span>
                            </label>
                            <span class="wc-muted" style="font-size:12px;line-height:1.5;">
                                仅在批次编译队列全部跑完后，按白黑名单与上述限速低频补刷过时角色，不会每 10 楼并发轰炸接口。
                            </span>
                            ${config.autoEnabled ? renderNumField({
                                id: 'wc-pm-auto-max',
                                label: '每次队列排空最多自动补刷人数',
                                value: config.autoMaxPerDrain,
                                min: 1,
                                step: 1,
                                unit: '人',
                                refs: [1, 2, 4, 6]
                            }) : ''}
                        </div>
                    </div>
                `}
            </div>
            <div class="wc-dialog-foot">
                <span class="wc-muted" data-pm-save-hint style="font-size:12px;">${esc(saveHintText)}</span>
                <button type="button" class="wc-btn wc-btn-sm" data-pm-close>完成</button>
            </div>
        `;

        // 恢复列表滚动与搜索焦点
        const listEl = dialog.querySelector('.wc-profile-list');
        if (bodyScroll) dialog.querySelector('.wc-dialog-body').scrollTop = bodyScroll;
        if (listEl && listScroll > 0) listEl.scrollTop = listScroll;

        dialog.querySelectorAll('[data-pm-close]').forEach((btn) => {
            btn.addEventListener('click', () => dialog.close());
        });
        dialog.querySelectorAll('[data-pm-pane]').forEach((btn) => {
            btn.addEventListener('click', () => {
                activePane = btn.dataset.pmPane;
                renderBody();
            });
        });

        if (activePane === 'lists') {
            dialog.querySelectorAll('[data-pm-list-mode]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const nextMode = btn.dataset.pmListMode;
                    if (nextMode === lists.mode || busySavingList) return;
                    busySavingList = true;
                    try {
                        lists = await saveProfileListsToApp(app, { ...lists, mode: nextMode });
                        await reloadData();
                        saveHintText = `已切换为${nextMode === 'whitelist' ? '白名单' : '黑名单'}模式并保存`;
                        if (typeof onDone === 'function') onDone({ listsChanged: true });
                    } catch (err) {
                        showToast(`切换模式失败：${err?.message || err}`, 'warn');
                    } finally {
                        busySavingList = false;
                        renderBody();
                    }
                });
            });

            dialog.querySelectorAll('[data-pm-remove-chip]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    if (busySavingList) return;
                    busySavingList = true;
                    try {
                        const target = btn.dataset.pmRemoveChip;
                        const key = lists.mode === 'whitelist' ? 'whitelist' : 'blacklist';
                        lists = await saveProfileListsToApp(app, {
                            ...lists,
                            [key]: lists[key].filter((n) => n.toLowerCase() !== target.toLowerCase())
                        });
                        await reloadData();
                        saveHintText = `已移出「${target}」并保存`;
                        if (typeof onDone === 'function') onDone({ listsChanged: true });
                    } catch (err) {
                        showToast(`更新名单失败：${err?.message || err}`, 'warn');
                    } finally {
                        busySavingList = false;
                        renderBody();
                    }
                });
            });

            dialog.querySelectorAll('[data-pm-toggle-name]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    if (busySavingList) return;
                    busySavingList = true;
                    try {
                        const name = btn.dataset.pmToggleName;
                        const res = await toggleCharacterProfileListState(app, name);
                        lists = res.lists;
                        await reloadData();
                        saveHintText = res.mode === 'whitelist'
                            ? `已将「${name}」${res.inList ? '加入' : '移出'}白名单`
                            : `已将「${name}」${res.inList ? '拉黑跳过' : '解除拉黑'}`;
                        if (typeof onDone === 'function') onDone({ listsChanged: true });
                    } catch (err) {
                        showToast(`更新名单失败：${err?.message || err}`, 'warn');
                    } finally {
                        busySavingList = false;
                        renderBody();
                    }
                });
            });

            const searchInput = dialog.querySelector('#wc-pm-search');
            searchInput?.addEventListener('input', (e) => {
                const start = e.target.selectionStart;
                const end = e.target.selectionEnd;
                searchText = e.target.value;
                renderBody();
                const nextInput = dialog.querySelector('#wc-pm-search');
                if (nextInput) {
                    nextInput.focus({ preventScroll: true });
                    try { nextInput.setSelectionRange(start, end); } catch { /* ignore */ }
                }
            });

            dialog.querySelectorAll('[data-pm-filter]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    filterMode = btn.dataset.pmFilter;
                    renderBody();
                });
            });

            dialog.querySelectorAll('[data-pm-check]').forEach((cb) => {
                cb.addEventListener('change', (e) => {
                    const p = e.target.dataset.pmCheck;
                    if (e.target.checked) selectedPaths.add(p);
                    else selectedPaths.delete(p);
                    updateStickyBarAndStatus();
                });
            });

            dialog.querySelector('#wc-pm-select-visible')?.addEventListener('click', () => {
                const { paths } = planProfileSelection(getVisibleRows(), selectedPaths, config.maxManualBatch);
                for (const path of paths) selectedPaths.add(path);
                renderBody();
            });

            dialog.querySelector('#wc-pm-clear-sel')?.addEventListener('click', () => {
                selectedPaths.clear();
                renderBody();
            });

            dialog.querySelector('#wc-pm-stop-btn')?.addEventListener('click', () => {
                stopProfileRun(vaultId, app.jobQueue);
            });

            dialog.querySelector('#wc-pm-run-selected')?.addEventListener('click', async () => {
                const picked = [...selectedPaths];
                if (!picked.length) return;
                if (config.maxManualBatch > 0 && picked.length > config.maxManualBatch) {
                    showToast(`超出单次上限（${config.maxManualBatch} 人），请在「限速与策略」调大上限或设为不限`, 'warn');
                    return;
                }
                try {
                    const result = await runTrackedProfileRefresh(app, {
                        relPaths: picked,
                        requestedCount: picked.length
                    });
                    await reloadData();
                    if (typeof onDone === 'function') onDone({ result });
                    renderBody();
                } catch (err) {
                    showToast(`刷新未完成：${err?.message || err}`, 'warn');
                    updateStickyBarAndStatus();
                }
            });
        } else {
            const bindPolicyNum = (id, key, { min = 0, max = 600, isFloat = false } = {}) => {
                const input = dialog.querySelector(`#${id}`);
                if (!input) return;
                const commit = async (rawVal) => {
                    const parsed = isFloat ? parseFloat(rawVal) : Math.floor(Number(rawVal));
                    if (!Number.isFinite(parsed)) return;
                    const clamped = Math.min(max, Math.max(min, parsed));
                    config = await saveProfileSynthPatch(app, { [key]: clamped });
                    saveHintText = '策略已保存';
                    if (typeof onDone === 'function') onDone({ policyChanged: true });
                    renderBody();
                };
                input.addEventListener('change', () => commit(input.value));
                dialog.querySelectorAll(`[data-ref-for="${id}"]`).forEach((chip) => {
                    chip.addEventListener('click', () => commit(chip.dataset.refVal));
                });
            };
            bindPolicyNum('wc-pm-concurrency', 'concurrency', { min: 1, max: 6 });
            bindPolicyNum('wc-pm-interval', 'requestIntervalSec', { min: 0, max: 120, isFloat: true });
            bindPolicyNum('wc-pm-cooldown', 'rateLimitCooldownSec', { min: 5, max: 600, isFloat: true });
            bindPolicyNum('wc-pm-max-batch', 'maxManualBatch', { min: 0, max: 500 });
            bindPolicyNum('wc-pm-min-facts', 'minFacts', { min: 0, max: 100 });
            bindPolicyNum('wc-pm-commit-every', 'commitEvery', { min: 1, max: 50 });
            bindPolicyNum('wc-pm-auto-max', 'autoMaxPerDrain', { min: 1, max: 50 });
            dialog.querySelector('#wc-pm-auto-enabled')?.addEventListener('change', async (e) => {
                config = await saveProfileSynthPatch(app, { autoEnabled: e.target.checked });
                saveHintText = e.target.checked ? '已开启自动画像刷新' : '已关闭自动画像刷新';
                if (typeof onDone === 'function') onDone({ policyChanged: true });
                renderBody();
            });
        }

        updateStickyBarAndStatus();
    };

    dialog.addEventListener('close', () => {
        unsubscribe();
        dialog.remove();
    });

    document.body.appendChild(dialog);
    renderBody();
    dialog.showModal();
    return dialog;
}
