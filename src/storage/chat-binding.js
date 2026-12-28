// 宿主聊天上下文绑定守卫：在异步 WASM 与存储操作期间确保指针与聊天引用稳定，防止误覆盖或串库写入。

function hasWikicorePointer(meta) {
    return Boolean(
        meta?.wikicore
        && typeof meta.wikicore === 'object'
        && !Array.isArray(meta.wikicore)
        && Object.keys(meta.wikicore).length > 0
    );
}

function resolveAutoInitThreshold(getAutoInitThreshold) {
    if (typeof getAutoInitThreshold !== 'function') return 20;
    const raw = Number(getAutoInitThreshold());
    if (!Number.isFinite(raw) || raw < 0) return 20;
    return Math.floor(raw);
}

export function captureChat(getCtx) {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.chat) || !ctx.chatMetadata || typeof ctx.chatMetadata !== 'object' || Array.isArray(ctx.chatMetadata)) return null;
    let id;
    try { id = ctx.getCurrentChatId?.(); } catch { return null; }
    if (typeof ctx.getCurrentChatId === 'function' && !id) return null;
    return { ctx, id: String(id || ctx.chatId || ctx.chatMetadata.chat_id || ''), chat: ctx.chat, meta: ctx.chatMetadata };
}

export function sameChat(a, b) {
    return !!a && !!b && a.id === b.id && a.chat === b.chat && a.meta === b.meta;
}

