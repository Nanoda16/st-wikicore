import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExtractionMessages, formatRawBatchMarkdown, parseAndValidateChangeset } from '../src/write-path/extractor.js';
import { mergeChangeset } from '../src/write-path/merger.js';

const facts = [
  ['location','旧屋','布局','东窗下放了一把椅子。','locations'],
  ['item','木匣','外观','木匣上刻着铃兰。','items'],
  ['faction','船社','规则','船社每周一开会。','factions'],
  ['lore','回声术','限制','回声术只能在雨中使用。','lore'],
];
const rawMarkdown = formatRawBatchMarkdown(facts.map(([,entity,,value])=>({name:'叙述者',mes:entity+'：'+value})),1,4);
const opts = {rawMarkdown,rawRelPath:'raw/chats/f0001-0004.md',floorRange:[1,4]};
const ops = facts.map(([category,entity,field,value],i)=>({category,entity,field,value,op:'set_core',floor:i+1}));
const parse = entity_ops => parseAndValidateChangeset(JSON.stringify({batch_id:'F0001-F0004',entity_ops}));
test('custom extraction template without rules placeholder still sends rules and contract',()=>{
 const msgs=buildExtractionMessages({rawBatch:rawMarkdown,entityIndex:'',batchId:'B',settings:{prompts:{templates:{extract:'给定正文：{{raw_batch}}'},customRules:'重点记录陈设和屋内方向'}}});
 assert.ok(msgs.some(m=>m.content.includes('重点记录陈设和屋内方向')));
 assert.ok(msgs.some(m=>m.content.includes('逐字摘录')));
});
test('four categories persist grounded facets and citations; reject invented/wrong floor, retain legacy markdown',async()=>{
 const old=(await mergeChangeset({...opts,changeset:parse([{...ops[0],field:'',value:'此前已记录的旧设定'}])})).nextFiles;
 const r=await mergeChangeset({...opts,currentFiles:old,changeset:parse([...ops,{...ops[0],floor:2},{...ops[0],value:'地下有密室'}])});
 for (const [i,[,name,field,value,dir]] of facts.entries()){
   const page=r.nextFiles['wiki/'+dir+'/'+name+'.md'];
   assert.ok(page.includes(field+'：'+value+' cite:'+opts.rawRelPath+'#F000'+(i+1)));
 }
 const page=r.nextFiles['wiki/locations/旧屋.md'];
 assert.ok(page.includes('此前已记录的旧设定'));
 assert.ok(!page.includes('地下有密室'));
 assert.equal(page.split('布局：东窗').length,2);
});

test('legacy and CRLF floor headers retain grounded non-character details', async () => {
 const legacyRaw = '## F0001 叙述者\r\n旧屋：东窗下放了一把椅子。\r\n## F2 | 叙述者\r\n木匣：木匣上刻着铃兰。\r\n';
 const r = await mergeChangeset({...opts,rawMarkdown:legacyRaw,changeset:parse([ops[0],ops[1],{...ops[0],floor:2}])});
 assert.ok(r.nextFiles['wiki/locations/旧屋.md'].includes('布局：东窗下放了一把椅子。 cite:'+opts.rawRelPath+'#F0001'));
 assert.ok(r.nextFiles['wiki/items/木匣.md'].includes('外观：木匣上刻着铃兰。 cite:'+opts.rawRelPath+'#F0002'));
 assert.ok(!r.nextFiles['wiki/locations/旧屋.md'].includes('布局：东窗下放了一把椅子。 cite:'+opts.rawRelPath+'#F0002'));
});
