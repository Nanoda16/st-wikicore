import assert from 'node:assert/strict';
import { parseSynthesisResult, applySynthesisToPage } from '../src/write-path/profile-synthesizer.js';

test('画像仅在模型明确返回空数组时清空旧约定', () => {
    const old = '# 甲\n\n## 未兑现约定\n- [F5] 归还账簿';
    for (const open_promises of [undefined, null, '错误', [{}], []]) {
        const synth = parseSynthesisResult(JSON.stringify({ status: 'alive', open_promises }), 10);
        const result = applySynthesisToPage(old, synth);
        const clear = Array.isArray(open_promises) && !open_promises.length;
        assert.equal(result.markdown.includes('归还账簿'), !clear);
        assert.equal(result.updatedSections.includes('未兑现约定'), clear);
    }
});
import test from 'node:test';

import {
    PROFILE_LISTS_PATH,
    batchSynthesizeProfiles,
    isCharacterAllowedForProfile,
    listProfileCandidates,
    loadProfileLists,
    normalizeProfileLists,
    resolveProfileSynthConfig,
    runAutoMaintenanceHooks
} from '../src/write-path/vault-maintenance.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import {
    planProfileSelection,
    readProfileListsFromApp,
    saveProfileListsToApp,
    toggleCharacterProfileListState
} from '../src/ui/profile-manager-dialog.js';
import {
    clearProfileRunResult,
    describeProfileResult,
    finishProfileRun,
    getProfileRunState,
    startProfileRun,
    stopProfileRun,
    subscribeProfileRunState
} from '../src/ui/profile-result.js';

function makeCharMd(name, { factsCount = 5, status = 'alive', extraCore = '', aliases = [], locked = false } = {}) {
    const facts = Array.from({ length: factsCount }, (_, i) => `- [F${i + 1}] ${name}经历了第 ${i + 1} 件事`).join('\n');
    const aliasLine = aliases.length ? `aliases: [${aliases.map((a) => `"${a}"`).join(', ')}]\n` : '';
    const lockedLine = locked ? 'locked: true\n' : '';
    return `---
title: ${name}
category: character
tier: major
status: ${status}
${aliasLine}${lockedLine}updated_through: ${factsCount}
summary: ${name}简介
---

## 核心设定
${extraCore}

## 已知事实
${facts}
`;
}

function makeFakeVcs(initialFiles = {}, { vaultId = 'vault-1', failNextConflict = false } = {}) {
    let commitSeq = 1;
    const commits = new Map();
    const initialCommit = {
        commitId: `c_${commitSeq}`,
        vaultId,
        parentId: null,
        tree: { ...initialFiles },
        compiledThrough: 20,
        floorOffset: 0,
        floorRange: [1, 20],
        summary: 'init'
    };
    commits.set(initialCommit.commitId, initialCommit);
    const vcs = {
        activeVaultId: vaultId,
        activeHeadCommitId: initialCommit.commitId,
        _bindingDepth: 0,
        _commits: [],
        isWriting: () => false,
        async getHeadCommit() {
            return commits.get(vcs.activeHeadCommitId) || null;
        },
        async readTreeFiles(tree) {
            return { ...(tree || {}) };
        },
        async getActiveFiles() {
            const h = commits.get(vcs.activeHeadCommitId);
            return h ? { ...h.tree } : {};
        },
        async createCommit(meta) {
            if (failNextConflict) {
                failNextConflict = false;
                const err = new Error('head conflict');
                err.code = 'HEAD_CONFLICT';
                throw err;
            }
            commitSeq += 1;
            const c = {
                commitId: `c_${commitSeq}`,
                vaultId: meta.vaultId || vcs.activeVaultId,
                parentId: meta.parentId || null,
                tree: { ...(meta.filesMap || {}) },
                compiledThrough: meta.compiledThrough ?? 20,
                floorOffset: meta.floorOffset ?? 0,
                floorRange: meta.floorRange || [1, 20],
                source: meta.source || '',
                summary: meta.summary || ''
            };
            commits.set(c.commitId, c);
            vcs._commits.push(c);
            vcs.activeHeadCommitId = c.commitId;
            return c;
        },
        setNextConflict() {
            failNextConflict = true;
        }
    };
    return vcs;
}

