import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildEntityBriefTable,
    buildExtractionMessages,
    formatRawBatchMarkdown,
    parseAndValidateChangeset
} from '../src/write-path/extractor.js';
import { mergeChangeset } from '../src/write-path/merger.js';
import { evaluateReviewGate } from '../src/write-path/rp-lint.js';
import { parsePageMarkdown, parseSectionBullets } from '../src/engine/markdown-ast.js';

const BASE_OPTS = {
    rawRelPath: 'raw/chats/f0009-0010.md',
    floorRange: [9, 10]
};

const runMerge = (rawMarkdown, payload, extra = {}) => mergeChangeset({
    ...BASE_OPTS,
    rawMarkdown,
    changeset: parseAndValidateChangeset(JSON.stringify({
        batch_id: 'F0009-F0010',
        ...payload
    })),
    ...extra
});

test('含 HTML 排版标签的楼层正文下四类非人物实体均可凝练提取落盘并带 cite', async () => {
    const messages = [
        {
            is_user: false,
            mes: [
                '<think>内部推理不应送入模型</think>',
                '<div class="scene"><p>走进<span class="loc">东展厅</span>，入口<strong>东侧</strong>设有<em>三层蓝色展架</em>，墙面挂着旧海图。</p>',
                '<p>林雪收起<span class="item">青铜罗盘</span>，盘盖刻着潮汐铭文，能辨认暗流方向；如今交由陆沉保管。</p>',
                '<p><span class="fac">潮汐学会</span>由三名长老共治，规定外人不得擅入底舱档案室。</p>',
                '<p>关于<span class="lore">双潮禁律</span>：每月朔望之夜不得开启海闸，否则低洼港区将被倒灌。</p></div>',
                '<status>时间：夜</status>'
            ].join('')
        },
        {
            is_user: false,
            mes: '<p>暴雨冲塌了<span>东展厅</span>北墙，展厅即日起无限期封锁。</p>'
        }
    ];
    const rawMarkdown = formatRawBatchMarkdown(messages, 9, 10, { sanitize: false, floorOffset: 8 });
    const cleanedForLlm = formatRawBatchMarkdown(messages, 9, 10, { sanitize: true, floorOffset: 8 });
    assert.ok(rawMarkdown.includes('<span class="loc">'));
    assert.ok(!cleanedForLlm.includes('<span class="loc">'));
    assert.ok(!cleanedForLlm.includes('内部推理不应送入模型'));

    const res = await runMerge(rawMarkdown, {
        new_entities: [
            { name: '东展厅', category: 'location', aliases: ['东塔展厅'], summary: '临海展厅', first_floor: 9 },
            { name: '青铜罗盘', category: 'item', summary: '古旧罗盘', first_floor: 9 },
            { name: '潮汐学会', category: 'faction', summary: '研究海潮的组织', first_floor: 9 },
            { name: '双潮禁律', category: 'lore', summary: '港区禁令', first_floor: 9 }
        ],
        entity_ops: [
            { entity: '东展厅', category: 'location', op: 'set_core', field: '布局与陈设', value: '入口东侧有三层蓝色展架，墙面挂旧海图', floor: 9 },
            { entity: '东展厅', category: 'location', op: 'set_state', field: '状态', value: '北墙被暴雨冲塌，即日起封锁', floor: 10 },
            { entity: '青铜罗盘', category: 'item', op: 'set_core', field: '外观与用途', value: '盘盖刻潮汐铭文，可辨认暗流方向', floor: 9 },
            { entity: '青铜罗盘', category: 'item', op: 'set_state', field: 'owner', value: '由林雪转交陆沉保管', floor: 9 },
            { entity: '潮汐学会', category: 'faction', op: 'set_core', field: '层级与规则', value: '三名长老共治，外人禁入底舱档案室', floor: 9 },
            { entity: '双潮禁律', category: 'lore', op: 'set_core', field: '限制条件', value: '朔望之夜禁开海闸，否则低洼港区倒灌', floor: 9 }
        ]
    });

    assert.equal(res.riskSignals.length, 0);

    const locMd = res.nextFiles['wiki/locations/东展厅.md'];
    assert.ok(locMd.includes('- 布局与陈设：入口东侧有三层蓝色展架，墙面挂旧海图 cite:raw/chats/f0009-0010.md#F0009'));
    assert.ok(locMd.includes('- 状态：北墙被暴雨冲塌，即日起封锁（F10） cite:raw/chats/f0009-0010.md#F0010'));

    const itemMd = res.nextFiles['wiki/items/青铜罗盘.md'];
    assert.ok(itemMd.includes('- 外观与用途：盘盖刻潮汐铭文，可辨认暗流方向 cite:raw/chats/f0009-0010.md#F0009'));
    assert.ok(itemMd.includes('- 归属：由林雪转交陆沉保管（F9） cite:raw/chats/f0009-0010.md#F0009'));

    const facMd = res.nextFiles['wiki/factions/潮汐学会.md'];
    assert.ok(facMd.includes('- 层级与规则：三名长老共治，外人禁入底舱档案室 cite:raw/chats/f0009-0010.md#F0009'));

    const loreMd = res.nextFiles['wiki/lore/双潮禁律.md'];
    assert.ok(loreMd.includes('- 限制条件：朔望之夜禁开海闸，否则低洼港区倒灌 cite:raw/chats/f0009-0010.md#F0009'));
});

