import test from 'node:test';
import assert from 'node:assert/strict';

import { computeSteppedWindow, projectHistoryStart } from '../src/read-path/interceptor.js';
import { loadFloorEvidenceQuotes } from '../src/read-path/evidence-loader.js';
import { computeMessageUid } from '../src/write-path/extractor.js';
import {
    commitVaultTransaction,
    formatMergeConflicts,
    inspectReviewConflicts,
    normalizeConflictDetails,
    parseConflictMessage,
    threeWayMergeFileDetailed
} from '../src/write-path/vault-transaction.js';
import { approveReviewSequence, createReviewHistoryTab } from '../src/ui/tab-review-history.js';
import { createInjectionTab } from '../src/ui/tab-injection.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { createDefaultSettings } from '../src/config/defaults.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { exportObsidianZipWithMeta } from '../src/storage/obsidian-zip.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';

// ======================== 轻量假 DOM 工具（无浏览器验证 UI 契约） ========================

function parseAttrs(raw) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(raw))) {
        const k = m[1];
        const v = m[2] ?? m[3] ?? m[4] ?? '';
        attrs[k] = v;
    }
    return attrs;
}

function unescHtml(s) {
    return String(s || '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&amp;', '&');
}

function attrToDatasetKey(name) {
    return name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function matchSimpleSelector(el, selector) {
    const sel = selector.trim();
    if (!sel || !el?.tagName) return false;
    let rem = sel;
    const tagMatch = rem.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
        if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
        rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
        if (rem[0] === '#') {
            const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
            if (!m || el.getAttribute('id') !== m[1]) return false;
            rem = rem.slice(m[0].length);
        } else if (rem[0] === '.') {
            const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
            const classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
            if (!m || !classes.includes(m[1])) return false;
            rem = rem.slice(m[0].length);
        } else if (rem[0] === '[') {
            const m = rem.match(/^\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/);
            if (!m) return false;
            const has = el.hasAttribute(m[1]);
            if (!has) return false;
            if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) return false;
            rem = rem.slice(m[0].length);
        } else if (rem.startsWith(':not(:checked)')) {
            if (el.checked) return false;
            rem = rem.slice(':not(:checked)'.length);
        } else if (rem.startsWith(':checked')) {
            if (!el.checked) return false;
            rem = rem.slice(':checked'.length);
        } else {
            return false;
        }
    }
    return true;
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName || 'div').toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attrs = new Map();
        this.listeners = new Map();
        this.style = {};
        this._text = '';
        this.value = '';
        this.defaultValue = '';
        this.focused = false;
        this.scrolledIntoView = false;
        this.classList = {
            contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c),
            add: (...cs) => {
                const set = new Set(this.className.split(/\s+/).filter(Boolean));
                for (const c of cs) if (c) set.add(c);
                this.className = [...set].join(' ');
            },
            toggle: (c, force) => {
                const has = this.classList.contains(c);
                const next = force === undefined ? !has : Boolean(force);
                const set = new Set(this.className.split(/\s+/).filter(Boolean));
                if (next) set.add(c);
                else set.delete(c);
                this.className = [...set].join(' ');
                return next;
            }
        };
    }

    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v || '')); }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v || '')); }
    get hidden() { return this.attrs.has('hidden'); }
    set hidden(v) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
    get disabled() { return this.attrs.has('disabled'); }
    set disabled(v) { if (v) this.attrs.set('disabled', ''); else this.attrs.delete('disabled'); }
    get checked() { return this.attrs.has('checked'); }
    set checked(v) { if (v) this.attrs.set('checked', ''); else this.attrs.delete('checked'); }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }

    get dataset() {
        const obj = {};
        for (const [k, v] of this.attrs.entries()) {
            if (k.startsWith('data-')) obj[attrToDatasetKey(k)] = v;
        }
        return new Proxy(obj, {
            set: (target, prop, val) => {
                target[prop] = String(val);
                const attrName = 'data-' + String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
                this.attrs.set(attrName, String(val));
                return true;
            }
        });
    }

    setAttribute(k, v) {
        const key = String(k);
        const val = String(v ?? '');
        this.attrs.set(key, val);
    }
    getAttribute(k) { return this.attrs.get(String(k)) ?? null; }
    hasAttribute(k) { return this.attrs.has(String(k)); }
    removeAttribute(k) { this.attrs.delete(String(k)); }

    appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx < 0) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
    }

    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
            this.children.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }

    remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
    }

    get textContent() {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => c.textContent).join(' ');
    }
    set textContent(v) {
        this.children = [];
        this._text = String(v ?? '');
    }

    get innerHTML() {
        return this._rawHtml || this.textContent;
    }
    set innerHTML(html) {
        this._rawHtml = String(html || '');
        this.children = [];
        this._text = '';
        parseHtmlInto(this, this._rawHtml);
    }

    addEventListener(type, fn) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    async dispatchClick() {
        const ev = { currentTarget: this, target: this, preventDefault() {} };
        if (typeof this.onclick === 'function') await this.onclick(ev);
        for (const fn of (this.listeners.get('click') || [])) {
            await fn(ev);
        }
    }

    async dispatchChange() {
        const ev = { currentTarget: this, target: this, preventDefault() {} };
        for (const fn of (this.listeners.get('change') || [])) {
            await fn(ev);
        }
    }

    focus() { this.focused = true; }
    scrollIntoView() { this.scrolledIntoView = true; }

    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const c of node.children) {
                if (matchSimpleSelector(c, selector)) out.push(c);
                walk(c);
            }
        };
        walk(this);
        return out;
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
}

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);

