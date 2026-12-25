import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultSettings, LOCKED_EXTRACTION_SCHEMA } from '../src/config/defaults.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { createChatBinding } from '../src/storage/chat-binding.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { startColdStartWizard } from '../src/migrate/cold-start.js';
import { formatHeaderLoadBadge, guardVaultTab } from '../src/ui/chat-load-gate.js';
import { bootstrapWikiCoreApp } from '../index.js';

function createMockElement(tagName) {
    const classSet = new Set();
    let htmlText = '';
    const el = {
        tagName: String(tagName || 'div').toUpperCase(),
        id: '',
        className: '',
        textContent: '',
        value: '',
        checked: false,
        hidden: false,
        disabled: false,
        open: false,
        tabIndex: 0,
        dataset: {},
        style: {},
        attrs: {},
        children: [],
        listeners: {},
        isConnected: true,
        get innerHTML() {
            return htmlText;
        },
        set innerHTML(val) {
            htmlText = String(val || '');
            this.children = [];
            const tagRe = /<([a-z0-9-]+)([^>]*)>/gi;
            let match;
            while ((match = tagRe.exec(htmlText)) !== null) {
                const rawTag = match[1];
                if (rawTag.startsWith('/')) continue;
                const attrText = match[2] || '';
                const child = createMockElement(rawTag);
                const idMatch = attrText.match(/\bid="([^"]*)"/i);
                const clsMatch = attrText.match(/\bclass="([^"]*)"/i);
                if (idMatch) child.id = idMatch[1];
                if (clsMatch) child.className = clsMatch[1];
                this.children.push(child);
            }
        },
        classList: {
            add: (...names) => names.forEach((n) => classSet.add(n)),
            remove: (...names) => names.forEach((n) => classSet.delete(n)),
            toggle: (n, force) => {
                const next = force === undefined ? !classSet.has(n) : Boolean(force);
                if (next) classSet.add(n);
                else classSet.delete(n);
                return next;
            },
            contains: (n) => classSet.has(n)
        },
        setAttribute(k, v) {
            this.attrs[k] = String(v);
            if (k === 'id') this.id = String(v);
        },
        getAttribute(k) {
            return this.attrs[k];
        },
        removeAttribute(k) {
            delete this.attrs[k];
        },
        hasAttribute(k) {
            return Object.prototype.hasOwnProperty.call(this.attrs, k);
        },
        addEventListener(type, fn) {
            this.listeners[type] = this.listeners[type] || [];
            this.listeners[type].push(fn);
        },
        removeEventListener() {},
        async trigger(type) {
            for (const fn of this.listeners[type] || []) {
                await fn({ currentTarget: this, target: this });
            }
        },
        append(...nodes) {
            this.children.push(...nodes);
        },
        appendChild(node) {
            this.children.push(node);
            return node;
        },
        replaceChildren(...nodes) {
            this.children = [...nodes];
        },
        remove() {},
        showModal() {
            this.open = true;
        },
        close() {
            this.open = false;
        },
        focus() {},
        scrollIntoView() {},
        closest() {
            return null;
        },
        querySelector(sel) {
            return this.querySelectorAll(sel)[0] || null;
        },
        querySelectorAll(sel) {
            return this.findAll((node) => {
                if (sel.startsWith('#')) return node.id === sel.slice(1);
                if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
                const attrMatch = sel.match(/^\[([^=\]]+)="([^"]+)"\]$/);
                if (attrMatch) return node.getAttribute?.(attrMatch[1]) === attrMatch[2];
                return false;
            });
        },
        findAll(pred, out = []) {
            if (pred(this)) out.push(this);
            for (const ch of this.children) {
                if (ch && typeof ch.findAll === 'function') ch.findAll(pred, out);
            }
            return out;
        }
    };
    return el;
}

function withMockDocument(fn) {
    const prevDoc = globalThis.document;
    const prevDialog = globalThis.HTMLDialogElement;
    const body = createMockElement('body');
    const doc = {
        readyState: 'complete',
        body,
        createElement: (tag) => createMockElement(tag),
        querySelector: (sel) => body.querySelector(sel),
        querySelectorAll: (sel) => body.querySelectorAll(sel),
        addEventListener: () => {}
    };
    globalThis.document = doc;
    globalThis.HTMLDialogElement = class {
        constructor() {}
    };
    globalThis.HTMLDialogElement.prototype.closedBy = 'any';
    return Promise.resolve()
        .then(() => fn(doc))
        .finally(() => {
            if (prevDoc === undefined) delete globalThis.document;
            else globalThis.document = prevDoc;
            if (prevDialog === undefined) delete globalThis.HTMLDialogElement;
            else globalThis.HTMLDialogElement = prevDialog;
        });
}

