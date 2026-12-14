import test from 'node:test';
import assert from 'node:assert/strict';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { ReadPipeline } from '../src/read-path/interceptor.js';
import { renderPageForInjection, selectSectionBulletsForInjection } from '../src/read-path/view-renderer.js';
import { extractExternalTimeMarkers, sanitizeRpMessageForCompile } from '../src/write-path/extractor.js';
import { mergeChangeset } from '../src/write-path/merger.js';

test('清洗前通用提取 HTML 注释与状态栏中的时间标记，排除思考链误抽', () => {
    const commentRp = [
        '<!-- TIME-start | date=2013年12月23日 | weekday=周一 | time=06:30 -->',
        '<think>他在心里回想起2008年5月1日的旧事。</think>',
        '清晨的寒风掠过石阶，他推开木门走出院子。',
        '<!-- TIME-end -->'
    ].join('\n');
    const markers = extractExternalTimeMarkers(commentRp);
    assert.deepEqual(markers, ['2013年12月23日 周一 06:30']);
    const cleaned = sanitizeRpMessageForCompile(commentRp);
    assert.match(cleaned, /^\[外部时间标记：2013年12月23日 周一 06:30\]/);
    assert.ok(!cleaned.includes('TIME-start'), '原注释标记必须被剥离');
    assert.ok(!cleaned.includes('2008年5月1日'), '思考链中的年份绝不能被误抽或保留');
    assert.ok(cleaned.includes('清晨的寒风掠过石阶'));

    const statusRp = [
        '<status>日期：第4天 星期二\n时间：09:15\n地点：南门集市\n生命：100/100</status>',
        '集市上人声鼎沸。'
    ].join('\n');
    const cleanedStatus = sanitizeRpMessageForCompile(statusRp);
    assert.match(cleanedStatus, /^\[外部时间标记：第4天 星期二 09:15\]/);
    assert.ok(!cleanedStatus.includes('100/100'), '状态栏其余数值必须被剥离');
    assert.ok(cleanedStatus.includes('集市上人声鼎沸'));
});