function parseHtmlInto(root, html) {
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)([^>]*?)(\/?)>/g;
    let lastIndex = 0;
    let m;
    while ((m = tokenRe.exec(html))) {
        const parent = stack[stack.length - 1];
        if (m.index > lastIndex) {
            const txt = unescHtml(html.slice(lastIndex, m.index)).replace(/\s+/g, ' ');
            if (txt.trim()) {
                if (parent.tagName === 'TEXTAREA') {
                    parent.value += unescHtml(html.slice(lastIndex, m.index));
                    parent.defaultValue = parent.value;
                } else {
                    parent._text += (parent._text ? ' ' : '') + txt.trim();
                }
            }
        }
        if (m[1]) {
            const closeTag = m[1].toUpperCase();
            while (stack.length > 1 && stack[stack.length - 1].tagName !== closeTag) stack.pop();
            if (stack.length > 1) stack.pop();
        } else if (m[2]) {
            const tag = m[2].toLowerCase();
            const el = new FakeElement(tag);
            const attrs = parseAttrs(m[3] || '');
            for (const [k, v] of Object.entries(attrs)) {
                if (k === 'value') {
                    el.value = unescHtml(v);
                    el.defaultValue = el.value;
                } else {
                    el.setAttribute(k, unescHtml(v));
                }
            }
            parent.appendChild(el);
            if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
        }
        lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < html.length) {
        const tail = unescHtml(html.slice(lastIndex)).trim();
        if (tail) stack[stack.length - 1]._text += tail;
    }
}

function withFakeDom(fn) {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const fakeDoc = {
        createElement: (tag) => new FakeElement(tag),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        body: new FakeElement('body')
    };
    globalThis.document = fakeDoc;
    globalThis.window = { confirm: () => true };
    return Promise.resolve()
        .then(() => fn(fakeDoc))
        .finally(() => {
            globalThis.document = prevDoc;
            globalThis.window = prevWin;
        });
}

// ======================== 1. 读路径：投影与 4 楼阶梯窗口 ========================

test('projectHistoryStart 准确投影隐藏楼截点且在改写或重复文本时安全兜底', () => {
    const full = Array.from({ length: 12 }, (_, i) => ({ mes: `楼层内容-${i}`, is_user: i % 2 === 0, name: '角色' }));
    assert.equal(projectHistoryStart(full, full, 7), 7);

    const outgoing = [2, 5, 7, 10, 11].map((i) => ({ ...full[i] }));
    assert.equal(projectHistoryStart(full, outgoing, 7), 2);
    assert.equal(projectHistoryStart(full, outgoing.slice(-2), 7), 0);
    assert.equal(projectHistoryStart(full, [{ mes: '宿主改写消息' }, ...outgoing], 7), 0);
    assert.equal(projectHistoryStart([{ mes: '重复' }, { mes: '重复' }], [{ mes: '重复' }], 1), 0);
});

test('computeSteppedWindow 恢复 4 楼阶梯步长并在单条超长时至少保留最后一条', () => {
    const msgs10 = Array.from({ length: 10 }, () => ({ mes: '中'.repeat(120) }));
    const unitCost = computeSteppedWindow(msgs10, { takeoverWindow: true, historyCap: 999999 }).windowTokens / 10;

    // 预算 8.5 条：只需丢 2 条即可达标，但 4 楼阶梯步长必须一次丢 4 条
    const stepped = computeSteppedWindow(msgs10, { historyCap: Math.floor(unitCost * 8.5) });
    assert.equal(stepped.trimmedCount, 4);
    assert.equal(stepped.windowStart, 4);
    assert.equal(stepped.stepShifted, true);
    assert.equal(stepped.keptMessages.length, 6);

    // 继续新增 2 条仍未突破新上限时，windowStart 钉死在 4 保护 Prompt Cache
    const msgs12 = Array.from({ length: 12 }, () => ({ mes: '中'.repeat(120) }));
    const stayed = computeSteppedWindow(msgs12, { historyCap: Math.floor(unitCost * 8.5) });
    assert.equal(stayed.windowStart, 4);
    assert.equal(stayed.keptMessages.length, 8);

    // 再新增 1 条（总 13 条，保留 9 条 > 8.5）：推进下一个 4 楼阶梯 -> windowStart = 8
    const msgs13 = Array.from({ length: 13 }, () => ({ mes: '中'.repeat(120) }));
    const shiftedAgain = computeSteppedWindow(msgs13, { historyCap: Math.floor(unitCost * 8.5) });
    assert.equal(shiftedAgain.windowStart, 8);
    assert.equal(shiftedAgain.trimmedCount, 8);
    assert.equal(shiftedAgain.keptMessages.length, 5);

    // 单条超长消息（5 条和 1 条极端预算）：兜底至少保留最后一条，绝不裁空
    const fiveOversized = Array.from({ length: 5 }, (_, i) => ({ mes: `超长消息-${i}-` + '甲'.repeat(600) }));
    const keepOne = computeSteppedWindow(fiveOversized, { historyCap: 0 });
    assert.equal(keepOne.keptMessages.length, 1);
    assert.equal(keepOne.keptMessages[0], fiveOversized[4]);

    const oneOversized = [{ mes: '乙'.repeat(2000) }];
    const keepSingle = computeSteppedWindow(oneOversized, { historyCap: 10 });
    assert.equal(keepSingle.keptMessages.length, 1);
    assert.equal(keepSingle.keptMessages[0], oneOversized[0]);

    // 关闭接管时保留全部消息
    assert.equal(computeSteppedWindow(fiveOversized, { historyCap: 0, takeoverWindow: false }).keptMessages.length, 5);
});

// ======================== 2. 读路径：重叠切片 UID 消歧无回退 ========================

