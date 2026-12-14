import test from 'node:test';
import assert from 'node:assert/strict';
import {
    EVENT_LINKS_PATH, computeEventFingerprint, findEventLinkByTimelineLine, inspectEventLinks, stripLeadingEntityName
} from '../src/engine/event-links.js';
import { parsePageMarkdown, parseSectionBullets } from '../src/engine/markdown-ast.js';
import { syncTimelineAnnotationsToCharacters } from '../src/write-path/arc-compiler.js';
import { buildEntityBriefTable, parseAndValidateChangeset } from '../src/write-path/extractor.js';
import { threeWayMergeFile } from '../src/write-path/job-queue.js';
import {
    findBestMatchingBulletIndex, mergeChangeset, mergeEntityPages, purgeFloorRangeFromFiles, renameEntityPage, revealSecretInPage
} from '../src/write-path/merger.js';
import { renderPageForInjection } from '../src/read-path/view-renderer.js';

test('写入安全：时间线仅剥离句首主语并保留句中的人物名称', () => {
    const relPath = 'wiki/characters/小林.md';
    const body = '小林答应帮助白舟';
    const files = { [relPath]: '---\ntitle: 小林\ncategory: character\n---\n## 已知事实\n- [F12] ' + body };
    const event = {
        id: 'evt_0012_fictional_promise', floor: 12, summary: body,
        fingerprint: computeEventFingerprint(body), actors: ['小林'], witnesses: ['白舟'],
        targets: [{ relPath, fingerprint: computeEventFingerprint(body) }]
    };
    const index = { events: [event] };
    assert.equal(stripLeadingEntityName('  「小林澜：小林答应帮助白舟', ['小林', '小林澜']), '小林答应帮助白舟');
    assert.equal(stripLeadingEntityName('林中漫步遇到旧友', ['林']), '林中漫步遇到旧友');
    for (const [line, matches] of [
        [body, true],
        ['答应帮助白舟', true],
        ['小林，答应帮助白舟', true],
        ['答应小林帮助白舟', false],
        ['白舟答应帮助白舟', false],
        ['小林答应帮助', false]
    ]) {
        assert.equal(findEventLinkByTimelineLine(index, 12, '[F12] ' + line)?.id, matches ? event.id : undefined);
        for (const pages of [files, { ...files, [EVENT_LINKS_PATH]: JSON.stringify(index) }]) {
            const result = syncTimelineAnnotationsToCharacters(pages, [
                { floor: 12, kind: 'flashback', time: '初晴', sourceLine: '[F12] ' + line }
            ]);
            assert.equal(result.movedFlashbacks, Number(matches), line);
            if (matches) assert.match(result.updatedFiles[relPath], /过往历程[\s\S]*小林答应帮助白舟/);
            else assert.deepEqual(result.updatedFiles, {});
        }
    }
    const samePredicate = { ...event, id: 'evt_0012_fictional_other', summary: '纱屿芜答应帮助白舟',
        fingerprint: computeEventFingerprint('纱屿芜答应帮助白舟'), actors: ['纱屿芜'] };
    assert.equal(findEventLinkByTimelineLine({ events: [event, samePredicate] }, 12, '答应帮助白舟'), null);
});

test('正向回归（原 known-defects）：同楼层无关回忆与平行视角绝不误移或误标现实事实', () => {
    const md = '---\ncategory: character\ntitle: 小林\n---\n## 已知事实\n- [F12] 小林今天在车站购买车票。';
    const files = { 'wiki/characters/小林.md': md };

    const resFb = syncTimelineAnnotationsToCharacters(files, [
        { floor: 12, kind: 'flashback', time: '童年', sourceLine: '[F12] 小林今天回忆起童年游泳。' }
    ]);
    assert.equal(resFb.movedFlashbacks, 0, '同楼层不同事件绝不可误移入过往历程');
    assert.equal(resFb.updatedCharacters, 0);

    const resPar = syncTimelineAnnotationsToCharacters(files, [
        { floor: 12, kind: 'event', parallel: true, time: '清晨', sourceLine: '[F12] 另一人在公园散步。' }
    ]);
    assert.equal(resPar.taggedFacts, 0, '同楼层无关平行事件绝不可误贴同步视角标签');
    assert.equal(resPar.updatedCharacters, 0);
});

