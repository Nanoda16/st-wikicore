// 入口挂载器：
// 1. 稳定挂载至酒馆左下角魔棒菜单 (#extensionsMenu)，零入侵顶栏且与任何 QR 美化插件无冲突；
// 2. 自动兼容原生 #qr--bar（仅在 #qr--bar 可见时挂载，不强行撑开被“QR 助手”隐藏的原生条）；
// 3. 提供 registerNativeQuickReply() 将 /wikicore 写入 window.quickReplyApi，无缝显示在“QR 助手”美化菜单中！

export function registerNativeQuickReply() {
    if (typeof window === 'undefined') {
        return { ok: false, reason: '非浏览器环境' };
    }
    const qrApi = window.quickReplyApi;
    if (!qrApi) {
        return { ok: false, reason: '未检测到酒馆 Quick Reply 插件（可在任意 QR 按钮手动填入命令 /wikicore）' };
    }

    const SET_NAME = 'ST-WikiCore';
    const LABEL = '打开 WikiCore';
    const CMD = '/wikicore';

    try {
        // 1. 优先尝试添加到当前已有的第一个全局 QR Set（这样立即出现在 QR 助手的菜单栏里！）
        let targetSet = '';
        if (typeof qrApi.listGlobalSets === 'function') {
            const globals = qrApi.listGlobalSets() || [];
            if (globals.length > 0) targetSet = globals[0];
        }
        if (!targetSet && typeof qrApi.listSets === 'function') {
            const sets = qrApi.listSets() || [];
            if (sets.length > 0) targetSet = sets[0];
        }
        if (!targetSet && typeof qrApi.createSet === 'function') {
            qrApi.createSet(SET_NAME);
            if (typeof qrApi.addGlobalSet === 'function') qrApi.addGlobalSet(SET_NAME);
            targetSet = SET_NAME;
        }
        if (!targetSet) {
            return { ok: false, reason: '未找到可用的 QR 集合，请先在快速回复新建一个集合后重试，或手动添加命令 /wikicore' };
        }

        // 检查是否已存在同名 QR，避免重复创建
        const existing = typeof qrApi.getQrByLabel === 'function' ? qrApi.getQrByLabel(targetSet, LABEL) : null;
        if (existing) {
            return { ok: true, alreadyExists: true, setName: targetSet, message: `已存在于 QR 集合「${targetSet}」中` };
        }

        if (typeof qrApi.createQuickReply === 'function') {
            qrApi.createQuickReply(targetSet, LABEL, {
                message: CMD,
                title: '打开 ST-WikiCore 长期记忆工作台',
                isHidden: false
            });
            return { ok: true, setName: targetSet, message: `已添加「${LABEL}」到 QR 集合「${targetSet}」（兼容 QR 助手）` };
        }

        return { ok: false, reason: '当前酒馆 quickReplyApi 版本不支持 createQuickReply，请手动新建一条执行 /wikicore 的 QR 按钮' };
    } catch (err) {
        return { ok: false, reason: `写入原生 QR 失败：${err?.message || err}` };
    }
}