test('loadFloorEvidenceQuotes 在重叠 raw 切片下按 live 消息 UID 消歧并拦截冲突版本', async () => {
    const oldMsg = { name: '林栖', is_user: false, mes: '“旧暗号是霜雪。”' };
    const liveMsg = { name: '林栖', is_user: false, mes: '“新暗号是松涛。”' };
    const uidOld = computeMessageUid(oldMsg);
    const uidLive = computeMessageUid(liveMsg);
    const tree = {
        'raw/chats/f0001-0010.md': 'h1',
        'raw/chats/f0005-0015.md': 'h2'
    };
    const files = {
        'raw/chats/f0001-0010.md': `## F0005 | 林栖 | ${uidOld}\n“旧暗号是霜雪。”\n`,
        'raw/chats/f0005-0015.md': `## F0005 | 林栖 | ${uidLive}\n“新暗号是松涛。”\n`
    };
    const allMessages = Array.from({ length: 5 }, (_, i) => (i === 4 ? liveMsg : { name: '甲', mes: `铺垫 ${i + 1}` }));

    const res = await loadFloorEvidenceQuotes({
        requestedFloors: [5],
        tree,
        readTreePathsFn: async (_, paths) => Object.fromEntries(paths.map((p) => [p, files[p]])),
        allMessages,
        queryText: '第5楼暗号怎么说的'
    });
    assert.equal(res.quotes.length, 1);
    assert.equal(res.quotes[0].relPath, 'raw/chats/f0005-0015.md');
    assert.match(res.quotes[0].snippet, /松涛/);

    // 当 live 消息被改写且无匹配存档时安全拦截
    const changed = allMessages.map((m, i) => (i === 4 ? { ...m, mes: '“已被改成别的台词。”' } : m));
    const blockedRes = await loadFloorEvidenceQuotes({
        requestedFloors: [5],
        tree,
        readTreePathsFn: async (_, paths) => Object.fromEntries(paths.map((p) => [p, files[p]])),
        allMessages: changed,
        queryText: '第5楼暗号怎么说的'
    });
    assert.equal(blockedRes.quotes.length, 0);
    assert.equal(blockedRes.blocked.length, 1);
    assert.match(blockedRes.blocked[0].reason, /已改变|不一致/);
});

// ======================== 3. 写路径：连续批次合并、共同首建与结构化冲突 ========================

test('threeWayMergeFileDetailed 支持 state.md 连续快照推进、共同首建合并与结构化冲突定位', () => {
    const stateBase = [
        '---',
        'title: 当前状态',
        'category: _meta',
        'updated_through: 10',
        '---',
        '## 当前时间与地点',
        '- 清晨，外城门',
        '## 当前在场角色',
        '- 林栖',
        '## 进行中事件',
        '- 等待城门开启',
        '## 备注',
        '- 原始备注'
    ].join('\n');
    const stateCur = stateBase
        .replace('updated_through: 10', 'updated_through: 20')
        .replace('清晨，外城门', '正午，茶楼')
        .replace('- 林栖', '- 林栖\n- 沈舟')
        .replace('等待城门开启', '核对密信');
    const stateNext = stateBase
        .replace('updated_through: 10', 'updated_through: 30')
        .replace('清晨，外城门', '傍晚，河岸码头')
        .replace('- 林栖', '- 沈舟\n- 周老')
        .replace('等待城门开启', '登船离城');

    const sceneMerged = threeWayMergeFileDetailed(stateBase, stateCur, stateNext, 'wiki/_meta/state.md', {
        orderedScene: true
    });
    assert.equal(sceneMerged.conflict, false);
    assert.match(sceneMerged.content, /傍晚，河岸码头/);
    assert.match(sceneMerged.content, /周老/);
    assert.match(sceneMerged.content, /登船离城/);
    assert.match(sceneMerged.content, /updated_through: 30/);

    // 锁定小节即使在 orderedScene 下也不被覆写
    const lockedCur = stateCur.replace('## 当前时间与地点', '## 当前时间与地点 <!-- locked -->');
    const lockedMerged = threeWayMergeFileDetailed(stateBase, lockedCur, stateNext, 'wiki/_meta/state.md', {
        orderedScene: true
    });
    assert.match(lockedMerged.content, /正午，茶楼/);
    assert.ok(lockedMerged.lockedSections.includes('当前时间与地点'));

    // 两批共同首建同一实体：取较小 first_floor、合并 aliases、模板摘要让位给真实摘要
    const firstBatchEntity = [
        '---',
        'title: 云来茶馆',
        'category: location',
        'summary: 云来茶馆 词条',
        'first_floor: 18',
        'updated_through: 20',
        'aliases:',
        '  - 云来',
        '---',
        '## 核心设定',
        '- 二楼靠窗有暗格 [F18]'
    ].join('\n');
    const secondBatchEntity = [
        '---',
        'title: 云来茶馆',
        'category: location',
        'summary: 位于城西码头的百年老茶馆',
        'first_floor: 12',
        'updated_through: 30',
        'aliases:',
        '  - 西口茶馆',
        '---',
        '## 核心设定',
        '- 柜台后悬着旧铜匾 [F12]'
    ].join('\n');
    const coRes = threeWayMergeFileDetailed(undefined, firstBatchEntity, secondBatchEntity, 'wiki/locations/云来茶馆.md');
    assert.equal(coRes.conflict, false);
    assert.match(coRes.content, /first_floor: 12/);
    assert.match(coRes.content, /summary: 位于城西码头的百年老茶馆/);
    assert.match(coRes.content, /云来/);
    assert.match(coRes.content, /西口茶馆/);
    assert.match(coRes.content, /暗格/);
    assert.match(coRes.content, /旧铜匾/);

    // 真实冲突：两批同时修改同一小节旧行 + 同时修改非模板 summary
    const locBase = [
        '---',
        'title: 望月楼',
        'category: location',
        'summary: 城南古塔',
        'updated_through: 10',
        '---',
        '## 核心设定',
        '- 木楼梯共七层'
    ].join('\n');
    const locCur = locBase
        .replace('summary: 城南古塔', 'summary: 城南三层残塔')
        .replace('木楼梯共七层', '石楼梯已坍塌');
    const locIn = locBase
        .replace('summary: 城南古塔', 'summary: 城南完好高塔')
        .replace('木楼梯共七层', '青砖楼梯完好');

    const conflictRes = threeWayMergeFileDetailed(locBase, locCur, locIn, 'wiki/locations/望月楼.md');
    assert.equal(conflictRes.conflict, true);
    assert.ok(Array.isArray(conflictRes.details) && conflictRes.details.length >= 2);
    assert.ok(conflictRes.details.some((d) => d.path === 'wiki/locations/望月楼.md' && d.section === 'frontmatter.summary' && d.reason.includes('summary')));
    assert.ok(conflictRes.details.some((d) => d.path === 'wiki/locations/望月楼.md' && d.section === '核心设定' && d.reason.includes('无法自动合并')));

    const formatted = formatMergeConflicts([{
        relPath: 'wiki/locations/望月楼.md',
        reasons: conflictRes.reasons,
        lockedSections: conflictRes.lockedSections,
        details: conflictRes.details
    }]);
    assert.match(formatted, /wiki\/locations\/望月楼\.md（[^）]*line-conflict[^）]*）.*\[核心设定\]/);
    const reparsed = parseConflictMessage(`审批合入冲突，待审项已保留：${formatted}`);
    assert.ok(reparsed.some((x) => x.path === 'wiki/locations/望月楼.md' && x.section === '核心设定'));
    assert.equal(normalizeConflictDetails(reparsed).length, reparsed.length);
});

