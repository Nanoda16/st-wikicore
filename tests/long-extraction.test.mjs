import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { sanitizeRpMessageForCompile } from '../src/write-path/extractor.js';

const middle = '旧屋的东窗下放着一把蓝色木椅。';
const longFloor = '早晨在旧屋看书。'.repeat(300) + middle + '午后仍在旧屋读书。'.repeat(280);
const messages = [
    { is_user: true, mes: '请记住旧屋的陈设。' },
    { is_user: false, mes: '<think>不应发送的思考</think>' + longFloor + '<status>不应发送的面板</status>' }
];
const success = (body) => Response.json({ choices: [{ message: { content: JSON.stringify(body) }, finish_reason: 'stop' }] });
const limit = () => Response.json({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }, { status: 400 });

async function fixture(t, fetchImpl, reviewPolicy = 'auto') {
    const storage = new MemoryStorageAdapter();
    const vaultManager = new VaultManager();
    await vaultManager.init();
    t.after(() => vaultManager.dispose());
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    await settingsStore.update((s) => {
        s.api.profiles[0].baseUrl = 'https://example.invalid/v1';
        s.api.profiles[0].model = 'test';
        s.runner.autoHideCompiledFloors = false;
        s.review.policy = reviewPolicy;
        return s;
    });
    const vcs = new MiniVCS(storage, vaultManager);
    const initial = await vcs.initializeNewVault();
    const queue = new CompileJobQueue({ storage, vaultManager, vcs, settingsStore, fetchImpl });
    return { queue, vcs, initial };
}

test('长楼编译期不再硬截断，中段原文保留且 cite 锚点正确落盘', async (t) => {
    const sent = [];
    const { queue, vcs } = await fixture(t, async (_url, init) => {
        const payload = JSON.parse(init.body);
        sent.push(payload);
        return success({
            batch_id: 'F0001-F0002',
            episode_summary: '在旧屋阅读。',
            new_entities: [{ name: '旧屋', category: 'location', summary: '小屋', first_floor: 2 }],
            entity_ops: [{ entity: '旧屋', category: 'location', op: 'set_core', field: '陈设', value: middle, floor: 2 }]
        });
    });
    assert.ok(longFloor.length > 3600);
    assert.ok(sanitizeRpMessageForCompile(messages[1].mes).includes(longFloor));
    assert.ok(!sanitizeRpMessageForCompile(messages[1].mes, { maxCharsPerFloor: 150 }).includes(middle));
    const r = await queue.executeSingleBatch({ startFloor: 1, endFloor: 2, messages });
    assert.equal(sent.length, 1);
    const input = sent[0].messages.map((m) => m.content).join('\n');
    assert.ok(input.includes(longFloor));
    assert.ok(!input.includes('不应发送的思考'));
    assert.ok(!input.includes('不应发送的面板'));
    assert.equal(r.queuedForReview, false);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 2);
    const files = await vcs.getActiveFiles();
    assert.ok(files['raw/chats/f0001-0002.md'].includes(longFloor));
    assert.ok(files['wiki/locations/旧屋.md'].includes(middle + ' cite:raw/chats/f0001-0002.md#F0002'));
});