test('defaults.js 校验：schema 支持五类非人物凝练提取且包含 profileSynth 默认值', () => {
    const schema = JSON.parse(LOCKED_EXTRACTION_SCHEMA);
    const op = schema.entity_ops[0];
    assert.equal(op.category, 'character | location | item | faction | lore');
    assert.match(op.field, /set_state/);
    assert.match(op.field, /set_core/);
    assert.doesNotMatch(op.value, /必须逐字摘录/);
    assert.match(op.value, /客观凝练提取要点/);
    assert.match(op.value, /方位、陈设、数量、归属与专名/);
    assert.match(op.value, /严禁脑补原文未提及内容/);
    assert.match(op.value, /归属不能确定则不写/);
    for (const keep of ['用户设定纠偏', '文献、出处和专名', 'set_status', 'add_secret', 'add_promise', 'supersede_fact']) {
        assert.ok(op.value.includes(keep), `应保留说明：${keep}`);
    }

    const defaults = createDefaultSettings();
    assert.equal(defaults.runner.autoProfileSynthesis, false);
    assert.deepEqual(defaults.runner.profileSynth, {
        concurrency: 1,
        requestIntervalSec: 2,
        rateLimitCooldownSec: 60,
        maxManualBatch: 15,
        autoEnabled: false,
        autoMaxPerDrain: 2,
        minFacts: 4,
        commitEvery: 5
    });
});

test('全新聊天在阈值内自动无感建库，0 楼无指针等待稳定不抢建，超阈值进入冷启动向导', async (t) => {
    const db = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(db, vm);
    let saves = 0;

    // 1. 0 楼且无指针保持 loading，不抢建空库
    let ctx = { chatId: 'new-1', chat: [], chatMetadata: {}, saveMetadata: async () => { saves += 1; } };
    const binding = createChatBinding({
        getCtx: () => ctx,
        vcs,
        countFloors: (arr) => arr.length,
        getAutoInitThreshold: () => 20,
        delay: async () => {}
    });
    assert.equal((await binding.request()).status, 'loading');
    assert.equal(saves, 0);
    assert.equal(ctx.chatMetadata.wikicore, undefined);

    // 2. 首条消息到达且在阈值 20 内，自动无感建库并持久化指针
    ctx.chat.push({ mes: '开场白' });
    const autoRes = await binding.request();
    assert.equal(autoRes.status, 'auto-initialized');
    assert.equal(saves, 1);
    assert.equal(ctx.chatMetadata.wikicore.head_commit, autoRes.commit.commitId);
    assert.equal(binding.canUse(), true);

    // 3. 存量无库老档超出阈值时进入 needs-cold-start，不自动建库
    ctx = {
        chatId: 'legacy-25',
        chat: Array.from({ length: 25 }, (_, i) => ({ mes: `旧楼 ${i + 1}` })),
        chatMetadata: {},
        saveMetadata: async () => { saves += 1; }
    };
    const legacyRes = await binding.request();
    assert.equal(legacyRes.status, 'needs-cold-start');
    assert.equal(legacyRes.validFloorCount, 25);
    assert.equal(saves, 1);
    assert.equal(ctx.chatMetadata.wikicore, undefined);
    assert.equal(binding.canUse(), true);
});

test('手动冷启动途中老存档指针迟到时拒绝覆盖原元数据与排队', async () => {
    const original = { vault_id: 'old', head_commit: 'saved' };
    const chatMetadata = {};
    let saved = 0;
    let jobs = 0;
    const vcs = {
        async initializeNewVault() {
            chatMetadata.wikicore = original;
            return { commitId: 'new' };
        },
        buildMetadataPointer() {
            throw new Error('不应产生替代指针');
        }
    };
    await assert.rejects(
        startColdStartWizard({
            vcs,
            chatMetadata,
            jobQueue: { async enqueueRange() { jobs += 1; } },
            importLegacyCards: false,
            canInitialize: () => !chatMetadata.wikicore,
            persistMetadata: async () => { saved += 1; }
        }),
        /未覆盖/
    );
    assert.equal(chatMetadata.wikicore, original);
    assert.equal(saved, 0);
    assert.equal(jobs, 0);
});

