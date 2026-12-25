import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeProfileSynthesisPass as run } from '../src/write-path/vault-maintenance.js';
const path = name => 'wiki/characters/'+name+'.md';
function fixture() {
  const files = {};
  for (let i=0;i<20;i++) files[path(i)] = '---\ntitle: 角色'+i+'\ncategory: character\n'+(i===19?'locked: true\n':'')+'---\n\n## 已知事实\n- [F1] 在车站见面。';
  const q={ chat:'A',_getCurrentChatId(){return this.chat},_isSameChatAndVault(v,c){return c===this.chat && v==='vault'},_pushLog(){},_emit(){},settingsStore:{get:()=>({})},vcs:{activeVaultId:'vault', getHeadCommit:async()=>({tree:{}}),readTreeFiles:async()=>files}};
  return q;
}
test('显式空选、上限及已锁项不产生模型请求',async()=>{
  const q=fixture(); const fn=async()=>{throw Error('should not call')};
  for(const relPaths of [[],[path(19),'wiki/index.md',path('missing')]]) assert.deepEqual((await run(q,{relPaths,callModelOverride:fn})).report,[]);
  await assert.rejects(run(q,{relPaths:Array.from({length:16},(_,i)=>path(i)),callModelOverride:fn}),/最多/);
});
test('重复角色去重；普通失败继续；相邻调用至少间隔两秒；429终止余项并冷却',async()=>{
  const q=fixture(), starts=[], progress=[];
  const result=await run(q,{relPaths:[path(0),path(0),path(1),path(2)],onProgress:p=>progress.push(p),callModelOverride:async()=>{starts.push(Date.now());throw Error(starts.length===1?'bad json':'HTTP 429')}});
  assert.equal(result.failures.length,2);
  assert.equal(starts.length,2);assert.ok(starts[1]-starts[0]>=1980);
  assert.deepEqual(progress.map(p=>p.relPath),[path(0),path(1)]);assert.equal(progress[0].total,3);
  await assert.rejects(run(q,{relPaths:[path(2)]}),/冷却/);
});
test('并行发起不会重复入队，中途切聊不提交旧响应',async()=>{
  const q=fixture();let started,finish;const called=new Promise(r=>started=r);
  const work=run(q,{relPaths:[path(0)],callModelOverride:()=>{started();return new Promise(r=>finish=r)}});
  await called;await assert.rejects(run(q,{relPaths:[path(0)]}),/未重复排队/);
  q.chat='B';finish('{"status":"alive","summary":"hello"}');
  assert.equal((await work).switchedContext,true);assert.equal(q.isRunning,false);
});

import { describeProfileResult } from '../src/ui/profile-result.js';
test('各画像入口报告失败原因和未执行、冷却数，不把切聊或冲突视为成功',()=>{
    const text=describeProfileResult({report:[],failures:[{reason:'HTTP 429'}],cooldownUntil:60000},3,1000);
    assert.match(text,/失败 1 人/); assert.match(text,/未更新\/未执行 2 人/); assert.match(text,/59 秒/); assert.match(text,/HTTP 429/);
    assert.match(describeProfileResult({switchedContext:true},1),/未写入/);
    assert.match(describeProfileResult({conflicted:true},1),/冲突/);
});
