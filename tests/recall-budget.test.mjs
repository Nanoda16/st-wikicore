import test from 'node:test';
import assert from 'node:assert/strict';
import * as view from '../src/read-path/view-renderer.js';

const md = (title, body) => '---\ncategory: character\ntitle: ' + title + '\n---\n' + body;
const fact = '## 已知事实\n- [F12] 小林今天在车站购买车票。';
const crowded = md('小林', '## 核心设定\n' + '甲'.repeat(500) + '\n' + fact);
const page = (id, body, priorityTier = 1, opts = {}) => ({
    pageId: id, category: 'character', priorityTier, page: view.preparePageForInjection(md(id, body), opts)
});
const assemble = (entries, budget, instruction = '') => view.assembleInjectionBlocks({
    recalledEntries: entries,
    injectionSettings: { recallBudget: budget, wrapperInstruction: instruction, wrapperTag: 'long_custom_archive' }
});

test('裁掉的事实不占用去重键，同一事实只保留一份', () => {
    const keys = new Set();
    const first = view.renderPageForInjection(crowded, { excludeFactKeys: keys, maxTokenBudget: 80 });
    assert.doesNotMatch(first, /车票/);
    assert.equal(keys.size, 0);
    const next = () => view.renderPageForInjection(md('同行', fact), { excludeFactKeys: keys });
    assert.match(next(), /车票/);
    assert.doesNotMatch(next(), /车票/);
});

test('同前缀不同结尾的事实不可合并', () => {
    const prefix = '相同前缀'.repeat(16);
    assert.notEqual(view.normalizeFactDedupKey(prefix + '甲'), view.normalizeFactDedupKey(prefix + '乙'));
});

test('包装、纪律、空预算及短文本边界', () => {
    for (const budget of [0, 1, 30, 80, 200, 333, 1000]) {
        const result = assemble([{ pageId: 'a', renderedText: '文😀abc'.repeat(800) }], budget, '不要误用'.repeat(14));
        assert.ok(result.recallTokens <= budget);
        assert.equal(view.estimateTokens(result.recallText), result.recallTokens);
        assert.ok(result.recallText.isWellFormed());
        if (result.recallText) assert.ok(result.recallText.endsWith('</long_custom_archive>'));
    }
});

test('页面与辅助块共同规划，透视内容与实际注入一致', () => {
    const body = '## 当前状态\n- 正在等车\n## 过往历程\n' +
        Array.from({ length: 90 }, (_, i) => '- 第' + i + '次经过站台').join('\n');
    const entries = [
        page('甲方', body), page('乙方', body, 3),
        { pageId: '__open_loops__', category: '_meta', renderedText: '### 待办\n- 明天验票' },
        { pageId: '__recent_closed_loops__', category: '_meta', renderedText: '### 已完成\n- 已取票' },
        { pageId: '__raw_evidence__', category: '_evidence', renderedText: '### 原文隔离\n- 口令是晴天' }
    ];
    const result = assemble(entries, 500, '仅作参考');
    assert.equal(result.includedEntries.length, 5);
    assert.ok(result.includedEntries[0].tokens > result.includedEntries[1].tokens);
    assert.ok(result.recallTokens <= 500);
    assert.match(result.recallText, /明天验票[\s\S]*已取票[\s\S]*口令是晴天/);
    assert.ok(result.recallText.includes(result.includedEntries.map(e => e.renderedText).join('\n\n')));
    assert.equal(assemble(entries, 500, '仅作参考').recallText, result.recallText);
});

test('跨页重复事实不会挡住唯一事实，页级预算始终有效', () => {
    const result = assemble([
        page('甲方', fact), page('乙方', '## 已知事实\n- [F1] 先去登记\n- [F12] 小林今天在车站购买车票。', 2, { maxFactsPerCharacter: 1 }),
        page('丙方', fact)
    ], 900);
    assert.equal(result.recallText.match(/车票/g)?.length, 1);
    assert.match(result.recallText, /先去登记/);
    const limited = assemble([page('甲方', '## 核心设定\n' + '甲'.repeat(500) + '\n' + fact, 1, { maxTokenBudget: 80 }),
        page('乙方', fact)], 900);
    assert.ok(limited.includedEntries[0].tokens <= 80);
    assert.match(limited.includedEntries[1].renderedText, /车票/);
});

