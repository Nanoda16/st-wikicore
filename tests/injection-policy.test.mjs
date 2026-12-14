import { buildStaticRoutePrefix } from '../src/read-path/decision-router.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPageForInjection as render, assembleInjectionBlocks } from '../src/read-path/view-renderer.js';
import { buildPageEmbeddingText } from '../src/engine/embedding-index.js';
import * as loops from '../src/engine/loop-ledger.js';

const page = '---\ncategory: character\ntitle: 甲乙\nstatus: dead\n---\n';
const fact = '## 已知事实\n- [F12] 车站购票';
const details = '## 秘密\n- 暗号甲\n## 认知边界\n- 私人判断\n## 人际关系\n- 同事';

test('共存只保留身份，不将历史重新命名为状态', () => {
    const md = page + fact;
    const out = render(md, { skipHistorySections: true });
    assert.match(out, /状态:dead/);
    assert.doesNotMatch(out, /购票|近期关键状态/);
    assert.match(render(md), /车站购票/);
});

test('POV 按在场状态隔离认知，向量端不传私人小节', () => {
    const md = page + details;
    const opts = { secretMode: 'pov' };
    for (const text of [render(md, { ...opts, isPresentInScene: false }),
        buildPageEmbeddingText('wiki/characters/test.md', md, opts)]) {
        assert.doesNotMatch(text, /暗号甲|私人判断/);
        assert.match(text, /同事/);
    }
    assert.match(render(md, opts), /私人判断/);
    assert.doesNotMatch(render(md, opts), /暗号甲/);
    assert.match(render(md), /暗号甲/);
});

test('常驻块也服从 POV 和共存规则', () => {
    const result = assembleInjectionBlocks({
        canonMarkdown: details, stateMarkdown: details + '\n## 进行中事件\n旧剧情',
        injectionSettings: { secretMode: 'pov', injectEpisodeSummaries: false }
    });
    assert.match(result.pinnedText, /同事/);
    assert.doesNotMatch(result.pinnedText, /暗号甲|私人判断|旧剧情/);
});

test('区分空账本、缺失和损坏，损坏时拒绝保存重建结果', () => {
    assert.equal(loops.inspectLedger(undefined).status, 'missing');
    assert.equal(loops.inspectLedger('{"items":[]}').status, 'valid');
    for (const raw of ['{bad', '', '{}', '{"items":[null]}']) {
        assert.equal(loops.inspectLedger(raw).status, 'corrupt');
        const fallback = loops.loadOrBootstrapLedger({ [loops.LOOPS_LEDGER_PATH]: raw });
        assert.throws(() => loops.serializeLedger(fallback), /损坏/);
    }
});

test('未标注视角的自由摘要不从 POV 路由、向量或页面绕回', () => {
    const summary = '未标注的历史细节';
    const md = page.replace('status:', 'summary: ' + summary + '\nstatus:') + details;
    const opts = { secretMode: 'pov' };
    const pages = [{ title: '甲乙', category: 'character', summary }];
    assert.ok(JSON.stringify(buildStaticRoutePrefix(pages)).includes(summary));
    assert.ok(!JSON.stringify(buildStaticRoutePrefix(pages, opts)).includes(summary));
    assert.ok(!buildPageEmbeddingText('wiki/characters/test.md', md, opts).includes(summary));
    assert.ok(!render(md, opts).includes(summary));
    assert.ok(!render(md, { skipHistorySections: true }).includes(summary));
    assert.ok(render(md).includes(summary));
});
