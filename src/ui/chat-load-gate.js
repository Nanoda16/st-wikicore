// Keep mutation controls and stale page content detached while the host is binding or recovering.
// A renderer that finishes late may paint its detached mount, never the active chat's panel.
export function guardVaultTab(app, renderer) {
    let liveMount;
    const guarded = (panel, payload) => {
        const status = app.getChatLoadStatus?.();
        if (status?.blocked) {
            liveMount = null;
            const note = document.createElement('section'); note.className = 'wc-section';
            note.setAttribute('role', 'status');
            const title = document.createElement('h3'); title.textContent = '当前聊天的记忆库尚未就绪';
            const body = document.createElement('p'); body.textContent = status.message || '聊天正在加载；为避免误写，暂不提供编译、编辑和审批操作。';
            const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'wc-btn'; retry.textContent = '重新读取当前聊天';
            retry.onclick = async () => {
                retry.disabled = true;
                try { await app.handleChatChanged(); }
                catch (err) { body.textContent = String(err?.message || err); }
                finally { retry.disabled = false; app.workspace?.refreshActiveTab(); }
            };
            note.append(title, body, retry); panel.replaceChildren(note); return;
        }
        liveMount = document.createElement('div'); liveMount.style.display = 'contents';
        panel.replaceChildren(liveMount);
        return renderer(liveMount, payload);
    };
    guarded.onLogUpdate = (_, ev) => {
        if (liveMount?.isConnected && !app.getChatLoadStatus?.()?.blocked) renderer.onLogUpdate?.(liveMount, ev);
    };
    return guarded;
}