export function mountTopPill({ container = null, onClick, settingsStore }) {
    // 1. 紧凑 QR 栏按钮（仅在 #qr--bar 可见或显式传入测试容器时挂载，绝不覆盖 QR 助手隐藏样式）
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'st-wikicore-qr-btn';
    btn.className = 'qr--button menu_button interactable wc-qr-btn';
    btn.setAttribute('aria-label', '打开 ST-WikiCore 记忆工作台');

    const dot = document.createElement('span');
    dot.className = 'wc-pill-dot';
    dot.dataset.state = 'idle';

    const text = document.createElement('span');
    text.className = 'wc-pill-text';
    text.textContent = 'WikiCore';

    const badge = document.createElement('span');
    badge.className = 'wc-pill-badge';
    badge.hidden = true;

    btn.append(dot, text, badge);
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof onClick === 'function') onClick();
    });

    // 2. 酒馆左下角魔棒扩展菜单项 (#extensionsMenu)，零冲突稳定入口
    const menuItem = document.createElement('div');
    menuItem.id = 'st-wikicore-ext-menu-item';
    menuItem.className = 'list-group-item flex-container flexGap5 interactable';
    menuItem.setAttribute('role', 'button');
    menuItem.tabIndex = 0;

    const menuDot = document.createElement('span');
    menuDot.className = 'wc-pill-dot';
    menuDot.dataset.state = 'idle';

    const menuLabel = document.createElement('span');
    menuLabel.textContent = 'ST-WikiCore 记忆工作台';

    const menuBadge = document.createElement('span');
    menuBadge.className = 'wc-pill-badge';
    menuBadge.hidden = true;

    menuItem.append(menuDot, menuLabel, menuBadge);
    const openFromMenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof onClick === 'function') onClick();
    };
    menuItem.addEventListener('click', openFromMenu);
    menuItem.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') openFromMenu(e);
    });

    let visibleQr = settingsStore?.get()?.showQrButton !== false;
    let observer = null;
    let qrAttrObserver = null;
    let observedQrBar = null;

    function isElementVisible(el) {
        if (!el || !el.isConnected || el.hidden || el.classList?.contains('hidden')) return false;
        try {
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        } catch { /* 非浏览器或脱离样式表环境按可见处理 */ }
        return true;
    }

    function pickVisibleQrTarget(qrBar) {
        const wraps = [...qrBar.querySelectorAll('.qr--buttons')];
        if (wraps.length === 0) return qrBar;
        const visibleWraps = wraps.filter((w) => isElementVisible(w));
        if (visibleWraps.length === 0) return qrBar;
        // 合并快速回复时，优先挂到真正装着其他 QR 按钮的可见容器，避免挂进被折叠/空置的首个占位组
        const populated = visibleWraps.find((w) =>
            [...w.children].some((child) => child !== btn && isElementVisible(child))
        );
        return populated || visibleWraps[0];
    }

    function attachQrAttrObserver(qrBar) {
        if (typeof MutationObserver === 'undefined' || container) return;
        if (observedQrBar === qrBar) return;
        qrAttrObserver?.disconnect();
        qrAttrObserver = null;
        observedQrBar = qrBar || null;
        if (!qrBar) return;
        let attrRaf = false;
        qrAttrObserver = new MutationObserver(() => {
            if (attrRaf) return;
            attrRaf = true;
            requestAnimationFrame(() => {
                attrRaf = false;
                ensureMounted();
            });
        });
        qrAttrObserver.observe(qrBar, {
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
            subtree: true
        });
    }

    function ensureMounted() {
        // A. 始终挂载到左下角魔棒菜单 (#extensionsMenu)
        const extMenu = document.querySelector('#extensionsMenu');
        if (extMenu && menuItem.parentElement !== extMenu) {
            extMenu.appendChild(menuItem);
        }

        // B. QR 栏按钮：优先测试容器；真实酒馆仅在 #qr--bar 存在且未被 QR 助手隐藏时挂载
        if (!visibleQr) {
            if (btn.isConnected) btn.remove();
            return;
        }
        if (container) {
            if (btn.parentElement !== container) container.appendChild(btn);
            return;
        }
        const qrBar = document.querySelector('#qr--bar');
        attachQrAttrObserver(qrBar);
        if (qrBar) {
            // 去重：原生 QR 里已有一条「打开 WikiCore」（registerNativeQuickReply 注册的）时，
            // 不再往 QR 栏塞胶囊按钮，避免 QR 栏出现两个 WikiCore 入口
            const hasNativeQrBtn = [...qrBar.querySelectorAll('button')].some((b) => b !== btn && (b.textContent || '').includes('打开 WikiCore'));
            if (hasNativeQrBtn) {
                if (btn.isConnected) btn.remove();
                return;
            }
            if (isElementVisible(qrBar)) {
                const buttonsWrap = pickVisibleQrTarget(qrBar);
                // 保持挂在可见容器末尾，不抢占用户常用快捷按钮的首位顺序
                if (btn.parentElement !== buttonsWrap) {
                    buttonsWrap.appendChild(btn);
                }
            } else if (btn.isConnected) {
                btn.remove();
            }
        }
    }

    ensureMounted();

    if (typeof MutationObserver !== 'undefined' && !container) {
        let rafPending = false;
        observer = new MutationObserver(() => {
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(() => {
                rafPending = false;
                ensureMounted();
            });
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function update({
        enabled = true,
        showQrButton = true,
        needsColdStart = false,
        validFloorCount = 0,
        compiledThrough = 0,
        estimatedTokens = 0,
        pendingReviewCount = 0,
        isRunning = false,
        hasApi = true,
        theme = 'auto'
    } = {}) {
        visibleQr = showQrButton !== false;
        btn.setAttribute('data-wc-theme', theme || 'auto');

        let dotState = 'ok';
        let shortText = `WikiCore F${compiledThrough}`;
        if (!enabled) {
            dotState = 'idle';
            shortText = 'WikiCore · 停用';
        } else if (needsColdStart) {
            dotState = 'warn';
            shortText = `WikiCore · 待建库(${validFloorCount})`;
        } else if (isRunning) {
            dotState = 'warn';
            shortText = 'WikiCore · 编译中';
        } else if (!hasApi) {
            dotState = 'warn';
            shortText = 'WikiCore · 配API';
        } else if (estimatedTokens > 0) {
            const tokStr = estimatedTokens >= 1000 ? `${Math.round(estimatedTokens / 1000)}k` : `${estimatedTokens}`;
            shortText = `WikiCore F${compiledThrough}·${tokStr}`;
        }

        dot.dataset.state = dotState;
        menuDot.dataset.state = dotState;
        text.textContent = shortText;
        menuLabel.textContent = `ST-WikiCore (${shortText.replace(/^WikiCore\s*·?\s*/, '') || '就绪'})`;

        if (pendingReviewCount > 0) {
            badge.hidden = false;
            badge.textContent = String(pendingReviewCount);
            menuBadge.hidden = false;
            menuBadge.textContent = String(pendingReviewCount);
        } else {
            badge.hidden = true;
            menuBadge.hidden = true;
        }

        ensureMounted();
    }

    return {
        element: btn,
        button: btn,
        menuItem,
        update,
        ensureMounted,
        destroy: () => {
            observer?.disconnect();
            qrAttrObserver?.disconnect();
            btn.remove();
            menuItem.remove();
        }
    };
}
