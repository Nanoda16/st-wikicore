// 加载保护门禁与长档恢复引导卡：切聊或加载异常时保护库内容页签，同时放行全局设置与备份恢复通道。

export function formatHeaderLoadBadge(status) {
    if (!status) return '未绑定';
    if (!status.blocked) return '';
    if (status.status === 'recovery-required') return '待恢复';
    if (status.status === 'save-failed') return '指针未确认';
    if (status.code === 'empty-chat') return '等待首条消息';
    if (status.status === 'loading') return '加载保护中';
    return '未绑定';
}

function buildDiagnosticsContent(diag) {
    const lines = [];
    const ptr = diag?.pointer || {};
    const counts = diag?.storageCounts || {};
    lines.push(`当前状态：${diag?.status || 'unknown'}`);
    lines.push(`存储后端：${diag?.backend || 'unknown'}`);
    lines.push(`pointer.vault_id：${ptr.vault_id || '（无）'}`);
    lines.push(`pointer.head_commit：${ptr.head_commit || '（无）'}`);
    if (ptr.compiled_through !== null && ptr.compiled_through !== undefined) {
        lines.push(`pointer.compiled_through：F${ptr.compiled_through}`);
    }
    if (ptr.floor_offset) {
        lines.push(`pointer.floor_offset：${ptr.floor_offset}`);
    }
    if (ptr.head_commit) {
        lines.push(`目标提交本地存在：${diag?.headCommitExists ? '是' : '否'}`);
        if (diag?.headVaultMatched === false) {
            lines.push('vault_id 匹配校验：不匹配');
        }
        if (diag?.headCommitExists) {
            lines.push(`版本树文件数：${diag?.headTreeFileCount ?? 0}，缺失正文块：${diag?.missingBlobCount ?? 0}`);
        }
    }
    if (diag?.errorSummary) {
        lines.push(`错误摘要：${diag.errorSummary}`);
    }
    lines.push(
        `本地存储概览：commits=${counts.commits ?? 0} / blobs=${counts.blobs ?? 0} / snapshots=${counts.snapshots ?? 0} / jobs_reviews=${counts.jobs_reviews ?? 0}`
    );
    if (Array.isArray(diag?.missingBlobSamples) && diag.missingBlobSamples.length > 0) {
        lines.push(`缺失块示例：${diag.missingBlobSamples.join('；')}`);
    }
    if (diag?.diagnosticError) {
        lines.push(`诊断采集提示：${diag.diagnosticError}`);
    }
    lines.push('说明：诊断信息仅含版本标识与数量统计，不包含 API Key 或聊天正文。');
    return lines.join('\n');
}