test('越界楼层、非法楼层与过长字段或正文会被合理过滤', async () => {
    const raw = '## F9 | narrator\n<span>北城旧站</span>站台长约四十米。\n## F10 | narrator\n站台灯牌熄灭。';
    const res = await runMerge(raw, {
        new_entities: [{ name: '北城旧站', category: 'location', summary: '废弃车站', first_floor: 9 }],
        entity_ops: [
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '长度', value: '越界低楼层内容', floor: 8 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '长度', value: '越界高楼层内容', floor: 11 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '长度', value: '小数楼层内容', floor: 9.5 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '超'.repeat(33), value: '字段名过长', floor: 9 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '含\n换行', value: '字段名含换行', floor: 9 },
            { entity: '北城旧站', category: 'location', op: 'set_state', field: '过'.repeat(33), value: '状态字段名过长', floor: 10 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '描述', value: '长'.repeat(501), floor: 9 },
            { entity: '北城旧站', category: 'location', op: 'set_core', field: '长度', value: '站台长约四十米', floor: 9 }
        ]
    });

    const page = res.nextFiles['wiki/locations/北城旧站.md'];
    assert.ok(page.includes('- 长度：站台长约四十米 cite:raw/chats/f0009-0010.md#F0009'));
    for (const bad of ['越界低楼层内容', '越界高楼层内容', '小数楼层内容', '字段名过长', '字段名含换行', '状态字段名过长']) {
        assert.ok(!page.includes(bad), `不应写入非法项：${bad}`);
    }
    assert.ok(!page.includes('长'.repeat(501)));
    assert.equal(res.protectedLogs.filter((l) => l.includes('未写入')).length, 7);
});