function makeFakeQueue({ files = {}, settings = {}, vaultId = 'vault-1', chatId = 'chat-1', messages = [] } = {}) {
    const vcs = makeFakeVcs(files, { vaultId });
    let curChat = chatId;
    const settingsObj = {
        enabled: true,
        runner: {
            mode: 'auto',
            batchSize: 10,
            bufferSize: 4,
            autoArcCompile: false,
            autoProfileSynthesis: false,
            ...settings.runner
        },
        api: {
            connectionMode: 'direct',
            useStProxy: false,
            profiles: [{ id: 'p1', name: '主力测试接口', model: 'mock-model', baseUrl: 'https://example.com/v1', retries: 0 }],
            activeProfiles: { extract: 'p1', polish: 'p1' },
            ...settings.api
        },
        ...settings
    };
    if (settings.runner) settingsObj.runner = { ...settingsObj.runner, ...settings.runner };
    const memStore = new Map();
    const queue = new CompileJobQueue({
        storage: {
            async get(_ns, k) { return memStore.get(k); },
            async set(_ns, k, v) { memStore.set(k, v); }
        },
        settingsStore: {
            get: () => settingsObj,
            hasConfiguredApi: async () => true,
            getProfileForTask: () => settingsObj.api.profiles[0],
            getApiKey: async () => 'sk-test'
        },
        vcs,
        vaultManager: {
            mainVault: { stats: () => ({ page_count: Object.keys(files).length }) },
            init: async () => {},
            createStagingVault: () => ({ dispose() {} }),
            loadFilesIntoVault: () => {}
        },
        stContextProvider: () => ({ getCurrentChatId: () => curChat })
    });
    queue.setMessageProvider(() => messages);
    queue._setChatId = (id) => { curChat = id; };
    return { queue, vcs, settingsObj };
}

function synthJson(name) {
    return JSON.stringify({
        status: 'alive',
        summary: `${name}更新后简介`,
        core_profile: [`${name}长期设定`],
        current_state: [{ field: '状态', value: '行动中', floor: 10 }],
        relations: [],
        open_promises: []
    });
}

function makeFakeApp(initialFiles = {}) {
    const vcs = makeFakeVcs(initialFiles);
    const calls = [];
    const app = {
        vcs,
        async commitFilesMutation({ prevFiles, expectedHeadId, expectedVaultId, filesMap, summary, source, syncEmbeddings }) {
            assert.equal(expectedHeadId, vcs.activeHeadCommitId);
            assert.equal(expectedVaultId, vcs.activeVaultId);
            assert.equal(syncEmbeddings, false);
            calls.push({ prevFiles, filesMap, summary, source });
            return vcs.createCommit({
                vaultId: expectedVaultId,
                parentId: expectedHeadId,
                filesMap,
                summary,
                source
            });
        }
    };
    return { app, vcs, calls };
}

test('批选文案与实际名单一致，跨筛选保留已选并排除锁定和名单外角色', () => {
    const rows = ['A', 'B', 'C', 'D', 'E'].map(relPath => ({
        relPath, allowed: relPath !== 'B', locked: relPath === 'C'
    }));
    const selected = new Set(['A', 'X']);
    assert.deepEqual(planProfileSelection(rows, selected, 3), { label: '按顺序选前 1 人', paths: ['D'] });
    assert.deepEqual(planProfileSelection(rows, selected, 2), { label: '已达上限', paths: [] });
    assert.deepEqual(planProfileSelection(rows, selected, 0), { label: '全选剩余 2 人', paths: ['D', 'E'] });
});

test('resolveProfileSynthConfig 读取自定义策略、允许 0 并兼容旧 autoProfileSynthesis', () => {
    const fallback = resolveProfileSynthConfig({ runner: { autoProfileSynthesis: true } });
    assert.equal(fallback.concurrency, 1);
    assert.equal(fallback.requestIntervalSec, 2);
    assert.equal(fallback.rateLimitCooldownSec, 60);
    assert.equal(fallback.maxManualBatch, 15);
    assert.equal(fallback.autoEnabled, true);
    assert.equal(fallback.autoMaxPerDrain, 2);
    assert.equal(fallback.minFacts, 4);
    assert.equal(fallback.commitEvery, 5);

    const custom = resolveProfileSynthConfig({
        runner: {
            autoProfileSynthesis: true,
            profileSynth: {
                concurrency: 3,
                requestIntervalSec: 0,
                rateLimitCooldownSec: 120,
                maxManualBatch: 0,
                autoEnabled: false,
                autoMaxPerDrain: 6,
                minFacts: 2,
                commitEvery: 3
            }
        }
    });
    assert.deepEqual(custom, {
        concurrency: 3,
        requestIntervalSec: 0,
        rateLimitCooldownSec: 120,
        maxManualBatch: 0,
        autoEnabled: false,
        autoMaxPerDrain: 6,
        minFacts: 2,
        commitEvery: 3
    });
});

