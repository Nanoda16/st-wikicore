import test from 'node:test';
import assert from 'node:assert/strict';
import { SettingsStore } from '../src/config/settings-store.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';

import { compileWindow } from '../src/write-path/compile-plan.js';

test('无效跨度和缓冲回退默认配置，显式零缓冲保留', () => {
    for (const v of ['', ' ', 'abc', null, Infinity]) {
        const bounds = compileWindow({}, [], { batchSize: v, bufferSize: v });
        assert.equal(bounds.threshold, 14);
    }
    assert.equal(compileWindow({}, [], { bufferSize: '0' }).threshold, 10);
});

async function setup(t, count = 18) {
    const storage = new MemoryStorageAdapter();
    const vaultManager = new VaultManager();
    await vaultManager.init();
    t.after(() => vaultManager.dispose());
    const vcs = new MiniVCS(storage, vaultManager);
    await vcs.initializeNewVault();
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    await settingsStore.update(s => {
        Object.assign(s.api.profiles[0], { baseUrl: 'https://example.invalid/v1', model: 'offline' });
        Object.assign(s.runner, { batchSize: 10, bufferSize: 4, autoHideCompiledFloors: false });
        s.review.policy = 'auto';
        return s;
    });
    await settingsStore.setApiKey(settingsStore.getProfileForTask('extract').id, 'offline');
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        return Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: JSON.stringify({ episode_summary: '检查旧屋陈设。', events: [] })
        } }] });
    };
    const ctx = { chatId: 'old', chat: Array.from({ length: count }, () => ({ mes: '检查旧屋陈设。' })) };
    const queue = new CompileJobQueue({ storage, settingsStore, vcs, vaultManager, fetchImpl, stContextProvider: () => ctx });
    queue.setMessageProvider(() => ctx.chat);
    const idle = () => new Promise(resolve => {
        const off = queue.subscribe(({ type }) => { if (type === 'idle') { off(); resolve(); } });
    });
    return { queue, vcs, ctx, idle, calls: () => calls };
}

test('一键补编读取配置期间切聊，不把旧楼层范围派给新库', async t => {
    const { queue, vcs, ctx, calls, idle } = await setup(t);
    const done = idle();
    queue.settingsStore.hasConfiguredApi = async () => {
        ctx.chatId = 'new';
        ctx.chat = [{ mes: '新聊天' }];
        await vcs.initializeNewVault();
        return true;
    };
    const res = await queue.triggerCatchupNow(ctx.chat);
    if (res.triggered) await done;
    assert.deepEqual({
        triggered: res.triggered, jobs: queue.jobs.map(j => [j.chatId, j.startFloor, j.endFloor]),
        calls: calls(), compiledThrough: (await vcs.getHeadCommit()).compiledThrough
    }, { triggered: false, jobs: [], calls: 0, compiledThrough: 0 });
});

test('连续点击补编只安排一次，保留尾批及四楼缓冲', async t => {
    const { queue, vcs, ctx, calls, idle } = await setup(t);
    const done = idle();
    const attempts = await Promise.all([queue.triggerCatchupNow(ctx.chat), queue.triggerCatchupNow(ctx.chat)]);
    await done;
    assert.deepEqual({
        triggered: attempts.filter(r => r.triggered).length, jobs: queue.jobs.map(j => [j.startFloor, j.endFloor]),
        calls: calls(), compiledThrough: (await vcs.getHeadCommit()).compiledThrough
    }, { triggered: 1, jobs: [[1, 10], [11, 14]], calls: 2, compiledThrough: 14 });
});

