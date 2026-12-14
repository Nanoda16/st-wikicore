import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultSettings } from '../src/config/defaults.js';
import {
    LOOPS_LEDGER_PATH,
    closeLoopInFiles,
    mutateLedgerInFiles,
    reconcileLedgerWithMarkdownDiff,
    togglePinLoopInFiles
} from '../src/engine/loop-ledger.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { DecisionRouter } from '../src/read-path/decision-router.js';
import { ReadPipeline } from '../src/read-path/interceptor.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { callGeminiDecisions, callGeminiDecisionsBatched } from '../src/write-path/api-client.js';
import { threeWayMergeFile } from '../src/write-path/job-queue.js';
import { mergeChangeset, mergeEntityPages, purgeFloorRangeFromFiles, renameEntityPage } from '../src/write-path/merger.js';
import { commitVaultTransaction } from '../src/write-path/vault-transaction.js';
import { extractJsonObjectSlice, parseJsonObjectFromLlm, stripReasoningTags, unwrapCodeFence } from '../src/engine/llm-output.js';
import {
    detectDecisionsVendor,
    getDefaultDecisionEndpoint,
    getDefaultDecisionModel,
    normalizeDecisionsUrl,
    resolveDecisionProtocol
} from '../src/config/profile-protocol.js';
import { esc, formatBytes } from '../src/ui/dom-utils.js';

function makeSettingsStore(overrides = {}) {
    const base = createDefaultSettings();
    base.injection = { ...base.injection, ...(overrides.injection || {}) };
    base.api = { ...base.api, ...(overrides.api || {}) };
    const apiKeys = overrides.apiKeys || {};
    return {
        get: () => base,
        getApiKey: async (id) => apiKeys[id] || ''
    };
}

async function setupVaultWithFiles(files, t = null) {
    const storage = new MemoryStorageAdapter();
    const vaultManager = new VaultManager();
    await vaultManager.init();
    if (t) t.after(() => vaultManager.dispose());
    const vcs = new MiniVCS(storage, vaultManager);
    const commit = await vcs.createCommit({
        vaultId: 'vault_beta4_test',
        chatId: 'chat_beta4_test',
        filesMap: files,
        floorRange: [1, 80],
        compiledThrough: 80,
        source: 'manual',
        summary: 'init beta4 test vault'
    });
    return { storage, vaultManager, vcs, commit };
}

function buildLongCharacterPage(name, factCount = 24) {
    const facts = [];
    for (let i = 1; i <= factCount; i++) {
        if (i === 3) {
            facts.push(`- [F0012] ${name}偷偷把林舟送的青铜怀表收进漆木盒里，连夜擦拭表壳 cite:raw/chats/f0001-0020.md#F0012`);
        } else {
            facts.push(`- [F${String(i * 3).padStart(4, '0')}] ${name}在北岸灯塔值守第 ${i} 班并记录海雾气压变化 cite:raw/chats/f0001-0080.md#F${String(i * 3).padStart(4, '0')}`);
        }
    }
    return `---
title: ${name}
category: character
tier: major
status: alive
aliases:
  - 阿璃
summary: 北岸灯塔守望员
updated_through: 80
---

## 核心设定
北岸灯塔见习守望员，心思细腻。

## 秘密
- [F0009] ${name}私下抄录了失落海图的残页（未告知任何人）

## 已知事实
${facts.join('\n')}
`;
}