test('真实 MiniVCS + JobQueue 连续审批自动推进 state.md，遇冲突停下并输出结构化定位', async (t) => {
    const storage = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(storage, vm);
    await vcs.initializeNewVault();

    const baseHead = await vcs.getHeadCommit();
    const baseFiles = await vcs.readTreeFiles(baseHead.tree);
    const statePath = 'wiki/_meta/state.md';
    const teaPath = 'wiki/locations/旧茶寮.md';
    const baseState = [
        '---',
        'title: 当前状态',
        'category: _meta',
        'updated_through: 0',
        '---',
        '## 当前时间与地点',
        '- 序幕',
        '## 当前在场角色',
        '- 暂无',
        '## 进行中事件',
        '- 暂无'
    ].join('\n');
    const baseTea = [
        '---',
        'title: 旧茶寮',
        'category: location',
        'summary: 河边小茶寮',
        'updated_through: 0',
        '---',
        '## 核心设定',
        '- 门口挂着蓝布帘'
    ].join('\n');
    const seedRes = await commitVaultTransaction({
        vcs,
        baseHead,
        baseFiles,
        nextFiles: { ...baseFiles, [statePath]: baseState, [teaPath]: baseTea },
        commitMeta: {
            vaultId: baseHead.vaultId,
            floorRange: [0, 0],
            compiledThrough: 0,
            source: 'init',
            summary: '初始化测试库',
            activate: true
        }
    });
    assert.equal(seedRes.committed, true);
    const seedCommit = seedRes.commit;

    const settings = new SettingsStore(storage);
    await settings.load();
    await settings.update((d) => {
        d.review.policy = 'always';
        return d;
    });
    const queue = new CompileJobQueue({
        storage,
        vcs,
        vaultManager: vm,
        settingsStore: settings,
        stContextProvider: () => ({ chatId: 'chat-1' })
    });
    queue.setMessageProvider(() => []);

    const coPath = 'wiki/items/青铜罗盘.md';
    const co1 = [
        '---',
        'title: 青铜罗盘',
        'category: item',
        'summary: 青铜罗盘 词条',
        'first_floor: 9',
        'updated_through: 10',
        'aliases:',
        '  - 旧罗盘',
        '---',
        '## 核心设定',
        '- 盘面刻有星纹 [F9]'
    ].join('\n');
    const co2 = [
        '---',
        'title: 青铜罗盘',
        'category: item',
        'summary: 指向暗门的古旧罗盘',
        'first_floor: 4',
        'updated_through: 20',
        'aliases:',
        '  - 寻门盘',
        '---',
        '## 核心设定',
        '- 指针缺了一角 [F4]'
    ].join('\n');

    const rev1State = baseState
        .replace('updated_through: 0', 'updated_through: 10')
        .replace('序幕', '第1日，旧茶寮')
        .replace('## 当前在场角色\n- 暂无', '## 当前在场角色\n- 林栖')
        .replace('## 进行中事件\n- 暂无', '## 进行中事件\n- 探查茶寮');
    const rev1Tea = baseTea.replace('updated_through: 0', 'updated_through: 10').replace('门口挂着蓝布帘', '门口改为竹帘');
    const rev2State = baseState
        .replace('updated_through: 0', 'updated_through: 20')
        .replace('序幕', '第2日，北街')
        .replace('## 当前在场角色\n- 暂无', '## 当前在场角色\n- 沈舟')
        .replace('## 进行中事件\n- 暂无', '## 进行中事件\n- 追踪暗号');
    const rev3State = baseState
        .replace('updated_through: 0', 'updated_through: 30')
        .replace('序幕', '第3日，南岸');
    const rev3Tea = baseTea.replace('updated_through: 0', 'updated_through: 30').replace('门口挂着蓝布帘', '门口改为铁门');

    queue.reviews = [
        {
            id: 'r1',
            batchId: 'B1',
            vaultId: seedCommit.vaultId,
            parentCommitId: seedCommit.commitId,
            floorRange: [1, 10],
            compiledThrough: 10,
            fileDiffs: [
                { relPath: statePath, status: 'modified', before: baseState, after: rev1State },
                { relPath: teaPath, status: 'modified', before: baseTea, after: rev1Tea },
                { relPath: coPath, status: 'added', before: '', after: co1 }
            ]
        },
        {
            id: 'r2',
            batchId: 'B2',
            vaultId: seedCommit.vaultId,
            parentCommitId: seedCommit.commitId,
            floorRange: [11, 20],
            compiledThrough: 20,
            fileDiffs: [
                { relPath: statePath, status: 'modified', before: baseState, after: rev2State },
                { relPath: coPath, status: 'added', before: '', after: co2 }
            ]
        },
        {
            id: 'r3',
            batchId: 'B3',
            vaultId: seedCommit.vaultId,
            parentCommitId: seedCommit.commitId,
            floorRange: [21, 30],
            compiledThrough: 30,
            fileDiffs: [
                { relPath: statePath, status: 'modified', before: baseState, after: rev3State },
                { relPath: teaPath, status: 'modified', before: baseTea, after: rev3Tea }
            ]
        },
        {
            id: 'r4',
            batchId: 'B4',
            vaultId: seedCommit.vaultId,
            parentCommitId: seedCommit.commitId,
            floorRange: [31, 40],
            compiledThrough: 40,
            fileDiffs: [
                { relPath: statePath, status: 'modified', before: baseState, after: rev3State.replace('updated_through: 30', 'updated_through: 40') }
            ]
        }
    ];

    const seqRes = await approveReviewSequence(queue, [...queue.reviews]);
    assert.deepEqual(seqRes.applied, ['B1', 'B2']);
    assert.equal(seqRes.stopped, 'B3');
    assert.equal(seqRes.stoppedReviewId, 'r3');
    assert.ok(seqRes.conflicts.some((c) => c.path === teaPath && c.section === '核心设定' && c.reason.includes('无法自动合并')));
    // B3 与 B4 均保留未合入；state.md 与共同首建实体已完成连续合并
    assert.deepEqual(queue.reviews.map((r) => r.id), ['r3', 'r4']);
    const afterFiles = await vcs.getActiveFiles();
    assert.match(afterFiles[statePath], /第2日，北街/);
    assert.match(afterFiles[statePath], /沈舟/);
    assert.match(afterFiles[statePath], /追踪暗号/);
    assert.match(afterFiles[coPath], /first_floor: 4/);
    assert.match(afterFiles[coPath], /summary: 指向暗门的古旧罗盘/);
    assert.match(afterFiles[coPath], /旧罗盘/);
    assert.match(afterFiles[coPath], /寻门盘/);
    assert.match(afterFiles[teaPath], /竹帘/);
    assert.doesNotMatch(afterFiles[teaPath], /铁门/);

    const preview = inspectReviewConflicts(queue.reviews[0], afterFiles, {
        orderedScene: true, approvedDiffsMap: { [teaPath]: rev3Tea }
    });
    assert.deepEqual(preview, seqRes.conflicts);
    // B3 改为只选茶寮，此时不再适用连续快照推进。
    // 未勾选的 state.md 不能在失败后被 UI 再次拿来计算冲突。
    await withFakeDom(async () => {
        const app = { settingsStore: settings, jobQueue: queue, vcs, syncStatus() {} };
        const host = new FakeElement('div');
        await createReviewHistoryTab(app)(host);
        const row = host.querySelector('[data-review-id="r3"]');
        await row.querySelector('[data-expand-diffs]').dispatchClick();
        const picks = row.querySelectorAll('.wc-diff-pick');
        picks[0].checked = false;
        row.querySelectorAll('.wc-diff-edit')[1].value = rev3Tea;
        await row.querySelector('[data-approve]').dispatchClick();
        const card = row.querySelector('.wc-conflict-card');
        assert.match(card.textContent, /旧茶寮.*核心设定/s);
        assert.ok(!card.textContent.includes(statePath), card.textContent);
        assert.deepEqual(queue.reviews.map((r) => r.id), ['r3', 'r4']);
    });

    // 额外验证单独用 commitVaultTransaction 的 abort 模式也会返回结构化冲突详情
    const headNow = await vcs.getHeadCommit();
    const curFiles = await vcs.readTreeFiles(headNow.tree);
    const txAbort = await commitVaultTransaction({
        vcs,
        baseHead: seedCommit,
        baseFiles: seedRes.finalFiles,
        nextFiles: { ...seedRes.finalFiles, [teaPath]: rev3Tea },
        onMergeConflict: 'abort',
        commitMeta: { vaultId: seedCommit.vaultId, source: 'auto', summary: '测试中止', activate: true }
    });
    assert.equal(txAbort.committed, false);
    assert.equal(txAbort.conflicted, true);
    assert.equal(txAbort.conflicts[0].path, teaPath);
    assert.ok(txAbort.conflicts[0].details.some((d) => d.section === '核心设定' && d.reason));
    assert.equal((await vcs.getHeadCommit()).commitId, headNow.commitId);
    assert.equal(curFiles[teaPath].includes('竹帘'), true);
});

