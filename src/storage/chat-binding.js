// Host context references must remain stable across async WASM/storage operations.
export function captureChat(getCtx) {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.chat) || !ctx.chatMetadata || typeof ctx.chatMetadata !== 'object' || Array.isArray(ctx.chatMetadata)) return null;
    let id;
    try { id = ctx.getCurrentChatId?.(); } catch { return null; }
    if (typeof ctx.getCurrentChatId === 'function' && !id) return null;
    return { ctx, id: String(id || ctx.chatId || ctx.chatMetadata.chat_id || ''), chat: ctx.chat, meta: ctx.chatMetadata };
}
export function sameChat(a,b) {
    return !!a && !!b && a.id === b.id && a.chat === b.chat && a.meta === b.meta;
}
export function createChatBinding({getCtx, vcs, countFloors, onStatus = () => {}, delay = ms => new Promise(r => setTimeout(r,ms))}) {
    let owner = null, gen = 0, tail = Promise.resolve(), state = {blocked:true,status:'loading',message:'等待聊天完整加载…'};
    const report = (status,message,blocked=true) => { state = {status,message,blocked}; onStatus(state); return state; };
    const current = () => sameChat(owner,captureChat(getCtx));
    async function persist(pointer, binding = false) {
        const captured = owner;
        if ((!binding && state.blocked && state.status !== 'save-failed') || !current() || !pointer?.head_commit || pointer.head_commit !== vcs.activeHeadCommitId || pointer.vault_id !== vcs.activeVaultId) throw new Error('聊天或 Wiki 版本已变化，拒绝保存旧指针');
        captured.meta.wikicore = pointer;
        try {
            if (typeof captured.ctx.saveMetadata !== 'function') throw new Error('宿主没有 saveMetadata 接口');
            await captured.ctx.saveMetadata();
            if (!sameChat(captured,captureChat(getCtx))) throw new Error('保存期间聊天已切换');
        } catch (err) {
            if (sameChat(captured,captureChat(getCtx))) report('save-failed',`Wiki 数据已保存在本地，宿主指针未确认保存：${err.message}。请重试，不要新建库。`);
            throw err;
        }
    }
    function request() {
        const myGen = ++gen;
        const pendingSave = state.status === 'save-failed' && current() ? owner.meta.wikicore : null;
        owner = null;
        report('loading','等待聊天完整加载…');
        vcs.activeVaultId = null; vcs.activeHeadCommitId = null;
        const run = async () => {
            if (myGen !== gen) return {status:'stale-superseded'};
            const first = captureChat(getCtx);
            const signature = first && `${first.chat.length}:${JSON.stringify(first.meta.wikicore || null)}`;
            await delay(350);
            const later = captureChat(getCtx);
            if (myGen !== gen) return {status:'stale-superseded'};
            if (!sameChat(first,later) || signature !== `${later.chat.length}:${JSON.stringify(later.meta.wikicore || null)}`) return report('loading','聊天或元数据仍在加载，请稍后重试。');
            if (!later.chat.length && !later.meta.wikicore?.head_commit) return report('loading','等待首条消息及聊天元数据加载完成，暂不建立空库。');
            owner = later;
            try {
                // A detached copy prevents MiniVCS initialization from mutating a superseded host context.
                const result = await vcs.bindChatContext({chatMetadata:{...later.meta}, validFloorCount:countFloors(later.chat),autoInitThreshold:-1, persistMetadata:async pointer=>{
                    if (myGen !== gen) throw new Error('聊天已切换');
                    await persist(pointer,true);
                }});
                if (myGen !== gen || !current()) {vcs.activeVaultId=null; vcs.activeHeadCommitId=null; return {status:'stale-superseded'};}
                if (pendingSave && result.status === 'bound') await persist(pendingSave,true);
                report(result.status,'',false);
                return result;
            } catch(err) {
                if (myGen !== gen) return {status:'stale-superseded'};
                if (state.status === 'save-failed') return state;
                vcs.activeVaultId=null; vcs.activeHeadCommitId=null;
                return report('recovery-required',err.message || String(err));
            }
        };
        tail = tail.catch(()=>{}).then(run);
        return tail;
    }
    return {request,persist,getStatus:()=>state,canUse:()=>!state.blocked && current()};
}