test('第 1 层大预算自适应：默认 6000 预算维持 8 条基线，大预算为直点名人物动态放宽事实条数上限', async (t) => {
    const files = {
        'wiki/_meta/canon.md': '---\ntitle: 设定\ncategory: _meta\n---\n\n## 世界规则\n海港小镇日常。',
        'wiki/_meta/state.md': '---\ntitle: 当前状态\ncategory: _meta\n---\n\n## 在场人物\n- [[沈璃]]',
        'wiki/characters/沈璃.md': buildLongCharacterPage('沈璃', 24)
    };
    const { vaultManager, vcs } = await setupVaultWithFiles(files, t);

    const pipeDefault = new ReadPipeline({
        vaultManager,
        vcs,
        settingsStore: makeSettingsStore({ injection: { recallBudget: 6000, maxFactsPerCharacter: 8 } })
    });
    const resDefault = await pipeDefault.retrieveAndAssemble({
        queryText: '沈璃今天在忙什么？',
        recentMessages: [{ is_user: true, mes: '沈璃今天在忙什么？' }],
        allMessages: [{ is_user: true, mes: '沈璃今天在忙什么？' }]
    });
    const countKnownFacts = (text) => {
        const m = String(text || '').match(/#### 已知事实[\s\S]*?(?=\n#### |\n### |\n<\/|$)/);
        return m ? (m[0].match(/^- \[F\d+\]/gm) || []).length : 0;
    };

    const defaultFacts = countKnownFacts(resDefault.recallText);
    assert.equal(defaultFacts, 8, '默认 6000 预算应保持 8 条已知事实基线不膨胀');

    const pipeLarge = new ReadPipeline({
        vaultManager,
        vcs,
        settingsStore: makeSettingsStore({ injection: { recallBudget: 16000, maxFactsPerCharacter: 8 } })
    });
    const resLarge = await pipeLarge.retrieveAndAssemble({
        queryText: '沈璃今天在忙什么？',
        recentMessages: [{ is_user: true, mes: '沈璃今天在忙什么？' }],
        allMessages: [{ is_user: true, mes: '沈璃今天在忙什么？' }]
    });
    const largeFacts = countKnownFacts(resLarge.recallText);
    assert.ok(largeFacts > 12, `大预算下应动态放宽直点名人物的事实条数（实际 ${largeFacts} 条）`);
    assert.ok(resLarge.inspection.recallTokens <= 16000, '总注入 Token 仍不得超过 recallBudget');
});

test('Decisions API 兼容协商（state/input 自动回退并缓存）与深度受限 auto-split 拆批', async () => {
    const seenBodies = [];
    const schemaFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        seenBodies.push(body);
        if ('state' in body) {
            return {
                ok: false,
                status: 400,
                text: async () => JSON.stringify({ error: { message: 'unknown field state, required input' } })
            };
        }
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ answers: { q1: { noul: 0.91 } } })
        };
    };

    const res1 = await callGeminiDecisions({
        baseUrl: 'https://openrouter.ai/api/alpha/decisions',
        apiKey: 'k',
        model: 'custom/decider-negotiate-test',
        input: '测试上下文',
        questions: { q1: { type: 'noul', instructions: '相关吗？' } },
        fetchImpl: schemaFetch
    });
    assert.equal(res1.answers.q1.noul, 0.91);
    assert.equal(seenBodies.length, 2, '首次遇到 state 400 应自动切换 input 重试一次');
    assert.ok('input' in seenBodies[1]);

    // 第二次同端点同模型直接命中缓存字段 input，不再浪费第一次 400
    await callGeminiDecisions({
        baseUrl: 'https://openrouter.ai/api/alpha/decisions',
        apiKey: 'k',
        model: 'custom/decider-negotiate-test',
        input: '测试上下文2',
        questions: { q1: { type: 'noul', instructions: '相关吗？' } },
        fetchImpl: schemaFetch
    });
    assert.equal(seenBodies.length, 3);
    assert.ok('input' in seenBodies[2], '协商结果应按端点与模型缓存');

    // 测试超过单批上限时 auto-split 并发拆批合并
    const batchSizes = [];
    const splitFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const keys = Object.keys(body.questions || {});
        batchSizes.push(keys.length);
        if (keys.length > 6) {
            return {
                ok: false,
                status: 400,
                text: async () => JSON.stringify({ error: { message: 'too many questions, limit is 6' } })
            };
        }
        const answers = Object.fromEntries(keys.map((k) => [k, { noul: 0.77 }]));
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
    };
    const tenQuestions = Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [`q_${i}`, { type: 'noul', instructions: `问题 ${i}` }])
    );
    const splitRes = await callGeminiDecisionsBatched({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        apiKey: 'k',
        model: 'gemini-decision-1',
        input: '上下文',
        questions: tenQuestions,
        maxQuestionsPerBatch: 20,
        maxSplitDepth: 2,
        fetchImpl: splitFetch
    });
    assert.equal(Object.keys(splitRes.answers).length, 10, '拆批后应完整合并 10 道题的答案');
    assert.ok(batchSizes.some((n) => n === 10) && batchSizes.filter((n) => n <= 6).length >= 2);
});