// ======================== 4. UI 契约：冲突高亮卡、保护态备份区与注入边界提示 ========================

test('tab-review-history 在保护态保留 backup-restore 区可用，并持久展示 .wc-conflict-card 聚焦微调', async () => {
    await withFakeDom(async () => {
        const teaPath = 'wiki/locations/旧茶寮.md';
        const baseTea = '---\ntitle: 旧茶寮\ncategory: location\nsummary: 河边茶寮\nupdated_through: 0\n---\n## 核心设定\n- 蓝布帘';
        const curTea = baseTea.replace('蓝布帘', '竹帘');
        const incomingTea = baseTea.replace('蓝布帘', '铁门');
        const reviews = [
            {
                id: 'rev-1',
                batchId: 'B1',
                vaultId: 'v1',
                parentCommitId: 'c0',
                floorRange: [1, 10],
                reasons: ['设定冲突'],
                fileDiffs: [{ relPath: teaPath, status: 'modified', before: baseTea, after: incomingTea }]
            }
        ];
        const appBlocked = {
            settingsStore: { get: () => createDefaultSettings(), setPath: async () => {} },
            jobQueue: { getState: () => ({ reviews, isRunning: false }) },
            vcs: {
                activeVaultId: 'v1',
                getHeadCommit: async () => { throw new Error('缺失 Blob 测试'); },
                getHistory: async () => [],
                isWriting: () => false
            },
            getChatLoadStatus: () => ({ blocked: true, message: '长档加载保护中' }),
            syncStatus: () => {}
        };
        const renderBlocked = createReviewHistoryTab(appBlocked);
        const hostBlocked = new FakeElement('div');
        await renderBlocked(hostBlocked);

        const backupSec = hostBlocked.querySelector('[data-section="backup-restore"]');
        assert.ok(backupSec, '必须存在 data-section="backup-restore" 锚点');
        assert.equal(backupSec.querySelector('#wc-export-zip').disabled, false);
        assert.equal(backupSec.querySelector('#wc-export-wiki-only').disabled, false);
        assert.equal(backupSec.querySelector('#wc-import-zip').disabled, false);
        assert.equal(backupSec.querySelector('#wc-export-cfg').disabled, false);
        assert.equal(backupSec.querySelector('#wc-import-cfg').disabled, false);
        assert.equal(hostBlocked.querySelector('[data-approve="rev-1"]').disabled, true);
        assert.equal(hostBlocked.querySelector('#wc-run-lint-btn').disabled, true);

        // 正常态审批遇冲突：顶部持久挂载 .wc-conflict-card，点击「展开冲突文件微调」展开并聚焦编辑框
        const appLive = {
            settingsStore: { get: () => createDefaultSettings(), setPath: async () => {} },
            jobQueue: {
                getState: () => ({ reviews, isRunning: false }),
                approveReview: async () => {
                    throw new Error(`审批合入冲突，待审项已保留：${teaPath} [核心设定]：两侧同时修改或删减了本小节内容，无法自动合并`);
                },
                rejectReview: async () => {}
            },
            vcs: {
                activeVaultId: 'v1',
                getHeadCommit: async () => ({ vaultId: 'v1', commitId: 'c1', compiledThrough: 10, tree: { [teaPath]: 'h' } }),
                readTreeFiles: async () => ({ [teaPath]: curTea }),
                getHistory: async () => [],
                isWriting: () => false
            },
            getChatLoadStatus: () => ({ blocked: false }),
            syncStatus: () => {}
        };
        const renderLive = createReviewHistoryTab(appLive);
        const hostLive = new FakeElement('div');
        await renderLive(hostLive);

        await hostLive.querySelector('[data-approve="rev-1"]').dispatchClick();
        const card = hostLive.querySelector('.wc-conflict-card');
        assert.ok(card, '冲突后应持久展示 .wc-conflict-card');
        assert.match(card.textContent, /旧茶寮\.md/);
        assert.match(card.textContent, /核心设定/);
        assert.match(card.textContent, /无法自动合并/);

        const focusBtn = card.querySelector('[data-focus-conflict-file]');
        assert.ok(focusBtn, '应提供展开冲突文件微调按钮');
        await focusBtn.dispatchClick();

        const diffList = hostLive.querySelector('[data-diff-list]');
        assert.equal(diffList.hidden, false);
        const editor = hostLive.querySelector('.wc-diff-edit');
        assert.equal(editor.hidden, false);
        assert.equal(editor.focused, true);
        assert.equal(editor.scrolledIntoView, true);

        // 重绘后冲突卡依然持久保留；点击收起提示后才移除
        await renderLive(hostLive);
        assert.ok(hostLive.querySelector('.wc-conflict-card'), '重绘后冲突卡仍应持久存在');
        await hostLive.querySelector('[data-dismiss-conflict]').dispatchClick();
        assert.equal(hostLive.querySelector('.wc-conflict-card'), null);
    });
});

