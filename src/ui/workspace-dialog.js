// 原生 <dialog closedby="any"> 工作台框架 + 无障碍 Tabs（focusgroup + 键盘导航 + hidden="until-found" + beforematch）

const CLOSE_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"/></svg>`;

export const TAB_DEFS = [
    { id: 'runner', label: '概览与调度' },
    { id: 'wiki', label: 'Wiki 知识库' },
    { id: 'api', label: 'API 连接' },
    { id: 'prompts', label: '提示词与约束' },
    { id: 'injection', label: '注入与透视' },
    { id: 'review', label: '待审与时光机' },
    { id: 'agent', label: '维护助手' }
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
    // 关键：挂载到当前处于 Top Layer 的 <dialog open> 内部，防止被原生 showModal() 遮挡看不见！
    const openDialog = document.querySelector('dialog.wc-workspace[open]');
    const host = openDialog || document.body;
    host.appendChild(el);
    setTimeout(() => el.remove(), 3200);
}

export class WorkspaceDialog {
    constructor({ settingsStore, tabRenderers = {} }) {
        this.settingsStore = settingsStore;
        this.tabRenderers = tabRenderers;
        this.activeTab = 'runner';
        this.dialog = null;
        this.headerMeta = null;
        this.tabButtons = new Map();
        this.tabPanels = new Map();
        this.panelInners = new Map();
        this.reviewCountBadge = null;
        this.themeBtn = null;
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

            const labelSpan = document.createElement('span');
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
                panel.setAttribute('hidden', 'until-found');
            }
            panel.addEventListener('beforematch', () => {
                this.selectTab(def.id, { focus: false });
            });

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
        document.querySelectorAll('.wc-root').forEach((el) => el.setAttribute('data-wc-theme', t));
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
            if (id === tabId) {
                panel.removeAttribute('hidden');
            } else {
                panel.setAttribute('hidden', 'until-found');
            }
        }

        const renderer = this.tabRenderers[tabId];
        if (typeof renderer === 'function') {
            renderer(this.panelInners.get(tabId), payload);
        }
    }

    refreshActiveTab(payload = null) {
        if (!this.dialog?.open) return;
        const renderer = this.tabRenderers[this.activeTab];
        if (typeof renderer === 'function') {
            renderer(this.panelInners.get(this.activeTab), payload);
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