test('上游输入上下文超限时按真实楼层边界拆批重试，不截断原文', async (t) => {
    const sent = [];
    const { queue, vcs } = await fixture(t, async (_url, init) => {
        const input = JSON.parse(init.body).messages.map((m) => m.content).join('\n');
        sent.push(input);
        if (sent.length === 1) return limit();
        if (sent.length === 2) return success({ episode_summary: '用户要求记住陈设。', events: [] });
        return success({ episode_summary: '旧屋阅读。', events: [] });
    });
    const result = await queue.executeSingleBatch({ startFloor: 1, endFloor: 2, messages });
    assert.equal(result.queuedForReview, false);
    assert.equal(sent.length, 3);
    assert.ok(sent[0].includes(longFloor));
    assert.ok(!sent[1].includes(longFloor));
    assert.ok(sent[2].includes(longFloor));
    assert.match(sent[2], /## F0002 \| 模型回复/);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 2);
});

test('单楼仍超过输入上限时明确报错且不产生部分提交', async (t) => {
    let calls = 0;
    const { queue, vcs, initial } = await fixture(t, async () => {
        calls++;
        return calls === 2 ? success({ episode_summary: '已处理前段', events: [] }) : limit();
    });
    await assert.rejects(queue.executeSingleBatch({ startFloor: 1, endFloor: 2, messages }), /F2 单楼及抽取提示词超过/);
    assert.equal(calls, 3);
    assert.equal((await vcs.getHeadCommit()).commitId, initial.commitId);
    assert.ok(!Object.keys(await vcs.getActiveFiles()).some((p) => p.startsWith('raw/chats/')));
});

test('默认风控模式下含 HTML 标签的非人物凝练细节可正常落盘，归属提示仅写日志，越界楼层被过滤', async (t) => {
    const raw = [
        '<div class="desc"><span>松风书屋</span>的书架比旧馆矮一层。</div>',
        '<p>沙盘尺寸按《模型指南》记载制作。</p>',
        '<p>走出北城展览馆回到阅览区，窗台上的小灯亮着。</p>'
    ];
    const entities = [
        ['松风书屋', 'location', []],
        ['北城展览馆', 'location', ['旧馆']],
        ['木制沙盘', 'item', []],
        ['《模型指南》', 'item', []]
    ].map(([name, category, aliases]) => ({ name, category, aliases, first_floor: 1, summary: name }));
    const op = (entity, category, value, floor = 1) => ({ entity, category, op: 'set_core', field: '细节', value, floor });
    const ops = [
        op('松风书屋', 'location', '书架比旧馆矮一层'),
        op('木制沙盘', 'item', '尺寸按《模型指南》制作'),
        op('松风书屋', 'location', '走出北城展览馆回阅览区，窗台小灯亮着'),
        op('松风书屋', 'location', '越界楼层内容', 99)
    ];
    const { queue, vcs } = await fixture(t, async () => success({ batch_id: 'F0001-F0001', new_entities: entities, entity_ops: ops }), 'risk');
    const r = await queue.executeSingleBatch({ startFloor: 1, endFloor: 1, messages: [{ is_user: false, mes: raw.join(' ') }] });
    assert.equal(r.queuedForReview, false);
    assert.equal(queue.reviews.length, 0);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 1);
    const files = await vcs.getActiveFiles();
    const flat = Object.keys(files).filter((p) => p.startsWith('wiki/')).map((p) => files[p]).join('\n');
    for (const detail of ops.slice(0, 3)) {
        assert.ok(flat.includes(detail.value + ' cite:'), detail.value);
    }
    assert.ok(!flat.includes('越界楼层内容'));
    assert.equal(r.protectedLogs.filter((s) => s.includes('归属提示（仅日志）')).length, 3);
    assert.ok(r.protectedLogs.some((s) => s.includes('未写入越界楼层的非人物细节')));
    assert.equal(queue.getState().logs.filter((s) => s.includes('ℹ️ 非人物细节归属提示')).length, 3);
    assert.ok(queue.getState().logs.some((s) => s.includes('🔒 未写入越界楼层的非人物细节')));
});

async function pendingPair(t, nextStart = 3, otherSummary = null) {
    const { queue, vcs } = await fixture(t, () => { throw Error('no API expected'); }, 'always');
    const early = '窗下摆着一把木椅。';
    const late = '墙上挂着一面铜镜。';
    const rich = '城南图书馆的阅览室';
    const msgs = Array.from({ length: nextStart + 1 }, (_, i) => ({ mes: i === 0 ? early : late, is_user: false }));
    const add = (startFloor, endFloor, value, summary) => queue.executeSingleBatch({
        startFloor,
        endFloor,
        messages: msgs,
        source: 'manual',
        customChangeset: {
            episode_summary: startFloor === 1 ? '开门' : '落日',
            story_time: { end: startFloor === 1 ? '清晨' : '傍晚' },
            new_entities: summary ? [{ category: 'location', name: '阅览室', summary, first_floor: startFloor }] : [],
            entity_ops: [{ op: 'set_core', entity: '阅览室', category: 'location', floor: startFloor, field: '陈设', value }]
        }
    });
    const first = (await add(1, 2, early, rich)).reviewItem;
    const second = (await add(nextStart, nextStart + 1, late, otherSummary)).reviewItem;
    assert.equal(first.parentCommitId, second.parentCommitId);
    await queue.approveReview(first.id);
    return { queue, vcs, first, second, early, late, rich };
}