test('tab-injection 明确展示三项边界说明并在窗口极窄或大量截断时告警', async () => {
    await withFakeDom(async () => {
        const settings = createDefaultSettings();
        settings.injection.overlap = 4;
        settings.injection.historyCap = 4000;
        const app = {
            settingsStore: { get: () => settings, setPath: async () => {}, update: async () => {} },
            getMessages: () => [],
            readPipeline: {
                lastInspection: {
                    elapsedMs: 12.3,
                    totalInjectionTokens: 1800,
                    pinnedTokens: 500,
                    pinnedBudget: 3500,
                    recallTokens: 1300,
                    recallBudget: 2000,
                    estimatedContextTokens: 6100,
                    secretMode: 'gm',
                    depth: 2,
                    windowInfo: {
                        windowStart: 12,
                        windowEnd: 14,
                        trimmedCount: 12,
                        keptCount: 2,
                        windowTokens: 4300,
                        overlap: 4,
                        historyCap: 4000,
                        takeoverWindow: true
                    },
                    hits: [
                        { title: '林栖', category: 'character', reasons: ['本轮点名'], tokens: 600, truncatedBy: 'recallBudget' }
                    ],
                    droppedHits: [
                        { title: '沈舟', tokens: 700 },
                        { title: '旧茶寮', tokens: 500 }
                    ],
                    filterReasons: [],
                    finalPromptPreview: '预览'
                }
            }
        };
        const render = createInjectionTab(app);
        const host = new FakeElement('div');
        await render(host);

        assert.match(host.textContent, /自动隐藏只折叠酒馆聊天历史里的旧楼层/);
        assert.match(host.textContent, /原文窗口上限决定发给主模型的聊天正文长度/);
        assert.match(host.textContent, /Wiki 召回预算独立控制百科注入量/);
        const warns = host.querySelectorAll('.wc-callout-warn');
        assert.ok(warns.length >= 2, '极窄窗口与大量截断都应渲染 .wc-callout-warn');
        assert.match(warns.map((w) => w.textContent).join('\n'), /原文窗口极窄/);
        assert.match(warns.map((w) => w.textContent).join('\n'), /动态召回大量超预算被砍/);
    });
});