test('同维度去重、子细节并存、就地升级以及兼容已有非人物词条不要求迁移', async () => {
    const legacyItemMd = [
        '---',
        'title: 银纹钥匙',
        'category: item',
        'summary: 旧库房钥匙',
        'first_floor: 2',
        'updated_through: 5',
        '---',
        '',
        '## 核心设定',
        '- 齿面缺了第三颗牙',
        '- 外观：柄部刻有细密藤纹',
        ''
    ].join('\n');

    const res = await runMerge('## F9 | narrator\n银纹钥匙被林雪放进铁盒。', {
        entity_ops: [
            // 兼容老词条无维度条目去重
            { entity: '银纹钥匙', category: 'item', op: 'set_core', field: '特征', value: '齿面缺了第三颗牙', floor: 9 },
            // 同维度仅标点差异去重
            { entity: '银纹钥匙', category: 'item', op: 'set_core', field: '外观', value: '柄部刻有细密藤纹。', floor: 9 },
            // 同维度扩展升级
            { entity: '银纹钥匙', category: 'item', op: 'set_core', field: '外观', value: '柄部刻有细密藤纹，尾端系着红绳', floor: 9 },
            // 同维度不同新细节并存
            { entity: '银纹钥匙', category: 'item', op: 'set_core', field: '用途', value: '仅能开启地下酒窖暗门', floor: 9 },
            // 漏填 category 时仍识别为已有非人物实体并走 set_state
            { entity: '银纹钥匙', op: 'set_state', field: '持有者', value: '林雪', floor: 9 }
        ]
    }, {
        currentFiles: { 'wiki/items/银纹钥匙.md': legacyItemMd }
    });

    const parsed = parsePageMarkdown(res.nextFiles['wiki/items/银纹钥匙.md']);
    const coreItems = parseSectionBullets(parsed.sections.find((s) => s.heading === '核心设定').content);
    assert.equal(coreItems.length, 3);
    assert.ok(coreItems.some((l) => l === '齿面缺了第三颗牙'));
    assert.ok(coreItems.some((l) => l.startsWith('外观：柄部刻有细密藤纹，尾端系着红绳 cite:')));
    assert.ok(coreItems.some((l) => l.startsWith('用途：仅能开启地下酒窖暗门 cite:')));

    const stateItems = parseSectionBullets(parsed.sections.find((s) => s.heading === '当前状态').content);
    assert.deepEqual(stateItems, ['归属：林雪（F9） cite:raw/chats/f0009-0010.md#F0009']);

    // 下一批相同归属不再无意义改写行
    const res2 = await mergeChangeset({
        currentFiles: res.nextFiles,
        rawRelPath: 'raw/chats/f0011-0012.md',
        rawMarkdown: '## F11 | narrator\n银纹钥匙仍在林雪手里。',
        floorRange: [11, 12],
        changeset: parseAndValidateChangeset(JSON.stringify({
            batch_id: 'F0011-F0012',
            entity_ops: [
                { entity: '银纹钥匙', category: 'item', op: 'set_core', field: '外观', value: '柄部刻有细密藤纹，尾端系着红绳', floor: 11 },
                { entity: '银纹钥匙', category: 'item', op: 'set_state', field: '归属', value: '林雪', floor: 11 }
            ]
        }))
    });
    const parsed2 = parsePageMarkdown(res2.nextFiles['wiki/items/银纹钥匙.md']);
    const stateItems2 = parseSectionBullets(parsed2.sections.find((s) => s.heading === '当前状态').content);
    assert.deepEqual(stateItems2, ['归属：林雪（F9） cite:raw/chats/f0009-0010.md#F0009']);
});

test('归属提示基于清洗后正文且仅写日志，不误触发风控待审', async () => {
    const raw = '## F9 | narrator\n<div><span>东展厅</span>的门边放着木架。</div>随后一行人走进北城展览馆。\n## F10 | narrator\n里面还摆着一把折叠伞。';
    const res = await runMerge(raw, {
        new_entities: [
            { name: '东展厅', category: 'location', aliases: ['东塔展厅'], summary: '展厅', first_floor: 9 },
            { name: '北城展览馆', category: 'location', summary: '场馆', first_floor: 9 }
        ],
        entity_ops: [
            { entity: '北城展览馆', category: 'location', op: 'set_core', field: '陈设', value: '东展厅门边放着木架', floor: 9 },
            { entity: '东展厅', category: 'location', op: 'set_core', field: '陈设', value: '里面摆着折叠伞', floor: 10 }
        ]
    });

    assert.equal(res.riskSignals.length, 0);
    assert.ok(res.nextFiles['wiki/locations/北城展览馆.md'].includes('东展厅门边放着木架'));
    assert.ok(res.nextFiles['wiki/locations/东展厅.md'].includes('里面摆着折叠伞'));
    assert.ok(res.protectedLogs.some((s) => /非人物细节归属提示（仅日志）.*北城展览馆.*东展厅/.test(s)));
    assert.ok(res.protectedLogs.some((s) => /非人物细节归属提示.*东展厅.*可能承接前文/.test(s)));
    assert.equal(evaluateReviewGate({ mergerRiskSignals: res.riskSignals, settings: { review: { policy: 'risk' } } }).needsReview, false);
});

