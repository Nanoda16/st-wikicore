// 原生 <dialog closedby="any"> 工作台框架 + 无障碍 Tabs（focusgroup + 键盘导航 + hidden="until-found" + beforematch）

const CLOSE_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"/></svg>`;

// 极简黑白单色线性图标（14x14，遵循 Apple 黑白简约风）
const TAB_ICONS = {
    runner: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M6.6 5.6L10.8 8L6.6 10.4Z"/></svg>`,
    wiki: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5C4.5 3.5 6.8 4 8 5C9.2 4 11.5 3.5 13.5 3.5V12.5C11.5 12.5 9.2 13 8 14C6.8 13 4.5 12.5 2.5 12.5Z"/><path d="M8 5V14"/></svg>`,
    review: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8A4.8 4.8 0 1 0 4.6 4.6L2.8 6.2"/><path d="M2.8 3.6V6.2H5.4"/><path d="M8 5.2V8L10 9.4"/></svg>`,
    agent: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2L9.4 6.6L13.8 8L9.4 9.4L8 13.8L6.6 9.4L2.2 8L6.6 6.6Z"/></svg>`,
    injection: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 8C3.3 5 5.4 3.8 8 3.8C10.6 3.8 12.7 5 14.2 8C12.7 11 10.6 12.2 8 12.2C5.4 12.2 3.3 11 1.8 8Z"/><circle cx="8" cy="8" r="2"/></svg>`,
    prompts: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="2.2" width="10" height="11.6" rx="1.8"/><path d="M5.5 5.6H10.5M5.5 8.2H10.5M5.5 10.8H8.5"/></svg>`,
    api: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 9.8L9.8 6.2"/><path d="M7.2 4.6L8.8 3A2.4 2.4 0 0 1 12.2 6.4L10.6 8"/><path d="M8.8 11.4L7.2 13A2.4 2.4 0 0 1 3.8 9.6L5.4 8"/></svg>`,
    guide: `<svg class="wc-tab-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M6.3 6.2A1.8 1.8 0 0 1 9.8 6.8C9.8 8 8 8.2 8 9.5"/><circle cx="8" cy="11.6" r="0.6" fill="currentColor" stroke="none"/></svg>`
};

export const TAB_DEFS = [
    { id: 'runner', label: '概览调度' },
    { id: 'wiki', label: '百科词条' },
    { id: 'review', label: '待审回滚' },
    { id: 'agent', label: '维护助手' },
    { id: 'injection', label: '注入透视' },
    { id: 'prompts', label: '提示约束' },
    { id: 'api', label: '接口连接' },
    { id: 'guide', label: '使用教程' }
];

export function showToast(message, tone = 'default') {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.wc-toast').forEach((n) => n.remove());
    const el = document.createElement('div');
    el.className = 'wc-root wc-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    if (tone && tone !== 'default') el.dataset.tone = tone;
    el.textContent = String(message || '');
    // 关键：挂载到当前最顶层处于 Top Layer 的 <dialog open> 内部，防止被主工作台或二级详情弹窗遮挡！
    const openDialogs = Array.from(document.querySelectorAll('dialog[open]'));
    const host = openDialogs[openDialogs.length - 1] || document.body;
    const inheritedTheme = host?.getAttribute?.('data-wc-theme')
        || document.querySelector('dialog.wc-workspace')?.getAttribute?.('data-wc-theme');
    if (inheritedTheme) el.setAttribute('data-wc-theme', inheritedTheme);
    host.appendChild(el);
    setTimeout(() => el.remove(), 3200);
}

export class WorkspaceDialog {
    constructor({ settingsStore, tabRenderers = {} }) {
        this.settingsStore = settingsStore;
        this.tabRenderers = tabRenderers;
        this.activeTab = 'runner';
        this.dialog = null;
        this.body = null;
        this.headerMeta = null;
        this.tabButtons = new Map();
        this.tabPanels = new Map();
        this.panelInners = new Map();
        this.reviewCountBadge = null;
        this.themeBtn = null;
        this._isTouchingBody = false;
        this._pendingRefresh = null;
        this._touchReleaseTimer = null;
        this._build();
    }