test('recovery-required 保护态 ZIP 导入：取消或切聊零写入，确认后受控重绑并解除保护态', async (t) => {
    // 用真实 MiniVCS 打包一份合法备份 ZIP
    const srcStorage = new MemoryStorageAdapter();
    const srcVm = new VaultManager();
    await srcVm.init();
    t.after(() => srcVm.dispose());
    const srcVcs = new MiniVCS(srcStorage, srcVm);
    await srcVcs.initializeNewVault();
    const srcHead = await srcVcs.getHeadCommit();
    const srcFiles = await srcVcs.readTreeFiles(srcHead.tree);
    await commitVaultTransaction({
        vcs: srcVcs,
        baseHead: srcHead,
        baseFiles: srcFiles,
        nextFiles: {
            ...srcFiles,
            'wiki/locations/渡口.md': '---\ntitle: 渡口\ncategory: location\nsummary: 城南石渡口\nupdated_through: 5\n---\n## 核心设定\n- 系着三条旧木船 [F5]'
        },
        commitMeta: { vaultId: srcHead.vaultId, floorRange: [1, 5], compiledThrough: 5, source: 'auto', summary: '源备份', activate: true }
    });
    const packed = await exportObsidianZipWithMeta(srcVcs, srcVm, { includeRaw: true });
    const makeZipFile = (name = 'backup.zip') => ({
        name,
        arrayBuffer: async () => packed.bytes.buffer.slice(packed.bytes.byteOffset, packed.bytes.byteOffset + packed.bytes.byteLength)
    });

    await withFakeDom(async () => {
        const dstStorage = new MemoryStorageAdapter();
        const dstVm = new VaultManager();
        await dstVm.init();
        t.after(() => dstVm.dispose());
        const dstVcs = new MiniVCS(dstStorage, dstVm);

        const chatMeta = { wikicore: { vault_id: 'broken-vault', head_commit: 'missing-commit' } };
        let bindGen = 7;
        let loadStatus = { blocked: true, status: 'recovery-required', message: '找不到提交' };
        let persistCalled = 0;
        let rebindCalls = [];
        let rebindShouldThrow = false;
        let confirmMessages = [];
        let nextConfirm = false;

        const makeApp = (opts = {}) => ({
            settingsStore: { get: () => createDefaultSettings(), setPath: async () => {} },
            jobQueue: { getState: () => ({ reviews: [], isRunning: false }) },
            vcs: dstVcs,
            vaultManager: dstVm,
            getMessages: () => [],
            getChatLoadStatus: () => loadStatus,
            captureChatBindContext: opts.noRebind ? undefined : () => ({ gen: bindGen, meta: chatMeta, loadStatus }),
            rebindRecoveredVault: opts.noRebind ? undefined : async (pointer, guard) => {
                rebindCalls.push({ pointer, guard });
                if (rebindShouldThrow) throw new Error('保存期间聊天已切换');
                chatMeta.wikicore = pointer;
                loadStatus = { blocked: false, status: 'ready', message: '' };
            },
            persistMetadataPointer: async () => {
                persistCalled += 1;
                throw new Error('不应走 persistMetadataPointer');
            },
            syncStatus: () => {}
        });

        // 1. 残缺指针无 HEAD：展示无法直接打包导出提示，但备份区入口保持可用
        const host = new FakeElement('div');
        await createReviewHistoryTab(makeApp())(host);
        assert.ok(host.querySelector('[data-recovery-export-note]'), '无活跃提交时应显示导出说明提示');
        assert.equal(host.querySelector('#wc-import-zip').disabled, false);

        // 2. 缺少 rebindRecoveredVault 能力时：写入前直接拦截，零 commit
        const hostNoRebind = new FakeElement('div');
        await createReviewHistoryTab(makeApp({ noRebind: true }))(hostNoRebind);
        const inputNoRebind = hostNoRebind.querySelector('#wc-zip-file');
        inputNoRebind.files = [makeZipFile()];
        await inputNoRebind.dispatchChange();
        assert.equal(dstVcs.activeHeadCommitId, null);
        assert.equal((await dstStorage.keys('commits')).length, 0);

        // 3. 用户取消确认：零 commit，原异常指针完好无损
        globalThis.window.confirm = (msg) => {
            confirmMessages.push(msg);
            return nextConfirm;
        };
        const zipInput = host.querySelector('#wc-zip-file');
        nextConfirm = false;
        zipInput.files = [makeZipFile()];
        await zipInput.dispatchChange();
        assert.match(confirmMessages.at(-1), /恢复替换确认/);
        assert.equal(dstVcs.activeHeadCommitId, null);
        assert.equal((await dstStorage.keys('commits')).length, 0);
        assert.equal(chatMeta.wikicore.vault_id, 'broken-vault');

        // 4. 确认弹窗期间切聊（gen 变化）：写入前再次校验拦截，零 commit
        globalThis.window.confirm = (msg) => {
            confirmMessages.push(msg);
            bindGen += 1;
            return true;
        };
        zipInput.files = [makeZipFile()];
        await zipInput.dispatchChange();
        assert.equal(dstVcs.activeHeadCommitId, null);
        assert.equal((await dstStorage.keys('commits')).length, 0);

        // 5. 落盘后切聊：rebindRecoveredVault 拒绝覆盖新聊天指针，且未误调 persistMetadataPointer
        bindGen = 10;
        rebindShouldThrow = true;
        globalThis.window.confirm = () => true;
        zipInput.files = [makeZipFile()];
        await zipInput.dispatchChange();
        assert.equal(persistCalled, 0);
        assert.equal(rebindCalls.length, 1);
        assert.equal(rebindCalls[0].guard.expectedMeta, chatMeta);
        assert.equal(rebindCalls[0].guard.expectedGen, 10);
        assert.equal(chatMeta.wikicore.vault_id, 'broken-vault');
        assert.equal(loadStatus.blocked, true);

        // 6. 正常确认恢复：完成导入并受控重绑，解除保护态
        rebindShouldThrow = false;
        rebindCalls = [];
        zipInput.files = [makeZipFile()];
        await zipInput.dispatchChange();
        assert.equal(persistCalled, 0);
        assert.equal(rebindCalls.length, 1);
        assert.equal(rebindCalls[0].pointer.head_commit, dstVcs.activeHeadCommitId);
        assert.equal(chatMeta.wikicore.head_commit, dstVcs.activeHeadCommitId);
        assert.equal(loadStatus.blocked, false);
        assert.equal(host.querySelector('[data-recovery-export-note]'), null);
    });
});