test('已有指针但 commit/Blob 缺失或指针残缺时进入保护态，绝不覆盖原指针且恢复后可重新绑定', async (t) => {
    const db = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(db, vm);
    const initial = await vcs.initializeNewVault();
    const commit = await vcs.createCommit({
        vaultId: initial.vaultId,
        parentId: initial.commitId,
        filesMap: { 'wiki/lore/test.md': '已保存正文' },
        floorRange: [1, 2000],
        compiledThrough: 2000,
        activate: true
    });
    const ptr = vcs.buildMetadataPointer(commit);
    const savedCommit = await db.get('commits', ptr.head_commit);
    const targetSha = savedCommit.tree['wiki/lore/test.md'];
    const savedBlob = await db.get('blobs', targetSha);
    let writes = 0;

    // 场景 A：commit 记录临时缺失
    await db.del('commits', ptr.head_commit);
    const metaA = { wikicore: ptr };
    for (const validFloorCount of [0, 2, 2000]) {
        await assert.rejects(
            vcs.bindChatContext({ chatMetadata: metaA, validFloorCount, persistMetadata: () => { writes += 1; } }),
            { code: 'WIKI_RECOVERY_REQUIRED' }
        );
        assert.equal(metaA.wikicore, ptr);
        assert.equal(vcs.activeHeadCommitId, null);
    }
    await db.set('commits', ptr.head_commit, savedCommit);

    // 场景 B：snapshot 与 blob 同时缺失，checkoutCommit 与 bindChatContext 均应回滚指针保护态
    await db.del('snapshots', ptr.head_commit);
    await db.del('blobs', targetSha);
    await assert.rejects(
        vcs.bindChatContext({ chatMetadata: metaA, validFloorCount: 2000, persistMetadata: () => { writes += 1; } }),
        { code: 'WIKI_RECOVERY_REQUIRED' }
    );
    assert.equal(metaA.wikicore, ptr);
    assert.equal(vcs.activeHeadCommitId, null);
    assert.equal(vcs.activeVaultId, null);

    // 场景 C：0 楼残缺指针通过 chat-binding 也应进入 recovery-required 而非无限 loading
    const brokenPtr = { vault_id: 'old-vault' };
    const ctxBroken = { chatId: 'broken', chat: [], chatMetadata: { wikicore: brokenPtr }, saveMetadata: async () => { writes += 1; } };
    const brokenBinding = createChatBinding({
        getCtx: () => ctxBroken,
        vcs,
        countFloors: (x) => x.length,
        getAutoInitThreshold: () => 20,
        delay: async () => {}
    });
    const brokenState = await brokenBinding.request();
    assert.equal(brokenState.status, 'recovery-required');
    assert.equal(brokenState.blocked, true);
    assert.equal(ctxBroken.chatMetadata.wikicore, brokenPtr);
    assert.equal(writes, 0);

    // 恢复缺失 Blob 后重新绑定成功
    await db.set('blobs', targetSha, savedBlob);
    const recovered = await vcs.bindChatContext({ chatMetadata: metaA, validFloorCount: 2000 });
    assert.equal(recovered.commit.commitId, ptr.head_commit);
    assert.equal((await vcs.getActiveFiles())['wiki/lore/test.md'], '已保存正文');
});

test('getBlob 缺失抛错，空串合法；readTreeFiles 分块读取正常且遇缺失拒绝静默返回空串', async () => {
    const db = new MemoryStorageAdapter();
    const vcs = new MiniVCS(db, {});
    const emptySha = await vcs.putBlob('');
    assert.deepEqual(await vcs.readTreeFiles({ empty: emptySha }), { empty: '' });

    const tree = {};
    for (let i = 0; i < 20; i += 1) {
        tree[`wiki/lore/p${i}.md`] = await vcs.putBlob(`内容-${i}`);
    }
    const loaded = await vcs.readTreeFiles(tree);
    assert.equal(Object.keys(loaded).length, 20);
    assert.equal(loaded['wiki/lore/p19.md'], '内容-19');

    await assert.rejects(vcs.readTreeFiles({ ...tree, broken: 'missing-sha' }), /尚未读全/);
});

