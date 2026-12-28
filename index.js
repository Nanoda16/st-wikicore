// ST-WikiCore 扩展主入口：探测 SillyTavern / TauriTavern 宿主、初始化存储与 WASM、挂载 generate_interceptor 与工作台 UI

import { SettingsStore } from './src/config/settings-store.js';
import { EmbeddingIndex } from './src/engine/embedding-index.js';
import { VaultManager } from './src/engine/vault-manager.js';
import { ReadPipeline } from './src/read-path/interceptor.js';
import { DecisionRouter } from './src/read-path/decision-router.js';
import { createStorageAdapter } from './src/storage/adapter.js';
import { captureChat, createChatBinding } from './src/storage/chat-binding.js';
import { MiniVCS } from './src/storage/mini-vcs.js';
import { createApiTab } from './src/ui/tab-api.js';
import { createInjectionTab } from './src/ui/tab-injection.js';
import { createPromptsTab } from './src/ui/tab-prompts.js';
import { createRunnerTab } from './src/ui/tab-runner.js';
import { createAgentTab } from './src/ui/tab-agent.js';
import { createReviewHistoryTab } from './src/ui/tab-review-history.js';
import { createWikiEditorTab } from './src/ui/tab-wiki-editor.js';
import { formatHeaderLoadBadge, guardVaultTab } from './src/ui/chat-load-gate.js';
import { createGuideTab } from './src/ui/tab-guide.js';
import { mountExtensionDrawer } from './src/ui/extension-drawer.js';
import { mountSendStatusBar } from './src/ui/send-status-bar.js';
import { mountTopPill, registerNativeQuickReply } from './src/ui/top-pill.js';
import { WorkspaceDialog, showToast } from './src/ui/workspace-dialog.js';
import { CompileJobQueue } from './src/write-path/job-queue.js';
import { fetchAtRequestTime } from './src/write-path/api-client.js';
import { purgeFloorRangeFromFiles } from './src/write-path/merger.js';
import { commitVaultTransaction } from './src/write-path/vault-transaction.js';
import { createFloorSpace, totalFloors } from './src/engine/floors.js';

function getSillyTavernContext() {
    if (typeof window !== 'undefined' && typeof window.SillyTavern?.getContext === 'function') {
        return window.SillyTavern.getContext();
    }
    return null;
}