test('第 3 层决策模型深度精排：同义词漏筛命中、历史幕补位、Swipe 缓存、字面直中跳过与严格 POV 隔离', async (t) => {
    const files = {
        'wiki/_meta/canon.md': '---\ntitle: 设定\ncategory: _meta\n---\n\n## 世界规则\n海港小镇。',
        'wiki/_meta/state.md': '---\ntitle: 当前状态\ncategory: _meta\n---\n\n## 在场人物\n- [[沈璃]]',
        'wiki/characters/沈璃.md': buildLongCharacterPage('沈璃', 24),
        'wiki/episodes/ep-001.md': `---
title: F0011-F0015 漆木盒与怀表
category: episode
summary: 沈璃悄悄把林舟赠予的青铜怀表放进漆木盒珍藏。
updated_through: 15
---

## 本幕摘要
沈璃悄悄把林舟赠予的青铜怀表放进漆木盒珍藏。`
    };
    const { vaultManager, vcs } = await setupVaultWithFiles(files, t);

    const capturedPayloads = [];
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        capturedPayloads.push(body);
        const answers = {};
        const ctxText = String(body.state || body.input || '');
        for (const [qKey, qDef] of Object.entries(body.questions || {})) {
            if (qKey.startsWith('fact_')) {
                const code = qDef.instructions.match(/\[(F\d+)\]/)?.[1];
                const line = ctxText.split('\n').find((l) => l.startsWith(`[${code}]`)) || '';
                answers[qKey] = { noul: line.includes('青铜怀表') ? 0.94 : 0.08, confidence: 0.9 };
            } else if (qKey.startsWith('ep_')) {
                const code = qDef.instructions.match(/\[(EP\d+)\]/)?.[1];
                const line = ctxText.split('\n').find((l) => l.startsWith(`[${code}]`)) || '';
                answers[qKey] = { noul: line.includes('怀表') ? 0.88 : 0.10, confidence: 0.9 };
            } else {
                answers[qKey] = { noul: 0.1 };
            }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
    };

    const settingsStore = makeSettingsStore({
        injection: {
            recallBudget: 6000,
            maxFactsPerCharacter: 8,
            decision: { mode: 'auto', timeoutMs: 2800 }
        },
        api: {
            activeProfiles: { decision: 'dec_or' },
            profiles: [{
                id: 'dec_or',
                name: 'OR Free Decider',
                protocol: 'gemini_decisions',
                baseUrl: 'https://openrouter.ai/api/alpha/decisions',
                model: 'perplexity/pplx-decider-v1.3:free'
            }]
        }
    });
    const decisionRouter = new DecisionRouter({ settingsStore, fetchImpl: mockFetch });
    const pipe = new ReadPipeline({ vaultManager, vcs, settingsStore, decisionRouter });

    const msgs = [
        { is_user: false, mes: '海风吹过灯塔走廊。' },
        { is_user: true, mes: '沈璃暗中珍藏的林舟赠礼究竟是什么物件？' }
    ];

    // 1. 同义词概括提问（本地字面未命中“青铜怀表”），自动唤醒深度精排并稳稳命中 F0012 + 历史幕补位
    const res1 = await pipe.retrieveAndAssemble({
        queryText: msgs[1].mes,
        recentMessages: msgs,
        allMessages: msgs
    });
    assert.equal(capturedPayloads.length, 1, '同义词漏筛应触发 1 次并行深度精排');
    assert.equal(res1.inspection.decisionInfo.deepRerankTriggered, true);
    assert.equal(res1.inspection.decisionInfo.deepRerankFactHits, 1);
    assert.ok(res1.recallText.includes('青铜怀表'), '深度精排命中的历史事实必须进入最终注入文本');
    assert.ok(res1.recallText.includes('F0011-F0015 漆木盒与怀表'), '深度精排命中的历史幕应以专属槽补位');
    assert.ok(!String(capturedPayloads[0].state || capturedPayloads[0].input).includes('失落海图'), '不得向决策模型泄露人物秘密小节');

    // 2. 重刷 Swipe 命中缓存，零新增网络请求
    const resSwipe = await pipe.retrieveAndAssemble({
        queryText: msgs[1].mes,
        recentMessages: msgs,
        allMessages: msgs
    });
    assert.equal(capturedPayloads.length, 1, 'Swipe 重刷应命中深度精排内存缓存');
    assert.equal(resSwipe.inspection.decisionInfo.deepRerankFromCache, true);

    // 3. auto 模式下用户直接问原文多字实词短语（本地字面已强命中），跳过远端精排
    const directMsgs = [
        { is_user: false, mes: '海风吹过灯塔走廊。' },
        { is_user: true, mes: '沈璃的青铜怀表后来怎么了？' }
    ];
    const resDirect = await pipe.retrieveAndAssemble({
        queryText: directMsgs[1].mes,
        recentMessages: directMsgs,
        allMessages: directMsgs
    });
    assert.equal(capturedPayloads.length, 1, '本地字面已有强短语命中时，auto 模式不得额外调远端深度精排');
    assert.ok(resDirect.recallText.includes('青铜怀表'));

    // 4. 严格 POV 模式下，不得将未分视角的历史幕摘要暴露给决策模型
    const povStore = makeSettingsStore({
        injection: {
            secretMode: 'pov',
            recallBudget: 6000,
            maxFactsPerCharacter: 8,
            decision: { mode: 'always', timeoutMs: 2800 }
        },
        api: {
            activeProfiles: { decision: 'dec_or' },
            profiles: [{
                id: 'dec_or',
                name: 'OR Free Decider',
                protocol: 'gemini_decisions',
                baseUrl: 'https://openrouter.ai/api/alpha/decisions',
                model: 'perplexity/pplx-decider-v1.3:free'
            }]
        }
    });
    const povCaptured = [];
    const povRouter = new DecisionRouter({
        settingsStore: povStore,
        fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            povCaptured.push(body);
            const answers = Object.fromEntries(Object.keys(body.questions || {}).map((k) => [k, { noul: 0.1 }]));
            return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
        }
    });
    const povPipe = new ReadPipeline({ vaultManager, vcs, settingsStore: povStore, decisionRouter: povRouter });
    await povPipe.retrieveAndAssemble({
        queryText: '沈璃暗中珍藏的赠礼是什么？',
        recentMessages: msgs,
        allMessages: msgs
    });
    const deepCall = povCaptured.find((p) => Object.keys(p.questions || {}).some((k) => k.startsWith('fact_')));
    assert.ok(deepCall, 'always 模式应触发深度精排');
    assert.ok(!Object.keys(deepCall.questions || {}).some((k) => k.startsWith('ep_')), '严格 POV 模式下绝不得将未分视角幕摘要送入决策模型');
    assert.ok(!String(deepCall.state || deepCall.input).includes('失落海图'), '严格 POV 模式下绝不得将秘密送入决策模型');
});