    _build() {
        const dialog = document.createElement('dialog');
        dialog.className = 'wc-workspace';
        dialog.setAttribute('closedby', 'any');
        dialog.setAttribute('aria-labelledby', 'wc-workspace-title');
        dialog.setAttribute('data-wc-theme', this.settingsStore.get().theme || 'auto');

        // 兼容兜底：不支持 closedby="any" 的 WebView 点击框外关闭
        if (!('closedBy' in HTMLDialogElement.prototype)) {
            dialog.addEventListener('click', (e) => {
                if (e.target !== dialog) return;
                const rect = dialog.getBoundingClientRect();
                const inside =
                    e.clientX >= rect.left &&
                    e.clientX <= rect.right &&
                    e.clientY >= rect.top &&
                    e.clientY <= rect.bottom;
                if (!inside) {
                    dialog.close();
                }
            });
        }

        // 顶部栏
        const header = document.createElement('header');
        header.className = 'wc-header';

        const left = document.createElement('div');
        left.className = 'wc-header-left';
        const title = document.createElement('h2');
        title.id = 'wc-workspace-title';
        title.className = 'wc-title';
        title.textContent = 'ST-WikiCore';
        const meta = document.createElement('span');
        meta.className = 'wc-header-meta';
        meta.textContent = '就绪';
        this.headerMeta = meta;
        left.append(title, meta);

        const actions = document.createElement('div');
        actions.className = 'wc-header-actions';

        // 主题三态切换按钮（自动 / 浅色 / 深色）
        const themeBtn = document.createElement('button');
        themeBtn.type = 'button';
        themeBtn.className = 'wc-btn wc-btn-sm';
        themeBtn.setAttribute('data-testid', 'wc-theme-toggle');
        this.themeBtn = themeBtn;
        this._syncThemeLabel();
        themeBtn.addEventListener('click', async () => {
            const order = ['auto', 'light', 'dark'];
            const cur = this.settingsStore.get().theme || 'auto';
            const next = order[(order.indexOf(cur) + 1) % order.length];
            await this.settingsStore.setPath('theme', next);
            this.applyTheme(next);
        });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'wc-icon-btn';
        closeBtn.setAttribute('aria-label', '关闭工作台');
        closeBtn.innerHTML = CLOSE_SVG;
        closeBtn.addEventListener('click', () => dialog.close());

        actions.append(themeBtn, closeBtn);
        header.append(left, actions);

        // 无障碍 Tablist（带 focusgroup 与方向键兜底）
        const tablist = document.createElement('div');
        tablist.className = 'wc-tablist';
        tablist.setAttribute('role', 'tablist');
        tablist.setAttribute('aria-label', '工作台功能分区');
        tablist.setAttribute('focusgroup', 'tablist nomemory');

        const body = document.createElement('div');
        body.className = 'wc-body';
        this.body = body;
        // 移动端防触摸滚动途中整页重建 DOM 导致夸克/WebView 滚动手势锁死：按住期间暂存刷新，松手后再安全应用
        const onTouchStart = () => {
            this._isTouchingBody = true;
            if (this._touchReleaseTimer) {
                clearTimeout(this._touchReleaseTimer);
                this._touchReleaseTimer = null;
            }
        };
        const onTouchEnd = () => {
            if (this._touchReleaseTimer) clearTimeout(this._touchReleaseTimer);
            this._touchReleaseTimer = setTimeout(() => {
                this._touchReleaseTimer = null;
                this._isTouchingBody = false;
                if (this._pendingRefresh) {
                    const pending = this._pendingRefresh;
                    this._pendingRefresh = null;
                    this.refreshActiveTab(pending.payload);
                }
            }, 180);
        };
        body.addEventListener('touchstart', onTouchStart, { passive: true });
        body.addEventListener('touchend', onTouchEnd, { passive: true });
        body.addEventListener('touchcancel', onTouchEnd, { passive: true });

        TAB_DEFS.forEach((def, index) => {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.id = `wc-tab-${def.id}`;
            tab.className = 'wc-tab';
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-controls', `wc-panel-${def.id}`);
            tab.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
            tab.tabIndex = index === 0 ? 0 : -1;
            if (index === 0) tab.setAttribute('focusgroupstart', '');

            const iconWrap = document.createElement('span');
            iconWrap.className = 'wc-tab-icon-wrap';
            iconWrap.innerHTML = TAB_ICONS[def.id] || '';
            tab.appendChild(iconWrap);

            const labelSpan = document.createElement('span');
            labelSpan.className = 'wc-tab-label';
            labelSpan.textContent = def.label;
            tab.appendChild(labelSpan);

            if (def.id === 'review') {
                const countBadge = document.createElement('span');
                countBadge.className = 'wc-tab-count';
                countBadge.hidden = true;
                this.reviewCountBadge = countBadge;
                tab.appendChild(countBadge);
            }

            tab.addEventListener('click', () => this.selectTab(def.id, { focus: false }));
            tablist.appendChild(tab);
            this.tabButtons.set(def.id, tab);

            // 严禁在 [role="tabpanel"] 本身写 padding/border/bg，使用 .wc-panel-inner 子容器
            const panel = document.createElement('div');
            panel.id = `wc-panel-${def.id}`;
            panel.className = def.id === 'agent' ? 'wc-tabpanel wc-tabpanel-fill' : 'wc-tabpanel';
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', tab.id);
            if (index !== 0) {
                panel.hidden = true;
            }

            const inner = document.createElement('div');
            inner.className = 'wc-panel-inner';
            panel.appendChild(inner);
            body.appendChild(panel);

            this.tabPanels.set(def.id, panel);
            this.panelInners.set(def.id, inner);
        });

        // 方向键导航兜底（ArrowLeft / ArrowRight / Home / End）
        tablist.addEventListener('keydown', (e) => {
            const ids = TAB_DEFS.map((d) => d.id);
            const curIdx = ids.indexOf(this.activeTab);
            let nextIdx = -1;
            if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % ids.length;
            else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + ids.length) % ids.length;
            else if (e.key === 'Home') nextIdx = 0;
            else if (e.key === 'End') nextIdx = ids.length - 1;
            if (nextIdx >= 0) {
                e.preventDefault();
                this.selectTab(ids[nextIdx], { focus: true });
            }
        });