test('黑白名单规范化、损坏兜底、别名匹配与 listProfileCandidates 过滤', () => {
    assert.deepEqual(normalizeProfileLists('{bad json'), { mode: 'blacklist', blacklist: [], whitelist: [] });
    assert.deepEqual(loadProfileLists({}), { mode: 'blacklist', blacklist: [], whitelist: [] });

    const files = {
        'wiki/characters/林雪.md': makeCharMd('林雪', { factsCount: 6, aliases: ['雪儿'] }),
        'wiki/characters/苏晴.md': makeCharMd('苏晴', { factsCount: 6 }),
        'wiki/characters/路人甲.md': makeCharMd('路人甲', { factsCount: 6 }),
        [PROFILE_LISTS_PATH]: JSON.stringify({ mode: 'blacklist', blacklist: ['雪儿', '雪儿'], whitelist: ['苏晴'] })
    };
    const bl = loadProfileLists(files);
    assert.deepEqual(bl.blacklist, ['雪儿']);
    assert.equal(isCharacterAllowedForProfile({ title: '林雪', aliases: ['雪儿'] }, bl), false);
    assert.equal(isCharacterAllowedForProfile({ title: '苏晴' }, bl), true);

    const blCands = listProfileCandidates(files);
    assert.deepEqual(blCands.map((c) => c.title).sort(), ['苏晴', '路人甲'].sort());

    const wlFiles = {
        ...files,
        [PROFILE_LISTS_PATH]: JSON.stringify({ mode: 'whitelist', blacklist: ['苏晴'], whitelist: ['苏晴'] })
    };
    const wlCands = listProfileCandidates(wlFiles);
    assert.deepEqual(wlCands.map((c) => c.title), ['苏晴']);
});

test('profile-manager-dialog 持久化函数只修改 meta/profile-lists.json 且保留提交保护', async () => {
    const initial = {
        'wiki/characters/林雪.md': makeCharMd('林雪'),
        'wiki/characters/苏晴.md': makeCharMd('苏晴')
    };
    const { app, vcs, calls } = makeFakeApp(initial);

    const initLists = await readProfileListsFromApp(app);
    assert.deepEqual(initLists, { mode: 'blacklist', blacklist: [], whitelist: [] });

    const t1 = await toggleCharacterProfileListState(app, '林雪');
    assert.equal(t1.mode, 'blacklist');
    assert.equal(t1.inList, true);
    assert.equal(t1.skipped, true);
    assert.equal(calls.length, 1);

    const afterFiles = await vcs.getActiveFiles();
    assert.equal(afterFiles['wiki/characters/林雪.md'], initial['wiki/characters/林雪.md']);
    assert.deepEqual(JSON.parse(afterFiles[PROFILE_LISTS_PATH]), {
        mode: 'blacklist',
        blacklist: ['林雪'],
        whitelist: []
    });

    await saveProfileListsToApp(app, { mode: 'whitelist', blacklist: ['林雪'], whitelist: ['苏晴'] });
    const t2 = await toggleCharacterProfileListState(app, '林雪');
    assert.equal(t2.mode, 'whitelist');
    assert.equal(t2.inList, true);
    assert.equal(t2.skipped, false);
    const t3 = await toggleCharacterProfileListState(app, '林雪');
    assert.equal(t3.inList, false);
    assert.equal(t3.skipped, true);
});

