import test from 'node:test';
import assert from 'node:assert/strict';
import { SettingsStore } from '../src/config/settings-store.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';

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
    const more = idle();
    assert.equal((await queue.triggerCatchupNow(ctx.chat)).triggered, true);
    await more;
    assert.equal(calls(), 5);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 45);
    assert.equal((await queue.getBacklogStatus(ctx.chat)).code, 'below_threshold');
});
