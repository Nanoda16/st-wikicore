import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEntityName } from '../src/engine/entity-name.js';
import { parseAndValidateChangeset } from '../src/write-path/extractor.js';
import { mergeChangeset, renameEntityPage } from '../src/write-path/merger.js';
import { createCharacterTemplate, parsePageMarkdown, parseSectionBullets } from '../src/engine/markdown-ast.js';
import { runRpLint } from '../src/write-path/rp-lint.js';
import { AliasMatcher } from '../src/read-path/alias-matcher.js';
import { validateNewPageInput, findConflictingEntity } from '../src/ui/create-page-dialog.js';
import { WikiAgentTools } from '../src/agent/wiki-agent.js';
import { EVENT_LINKS_PATH, inspectEventLinks } from '../src/engine/event-links.js';
import { LOOPS_LEDGER_PATH, inspectLedger } from '../src/engine/loop-ledger.js';
import { VaultManager } from '../src/engine/vault-manager.js';

const bare = '空银子';
const wrapped = `[[${bare}]]`;
const path = `wiki/characters/${bare}.md`;
const oldPath = `wiki/characters/${wrapped}.md`;
const summary = '[[空银子]] 与 [[洋]] 下棋。';
const story = { batch_id: 'F1800-F1802', events: [{ floor: 1800, reality: 'fact', actors: [wrapped, bare], witnesses: ['[[洋]]'], summary }], active_cast: [wrapped, '[[洋]]'], locations: [], episode_summary: '二人下棋', new_entities: [], entity_ops: [] };
const old = createCharacterTemplate({ title: wrapped, summary: wrapped + ' 档案', aliases: ['银子[棋士]'], firstFloor: 1790, updatedThrough: 1798, coreSetting: '旧错误页中有真实设定，不能删除' });
const normal = createCharacterTemplate({ title: bare, summary: '原正名旧档案', firstFloor: 1, updatedThrough: 1798, coreSetting: '原正名中的独立事实' });
function section(md, title) { return parseSectionBullets(parsePageMarkdown(md).sections.find(s => s.heading === title)?.content); }
async function compile(currentFiles, changeset = story) {
    return mergeChangeset({ currentFiles, changeset, rawRelPath: 'raw/chats/f1800-1802.md', rawMarkdown: '# Raw Chat Slice F1800-F1802\n## F1800 | 洋 | id\n空银子与洋下棋。', floorRange: [1800, 1802] });
}

test('实体名只解完整的单个 wiki 引用，标题普通括号/多链接和正文不被剥除', () => {
    assert.equal(normalizeEntityName(' [[空银子]] '), bare);
    assert.equal(normalizeEntityName('[[空银子#将棋|银子]]'), bare);
    assert.equal(normalizeEntityName('银子[棋士]'), '银子[棋士]');
    assert.equal(normalizeEntityName('[[A]]与[[B]]'), '[[A]]与[[B]]');
    assert.equal(normalizeEntityName('合同 [[2026年]] 附件'), '合同 [[2026年]] 附件');
    const cs = parseAndValidateChangeset(JSON.stringify({ ...story, locations: ['[[棋室]]'], new_entities: [{ name:'[[棋室]]', category:'location', aliases:['[[棋馆]]','棋馆[二楼]'], summary:'原文含 [[将棋会馆]] 链接' }], entity_ops:[{entity:wrapped,category:'character',op:'set_core',value:'保留 [[洋]] 链接',floor:1800}] }));
    assert.deepEqual(cs.events[0].actors, [bare]);
    assert.deepEqual(cs.events[0].witnesses, ['洋']);
    assert.deepEqual(cs.locations, ['棋室']);
    assert.deepEqual(cs.new_entities[0].aliases, ['棋馆','棋馆[二楼]']);
    assert.equal(cs.new_entities[0].summary, '原文含 [[将棋会馆]] 链接');
    assert.equal(cs.entity_ops[0].value, '保留 [[洋]] 链接');
    assert.equal(cs.events[0].summary, summary);
});