test('并发与无上限 maxManualBatch=0 生效，同角色自动去重且遵守黑白名单', async () => {
    const files = {};
    for (let i = 1; i <= 4; i++) {
        files[`wiki/characters/角色${i}.md`] = makeCharMd(`角色${i}`, { factsCount: 6 });
    }
    files[PROFILE_LISTS_PATH] = JSON.stringify({ mode: 'blacklist', blacklist: ['角色4'], whitelist: [] });

    const { queue } = makeFakeQueue({
        files,
        settings: {
            runner: {
                profileSynth: {
                    concurrency: 2,
                    requestIntervalSec: 0,
                    rateLimitCooldownSec: 60,
                    maxManualBatch: 0,
                    commitEvery: 2
                }
            }
        }
    });

    let active = 0;
    let maxActive = 0;
    const called = [];
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: [
            'wiki/characters/角色1.md',
            'wiki/characters/角色1.md',
            'wiki/characters/角色2.md',
            'wiki/characters/角色3.md',
            'wiki/characters/角色4.md'
        ],
        callModelOverride: async ({ context }) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            called.push(context.title);
            await new Promise((r) => setTimeout(r, 25));
            active -= 1;
            return synthJson(context.title);
        }
    });

    assert.equal(maxActive, 2);
    assert.equal(res.report.length, 3);
    assert.deepEqual(res.skippedByList, ['角色4']);
    assert.equal(called.length, 3);
    // 3 人按 commitEvery=2 应分为 2 笔增量提交
    assert.equal(res.commits.length, 2);
});

test('普通 5xx/网络抖动允许短退避重试 1 次后成功', async () => {
    const files = { 'wiki/characters/林雪.md': makeCharMd('林雪', { factsCount: 6 }) };
    const { queue } = makeFakeQueue({
        files,
        settings: { runner: { profileSynth: { requestIntervalSec: 0, commitEvery: 5 } } }
    });
    let attempts = 0;
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: ['wiki/characters/林雪.md'],
        retryDelayMs: 5,
        callModelOverride: async ({ context }) => {
            attempts += 1;
            if (attempts === 1) {
                const err = new Error('temporary 503 bad gateway');
                err.status = 503;
                throw err;
            }
            return synthJson(context.title);
        }
    });
    assert.equal(attempts, 2);
    assert.equal(res.report.length, 1);
    assert.equal(res.failures.length, 0);
});

test('遇 429 优先遵循 Retry-After，立即停止后续请求并保留未执行名单', async () => {
    const files = {
        'wiki/characters/甲.md': makeCharMd('甲', { factsCount: 6 }),
        'wiki/characters/乙.md': makeCharMd('乙', { factsCount: 6 }),
        'wiki/characters/丙.md': makeCharMd('丙', { factsCount: 6 })
    };
    const { queue } = makeFakeQueue({
        files,
        settings: {
            runner: {
                profileSynth: { concurrency: 1, requestIntervalSec: 0, rateLimitCooldownSec: 60, commitEvery: 5 }
            }
        }
    });

    const before = Date.now();
    const called = [];
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: ['wiki/characters/甲.md', 'wiki/characters/乙.md', 'wiki/characters/丙.md'],
        callModelOverride: async ({ context }) => {
            called.push(context.title);
            if (context.title === '乙') {
                const err = new Error('Too Many Requests');
                err.status = 429;
                err.headers = { get: (k) => (k.toLowerCase() === 'retry-after' ? '120' : null) };
                throw err;
            }
            return synthJson(context.title);
        }
    });

    assert.deepEqual(called, ['甲', '乙']);
    assert.equal(res.rateLimited, true);
    assert.equal(res.report.length, 1);
    assert.equal(res.failures.length, 1);
    assert.equal(res.unattempted, 1);
    assert.deepEqual(res.unattemptedPaths, ['wiki/characters/丙.md']);
    assert.ok(res.cooldownUntil >= before + 115000);
    // 已完成的甲必须被安全落盘
    assert.equal(res.commits.length, 1);

    const text = describeProfileResult(res, 3, Date.now());
    assert.match(text, /已更新 1\/3 人/);
    assert.match(text, /未执行 1 人/);
    assert.match(text, /限流冷却剩余约 120 秒/);

    // 冷却期内再次发起应被拒绝
    await assert.rejects(
        () => batchSynthesizeProfiles(queue, { relPaths: ['wiki/characters/丙.md'], callModelOverride: async () => synthJson('丙') }),
        /限流冷却中/
    );
});

test('切聊时立即中止并放弃未落盘数据，防止串库写入', async () => {
    const files = {
        'wiki/characters/甲.md': makeCharMd('甲', { factsCount: 6 }),
        'wiki/characters/乙.md': makeCharMd('乙', { factsCount: 6 })
    };
    const { queue, vcs } = makeFakeQueue({
        files,
        settings: { runner: { profileSynth: { requestIntervalSec: 0, commitEvery: 5 } } }
    });
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: ['wiki/characters/甲.md', 'wiki/characters/乙.md'],
        callModelOverride: async ({ context }) => {
            queue._setChatId('chat-other');
            return synthJson(context.title);
        }
    });
    assert.equal(res.switchedContext, true);
    assert.equal(res.report.length, 0);
    assert.equal(vcs._commits.length, 0);
});