test('长档自动编译只追赶两批，剩余积压可手动补齐并保留缓冲', async t => {
    const { queue, vcs, ctx, calls, idle } = await setup(t, 49);
    const done = idle();
    assert.equal(await queue.checkAutoTrigger(ctx.chat), true);
    await done;
    assert.equal(calls(), 3);
    const status = await queue.getBacklogStatus(ctx.chat);
    assert.equal(status.code, 'catchup_limit_reached');
    assert.equal(status.compiledThrough, 30);
    const head = await vcs.getHeadCommit();
    const filesMap = await vcs.readTreeFiles(head.tree);
    filesMap['wiki/note.md'] = '无关编辑';
    await vcs.createCommit({ filesMap, compiledThrough: 30, source: 'manual' });
    assert.equal((await queue.getBacklogStatus(ctx.chat)).code, 'catchup_limit_reached');
    assert.notEqual((await queue.getBacklogStatus(ctx.chat, { ...head, compiledThrough: 31 })).code, 'catchup_limit_reached');
    const more = idle();
    assert.equal((await queue.triggerCatchupNow(ctx.chat)).triggered, true);
    await more;
    assert.equal(calls(), 5);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 45);
    assert.equal((await queue.getBacklogStatus(ctx.chat)).code, 'below_threshold');
});

test('不足整批但超出缓冲可一键补编，自动仍等整批', async t => {
    const { queue, ctx, idle } = await setup(t, 8);
    const status = await queue.getBacklogStatus(ctx.chat);
    assert.equal(status.canTriggerCatchup, true);
    assert.equal(status.needsCatchup, false);
    assert.equal(await queue.checkAutoTrigger(ctx.chat), false);
    const done = idle();
    const result = await queue.triggerCatchupNow(ctx.chat);
    assert.deepEqual([result.startFloor, result.endFloor], [1, 4]);
    await done;
});

test('切换记忆库隔离日志、角标与操作状态，不中断原库任务', async t => {
    const { queue, vcs } = await setup(t);
    const original = vcs.activeVaultId;
    queue.runningVaultId = original;
    queue.isRunning = true;
    queue._activeApiMeta = { startedAt: Date.now(), model: 'old' };
    queue.reviews.push({ vaultId: original, id: 'old' });
    queue._pushLog('原库消息');
    for (const next of [null, 'next']) {
        vcs.activeVaultId = next;
        const state = queue.getState();
        assert.equal(state.pendingReviewCount, 0);
        assert.equal(state.isRunning, false);
        assert.equal(state.otherBusy, true);
        assert.equal(state.activeApiMeta, null);
        assert.deepEqual(state.logs, []);
    }
    vcs.activeVaultId = original;
    assert.equal(queue.getState().pendingReviewCount, 1);
    assert.match(queue.getState().logs[0], /原库消息/);
});

test('有未识别记录的有效 JSON 转待审，不推进编译进度', async t => {
    const { queue, vcs, ctx } = await setup(t);
    queue.fetchImpl = async () => Response.json({ choices: [{ message: {
        content: JSON.stringify({ events: [], entries: [{ title: '未识别' }] })
    } }] });
    const result = await queue.executeSingleBatch({ startFloor: 1, endFloor: 10, messages: ctx.chat });
    assert.equal(result.queuedForReview, true);
    assert.match(queue.reviews[0].reasons.join(' '), /entries/);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 0);
});

test('仅保存 B 保留 A，明确绑定后重载并执行编译，实际请求走 B', async t => {
    const { queue, ctx } = await setup(t);
    const store = queue.settingsStore;
    const a = store.getProfileForTask('extract').id;
    const b = { id: 'B', kind: 'chat', name: '备用', baseUrl: 'https://b.invalid/v1', model: 'model-b', key: 'synthetic-b' };
    await store.saveApiProfile(b);
    assert.equal(store.getProfileForTask('extract').id, a);
    assert.equal(store.getProfileForTask('polish').id, a);
    await store.saveApiProfile(b, ['extract', 'polish']);
    const reloaded = new SettingsStore(queue.storage);
    await reloaded.load();
    queue.settingsStore = reloaded;
    assert.equal(reloaded.getProfileForTask('polish').id, 'B');
    assert.ok(!JSON.stringify(reloaded.get()).includes(b.key));
    const sent = [];
    queue.fetchImpl = async (url, init) => {
        sent.push([url, JSON.parse(init.body).model, init.headers.Authorization === 'Bearer ' + b.key]);
        return Response.json({ choices: [{ message: { content: '{"events":[],"episode_summary":"核对收件人"}' } }] });
    };
    await queue.executeSingleBatch({ startFloor: 1, endFloor: 10, messages: ctx.chat });
    assert.deepEqual(sent, [['https://b.invalid/v1/chat/completions', 'model-b', true]]);
});