test('真实模型 JSON→解析→合并：原正名角色沿用，仅新角色建裸名页；幕摘要和事件索引无双重包装', async () => {
    const parsed = parseAndValidateChangeset(JSON.stringify(story));
    for (const input of [parsed, story]) { // parse 合约与直接 merger 入口均成立
        const r = await compile({ [path]: normal }, input);
        assert.ok(!r.nextFiles[oldPath]);
        assert.ok(r.nextFiles['wiki/characters/洋.md']);
        assert.ok(!r.nextFiles['wiki/characters/[[洋]].md']);
        assert.equal(parsePageMarkdown(r.nextFiles[path]).frontmatter.updated_through, '1800');
        assert.ok(section(r.nextFiles[path], '核心设定').some(x => x.includes('原正名中的独立事实')));
        assert.ok(section(r.nextFiles[path], '已知事实').some(x => x.includes(summary)));
        assert.match(r.nextFiles['wiki/episodes/ep-1800-1802.md'], /在场角色：\[\[空银子\]\]、\[\[洋\]\]/);
        assert.doesNotMatch(r.nextFiles['wiki/episodes/ep-1800-1802.md'], /\[\[\[\[/);
        const events = inspectEventLinks(r.nextFiles[EVENT_LINKS_PATH]).index.events;
        assert.deepEqual(events[0].actors, [bare]);
        assert.equal(events[0].targets.some(t => t.relPath === path), true);
    }
});

test('新实体、关系、地点、别名通过同一输入约定，正文内有效双链保留', async () => {
    const cs = { ...story, locations:['[[棋室]]'], new_entities:[{ name:'[[棋室]]', category:'location', aliases:['[[棋馆]]','棋室[二楼]'] }], entity_ops:[{ entity:wrapped,category:'character',op:'set_relation',target:'[[洋]]',value:'棋友',floor:1800 }, {entity:'[[棋馆]]',category:'location',op:'set_core',value:'毗邻 [[将棋会馆]]',field:'方位',floor:1800}] };
    const r=await compile({[path]:normal},cs);
    const loc=r.nextFiles['wiki/locations/棋室.md'];
    assert.ok(loc);
    assert.ok(!r.nextFiles['wiki/locations/[[棋室]].md']);
    assert.deepEqual(parsePageMarkdown(loc).frontmatter.aliases,['棋馆','棋室[二楼]']);
    assert.ok(section(loc,'核心设定').some(x=>x.includes('毗邻 [[将棋会馆]]')));
    assert.ok(section(r.nextFiles[path],'人际关系').some(x=>x.startsWith('[[洋]]：')));
    assert.match(r.nextFiles['wiki/episodes/ep-1800-1802.md'], /涉及地点：\[\[棋室\]\]/);
    assert.doesNotMatch(r.nextFiles['wiki/episodes/ep-1800-1802.md'], /\[\[\[\[/);
});

test('存量坏名角色的死亡状态不会被正常正名引用绕过，正常同名页仍优先', () => {
    const dead = createCharacterTemplate({title:wrapped,status:'dead'});
    const changeset = parseAndValidateChangeset(JSON.stringify(story));
    const sole = runRpLint({nextFiles:{[oldPath]:dead},changeset});
    assert.ok(sole.issues.some(x=>x.code==='DEAD_ACTOR_REVIVED' && x.page_id===wrapped));
    for (const nextFiles of [{[oldPath]:dead,[path]:normal},{[path]:normal,[oldPath]:dead}]) {
      assert.ok(!runRpLint({nextFiles,changeset}).issues.some(x=>x.code==='DEAD_ACTOR_REVIVED'));
    }
});

test('仅存在历史坏名时沿用实际路径、不新造并行身份，旧内容与新事件和约定均保留；双页存在时仅更新裸正名', async () => {
    const promise = { entity: wrapped, category:'character', op:'add_promise', value:'明天一起下棋', floor:1800 };
    const r = await compile({ [oldPath]: old }, { ...story, entity_ops:[promise] });
    assert.ok(!r.nextFiles[path]);
    assert.ok(r.nextFiles[oldPath]);
    assert.ok(section(r.nextFiles[oldPath], '核心设定').some(x=>x.includes('旧错误页中有真实设定')));
    assert.ok(section(r.nextFiles[oldPath], '已知事实').some(x=>x.includes(summary)));
    assert.ok(section(r.nextFiles[oldPath], '未兑现约定').some(x=>x.includes('明天一起下棋')));
    assert.equal(inspectLedger(r.nextFiles[LOOPS_LEDGER_PATH]).ledger.items.find(x=>x.text==='明天一起下棋').owners[0], wrapped);
    for (const initial of [{ [oldPath]: old, [path]: normal }, {[path]:normal,[oldPath]:old}]) {
        const both = await compile(initial);
        assert.equal(both.nextFiles[oldPath], old, '已有错误页的数据不能被合并或覆盖');
        assert.ok(section(both.nextFiles[path], '已知事实').some(x=>x.includes(summary)));
        assert.ok(runRpLint({nextFiles:both.nextFiles}).issues.some(x=>x.code==='ENTITY_TITLE_WIKILINK' && x.severity==='WARNING' && x.detail.includes(oldPath)));
    }
});

test('单独坏名页可明确重命名并保留原设定、事件索引、账本；同名正页存在时不覆盖', async () => {
    const r = await compile({ [oldPath]: old }, { ...story, entity_ops:[{entity:wrapped,category:'character',op:'add_promise',value:'明天一起下棋',floor:1800}] });
    assert.throws(() => renameEntityPage({...r.nextFiles,[path]:normal}, {sourceRelPath:oldPath,newTitle:bare}), /同名词条/);
    const renamed = renameEntityPage(r.nextFiles, {sourceRelPath:oldPath,newTitle:bare});
    assert.ok(!renamed.nextFiles[oldPath]);
    const page = parsePageMarkdown(renamed.nextFiles[path]);
    assert.equal(page.frontmatter.title,bare);
    assert.equal(page.frontmatter.summary, bare+' 档案');
    assert.ok(page.frontmatter.aliases.includes('银子[棋士]'));
    assert.ok(!page.frontmatter.aliases.includes(wrapped));
    assert.ok(section(renamed.nextFiles[path], '核心设定').some(x=>x.includes('旧错误页中有真实设定')));
    assert.ok(section(renamed.nextFiles[path], '已知事实').some(x=>x.includes(summary)));
    assert.ok(inspectLedger(renamed.nextFiles[LOOPS_LEDGER_PATH]).ledger.items.some(x=>x.owners.includes(bare)));
    assert.ok(inspectEventLinks(renamed.nextFiles[EVENT_LINKS_PATH]).index.events.some(e=>e.targets.some(t=>t.relPath===path)));
});

test('人工/助手创建统一识别完整引用，阻止已存在的历史坏名或正常名重复创建；真实 WASM 名称索引与别名回退正确', async (t) => {
    const input={title:wrapped,summary:'人物简介',category:'character',aliases:['[[银子]]','银子[棋士]']};
    const val=validateNewPageInput(input).value;
    assert.equal(val.title,bare); assert.equal(val.relPath,path);assert.deepEqual(val.aliases,['银子','银子[棋士]']);
    assert.equal(findConflictingEntity({[oldPath]:old},bare).path,oldPath);
    const vm=new VaultManager();await vm.init();t.after(()=>vm.dispose());
    vm.loadFilesIntoVault(vm.mainVault,{[oldPath]:old});
    const matcher=new AliasMatcher();matcher.rebuild(vm.mainVault.listPages());
    assert.equal(matcher.matchText('今天空银子下棋')[0].pageId,wrapped);
    let writes=0;
    const tools=new WikiAgentTools({permission:'auto',getVaultId:()=> 'same',getHeadFiles:async()=>({[oldPath]:old}),vaultManager: {listPages:()=>vm.mainVault.listPages()},saveFiles:async()=>{writes++;}});
    assert.equal((await tools.run('create_page',input)).ok,false);assert.equal(writes,0);
    assert.match((await tools.run('read_page',{page:bare,section:'核心设定'})).text,/旧错误页中有真实设定/);
    vm.loadFilesIntoVault(vm.mainVault,{[oldPath]:old,[path]:normal});
    matcher.rebuild(vm.mainVault.listPages());
    assert.equal(matcher.matchText('今天空银子下棋')[0].pageId,bare);
});
