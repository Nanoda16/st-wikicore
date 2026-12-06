// SillyTavern 扩展管理界面折叠面板（挂载至 #extensions_settings2 / #extensions_settings，与小白X/酒馆助手对齐）

import { registerNativeQuickReply } from './top-pill.js';
import { showToast } from './workspace-dialog.js';

export function mountExtensionDrawer({ app, container = null }) {
    const root = document.createElement('div');
    root.id = 'st-wikicore-ext-settings';
    root.className = 'extension_container';

    root.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b class="wc-ext-header-title">
                    <span>ST-WikiCore</span>
                    <span class="wc-ext-status-badge" id="wc-ext-badge">就绪</span>
                </b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content wc-ext-drawer-body">
                <label class="checkbox_label wc-ext-check" for="wc-ext-enabled">
                    <input type="checkbox" id="wc-ext-enabled" />
                    <span>启用 ST-WikiCore 长期记忆引擎</span>
                </label>
                <label class="checkbox_label wc-ext-check" for="wc-ext-qr-toggle">
                    <input type="checkbox" id="wc-ext-qr-toggle" />
                    <span>在 QR 快捷栏显示 WikiCore 入口按钮</span>
                </label>
                <label class="checkbox_label wc-ext-check" for="wc-ext-statusbar-toggle">
                    <input type="checkbox" id="wc-ext-statusbar-toggle" />
                    <span>发送后在输入栏上方显示检索进度与等待计时条</span>
                </label>
                <div class="wc-ext-summary" id="wc-ext-summary">已编译 F0 · 词条 0 · 待审 0</div>
                <div class="wc-ext-actions">
                    <button type="button" class="menu_button interactable" id="wc-ext-open-ui">打开 WikiCore 工作台</button>
                    <button type="button" class="menu_button interactable" id="wc-ext-open-api">配置副模型 API</button>
                    <button type="button" class="menu_button interactable" id="wc-ext-sync-qr">添加到 QR 菜单（兼容 QR 助手）</button>
                </div>
                <div class="wc-ext-summary" style="margin-top:6px;margin-bottom:0;">快捷命令：<code style="font-family:monospace;">/wikicore</code>（也可从左下角魔棒菜单打开）</div>
            </div>
        </div>
    `;

    // 兜底折叠切换（若酒馆全局 inline-drawer 事件未绑定到动态插入节点时仍可正常展开/收起）
    const toggleEl = root.querySelector('.inline-drawer-toggle');
    const contentEl = root.querySelector('.inline-drawer-content');
    const iconEl = root.querySelector('.inline-drawer-icon');

    toggleEl.addEventListener('click', (e) => {
        // 如果宿主 jQuery 已经处理了展开，短延时判断；否则手动切换
        const wasOpen = contentEl.style.display === 'block' || contentEl.classList.contains('open');
        setTimeout(() => {
            const nowOpen = getComputedStyle(contentEl).display !== 'none';
            if (nowOpen === wasOpen) {
                contentEl.style.display = wasOpen ? 'none' : 'block';
                contentEl.classList.toggle('open', !wasOpen);
                iconEl?.classList.toggle('up', !wasOpen);
                iconEl?.classList.toggle('down', wasOpen);
            }
        }, 30);
    });

    const enabledCb = root.querySelector('#wc-ext-enabled');
    const qrCb = root.querySelector('#wc-ext-qr-toggle');
    const statusBarCb = root.querySelector('#wc-ext-statusbar-toggle');
    const badgeEl = root.querySelector('#wc-ext-badge');
    const summaryEl = root.querySelector('#wc-ext-summary');

    enabledCb.addEventListener('change', async () => {
        await app.settingsStore.setPath('enabled', enabledCb.checked);
        app.syncStatus();
    });

    qrCb.addEventListener('change', async () => {
        await app.settingsStore.setPath('showQrButton', qrCb.checked);
        app.syncStatus();
    });

    statusBarCb.addEventListener('change', async () => {
        await app.settingsStore.setPath('showSendStatusBar', statusBarCb.checked);
        app.syncStatus();
    });

    root.querySelector('#wc-ext-open-ui').addEventListener('click', () => {
        app.workspace.open();
    });

    root.querySelector('#wc-ext-open-api').addEventListener('click', () => {
        app.workspace.open('api');
    });

    root.querySelector('#wc-ext-sync-qr').addEventListener('click', () => {
        const res = registerNativeQuickReply();
        if (res.ok) {
            showToast(res.message, 'ok');
        } else {
            showToast(res.reason, 'danger');
        }
    });

    function mountIntoHost() {
        if (root.isConnected) return true;
        const target =
            container ||
            document.querySelector('#extensions_settings2') ||
            document.querySelector('#extensions_settings');
        if (!target) return false;
        target.appendChild(root);
        return true;
    }

    mountIntoHost();

    // 兼容扩展面板异步渲染（酒馆某些版本在 extension_settings 延迟加载后才创建容器）
    let retries = 0;
    const retryTimer = setInterval(() => {
        if (mountIntoHost() || ++retries > 30) {
            clearInterval(retryTimer);
        }
    }, 300);

    function update({
        enabled = true,
        showQrButton = true,
        showSendStatusBar = true,
        compiledThrough = 0,
        validFloorCount = 0,
        pageCount = 0,
        pendingReviewCount = 0,
        needsColdStart = false,
        hasApi = true
    } = {}) {
        mountIntoHost();
        enabledCb.checked = Boolean(enabled);
        qrCb.checked = showQrButton !== false;
        statusBarCb.checked = showSendStatusBar !== false;

        if (!enabled) {
            badgeEl.textContent = '已停用';
            badgeEl.dataset.tone = 'idle';
        } else if (needsColdStart) {
            badgeEl.textContent = `待建库 (${validFloorCount}楼)`;
            badgeEl.dataset.tone = 'warn';
        } else if (!hasApi) {
            badgeEl.textContent = '未配 API';
            badgeEl.dataset.tone = 'warn';
        } else {
            badgeEl.textContent = `运行中 · F${compiledThrough}`;
            badgeEl.dataset.tone = 'ok';
        }

        summaryEl.textContent = `进度 F${compiledThrough}/${validFloorCount} · 词条 ${pageCount} · 待审 ${pendingReviewCount}`;
    }

    return {
        element: root,
        update,
        destroy: () => {
            clearInterval(retryTimer);
            root.remove();
        }
    };
}