        dialog.append(header, tablist, body);
        document.body.appendChild(dialog);
        this.dialog = dialog;
    }

    _syncThemeLabel() {
        const theme = this.settingsStore.get().theme || 'auto';
        const labels = { auto: '主题：跟随系统', light: '主题：浅色', dark: '主题：深色' };
        if (this.themeBtn) this.themeBtn.textContent = labels[theme] || labels.auto;
    }

    applyTheme(theme) {
        const t = theme || 'auto';
        this.dialog.setAttribute('data-wc-theme', t);
        document.querySelectorAll('.wc-root, .wc-send-status').forEach((el) => el.setAttribute('data-wc-theme', t));
        this._syncThemeLabel();
    }

    setHeaderMeta(text) {
        if (this.headerMeta) this.headerMeta.textContent = text;
    }

    setReviewCount(n) {
        if (!this.reviewCountBadge) return;
        if (n > 0) {
            this.reviewCountBadge.hidden = false;
            this.reviewCountBadge.textContent = String(n);
        } else {
            this.reviewCountBadge.hidden = true;
            this.reviewCountBadge.textContent = '';
        }
    }

    selectTab(tabId, { focus = false, payload = null } = {}) {
        if (!this.tabPanels.has(tabId)) return;
        this.activeTab = tabId;

        for (const [id, btn] of this.tabButtons.entries()) {
            const selected = id === tabId;
            btn.setAttribute('aria-selected', selected ? 'true' : 'false');
            btn.tabIndex = selected ? 0 : -1;
            if (selected) btn.setAttribute('focusgroupstart', '');
            else btn.removeAttribute('focusgroupstart');
            if (selected && focus) btn.focus();
        }

        for (const [id, panel] of this.tabPanels.entries()) {
            panel.hidden = id !== tabId;
        }
        if (this.body) {
            this.body.scrollTop = 0;
        }

        const renderer = this.tabRenderers[tabId];
        if (typeof renderer === 'function') {
            renderer(this.panelInners.get(tabId), payload);
        }
    }

    refreshActiveTab(payload = null) {
        if (!this.dialog?.open) return;
        if (this._isTouchingBody) {
            this._pendingRefresh = { payload };
            return;
        }
        const renderer = this.tabRenderers[this.activeTab];
        if (typeof renderer === 'function') {
            const savedScrollTop = this.body ? this.body.scrollTop : 0;
            const res = renderer(this.panelInners.get(this.activeTab), payload);
            if (this.body && savedScrollTop > 0) {
                const restore = () => {
                    if (this.body && !this._isTouchingBody) {
                        this.body.scrollTop = savedScrollTop;
                    }
                };
                if (res && typeof res.then === 'function') {
                    res.then(() => {
                        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
                        else restore();
                    }).catch(() => {});
                } else {
                    restore();
                }
            }
        }
    }

    notifyTabLog(eventPayload) {
        if (!this.dialog?.open) return;
        const renderer = this.tabRenderers[this.activeTab];
        if (typeof renderer?.onLogUpdate === 'function') {
            renderer.onLogUpdate(this.panelInners.get(this.activeTab), eventPayload);
        }
    }

    open(tabId = null, payload = null) {
        if (!this.dialog.open) {
            this.dialog.showModal();
        }
        this.selectTab(tabId || this.activeTab, { focus: false, payload });
    }

    close() {
        if (this.dialog?.open) this.dialog.close();
    }

    destroy() {
        this.dialog?.remove();
    }
}