test('OpenAI 对话协议决策模型：expandTerms 透传页内事实筛选 + 对话编号精排与异常静默降级', async (t) => {
    const files = {
        'wiki/_meta/canon.md': '---\ntitle: 设定\ncategory: _meta\n---\n\n## 世界规则\n海港小镇。',
        'wiki/_meta/state.md': '---\ntitle: 当前状态\ncategory: _meta\n---\n\n## 在场人物\n- [[沈璃]]',
        'wiki/characters/沈璃.md': buildLongCharacterPage('沈璃', 24)
    };
    const { vaultManager, vcs } = await setupVaultWithFiles(files, t);

    let callCount = 0;
    const chatFetch = async (_url, init) => {
        callCount += 1;
        const body = JSON.parse(init.body);
        const sys = body.messages?.[0]?.content || '';
        if (sys.includes('极速检索路由器')) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    choices: [{ message: { content: JSON.stringify({ pick: ['沈璃'], expand: ['青铜怀表'], raw: [] }) } }]
                })
            };
        }
        // 深度精排通道故意返回非法文本验证静默降级（expandTerms 已在本地命中青铜怀表）
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
                choices: [{ message: { content: 'NOT_JSON_RESPONSE' } }]
            })
        };
    };

    const settingsStore = makeSettingsStore({
        injection: {
            recallBudget: 6000,
            maxFactsPerCharacter: 8,
            decision: { mode: 'always', timeoutMs: 2800 }
        },
        api: {
            activeProfiles: { decision: 'dec_chat' },
            profiles: [{
                id: 'dec_chat',
                name: 'Fast Chat',
                protocol: 'openai_chat',
                baseUrl: 'https://api.example.com/v1',
                model: 'fast-mini'
            }]
        }
    });
    const router = new DecisionRouter({ settingsStore, fetchImpl: chatFetch });
    const pipe = new ReadPipeline({ vaultManager, vcs, settingsStore, decisionRouter: router });
    const msgs = [{ is_user: true, mes: '沈璃藏起来的旧物在哪里？' }];

    const res = await pipe.retrieveAndAssemble({
        queryText: msgs[0].mes,
        recentMessages: msgs,
        allMessages: msgs
    });
    assert.ok(callCount >= 1);
    assert.ok(res.recallText.includes('青铜怀表'), '对话型决策模型的 expandTerms 应透传给页内事实筛选器，且异常时静默降级不报错');
});