test('短页让出份额，多名人物的超长核心设定不能挤掉其他人', () => {
    const big = '## 核心设定\n' + '正文'.repeat(2000);
    const result = assemble([page('甲方', big), page('乙方', big), page('丙方', '## 当前状态\n平安')], 480);
    assert.equal(result.includedEntries.length, 3);
    assert.ok(result.includedEntries[0].tokens > 190);
    assert.ok(result.includedEntries[1].tokens > 190);
    assert.ok(result.recallTokens <= 480);
});

test('不截断证据隔离说明，不注入失去可见楼层依据的 POV 引文', () => {
    const evidence = { pageId: '__raw_evidence__', category: '_evidence', requiredFloors: [12],
        renderedText: '### 原文隔离\n- 仅可核对的原话' };
    assert.equal(assemble([evidence], 500).recallText, '');
    assert.match(assemble([page('同行', fact), evidence], 500).recallText, /原文隔离/);
    assert.doesNotMatch(assemble([page('同行', fact), { ...evidence, renderedText: '原文隔离'.repeat(500) }], 200).recallText, /原文隔离/);
});

test('预算边界扫描不超限，不泄露内部候选，不拆分非事实警示', () => {
    const entries = [
        page('甲方', fact + '\n## 非事实记录\n- 夜间梦境'),
        page('乙方', fact + '\n## 秘密\n- 私人线索'),
        { pageId: 'extra', category: '_meta', renderedText: '### 约定\n- 明晨相见' }
    ];
    for (let n = 0; n < 500; n++) {
        const r = assemble(entries, n, '遵守认知边界');
        assert.ok(r.recallTokens <= n);
        assert.ok((r.recallText.match(/购买车票/g) || []).length <= 1);
        if (r.recallText.includes('夜间梦境')) assert.match(r.recallText, /非客观事实/);
        if (r.recallText.includes('私人线索')) assert.match(r.recallText, /叙事层机密/);
        for (const hit of r.includedEntries) {
            assert.equal(hit.tokens, view.estimateTokens(hit.renderedText));
            assert.equal(hit.page, undefined);
        }
    }
});

test('低预算多页不设固定下限，短页交还剩余份额，盘点焦点增权', async () => {
    const { allocateShares } = await import('../src/read-path/recall-budget.js');
    const shares = allocateShares([{ weight: 2, need: 10 }, { weight: 2, need: 500 }, { weight: 1, need: 500 }], 160);
    assert.deepEqual(shares, [10, 100, 50]);
    const body = '## 过往历程\n' + Array.from({ length: 180 }, (_, i) => '- 第' + i + '次会面记录').join('\n');
    const entries = Array.from({ length: 4 }, (_, i) => page('人物' + i, body));
    entries[0].retroFocus = true;
    const r = assemble(entries, 1000);
    assert.equal(r.includedEntries.length, 4);
    assert.ok(r.recallTokens <= 1000);
    assert.ok(r.includedEntries[0].tokens > r.includedEntries[1].tokens);
    const roomy = assemble(entries, 64000);
    for (const hit of roomy.includedEntries) assert.ok(hit.tokens <= hit.configuredCharBudget);
});

test('待办按完整条目消费预算，短条仍可入选', () => {
    const entry = { pageId: '__open_loops__', category: '_meta', header: '### 未了之事',
        lines: ['- 暂时无法容纳'.repeat(200), '- 明早出发'] };
    const r = assemble([entry], 120);
    assert.match(r.recallText, /未了之事\n- 明早出发/);
    assert.doesNotMatch(r.recallText, /无法容纳/);
    assert.equal(r.includedEntries[0].trimmedBy, 'smart_prune');
});