test('宿主 saveMetadata 失败进入 save-failed 保护态，切聊防串库且重试不另建新库', async (t) => {
    const db = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(db, vm);
    let attempts = 0;
    const ctx = {
        chatId: 'a',
        chat: [{ mes: 'opening' }],
        chatMetadata: {},
        saveMetadata: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('host offline');
        }
    };
    const binding = createChatBinding({
        getCtx: () => ctx,
        vcs,
        countFloors: (x) => x.length,
        getAutoInitThreshold: () => 20,
        delay: async () => {}
    });
    const first = await binding.request();
    assert.equal(first.status, 'save-failed');
    assert.equal(binding.canUse(), false);
    const savedPtr = ctx.chatMetadata.wikicore;
    assert.ok(savedPtr?.head_commit);

    const retried = await binding.request();
    assert.equal(retried.status, 'bound');
    assert.equal(attempts, 2);
    assert.deepEqual(ctx.chatMetadata.wikicore, savedPtr);
    assert.equal(binding.canUse(), true);
});

test('guardVaultTab 支持 block 与 banner 模式：恢复引导卡提供 3 个按钮且不锁死备份通道', async () => {
    await withMockDocument(async () => {
        let openedBackup = 0;
        let retried = 0;
        let refreshed = 0;
        let renderedCount = 0;
        let diagCalls = 0;
        let logForwarded = 0;
        let loadStatus = {
            blocked: true,
            status: 'recovery-required',
            message: '模拟长报错'.repeat(20)
        };

        const app = {
            getChatLoadStatus: () => loadStatus,
            handleChatChanged: async () => { retried += 1; },
            openBackupRestoreTab: () => { openedBackup += 1; },
            getLocalVaultDiagnostics: async () => {
                diagCalls += 1;
                return {
                    status: 'recovery-required',
                    backend: 'memory',
                    pointer: { vault_id: 'v_123', head_commit: 'cm_456', compiled_through: 200 },
                    headCommitExists: true,
                    headTreeFileCount: 12,
                    missingBlobCount: 1,
                    missingBlobSamples: ['wiki/lore/a.md (deadbeef)'],
                    errorSummary: '缺失正文块',
                    storageCounts: { commits: 3, blobs: 11, snapshots: 1, jobs_reviews: 0 }
                };
            },
            workspace: {
                refreshActiveTab: () => { refreshed += 1; },
                selectTab: () => {}
            }
        };

        const renderer = (mount) => {
            renderedCount += 1;
            const body = createMockElement('div');
            body.className = 'backup-ready';
            mount.replaceChildren(body);
        };
        renderer.onLogUpdate = () => { logForwarded += 1; };

        // 1. block 模式：阻断页签本体并展示恢复引导卡 3 个按钮
        const blockPanel = createMockElement('div');
        const guardedBlock = guardVaultTab(app, renderer, { mode: 'block' });
        guardedBlock(blockPanel);
        assert.equal(renderedCount, 0);
        const card = blockPanel.findAll((n) => n.className.includes('wc-recovery-card'))[0];
        assert.ok(card);
        const btns = card.findAll((n) => n.tagName === 'BUTTON');
        assert.deepEqual(btns.map((b) => b.textContent), ['重新读取当前聊天', '前往备份与恢复', '查看本地库诊断']);

        await btns[0].trigger('click');
        assert.equal(retried, 1);
        assert.equal(refreshed, 1);

        await btns[1].trigger('click');
        assert.equal(openedBackup, 1);

        const diagBox = card.findAll((n) => n.className.includes('wc-recovery-diag'))[0];
        assert.equal(diagBox.hidden, true);
        await btns[2].trigger('click');
        assert.equal(diagCalls, 1);
        assert.equal(diagBox.hidden, false);
        assert.match(diagBox.textContent, /v_123/);
        assert.match(diagBox.textContent, /cm_456/);
        assert.match(diagBox.textContent, /missingBlob|缺失正文块：1/);
        assert.match(diagBox.textContent, /不包含 API Key/);
        guardedBlock.onLogUpdate(blockPanel, {});
        assert.equal(logForwarded, 0);

        // 2. banner 模式：顶部渲染恢复引导卡，下方页签本体仍可正常使用
        const bannerPanel = createMockElement('div');
        const guardedBanner = guardVaultTab(app, renderer, { mode: 'banner' });
        guardedBanner(bannerPanel);
        assert.equal(renderedCount, 1);
        assert.equal(bannerPanel.findAll((n) => n.className.includes('wc-recovery-card')).length, 1);
        assert.equal(bannerPanel.findAll((n) => n.className === 'backup-ready').length, 1);
        guardedBanner.onLogUpdate(bannerPanel, {});
        assert.equal(logForwarded, 1);

        // 3. 顶栏状态词简短，绝不透出长报错
        assert.equal(formatHeaderLoadBadge({ blocked: true, status: 'loading', message: 'x'.repeat(100) }), '加载保护中');
        assert.equal(formatHeaderLoadBadge({ blocked: true, status: 'recovery-required', message: 'x'.repeat(100) }), '待恢复');
        assert.equal(formatHeaderLoadBadge({ blocked: true, status: 'save-failed', message: 'x'.repeat(100) }), '指针未确认');
        assert.equal(formatHeaderLoadBadge({ blocked: false, status: 'bound', message: '' }), '');
    });
});