test('待办账本统一领域入口：所有写入口遇到损坏 loops.json 时拒绝覆写原文件', async () => {
    const brokenRaw = '{ "version": 1, "items": [ BROKEN_JSON ';
    const baseFiles = {
        [LOOPS_LEDGER_PATH]: brokenRaw,
        'wiki/_meta/foreshadowing.md': '---\ntitle: 伏笔\ncategory: _meta\n---\n\n## 未回收伏笔\n- [lp-001][F10] 找回钥匙\n\n## 已回收伏笔\n',
        'wiki/characters/沈璃.md': '---\ntitle: 沈璃\ncategory: character\n---\n\n## 未兑现约定\n- [lp-001][F10] 找回钥匙\n\n## 已知事实\n- [F0010] 答应找回钥匙\n',
        'wiki/characters/阿璃.md': '---\ntitle: 阿璃\ncategory: character\n---\n\n## 已知事实\n- [F0011] 化名出现\n'
    };

    // 1. 直接账本领域操作默认 onCorrupt='throw'，拒绝静默重建覆盖
    assert.throws(() => togglePinLoopInFiles({ ...baseFiles }, { id: 'lp-001' }), /损坏/);
    assert.throws(() => closeLoopInFiles({ ...baseFiles }, { id: 'lp-001', status: 'resolved' }), /损坏/);
    assert.throws(() => mutateLedgerInFiles({ ...baseFiles }, () => ({ changed: true })), /损坏/);

    // 2. 跨入口 Markdown 协调保护损坏账本不被覆写
    const edited = { ...baseFiles, 'wiki/characters/沈璃.md': baseFiles['wiki/characters/沈璃.md'].replace('找回钥匙', '已修改文案') };
    const rec = reconcileLedgerWithMarkdownDiff(baseFiles, edited);
    assert.equal(rec.corruptProtected, true);
    assert.equal(rec.filesMap[LOOPS_LEDGER_PATH], brokenRaw);

    // 3. 删楼、合页、重命名、增量编译均原样保留损坏账本不崩溃也不覆盖
    const purged = purgeFloorRangeFromFiles(baseFiles, 10, 12);
    assert.equal(purged.files[LOOPS_LEDGER_PATH], brokenRaw);

    const mergedPages = mergeEntityPages(baseFiles, {
        sourceRelPath: 'wiki/characters/阿璃.md',
        targetRelPath: 'wiki/characters/沈璃.md'
    });
    assert.equal(mergedPages.nextFiles[LOOPS_LEDGER_PATH], brokenRaw);

    const renamed = renameEntityPage(baseFiles, {
        sourceRelPath: 'wiki/characters/沈璃.md',
        newTitle: '沈清璃'
    });
    assert.equal(renamed.nextFiles[LOOPS_LEDGER_PATH], brokenRaw);

    const compiled = await mergeChangeset({
        currentFiles: baseFiles,
        changeset: {
            floor_range: [12, 15],
            episode_summary: '测试编译',
            events: [{ floor: 13, actor: '沈璃', summary: '擦拭灯罩', reality: 'fact', temporal: 'present' }],
            foreshadowing_ops: [{ action: 'add', text: '新伏笔', floor: 13 }]
        },
        floorRange: [12, 15],
        rawRelPath: 'raw/chats/f0012-0015.md',
        settings: createDefaultSettings()
    });
    assert.equal(compiled.nextFiles[LOOPS_LEDGER_PATH], brokenRaw, '增量编译遇到损坏账本时必须原样保留不覆写');
    assert.ok(compiled.protectedLogs.some((l) => l.includes('损坏')));
});