test('新事件生成稳定 ID、支持重试复用、按 ID 精确回写并保护手改冲突与损坏索引', async () => {
    const changeset = {
        batch_id: 'F0011-F0015',
        story_time: { start: '第2天·午', end: '第2天·夜' },
        locations: ['北站'],
        active_cast: ['小林'],
        episode_summary: '小林在北站购票并与白舟分头行动。',
        events: [
            { floor: 12, reality: 'fact', temporal: 'present', actors: ['小林'], witnesses: [], summary: '小林在北站购买前往南港的车票。', importance: 4 },
            { floor: 12, reality: 'fact', temporal: 'present', actors: ['小林'], witnesses: [], summary: '小林想起五年前雪夜遗失怀表。', importance: 3 }
        ],
        entity_ops: [],
        new_entities: [],
        foreshadowing_ops: [],
        conflicts: []
    };
    const r1 = await mergeChangeset({
        currentFiles: {},
        rawRelPath: 'raw/chats/f0011-0015.md',
        rawMarkdown: '[F12] 原文',
        floorRange: [11, 15],
        changeset,
        settings: {}
    });
    const check1 = inspectEventLinks(r1.nextFiles[EVENT_LINKS_PATH]);
    assert.equal(check1.status, 'valid');
    assert.equal(check1.index.events.length, 2);
    const idTicket = check1.index.events.find((e) => e.summary.includes('车票'))?.id;
    const idWatch = check1.index.events.find((e) => e.summary.includes('怀表'))?.id;
    assert.ok(idTicket && idWatch && idTicket !== idWatch);

    // 幂等重试：同一事件复用同一 ID，不重复建档
    const rRetry = await mergeChangeset({
        currentFiles: r1.nextFiles,
        rawRelPath: 'raw/chats/f0011-0015.md',
        rawMarkdown: '[F12] 原文',
        floorRange: [11, 15],
        changeset,
        settings: {}
    });
    const checkRetry = inspectEventLinks(rRetry.nextFiles[EVENT_LINKS_PATH]);
    assert.equal(checkRetry.index.events.length, 2);
    assert.equal(checkRetry.index.events.find((e) => e.summary.includes('车票'))?.id, idTicket);

    // 通过事件 ID 精准把“遗失怀表”移入过往历程，同楼层“买车票”纹丝不动
    const sync1 = syncTimelineAnnotationsToCharacters(r1.nextFiles, [
        { floor: 12, kind: 'flashback', time: '五年前', eventId: idWatch, sourceLine: '[F12] 小林想起五年前雪夜遗失怀表。' },
        { floor: 12, kind: 'event', parallel: true, time: '第2天·午', eventId: idTicket, sourceLine: '[F12] 小林在北站购买前往南港的车票。' }
    ]);
    assert.equal(sync1.movedFlashbacks, 1);
    assert.equal(sync1.taggedFacts, 1);
    const updatedChar = sync1.updatedFiles['wiki/characters/小林.md'];
    const knownPart = (updatedChar.split('## 已知事实')[1] || '').split('## 过往历程')[0] || '';
    const histPart = updatedChar.split('## 过往历程')[1] || '';
    assert.match(knownPart, /\[同步视角·第2天·午\] 小林在北站购买前往南港的车票/);
    assert.ok(!knownPart.includes('怀表'));
    assert.match(histPart, /\[过往回忆·五年前\] 小林想起五年前雪夜遗失怀表/);

    // 重复执行梳理：零额外修改
    const afterSyncFiles = { ...r1.nextFiles, ...sync1.updatedFiles };
    const syncAgain = syncTimelineAnnotationsToCharacters(afterSyncFiles, [
        { floor: 12, kind: 'flashback', time: '五年前', eventId: idWatch, sourceLine: '[F12] 小林想起五年前雪夜遗失怀表。' },
        { floor: 12, kind: 'event', parallel: true, time: '第2天·午', eventId: idTicket, sourceLine: '[F12] 小林在北站购买前往南港的车票。' }
    ]);
    assert.equal(syncAgain.updatedCharacters, 0);

    // 手改仍保留大部分正文，同楼层还有另一条事实。
    const charPath = 'wiki/characters/小林.md';
    const originalFact = '小林在北站购买前往南港的车票。';
    const editedFact = '小林在北站购买前往东港的车票。';
    const manualFiles = {
        ...r1.nextFiles,
        [charPath]: r1.nextFiles[charPath].replace(originalFact, editedFact)
    };
    const flashback = { floor: 12, kind: 'flashback', time: '五年前', sourceLine: `[F12] ${originalFact}` };
    const conflictFixtures = [
        { files: manualFiles, annotation: flashback },
        // 即使旧档去人名规则可精确命中，也应服从现有索引的指纹冲突。
        { files: { ...manualFiles, [charPath]: r1.nextFiles[charPath].replace(originalFact, originalFact.slice(2)) },
            annotation: { ...flashback, kind: 'event', parallel: true } }
    ];
    for (const { files, annotation } of conflictFixtures) {
        const sync = syncTimelineAnnotationsToCharacters(files, [{ ...annotation, eventId: idTicket }]);
        assert.equal(sync.skippedConflict, 1);
        assert.equal(sync.movedFlashbacks, 0);
        assert.equal(sync.taggedFacts, 0);
        assert.deepEqual(sync.updatedFiles, {});
    }

    const legacyFiles = { [charPath]: manualFiles[charPath] };
    const legacyPartial = syncTimelineAnnotationsToCharacters(legacyFiles, [flashback]);
    assert.equal(legacyPartial.movedFlashbacks, 0);
    assert.equal(legacyPartial.skippedAmbiguous, 1);
    assert.deepEqual(legacyPartial.updatedFiles, {});

    const timeOnly = syncTimelineAnnotationsToCharacters(legacyFiles, [{ floor: 12, kind: 'event', time: '正午' }]);
    assert.equal(timeOnly.taggedFacts, 0, '楼层和时间不足以确认旧档事实的正文');

    const legacyExact = syncTimelineAnnotationsToCharacters(legacyFiles, [
        { ...flashback, sourceLine: `[F12] ${editedFact.slice(2)}` }
    ]);
    assert.equal(legacyExact.movedFlashbacks, 1, '去人名后同楼层唯一一致的旧档仍可回写');

    // 损坏索引保护：损坏的 event-links.json 绝不被静默覆盖，仍能走保守旧档匹配
    const corruptFiles = { ...r1.nextFiles, [EVENT_LINKS_PATH]: '{broken json' };
    const corruptSync = syncTimelineAnnotationsToCharacters(corruptFiles, [
        { floor: 12, kind: 'flashback', time: '五年前', sourceLine: '[F12] 小林想起五年前雪夜遗失怀表。' }
    ]);
    assert.equal(corruptSync.movedFlashbacks, 1);
    assert.equal(corruptSync.updatedFiles[EVENT_LINKS_PATH], undefined, '损坏的事件索引绝不得被空对象覆盖');
});

