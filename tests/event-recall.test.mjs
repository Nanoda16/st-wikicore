import test from 'node:test';
import assert from 'node:assert/strict';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { ReadPipeline } from '../src/read-path/interceptor.js';
import { mergeChangeset } from '../src/write-path/merger.js';
import { renderPageForInjection } from '../src/read-path/view-renderer.js';

const person = (name, text, extra = '') =>
    '---\ntitle: ' + name + '\ncategory: character\n' + extra + '\n---\n' + text;
const notes = '## 人际关系\n- [[白舟]]：同行\n- [[陆桥]]：邻居\n' +
    '## 认知边界\n- [F5] 建议去西港报到\n- [F399] 刚拿到船票\n' +
    '## 秘密\n- [F6] 旧日担忧\n- [F398] 新的安排\n' +
    '## 过往历程\n- [已被F230取代] [F8] 原先住在北岸';
const incident = '[F31] 江枫被铜钟震倒，替阿舟挡住落石。';

test('短事件描述优先于无关近楼，同条事件的别名能找到未点名人物', async t => {
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const storage = new MemoryStorageAdapter();
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    const vcs = new MiniVCS(storage, vm);
    const cast = ['陆桥','陆柏','陆槐','陆松','陆杉'];
    const filesMap = {
        'wiki/_meta/state.md': '## 当前在场角色\n' + cast.map(n => '- [[' + n + ']]').join('\n'),
        'wiki/characters/江枫.md': person('江枫', notes + '\n## 已知事实\n- [F399] 正在打球'),
        'wiki/characters/白舟.md': person('白舟', '## 已知事实\n- ' + incident, 'aliases: [阿舟]'),
        'wiki/items/铜钟.md': '---\ntitle: 铜钟\ncategory: item\n---\n## 状态\n- 已搬走',
        'wiki/episodes/ep-0021-0040.md': '---\ntitle: 旧事\ncategory: episode\nsummary: 整幕开头正在打球\n---\n## 客观剧情摘要\n铜钟忽然轰鸣。陆松独自打球。\n## 关键事件索引\n- ' + incident + '\n- [F32] 江枫带阿舟与陆松离开铜钟。\n- [F35] 陆松独自打球'
    };
    for (const n of cast) filesMap['wiki/characters/' + n + '.md'] = person(n, '## 当前状态\n正在打球');
    await vcs.createCommit({ vaultId: 'event-test', filesMap, compiledThrough: 400, activate: true });
    const pipe = new ReadPipeline({ vaultManager: vm, settingsStore, vcs });
    const run = queryText => pipe.retrieveAndAssemble({ queryText, allMessages: [{ mes: cast.join('、') + '正在打球' }] });
    await settingsStore.setPath('injection.topK', 3);
    const hit = await run('江枫被铜钟砸倒');
    assert.ok(hit.inspection.hits.some(h => h.title === '白舟'));
    assert.ok(!hit.inspection.hits.some(h => h.title === '陆松'), '仅在场或在事件中出现一次的配角不得挤掉贯穿多条事件的角色');
    assert.ok(hit.inspection.hits.some(h => h.category === 'episode'));
    assert.equal(hit.recallText.split('替阿舟挡住落石').length, 2);
    assert.doesNotMatch(hit.recallText, /正在打球|陆松独自|旧日担忧|邻居|原先住在/);
    assert.match(hit.recallText, /同行/);
    assert.match(hit.recallText, /铜钟忽然轰鸣/);
    assert.ok(hit.inspection.hits.some(h => h.reasons.some(x => x.includes('F31'))));
    const short = await run('铜钟砸倒');
    assert.match(short.recallText, /挡住落石/);
    assert.ok(short.inspection.hits.some(h => h.title === '白舟'));
    const objectOnly = await run('铜钟');
    assert.match(objectOnly.recallText, /正在打球/);
    const question = await run('江枫和谁一起挡住落石');
    assert.match(question.recallText, /替阿舟挡住落石/);
    const normal = await run('接着打球');
    assert.match(normal.recallText, /正在打球/);
    await settingsStore.setPath('injection.injectEpisodeSummaries', false);
    const coexist = await run('江枫被铜钟砸倒');
    assert.doesNotMatch(coexist.recallText, /挡住落石/);
    assert.ok(!coexist.inspection.hits.some(h => h.category === 'episode'));
});

test('旧认知、秘密和已取代事实不默认作为现状，专项查询仍能核对旧记录', () => {
    const md = person('江枫', notes);
    const render = (userQuery, extra = {}) => renderPageForInjection(md, { currentFloor: 400, userQuery, ...extra });
    const daily = render('今天出发');
    assert.doesNotMatch(daily, /西港报到|旧日担忧|已被F230取代/);
    assert.match(daily, /刚拿到船票/);
    assert.match(daily, /新的安排/);
    assert.match(render('以前西港报到怎么回事'), /西港报到/);
    assert.match(render('以前的旧日担忧'), /旧日担忧/);
    assert.doesNotMatch(render('以前的旧日担忧', { secretMode: 'pov' }), /旧日担忧/);
});

test('客观共同事件写入双方人物页，批末在场名单不会产生知情记录', async () => {
    const summary = '白舟与苏黎在冬至一同乘渡船并交换礼物。';
    const rawRelPath = 'raw/chats/f0021-0040.md';
    const result = await mergeChangeset({
        currentFiles: {}, rawRelPath, floorRange: [21, 40],
        rawMarkdown: '[F31] ' + summary,
        changeset: {
            batch_id: 'F0021-F0040', story_time: {}, locations: [],
            active_cast: ['旁白角色'], episode_summary: summary,
            events: [{ floor: 31, reality: 'fact', temporal: 'present',
                actors: ['白舟', '苏黎'], witnesses: [], summary, importance: 4 }],
            entity_ops: [], new_entities: [], foreshadowing_ops: [], conflicts: []
        },
        settings: {}
    });
    for (const name of ['白舟', '苏黎']) {
        const page = result.nextFiles['wiki/characters/' + name + '.md'];
        assert.ok(page.includes(summary));
        assert.match(page, /cite:raw\/chats\/f0021-0040\.md#F0031/);
    }
    assert.ok(!result.nextFiles['wiki/characters/旁白角色.md']?.includes(summary));
});