export async function bootstrapWikiCoreApp({
    stContextOverride = null,
    pillContainer = null,
    extDrawerContainer = null,
    statusBarContainer = null,
    fetchImpl = fetchAtRequestTime,
    forceMemoryStorage = false
} = {}) {
    const getCtx = () => stContextOverride || getSillyTavernContext();

    // 1. 初始化多端存储适配器（优先 TauriTavern extension.store，否则 IndexedDB）与配置
    const storage = await createStorageAdapter({ forceMemory: forceMemoryStorage });
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();

    // 2. 初始化单线程 wikicore.wasm 引擎与内容寻址 Mini-VCS
    const vaultManager = new VaultManager();
    await vaultManager.init();
    const vcs = new MiniVCS(storage, vaultManager);

    const getMessages = () => {
        const ctx = getCtx();
        return Array.isArray(ctx?.chat) ? ctx.chat : [];
    };

    const getChatMetadata = () => getCtx()?.chatMetadata || null;

    const getCharacterInfo = () => {
        const ctx = getCtx();
        const ch = ctx?.characters?.[ctx?.characterId];
        return {
            characterName: ch?.name || ctx?.name2 || 'vault'
        };
    };

    let retryTimer = null;
    let retryCount = 0;
    const binding = createChatBinding({
        getCtx,
        vcs,
        countFloors: totalFloors,
        getAutoInitThreshold: () => 20,
        onStatus(state) {
            if (state.status === 'recovery-required' || state.status === 'save-failed') {
                jobQueue._pushLog(`⚠ ${state.message}`);
                showToast(
                    state.status === 'recovery-required'
                        ? '记忆库未能完整载入，已进入保护模式并保留原指针'
                        : '宿主指针未确认保存，请在恢复卡中重试',
                    'warn'
                );
            }
            const badge = formatHeaderLoadBadge(state);
            if (badge) app.workspace?.setHeaderMeta(badge);
        }
    });
    const persistMetadataPointer = pointer => binding.persist(pointer);

    // 3. 初始化外接向量缓存、可选条件式决策路由、只读检索管线与持久化断点编译队列
    const embeddingIndex = new EmbeddingIndex({ storage, settingsStore, fetchImpl });
    const decisionRouter = new DecisionRouter({ settingsStore, fetchImpl, stContextProvider: getCtx });
    const readPipeline = new ReadPipeline({ vaultManager, vcs, settingsStore, embeddingIndex, decisionRouter });
    const jobQueue = new CompileJobQueue({
        storage,
        settingsStore,
        vcs,
        vaultManager,
        embeddingIndex,
        fetchImpl,
        stContextProvider: getCtx
    });
    jobQueue.setMessageProvider(getMessages);
    jobQueue.setCommitPersistCallback(async (commit) => {
        await persistMetadataPointer(vcs.buildMetadataPointer(commit));
    });
    await jobQueue.loadPersisted();
    jobQueue.bindVisibilityRecovery();

    let needsColdStart = false;
    let chatBindGen = 0; // 切聊代次锁：快速连续切换聊天时丢弃过期绑定，防并发重建 WASM 互踩
    let lastPromptedDriftKey = '';
    let isPromptingDrift = false;

    const app = {
        storage,
        settingsStore,
        vaultManager,
        vcs,
        embeddingIndex,
        readPipeline,
        jobQueue,
        fetchImpl,
        getMessages,
        getChatMetadata,
        getCharacterInfo,
        getStContext: () => (jobQueue.stContextProvider ? jobQueue.stContextProvider() : null),
        persistMetadataPointer,
        getChatLoadStatus: binding.getStatus,
        captureChatBindContext() {
            const captured = captureChat(getCtx);
            return {
                gen: chatBindGen,
                meta: captured?.meta || null,
                loadStatus: binding.getStatus()
            };
        },
        async rebindRecoveredVault(pointer, guard = {}) {
            const expectedMeta = guard?.meta ?? guard?.expectedMeta ?? null;
            const expectedGen = guard?.gen ?? guard?.expectedGen;
            const res = await binding.rebindRecovered(pointer, {
                expectedMeta,
                expectedGen,
                getCurrentGen: () => chatBindGen
            });
            await app.syncStatus();
            return res;
        },
        openBackupRestoreTab() {
            if (app.workspace?.dialog && !app.workspace.dialog.open && typeof app.workspace.open === 'function') {
                app.workspace.open('review');
            } else {
                app.workspace?.selectTab?.('review');
            }
            const scrollToBackup = (attempt = 0) => {
                if (typeof document === 'undefined') return;
                const target = document.querySelector('[data-section="backup-restore"]')
                    || document.querySelector('#wc-export-zip')?.closest?.('.wc-section');
                if (target) {
                    target.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                    if (!target.hasAttribute?.('tabindex')) target.setAttribute?.('tabindex', '-1');
                    target.focus?.({ preventScroll: true });
                    return;
                }
                if (attempt < 8) {
                    setTimeout(() => scrollToBackup(attempt + 1), 60);
                }
            };
            scrollToBackup();
        },
        async getLocalVaultDiagnostics() {
            const loadStatus = binding.getStatus();
            const rawPtr = getChatMetadata()?.wikicore;
            const ptr = rawPtr && typeof rawPtr === 'object' && !Array.isArray(rawPtr) ? rawPtr : null;
            const diag = {
                status: loadStatus?.status || 'unknown',
                blocked: Boolean(loadStatus?.blocked),
                errorSummary: String(loadStatus?.message || '').slice(0, 300),
                backend: storage.getBackendName?.() || 'unknown',
                pointer: {
                    vault_id: ptr?.vault_id || '',
                    head_commit: ptr?.head_commit || '',
                    compiled_through: ptr?.compiled_through ?? null,
                    floor_offset: ptr?.floor_offset ?? null
                },
                storageCounts: {
                    commits: 0,
                    blobs: 0,
                    snapshots: 0,
                    jobs_reviews: 0
                },
                headCommitExists: false,
                headVaultMatched: null,
                headTreeFileCount: 0,
                missingBlobCount: 0,
                missingBlobSamples: [],
                diagnosticError: ''
            };
            try {
                // 仅读取表键名做数量与存在性校验，绝不读取 secrets 表或聊天正文
                const safeKeys = async (table) => {
                    try {
                        const list = await storage.keys(table);
                        return Array.isArray(list) ? list : [];
                    } catch {
                        return [];
                    }
                };
                const [commitKeys, blobKeys, snapshotKeys, reviewKeys] = await Promise.all([
                    safeKeys('commits'),
                    safeKeys('blobs'),
                    safeKeys('snapshots'),
                    safeKeys('jobs_reviews')
                ]);
                diag.storageCounts = {
                    commits: commitKeys.length,
                    blobs: blobKeys.length,
                    snapshots: snapshotKeys.length,
                    jobs_reviews: reviewKeys.length
                };
                if (ptr?.head_commit) {
                    const targetCommit = await vcs.getCommit(ptr.head_commit);
                    if (targetCommit) {
                        diag.headCommitExists = true;
                        diag.headVaultMatched = !ptr.vault_id || targetCommit.vaultId === ptr.vault_id;
                        const entries = Object.entries(targetCommit.tree || {});
                        diag.headTreeFileCount = entries.length;
                        const blobKeySet = new Set(blobKeys);
                        for (const [relPath, sha] of entries) {
                            if (!sha) continue;
                            if (!blobKeySet.has(String(sha))) {
                                diag.missingBlobCount += 1;
                                if (diag.missingBlobSamples.length < 5) {
                                    diag.missingBlobSamples.push(`${relPath} (${String(sha).slice(0, 8)})`);
                                }
                            }
                        }
                    }
                }
            } catch (err) {
                diag.diagnosticError = String(err?.message || err).slice(0, 200);
            }
            return diag;
        },
        async initializeEmptyWiki() {
            const meta = getChatMetadata(), gen = chatBindGen;
            const same = () => binding.canUse() && chatBindGen === gen && meta && meta === getChatMetadata() && !Object.keys(meta.wikicore || {}).length;
            if (!same() || vcs.activeHeadCommitId || vcs._writeDepth) throw new Error('聊天尚未就绪或已有关联的 Wiki，请重新读取');
            const commit = await vcs.initializeNewVault();
            if (!same() || vcs.activeHeadCommitId !== commit.commitId) throw new Error('当前聊天或 Wiki 已变化，未绑定新库');
            await persistMetadataPointer(vcs.buildMetadataPointer(commit));
        },
        async commitFilesMutation({
            prevFiles = null,
            expectedHeadId = undefined,
            expectedVaultId = undefined,
            filesMap,
            summary = '',
            source = 'manual-edit',
            floorRange = null,
            compiledThrough = null,
            stagingVault = null,
            removedPromiseMode = 'delete',
            syncEmbeddings = true
        } = {}) {
            if (!binding.canUse()) throw new Error('聊天记忆尚未完整加载，请重试绑定');
            const originMeta = getChatMetadata(), originGen = chatBindGen;
            const originVault = expectedVaultId ?? vcs.activeVaultId;
            const originHead = expectedHeadId ?? vcs.activeHeadCommitId;
            const isContextValid = () => originGen === chatBindGen && binding.canUse() &&
                getChatMetadata() === originMeta && vcs.activeVaultId === originVault;
            const head = await vcs.getHeadCommit();
            if (!head || !isContextValid() || head.commitId !== originHead || head.vaultId !== originVault) {
                throw new Error('Wiki 版本或聊天已变化；未写入，请基于当前版本重试');
            }
            const baseFiles = prevFiles || (head ? await vcs.readTreeFiles(head.tree) : {});
            const effCompiled = compiledThrough !== null ? Number(compiledThrough) : Number(head?.compiledThrough || 0);
            const tx = await commitVaultTransaction({
                vcs,
                baseHead: head,
                isContextValid,
                ...(expectedHeadId !== undefined ? { onHeadConflict: 'throw' } : {}),
                baseFiles,
                nextFiles: filesMap,
                reconcileLedger: {
                    enabled: true,
                    removedPromiseMode,
                    currentFloor: effCompiled,
                    onCorrupt: 'preserve'
                },
                commitMeta: {
                    vaultId: head?.vaultId || `vault_${Date.now().toString(36)}`,
                    parentId: head?.commitId || null,
                    floorRange: floorRange || head?.floorRange || [0, 0],
                    compiledThrough: effCompiled,
                    source,
                    summary,
                    stagingVault
                },
                afterCommit: {
                    onPersisted: async (commit) => {
                        await persistMetadataPointer(vcs.buildMetadataPointer(commit));
                    },
                    syncEmbeddings: syncEmbeddings
                        ? (vaultId, committedFiles) => jobQueue._syncEmbeddingsBackground(vaultId, committedFiles, source)
                        : null,
                    onEvent: async () => {
                        await app.syncStatus();
                    }
                }
            });
            if (!tx.committed || !isContextValid()) throw new Error('聊天或 Wiki 版本已变化；请重新打开并核对结果');
            return tx.commit;
        },
        workspace: null,
        topPill: null,
        extDrawer: null,
        sendStatusBar: null,
        async syncStatus() {
            const settings = settingsStore.get();
            const head = await vcs.getHeadCommit();
            const msgs = getMessages();
            const floorSpace = createFloorSpace(head?.floorOffset || 0);
            const validFloors = floorSpace.getLiveBounds(msgs).maxLiveWikiFloor; // 逻辑坐标系口径，兼容 /hide 与搬家前史偏移
            const compiledThrough = Number(head?.compiledThrough ?? 0);
            const qState = jobQueue.getState();
            const hasApi = await settingsStore.hasConfiguredApi();
            const estTokens = readPipeline.lastInspection?.estimatedContextTokens || 0;
            const pageCount = vaultManager.mainVault ? vaultManager.mainVault.stats().page_count : 0;

            needsColdStart = binding.canUse() && !head && validFloors > 0;

            const backendShort = {
                tauritavern: 'TT',
                indexeddb: 'IDB',
                memory: forceMemoryStorage ? 'MEM' : '⚠ 临时内存(请导出备份)'
            }[storage.getBackendName()] || 'DB';

            app.topPill?.update({
                enabled: settings.enabled,
                showQrButton: settings.showQrButton,
                needsColdStart,
                validFloorCount: validFloors,
                compiledThrough,
                estimatedTokens: estTokens,
                pendingReviewCount: qState.pendingReviewCount,
                isRunning: qState.isRunning,
                hasApi,
                theme: settings.theme
            });

            app.extDrawer?.update({
                enabled: settings.enabled,
                showQrButton: settings.showQrButton,
                showSendStatusBar: settings.showSendStatusBar !== false,
                compiledThrough,
                validFloorCount: validFloors,
                pageCount,
                pendingReviewCount: qState.pendingReviewCount,
                needsColdStart,
                hasApi
            });

            app.sendStatusBar?.updateConfig({
                enabled: settings.enabled,
                showSendStatusBar: settings.showSendStatusBar !== false,
                theme: settings.theme
            });

            const loadStatus = binding.getStatus();
            app.workspace?.setReviewCount(qState.pendingReviewCount);
            app.workspace?.setHeaderMeta(
                loadStatus.blocked
                    ? formatHeaderLoadBadge(loadStatus)
                    : (head ? `${backendShort} · F${compiledThrough}/${validFloors}` : `${backendShort} · 未绑定`)
            );
            app.workspace?.applyTheme(settings.theme);
        },
        async handleChatChanged({ retry = false } = {}) {
            const myGen = ++chatBindGen;
            if (!retry) retryCount = 0;
            clearTimeout(retryTimer);
            retryTimer = null;
            app.sendStatusBar?.reset();
            agentTab.stop();
            const loading = binding.request();
            if (['runner', 'wiki', 'agent', 'review', 'injection'].includes(app.workspace?.activeTab)) app.workspace.refreshActiveTab();
            const res = await loading;
            if (myGen !== chatBindGen) return {status:'stale-superseded'};
            const msgs = getMessages();
            if (res.status === 'loading' && res.code !== 'empty-chat' && retryCount++ < 5) {
                retryTimer = setTimeout(() => app.handleChatChanged({retry:true}).catch(console.error), 750);
            }
            needsColdStart = res.status === 'needs-cold-start';
            await app.syncStatus();
            if (myGen !== chatBindGen) {
                return { status: 'stale-superseded' };
            }
            app.workspace?.refreshActiveTab();
            if (res.status === 'bound' && msgs.length > 0 && typeof app.promptAndAlignFloorDrift === 'function') {
                setTimeout(() => {
                    if (myGen === chatBindGen) {
                        app.promptAndAlignFloorDrift().catch(() => {});
                    }
                }, 200);
            }
            return res;
        },
        async promptAndAlignFloorDrift({ forcePrompt = false } = {}) {
            if (isPromptingDrift || !binding.canUse()) return;
            const myGen = chatBindGen;
            isPromptingDrift = true;
            try {
                const msgs = getMessages();
                if (!msgs.length) return;
                const plan = await vcs.inspectFloorDrift(msgs);
                if (myGen !== chatBindGen || !plan.needed) return;
                const driftKey = `${plan.head?.commitId || ''}:${msgs.length}:${plan.safeFloor}`;
                if (!forcePrompt && driftKey === lastPromptedDriftKey) return;
                lastPromptedDriftKey = driftKey;
                const oldThrough = Number(plan.head?.compiledThrough || 0);
                const msgText = plan.mode === 'rollback_ancestor' && plan.ancestorCommit
                    ? `检测到已编译楼层发生删楼或分支切换（${plan.shift.reason}）。\n\n已找到匹配的历史备份（F${plan.safeFloor}），是否一键原样退回该备份并恢复差额隐藏楼层？`
                    : `检测到已编译楼层发生删楼或分支切换（${plan.shift.reason}）。\n\n未找到可用历史备份，是否按楼层精准摘除 F${plan.safeFloor + 1}–F${oldThrough} 之后的记忆并退回进度到 F${plan.safeFloor}？（注：人物当前状态与关系等覆写槽位建议稍后检查或重编最近一批）`;
                jobQueue._pushLog(`⚠ ${plan.shift.reason}`);
                if (typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(msgText)) {
                    if (myGen !== chatBindGen) return;
                    const res = await vcs.alignToFloorDrift(msgs, { purgeFn: purgeFloorRangeFromFiles });
                    if (res.ok && res.commit) {
                        await persistMetadataPointer(vcs.buildMetadataPointer(res.commit));
                        await jobQueue.unhideAfterRollback(res.commit).catch(() => null);
                        jobQueue._pushLog(`✓ ${res.note}`);
                        showToast(res.note, 'ok');
                        await app.syncStatus();
                        app.workspace?.refreshActiveTab();
                    }
                } else {
                    showToast(`检测到楼层偏移（${plan.shift.reason}），可随时去时光机回滚或重编区间`, 'warn');
                }
            } catch { /* ignore */ } finally {
                isPromptingDrift = false;
            }
        }
    };

    // 4. 挂载原生 <dialog> 工作台与 6 大功能页签
    const agentTab = createAgentTab(app);
    const workspace = new WorkspaceDialog({
        settingsStore,
        tabRenderers: {
            runner: guardVaultTab(app, createRunnerTab(app), { mode: 'block' }),
            wiki: guardVaultTab(app, createWikiEditorTab(app), { mode: 'block' }),
            api: createApiTab(app),
            prompts: createPromptsTab(app),
            injection: guardVaultTab(app, createInjectionTab(app), { mode: 'banner' }),
            review: guardVaultTab(app, createReviewHistoryTab(app), { mode: 'banner' }),
            agent: guardVaultTab(app, agentTab, { mode: 'block' }),
            guide: createGuideTab(app)
        }
    });
    app.workspace = workspace;

    const topPill = mountTopPill({
        container: pillContainer,
        settingsStore,
        onClick: () => workspace.open()
    });
    app.topPill = topPill;

    const extDrawer = mountExtensionDrawer({
        app,
        container: extDrawerContainer
    });
    app.extDrawer = extDrawer;

    const sendStatusBar = mountSendStatusBar({
        container: statusBarContainer,
        settingsStore
    });
    app.sendStatusBar = sendStatusBar;
    readPipeline.setStageListener((stage, detail) => {
        sendStatusBar.setStage(stage, detail);
    });

    // 响应队列与版本库变化：
    // - 'log' 事件仅走零重排局部日志追加，绝不重建整页 DOM（彻底根治并发重复卡片、滑动卡死与日志跳顶）
    // - 其他状态变更合并防抖后再同步状态与刷新活跃页签
    let refreshTimer = null;
    const scheduleUiRefresh = () => {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            app.syncStatus();
            if (workspace.dialog?.open && (workspace.activeTab === 'runner' || workspace.activeTab === 'review')) {
                workspace.refreshActiveTab();
            }
        }, 80);
    };
    jobQueue.subscribe((ev) => {
        if (ev?.type === 'log') {
            if (workspace.dialog?.open && workspace.activeTab === 'runner') {
                workspace.notifyTabLog(ev);
            }
            return;
        }
        if (ev?.type === 'failed' && !ev.otherBusy) showToast('编译未完成，请查看概览调度中的失败原因', 'danger');
        scheduleUiRefresh();
    });
    vcs.subscribe(() => {
        app.syncStatus();
    });

    // 5. 注册 SillyTavern generate_interceptor 全局钩子与 /wikicore 斜杠命令（兼容 QR 助手直接调用）
    globalThis.stWikiCoreGenerateInterceptor = async function stWikiCoreGenerateInterceptor(chat, contextSize, abort, type) {
        if (!binding.canUse()) return;
        if (type !== 'quiet' && settingsStore.get().enabled) {
            sendStatusBar.start({ stage: 'starting' });
        }
        const res = await readPipeline.interceptGeneration(chat, contextSize, abort, type, getCtx());
        await app.syncStatus();
        return res;
    };

    const ctxForCmd = getCtx();
    try {
        if (ctxForCmd?.SlashCommandParser?.addCommandObject && ctxForCmd?.SlashCommand?.fromProps) {
            ctxForCmd.SlashCommandParser.addCommandObject(ctxForCmd.SlashCommand.fromProps({
                name: 'wikicore',
                callback: () => {
                    workspace.open();
                    return '';
                },
                helpString: '打开 ST-WikiCore 长期记忆工作台',
                returns: '打开工作台弹窗'
            }));
        } else if (typeof ctxForCmd?.registerSlashCommand === 'function') {
            ctxForCmd.registerSlashCommand('wikicore', () => {
                workspace.open();
                return '';
            }, [], '打开 ST-WikiCore 长期记忆工作台', true, true);
        }
    } catch (err) {
        console.warn('[ST-WikiCore] 注册 /wikicore 斜杠命令跳过:', err);
    }

    // 若用户启用了 QR 入口且酒馆已加载 quickReplyApi，首次自动静默补注册原生 QR 项（兼容 QR 助手美化菜单）
    if (settingsStore.get().showQrButton !== false) {
        setTimeout(() => {
            try { registerNativeQuickReply(); } catch { /* ignore */ }
        }, 1200);
    }

    // 6. 绑定当前聊天上下文与酒馆事件总线
    const ctx = getCtx();
    if (ctx?.eventSource && ctx?.eventTypes) {
        const es = ctx.eventSource;
        const et = ctx.eventTypes;
        const onChatChange = () => app.handleChatChanged().catch((e) => console.error('[ST-WikiCore] CHAT_CHANGED err:', e));
        const onMsgMutate = () => {
            app.syncStatus();
            if (!binding.canUse()) {
                if (binding.getStatus().status === 'loading' && !retryTimer) app.handleChatChanged().catch(console.error);
                return;
            }
            jobQueue.checkAutoTrigger(getMessages()).catch((e) => console.error('[ST-WikiCore] auto trigger err:', e));
        };
        const onGenStart = (type, _options, dryRun) => {
            if (dryRun || type === 'quiet') return;
            sendStatusBar.start({ stage: 'starting' });
        };
        const onStreamToken = () => {
            if (sendStatusBar.getState().active) {
                sendStatusBar.setStage('streaming');
            }
        };
        const onGenEnded = () => {
            sendStatusBar.finish('done');
        };
        const onGenStopped = () => {
            sendStatusBar.finish('stopped');
        };
        const onMsgReceived = () => {
            sendStatusBar.finish('done');
            onMsgMutate();
        };

        const onMsgDeleted = async () => {
            await app.promptAndAlignFloorDrift({ forcePrompt: true });
            onMsgMutate();
        };

        if (et.CHAT_CHANGED) es.on(et.CHAT_CHANGED, onChatChange);
        if (et.GENERATION_STARTED) es.on(et.GENERATION_STARTED, onGenStart);
        if (et.STREAM_TOKEN_RECEIVED) es.on(et.STREAM_TOKEN_RECEIVED, onStreamToken);
        if (et.GENERATION_ENDED) es.on(et.GENERATION_ENDED, onGenEnded);
        if (et.GENERATION_STOPPED) es.on(et.GENERATION_STOPPED, onGenStopped);
        if (et.MESSAGE_RECEIVED) es.on(et.MESSAGE_RECEIVED, onMsgReceived);
        if (et.MESSAGE_EDITED) es.on(et.MESSAGE_EDITED, onMsgMutate);
        if (et.MESSAGE_DELETED) es.on(et.MESSAGE_DELETED, onMsgDeleted);
        if (et.MESSAGE_SWIPED) es.on(et.MESSAGE_SWIPED, onMsgMutate);
    }

    await app.handleChatChanged();

    // 兜底：若用户点击酒馆停止生成按钮但宿主未派发 GENERATION_STOPPED，确保秒表及时停止
    if (typeof document !== 'undefined') {
        document.addEventListener('click', (e) => {
            const stopBtn = e.target?.closest?.('#mes_stop');
            if (stopBtn && sendStatusBar.getState().active) {
                sendStatusBar.finish('stopped');
            }
        }, true);
    }

    globalThis.__ST_WIKICORE_APP__ = app;
    return app;
}

// 在真实 SillyTavern / TauriTavern 环境中自动挂载（沙盒页可通过 window.__ST_WIKICORE_MANUAL_BOOT__ = true 接管启动）
if (typeof window !== 'undefined' && !window.__ST_WIKICORE_MANUAL_BOOT__) {
    const start = () => {
        bootstrapWikiCoreApp().catch((err) => {
            console.error('[ST-WikiCore] 初始化失败（已安全降级不影响主程序）:', err);
        });
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
        start();
    }
}
