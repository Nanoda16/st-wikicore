// 页签 1：概览与批次调度
// 信息层次（Apple 黑白简约）：
//   1. 顶栏 4 项核心指标（进度 / 积压 / 词条 / 运行态）
//   2. 顶部实况与独立运行日志条（任务进行中自动展开进度与日志，增量追加且智能贴底，不重建整页 DOM）
//   3. 编译调度主卡（仅露模式切换 + 区间编译；低频参数与冷启动向导收进折叠面板）
//   4. 知识库定期维护清单（人物画像刷新 + 整卷归档合并为 1px 发丝线双行列表）

import {
    detectLegacyXiaoBaiXData,
    prescanCandidateEntities,
    startColdStartWizard
} from '../migrate/cold-start.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';
import {
    clearProfileRunResult,
    getProfileRunState,
    runTrackedProfileRefresh,
    stopProfileRun,
    subscribeProfileRunState
} from './profile-result.js';
import { openProfileManagerDialog } from './profile-manager-dialog.js';
import { resolveProfileSynthConfig } from '../write-path/vault-maintenance.js';
import { compileWindow, floorCount } from '../write-path/compile-plan.js';
import { DEFAULT_BATCH_SIZE, DEFAULT_BUFFER_SIZE, resolveAutoHideKeepFloors } from '../config/defaults.js';

function triggerHint({ batchSize, bufferSize, compiledThrough, threshold }) {
    return `自动编译触发门槛：每累计新增满 <strong>${threshold}</strong> 楼（跨度 ${batchSize} + 缓冲 ${bufferSize}）时编译前 ${batchSize} 楼，下次预计在 <strong>F${compiledThrough + threshold}</strong> 自动启动。`;
}

function smartScrollBottom(el, force = false) {
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (force || distanceFromBottom <= 48) {
        el.scrollTop = el.scrollHeight;
    }
}