test('幕摘要页自动补齐批中途离场参与者的规范双链，使图谱一跳连通', async t => {
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const merged = await mergeChangeset({
        currentFiles: {},
        rawRelPath: 'raw/chats/f0041-0050.md',
        rawMarkdown: '[F42] 白舟与苏黎在青石渡交接玄铜灯。',
        floorRange: [41, 50],
        changeset: {
            batch_id: 'F0041-F0050',
            story_time: { start: '冬至·晨', end: '冬至·暮' },
            locations: ['青石渡'],
            active_cast: ['陆桥'],
            episode_summary: '白舟与苏黎在青石渡交接玄铜灯后各自离去，暮色时仅陆桥留在渡口。',
            events: [{
                floor: 42,
                reality: 'fact',
                temporal: 'present',
                actors: ['白舟', '苏黎'],
                witnesses: ['陆桥'],
                summary: '白舟与苏黎在青石渡交接玄铜灯。',
                importance: 4
            }],
            entity_ops: [],
            new_entities: [{ name: '玄铜灯', category: 'item', summary: '刻有潮汐铭文的古灯' }],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });
    const epMd = merged.nextFiles['wiki/episodes/ep-0041-0050.md'] || '';
    assert.match(epMd, /涉及角色：.*\[\[白舟\]\].*\[\[苏黎\]\]/);
    assert.match(epMd, /关联实体：.*\[\[玄铜灯\]\]/);

    for (const [relPath, md] of Object.entries(merged.nextFiles)) {
        if (relPath.startsWith('wiki/') && relPath.endsWith('.md')) vm.mainVault.upsertPage(relPath, md);
    }
    vm.mainVault.rebuildIndex();
    const epPage = vm.mainVault.getPage('ep-0041-0050');
    assert.ok(epPage.out_links.includes('白舟') && epPage.out_links.includes('苏黎'));
    assert.ok(epPage.out_links.includes('玄铜灯'));
});

test('长句与短句统一走通用召回排序，多人场景不掐死高相关历史实体与本地幕补位', async t => {
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const storage = new MemoryStorageAdapter();
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    await settingsStore.setPath('injection.topK', 4);
    const vcs = new MiniVCS(storage, vm);

    const presentCast = ['陆桥', '陆柏', '陆槐', '陆松', '陆杉'];
    const filesMap = {
        'wiki/_meta/state.md': '---\ntitle: 状态\ncategory: _meta\n---\n## 当前在场角色\n' + presentCast.map(n => `- [[${n}]]`).join('\n'),
        'wiki/characters/江枫.md': '---\ntitle: 江枫\ncategory: character\ntier: core\n---\n## 当前状态\n- 正在棋室复盘',
        'wiki/characters/白舟.md': [
            '---', 'title: 白舟', 'category: character', 'tier: major', '---',
            '## 核心设定', '- 守塔学徒',
            '## 已知事实',
            '- [F31] 潮汐钟塔坍塌当夜，江枫替白舟挡下坠落的玄铜钟摆，左肩受重创。',
            '- [F32] 白舟用潮汐秘药替江枫止血并立下守望之约。'
        ].join('\n'),
        'wiki/items/玄铜钟摆.md': '---\ntitle: 玄铜钟摆\ncategory: item\n---\n## 核心设定\n- 悬挂于潮汐钟塔顶层的巨大铜摆。',
        'wiki/episodes/ep-0021-0040.md': [
            '---', 'title: 幕摘要 F0021-F0040', 'category: episode', 'summary: 潮汐钟塔坍塌与挡下玄铜钟摆', '---',
            '## 本幕概况',
            '- 涉及角色：[[江枫]]、[[白舟]]',
            '- 关联实体：[[玄铜钟摆]]',
            '## 客观剧情摘要',
            '潮汐钟塔在暴雨中坍塌，江枫替白舟挡下坠落的玄铜钟摆，白舟随后取潮汐秘药为其救治。',
            '## 关键事件索引',
            '- [F31] 潮汐钟塔坍塌当夜，江枫替白舟挡下坠落的玄铜钟摆，左肩受重创。'
        ].join('\n')
    };
    for (const n of presentCast) {
        filesMap[`wiki/characters/${n}.md`] = `---\ntitle: ${n}\ncategory: character\ntier: major\n---\n## 当前状态\n- 正在棋室围观对弈`;
    }
    await vcs.createCommit({ vaultId: 'proc-recall', filesMap, compiledThrough: 400, activate: true });
    const pipe = new ReadPipeline({ vaultManager: vm, settingsStore, vcs });

    // 1. 超过 100 字的正常长 RP 消息提及历史事件：不依赖短句特判，同样召回关联人物与幕补位，且与人物页跨页去重
    const longRp = '棋室里的炉火渐渐暗下去，江枫端起茶杯时左肩忽然隐隐抽痛。他垂眼看着掌心的旧疤，忽然想起当年潮汐钟塔坍塌那一夜，自己在暴雨中替人挡下坠落的玄铜钟摆，后来靠潮汐秘药才捡回一条命的往事，一时陷入沉默。';
    assert.ok(longRp.length > 90);
    const hit = await pipe.retrieveAndAssemble({
        queryText: longRp,
        allMessages: [{ mes: `${presentCast.join('、')}正在棋室围观对弈。` }]
    });
    assert.ok(hit.inspection.hits.some(h => h.title === '白舟'), '强相关历史关联人物应晋升进入 topK，不被 5 名在场配角挤死');
    assert.ok(hit.inspection.hits.some(h => h.category === 'episode'), '完整模式下本地高分幕应通过统一幕补位槽入选');
    assert.equal(hit.recallText.split('潮汐钟塔坍塌当夜，江枫替白舟挡下坠落的玄铜钟摆，左肩受重创。').length, 2, '幕关键事件与人物已知事实应走统一跨页去重');

    // 2. 普通日常推进：无关历史人物与旧幕不应挤占在场角色
    const daily = await pipe.retrieveAndAssemble({
        queryText: '陆桥落下一子，棋室众人齐声喝彩。',
        allMessages: [{ mes: `${presentCast.join('、')}正在棋室围观对弈。` }]
    });
    assert.ok(!daily.inspection.hits.some(h => h.title === '白舟'), '日常推进不应误召无关旧角色');
    assert.ok(daily.inspection.hits.some(h => h.title === '陆桥'), '在场点名角色应正常召回');
});

test('人物列表小节按统一相关性精选，不靠 80 楼一刀切误杀长期核心秘密', () => {
    const relations = Array.from({ length: 15 }, (_, i) => `[[路人${i + 1}]]：普通相识（F${10 + i}）`);
    relations.splice(2, 0, '[[白舟]]：生死之交（F31）');
    const selectedRels = selectSectionBulletsForInjection(relations, {
        heading: '人际关系',
        maxItems: 8,
        userQuery: '去港口见白舟',
        focusNames: ['江枫', '白舟'],
        selfNames: ['江枫']
    });
    assert.equal(selectedRels.length, 8);
    assert.ok(selectedRels.some(x => x.includes('[[白舟]]')), '焦点人物关系必须保底保留');

    const md = [
        '---', 'title: 江枫', 'category: character', 'tier: major', '---',
        '## 认知边界',
        '- [F12] 误以为南港灯塔早已废弃',
        '- [F30] 曾建议陆桥去西岭求学',
        '- [F40] 听闻东市米价上涨',
        '- [F50] 听闻北城修路',
        '- [F60] 听闻河道结冰',
        '- [F70] 听闻商队延期',
        '- [F398] 刚确认明日启程渡海',
        '- [F399] 得知白舟已在码头等候',
        '## 秘密',
        '- [F5] 曾在旧市集丢过一把雨伞',
        '- [F45] 曾因误会短暂疏远路人甲',
        '- [F55] 藏起过一张旧船票',
        '- [F65] 曾担心冬试落榜',
        '- [F6] [置顶] 真实身份是失踪多年的前任守塔人之子',
        '- [F75] 曾私下抄录旧琴谱',
        '- [F85] 曾瞒着众人去过西市',
        '- [F399] 怀中暗藏开启钟塔暗门的铜钥'
    ].join('\n');

    const dailyView = renderPageForInjection(md, { userQuery: '今天准备出发', focusNames: ['江枫'] });
    assert.match(dailyView, /前任守塔人之子/, '显式置顶的旧秘密应保留');
    assert.doesNotMatch(dailyView, /旧市集丢过一把雨伞/, '无关首条秘密不占保留名额');
    assert.match(dailyView, /开启钟塔暗门的铜钥/, '最新秘密必须保留');
    assert.match(dailyView, /明日启程渡海/, '最新认知必须保留');
    assert.match(dailyView, /共 8 条，已按相关性精选 5 条/, '超软上限的列表小节应展示精选提示');

    const topicView = renderPageForInjection(md, { userQuery: '南港灯塔到底废弃了吗', focusNames: ['江枫'] });
    assert.match(topicView, /误以为南港灯塔早已废弃/, '提及旧认知话题时应按 IDF 相关性自动捞回');
    const secretView = renderPageForInjection(md, { userQuery: '旧市集丢过一把雨伞', focusNames: ['江枫'] });
    assert.match(secretView, /旧市集丢过一把雨伞/, '首条秘密与话题相关时仍应入选');
});
