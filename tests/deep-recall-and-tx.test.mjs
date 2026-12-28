import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultSettings } from '../src/config/defaults.js';
import { EVENT_LINKS_PATH } from '../src/engine/event-links.js';
import {
    LOOPS_LEDGER_PATH,
    closeLoopInFiles,
    mutateLedgerInFiles,
    reconcileLedgerWithMarkdownDiff,
    togglePinLoopInFiles
} from '../src/engine/loop-ledger.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { parsePageMarkdown } from '../src/engine/markdown-ast.js';
import { DecisionRouter } from '../src/read-path/decision-router.js';
import { ReadPipeline } from '../src/read-path/interceptor.js';
import { estimateTokens, inspectCharacterFactsForRerank } from '../src/read-path/view-renderer.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { callGeminiDecisions, callGeminiDecisionsBatched } from '../src/write-path/api-client.js';
import { syncTimelineAnnotationsToCharacters } from '../src/write-path/arc-compiler.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { mergeChangeset, mergeEntityPages, purgeFloorRangeFromFiles, renameEntityPage } from '../src/write-path/merger.js';
import { commitVaultTransaction, threeWayMergeFile, threeWayMergeFileDetailed } from '../src/write-path/vault-transaction.js';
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

async function setupVaultWithFiles(files, t = null, compiledThrough = 80) {
    const storage = new MemoryStorageAdapter();
    const vaultManager = new VaultManager();
    await vaultManager.init();
    if (t) t.after(() => vaultManager.dispose());
    const vcs = new MiniVCS(storage, vaultManager);
    const commit = await vcs.createCommit({
        vaultId: 'vault_beta4_test',
        chatId: 'chat_beta4_test',
        filesMap: files,
        floorRange: [1, compiledThrough],
        compiledThrough,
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

function countKnownFacts(text) {
    const section = String(text || '').match(/#### 已知事实[\s\S]*?(?=\n#### |\n### |\n<\/|$)/);
    return (section?.[0].match(/^- \[F\d+\]/gm) || []).length;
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

test('大预算按实际事实长度放宽短事实条数，并遵守总 Token 上限', async (t) => {
    const budget = 7000;
    const shortPage = buildLongCharacterPage('沈璃', 40);
    const longPage = shortPage.replace(/( cite:raw\/chats\/[^\n]+)/g,
        '。' + '巡夜时逐一检查防潮箱的封条，抄录潮汛刻度并把观测纸卷放进带铜扣的帆布袋。'.repeat(6) + '$1');
    const query = '沈璃今天在忙什么？';
    const messages = [{ is_user: true, mes: query }];
    const retrieve = async (md, recallBudget) => {
        const { vaultManager, vcs } = await setupVaultWithFiles({ 'wiki/characters/沈璃.md': md }, t);
        const pipeline = new ReadPipeline({
            vaultManager,
            vcs,
            settingsStore: makeSettingsStore({ injection: { recallBudget, maxFactsPerCharacter: 8 } })
        });
        const result = await pipeline.retrieveAndAssemble({
            queryText: query, recentMessages: messages, allMessages: messages
        });
        assert.ok(result.inspection.recallTokens <= recallBudget);
        assert.ok(estimateTokens(result.recallText) <= recallBudget);
        return countKnownFacts(result.recallText);
    };

    const shortCount = await retrieve(shortPage, budget);
    const longCount = await retrieve(longPage, budget);
    assert.equal(shortCount, 36, '短事实应使用实际成本释放额外条数，并受 28 条增量上限约束');
    assert.ok(longCount > 8 && longCount < shortCount, `较长事实应放宽较少条数，实际 ${longCount}`);
    assert.ok(await retrieve(shortPage, 2500) <= 8, '低预算不得放宽条数');
});

test('深度精排候选池按优先级补齐上限，输入反转时保留相同主题候选', () => {
    const peers = Array.from({ length: 10 }, (_, i) => `[F${i + 1}] 岑叶在西丘记下第 ${i} 次巡更。`);
    const topic = Array.from({ length: 20 }, (_, i) => `[F${i + 30}] 第 ${i} 次在峡湾发现星砂。`);
    const unrelated = Array.from({ length: 10 }, (_, i) => `[F${i + 60}] 第 ${i} 批木板运到桥面。`);
    const bullets = [...peers, ...topic, ...unrelated];
    const cap = 12;
    const inspect = (list) => inspectCharacterFactsForRerank([
        '---', 'title: 沈璃', 'category: character', '---', '## 已知事实',
        ...list.map((bullet) => '- ' + bullet)
    ].join('\n'), { userQuery: '星砂', focusNames: ['岑叶'], maxCandidates: cap });
    const forward = inspect(bullets);
    const reverse = inspect([...bullets].reverse());
    for (const probe of [forward, reverse]) {
        assert.equal(probe.totalFacts, bullets.length);
        assert.equal(probe.candidates.length, cap);
        assert.equal(probe.candidates.filter(({ text }) => text.includes('星砂')).length, 6);
    }
    assert.deepEqual(forward.candidates, reverse.candidates);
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
    const lockedDuringRebase = 'wiki/items/釉灯.md';
    const initFiles = {
        'wiki/characters/沈璃.md': '---\ntitle: 沈璃\ncategory: character\n---\n\n## 核心设定\n灯塔守望员。\n\n## 已知事实\n- [F0001] 来到北岸\n',
        'wiki/characters/旧草稿.md': '---\ntitle: 旧草稿\ncategory: character\n---\n\n## 核心设定\n临时。\n',
        [lockedDuringRebase]: '---\ntitle: 釉灯\ncategory: item\n---\n## 概述\n灯罩是青色。'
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
        'wiki/characters/沈璃.md': initFiles['wiki/characters/沈璃.md'].replace('灯塔守望员。', '灯塔守望员（手改补充）。'),
        [lockedDuringRebase]: initFiles[lockedDuringRebase].replace('category: item', 'category: item\nlocked: true')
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
        'wiki/characters/旧草稿.md': null,
        [lockedDuringRebase]: initFiles[lockedDuringRebase].replace('青色', '白色')
    };
    await assert.rejects(commitVaultTransaction({
        vcs, baseHead, nextFiles: incomingFiles, onHeadConflict: 'throw'
    }), /并发冲突.*HEAD.*请基于最新版本重试/);
    await assert.rejects(commitVaultTransaction({
        vcs, baseHead: { ...baseHead, tree: null }, nextFiles: incomingFiles
    }), /并发冲突.*缺少三方合并所需的文件/);
    assert.equal((await vcs.getHeadCommit()).commitId, manualHead.commitId);

    const txRebased = await commitVaultTransaction({
        vcs,
        baseHead,
        nextFiles: incomingFiles,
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
    assert.deepEqual(txRebased.lockedProtectedPaths, [lockedDuringRebase]);
    assert.equal(txRebased.finalFiles[lockedDuringRebase], manualFiles[lockedDuringRebase]);
});

test('HEAD 在提交落盘期间推进时，拒绝激活旧事务并清理未生效的提交', async (t) => {
    const relPath = 'wiki/items/铜铃.md';
    const files = { [relPath]: '---\ntitle: 铜铃\ncategory: item\n---\n## 概述\n放在城门上。' };
    const { storage, vcs, commit: baseHead } = await setupVaultWithFiles(files, t);
    const persisted = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const originalSet = storage.set.bind(storage);
    storage.set = async (table, key, value) => {
        await originalSet(table, key, value);
        if (table === 'commits' && value.summary === '旧事务') {
            persisted.resolve();
            await resume.promise;
        }
    };
    const rejected = assert.rejects(commitVaultTransaction({
        vcs, baseHead, baseFiles: files,
        nextFiles: { [relPath]: files[relPath].replace('城门', '钟塔') },
        commitMeta: { summary: '旧事务' }
    }), /并发冲突.*落盘期间 HEAD/);
    let newHead;
    try {
        await Promise.race([persisted.promise, rejected]);
        newHead = await vcs.createCommit({
            filesMap: { [relPath]: files[relPath].replace('城门', '城楼') },
            summary: '并发手改'
        });
    } finally {
        resume.resolve();
    }
    await rejected;
    assert.equal((await vcs.getHeadCommit()).commitId, newHead.commitId);
    assert.deepEqual(new Set((await vcs.listVaultCommits()).map((commit) => commit.commitId)),
        new Set([baseHead.commitId, newHead.commitId]));
});

test('提交器从基准树复核整页锁，后台改写和删除均保留原文，手动编辑可保存', async (t) => {
    const lockedPath = 'wiki/characters/雾棠.md';
    const deletedPath = 'wiki/locations/白鹭洲.md';
    const unlockedPath = 'wiki/items/锡灯.md';
    const files = {
        [lockedPath]: '---\ntitle: 雾棠\ncategory: character\nlocked: true\n---\n## 已知事实\n- [F8] 保管旧票。',
        [deletedPath]: '---\ntitle: 白鹭洲\ncategory: location\nlocked_sections: ["*"]\n---\n## 概述\n被潮水环绕。',
        [unlockedPath]: '---\ntitle: 锡灯\ncategory: item\n---\n## 概述\n灯芯未点燃。'
    };
    const { vcs, commit: baseHead } = await setupVaultWithFiles(files, t);
    const nextFiles = {
        [lockedPath]: files[lockedPath].replace('保管旧票', '丢弃旧票'),
        [deletedPath]: null,
        [unlockedPath]: files[unlockedPath].replace('未点燃', '已点燃')
    };
    let stagingDisposed = false;
    const guarded = await commitVaultTransaction({
        vcs, baseHead, nextFiles,
        commitMeta: { source: 'auto', stagingVault: { dispose: () => { stagingDisposed = true; } } }
    });
    assert.equal(stagingDisposed, true);
    assert.deepEqual(guarded.lockedProtectedPaths, [lockedPath, deletedPath]);
    assert.deepEqual(await vcs.readTreeFiles(guarded.commit.tree), {
        ...files, [unlockedPath]: nextFiles[unlockedPath]
    });

    const saved = await commitVaultTransaction({
        vcs, baseHead: guarded.commit, baseFiles: guarded.finalFiles,
        nextFiles: { ...guarded.finalFiles, [lockedPath]: nextFiles[lockedPath] },
        commitMeta: { source: 'manual-edit' }
    });
    assert.deepEqual(saved.lockedProtectedPaths, []);
    assert.equal((await vcs.readTreeFiles(saved.commit.tree))[lockedPath], nextFiles[lockedPath]);
});

test('写入安全：基准小节锁抵御删节和删页并允许手动编辑', async (t) => {
    const modified = 'wiki/characters/岬枝.md';
    const deleted = 'wiki/items/旧风铃.md';
    const files = {
        [modified]: [
            '---', 'title: 岬枝', 'category: character', 'locked_sections: ["已知事实"]', '---',
            '## 已知事实', '- [F4] 用杉木制帆桁。', '', '## 过往历程', '- [F2] 学习编绳。'
        ].join('\n'),
        [deleted]: '---\ntitle: 旧风铃\ncategory: item\n---\n## 概述 <!-- locked -->\n系着三枚陶片。'
    };
    const { vcs, commit: baseHead } = await setupVaultWithFiles(files, t);
    const incoming = '---\ntitle: 岬枝\ncategory: character\n---\n## 过往历程\n- [F2] 学习编绳。\n- [F9] 完成新风帆。';
    let disposedOnFailure = false;
    await assert.rejects(commitVaultTransaction({
        vcs, baseHead,
        nextFiles: { ...files, [modified]: incoming, [LOOPS_LEDGER_PATH]: '{invalid json' },
        reconcileLedger: { enabled: true, onCorrupt: 'throw' },
        commitMeta: { source: 'auto', stagingVault: { dispose: () => { disposedOnFailure = true; } } }
    }), /损坏/);
    assert.equal(disposedOnFailure, true);
    assert.equal((await vcs.getHeadCommit()).commitId, baseHead.commitId);

    let disposed = 0;
    const guarded = await commitVaultTransaction({
        vcs, baseHead, nextFiles: { [modified]: incoming, [deleted]: null },
        reconcileLedger: { enabled: true },
        commitMeta: { source: 'auto', stagingVault: { dispose: () => { disposed += 1; } } }
    });
    assert.equal(guarded.rebased, false);
    assert.equal(disposed, 1);
    assert.deepEqual(guarded.lockedProtectedPaths, [modified, deleted]);
    assert.deepEqual(guarded.lockedProtectedSections, [`${modified}##已知事实`, `${deleted}##概述`]);
    assert.equal(guarded.finalFiles[deleted], files[deleted]);
    assert.deepEqual(await vcs.readTreeFiles(guarded.commit.tree), guarded.finalFiles);
    assert.equal(guarded.finalFiles[modified], files[modified]);
    assert.ok(guarded.conflicts.every((conflict) => conflict.atomicAborted));

    const manual = await commitVaultTransaction({
        vcs, baseHead: guarded.commit, nextFiles: { [modified]: incoming }, commitMeta: { source: 'manual-edit' }
    });
    assert.deepEqual(manual.lockedProtectedPaths, []);
    assert.deepEqual(manual.lockedProtectedSections, []);
    assert.deepEqual(await vcs.readTreeFiles(manual.commit.tree), { [modified]: incoming });
});

test('写入安全：并发新小节锁贯穿三方合并且保留合法变更', async (t) => {
    const relPath = 'wiki/characters/桐岫.md';
    const base = [
        '---', 'title: 桐岫', 'category: character', '---',
        '## 已知事实', '- [F4] 清点了四只纸灯。', '', '## 过往历程', '- [F2] 学习绘图。'
    ].join('\n');
    const live = base.replace('## 已知事实', '## 已知事实 <!-- locked -->').replace('四只', '五只');
    const incoming = base.replace('四只纸灯。', '四只纸灯。\n- [F81] 自动追加纸灯数量。')
        .replace('学习绘图。', '学习绘图。\n- [F81] 修好铜制罗盘。');
    const knownSection = (md) => parsePageMarkdown(md).sections.find((sec) => sec.heading === '已知事实');

    for (const ancestor of [base, live]) {
        const draft = ancestor === base ? incoming : incoming.replace('四只', '五只');
        const merged = threeWayMergeFileDetailed(ancestor, live, draft, relPath);
        assert.equal(merged.hasDestructiveChange, false);
        assert.equal(merged.atomicAborted, false);
        assert.deepEqual(merged.lockedSections, ['已知事实']);
        assert.deepEqual(knownSection(merged.content), knownSection(live));
        assert.match(merged.content, /修好铜制罗盘/);
    }

    const { vcs, commit: baseHead } = await setupVaultWithFiles({ [relPath]: base }, t);
    const manual = await commitVaultTransaction({
        vcs, baseHead, nextFiles: { [relPath]: live }, commitMeta: { source: 'manual-edit' }
    });
    let disposed = 0;
    const tx = await commitVaultTransaction({
        vcs, baseHead, nextFiles: { [relPath]: incoming },
        reconcileLedger: { enabled: true },
        commitMeta: { source: 'auto', stagingVault: { dispose: () => { disposed += 1; } } }
    });
    assert.equal(tx.rebased, true);
    assert.equal(tx.commit.parentId, manual.commit.commitId);
    assert.equal(disposed, 1);
    assert.deepEqual(tx.lockedProtectedPaths, [relPath]);
    assert.deepEqual(tx.lockedProtectedSections, [`${relPath}##已知事实`]);
    assert.deepEqual(knownSection(tx.finalFiles[relPath]), knownSection(live));
    assert.match(tx.finalFiles[relPath], /修好铜制罗盘/);
    assert.deepEqual(await vcs.readTreeFiles(tx.commit.tree), tx.finalFiles);

    const fromMerge = await commitVaultTransaction({
        vcs, baseHead,
        nextFiles: { [relPath]: base.replace('学习绘图。', '学习绘图。\n- [F82] 画完河口地形图。') },
        threeWayMergeFile: (previous, current, pending, path) =>
            threeWayMergeFile(previous, current, pending, path).replace('五只纸灯。', '五只纸灯。\n- [F82] 第六只灯还没做好。'),
        commitMeta: { source: 'auto' }
    });
    assert.deepEqual(fromMerge.lockedProtectedPaths, [relPath]);
    assert.deepEqual(fromMerge.lockedProtectedSections, [`${relPath}##已知事实`]);
    assert.deepEqual(knownSection(fromMerge.finalFiles[relPath]), knownSection(live));
    assert.match(fromMerge.finalFiles[relPath], /画完河口地形图/);
});

const transactionCharacter = '昼箔澜';
const transactionPath = 'wiki/characters/' + transactionCharacter + '.md';
const secretText = '把霁纱屿的曙晶图藏在纸钟里';
const knownText = '在络絮湾修好了贝壳罗盘';
const transactionPage = [
    '---', 'title: ' + transactionCharacter, 'category: character', '---',
    '## 秘密', '- [F70] ' + secretText + '。',
    '## 已知事实', '- [F73] ' + transactionCharacter + knownText + '。',
    '## 过往历程', '- [F12] 在缬雾原学习绘图。'
].join('\n');
const revealBatch = {
    startFloor: 81,
    endFloor: 81,
    customChangeset: {
        batch_id: 'F0081-F0081',
        entity_ops: [{ entity: transactionCharacter, category: 'character', floor: 81, op: 'reveal_secret', target: secretText }]
    }
};
const lockSecret = transactionPage.replace('## 秘密', '## 秘密 <!-- locked -->');
const editSecret = transactionPage.replace('藏在纸钟里', '缝进了帆布领口');

test('写入安全：同名小节按序合并并精确保留排序、重复行和删节', () => {
    const path = 'wiki/items/铜箔蜃钟.md';
    const base = [
        '---', 'title: 铜箔蜃钟', 'aliases: [蜃钟]', 'sources: [旧札]', '---',
        '## 记录', '- 首条', '- 次条', '## 记录', '- 重复', '- 重复', '- 准备开箱', '## 空节'
    ].join('\n');
    const current = base.replace('蜃钟]', '蜃钟, 银匣钟]').replace('旧札]', '旧札, 藏品账]')
        .replace('- 准备开箱', '- 准备开箱\n- 手记仍在');
    const incoming = base.replace('蜃钟]', '蜃钟, 双针钟]').replace('旧札]', '旧札, 校验表]')
        .replace('- 首条\n- 次条', '- 次条\n- 首条')
        .replace('- 重复\n- 重复\n- 准备开箱\n## 空节', '- 重复\n- 完成开箱\n## 检验\n- 铃声正常');
    const result = threeWayMergeFileDetailed(base, current, incoming, path);
    const parsed = parsePageMarkdown(result.content);
    assert.equal(result.conflict, false);
    assert.equal(result.hasDestructiveChange, true);
    assert.deepEqual(parsed.frontmatter.aliases, ['蜃钟', '银匣钟', '双针钟']);
    assert.deepEqual(parsed.frontmatter.sources, ['旧札', '藏品账', '校验表']);
    assert.deepEqual(parsed.sections.map(({ heading, content }) => [heading, content]), [
        ['记录', '- 次条\n- 首条'], ['记录', '- 重复\n- 手记仍在\n- 完成开箱'], ['检验', '- 铃声正常']
    ]);

    const lockedSecond = base.replace('## 记录\n- 重复', '## 记录 <!-- locked -->\n- 重复');
    const editableFirst = base.replace('- 首条', '- 修订首条');
    const merged = threeWayMergeFileDetailed(base, lockedSecond, editableFirst, path);
    assert.equal(merged.conflict, false);
    assert.deepEqual(parsePageMarkdown(merged.content).sections.slice(0, 2).map(({ content, locked }) => [content, locked]), [
        ['- 修订首条\n- 次条', false], ['- 重复\n- 重复\n- 准备开箱', true]
    ]);

    for (const [jsonPath, valid] of [
        [LOOPS_LEDGER_PATH, '{"items":[]}'], [EVENT_LINKS_PATH, '{"events":[]}']
    ]) {
        const corrupt = '{invalid';
        for (const [live, proposed] of [[corrupt, valid], [valid, corrupt]]) {
            assert.deepEqual(threeWayMergeFileDetailed(undefined, live, proposed, jsonPath), {
                content: live, changed: false, conflict: true, atomicAborted: false,
                reasons: ['corrupt-json'], lockedSections: [], hasDestructiveChange: false
            });
        }
    }
});

function getSection(markdown, heading) {
    return parsePageMarkdown(markdown).sections.find((sec) => sec.heading === heading)?.content;
}

function assertSecretIntact(markdown, expected) {
    assert.equal(getSection(markdown, '秘密'), getSection(expected, '秘密'));
    assert.equal(getSection(markdown, '已知事实'), getSection(expected, '已知事实'));
    assert.doesNotMatch(markdown, /秘密已曝光/);
}

function makeSafetyQueue(vault, policy = 'auto') {
    const settings = createDefaultSettings();
    settings.review.policy = policy;
    settings.runner.autoHideCompiledFloors = false;
    return new CompileJobQueue({ ...vault, settingsStore: { get: () => settings } });
}

function saveConcurrentFiles({ vcs, commit }, filesMap) {
    return vcs.createCommit({
        vaultId: commit.vaultId, parentId: commit.commitId, chatId: commit.chatId,
        compiledThrough: commit.compiledThrough, floorOffset: commit.floorOffset,
        filesMap, source: 'manual-edit', summary: '保存同时发生的手工变更'
    });
}

function beforeSecondHeadRead(t, vcs, edit) {
    const getHead = vcs.getHeadCommit.bind(vcs);
    let reads = 0;
    t.mock.method(vcs, 'getHeadCommit', async () => {
        if (++reads === 2) await edit();
        return getHead();
    });
}

const missingName = '绢曜簌';
const missingPath = `wiki/characters/${missingName}.md`;
const missingPage = [
    '---', `title: ${missingName}`, 'category: character', 'summary: 磁瓷灯守望员',
    'status: alive', 'tier: major', 'first_floor: 3', 'updated_through: 12',
    'aliases: [绢灯, 瓷哨]', 'sources: [值守札, 港务簿]', 'tags: [灯标, 夜巡]',
    'route: 渌箔隘', 'badge: 磁瓷扣', '---',
    '## 已知事实', '- [F12] 在鸢琉汊调整磁瓷灯。',
    '## 过往历程', '- [F3] 在朔纺塬学习辨风。'
].join('\n');
const missingFact = `${missingName}在鸢琉汊失踪。`;
const missingBatch = {
    startFloor: 22,
    endFloor: 22,
    customChangeset: {
        batch_id: 'F0022-F0022',
        events: [{ floor: 22, actors: [missingName], summary: missingFact, reality: 'fact', temporal: 'present' }],
        entity_ops: [{ entity: missingName, category: 'character', floor: 22, op: 'set_status', value: 'missing' }]
    }
};

async function buildCharacterDraft({ customChangeset } = missingBatch) {
    const { nextFiles } = await mergeChangeset({
        currentFiles: { [missingPath]: missingPage }, changeset: customChangeset,
        rawRelPath: 'raw/chats/f0022-0022.md',
        rawMarkdown: customChangeset.events.map(({ floor, summary }) => `[F${floor}] ${summary}`).join('\n'),
        floorRange: [22, 22], settings: {}
    });
    return nextFiles[missingPath];
}

test('写入安全：人物失踪状态、楼层和并发改写的旧事实共同合入', async (t) => {
    const editedFact = '在鸢琉汊更换磁瓷灯罩。';
    const live = missingPage.replace('在鸢琉汊调整磁瓷灯。', editedFact);
    const assertMerged = (markdown) => {
        const { frontmatter } = parsePageMarkdown(markdown);
        assert.equal(frontmatter.status, 'missing');
        assert.equal(frontmatter.updated_through, '22');
        const facts = getSection(markdown, '已知事实');
        assert.ok(facts.includes(editedFact));
        assert.ok(facts.includes(missingFact));
        assert.doesNotMatch(facts, /调整磁瓷灯/);
    };
    const detailed = threeWayMergeFileDetailed(missingPage, live, await buildCharacterDraft(), missingPath);
    assert.equal(detailed.conflict, false);
    assert.equal(detailed.hasDestructiveChange, true);
    assertMerged(detailed.content);

    const vault = await setupVaultWithFiles({ [missingPath]: missingPage }, t, 12);
    const queue = makeSafetyQueue(vault);
    beforeSecondHeadRead(t, vault.vcs, () => saveConcurrentFiles(vault, { [missingPath]: live }));
    const result = await queue.executeSingleBatch(missingBatch);
    assert.equal(result.queuedForReview, false);
    assert.equal(result.commit.compiledThrough, 22);
    assertMerged((await vault.vcs.getActiveFiles())[missingPath]);
});

test('写入安全：并发改写人物状态时原子回退、自动转待审且审批拒绝', async (t) => {
    const live = missingPage.replace('status: alive', 'status: dead');
    const liveFiles = { [missingPath]: live };
    const draft = await buildCharacterDraft();
    const conflict = { relPath: missingPath, reasons: ['frontmatter-conflict'], atomicAborted: true, lockedSections: [] };
    assert.deepEqual(threeWayMergeFileDetailed(missingPage, live, draft, missingPath), {
        content: live, changed: false, conflict: true, atomicAborted: true,
        reasons: conflict.reasons, lockedSections: [], hasDestructiveChange: true
    });

    const vault = await setupVaultWithFiles({ [missingPath]: missingPage }, t, 12);
    const queue = makeSafetyQueue(vault);
    let manualHead;
    beforeSecondHeadRead(t, vault.vcs, async () => { manualHead = await saveConcurrentFiles(vault, liveFiles); });
    const { queuedForReview, reviewItem, conflicts } = await queue.executeSingleBatch(missingBatch);
    assert.equal(queuedForReview, true);
    assert.deepEqual(conflicts, [conflict]);
    assert.deepEqual(reviewItem.conflicts, [conflict]);
    assert.ok(reviewItem.fileDiffs.find((diff) => diff.relPath === missingPath).after.includes(missingFact));
    assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);

    await assert.rejects(queue.approveReview(reviewItem.id), /审批合入冲突.*frontmatter-conflict/);
    assert.equal((await vault.vcs.getHeadCommit()).commitId, manualHead.commitId);
    assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);
    assert.deepEqual(queue.reviews, [reviewItem]);
    assert.deepEqual(await vault.storage.get('jobs_reviews', 'pending_reviews_v1'), [reviewItem]);
});

test('写入安全：单值和自定义元数据独立合并且分歧时整页回退', () => {
    const merge = (live, draft) => threeWayMergeFileDetailed(missingPage, live, draft, missingPath);
    const live = missingPage.replace('tier: major', 'tier: core').replace('badge: 磁瓷扣', 'watch: 鸢琉汊');
    const draft = missingPage.replace(`title: ${missingName}`, 'title: 绢曜篁')
        .replace('category: character', 'category: lore').replace('first_floor: 3\n', '')
        .replace('summary: 磁瓷灯守望员', 'summary: 磁瓷灯修缮员')
        .replace('route: 渌箔隘', 'ledger: 瓷哨册\nremark: ""');
    const result = merge(live, draft);
    assert.equal(result.changed, true);
    assert.equal(result.conflict, false);
    assert.equal(result.hasDestructiveChange, true);
    const parsed = parsePageMarkdown(result.content);
    const { title, category, first_floor, summary, tier, extra } = parsed.frontmatter;
    assert.deepEqual({ title, category, first_floor, summary, tier, extra }, {
        title: '绢曜篁', category: 'lore', first_floor: '', summary: '磁瓷灯修缮员', tier: 'core',
        extra: { watch: '鸢琉汊', ledger: '瓷哨册', remark: '' }
    });
    assert.deepEqual(parsed.sections, parsePageMarkdown(live).sections);
    assert.equal(merge(live, missingPage.replace('tier: major', 'tier: core')).changed, false);
    assert.equal(merge(draft, draft).hasDestructiveChange, true);

    for (const [key, value, liveValue, draftValue] of [
        ['summary', '磁瓷灯守望员', '磁瓷灯学徒', '磁瓷灯修缮员'],
        ['route', '渌箔隘', '桦绡屿', '朔纺塬'],
        ['route', '渌箔隘', '桦绡屿', null],
        ['route', '渌箔隘', null, '朔纺塬']
    ]) {
        const replace = (next) => missingPage.replace(`${key}: ${value}\n`, next === null ? '' : `${key}: ${next}\n`);
        const current = replace(liveValue);
        const pending = replace(draftValue).replace('调整磁瓷灯。', `调整磁瓷灯。\n- [F22] ${missingFact}`);
        const conflict = merge(current, pending);
        assert.equal(conflict.content, current, key);
        assert.equal(conflict.conflict, true, key);
        assert.equal(conflict.atomicAborted, true, key);
        assert.deepEqual(conflict.reasons, ['frontmatter-conflict'], key);
    }
});

test('写入安全：数组元数据合并增删并校验并发楼层推进', () => {
    const merge = (live, draft) => threeWayMergeFileDetailed(missingPage, live, draft, missingPath);
    for (const [key, removed, kept] of [
        ['aliases', '绢灯', '瓷哨'], ['sources', '值守札', '港务簿'], ['tags', '灯标', '夜巡']
    ]) {
        const list = (items, floor) => missingPage.replace(`${key}: [${removed}, ${kept}]`, `${key}: [${items.join(', ')}]`)
            .replace('updated_through: 12', `updated_through: ${floor}`);
        const current = list([removed, kept, '潮瓷', '双箔'], 18);
        const additions = merge(current, list([removed, kept, '双箔', '栖纱'], 22));
        assert.equal(additions.conflict, false, key);
        assert.equal(additions.hasDestructiveChange, false, key);
        const fm = parsePageMarkdown(additions.content).frontmatter;
        assert.deepEqual(fm[key], [removed, kept, '潮瓷', '双箔', '栖纱'], key);
        assert.equal(fm.updated_through, '22', key);

        const proposed = list([kept, '栖纱'], 22);
        const deleted = merge(current, proposed);
        assert.equal(deleted.conflict, false, key);
        assert.equal(deleted.hasDestructiveChange, true, key);
        assert.deepEqual(parsePageMarkdown(deleted.content).frontmatter[key], [kept, '潮瓷', '双箔', '栖纱'], key);
        const unchangedList = merge(list([removed, kept], 18), proposed);
        assert.deepEqual(parsePageMarkdown(unchangedList.content).frontmatter[key], [kept, '栖纱'], key);

        const concurrentRemoval = list([removed], 18);
        const conflict = merge(concurrentRemoval, proposed);
        assert.equal(conflict.content, concurrentRemoval, key);
        assert.equal(conflict.atomicAborted, true, key);
        assert.deepEqual(conflict.reasons, ['frontmatter-conflict'], key);
    }

    const atFloor = (value) => missingPage.replace('updated_through: 12\n', value ? `updated_through: ${value}\n` : '');
    for (const [live, draft] of [['11', '22'], ['22', '11'], ['18', '22.5'], ['-1', '22']]) {
        const conflict = merge(atFloor(live), atFloor(draft));
        assert.equal(conflict.content, atFloor(live));
        assert.equal(conflict.conflict, true);
        assert.equal(conflict.atomicAborted, true);
        assert.deepEqual(conflict.reasons, ['frontmatter-conflict']);
    }
    const initialized = threeWayMergeFileDetailed(atFloor(''), atFloor('18'), atFloor('022'), missingPath);
    assert.equal(initialized.conflict, false);
    assert.equal(initialized.hasDestructiveChange, false);
    assert.equal(parsePageMarkdown(initialized.content).frontmatter.updated_through, '22');
});

test('写入安全：并发小节锁回退状态变更并允许纯新增与楼层推进', async (t) => {
    const live = missingPage.replace('status: alive', 'status: alive\nlocked_sections: [已知事实, 未刊札记]');
    const draft = await buildCharacterDraft();
    const rejected = threeWayMergeFileDetailed(missingPage, live, draft, missingPath);
    assert.deepEqual(rejected, {
        content: live, changed: false, conflict: true, atomicAborted: true,
        reasons: ['section-locked'], lockedSections: ['已知事实'], hasDestructiveChange: true
    });
    const lockedVault = await setupVaultWithFiles({ [missingPath]: missingPage }, t, 12);
    const lockedQueue = makeSafetyQueue(lockedVault);
    beforeSecondHeadRead(t, lockedVault.vcs, () => saveConcurrentFiles(lockedVault, { [missingPath]: live }));
    const blockedBatch = await lockedQueue.executeSingleBatch(missingBatch);
    assert.equal(blockedBatch.queuedForReview, true);
    assert.deepEqual(blockedBatch.conflicts, [{
        relPath: missingPath, reasons: ['section-locked'], atomicAborted: true, lockedSections: ['已知事实']
    }]);
    assert.equal((await lockedVault.vcs.getActiveFiles())[missingPath], live);

    const pageLocked = live.replace('status: alive', 'status: alive\nlocked: true');
    const guarded = threeWayMergeFileDetailed(missingPage, pageLocked, draft, missingPath);
    assert.equal(guarded.content, pageLocked);
    assert.equal(guarded.atomicAborted, true);
    assert.deepEqual(guarded.reasons, ['page-locked']);

    const lockedFact = `${missingName}在鸢琉汊点亮瓷灯。`;
    const unlockedFact = `${missingName}曾在朔纺塬编织测风索。`;
    const factBatch = {
        ...missingBatch,
        customChangeset: {
            batch_id: missingBatch.customChangeset.batch_id,
            events: [
                { floor: 22, actors: [missingName], summary: lockedFact, reality: 'fact', temporal: 'present' },
                { floor: 22, actors: [missingName], summary: unlockedFact, reality: 'fact', temporal: 'flashback' }
            ]
        }
    };
    const factDraft = await buildCharacterDraft(factBatch);
    const detailed = threeWayMergeFileDetailed(missingPage, live, factDraft, missingPath);
    assert.equal(detailed.hasDestructiveChange, false);
    assert.equal(detailed.atomicAborted, false);
    assert.equal(detailed.conflict, false);
    assert.deepEqual(detailed.lockedSections, ['已知事实']);
    const assertPartial = (markdown) => {
        const { frontmatter } = parsePageMarkdown(markdown);
        assert.equal(frontmatter.status, 'alive');
        assert.equal(frontmatter.updated_through, '22');
        assert.deepEqual(frontmatter.locked_sections, ['已知事实', '未刊札记']);
        assert.equal(getSection(markdown, '已知事实'), getSection(live, '已知事实'));
        assert.ok(getSection(markdown, '过往历程').includes(unlockedFact));
    };
    assertPartial(detailed.content);

    const vault = await setupVaultWithFiles({ [missingPath]: missingPage }, t, 12);
    const queue = makeSafetyQueue(vault);
    beforeSecondHeadRead(t, vault.vcs, () => saveConcurrentFiles(vault, { [missingPath]: live }));
    const result = await queue.executeSingleBatch(factBatch);
    assert.equal(result.queuedForReview, false);
    assertPartial((await vault.vcs.getActiveFiles())[missingPath]);
});

async function buildReveal(files) {
    const pending = await mergeChangeset({
        currentFiles: files,
        changeset: revealBatch.customChangeset,
        rawRelPath: 'raw/chats/f0081-0081.md',
        rawMarkdown: '[F81] 公开说明了图册的下落。',
        floorRange: [81, 81],
        settings: {}
    });
    assert.equal(getSection(pending.nextFiles[transactionPath], '秘密'), '');
    assert.match(getSection(pending.nextFiles[transactionPath], '已知事实'), /秘密已曝光/);
    return pending.nextFiles;
}

for (const [scenario, markdown, reason] of [
    ['锁定秘密小节', lockSecret, 'section-locked'],
    ['改写秘密正文', editSecret, 'line-conflict']
]) {
    test('写入安全：秘密曝光并发' + scenario + '时整页回退且自动转待审', async (t) => {
        const baseFiles = { [transactionPath]: transactionPage };
        const liveFiles = { [transactionPath]: markdown };
        const incoming = await buildReveal(baseFiles);
        const conflict = {
            relPath: transactionPath, reasons: [reason], atomicAborted: true,
            lockedSections: reason === 'section-locked' ? ['秘密'] : []
        };
        const detailed = threeWayMergeFileDetailed(transactionPage, markdown, incoming[transactionPath], transactionPath);
        assert.deepEqual(detailed, {
            content: markdown, changed: false, conflict: true, atomicAborted: true,
            reasons: conflict.reasons, lockedSections: conflict.lockedSections, hasDestructiveChange: true
        });
        const vault = await setupVaultWithFiles(baseFiles, t);
        const queue = makeSafetyQueue(vault);
        const persisted = t.mock.fn();
        queue.setCommitPersistCallback(persisted);
        let manualHead;
        beforeSecondHeadRead(t, vault.vcs, async () => { manualHead = await saveConcurrentFiles(vault, liveFiles); });
        const batch = await queue.executeSingleBatch(revealBatch);
        assert.equal(batch.queuedForReview, true);
        assert.equal(batch.conflicted, true);
        assert.equal(batch.switchedContext, false);
        assert.equal(batch.reviewItem.parentCommitId, vault.commit.commitId);
        assert.deepEqual(batch.reviewItem.conflicts, [conflict]);
        assert.ok(batch.reviewItem.reasons.some((text) => text.includes(transactionPath) && text.includes(reason)));
        assert.equal((await vault.storage.get('jobs_reviews', 'pending_reviews_v1'))[0].id, batch.reviewItem.id);
        assert.equal((await vault.vcs.getHeadCommit()).commitId, manualHead.commitId);
        assert.equal(persisted.mock.callCount(), 0);
        assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);
        assertSecretIntact((await vault.vcs.getActiveFiles())[transactionPath], markdown);

        const kept = await commitVaultTransaction({
            vcs: vault.vcs, baseHead: vault.commit, baseFiles,
            nextFiles: incoming, onMergeConflict: 'keep-current', commitMeta: { source: 'auto' }
        });
        assert.equal(kept.committed, true);
        assert.equal(kept.conflicted, true);
        assert.deepEqual(kept.conflicts, [conflict]);
        assert.equal(kept.finalFiles[transactionPath], markdown);
        assertSecretIntact((await vault.vcs.getActiveFiles())[transactionPath], markdown);
    });
}

test('写入安全：秘密曝光与同页无关事实改写共同合入', async (t) => {
    const baseFiles = { [transactionPath]: transactionPage };
    const editedFact = '在络絮湾校准了铜丝风标';
    const live = transactionPage.replace(knownText, editedFact);
    const incoming = await buildReveal(baseFiles);
    const detailed = threeWayMergeFileDetailed(transactionPage, live, incoming[transactionPath], transactionPath);
    assert.equal(detailed.conflict, false);
    assert.equal(detailed.hasDestructiveChange, true);

    const vault = await setupVaultWithFiles(baseFiles, t);
    const queue = makeSafetyQueue(vault);
    beforeSecondHeadRead(t, vault.vcs, () => saveConcurrentFiles(vault, { [transactionPath]: live }));
    const batch = await queue.executeSingleBatch(revealBatch);
    assert.equal(batch.queuedForReview, false);
    const active = await vault.vcs.getActiveFiles();
    assert.equal(getSection(active[transactionPath], '秘密'), '');
    const known = getSection(active[transactionPath], '已知事实');
    assert.ok(known.includes(editedFact));
    assert.ok(!known.includes(knownText));
    assert.match(known, /秘密已曝光.*曙晶图/);
});

test('写入安全：纯新增遇到并发新小节锁时跳过锁定小节而不误中止整批', async (t) => {
    const baseFiles = { [transactionPath]: transactionPage };
    const lockedKnown = transactionPage.replace('## 已知事实', '## 已知事实 <!-- locked -->');
    const addedBoth = transactionPage
        .replace(knownText + '。', `${knownText}。\n- [F82] 在潮汐塔抄录了水位刻度。`)
        .replace('学习绘图。', '学习绘图。\n- [F82] 曾随商队穿过白雾礁。');
    const detailed = threeWayMergeFileDetailed(transactionPage, lockedKnown, addedBoth, transactionPath);
    assert.equal(detailed.conflict, false);
    assert.equal(detailed.atomicAborted, false);
    assert.deepEqual(detailed.lockedSections, ['已知事实']);
    assert.ok(!getSection(detailed.content, '已知事实').includes('水位刻度'));
    assert.ok(getSection(detailed.content, '过往历程').includes('白雾礁'));

    const vault = await setupVaultWithFiles(baseFiles, t);
    await saveConcurrentFiles(vault, { [transactionPath]: lockedKnown });
    const tx = await commitVaultTransaction({
        vcs: vault.vcs,
        baseHead: vault.commit,
        baseFiles,
        nextFiles: { [transactionPath]: addedBoth },
        onMergeConflict: 'abort',
        commitMeta: { source: 'auto' }
    });
    assert.equal(tx.committed, true);
    assert.equal(tx.conflicted, false);
    assert.deepEqual(tx.lockedProtectedSections, [`${transactionPath}##已知事实`]);
    const active = await vault.vcs.getActiveFiles();
    assert.ok(!getSection(active[transactionPath], '已知事实').includes('水位刻度'));
    assert.ok(getSection(active[transactionPath], '过往历程').includes('白雾礁'));
});

test('写入安全：人工审批拒绝并发锁定或改写秘密且保留待审批次', async (t) => {
    for (const [scenario, markdown, reason, duringApproval] of [
        ['审批前锁定', lockSecret, 'section-locked', false],
        ['审批前改写', editSecret, 'line-conflict', false],
        ['审批时锁定', lockSecret, 'section-locked', true],
        ['审批时改写', editSecret, 'line-conflict', true]
    ]) {
        await t.test(scenario, async (subtest) => {
            const vault = await setupVaultWithFiles({ [transactionPath]: transactionPage }, subtest);
            const queue = makeSafetyQueue(vault, 'always');
            const { reviewItem } = await queue.executeSingleBatch(revealBatch);
            assert.match(reviewItem.fileDiffs.find((diff) => diff.relPath === transactionPath).after, /秘密已曝光/);
            const liveFiles = { [transactionPath]: markdown };
            let manualHead;
            const edit = async () => { manualHead = await saveConcurrentFiles(vault, liveFiles); };
            if (duringApproval) beforeSecondHeadRead(subtest, vault.vcs, edit);
            else await edit();
            const approved = Object.fromEntries(reviewItem.fileDiffs.map((d) => [d.relPath, d.after]));
            await assert.rejects(queue.approveReview(reviewItem.id, duringApproval ? null : approved), (err) =>
                err.message.includes('审批合入冲突') && err.message.includes(transactionPath) && err.message.includes(reason));
            assert.equal((await vault.vcs.getHeadCommit()).commitId, manualHead.commitId);
            assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);
            assert.deepEqual(queue.reviews, [reviewItem]);
            assert.deepEqual(await vault.storage.get('jobs_reviews', 'pending_reviews_v1'), [reviewItem]);
        });
    }
    await t.test('落盘时再次推进 HEAD', async (subtest) => {
        const vault = await setupVaultWithFiles({ [transactionPath]: transactionPage }, subtest);
        const queue = makeSafetyQueue(vault, 'always');
        const { reviewItem } = await queue.executeSingleBatch(revealBatch);
        const liveFiles = { [transactionPath]: lockSecret };
        const createCommit = vault.vcs.createCommit.bind(vault.vcs);
        let manualHead;
        subtest.mock.method(vault.vcs, 'createCommit', async (options) => {
            manualHead = await createCommit({
                ...options, parentId: vault.commit.commitId, expectedHeadCommitId: undefined,
                filesMap: liveFiles, compiledThrough: vault.commit.compiledThrough, source: 'manual-edit'
            });
            return createCommit(options);
        });
        await assert.rejects(queue.approveReview(reviewItem.id), (err) =>
            err.message.includes(transactionPath) && err.message.includes('head-conflict'));
        assert.equal((await vault.vcs.getHeadCommit()).commitId, manualHead.commitId);
        assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);
        assert.deepEqual(queue.reviews, [reviewItem]);
    });
});

test('写入安全：回忆回写与并发锁定或改写相撞时整笔事务中止', async (t) => {
    const timelinePath = 'wiki/_meta/timeline.md';
    const timeline = '---\ntitle: 编年史\n---\n## 事件年表\n- [F73] ' + transactionCharacter + knownText;
    const baseFiles = { [transactionPath]: transactionPage, [timelinePath]: timeline };
    const sync = syncTimelineAnnotationsToCharacters(baseFiles, [
        { floor: 73, kind: 'flashback', time: '初春', sourceLine: transactionCharacter + knownText }
    ]);
    assert.equal(sync.movedFlashbacks, 1);
    assert.ok(sync.updatedFiles[EVENT_LINKS_PATH]);
    assert.equal(getSection(sync.updatedFiles[transactionPath], '已知事实'), '');
    assert.match(getSection(sync.updatedFiles[transactionPath], '过往历程'), /贝壳罗盘/);
    const nextFiles = { ...baseFiles, ...sync.updatedFiles, [timelinePath]: timeline.replace('事件年表', '过往回忆与前史补完') };
    for (const [live, reason] of [
        [transactionPage.replace('## 过往历程', '## 过往历程 <!-- locked -->'), 'section-locked'],
        [transactionPage.replace('贝壳罗盘', '藤骨透镜'), 'line-conflict']
    ]) {
        const vault = await setupVaultWithFiles(baseFiles, t);
        const liveFiles = { ...baseFiles, [transactionPath]: live };
        const head = await saveConcurrentFiles(vault, liveFiles);
        const createCommit = t.mock.method(vault.vcs, 'createCommit');
        const dispose = t.mock.fn();
        const onPersisted = t.mock.fn();
        const tx = await commitVaultTransaction({
            vcs: vault.vcs, baseHead: vault.commit, baseFiles, nextFiles, onMergeConflict: 'abort',
            commitMeta: { source: 'timeline-organize', stagingVault: { dispose } },
            afterCommit: { onPersisted }
        });
        assert.equal(tx.committed, false);
        assert.equal(tx.switchedContext, false);
        assert.equal(tx.conflicted, true);
        assert.equal(tx.rebased, true);
        assert.equal(tx.commit, null);
        assert.equal(tx.finalFiles, null);
        assert.deepEqual(tx.conflicts, [{
            relPath: transactionPath, reasons: [reason], atomicAborted: true,
            lockedSections: reason === 'section-locked' ? ['过往历程'] : []
        }]);
        assert.equal(createCommit.mock.callCount(), 0);
        assert.equal(dispose.mock.callCount(), 1);
        assert.equal(onPersisted.mock.callCount(), 0);
        assert.equal((await vault.vcs.getHeadCommit()).commitId, head.commitId);
        assert.deepEqual(await vault.vcs.getActiveFiles(), liveFiles);
    }
});

test('写入安全：待办兑现与并发手改经自动合并和人工审批后保持投影一致', async (t) => {
    const otherName = '螺纱翎';
    const otherPath = 'wiki/characters/' + otherName + '.md';
    const resolvedText = '把磁瓷扣送到絮珀港';
    const otherText = '在风箔陉搭好藤绳桥';
    const makePage = (name) => '---\ntitle: ' + name + '\ncategory: character\n---\n## 未兑现约定\n';
    const baseFiles = {
        [transactionPath]: makePage(transactionCharacter),
        [otherPath]: makePage(otherName),
        [LOOPS_LEDGER_PATH]: JSON.stringify({ version: 1, items: [] })
    };
    mutateLedgerInFiles(baseFiles, (ledger) => {
        ledger.items.push(
            { id: 'lp-safety-catch', owners: [transactionCharacter], text: resolvedText, kind: 'promise', status: 'open', createdFloor: 70 },
            { id: 'lp-safety-bridge', owners: [otherName], text: otherText, kind: 'promise', status: 'open', createdFloor: 73 }
        );
        return true;
    });
    const batch = {
        ...revealBatch,
        customChangeset: {
            ...revealBatch.customChangeset,
            entity_ops: [{ entity: transactionCharacter, category: 'character', floor: 81, op: 'resolve_promise', target: resolvedText }]
        }
    };
    for (const policy of ['auto', 'always']) {
        const vault = await setupVaultWithFiles(baseFiles, t);
        const queue = makeSafetyQueue(vault, policy);
        const liveFiles = { ...baseFiles };
        assert.equal(togglePinLoopInFiles(liveFiles, { id: 'lp-safety-bridge' }).changed, true);
        if (policy === 'auto') beforeSecondHeadRead(t, vault.vcs, () => saveConcurrentFiles(vault, liveFiles));
        const result = await queue.executeSingleBatch(batch);
        assert.equal(result.queuedForReview, policy === 'always');
        if (result.queuedForReview) {
            await saveConcurrentFiles(vault, liveFiles);
            const approved = Object.fromEntries(result.reviewItem.fileDiffs.map((d) => [d.relPath, d.after]));
            await queue.approveReview(result.reviewItem.id, approved);
            assert.deepEqual(queue.reviews, []);
        }
        const active = await vault.vcs.getActiveFiles();
        const { items } = JSON.parse(active[LOOPS_LEDGER_PATH]);
        assert.deepEqual(items.map(({ id, status, pinned }) => [id, status, pinned]), [
            ['lp-safety-catch', 'resolved', false],
            ['lp-safety-bridge', 'open', true]
        ], policy);
        assert.equal(getSection(active[transactionPath], '未兑现约定'), '');
        assert.equal(getSection(active[otherPath], '未兑现约定'), getSection(liveFiles[otherPath], '未兑现约定'));
        assert.match(getSection(active[otherPath], '未兑现约定'), /置顶.*藤绳桥|藤绳桥.*置顶/);
        const foreshadowing = active['wiki/_meta/foreshadowing.md'];
        assert.match(getSection(foreshadowing, '未回收伏笔'), /置顶.*藤绳桥/);
        assert.match(getSection(foreshadowing, '已回收伏笔'), /回收于F81.*磁瓷扣/);
    }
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

test('深度精排补位初始 topK 之外的新历史幕不抛出异常并成功注入', async (t) => {
    const files = {
        'wiki/_meta/canon.md': '---\ntitle: 设定\ncategory: _meta\n---\n\n## 世界规则\n海港小镇。',
        'wiki/_meta/state.md': '---\ntitle: 当前状态\ncategory: _meta\n---\n\n## 在场人物\n- [[沈璃]]\n- [[林舟]]',
        'wiki/characters/沈璃.md': buildLongCharacterPage('沈璃', 24),
        'wiki/characters/林舟.md': '---\ntitle: 林舟\ncategory: character\ntier: major\nupdated_through: 80\n---\n\n## 核心设定\n船坞木匠。',
        'wiki/episodes/ep-overflow.md': '---\ntitle: F0011-F0015 暗匣往事\ncategory: episode\nsummary: 沈璃将旧物锁入暗匣的秘密经过。\nupdated_through: 15\n---\n\n## 本幕摘要\n沈璃将旧物锁入暗匣的秘密经过。'
    };
    const { vaultManager, vcs } = await setupVaultWithFiles(files, t);
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const ctxText = String(body.state || body.input || '');
        const answers = {};
        for (const [qKey, qDef] of Object.entries(body.questions || {})) {
            if (qKey.startsWith('ep_')) {
                const code = qDef.instructions.match(/\[(EP\d+)\]/)?.[1];
                const line = ctxText.split('\n').find((l) => l.startsWith(`[${code}]`)) || '';
                answers[qKey] = { noul: line.includes('暗匣') ? 0.92 : 0.05 };
            } else {
                answers[qKey] = { noul: 0.1 };
            }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
    };
    const settingsStore = makeSettingsStore({
        injection: {
            topK: 1,
            recallBudget: 6000,
            maxFactsPerCharacter: 8,
            decision: { mode: 'auto', timeoutMs: 2800 }
        },
        api: {
            activeProfiles: { decision: 'dec_or' },
            profiles: [{
                id: 'dec_or',
                protocol: 'gemini_decisions',
                baseUrl: 'https://openrouter.ai/api/alpha/decisions',
                model: 'perplexity/pplx-decider-v1.3:free'
            }]
        }
    });
    const decisionRouter = new DecisionRouter({ settingsStore, fetchImpl: mockFetch });
    const pipe = new ReadPipeline({ vaultManager, vcs, settingsStore, decisionRouter });
    const msgs = [{ is_user: true, mes: '沈璃藏起来的珍贵旧物到底收在哪？' }];
    const res = await pipe.retrieveAndAssemble({ queryText: msgs[0].mes, recentMessages: msgs, allMessages: msgs });
    assert.ok(res.recallText.includes('F0011-F0015 暗匣往事'), 'topK 已满时深度精排补位的新历史幕应安全进入 recallText 而不崩溃');
});

test('统一事务提交器：活跃库已切换到另一 vaultId 时拒绝提交并抛出 VAULT_CONFLICT', async (t) => {
    const initFiles = {
        'wiki/characters/沈璃.md': '---\ntitle: 沈璃\ncategory: character\n---\n\n## 核心设定\n灯塔守望员。\n'
    };
    const { vcs, commit: baseHead } = await setupVaultWithFiles(initFiles, t);
    await vcs.createCommit({
        vaultId: 'vault_other_chat',
        chatId: 'chat_other',
        filesMap: { 'wiki/characters/陌生人.md': '---\ntitle: 陌生人\ncategory: character\n---\n\n## 核心设定\n另一聊天角色。\n' },
        floorRange: [1, 5],
        compiledThrough: 5,
        source: 'manual',
        summary: '切换到另一个记忆库'
    });
    let disposed = false;
    await assert.rejects(
        () => commitVaultTransaction({
            vcs,
            baseHead,
            baseFiles: initFiles,
            nextFiles: { ...initFiles, 'wiki/characters/沈璃.md': initFiles['wiki/characters/沈璃.md'] + '\n- [F81] 错库写入\n' },
            commitMeta: {
                vaultId: baseHead.vaultId,
                source: 'auto',
                summary: '跨库提交应被阻止',
                stagingVault: { dispose: () => { disposed = true; } }
            }
        }),
        (err) => err?.code === 'VAULT_CONFLICT'
    );
    assert.equal(disposed, true, '跨库冲突时应及时销毁暂存库');
    assert.equal((await vcs.getHeadCommit()).vaultId, 'vault_other_chat', '跨库冲突绝不得篡改当前活跃库 HEAD');
});



test('模型输出统一忽略扩展思考与尾逗号，保留字符串里的标点', () => {
    const raw = '<think_nya>{draft}</think_nya>{"items":[{"text":"原文,} 和 ,]",},],}';
    assert.deepEqual(parseJsonObjectFromLlm(raw), { items: [{ text: '原文,} 和 ,]' }] });
    assert.equal(parseJsonObjectFromLlm('{"items":[,]}'), null);
});