test('分段提交遇 HEAD 冲突时保留已成功分段且不虚报未落盘角色', async () => {
    const files = {
        'wiki/characters/甲.md': makeCharMd('甲', { factsCount: 6 }),
        'wiki/characters/乙.md': makeCharMd('乙', { factsCount: 6 })
    };
    const { queue, vcs } = makeFakeQueue({
        files,
        settings: { runner: { profileSynth: { requestIntervalSec: 0, commitEvery: 1 } } }
    });
    let idx = 0;
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: ['wiki/characters/甲.md', 'wiki/characters/乙.md'],
        callModelOverride: async ({ context }) => {
            idx += 1;
            if (idx === 2) vcs.setNextConflict();
            return synthJson(context.title);
        }
    });
    assert.equal(res.conflicted, true);
    assert.equal(res.commits.length, 1);
    assert.equal(res.report.length, 1);
    assert.equal(res.report[0].title, '甲');
    assert.deepEqual(res.unattemptedPaths, ['wiki/characters/乙.md']);
});

test('自动维护钩子仅在队列完全排空时运行，且遵守 autoEnabled 与 autoMaxPerDrain', async () => {
    const files = {
        'wiki/characters/甲.md': makeCharMd('甲', { factsCount: 6 }),
        'wiki/characters/乙.md': makeCharMd('乙', { factsCount: 6 }),
        'wiki/characters/丙.md': makeCharMd('丙', { factsCount: 6 })
    };
    const { queue } = makeFakeQueue({
        files,
        settings: {
            runner: {
                profileSynth: { autoEnabled: true, autoMaxPerDrain: 2, requestIntervalSec: 0, minFacts: 4 }
            }
        }
    });
    // 队列仍有 pending 任务时不得触发
    queue.jobs.push({ id: 'j1', vaultId: 'vault-1', status: 'pending' });
    const blocked = await runAutoMaintenanceHooks(queue);
    assert.deepEqual(blocked.ran, []);

    // 清空待跑队列后验证自动维护会遵守 autoMaxPerDrain（不会报错且会跳过无 mock api 时的真实网络）
    queue.jobs = [];
    queue.fetchImpl = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: synthJson('角色') } }] })
    });
    const ran = await runAutoMaintenanceHooks(queue);
    assert.deepEqual(ran.ran, ['profile-sync']);
    const head = await queue.vcs.getHeadCommit();
    assert.match(head.summary, /人物画像综合刷新/);
    // 3 人中只应自动刷新 autoMaxPerDrain=2 人
    const syncedCount = Object.values(head.tree).filter((md) => String(md).includes('更新后简介')).length;
    assert.equal(syncedCount, 2);
});

test('getBacklogStatus 精准区分阈值未到、慢副模型等待、待审阻挡与追赶上限，triggerCatchupNow 可补编', async () => {
    const msgs = Array.from({ length: 40 }, (_, i) => ({ name: '用户', mes: `第 ${i + 1} 楼` }));
    const { queue } = makeFakeQueue({
        files: { 'wiki/_meta/state.md': '---\ntitle: state\n---\n' },
        messages: msgs,
        settings: { runner: { mode: 'auto', batchSize: 10, bufferSize: 4 } }
    });

    // 1. 尚未达到跨度+缓冲阈值
    const shortMsgs = msgs.slice(0, 30);
    const sBelow = await queue.getBacklogStatus(shortMsgs);
    assert.equal(sBelow.code, 'below_threshold');
    assert.match(sBelow.reason, /尚未达到触发阈值 14 楼/);

    // 2. 正在等待慢副模型响应
    queue._activeApiMeta = {
        startedAt: Date.now() - 12000,
        taskType: 'extract',
        profileName: '公益站',
        model: 'deepseek-chat'
    };
    const sSlow = await queue.getBacklogStatus(msgs);
    assert.equal(sSlow.code, 'waiting_slow_api');
    assert.ok(sSlow.waitingSeconds >= 11);
    assert.match(sSlow.reason, /公益站/);
    queue._activeApiMeta.retry = { status: 429, until: Date.now() + 3000, retry: 1, maxRetries: 2 };
    assert.match((await queue.getBacklogStatus(msgs)).reason, /接口限流.*秒后重试（1\/2）/);
    assert.match(queue.getState().activeApiMeta.reason, /接口限流/);
    queue._activeApiMeta.retry = null;
    assert.match(queue.getState().activeApiMeta.reason, /公益站/);
    queue._activeApiMeta = null;

    // 3. 待审批次阻挡自动编译
    queue.reviews.push({ id: 'r1', vaultId: 'vault-1', batchId: 'F0021-F0030', floorRange: [21, 30] });
    const sRev = await queue.getBacklogStatus(msgs);
    assert.equal(sRev.code, 'blocked_by_review');
    assert.match(sRev.reason, /未处理待审批次/);
    queue.reviews = [];

    // 4. 达到本轮自动追赶上限
    queue._lastCatchupLimitReached = { vaultId: 'vault-1', compiledThrough: 20 };
    const sCap = await queue.getBacklogStatus(msgs);
    assert.equal(sCap.code, 'catchup_limit_reached');
    assert.equal(sCap.needsCatchup, true);
    assert.match(sCap.reason, /追赶上限/);

    // 5. triggerCatchupNow 按扣除 bufferSize=4 后入队（F21–F36）
    queue.processQueue = async () => {};
    const trig = await queue.triggerCatchupNow(msgs);
    assert.equal(trig.triggered, true);
    assert.equal(trig.startFloor, 21);
    assert.equal(trig.endFloor, 36);
    assert.equal(queue._lastCatchupLimitReached, null);
});