test('bootstrapWikiCoreApp 诊断接口脱敏不泄露 secrets 表 API Key，且正确统计缺失 Blob 与短状态栏', async () => {
    await withMockDocument(async () => {
        let saves = 0;
        const stCtx = {
            chatId: 'diag-chat',
            chat: [{ mes: '第一楼开场' }],
            chatMetadata: {},
            saveMetadata: async () => { saves += 1; }
        };
        const app = await bootstrapWikiCoreApp({
            stContextOverride: stCtx,
            forceMemoryStorage: true
        });
        assert.equal(saves, 1);
        assert.equal(app.getChatLoadStatus().status, 'auto-initialized');

        const secretVal = 'sk-super-secret-value-99999';
        await app.storage.set('secrets', 'default-openai', secretVal);

        const ptr = stCtx.chatMetadata.wikicore;
        const head = await app.vcs.getCommit(ptr.head_commit);
        const firstSha = Object.values(head.tree)[0];
        await app.storage.del('snapshots', ptr.head_commit);
        await app.storage.del('blobs', firstSha);

        const diag = await app.getLocalVaultDiagnostics();
        assert.equal(diag.headCommitExists, true);
        assert.equal(diag.missingBlobCount, 1);
        assert.equal(diag.pointer.vault_id, ptr.vault_id);
        assert.equal(diag.pointer.head_commit, ptr.head_commit);
        assert.doesNotMatch(JSON.stringify(diag), /sk-super-secret-value-99999/);

        // 验证 openBackupRestoreTab 可切换至 review 页签且不抛错
        assert.doesNotThrow(() => app.openBackupRestoreTab());
        assert.equal(app.workspace.activeTab, 'review');

        // 重新读取进入待恢复态，原指针保留不被清空或覆盖，顶栏仅展示简短状态词
        const rebind = await app.handleChatChanged();
        assert.equal(rebind.status, 'recovery-required');
        assert.equal(stCtx.chatMetadata.wikicore.head_commit, ptr.head_commit);
        assert.equal(app.workspace.headerMeta.textContent, '待恢复');
        app.workspace.destroy();
        app.vaultManager.dispose();
    });
});