function createRecoveryCard(app, status, { mode = 'block' } = {}) {
    const card = document.createElement('section');
    card.className = 'wc-section wc-recovery-card';
    card.setAttribute('role', 'status');
    card.setAttribute('data-status', status?.status || 'loading');
    card.setAttribute('data-mode', mode);

    const title = document.createElement('h3');
    title.className = 'wc-section-title';
    const lead = document.createElement('p');
    const detail = document.createElement('p');
    detail.className = 'wc-muted';

    if (status?.code === 'empty-chat') {
        title.textContent = '这是一个新聊天';
        lead.textContent = '发送第一条消息后，WikiCore 会重新检查聊天并准备记忆库。';
        detail.textContent = '现在可以先设置接口和提示约束。';
    } else if (status?.status === 'recovery-required') {
        title.textContent = '记忆库未能完整载入，已进入保护模式';
        lead.textContent = '你的本地记忆数据通常仍在，系统已原样保留当前聊天指针，不会覆盖或新建空库。';
        detail.textContent = status.message || '请先尝试重新读取当前聊天；若仍失败，可前往备份与恢复或展开本地库诊断。';
    } else if (status?.status === 'save-failed') {
        title.textContent = '本地数据已保存，宿主指针未确认';
        lead.textContent = '本次记忆库数据已写入本地存储，请重试保存指针，不要新建空库覆盖。';
        detail.textContent = status.message || '宿主未确认写入聊天元数据指针，请稍后重试。';
    } else {
        title.textContent = '正在读取当前聊天的记忆库';
        lead.textContent = mode === 'banner'
            ? '聊天或元数据仍在加载，下方全局设置与备份恢复通道可继续正常使用。'
            : '聊天或元数据仍在加载；为避免误写，当前页签暂处于只读保护。';
        detail.textContent = status?.message || '等待宿主完成聊天数据载入后将自动恢复。';
    }

    const actions = document.createElement('div');
    actions.className = 'wc-recovery-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'wc-btn wc-btn-primary wc-btn-sm';
    retryBtn.textContent = status?.status === 'save-failed' ? '重试保存指针' : '重新读取当前聊天';

    const backupBtn = document.createElement('button');
    backupBtn.type = 'button';
    backupBtn.className = 'wc-btn wc-btn-sm';
    backupBtn.textContent = '前往备份与恢复';

    const diagBtn = document.createElement('button');
    diagBtn.type = 'button';
    diagBtn.className = 'wc-btn wc-btn-sm';
    diagBtn.setAttribute('aria-expanded', 'false');
    diagBtn.textContent = '查看本地库诊断';

    const diagBox = document.createElement('pre');
    diagBox.className = 'wc-recovery-diag wc-mono';
    diagBox.hidden = true;

    retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        try {
            await app.handleChatChanged?.();
        } catch (err) {
            detail.textContent = String(err?.message || err);
        } finally {
            retryBtn.disabled = false;
            app.workspace?.refreshActiveTab?.();
        }
    });

    backupBtn.addEventListener('click', () => {
        if (typeof app.openBackupRestoreTab === 'function') {
            app.openBackupRestoreTab();
            return;
        }
        app.workspace?.selectTab?.('review');
    });

    diagBtn.addEventListener('click', async () => {
        const willOpen = diagBox.hidden;
        diagBox.hidden = !willOpen;
        diagBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        diagBtn.textContent = willOpen ? '收起本地库诊断' : '查看本地库诊断';
        if (!willOpen) return;

        diagBox.textContent = '正在采集本地脱敏诊断…';
        try {
            const diag = typeof app.getLocalVaultDiagnostics === 'function'
                ? await app.getLocalVaultDiagnostics()
                : { status: status?.status || 'unknown', errorSummary: status?.message || '' };
            diagBox.textContent = buildDiagnosticsContent(diag);
        } catch (err) {
            diagBox.textContent = `诊断读取失败：${err?.message || err}`;
        }
    });

    actions.append(retryBtn, backupBtn, diagBtn);
    card.append(title, lead, detail, actions, diagBox);
    return card;
}

export function guardVaultTab(app, renderer, options = {}) {
    const mode = options?.mode === 'banner' ? 'banner' : 'block';
    let liveMount = null;
    let mountedVault;

    const guarded = (panel, payload) => {
        const status = app.getChatLoadStatus?.();
        const vault = app.vcs?.activeVaultId;
        if (!status?.blocked && liveMount && mountedVault === vault && liveMount.parentNode === panel && panel.childElementCount === 1) {
            return renderer(liveMount, payload);
        }
        mountedVault = vault;
        if (status?.blocked) {
            const card = createRecoveryCard(app, status, { mode });
            if (mode === 'block') {
                liveMount = null;
                panel.replaceChildren(card);
                return;
            }
            // banner 模式：顶部挂载恢复引导卡，同时保留独立的 liveMount 供备份恢复或全局配置区正常运行
            const mount = document.createElement('div');
            mount.style.display = 'contents';
            liveMount = mount;
            panel.replaceChildren(card, mount);
            return renderer(mount, payload);
        }

        const mount = document.createElement('div');
        mount.style.display = 'contents';
        liveMount = mount;
        panel.replaceChildren(mount);
        return renderer(mount, payload);
    };

    guarded.onLogUpdate = (_, ev) => {
        if (!liveMount?.isConnected) return;
        if (mode === 'block' && app.getChatLoadStatus?.()?.blocked) return;
        renderer.onLogUpdate?.(liveMount, ev);
    };

    return guarded;
}