test('真实 WASM 全库体检 + UI 一键移交超过15项，助手核实后复检不再默认勾选，修改对应页后重新出现', async (t) => {
    const { createLintAwareToolRunner, listLintReview } = await import('../src/agent/lint-review.js');
    const { WikiAgentTools, runAgentTurn, createAgentSession } = await import('../src/agent/wiki-agent.js');
    const storage = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(storage, vm);
    await vcs.initializeNewVault();
    const seed = await vcs.getActiveFiles();
    for(let i=1;i<=23;i++) {
        seed['wiki/lore/体检页'+i+'.md'] = `---\ntitle: 体检页${i}\ncategory: lore\nsummary: 测试页 \n---\n## 摘要\n- 提及尚未建库的 [[体检缺失目标${i}]]\n`;
    }
    await vcs.createCommit({filesMap:seed,summary:'体检测试库'});
    await withFakeDom(async () => {
        let payload = null;
        const app = {
            storage, vcs, vaultManager:vm,
            settingsStore:{get:()=>createDefaultSettings(),setPath:async()=>{}},
            getMessages:()=>[],getChatMetadata:()=>({}),
            workspace:{selectTab:(tab, opts)=>{assert.equal(tab,'agent');payload=opts.payload;}}
        };
        const host = new FakeElement('div');
        const render = createReviewHistoryTab(app);
        await render(host);
        await host.querySelector('#wc-run-lint-btn').dispatchClick();
        const n = host.querySelectorAll('.wc-lint-pick:checked').length;
        assert.ok(n >= 23, '真实 lint 至少应选出23条断链问题');
        await host.querySelector('#wc-lint-send-agent').dispatchClick();
        assert.equal(payload.lintReview.items.length,n);
        const initial=payload.lintReview.items.find(i=>i.issue.code==='BROKEN_LINK'&&i.id>15);
        assert.ok(initial,'第15条后的真问题必须进入队列');
        assert.match(listLintReview(payload.lintReview,{offset:initial.id-1}).text,new RegExp('#'+initial.id+' '));
        // actual native Agent harness with structured tools and real VaultManager-backed page read
        const s=createAgentSession('体检');
        s.lintReview=payload.lintReview;
        const tools=new WikiAgentTools({
            getVaultId:()=>vcs.activeVaultId,
            vaultManager:vm.mainVault,
            getHeadFiles:()=>vcs.getActiveFiles(),
            permission:'readonly'
        });
        const run=createLintAwareToolRunner({review:s.lintReview, tools, storage,
            getVaultId:()=>vcs.activeVaultId,getHead:()=>vcs.getHeadCommit(),
            persistSession:async()=>storage.set('agent_sessions',s.id,s)});
        const actions=[
            {name:'list_lint_issues',args:{offset:initial.id-1}},
            {name:'read_page',args:{page:initial.issue.page_id}},
            {name:'record_lint_review',args:{id:initial.id,outcome:'no_change',reason:'仅提及非必要独立词条；保留，不虚构关联'}}
        ];
        let call=0;
        await runAgentTurn({session:s,userText:payload.prompt,initialProtocol:'native',tools:{run},
            callModel:async (_messages,opts)=>{
                assert.ok(opts.tools.some(t=>t.function.name==='record_lint_review'));
                return call<actions.length?{toolCalls:[actions[call++]]}:'已核实本项';
            }});
        assert.equal(s.lintReview.decisions[initial.id]?.outcome,'no_change');
        // New render/scan, like returning to the workspace after assistant execution.
        await host.querySelector('#wc-run-lint-btn').dispatchClick();
        assert.equal(host.querySelectorAll('.wc-lint-pick:checked').length,n-1);
        const show=host.querySelector('#wc-show-reviewed');
        assert.ok(show);
        await show.dispatchClick();
        assert.match(host.textContent,/仅提及非必要独立词条/);
        await host.querySelector('#wc-show-reviewed').dispatchClick();
        const p=Object.keys(initial.pageHashes)[0];
        await vcs.createCommit({filesMap:{...seed,[p]:seed[p]+'\n- 新增相关事实\n'},summary:'相关词条更新'});
        await render(host);
        await host.querySelector('#wc-run-lint-btn').dispatchClick();
        assert.equal(host.querySelectorAll('.wc-lint-pick:checked').length,n);
        assert.equal(host.querySelector('#wc-show-reviewed'),null);
    });
});