test('默认自动建库阈值为 20 楼，且 recovery-required 受控重绑接口防切聊/正常态误覆写', async () => {
    await withMockDocument(async () => {
        // 1. 15 楼新聊天在默认阈值 20 楼内自动建库
        let saves15 = 0;
        const ctx15 = {
            chatId: 'auto-15',
            chat: Array.from({ length: 15 }, (_, i) => ({ mes: `开局第${i + 1}楼` })),
            chatMetadata: {},
            saveMetadata: async () => { saves15 += 1; }
        };
        const app15 = await bootstrapWikiCoreApp({ stContextOverride: ctx15, forceMemoryStorage: true });
        assert.equal(app15.getChatLoadStatus().status, 'auto-initialized');
        assert.equal(saves15, 1);
        assert.ok(ctx15.chatMetadata.wikicore?.head_commit);

        // 正常已绑定态下拒绝调用 rebindRecoveredVault
        await assert.rejects(
            app15.rebindRecoveredVault(ctx15.chatMetadata.wikicore, app15.captureChatBindContext()),
            /不在待恢复保护态/
        );
        app15.workspace.destroy();
        app15.vaultManager.dispose();

        // 2. 21 楼无指针老档进入冷启动向导
        let saves21 = 0;
        const ctx21 = {
            chatId: 'legacy-21',
            chat: Array.from({ length: 21 }, (_, i) => ({ mes: `旧楼${i + 1}` })),
            chatMetadata: {},
            saveMetadata: async () => { saves21 += 1; }
        };
        const app21 = await bootstrapWikiCoreApp({ stContextOverride: ctx21, forceMemoryStorage: true });
        assert.equal(app21.getChatLoadStatus().status, 'needs-cold-start');
        assert.equal(saves21, 0);
        app21.workspace.destroy();
        app21.vaultManager.dispose();

        // 3. recovery-required 保护态：切聊或代次变化拒绝替换；匹配时成功重绑并解除保护态；保存失败抛错不吞错
        let failSave = false;
        let savesRec = 0;
        const oldPtr = { vault_id: 'lost-vault', head_commit: 'lost-commit', compiled_through: 100 };
        const stCtx = {
            chatId: 'rec-chat',
            chat: [{ mes: '老档消息' }],
            chatMetadata: { wikicore: oldPtr },
            saveMetadata: async () => {
                savesRec += 1;
                if (failSave) throw new Error('disk full');
            }
        };
        const app = await bootstrapWikiCoreApp({ stContextOverride: stCtx, forceMemoryStorage: true });
        assert.equal(app.getChatLoadStatus().status, 'recovery-required');
        const guard = app.captureChatBindContext();
        assert.equal(guard.meta, stCtx.chatMetadata);

        const newCommit = await app.vcs.initializeNewVault();
        const newPtr = app.vcs.buildMetadataPointer(newCommit);

        // 切聊/元对象不一致拒绝覆写
        await assert.rejects(
            app.rebindRecoveredVault(newPtr, { meta: {}, gen: guard.gen }),
            /聊天已切换/
        );
        assert.equal(stCtx.chatMetadata.wikicore, oldPtr);
        assert.equal(app.getChatLoadStatus().status, 'recovery-required');

        // 切聊代次不一致拒绝覆写
        await assert.rejects(
            app.rebindRecoveredVault(newPtr, { meta: guard.meta, gen: guard.gen - 1 }),
            /切聊代次已变化/
        );
        assert.equal(stCtx.chatMetadata.wikicore, oldPtr);

        // saveMetadata 失败抛错且转入 save-failed，不静默吞错
        failSave = true;
        await assert.rejects(app.rebindRecoveredVault(newPtr, guard), /disk full/);
        assert.equal(app.getChatLoadStatus().status, 'save-failed');
        assert.equal(app.workspace.headerMeta.textContent, '指针未确认');

        // 重新测试正常成功重绑（先重置回 recovery-required）
        failSave = false;
        stCtx.chatMetadata.wikicore = oldPtr;
        const reLocked = await app.handleChatChanged();
        assert.equal(reLocked.status, 'recovery-required');
        const guard2 = app.captureChatBindContext();
        const recoveredCommit = await app.vcs.initializeNewVault();
        const recoveredPtr = app.vcs.buildMetadataPointer(recoveredCommit);
        const rebound = await app.rebindRecoveredVault(recoveredPtr, guard2);
        assert.equal(rebound.status, 'bound');
        assert.equal(rebound.previousPointer, oldPtr);
        assert.equal(stCtx.chatMetadata.wikicore.head_commit, recoveredPtr.head_commit);
        assert.equal(app.getChatLoadStatus().blocked, false);
        assert.match(app.workspace.headerMeta.textContent, /MEM · F0\/1/);

        // 无 saveMetadata 接口时拒绝重绑且不污染原指针
        const ctxNoSave = { chatId: 'nosave', chat: [{ mes: 'x' }], chatMetadata: { wikicore: oldPtr } };
        const appNoSave = await bootstrapWikiCoreApp({ stContextOverride: ctxNoSave, forceMemoryStorage: true });
        assert.equal(appNoSave.getChatLoadStatus().status, 'recovery-required');
        const guardNoSave = appNoSave.captureChatBindContext();
        const commitNoSave = await appNoSave.vcs.initializeNewVault();
        await assert.rejects(
            appNoSave.rebindRecoveredVault(appNoSave.vcs.buildMetadataPointer(commitNoSave), guardNoSave),
            /没有 saveMetadata 接口/
        );
        assert.equal(ctxNoSave.chatMetadata.wikicore, oldPtr);

        appNoSave.workspace.destroy();
        appNoSave.vaultManager.dispose();
        app.workspace.destroy();
        app.vaultManager.dispose();
    });
});