test('buildEntityBriefTable 对本批提及的非人物实体附带核心设定与现状且剥离 cite', () => {
    const files = {
        'wiki/items/残月玉佩.md': [
            '---', 'title: 残月玉佩', 'category: item', 'aliases: [半枚残玉]', 'summary: 古老信物', '---', '',
            '## 核心设定',
            '- 外观：青白玉质，边缘有月牙缺口 cite:raw/chats/f0001-0005.md#F0002',
            '',
            '## 当前状态',
            '- 归属：林雪（F5） cite:raw/chats/f0001-0005.md#F0005',
            ''
        ].join('\n'),
        'wiki/locations/藏经阁.md': [
            '---', 'title: 藏经阁', 'category: location', 'summary: 宗门书库', '---', '',
            '## 核心设定',
            '- 布局：三层木构高阁 cite:raw/chats/f0001-0005.md#F0001',
            ''
        ].join('\n')
    };
    const vm = {
        mainVault: {
            listPages: () => [
                { category: 'item', title: '残月玉佩', aliases: ['半枚残玉'], summary: '古老信物', rel_path: 'wiki/items/残月玉佩.md' },
                { category: 'location', title: '藏经阁', aliases: [], summary: '宗门书库', relPath: 'wiki/locations/藏经阁.md' }
            ]
        }
    };

    const brief = buildEntityBriefTable(vm, 50, files, { rawBatchText: '他从袖中取出半枚残玉交给陆沉。' });
    assert.ok(brief.includes('核心设定：外观：青白玉质，边缘有月牙缺口'));
    assert.ok(brief.includes('现状：归属：林雪（F5）'));
    assert.ok(!brief.includes('cite:raw/chats/'));
    assert.ok(!brief.includes('三层木构高阁'), '本批未提及的非人物实体不应冗余展开核心设定');
});

test('customRules 在缺失占位符模板下稳定生效注入，且系统提示词要求客观凝练要点提取', () => {
    const customRules = '重点记录房间方位、门窗数量与钥匙归属，禁止编造未提及内容。';
    const msgs = buildExtractionMessages({
        rawBatch: '## F0001 | 模型回复\n小屋北窗紧闭。',
        batchId: 'F0001-F0001',
        entityIndex: '- [location] 小屋',
        settings: {
            prompts: {
                customRules,
                templates: {
                    extract: '请分析以下剧情：{{raw_batch}}'
                }
            }
        }
    });
    const systemText = msgs[0].content;
    const userText = msgs[1].content;
    assert.ok(userText.includes(customRules));
    assert.match(systemText, /客观凝练/);
    assert.match(systemText, /op=set_core/);
    assert.match(systemText, /op=set_state/);
    assert.match(systemText, /严禁脑补原文未提及的内容/);
    assert.match(systemText, /customRules/);
    // 仅检查 extractor.js 自身指令段，避免耦合独立分支维护的 LOCKED_EXTRACTION_SCHEMA 文本
    const systemPolicy = systemText.split('底层 JSON Schema 契约：')[0];
    assert.doesNotMatch(systemPolicy, /必须逐字摘录/);

    // 若 customRules 内含 {{raw_batch}} 与 $& 字符，不应被二次替换损坏
    const trickyRules = '保留原话模板 {{raw_batch}} 与符号 $&';
    const trickyMsgs = buildExtractionMessages({
        rawBatch: '正文甲',
        batchId: 'F0001-F0001',
        entityIndex: '',
        settings: {
            prompts: {
                customRules: trickyRules,
                templates: {
                    extract: '规矩：{{custom_rules}}\n正文：{{raw_batch}}'
                }
            }
        }
    });
    assert.ok(trickyMsgs[1].content.includes(trickyRules));
    assert.ok(trickyMsgs[1].content.includes('正文：正文甲'));
});