test('轻量统一事务提交器：切聊阻断落盘、空键清理、并发 HEAD 漂移三方合并与损坏账本保护', async (t) => {
    const initFiles = {
        'wiki/characters/沈璃.md': '---\ntitle: 沈璃\ncategory: character\n---\n\n## 核心设定\n灯塔守望员。\n\n## 已知事实\n- [F0001] 来到北岸\n',
        'wiki/characters/旧草稿.md': '---\ntitle: 旧草稿\ncategory: character\n---\n\n## 核心设定\n临时。\n'
    };
    const { vcs, commit: baseHead } = await setupVaultWithFiles(initFiles, t);

    // 1. 切聊门禁：isContextValid=false 时销毁 stagingVault 且不创建提交、不触发后置回调
    let stagingDisposed = false;
    let persistedCalled = false;
    const txSwitched = await commitVaultTransaction({
        vcs,
        baseHead,
        baseFiles: initFiles,
        nextFiles: { ...initFiles, 'wiki/characters/沈璃.md': initFiles['wiki/characters/沈璃.md'] + '- [F0002] 新事\n' },
        isContextValid: () => false,
        commitMeta: {
            vaultId: baseHead.vaultId,
            parentId: baseHead.commitId,
            source: 'auto',
            summary: '应被切聊门禁拦截',
            stagingVault: { dispose: () => { stagingDisposed = true; } }
        },
        afterCommit: {
            onPersisted: async () => { persistedCalled = true; }
        }
    });
    assert.equal(txSwitched.committed, false);
    assert.equal(txSwitched.switchedContext, true);
    assert.equal(stagingDisposed, true);
    assert.equal(persistedCalled, false);
    assert.equal((await vcs.getHeadCommit()).commitId, baseHead.commitId);

    // 2. 模拟并发编辑导致 HEAD 移动，事务提交器应自动三方合并并清理 null 删除键
    const manualFiles = {
        ...initFiles,
        'wiki/characters/沈璃.md': initFiles['wiki/characters/沈璃.md'].replace('灯塔守望员。', '灯塔守望员（手改补充）。')
    };
    const manualHead = await vcs.createCommit({
        vaultId: baseHead.vaultId,
        parentId: baseHead.commitId,
        filesMap: manualFiles,
        floorRange: [1, 80],
        compiledThrough: 80,
        source: 'manual-edit',
        summary: '人工补充核心设定'
    });

    let rebaseNotified = false;
    let stagingDisposedOnRebase = false;
    const incomingFiles = {
        ...initFiles,
        'wiki/characters/沈璃.md': initFiles['wiki/characters/沈璃.md'] + '- [F0081] 新增编译事实\n',
        'wiki/characters/旧草稿.md': null
    };
    const txRebased = await commitVaultTransaction({
        vcs,
        baseHead,
        baseFiles: initFiles,
        nextFiles: incomingFiles,
        threeWayMergeFile,
        onRebased: () => { rebaseNotified = true; },
        commitMeta: {
            vaultId: baseHead.vaultId,
            parentId: baseHead.commitId,
            floorRange: [81, 82],
            compiledThrough: 82,
            source: 'auto',
            summary: '并发自动入库',
            stagingVault: { dispose: () => { stagingDisposedOnRebase = true; } }
        },
        afterCommit: {
            onPersisted: async () => { persistedCalled = true; }
        }
    });
    assert.equal(txRebased.committed, true);
    assert.equal(txRebased.rebased, true);
    assert.equal(rebaseNotified, true);
    assert.equal(stagingDisposedOnRebase, true);
    assert.equal(persistedCalled, true);
    assert.equal(txRebased.commit.parentId, manualHead.commitId, '重基后的 parentId 应指向最新 HEAD');
    assert.ok(txRebased.finalFiles['wiki/characters/沈璃.md'].includes('手改补充'), '三方合并必须保留并发人工修改');
    assert.ok(txRebased.finalFiles['wiki/characters/沈璃.md'].includes('[F0081] 新增编译事实'), '三方合并必须保留本次编译新增事实');
    assert.equal('wiki/characters/旧草稿.md' in txRebased.finalFiles, false, 'null 删除键应被统一清理');
});