test('收紧 supersede_fact 杜绝模糊词批量误伤，同时支持精准关键词与事件 ID 单条取代', async () => {
    const baseFiles = {
        'wiki/characters/林雪.md': [
            '---', 'title: 林雪', 'category: character', '---',
            '## 已知事实',
            '- [F10] 林雪在剑阁参加春季剑术对局惜败。 cite:raw/chats/f0001-0020.md#F0010',
            '- [F25] 林雪在东城参加秋季剑术对局获胜。 cite:raw/chats/f0021-0040.md#F0025',
            '- [F40] 林雪在南山比武左臂受重伤骨折无法握剑。 cite:raw/chats/f0021-0040.md#F0040',
            '- [F60] 林雪在西湖观摩剑术对局总结新招。 cite:raw/chats/f0041-0060.md#F0060'
        ].join('\n')
    };

    // 1. 宽泛模糊词“对局”或“剑术”不得批量扫射整页
    const fuzzyRes = await mergeChangeset({
        currentFiles: baseFiles,
        rawRelPath: 'raw/chats/f0081-0090.md',
        rawMarkdown: '[F85] 原文',
        floorRange: [81, 90],
        changeset: {
            batch_id: 'F0081-F0090',
            story_time: {},
            locations: [],
            active_cast: ['林雪'],
            episode_summary: '日常训练。',
            events: [],
            entity_ops: [{ entity: '林雪', category: 'character', op: 'supersede_fact', value: '剑术', floor: 85 }],
            new_entities: [],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });
    const afterFuzzy = fuzzyRes.nextFiles['wiki/characters/林雪.md'];
    assert.ok(!afterFuzzy.includes('[已被F85取代]'), '过短泛词绝不可批量误取代多条历史事实');

    // 2. 精准关键词只取代目标 1 条
    const exactRes = await mergeChangeset({
        currentFiles: baseFiles,
        rawRelPath: 'raw/chats/f0081-0090.md',
        rawMarkdown: '[F85] 林雪左臂伤势痊愈',
        floorRange: [81, 90],
        changeset: {
            batch_id: 'F0081-F0090',
            story_time: {},
            locations: [],
            active_cast: ['林雪'],
            episode_summary: '林雪左臂彻底痊愈。',
            events: [],
            entity_ops: [{ entity: '林雪', category: 'character', op: 'supersede_fact', value: '左臂受重伤骨折无法握剑', floor: 85 }],
            new_entities: [],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });
    const afterExact = exactRes.nextFiles['wiki/characters/林雪.md'];
    assert.equal(afterExact.split('[已被F85取代]').length - 1, 1, '单条指令仅应取代 1 条目标事实');
    assert.ok(afterExact.includes('[已被F85取代] [F40] 林雪在南山比武左臂受重伤骨折无法握剑'));
    assert.ok(afterExact.includes('春季剑术对局惜败') && afterExact.includes('秋季剑术对局获胜'));
});

test('认知边界更新/核销与秘密演变/消解生命周期闭环，区间重编保护不被回滚', async () => {
    // 校验解析器兼容新 op 及其别名
    const parsed = parseAndValidateChangeset(JSON.stringify({
        batch_id: 'F0101-F0110',
        events: [],
        entity_ops: [
            { entity: '林雪', op: 'correct_hearsay', target: '二段', value: '已晋升三段', floor: 105 },
            { entity: '林雪', op: 'expire_hearsay', target: '建议拜师', floor: 106 },
            { entity: '林雪', op: 'update_secret', target: '冷战心结', value: '虽已和好仍暗中防备幕后主使', floor: 107 },
            { entity: '林雪', op: 'dissolve_secret', target: '藏起旧信', floor: 108 }
        ]
    }), 'F0101-F0110');
    assert.deepEqual(parsed.entity_ops.map((x) => x.op), ['update_hearsay', 'retire_hearsay', 'evolve_secret', 'retire_secret']);

    const initFiles = {
        'wiki/characters/林雪.md': [
            '---', 'title: 林雪', 'category: character', '---',
            '## 认知边界',
            '- [F20][转述自:路人] 听说对方目前是二段棋手。',
            '- [F30][转述自:长老] 建议拜师青云门长老。',
            '- [F50][转述自:白舟] 城南书院将在秋分开放。',
            '## 秘密',
            '- [F15] 与师兄仍有冷战心结未曾言明。',
            '- [F25] 私下藏起旧信不敢交出。'
        ].join('\n')
    };

    // 验证实体简表会向副模型展示本批提及角色的当前认知，便于触发更新/核销
    const mockVm = { mainVault: { listPages: () => [{ title: '林雪', category: 'character', rel_path: 'wiki/characters/林雪.md', aliases: [] }] } };
    const brief = buildEntityBriefTable(mockVm, 20, initFiles, { rawBatchText: '林雪今日晋升三段' });
    assert.ok(brief.includes('当前认知：') && brief.includes('二段棋手'));

    const res = await mergeChangeset({
        currentFiles: initFiles,
        rawRelPath: 'raw/chats/f0101-0110.md',
        rawMarkdown: '原文',
        floorRange: [101, 110],
        changeset: {
            batch_id: 'F0101-F0110',
            story_time: {},
            locations: [],
            active_cast: ['林雪'],
            episode_summary: '认知与心事更新。',
            events: [],
            entity_ops: [
                { entity: '林雪', category: 'character', op: 'update_hearsay', target: '目前是二段棋手', value: '对方已经晋升三段棋手。', floor: 105 },
                { entity: '林雪', category: 'character', op: 'retire_hearsay', target: '建议拜师青云门长老', floor: 106 },
                { entity: '林雪', category: 'character', op: 'evolve_secret', target: '与师兄仍有冷战心结', value: '虽与师兄和好但仍暗中追查幕后主使。', floor: 107 },
                { entity: '林雪', category: 'character', op: 'retire_secret', target: '私下藏起旧信不敢交出', floor: 108 }
            ],
            new_entities: [],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });

    const md = res.nextFiles['wiki/characters/林雪.md'];
    assert.ok(!md.includes('目前是二段棋手') && md.includes('[F105] 对方已经晋升三段棋手'), '旧认知应被原地替换');
    assert.ok(!md.includes('建议拜师青云门长老'), '已核销过时认知应被移除');
    assert.ok(md.includes('城南书院将在秋分开放'), '无关认知应完好保留');
    assert.ok(!md.includes('与师兄仍有冷战心结') && md.includes('虽与师兄和好但仍暗中追查幕后主使'), '演变中的秘密应原地替换');
    assert.ok(md.includes('[已消解·F108] [F25] 私下藏起旧信不敢交出'), '自行消解的秘密应归档至过往历程');

    // 读路径自动跳过 [已消解·F108] 记录，不再作为有效现状注入
    const rendered = renderPageForInjection(md, { userQuery: '今日动身' });
    assert.ok(!rendered.includes('私下藏起旧信'), '已消解秘密归档后不得作为当前现状注入');
    assert.ok(rendered.includes('虽与师兄和好但仍暗中追查幕后主使'));

    // 区间重编保护：不执行状态类认知/秘密回滚
    const recompileRes = await mergeChangeset({
        currentFiles: res.nextFiles,
        rawRelPath: 'raw/chats/f0021-0030.md',
        rawMarkdown: '重编',
        floorRange: [21, 30],
        recompileRange: true,
        changeset: {
            batch_id: 'F0021-F0030',
            story_time: {},
            locations: [],
            active_cast: ['林雪'],
            episode_summary: '重编测试。',
            events: [],
            entity_ops: [
                { entity: '林雪', category: 'character', op: 'retire_secret', target: '暗中追查幕后主使', floor: 25 }
            ],
            new_entities: [],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });
    assert.ok(recompileRes.nextFiles['wiki/characters/林雪.md'].includes('暗中追查幕后主使'), '区间重编不得误触最新秘密状态');
});

test('秘密生命周期遇到高分并列保留原样，调换顺序也不会泄露到严格 POV', async () => {
    const relPath = 'wiki/characters/雾棠.md';
    const secrets = [
        '[F10] 雾棠把苍蓝密约的签名藏在蜡像底座。',
        '[F20] 雾棠把苍蓝密约的副本缝进渡鸦布偶。'
    ];
    const runLifecycle = async (bullets, op, target) => {
        const md = [
            '---', 'title: 雾棠', 'category: character', '---',
            '## 已知事实', '- [F8] 雾棠在集市买了一盏灯。',
            '## 秘密', ...bullets.map((b) => '- ' + b)
        ].join('\n');
        return await mergeChangeset({
            currentFiles: { [relPath]: md },
            rawRelPath: 'raw/chats/f0021-0030.md',
            rawMarkdown: '[F25] 集市打烊。',
            floorRange: [21, 30],
            changeset: {
                batch_id: 'F0021-F0030',
                events: [],
                entity_ops: [{
                    entity: '雾棠', category: 'character', op, target,
                    value: op === 'evolve_secret' ? '雾棠决定把证物带走。' : target,
                    floor: 25
                }]
            },
            settings: {}
        });
    };

    for (const op of ['evolve_secret', 'retire_secret', 'reveal_secret']) {
        const outcomes = [];
        for (const order of [secrets, [...secrets].reverse()]) {
            const result = await runLifecycle(order, op, '苍蓝密约');
            const md = result.nextFiles[relPath];
            const page = parsePageMarkdown(md);
            const secretSec = page.sections.find((sec) => sec.heading === '秘密');
            assert.deepEqual(parseSectionBullets(secretSec.content), order);
            assert.ok(!result.changeLog.some((entry) => entry.type === op));
            assert.doesNotMatch(md, /秘密已曝光|已消解|决定把证物带走/);
            const view = renderPageForInjection(md, { secretMode: 'pov', isPresentInScene: true, userQuery: '苍蓝密约' });
            assert.match(view, /在集市买了一盏灯/);
            assert.doesNotMatch(view, /蜡像底座|渡鸦布偶/);
            outcomes.push(view);
        }
        assert.equal(outcomes[0], outcomes[1]);
    }

    const uniqueReveal = await runLifecycle(secrets, 'reveal_secret', '苍蓝密约的签名藏在蜡像底座');
    const view = renderPageForInjection(uniqueReveal.nextFiles[relPath], { secretMode: 'pov', isPresentInScene: true });
    assert.match(view, /秘密已曝光.*蜡像底座/);
    assert.doesNotMatch(view, /渡鸦布偶/);
});

const safetyCharacter = '砚禾';
const safetyPath = `wiki/characters/${safetyCharacter}.md`;
const safetyFact = '[F8] 砚禾在集市买了一盏灯。';
const safetySecret = '[F10] 私下保管北站仓库钥匙。 cite:raw/chats/f0001-0010.md#F0010';

function makeSafetyPage({ lockedSection, pageLocked = false, secret = safetySecret } = {}) {
    const heading = (name) => `## ${name}${name === lockedSection ? ' <!-- locked -->' : ''}`;
    return [
        '---', `title: ${safetyCharacter}`, 'category: character', ...(pageLocked ? ['locked: true'] : []), '---',
        heading('已知事实'), `- ${safetyFact}`,
        heading('秘密'), `- ${secret}`,
        heading('过往历程'), '- [F4] 从南港返乡。'
    ].join('\n');
}

function runSafetyOperation(md, op, target, fields = {}) {
    return mergeChangeset({
        currentFiles: { [safetyPath]: md },
        rawRelPath: 'raw/chats/f0021-0030.md',
        rawMarkdown: '[F25] 市集闭门。',
        floorRange: [21, 30],
        changeset: {
            batch_id: 'F0021-F0030',
            entity_ops: [{ entity: safetyCharacter, category: 'character', floor: 25, op, target, ...fields }]
        },
        settings: {}
    });
}

test('写入安全：秘密生命周期仅采用确定匹配并保持严格 POV 隔离', async () => {
    const fixtures = [
        { old: safetySecret, similar: '私下保管东站仓库钥匙', exact: '北站仓库钥匙' },
        { old: '[F10] 隐瞒红塔仪器遗失始末。', similar: '隐瞒白塔仪器遗失始末', exact: '红塔仪器遗失' }
    ];
    for (const { old, similar, exact } of fixtures) {
        const md = makeSafetyPage({ secret: old });
        assert.equal(findBestMatchingBulletIndex([old], similar), 0, '夹具应通过默认模糊匹配');
        assert.equal(findBestMatchingBulletIndex([old], similar, { allowFuzzy: false }), -1);

        for (const op of ['reveal_secret', 'evolve_secret', 'retire_secret']) {
            const fields = op === 'evolve_secret' ? { value: '决定把证物交给信使。' } : {};
            const refused = await runSafetyOperation(md, op, similar, fields);
            const refusedMd = refused.nextFiles[safetyPath];
            assert.deepEqual(parsePageMarkdown(refusedMd).sections, parsePageMarkdown(md).sections, op);
            assert.ok(!refused.changeLog.some((entry) => entry.type === op), op);
            const view = renderPageForInjection(refusedMd, { secretMode: 'pov', isPresentInScene: true, userQuery: exact });
            assert.match(view, /在集市买了一盏灯/);
            assert.ok(!view.includes(exact), op);

            const accepted = await runSafetyOperation(md, op, exact, fields);
            assert.ok(accepted.changeLog.some((entry) => entry.type === op), op);
            const sections = parsePageMarkdown(accepted.nextFiles[safetyPath]).sections;
            assert.ok(!sections.find((sec) => sec.heading === '秘密').content.includes(exact), op);
            if (op === 'reveal_secret') {
                const exposed = renderPageForInjection(accepted.nextFiles[safetyPath], { secretMode: 'pov', isPresentInScene: true });
                assert.ok(exposed.includes('[秘密已曝光]') && exposed.includes(exact));
            } else if (op === 'retire_secret') {
                assert.ok(sections.find((sec) => sec.heading === '过往历程').content.includes(exact));
            } else {
                assert.match(sections.find((sec) => sec.heading === '秘密').content, /交给信使/);
            }
        }
    }

    const eventId = 'evt_0010_key';
    const eventIndex = { events: [{ id: eventId, targets: [{ relPath: safetyPath, fingerprint: computeEventFingerprint(safetySecret) }] }] };
    const page = parsePageMarkdown(makeSafetyPage());
    assert.equal(revealSecretInPage(page, { eventId, eventIndex, relPath: safetyPath }).revealedCount, 1);
});

test('写入安全：跨小节转换遇到任一锁时保留来源和目标', async () => {
    for (const [op, target, source, destination] of [
        ['reveal_secret', '北站仓库钥匙', '秘密', '已知事实'],
        ['retire_secret', '北站仓库钥匙', '秘密', '过往历程'],
        ['supersede_fact', '集市买了一盏灯', '已知事实', '过往历程']
    ]) {
        for (const lockedSection of [source, destination, null]) {
            const md = makeSafetyPage({ lockedSection, pageLocked: lockedSection === null });
            const result = await runSafetyOperation(md, op, target);
            assert.deepEqual(parsePageMarkdown(result.nextFiles[safetyPath]).sections, parsePageMarkdown(md).sections);
            assert.ok(!result.changeLog.some((entry) => entry.type === op));
            assert.ok(result.protectedLogs.some((log) => lockedSection
                ? log.includes('小节已锁定') && log.includes(`##${lockedSection}`)
                : log.includes(`整页已锁定，跳过指令 ${op}`)));

            if (op === 'reveal_secret') {
                const page = parsePageMarkdown(md);
                assert.deepEqual(revealSecretInPage(page, { bulletIndex: 0, floor: 25 }), {
                    revealedCount: 0, locked: true, lockedSection
                });
                assert.deepEqual(page, parsePageMarkdown(md));
            }
        }
    }
});

test('写入安全：时间线回写双向唯一且与注解和事实排列无关', () => {
    const fact = '[F12] 砚禾在潮汐桥拾到银扣。';
    const peer = '[F12] 砚禾用竹片修好纸鸢。';
    const makeFiles = (...facts) => ({
        [safetyPath]: ['---', `title: ${safetyCharacter}`, 'category: character', '---',
            '## 已知事实', ...facts.map((line) => `- ${line}`)].join('\n')
    });
    const flashback = { floor: 12, kind: 'flashback', time: '往年', sourceLine: fact };
    const parallel = { floor: 12, kind: 'event', parallel: true, time: '清晨', sourceLine: '[F12] 在潮汐桥拾到银扣。' };
    const linked = {
        id: 'evt_silver_button', floor: 12, summary: '砚禾在潮汐桥拾到银扣。',
        targets: [{ relPath: safetyPath, fingerprint: computeEventFingerprint(fact) }]
    };
    const index = { [EVENT_LINKS_PATH]: JSON.stringify({ events: [linked] }) };
    const blocked = {
        updatedFiles: {}, updatedCharacters: 0, taggedFacts: 0, movedFlashbacks: 0,
        skippedAmbiguous: 1, skippedConflict: 0
    };
    for (const facts of [[fact, peer], [peer, fact]]) {
        for (const [files, first] of [
            [makeFiles(...facts), flashback],
            [{ ...makeFiles(...facts), ...index }, { ...flashback, eventId: linked.id }]
        ]) {
            assert.deepEqual(syncTimelineAnnotationsToCharacters(files, [first, parallel]), blocked);
            assert.deepEqual(syncTimelineAnnotationsToCharacters(files, [parallel, first]), blocked);
        }
    }

    const duplicateFact = `${fact} cite:raw/chats/f0011-0020.md#F0012`;
    assert.deepEqual(syncTimelineAnnotationsToCharacters(makeFiles(fact, duplicateFact), [flashback]), blocked);
    assert.deepEqual(syncTimelineAnnotationsToCharacters({ ...makeFiles(duplicateFact, fact), ...index }, [flashback]), blocked);
    const otherPath = 'wiki/characters/岬枝.md';
    const otherPage = makeFiles(fact)[safetyPath].replace('title: 砚禾', 'title: 岬枝');
    const sharedSync = syncTimelineAnnotationsToCharacters({ ...makeFiles(fact), [otherPath]: otherPage }, [flashback]);
    assert.equal(sharedSync.updatedCharacters, 2, '同一事件的共同当事人/见证人页各自页内唯一命中时，应同步回写到全部相关人物页');
    assert.equal(sharedSync.movedFlashbacks, 2);
    assert.equal(sharedSync.skippedAmbiguous, 0);
    assert.deepEqual(
        syncTimelineAnnotationsToCharacters({ [otherPath]: otherPage, ...makeFiles(fact) }, [flashback]),
        sharedSync,
        '跨多人物页共同事件回写也应满足输入顺序无关性'
    );

    const equivalent = { ...flashback, sourceLine: parallel.sourceLine };
    const third = '[F12] 砚禾在栈桥晾晒风帆。';
    const normalized = syncTimelineAnnotationsToCharacters(makeFiles(fact, third, peer), [flashback, equivalent]);
    assert.equal(normalized.movedFlashbacks, 1);
    assert.equal(normalized.skippedAmbiguous, 0);
    assert.deepEqual(syncTimelineAnnotationsToCharacters(makeFiles(peer, fact, third), [equivalent, flashback]), normalized);
});

test('删楼清理、实体合页/重命名与三方合并同步维护 event-links.json', async () => {
    const r = await mergeChangeset({
        currentFiles: {},
        rawRelPath: 'raw/chats/f0001-0020.md',
        rawMarkdown: '原文',
        floorRange: [1, 20],
        changeset: {
            batch_id: 'F0001-F0020',
            story_time: {},
            locations: [],
            active_cast: ['阿青'],
            episode_summary: '两件事件。',
            events: [
                { floor: 5, reality: 'fact', temporal: 'present', actors: ['阿青'], witnesses: [], summary: '阿青在渡口拾获木牌。', importance: 3 },
                { floor: 18, reality: 'fact', temporal: 'present', actors: ['阿青'], witnesses: [], summary: '阿青夜探城主府。', importance: 4 }
            ],
            entity_ops: [],
            new_entities: [],
            foreshadowing_ops: [],
            conflicts: []
        },
        settings: {}
    });

    // 1. 删楼清理 F11-F20：只清 F18，保留 F5
    const purged = purgeFloorRangeFromFiles(r.nextFiles, 11, 20);
    const afterPurgeIdx = inspectEventLinks(purged.files[EVENT_LINKS_PATH]).index;
    assert.equal(afterPurgeIdx.events.length, 1);
    assert.equal(afterPurgeIdx.events[0].floor, 5);

    // 2. 重命名 阿青 -> 沈青：同步更新 actors 与 target relPath
    const renamed = renameEntityPage(r.nextFiles, { sourceRelPath: 'wiki/characters/阿青.md', newTitle: '沈青' });
    const afterRenameIdx = inspectEventLinks(renamed.nextFiles[EVENT_LINKS_PATH]).index;
    assert.ok(afterRenameIdx.events.every((e) => e.actors.includes('沈青') && e.targets.some((t) => t.relPath === 'wiki/characters/沈青.md')));

    // 3. 实体合页：源页事件目标同步迁移到目标页
    const withAnother = {
        ...renamed.nextFiles,
        'wiki/characters/黑衣客.md': '---\ntitle: 黑衣客\ncategory: character\n---\n## 已知事实\n- [F5] 现身渡口'
    };
    const mergedEnt = mergeEntityPages(withAnother, {
        sourceRelPath: 'wiki/characters/沈青.md',
        targetRelPath: 'wiki/characters/黑衣客.md'
    });
    const afterMergeIdx = inspectEventLinks(mergedEnt.nextFiles[EVENT_LINKS_PATH]).index;
    assert.ok(afterMergeIdx.events.every((e) => e.actors.includes('黑衣客') && e.targets.some((t) => t.relPath === 'wiki/characters/黑衣客.md')));

    // 4. threeWayMergeFile 对 event-links.json 走结构化三方合并（双边各新增不同事件均保留）
    const baseJson = purged.files[EVENT_LINKS_PATH]; // 仅 F5
    const curRes = await mergeChangeset({
        currentFiles: purged.files,
        rawRelPath: 'raw/chats/f0021-0025.md',
        rawMarkdown: 'cur',
        floorRange: [21, 25],
        changeset: {
            batch_id: 'F0021-F0025', story_time: {}, locations: [], active_cast: ['阿青'], episode_summary: 'cur',
            events: [{ floor: 22, reality: 'fact', temporal: 'present', actors: ['阿青'], witnesses: [], summary: '阿青在茶馆听书。', importance: 3 }],
            entity_ops: [], new_entities: [], foreshadowing_ops: [], conflicts: []
        },
        settings: {}
    });
    const inRes = await mergeChangeset({
        currentFiles: purged.files,
        rawRelPath: 'raw/chats/f0026-0030.md',
        rawMarkdown: 'in',
        floorRange: [26, 30],
        changeset: {
            batch_id: 'F0026-F0030', story_time: {}, locations: [], active_cast: ['阿青'], episode_summary: 'in',
            events: [{ floor: 28, reality: 'fact', temporal: 'present', actors: ['阿青'], witnesses: [], summary: '阿青在书肆买画。', importance: 3 }],
            entity_ops: [], new_entities: [], foreshadowing_ops: [], conflicts: []
        },
        settings: {}
    });
    const mergedJson = threeWayMergeFile(baseJson, curRes.nextFiles[EVENT_LINKS_PATH], inRes.nextFiles[EVENT_LINKS_PATH], EVENT_LINKS_PATH);
    const mergedIdx = inspectEventLinks(mergedJson);
    assert.equal(mergedIdx.status, 'valid');
    assert.equal(mergedIdx.index.events.length, 3, '并发三方合并应同时保留 F5、F22、F28 三条事件');
});

test('认知边界歧义更新与核销保守跳过，不凭空追加重复条且与顺序无关', async () => {
    const relPath = 'wiki/characters/雾棠.md';
    const hearsays = [
        '[F10] 听闻蓝塔谜题的线索藏在南岸钟楼地下室。',
        '[F20] 听闻蓝塔谜题的线索刻在北岸风车叶片上。'
    ];
    for (const op of ['update_hearsay', 'retire_hearsay']) {
        for (const order of [hearsays, [...hearsays].reverse()]) {
            const md = [
                '---', 'title: 雾棠', 'category: character', '---',
                '## 认知边界', ...order.map((line) => '- ' + line)
            ].join('\n');
            const res = await mergeChangeset({
                currentFiles: { [relPath]: md },
                rawRelPath: 'raw/chats/f0021-0030.md',
                rawMarkdown: '[F25] 听说蓝塔谜题另有隐情。',
                floorRange: [21, 30],
                changeset: {
                    batch_id: 'F0021-F0030',
                    events: [],
                    entity_ops: [{
                        entity: '雾棠',
                        category: 'character',
                        op,
                        target: '蓝塔谜题',
                        value: op === 'update_hearsay' ? '听说蓝塔谜题的线索其实在灯塔顶层。' : '',
                        floor: 25
                    }]
                },
                settings: {}
            });
            const sec = parsePageMarkdown(res.nextFiles[relPath]).sections.find((s) => s.heading === '认知边界');
            assert.deepEqual(parseSectionBullets(sec.content), order, `${op} 遇到两条相似认知歧义时应保持原样不追加也不误删`);
            assert.ok(!res.changeLog.some((entry) => entry.type === op));
        }
    }
});

test('时间线整理：双人共同参与同一回忆事件应同时精确回写到两个人物页，不跨页误判歧义', () => {
    const files = {
        'wiki/characters/林川.md': [
            '---', 'title: 林川', 'category: character', '---',
            '## 已知事实',
            '- [F12] 与沈岚在北站旧钟楼避雨。'
        ].join('\n'),
        'wiki/characters/沈岚.md': [
            '---', 'title: 沈岚', 'category: character', '---',
            '## 已知事实',
            '- [F12] 与沈岚在北站旧钟楼避雨。'
        ].join('\n')
    };
    const sync = syncTimelineAnnotationsToCharacters(files, [{
        floor: 12,
        kind: 'flashback',
        time: '三年前雨夜',
        parallel: false,
        sourceLine: '[F12] 与沈岚在北站旧钟楼避雨。'
    }]);
    assert.equal(sync.updatedCharacters, 2, '同一事件的多个当事人物页应全部精确回写，不得跨页互相判歧义');
    assert.equal(sync.movedFlashbacks, 2);
    assert.equal(sync.skippedAmbiguous, 0);
    assert.match(sync.updatedFiles['wiki/characters/林川.md'], /## 过往历程[\s\S]*三年前雨夜[\s\S]*北站旧钟楼避雨/);
    assert.match(sync.updatedFiles['wiki/characters/沈岚.md'], /## 过往历程[\s\S]*三年前雨夜[\s\S]*北站旧钟楼避雨/);
});