export function createRunnerTab(app) {
    let showColdWizard = false;
    let showLogPanel = false;
    let showAdvanced = false;
    let showJobHistory = false;
    let rangeVault;
    let userRangeStart = null;
    let userRangeEnd = null;
    // 防并发重入令牌：任何一次过期的异步 renderRunner 绝不回写 DOM，物理杜绝重复卡片与滑动卡死
    let renderSeq = 0;
    let arcStatusCache = { commitId: null, at: 0, status: null };
    let synthStatusCache = { commitId: null, at: 0, status: null };
    let unsubProfileState = null;
    let waitTickTimer = null;

    function clearSideEffects() {
        if (unsubProfileState) {
            unsubProfileState();
            unsubProfileState = null;
        }
        if (waitTickTimer) {
            clearInterval(waitTickTimer);
            waitTickTimer = null;
        }
    }

    function updateProfileCardDOM(container, vaultId, { staleCount = 0, hasApi = false } = {}) {
        const card = container.querySelector('[data-profile-maint-row]');
        if (!card) return;
        const st = getProfileRunState(vaultId);
        const isQueueBusy = Boolean(app.jobQueue.getState?.().isRunning);
        const staleBtn = card.querySelector('#wc-synth-stale-btn');
        const stopBtn = card.querySelector('#wc-synth-stop-btn');
        if (staleBtn) {
            staleBtn.hidden = st.running;
            staleBtn.disabled = (isQueueBusy && !st.running) || !staleCount || !hasApi || st.cooldownRemainingSec > 0;
            staleBtn.textContent = st.cooldownRemainingSec > 0
                ? `冷却中 ${st.cooldownRemainingSec}s`
                : `刷新过时${staleCount ? ` (${staleCount})` : ''}`;
        }
        if (stopBtn) {
            stopBtn.hidden = !st.running;
        }
        const bar = container.querySelector('[data-profile-status-bar]');
        if (!bar) return;
        const lr = st.lastResult;
        if (!st.running && !lr && st.cooldownRemainingSec <= 0) {
            bar.hidden = true;
            bar.innerHTML = '';
            return;
        }
        bar.hidden = false;
        if (st.running) {
            const prog = st.total > 0 ? `${st.completed}/${st.total}` : `${st.completed}`;
            bar.innerHTML = `
                <span class="wc-grow">正在刷新人物画像：${esc(prog)}${st.currentName ? ` · ${esc(st.currentName)}` : ''}</span>
                <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" data-action="profile-stop">停止</button>
            `;
            bar.querySelector('[data-action="profile-stop"]')?.addEventListener('click', () => {
                stopProfileRun(vaultId, app.jobQueue);
            });
            return;
        }
        const cooldownText = st.cooldownRemainingSec > 0 ? `限流冷却剩余约 ${st.cooldownRemainingSec} 秒` : '';
        const text = lr
            ? `${lr.summary}${cooldownText && !lr.summary.includes('限流冷却') ? `；${cooldownText}` : ''}`
            : cooldownText;
        const retryCount = st.retryPaths.length;
        bar.innerHTML = `
            <span class="wc-grow">${esc(text)}</span>
            <div class="wc-profile-actions">
                ${retryCount > 0 ? `
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-action="profile-retry" ${st.cooldownRemainingSec > 0 || !hasApi || isQueueBusy ? 'disabled' : ''}>
                        ${st.cooldownRemainingSec > 0 ? `冷却 ${st.cooldownRemainingSec}s` : `一键重试 (${retryCount})`}
                    </button>
                ` : ''}
                ${lr ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-action="profile-clear-bar" aria-label="关闭状态条">×</button>' : ''}
            </div>
        `;
        bar.querySelector('[data-action="profile-clear-bar"]')?.addEventListener('click', () => {
            clearProfileRunResult(vaultId);
        });
        bar.querySelector('[data-action="profile-retry"]')?.addEventListener('click', async () => {
            const targets = getProfileRunState(vaultId).retryPaths;
            if (!targets.length) return;
            synthStatusCache = { commitId: null, at: 0, status: null };
            showLogPanel = true;
            try {
                await runTrackedProfileRefresh(app, { relPaths: targets, requestedCount: targets.length });
                synthStatusCache = { commitId: null, at: 0, status: null };
            } catch (err) {
                showToast(`重试失败：${err?.message || err}`, 'warn');
                updateProfileCardDOM(container, vaultId, { staleCount, hasApi });
            }
        });
    }

    async function renderRunner(container) {
        clearSideEffects();
        const mySeq = ++renderSeq;
        const settings = app.settingsStore.get();
        const head = await app.vcs.getHeadCommit();
        if (mySeq !== renderSeq) return;
        const qState = app.jobQueue.getState();
        const messages = app.getMessages();
        const bounds = compileWindow(head, messages, settings.runner);
        const { maxLiveWikiFloor: validFloors, compiledThrough, backlog } = bounds;
        const stats = app.vaultManager.mainVault ? app.vaultManager.mainVault.stats() : { page_count: 0 };
        const hasApi = await app.settingsStore.hasConfiguredApi();
        if (mySeq !== renderSeq) return;
        const needsColdStart = !head && validFloors > 0;
        const vaultId = app.vcs.activeVaultId || '';
        if (rangeVault !== vaultId) {
            rangeVault = vaultId;
            userRangeStart = userRangeEnd = null;
            showColdWizard = false;
        }
        const profileCfg = resolveProfileSynthConfig(settings);

        // 预先并发拿齐整卷归档、人物画像、旧版归档页与积压诊断状态，全部 await 完成后再原子挂载 DOM
        let arcStatus = null;
        let synthStatus = null;
        let legacyArchiveCount = 0;
        let backlogStatus = null;
        if (head) {
            const now = Date.now();
            const needArc = !(arcStatusCache.commitId === head.commitId && now - arcStatusCache.at < 60000 && arcStatusCache.status);
            const needSynth = !(synthStatusCache.commitId === head.commitId && now - synthStatusCache.at < 60000 && synthStatusCache.status);
            const [arcRes, synthRes, legacyArcRes, backlogRes] = await Promise.all([
                needArc ? app.jobQueue.getArcStatus().catch(() => null) : Promise.resolve(arcStatusCache.status),
                needSynth ? app.jobQueue.getProfileSynthesisStatus().catch(() => null) : Promise.resolve(synthStatusCache.status),
                app.jobQueue.getLegacyArchiveStatus().catch(() => ({ count: 0 })),
                typeof app.jobQueue.getBacklogStatus === 'function'
                    ? app.jobQueue.getBacklogStatus(messages, head).catch(() => null)
                    : Promise.resolve(null)
            ]);
            if (mySeq !== renderSeq) return;
            arcStatus = arcRes;
            synthStatus = synthRes;
            legacyArchiveCount = Number(legacyArcRes?.count || 0);
            backlogStatus = backlogRes;
            if (needArc && arcStatus) arcStatusCache = { commitId: head.commitId, at: now, status: arcStatus };
            if (needSynth && synthStatus) synthStatusCache = { commitId: head.commitId, at: now, status: synthStatus };
        }

        if (qState.isRunning) {
            showLogPanel = true;
        }

        const frag = document.createDocumentFragment();

        // 引导横幅（仅缺失前置条件时出现）
        if (!hasApi) {
            const banner = document.createElement('div');
            banner.className = 'wc-banner';
            banner.dataset.tone = 'warn';
            banner.innerHTML = `
                <div>
                    <strong>尚未配置副模型 API</strong>
                    <div class="wc-muted">配好接口与模型后即可编译或刷新画像。</div>
                </div>
                <button type="button" class="wc-btn wc-btn-primary" data-action="go-api">前往配置</button>
            `;
            banner.querySelector('[data-action="go-api"]').addEventListener('click', () => {
                app.workspace.selectTab('api');
            });
            frag.appendChild(banner);
        }

        if (needsColdStart) {
            const coldBanner = document.createElement('div');
            coldBanner.className = 'wc-banner';
            coldBanner.dataset.tone = 'warn';
            coldBanner.innerHTML = `
                <div>
                    <strong>当前聊天尚未绑定 Wiki（${validFloors} 楼）</strong>
                    <div class="wc-muted">首次使用可建立空白 Wiki，不调用模型。若这个聊天原本有 Wiki，请先恢复原备份，不要建立新库。</div>
                </div>
                <button type="button" class="wc-btn wc-btn-primary" data-action="init-empty">建立空白 Wiki</button>
                <button type="button" class="wc-btn" data-action="open-cold">导入旧总结并分批编译</button>
            `;
            coldBanner.querySelector('[data-action="open-cold"]').addEventListener('click', () => {
                showColdWizard = true;
                renderRunner(container);
            });
            coldBanner.querySelector('[data-action="init-empty"]').onclick = async e => {
                e.currentTarget.disabled = true;
                try { await app.initializeEmptyWiki(); showToast('空白 Wiki 已建立，未调用模型', 'ok'); }
                catch(err){ showToast(String(err?.message || err), 'warn'); }
                finally { await app.handleChatChanged(); }
            };
            frag.appendChild(coldBanner);
        }

        // 1. 精简 4 格状态条
        const runStatusText = qState.otherBusy ? '其他聊天忙碌' : qState.isRunning
            ? (qState.activeTaskLabel ? `${qState.activeTaskLabel.split(' (')[0]} ${qState.progress}%` : `运行中 ${qState.progress}%`)
            : (qState.isPaused ? '已暂停' : '空闲');
        const metrics = document.createElement('div');
        metrics.className = 'wc-metrics-bar';
        metrics.innerHTML = `
            <div class="wc-metric">
                <span class="wc-metric-label">编译进度</span>
                <span class="wc-metric-val">F${compiledThrough} / ${validFloors}</span>
            </div>
            <div class="wc-metric">
                <span class="wc-metric-label">待编积压</span>
                <span class="wc-metric-val">${backlog} 楼</span>
            </div>
            <div class="wc-metric">
                <span class="wc-metric-label">词条总数</span>
                <span class="wc-metric-val">${stats.page_count || 0}</span>
            </div>
            <div class="wc-metric">
                <span class="wc-metric-label">当前状态</span>
                <span class="wc-metric-val" data-runner-status>${esc(runStatusText)}</span>
            </div>
        `;
        frag.appendChild(metrics);

        // 2. 独立置顶「执行实况 & 运行日志」卡（运行中自动展开，随时一眼可见，日志增量贴底绝不跳顶）
        const latestLogLine = qState.logs.length ? qState.logs[qState.logs.length - 1] : '暂无执行日志';
        const activitySec = document.createElement('section');
        activitySec.className = 'wc-section wc-activity-card';
        const lastJob = qState.jobs.findLast(j => j.status === 'failed' || j.status === 'done' || j.status === 'review');
        activitySec.innerHTML = `
            ${lastJob?.status === 'failed' ? `<div class="wc-banner" data-tone="danger">${esc(lastJob.batchId)} 编译失败：${esc(lastJob.error)}</div>` : ''}
            ${qState.otherBusy ? '<div class="wc-muted">另一聊天仍在处理任务，完成后即可执行编译。</div>' : ''}
            <div class="wc-section-head">
                <div class="wc-row" style="gap:8px;min-width:0;flex:1;">
                    <h3 class="wc-section-title">${qState.isRunning ? '任务执行中' : '运行日志'}</h3>
                    <span class="wc-tag ${qState.isRunning ? 'wc-tag-warn' : ''}" data-runner-task-tag>
                        ${esc(qState.activeTaskLabel || (qState.isRunning ? `编译中 ${qState.progress}%` : (qState.isPaused ? '已暂停' : '空闲')))}
                    </span>
                </div>
                <div class="wc-row">
                    ${qState.isRunning && !qState.activeTaskLabel ? '<button type="button" class="wc-btn wc-btn-sm" id="wc-pause-btn">暂停</button>' : ''}
                    ${qState.isPaused && !qState.otherBusy ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-resume-btn">继续</button>' : ''}
                    ${!qState.otherBusy && (qState.isRunning || qState.pendingCount > 0) && !qState.activeTaskLabel ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-cancel-btn">取消</button>' : ''}
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" id="wc-toggle-log-btn">${showLogPanel ? '收起日志' : '展开日志'}</button>
                </div>
            </div>
            ${qState.isRunning ? `
                <div class="wc-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${qState.progress}">
                    <div class="wc-progress-fill" data-runner-progress style="width:${Math.max(4, qState.progress)}%"></div>
                </div>
            ` : ''}
            ${backlogStatus?.reason ? `
                <div class="wc-backlog-note">
                    <span class="wc-grow" data-backlog-reason>${esc(!hasApi ? '请先在「接口连接」配置并启用抽取接口，完成后即可编译。' : backlogStatus.reason)}</span>
                    ${backlogStatus.canTriggerCatchup && !qState.otherBusy && !qState.isRunning && hasApi ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-catchup-now-btn">一键补编积压</button>' : ''}
                </div>
            ` : ''}
            ${!showLogPanel ? `<div class="wc-log-preview wc-mono" data-runner-lastlog>${esc(latestLogLine)}</div>` : ''}
            <div class="wc-log-box" data-runner-logbox aria-live="polite" ${showLogPanel ? '' : 'hidden'}>${esc(qState.logs.join('\n') || '等待任务日志…')}</div>
        `;
        activitySec.querySelector('#wc-catchup-now-btn')?.addEventListener('click', async () => {
            try {
                showLogPanel = true;
                const res = await app.jobQueue.triggerCatchupNow(app.getMessages());
                if (!res?.triggered) {
                    showToast(res?.reason || '暂无可补编楼层', 'warn');
                } else {
                    showToast(`已加入补编 F${res.startFloor}–F${res.endFloor}`);
                }
            } catch (err) {
                showToast(`补编失败：${err?.message || err}`, 'warn');
            }
            renderRunner(container);
        });
        activitySec.querySelector('#wc-toggle-log-btn').addEventListener('click', () => {
            showLogPanel = !showLogPanel;
            renderRunner(container);
        });
        activitySec.querySelector('#wc-pause-btn')?.addEventListener('click', () => {
            app.jobQueue.pause();
            showToast('已暂停');
        });
        activitySec.querySelector('#wc-resume-btn')?.addEventListener('click', () => {
            app.jobQueue.resume();
            showToast('已继续');
        });
        activitySec.querySelector('#wc-cancel-btn')?.addEventListener('click', async () => {
            await app.jobQueue.cancelAll();
            showToast('已取消剩余批次');
        });
        frag.appendChild(activitySec);

        // 存量冷启动向导（按需展开）
        if (showColdWizard) {
            const chatMeta = app.getChatMetadata();
            const legacyCards = detectLegacyXiaoBaiXData({ chatMetadata: chatMeta, messages });
            const candidates = prescanCandidateEntities(messages);

            const wizard = document.createElement('section');
            wizard.className = 'wc-section';
            wizard.innerHTML = `
                <div class="wc-section-head">
                    <h3 class="wc-section-title">存量存档冷启动向导</h3>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-action="close-cold">收起</button>
                </div>
                <div class="wc-grid-2">
                    <div class="wc-field">
                        <span class="wc-label">探测到旧总结卡片：${legacyCards.length} 条</span>
                        <label class="wc-check-row">
                            <input type="checkbox" id="wc-cold-legacy" ${legacyCards.length > 0 ? 'checked' : ''} />
                            <span>导入作只读冲突对照</span>
                        </label>
                    </div>
                    <div class="wc-field">
                        <span class="wc-label">正文重复称呼（${candidates.length}）</span>
                        <div class="wc-chip-bar">
                            ${candidates.slice(0, 10).map((c) => `<span class="wc-tag">${esc(c.name)} (${c.hits})</span>`).join('') || '<span class="wc-muted">暂无</span>'}
                        </div>
                    </div>
                </div>
                <div class="wc-grid-3">
                    <label class="wc-field">
                        <span class="wc-label">起始楼层</span>
                        <input class="wc-input" type="number" id="wc-cold-start" min="1" max="${Math.max(1, validFloors)}" value="1" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">结束楼层</span>
                        <input class="wc-input" type="number" id="wc-cold-end" min="1" max="${Math.max(1, validFloors)}" value="${Math.max(1, validFloors)}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">每批跨度</span>
                        <input class="wc-input" type="number" id="wc-cold-step" min="2" max="50" value="${bounds.batchSize}" />
                    </label>
                </div>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-primary" data-action="start-cold">初始化并启动分批编译</button>
                </div>
            `;
            wizard.querySelector('[data-action="close-cold"]').addEventListener('click', () => {
                showColdWizard = false;
                renderRunner(container);
            });
            wizard.querySelector('[data-action="start-cold"]').addEventListener('click', async () => {
                const startFloor = Number(wizard.querySelector('#wc-cold-start').value) || 1;
                const endFloor = Number(wizard.querySelector('#wc-cold-end').value) || validFloors;
                const batchSize = Number(wizard.querySelector('#wc-cold-step').value) || settings.runner.batchSize;
                const importLegacy = wizard.querySelector('#wc-cold-legacy').checked;
                try {
                    await startColdStartWizard({
                        vcs: app.vcs,
                        jobQueue: app.jobQueue,
                        messages,
                        chatMetadata: chatMeta,
                        importLegacyCards: importLegacy,
                        startFloor,
                        endFloor,
                        batchSize,
                        canInitialize: () => app.getChatMetadata() === chatMeta && !app.getChatLoadStatus?.()?.blocked && !chatMeta?.wikicore?.head_commit,
                        persistMetadata: app.persistMetadataPointer
                    });
                    showColdWizard = false;
                    showLogPanel = true;
                    showToast(`冷启动已入队 F${startFloor}–F${endFloor}`);
                    app.syncStatus();
                    renderRunner(container);
                } catch (err) {
                    showToast(`冷启动失败：${err.message}`);
                }
            });
            frag.appendChild(wizard);
        }

        // 3. 主卡 ①：编译调度（高频操作直出，低频参数收进原生折叠块）
        const autoStart = Math.min(Math.max(1, validFloors), compiledThrough + 1);
        const autoEnd = Math.max(autoStart, Math.min(validFloors || autoStart, autoStart + bounds.batchSize - 1));
        const defaultStart = userRangeStart ?? autoStart;
        const defaultEnd = userRangeEnd ?? autoEnd;

        const hideKeepFloors = resolveAutoHideKeepFloors(settings);
        const compileSection = document.createElement('section');
        compileSection.className = 'wc-section';
        compileSection.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">编译调度</h3>
                <label class="wc-check-row" style="min-height:32px;">
                    <input type="checkbox" id="wc-enabled-toggle" ${settings.enabled ? 'checked' : ''} />
                    <span>启用记忆引擎</span>
                </label>
            </div>
            <div class="wc-segmented" role="group" aria-label="运行模式">
                <button type="button" class="wc-seg-btn" data-mode="auto" aria-pressed="${settings.runner.mode === 'auto'}">自动增量</button>
                <button type="button" class="wc-seg-btn" data-mode="manual" aria-pressed="${settings.runner.mode === 'manual'}">仅手动</button>
                <button type="button" class="wc-seg-btn" data-mode="frozen" aria-pressed="${settings.runner.mode === 'frozen'}">只读冻结</button>
            </div>
            <div class="wc-range-bar">
                <label class="wc-field wc-grow">
                    <span class="wc-label">起始 F（F1 对应酒馆 #0 楼）</span>
                    <input class="wc-input" type="number" id="wc-range-start" min="0" value="${defaultStart}" />
                </label>
                <label class="wc-field wc-grow">
                    <span class="wc-label">结束 F</span>
                    <input class="wc-input" type="number" id="wc-range-end" min="1" value="${defaultEnd}" />
                </label>
                <button type="button" class="wc-btn wc-btn-primary wc-range-go" id="wc-run-range-btn" ${qState.otherBusy || qState.isRunning || !hasApi ? 'disabled' : ''}>${defaultStart <= compiledThrough ? '重新编译' : '执行编译'}</button>
            </div>
            <div class="wc-hide-config-box">
                <label class="wc-check-row" style="min-height:36px;">
                    <input type="checkbox" id="wc-auto-hide-compiled" ${settings.runner.autoHideCompiledFloors !== false ? 'checked' : ''} />
                    <span>总结入库后自动隐藏已编译楼层</span>
                </label>
                <div class="wc-hide-keep-row">
                    <label class="wc-label" for="wc-auto-hide-keep" style="white-space:nowrap;">隐藏时保留最近</label>
                    <input class="wc-input wc-num-input-sm" type="number" id="wc-auto-hide-keep" min="0" step="1" value="${hideKeepFloors}" />
                    <span class="wc-muted" style="white-space:nowrap;">楼不隐藏</span>
                    <div class="wc-ref-chips" role="group" aria-label="隐藏保留楼层参考">
                        ${[0, 2, 4, 6, 8].map((n) => `<button type="button" class="wc-ref-chip${hideKeepFloors === n ? ' is-active' : ''}" data-hide-keep-ref="${n}">${n} 楼</button>`).join('')}
                    </div>
                </div>
                <div class="wc-muted" style="font-size:12px;line-height:1.5;">
                    自动隐藏折叠酒馆历史旧楼不删 Wiki；原文窗口决定主模型聊天正文长度；Wiki 召回预算独立控制百科注入量。
                </div>
            </div>
            <details class="wc-disclosure" id="wc-adv-details" ${showAdvanced ? 'open' : ''}>
                <summary>高级调度参数、后台静默维护与冷启动</summary>
                <div class="wc-disclosure-body">
                    <div class="wc-grid-3">
                        <label class="wc-field">
                            <span class="wc-label">单批跨度 N</span>
                            <input class="wc-input" type="number" id="wc-batch-size" min="2" value="${bounds.batchSize}" />
                        </label>
                        <label class="wc-field">
                            <span class="wc-label">防重 Roll 缓冲</span>
                            <input class="wc-input" type="number" id="wc-buffer-size" min="0" value="${bounds.bufferSize}" />
                        </label>
                        <label class="wc-field">
                            <span class="wc-label">结卷幕数阈值</span>
                            <input class="wc-input" type="number" id="wc-arc-remind" min="2" value="${settings.runner.arcRemindEpisodes}" />
                        </label>
                    </div>
                    <div class="wc-muted" id="wc-auto-trigger-hint" style="font-size:12px;line-height:1.5;">
                        ${triggerHint(bounds)}
                    </div>
                    <div class="wc-hide-config-box">
                        <div class="wc-label" style="margin-bottom:2px;">后台静默自动维护（开启后在批次编译完成时顺手执行，会额外消耗副模型额度）</div>
                        <label class="wc-check-row" style="min-height:34px;">
                            <input type="checkbox" id="wc-auto-arc-compile" ${settings.runner.autoArcCompile ? 'checked' : ''} />
                            <span>满卷时后台静默执行整卷归档与宏观伏笔清理</span>
                        </label>
                        <label class="wc-check-row" style="min-height:34px;">
                            <input type="checkbox" id="wc-auto-profile-synth" ${profileCfg.autoEnabled ? 'checked' : ''} />
                            <span>队列完全排空后低频自动补刷过时画像（详细限速在「名单与策略」调整）</span>
                        </label>
                    </div>
                    <div class="wc-row" style="justify-content:space-between;">
                        <label class="wc-check-row" style="min-height:36px;">
                            <input type="checkbox" id="wc-wakelock" ${settings.runner.wakeLock ? 'checked' : ''} />
                            <span>跑批时保持屏幕常亮</span>
                        </label>
                        <div class="wc-row">
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-hide-compiled-now" ${compiledThrough <= 0 ? 'disabled' : ''}>立即隐藏已编译楼层</button>
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-unhide-plugin-btn" ${compiledThrough <= 0 ? 'disabled' : ''}>恢复插件隐藏的楼层</button>
                            <button type="button" class="wc-btn wc-btn-sm" data-action="toggle-cold">打开冷启动向导</button>
                        </div>
                    </div>
                </div>
            </details>
            ${qState.jobs.length > 0 ? `
                <details class="wc-disclosure" id="wc-jobs-details" ${showJobHistory ? 'open' : ''}>
                    <summary>最近批次记录（${qState.jobs.length} 条）</summary>
                    <div class="wc-disclosure-body">
                        <div class="wc-table-wrap">
                            <table class="wc-table">
                                <thead>
                                    <tr><th>区间</th><th>状态</th><th>说明</th></tr>
                                </thead>
                                <tbody>
                                    ${qState.jobs.slice(-8).reverse().map((j) => `
                                        <tr>
                                            <td data-label="区间" class="wc-mono">${esc(j.batchId)}</td>
                                            <td data-label="状态"><span class="wc-tag ${j.status === 'done' ? 'wc-tag-ok' : (j.status === 'failed' ? 'wc-tag-danger' : 'wc-tag-warn')}">${esc(j.status)}</span></td>
                                            <td data-label="说明">${esc(j.error || j.summary || '排队中')}</td>
                                        </tr>
                                    `).join('')}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </details>
            ` : ''}
        `;

        compileSection.querySelector('#wc-enabled-toggle').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('enabled', e.target.checked);
            app.syncStatus();
        });
        compileSection.querySelectorAll('[data-mode]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                await app.settingsStore.setPath('runner.mode', btn.dataset.mode);
                renderRunner(container);
            });
        });
        compileSection.querySelector('#wc-range-start').addEventListener('input', (e) => {
            const raw = e.target.value.trim();
            userRangeStart = raw === '' ? null : Math.max(1, Number(raw) === 0 ? 1 : Number(raw));
        });
        compileSection.querySelector('#wc-range-end').addEventListener('input', (e) => {
            userRangeEnd = Number(e.target.value) || null;
        });
        compileSection.querySelector('#wc-run-range-btn').addEventListener('click', async () => {
            const rawS = Number(compileSection.querySelector('#wc-range-start').value);
            const s = rawS === 0 ? 1 : (rawS || 1);
            const e = Number(compileSection.querySelector('#wc-range-end').value) || s;
            if (!head) {
                showToast('请先初始化记忆库或运行冷启动向导');
                return;
            }
            try {
                if (s <= compiledThrough && !window.confirm(`F${s}–F${e} 包含已编译楼层，将重新抽取内容。继续？`)) return;
                showLogPanel = true;
                await app.jobQueue.enqueueRange({ startFloor: s, endFloor: e, source: 'manual', autoStart: true });
                showToast(`已入队 F${s}–F${e}`);
            } catch (err) {
                showToast(`入队失败：${err.message}`);
            }
        });
        compileSection.querySelector('#wc-adv-details').addEventListener('toggle', (e) => {
            showAdvanced = e.currentTarget.open;
        });
        compileSection.querySelector('#wc-jobs-details')?.addEventListener('toggle', (e) => {
            showJobHistory = e.currentTarget.open;
        });
        compileSection.querySelector('[data-action="toggle-cold"]').addEventListener('click', () => {
            showColdWizard = !showColdWizard;
            renderRunner(container);
        });
        const updateTriggerHint = () => {
            const hintEl = compileSection.querySelector('#wc-auto-trigger-hint');
            if (!hintEl) return;
            hintEl.innerHTML = triggerHint(compileWindow(head, messages, {
                batchSize: compileSection.querySelector('#wc-batch-size').value,
                bufferSize: compileSection.querySelector('#wc-buffer-size').value
            }));
        };
        const bindNum = (sel, path, minVal = 0, fallback = minVal) => {
            const input = compileSection.querySelector(sel);
            input?.addEventListener('input', updateTriggerHint);
            input?.addEventListener('change', async (e) => {
                const v = floorCount(e.target.value, minVal, fallback);
                e.target.value = String(v);
                updateTriggerHint();
                await app.settingsStore.setPath(path, v);
                showToast('参数已保存');
            });
        };
        bindNum('#wc-batch-size', 'runner.batchSize', 2, DEFAULT_BATCH_SIZE);
        bindNum('#wc-buffer-size', 'runner.bufferSize', 0, DEFAULT_BUFFER_SIZE);
        bindNum('#wc-arc-remind', 'runner.arcRemindEpisodes', 2);
        compileSection.querySelector('#wc-auto-arc-compile')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('runner.autoArcCompile', e.target.checked);
            showToast(e.target.checked ? '已开启：满卷时后台静默整卷归档' : '已关闭：整卷归档改为手动触发');
        });
        compileSection.querySelector('#wc-auto-profile-synth')?.addEventListener('change', async (e) => {
            const enabled = e.target.checked;
            const nextCfg = { ...resolveProfileSynthConfig(app.settingsStore.get()), autoEnabled: enabled };
            if (typeof app.settingsStore.update === 'function') {
                await app.settingsStore.update((draft) => {
                    if (!draft.runner || typeof draft.runner !== 'object') draft.runner = {};
                    draft.runner.profileSynth = nextCfg;
                    draft.runner.autoProfileSynthesis = enabled;
                    return draft;
                });
            } else {
                await app.settingsStore.setPath('runner.profileSynth', nextCfg);
                await app.settingsStore.setPath('runner.autoProfileSynthesis', enabled);
            }
            showToast(enabled ? '已开启：队列排空后按策略低频自动补刷画像' : '已关闭：人物画像改为手动刷新');
        });
        compileSection.querySelector('#wc-auto-hide-compiled').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('runner.autoHideCompiledFloors', e.target.checked);
            showToast(e.target.checked ? '已开启：总结入库后自动隐藏已编译楼层' : '已关闭：编译后不再自动隐藏楼层');
        });
        const hideKeepInput = compileSection.querySelector('#wc-auto-hide-keep');
        const saveHideKeep = async (rawVal) => {
            const parsed = Math.floor(Number(rawVal));
            if (!Number.isFinite(parsed)) return;
            const safeVal = Math.max(0, parsed);
            hideKeepInput.value = String(safeVal);
            compileSection.querySelectorAll('[data-hide-keep-ref]').forEach((btn) => {
                btn.classList.toggle('is-active', Number(btn.dataset.hideKeepRef) === safeVal);
            });
            await app.settingsStore.setPath('runner.autoHideKeepFloors', safeVal);
            showToast(`隐藏楼层保留数已设为最近 ${safeVal} 楼`);
        };
        hideKeepInput.addEventListener('change', () => saveHideKeep(hideKeepInput.value));
        compileSection.querySelectorAll('[data-hide-keep-ref]').forEach((btn) => {
            btn.addEventListener('click', () => saveHideKeep(btn.dataset.hideKeepRef));
        });
        compileSection.querySelector('#wc-hide-compiled-now').addEventListener('click', async () => {
            const res = await app.jobQueue.hideCompiledFloorsNow();
            if (!res.ok) {
                showToast(res.reason || '隐藏失败');
                return;
            }
            if (res.hiddenCount === 0) {
                showToast('已编译且超出保留层数的楼层均已处于隐藏状态');
            } else {
                const kept = res.keepFloors ?? res.overlap ?? 0;
                showToast(`已隐藏 ${res.hiddenCount} 楼（保留最近 ${kept} 楼不隐藏）`);
            }
        });
        compileSection.querySelector('#wc-unhide-plugin-btn').addEventListener('click', async () => {
            const res = await app.jobQueue.unhideAllByWikicore();
            if (!res.ok) {
                showToast(res.reason || '恢复失败');
                return;
            }
            if (res.unhiddenCount === 0) {
                showToast(res.reason || '没有需要恢复的插件隐藏楼层');
            } else {
                showToast(`已恢复本插件隐藏的 ${res.unhiddenCount} 楼（不影响你手动 /hide 的楼层）`);
            }
        });
        compileSection.querySelector('#wc-wakelock').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('runner.wakeLock', e.target.checked);
        });
        frag.appendChild(compileSection);

        // 4. 主卡 ②：知识库定期维护（人物画像综合刷新 + 整卷归档合并进一张紧凑 1px 分割清单）
        const staleCount = synthStatus?.staleCount || 0;
        const candCount = synthStatus?.totalCandidates || 0;
        const filteredCount = synthStatus?.filteredCount || 0;
        const listModeLabel = synthStatus?.profileLists?.mode === 'whitelist' ? '白名单模式' : '黑名单模式';
        const staleNames = (synthStatus?.candidates || [])
            .filter((c) => c.isStale)
            .slice(0, 4)
            .map((c) => c.title)
            .join('、');
        const synthSummary = !head
            ? '未建库'
            : candCount === 0
                ? (filteredCount > 0 ? `${listModeLabel}已过滤 ${filteredCount} 人，当前无待刷新角色` : `暂无活跃角色（积累 ≥${profileCfg.minFacts} 条事实后可刷新）`)
                : staleCount > 0
                    ? `${candCount} 名活跃角色中有 ${staleCount} 人需更新（${staleNames}${staleCount > 4 ? ' 等' : ''}）${filteredCount ? ` · ${listModeLabel}跳过 ${filteredCount} 人` : ''}`
                    : `${candCount} 名活跃角色画像均已同步${filteredCount ? ` · ${listModeLabel}跳过 ${filteredCount} 人` : ''}`;
        const profileRunSnap = getProfileRunState(vaultId);
        const batchCapNote = profileCfg.maxManualBatch > 0 ? Math.min(staleCount, profileCfg.maxManualBatch) : staleCount;

        const arcReady = arcStatus?.readyGroups?.length || 0;
        const arcTotal = arcStatus?.totalEpisodes || 0;
        const arcArchived = arcStatus?.archivedCount || 0;
        const arcUnarchived = Math.max(0, arcTotal - arcArchived);
        const arcPer = arcStatus?.episodesPerArc || Number(settings.runner.arcRemindEpisodes || 8);
        const arcSummary = !head
            ? '未建库'
            : arcTotal === 0
                ? '尚无幕摘要'
                : `共 ${arcTotal} 幕 · 已归档 ${arcArchived} · 待归档 ${arcUnarchived}（每 ${arcPer} 幕结一卷）`;

        const maintSection = document.createElement('section');
        maintSection.className = 'wc-section';
        maintSection.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">知识库维护</h3>
                <span class="wc-muted">均走独立版本提交，可随时回滚</span>
            </div>
            <div class="wc-maint-list">
                <div class="wc-maint-row" data-profile-maint-row>
                    <div class="wc-maint-info">
                        <div class="wc-row" style="gap:8px;">
                            <strong>人物画像综合刷新</strong>
                            <span class="wc-tag ${staleCount ? 'wc-tag-warn' : 'wc-tag-ok'}">${staleCount ? `待整理 ${staleCount} 人` : '已同步'}</span>
                        </div>
                        <div class="wc-muted">${esc(synthSummary)}</div>
                    </div>
                    <div class="wc-profile-actions">
                        <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" id="wc-synth-stale-btn" ${profileRunSnap.running ? 'hidden' : ''} ${(qState.isRunning && !profileRunSnap.running) || !staleCount || !hasApi || profileRunSnap.cooldownRemainingSec > 0 ? 'disabled' : ''}>${profileRunSnap.cooldownRemainingSec > 0 ? `冷却中 ${profileRunSnap.cooldownRemainingSec}s` : `刷新过时${batchCapNote ? ` (${batchCapNote})` : ''}`}</button>
                        <button type="button" class="wc-btn wc-btn-danger wc-btn-sm" id="wc-synth-stop-btn" ${profileRunSnap.running ? '' : 'hidden'}>停止</button>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-synth-manage-btn" ${!head ? 'disabled' : ''}>名单与策略</button>
                    </div>
                </div>
                <div class="wc-profile-status-bar" data-profile-status-bar hidden></div>
                <div class="wc-maint-row">
                    <div class="wc-maint-info">
                        <div class="wc-row" style="gap:8px;">
                            <strong>整卷归档</strong>
                            <span class="wc-tag ${arcReady ? '' : 'wc-tag-warn'}">${arcReady ? `可结 ${arcReady} 卷` : '未满一卷'}</span>
                        </div>
                        <div class="wc-muted">${esc(arcSummary)}</div>
                    </div>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" id="wc-arc-btn" ${qState.isRunning || !arcReady || !hasApi ? 'disabled' : ''}>结卷归档${arcReady ? ` (${arcReady})` : ''}</button>
                    </div>
                </div>
                <div class="wc-maint-row">
                    <div class="wc-maint-info">
                        <div class="wc-row" style="gap:8px;">
                            <strong>老档时间线回填与回忆分流</strong>
                            <span class="wc-tag">同步回写人物页</span>
                        </div>
                        <div class="wc-muted">梳理年表中的剧情时间、同步视角与过往回忆，并精准回写到对应人物页让主模型生效；新编译楼层已自动带标签</div>
                    </div>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-timeline-org-btn" ${qState.isRunning || !head || !hasApi ? 'disabled' : ''}>回填近期</button>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-timeline-org-all-btn" ${qState.isRunning || !head || !hasApi ? 'disabled' : ''}>全量回填老档</button>
                    </div>
                </div>
                ${legacyArchiveCount > 0 ? `
                    <div class="wc-maint-row">
                        <div class="wc-maint-info">
                            <div class="wc-row" style="gap:8px;">
                                <strong>合回旧版归档页</strong>
                                <span class="wc-tag">${legacyArchiveCount} 页</span>
                            </div>
                            <div class="wc-muted">把之前预算整理拆出的 *-archive.md 无损合回对应人物主页（合完自动隐藏此项）</div>
                        </div>
                        <div class="wc-row">
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-merge-arc-btn" ${qState.isRunning ? 'disabled' : ''}>一键合回</button>
                        </div>
                    </div>
                ` : ''}
            </div>
        `;

        maintSection.querySelector('#wc-synth-stale-btn')?.addEventListener('click', async () => {
            const st = await app.jobQueue.getProfileSynthesisStatus();
            const cfgNow = resolveProfileSynthConfig(app.settingsStore.get());
            const staleList = st.candidates.filter((c) => c.isStale);
            const picked = cfgNow.maxManualBatch > 0 ? staleList.slice(0, cfgNow.maxManualBatch) : staleList;
            if (!picked.length) {
                showToast('当前没有需要刷新的过时人物画像');
                return;
            }
            const names = picked.slice(0, 8).map((c) => c.title).join('、') + (picked.length > 8 ? ` 等 ${picked.length} 人` : '');
            if (!window.confirm(`将为以下 ${picked.length} 名角色刷新综合画像（并发 ${cfgNow.concurrency}，起始间隔 ${cfgNow.requestIntervalSec}s）：\n${names}\n\n原始事实一条不删，可去时光机回滚。确定开始？`)) return;
            synthStatusCache = { commitId: null, at: 0, status: null };
            showLogPanel = true;
            try {
                await runTrackedProfileRefresh(app, {
                    relPaths: picked.map((c) => c.relPath),
                    requestedCount: picked.length
                });
                synthStatusCache = { commitId: null, at: 0, status: null };
            } catch (err) {
                showToast(`画像刷新未完成：${err?.message || err}`, 'warn');
            }
        });
        maintSection.querySelector('#wc-synth-stop-btn')?.addEventListener('click', () => {
            stopProfileRun(vaultId, app.jobQueue);
        });
        maintSection.querySelector('#wc-synth-manage-btn')?.addEventListener('click', () => {
            openProfileManagerDialog(app, {
                onDone: () => {
                    synthStatusCache = { commitId: null, at: 0, status: null };
                }
            });
        });
        maintSection.querySelector('#wc-arc-btn').addEventListener('click', async () => {
            const status = await app.jobQueue.getArcStatus();
            if (!status.readyGroups.length) { showToast('暂无满一卷的幕摘要'); return; }
            const ranges = status.readyGroups.map((g) => `F${g.startFloor}–F${g.endFloor}`).join('、');
            if (!window.confirm(`将为以下区间提炼整卷归档（调用副模型 ${status.readyGroups.length} 次）：\n${ranges}\n\n确定结卷吗？`)) return;
            arcStatusCache = { commitId: null, at: 0, status: null };
            showLogPanel = true;
            try {
                const { report } = await app.jobQueue.runArcCompilationPass();
                arcStatusCache = { commitId: null, at: 0, status: null };
                showToast(report.length ? `整卷归档完成（${report.length} 卷）` : '暂无可结卷区间');
            } catch (err) {
                showToast(`整卷归档失败：${err?.message || err}`);
            }
            renderRunner(container);
        });
        const triggerTimelineOrg = async (mode) => {
            const isAll = mode === 'all';
            const confirmMsg = isAll
                ? '将按每批 60 条自动分批调用副模型，以轻量索引方式梳理全部历史时间线，并将剧情时间、同步视角与过往回忆精准同步回写到对应人物页。正文与 cite 溯源一字不改，结果走独立提交可一键回滚。确定开始？'
                : '将以轻量索引方式梳理最近 120 条（每批 60 条）时间线，并将剧情时间、同步视角与过往回忆同步回写到对应人物页。正文与 cite 溯源一字不改，结果走独立提交可一键回滚。确定开始？';
            if (!window.confirm(confirmMsg)) return;
            showLogPanel = true;
            try {
                const res = await app.jobQueue.runTimelineOrganizePass({ mode, chunkSize: 60, minEvents: 2, minNewFloors: 0 });
                if (res?.changed) {
                    const syncMsg = res.updatedCharacters > 0
                        ? ` · 回写 ${res.updatedCharacters} 位角色（补标 ${res.taggedFacts || 0} / 移入回忆 ${res.movedFlashbacks || 0}）`
                        : '';
                    showToast(`${isAll ? '老档全量回填' : '近期回填'}完成，回忆 ${res.flashbackCount} 条 · 年表 ${res.eventCount} 条${syncMsg}`, 'ok');
                } else if (res?.skippedLocked) {
                    showToast('timeline.md 已锁定，未作修改');
                } else if (res?.rejectedShrink) {
                    showToast('模型缩减条目过多，已触发防丢失拦截跳过', 'warn');
                } else {
                    showToast('当前时间线与人物档案均无需调整');
                }
            } catch (err) {
                showToast(`时间线回填失败：${err?.message || err}`, 'danger');
            }
            renderRunner(container);
        };
        maintSection.querySelector('#wc-timeline-org-btn')?.addEventListener('click', () => triggerTimelineOrg('recent'));
        maintSection.querySelector('#wc-timeline-org-all-btn')?.addEventListener('click', () => triggerTimelineOrg('all'));
        maintSection.querySelector('#wc-merge-arc-btn')?.addEventListener('click', async () => {
            if (!window.confirm(`确定将 ${legacyArchiveCount} 个旧版 *-archive.md 归档页里的全部事实无损合回对应人物主页，并清理归档拆页吗？（一笔独立提交，可在时光机回滚）`)) return;
            synthStatusCache = { commitId: null, at: 0, status: null };
            try {
                const { report } = await app.jobQueue.runMergeArchivesPass();
                const total = report.reduce((acc, r) => acc + r.restored, 0);
                showToast(report.length ? `已合回 ${report.length} 名角色（恢复 ${total} 条事实）` : '无需合并');
            } catch (err) {
                showToast(`合并失败：${err?.message || err}`);
            }
            renderRunner(container);
        });
        frag.appendChild(maintSection);

        // 原子替换整个容器，物理杜绝并发叠加重复卡片
        if (mySeq !== renderSeq) return;
        container.replaceChildren(frag);

        // 挂载画像刷新常驻状态条与跨页签实时订阅
        updateProfileCardDOM(container, vaultId, { staleCount: batchCapNote, hasApi });
        unsubProfileState = subscribeProfileRunState(vaultId, () => {
            if (!container.isConnected) {
                clearSideEffects();
                return;
            }
            updateProfileCardDOM(container, vaultId, { staleCount: batchCapNote, hasApi });
        });

        // 正在等待副模型响应时，每秒刷新等待秒数，避免用户误判卡死
        if (qState.activeApiMeta) {
            waitTickTimer = setInterval(() => {
                if (!container.isConnected) {
                    clearSideEffects();
                    return;
                }
                const metaNow = app.jobQueue.getState().activeApiMeta;
                const reasonEl = container.querySelector('[data-backlog-reason]');
                if (metaNow && reasonEl) {
                    reasonEl.textContent = metaNow.reason;
                } else if (!metaNow && waitTickTimer) {
                    clearInterval(waitTickTimer);
                    waitTickTimer = null;
                }
            }, 1000);
        }

        // 初始渲染后把展开的日志框滚到底部
        const logBox = container.querySelector('[data-runner-logbox]');
        if (logBox && !logBox.hidden) {
            smartScrollBottom(logBox, true);
        }
    }

    // 零重建增量日志更新：收到 log 事件时仅刷新日志文本、进度条与状态词，保留用户滚动位置/自动贴底
    renderRunner.onLogUpdate = (container, ev) => {
        if (!container) return;
        const logs = Array.isArray(ev?.logs) ? ev.logs : app.jobQueue.getState().logs;
        const logBox = container.querySelector('[data-runner-logbox]');
        if (logBox) {
            const shouldStick = (logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight) <= 48;
            logBox.textContent = logs.join('\n') || '等待任务日志…';
            if (!logBox.hidden && shouldStick) {
                logBox.scrollTop = logBox.scrollHeight;
            }
        }
        const lastPreview = container.querySelector('[data-runner-lastlog]');
        if (lastPreview && logs.length) {
            lastPreview.textContent = logs[logs.length - 1];
        }
        const taskTag = container.querySelector('[data-runner-task-tag]');
        if (taskTag && ev?.activeTaskLabel) {
            taskTag.textContent = ev.activeTaskLabel;
        }
        const progFill = container.querySelector('[data-runner-progress]');
        if (progFill && typeof ev?.progress === 'number') {
            progFill.style.width = `${Math.max(4, ev.progress)}%`;
        }
        const statusVal = container.querySelector('[data-runner-status]');
        if (statusVal && ev?.isRunning) {
            statusVal.textContent = `${ev.activeTaskLabel?.split(' (')[0] || '编译中'} ${ev.progress ?? 0}%`;
        }
        const reasonEl = container.querySelector('[data-backlog-reason]');
        if (reasonEl && ev?.activeApiMeta) {
            const m = ev.activeApiMeta;
            reasonEl.textContent = m.reason;
        }
    };

    return renderRunner;
}