test('公共组件单一事实源：llm-output 清洗抽取、profile-protocol 识别规范化、dom-utils 转义与体积格式化', () => {
    assert.equal(stripReasoningTags('<think>内部推理</think>正式回复'), '正式回复');
    assert.equal(stripReasoningTags('<think_nya>扩展推理</think_nya>正文', { includeExtended: true }), '正文');
    assert.equal(unwrapCodeFence('```markdown\n# 标题\n```', { allowMarkdown: true }), '# 标题');

    const rawLlm = '<thought>分析</thought><wikicore_json>```json\n{"pick":["E01"],"raw":[]"}\n```</wikicore_json>';
    const parsed = parseJsonObjectFromLlm(rawLlm, { tagName: 'wikicore_json', fixTrailingArrayQuote: true });
    assert.deepEqual(parsed, { pick: ['E01'], raw: [] });

    const truncSlice = extractJsonObjectSlice('```json\n{"events":[{"floor":1', { allowTruncated: true });
    assert.equal(truncSlice, '{"events":[{"floor":1');

    assert.equal(resolveDecisionProtocol({ model: 'perplexity/pplx-decider-v1.3:free' }), 'gemini_decisions');
    assert.equal(resolveDecisionProtocol({ model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' }), 'openai_chat');
    assert.equal(detectDecisionsVendor('https://openrouter.ai/api/v1', ''), 'openrouter');
    assert.equal(normalizeDecisionsUrl('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/alpha/decisions');
    assert.equal(getDefaultDecisionEndpoint('google'), 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(getDefaultDecisionModel('openrouter'), 'perplexity/pplx-decider-v1.3:free');

    assert.equal(esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(2048), '2.0 KB');
});