test('profile-result 共享状态支持订阅、停止控制器与合并待重试名单', () => {
    const events = [];
    const unsub = subscribeProfileRunState('v-state-test', (snap) => events.push(snap));
    const ctrl = startProfileRun('v-state-test', { total: 3 });
    assert.equal(getProfileRunState('v-state-test').running, true);
    assert.equal(stopProfileRun('v-state-test'), true);
    assert.equal(ctrl.signal.aborted, true);

    finishProfileRun('v-state-test', {
        report: [{ relPath: 'wiki/characters/甲.md' }],
        failures: [{ relPath: 'wiki/characters/乙.md', reason: '500' }],
        unattemptedPaths: ['wiki/characters/丙.md'],
        cooldownUntil: Date.now() + 30000
    }, 3);
    const snap = getProfileRunState('v-state-test');
    assert.deepEqual(snap.retryPaths, ['wiki/characters/乙.md', 'wiki/characters/丙.md']);
    assert.ok(snap.cooldownRemainingSec >= 25);
    assert.ok(events.length >= 3);

    clearProfileRunResult('v-state-test');
    assert.equal(getProfileRunState('v-state-test').lastResult, null);
    unsub();
});

test('requestIntervalSec 起始间隔与 maxManualBatch 手动上限均生效', async () => {
    const files = {
        'wiki/characters/甲.md': makeCharMd('甲', { factsCount: 6 }),
        'wiki/characters/乙.md': makeCharMd('乙', { factsCount: 6 }),
        'wiki/characters/丙.md': makeCharMd('丙', { factsCount: 6 })
    };
    const { queue } = makeFakeQueue({
        files,
        settings: {
            runner: {
                profileSynth: { concurrency: 1, requestIntervalSec: 0.08, maxManualBatch: 2, commitEvery: 5 }
            }
        }
    });
    await assert.rejects(
        () => batchSynthesizeProfiles(queue, {
            relPaths: ['wiki/characters/甲.md', 'wiki/characters/乙.md', 'wiki/characters/丙.md'],
            callModelOverride: async ({ context }) => synthJson(context.title)
        }),
        /每批最多刷新 2 人/
    );

    const starts = [];
    const res = await batchSynthesizeProfiles(queue, {
        relPaths: ['wiki/characters/甲.md', 'wiki/characters/乙.md'],
        callModelOverride: async ({ context }) => {
            starts.push(Date.now());
            return synthJson(context.title);
        }
    });
    assert.equal(res.report.length, 2);
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= 65, `期望起始间隔 >=65ms，实际 ${starts[1] - starts[0]}ms`);
});

test('截断补出的空数组不清空约定，缺失状态不覆盖人物生死', () => {
    const old = '---\nstatus: dead\n---\n# 甲\n## 未兑现约定\n- 归还账簿';
    const synth = parseSynthesisResult('{"summary":"甲","open_promises":[');
    const { markdown } = applySynthesisToPage(old, synth);
    assert.match(markdown, /归还账簿/);
    assert.match(markdown, /status: dead/);
});