export function createChatBinding({
    getCtx,
    vcs,
    countFloors,
    getAutoInitThreshold = () => 20,
    onStatus = () => {},
    delay = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
    let owner = null;
    let gen = 0;
    let tail = Promise.resolve();
    let state = { blocked: true, status: 'loading', message: '等待聊天完整加载…', code: '' };
    const report = (status, message, blocked = true, code = '') => {
        state = { status, message, blocked, code };
        onStatus(state);
        return state;
    };
    const current = () => sameChat(owner, captureChat(getCtx));

    async function persist(pointer, binding = false) {
        const captured = owner;
        if (
            (!binding && state.blocked && state.status !== 'save-failed')
            || !current()
            || !pointer?.head_commit
            || pointer.head_commit !== vcs.activeHeadCommitId
            || pointer.vault_id !== vcs.activeVaultId
        ) {
            throw new Error('聊天或 Wiki 版本已变化，拒绝保存旧指针');
        }
        captured.meta.wikicore = pointer;
        try {
            if (typeof captured.ctx.saveMetadata !== 'function') throw new Error('宿主没有 saveMetadata 接口');
            await captured.ctx.saveMetadata();
            if (!sameChat(captured, captureChat(getCtx))) throw new Error('保存期间聊天已切换');
        } catch (err) {
            if (sameChat(captured, captureChat(getCtx))) {
                report(
                    'save-failed',
                    `Wiki 数据已保存在本地，宿主指针未确认保存：${err.message}。请重试，不要新建库。`,
                    true,
                    'SAVE_FAILED'
                );
            }
            throw err;
        }
    }

    function request() {
        const myGen = ++gen;
        const pendingSave = state.status === 'save-failed' && current() ? owner.meta.wikicore : null;
        owner = null;
        report('loading', '等待聊天完整加载…');
        vcs.activeVaultId = null;
        vcs.activeHeadCommitId = null;

        const run = async () => {
            if (myGen !== gen) return { status: 'stale-superseded' };
            const first = captureChat(getCtx);
            const signature = first && `${first.chat.length}:${JSON.stringify(first.meta.wikicore || null)}`;
            await delay(350);
            const later = captureChat(getCtx);
            if (myGen !== gen) return { status: 'stale-superseded' };
            if (!sameChat(first, later) || signature !== `${later.chat.length}:${JSON.stringify(later.meta.wikicore || null)}`) {
                return report('loading', '聊天或元数据仍在加载，请稍后重试。');
            }
            // 无指针且 0 楼时暂不抢建空库，等待首条消息与元数据稳定；若已有残缺指针则立即交由保护态处理
            if (!later.chat.length && !hasWikicorePointer(later.meta)) {
                return report('loading', '等待首条消息及聊天元数据加载完成，暂不建立空库。', true, 'empty-chat');
            }
            owner = later;
            try {
                const autoInitThreshold = resolveAutoInitThreshold(getAutoInitThreshold);
                // 传入浅拷贝，防止 MiniVCS 初始化过程直接改写已被切换淘汰的宿主对象
                const result = await vcs.bindChatContext({
                    chatMetadata: { ...later.meta },
                    validFloorCount: countFloors(later.chat),
                    autoInitThreshold,
                    persistMetadata: async (pointer) => {
                        if (myGen !== gen) throw new Error('聊天已切换');
                        await persist(pointer, true);
                    }
                });
                if (myGen !== gen || !current()) {
                    vcs.activeVaultId = null;
                    vcs.activeHeadCommitId = null;
                    return { status: 'stale-superseded' };
                }
                if (pendingSave && result.status === 'bound') {
                    await persist(pendingSave, true);
                }
                report(result.status, '', false);
                return result;
            } catch (err) {
                if (myGen !== gen) return { status: 'stale-superseded' };
                if (state.status === 'save-failed') return state;
                vcs.activeVaultId = null;
                vcs.activeHeadCommitId = null;
                return report('recovery-required', err?.message || String(err), true, err?.code || 'WIKI_RECOVERY_REQUIRED');
            }
        };

        tail = tail.catch(() => {}).then(run);
        return tail;
    }

    async function rebindRecovered(pointer, { expectedMeta = null, expectedGen = undefined, getCurrentGen = null } = {}) {
        if (state.status !== 'recovery-required') {
            throw new Error('当前不在待恢复保护态，拒绝强制重绑指针');
        }
        const live = captureChat(getCtx);
        if (!live || !expectedMeta || live.meta !== expectedMeta) {
            throw new Error('聊天已切换或尚未就绪，拒绝替换原指针');
        }
        if (expectedGen !== undefined && typeof getCurrentGen === 'function' && getCurrentGen() !== expectedGen) {
            throw new Error('切聊代次已变化，拒绝替换新聊天指针');
        }
        if (
            !pointer
            || typeof pointer !== 'object'
            || !pointer.head_commit
            || !pointer.vault_id
            || pointer.head_commit !== vcs.activeHeadCommitId
            || pointer.vault_id !== vcs.activeVaultId
        ) {
            throw new Error('待绑定的备份指针无效或与当前本地提交不一致');
        }
        if (typeof live.ctx.saveMetadata !== 'function') {
            throw new Error('宿主没有 saveMetadata 接口');
        }

        // 递增绑定代次，让此前在途的自动绑定请求全部失效
        gen += 1;
        const previousPointer = live.meta.wikicore;
        owner = live;
        live.meta.wikicore = pointer;
        try {
            await live.ctx.saveMetadata();
            if (!sameChat(live, captureChat(getCtx))) {
                throw new Error('保存期间聊天已切换');
            }
            if (expectedGen !== undefined && typeof getCurrentGen === 'function' && getCurrentGen() !== expectedGen) {
                throw new Error('保存期间切聊代次已变化');
            }
        } catch (err) {
            if (sameChat(live, captureChat(getCtx))) {
                report(
                    'save-failed',
                    `备份已写入本地，宿主指针未确认保存：${err.message}。请重试，不要新建库。`,
                    true,
                    'SAVE_FAILED'
                );
            }
            throw err;
        }
        report('bound', '', false);
        return { status: 'bound', previousPointer, pointer };
    }

    return {
        request,
        persist,
        rebindRecovered,
        getStatus: () => state,
        canUse: () => !state.blocked && current()
    };
}
