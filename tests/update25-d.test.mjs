import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSteppedWindow, projectHistoryStart } from '../src/read-path/interceptor.js';
import { approveReviewSequence } from '../src/ui/tab-review-history.js';

test('host hides or trims arbitrary floors: project cutoff without counting hidden twice', () => {
  const full=Array.from({length:12},(_,i)=>({mes:String(i)}));
  const outgoing=[2,5,7,10,11].map(i=>({...full[i]}));
  assert.equal(projectHistoryStart(full,outgoing,7),2);
  assert.equal(projectHistoryStart(full,outgoing.slice(-2),7),0);
  assert.equal(projectHistoryStart(full,[{mes:'rewritten'},...outgoing],7),0);
  assert.equal(projectHistoryStart([{mes:'A'},{mes:'A'}],[{mes:'A'}],1),0);
});
test('history budget removes only required prefix, retains oversized latest message; disabled preserves all', () => {
 const msgs=Array.from({length:5},(_,i)=>({mes:'z'.repeat(100)}));
 const cost=computeSteppedWindow(msgs).windowTokens/5;
 assert.equal(computeSteppedWindow(msgs,{historyCap:4*cost}).trimmedCount,1);
 assert.equal(computeSteppedWindow(msgs,{historyCap:0}).keptMessages.length,1);
 assert.equal(computeSteppedWindow(msgs,{historyCap:0,takeoverWindow:false}).keptMessages.length,5);
});
test('ordered whole-review approval stops on first conflict without force or suffix execution', async()=>{
 const seen=[],reviews=['a','b','c'].map(id=>({id,batchId:id}));
 const result=await approveReviewSequence({approveReview:async(...args)=>{seen.push(args);if(args[0]==='b')throw Error('wiki/location conflict')}},reviews);
 assert.deepEqual(seen,[['a'],['b']]); assert.deepEqual(result.applied,['a']); assert.match(result.error,/location/);
 assert.equal((await approveReviewSequence({},reviews,()=>false)).stopped,'a');
});