test('同基底兄弟批次顺序审批保留首建摘要、两批来源并仅保留最新场景', async (t) => {
    const { queue, vcs, second, early, late, rich } = await pendingPair(t);
    await queue.loadPersisted();
    await queue.approveReview(second.id, Object.fromEntries(second.fileDiffs.map((d) => [d.relPath, d.after])));
    const files = await vcs.getActiveFiles();
    const page = files['wiki/locations/阅览室.md'];
    assert.match(page, /first_floor: 1/);
    assert.match(page, /updated_through: 4/);
    for (const s of [early, late, rich]) assert.ok(page.includes(s));
    const scene = files['wiki/_meta/state.md'];
    assert.ok(scene.includes('傍晚') && !scene.includes('清晨'));
    assert.ok(scene.includes('落日') && !scene.includes('开门'));
    assert.equal(queue.reviews.length, 0);
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 4);
});

test('冲突摘要保持待审，存在楼层空洞的旧提案不可跳过游标', async (t) => {
    for (const [start, newSummary, reason] of [[3, '车站北侧的值班室', 'frontmatter-conflict'], [8, null, 'F3–F7']]) {
        const { queue, vcs, second } = await pendingPair(t, start, newSummary);
        const before = await vcs.getHeadCommit();
        await assert.rejects(queue.approveReview(second.id), (e) => e.message.includes(reason));
        assert.equal((await vcs.getHeadCommit()).commitId, before.commitId);
        assert.equal((await vcs.getHeadCommit()).compiledThrough, 2);
        assert.ok(queue.reviews.some((r) => r.id === second.id));
    }
});

test('同楼层范围跨库及重复编译，重载后审批和驳回只结算原任务', async (t) => {
    const { queue, vcs } = await fixture(t, async () => success({ episode_summary: '在旧居读书。' }), 'always');
    queue.setMessageProvider(() => messages);
    const submit = async () => {
        const [job] = await queue.enqueueRange({ startFloor: 1, endFloor: 2, autoStart: false });
        await queue.processQueue();
        assert.equal(job.status, 'review', job.error);
        return queue.reviews[0];
    };
    // 在待审项已写入、运行中任务尚未更新的实际中间状态重载。
    let recovery;
    const unsubscribe = queue.subscribe(({ type }) => {
        if (type !== 'review-added') return;
        const restored = new CompileJobQueue({ storage: queue.storage, vcs });
        recovery = restored.loadPersisted().then(() => restored.jobs[0].status);
    });
    await submit();
    unsubscribe();
    assert.equal(await recovery, 'review');
    await vcs.initializeNewVault();
    const earlier = await submit();
    await assert.rejects(submit(), /已有待审/);
    // 新队列不再制造重复待审，直接还原旧版本已落盘的同号任务及提案。
    const job = { ...queue.jobs.at(-1), id: 'legacy-job' };
    const later = { ...structuredClone(earlier), id: 'legacy-review', jobId: job.id };
    queue.jobs.push(job);
    queue.reviews.unshift(later);
    await queue._saveJobs();
    await queue._saveReviews();
    await queue.loadPersisted();
    await queue.approveReview(later.id);
    await queue.loadPersisted();
    assert.deepEqual(queue.jobs.map(j => j.status), ['review', 'review', 'done']);
    // 模拟升级前没有 jobId 的待审记录，与另一个库的同号任务并存。
    delete queue.reviews.find(r => r.id === earlier.id).jobId;
    await queue.rejectReview(earlier.id);
    await queue.loadPersisted();
    assert.deepEqual(queue.jobs.map(j => j.status), ['review', 'failed', 'done']);
    assert.equal(queue.reviews.length, 1);
    assert.equal(queue.reviews[0].vaultId, queue.jobs[0].vaultId);
});
