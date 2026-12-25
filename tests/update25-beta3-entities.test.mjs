import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExtractionMessages, parseAndValidateChangeset } from '../src/write-path/extractor.js';
import { mergeChangeset } from '../src/write-path/merger.js';
import { evaluateReviewGate } from '../src/write-path/rp-lint.js';

const room = '东展厅';
const venue = '北城展览馆';
const detail = '东展厅的入口东侧设有蓝色展架。';
const venueDetail = '北城展览馆的大厅设有导览屏。';
const mk = (entity, value, floor=9) => ({op:'set_core',category:'location',field:'陈设',entity,value,floor});
const opts = {rawRelPath:'raw/chats/f0009-0010.md',floorRange:[9,10]};
const new_entities = [{name:room,category:'location',aliases:['东塔展厅'],first_floor:9,summary:'展厅'}, {name:venue,category:'location',aliases:['展览馆'],first_floor:9,summary:'展览场馆'}];
const merge = (rawMarkdown, entity_ops, fresh=true) => mergeChangeset({...opts,rawMarkdown,changeset:parseAndValidateChangeset(JSON.stringify({batch_id:'F0009-F0010',entity_ops,new_entities:fresh?new_entities:[]}))});

test('analogous wrong room-to-venue attribution is diagnostic only; actual conflicts still reach risk review',async()=>{
 const r=await merge(`## F9 | narrator\n${detail}随后一行人前往北城展览馆。 ${venueDetail}`,[mk(venue,detail),mk(room,detail),mk(venue,venueDetail)]);
 assert.ok(r.nextFiles['wiki/locations/'+venue+'.md'].includes(detail));
 assert.equal(r.riskSignals.length,0);
 assert.ok(r.protectedLogs.some(s=>/归属提示（仅日志）.*F9.*东展厅/.test(s)));
 const gate = evaluateReviewGate({mergerRiskSignals:r.riskSignals,settings:{review:{policy:'risk'}}});
 assert.equal(gate.needsReview,false);
 const conflict='两条记录明确给出互斥的门牌号。';
 const mixed=await mergeChangeset({...opts,rawMarkdown:`## F9 | narrator\n${detail}`,changeset:parseAndValidateChangeset(JSON.stringify({batch_id:'F0009-F0010',new_entities,entity_ops:[mk(venue,detail)],conflicts:[{entity:venue,detail:conflict}]}))});
 const actual=evaluateReviewGate({mergerRiskSignals:mixed.riskSignals,settings:{review:{policy:'risk'}}});
 assert.equal(actual.needsReview,true);
 assert.deepEqual(actual.reasons,[conflict]);
 assert.equal(evaluateReviewGate({mergerRiskSignals:r.riskSignals,settings:{review:{policy:'always'}}}).needsReview,true);
 assert.ok(!evaluateReviewGate({mergerRiskSignals:r.riskSignals,settings:{review:{policy:'auto'}}}).needsReview);
 assert.ok(!evaluateReviewGate({mergerRiskSignals:r.riskSignals,settings:{review:{policy:'risk',riskFlags:{conflictAlert:false}}}}).needsReview);
});

test('alias, clear multi-location floor and preceding-floor antecedent retain valid details without blocking',async()=>{
 const pronoun='里面还摆着一把折叠伞。';
 const raw=`## F9 | narrator\n东塔展厅的门边放着木柜。\n## F10 | narrator\n${pronoun}`;
 const r=await merge(raw,[mk(room,'东塔展厅的门边放着木柜。'),mk(room,pronoun,10)]);
 assert.equal(r.riskSignals.length,0);
 assert.ok(r.nextFiles['wiki/locations/'+room+'.md'].includes(pronoun));
 assert.ok(r.protectedLogs.some(x=>x.includes('可能承接前文')));
 const multi=await merge(`## F9 | narrator\n${detail}${venueDetail}`,[mk(room,detail),mk(venue,venueDetail)]);
 assert.equal(multi.riskSignals.length,0);
});

test('locally mentioned competitor without target name is logged only; invented excerpt still rejected',async()=>{
 const value='门边有一面挂镜。';
 const r=await merge(`## F9 | narrator\n他走进东展厅。 ${value}`,[mk(venue,value),mk(venue,'臆造内容')]);
 assert.equal(r.riskSignals.length,0);
 assert.ok(r.protectedLogs.some(x=>x.includes('引文附近提及')));
 assert.ok(!r.nextFiles['wiki/locations/'+venue+'.md'].includes('臆造内容'));
});

test('production extraction includes attribution, correction and citation instructions',()=>{
 const msgs=buildExtractionMessages({rawBatch:'',entityIndex:'',batchId:'B',settings:{}});
 const system=msgs.map(x=>x.content).join('\n');
 assert.match(system,/先核实该细节确属entity/);
 assert.match(system,/括号中的用户设定纠偏不是角色动作/);
 assert.match(system,/文献、出处和专名保持原文/);
});
