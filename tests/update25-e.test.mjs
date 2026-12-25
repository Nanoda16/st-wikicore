import test from 'node:test';
import assert from 'node:assert/strict';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { VaultManager } from '../src/engine/vault-manager.js';

test('2000-floor save reopening with partial host load preserves pointer and recovers on retry', async t=>{
 const db=new MemoryStorageAdapter(), vm=new VaultManager(); await vm.init(); t.after(()=>vm.dispose());
 const vcs=new MiniVCS(db,vm), initial=await vcs.initializeNewVault();
 const commit=await vcs.createCommit({vaultId:initial.vaultId,parentId:initial.commitId,filesMap:{'wiki/lore/test.md':'saved'},floorRange:[1,2000],compiledThrough:2000,activate:true});
 const ptr=vcs.buildMetadataPointer(commit), metadata={wikicore:ptr}, saved=await db.get('commits',ptr.head_commit);
 let writes=0;
 await db.del('commits',ptr.head_commit);
 for(const validFloorCount of [0,2,2000]){
 await assert.rejects(vcs.bindChatContext({chatMetadata:metadata,validFloorCount,persistMetadata:()=>writes++}),{code:'WIKI_RECOVERY_REQUIRED'});
 assert.equal(metadata.wikicore,ptr);assert.equal(vcs.activeHeadCommitId,null);
 }
 assert.equal(writes,0);await db.set('commits',ptr.head_commit,saved);
 assert.equal((await vcs.bindChatContext({chatMetadata:metadata,validFloorCount:2000})).commit.commitId,ptr.head_commit);
 assert.equal((await vcs.getActiveFiles())['wiki/lore/test.md'],'saved');
});
test('missing blob fails closed rather than rewriting an empty page; empty blobs remain valid',async()=>{
 const db=new MemoryStorageAdapter(),v=new MiniVCS(db,{});
 const empty=await v.putBlob('');
 assert.deepEqual(await v.readTreeFiles({x:empty}),{x:''});
 await assert.rejects(v.readTreeFiles({x:'absent'}),/尚未读全/);
});
test('slow batch + overlapping triggers coalesce and catch up in bounded serial chunks',async()=>{
 const db=new MemoryStorageAdapter(),vcs={activeHeadCommitId:'h',activeVaultId:'v',getHeadCommit:async()=>({compiledThrough:through})};
 let through=0,active=0,peak=0,j=0;
 const q=new CompileJobQueue({storage:db,vcs,settingsStore:{get:()=>({enabled:true,runner:{batchSize:2,bufferSize:1,mode:'auto'}}),hasConfiguredApi:async()=>true}});
 const msgs=Array.from({length:20},()=>({is_user:false,mes:'hello'}));q.setMessageProvider(()=>msgs);
 q.executeSingleBatch=async({endFloor})=>{peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,5));through=endFloor;vcs.activeHeadCommitId='h'+(++j);active--;return {elapsedMs:5}};
 const idle=new Promise(r=>q.subscribe(e=>{if(e.type==='idle')r()}));
 const triggered=await Promise.all([q.checkAutoTrigger(msgs),q.checkAutoTrigger(msgs)]);
 await idle;assert.equal(triggered.filter(Boolean).length,1);assert.deepEqual(q.jobs.map(x=>x.startFloor),[1,3,5]);assert.equal(peak,1);assert.equal(through,6);
 assert.ok(q.logs.some(s=>s.includes('追赶上限')));
 q.isPaused=true;assert.equal(await q.checkAutoTrigger(msgs),false);
});

import { createChatBinding } from '../src/storage/chat-binding.js';
test('host binding waits for real metadata, serializes switch and rejects stale pointer writes', async t=>{
 const db=new MemoryStorageAdapter(),vm=new VaultManager();await vm.init();t.after(()=>vm.dispose());
 const vcs=new MiniVCS(db,vm);let saves=0;
 let ctx={chatId:'a',chat:[],saveMetadata:async()=>saves++};
 const binding=createChatBinding({getCtx:()=>ctx,vcs,countFloors:x=>x.length,getThreshold:()=>20,delay:async()=>{}});
 assert.equal((await binding.request()).status,'loading');assert.equal(saves,0);assert.equal(ctx.chatMetadata,undefined);
 ctx.chatMetadata={};assert.equal((await binding.request()).status,'loading');assert.equal(saves,0);ctx.chat.push({mes:'opening'});assert.equal((await binding.request()).status,'needs-cold-start');assert.equal(saves,0);await binding.persist(vcs.buildMetadataPointer(await vcs.initializeNewVault()));assert.equal(saves,1);
 const old=ctx.chatMetadata.wikicore, original=ctx;
 ctx={chatId:'b',chat:[{mes:'opening'}],chatMetadata:{},saveMetadata:async()=>saves++};
 await assert.rejects(binding.persist(old),/拒绝保存/);
 const [superseded, bound]=await Promise.all([binding.request(),binding.request()]);
 assert.equal(superseded.status,'stale-superseded');assert.equal(bound.status,'needs-cold-start');assert.equal(saves,1);await binding.persist(vcs.buildMetadataPointer(await vcs.initializeNewVault()));assert.equal(saves,2);
 assert.deepEqual(original.chatMetadata.wikicore,old);assert.notEqual(ctx.chatMetadata.wikicore.vault_id,old.vault_id);
 assert.equal(binding.canUse(),true);await assert.rejects(binding.persist(old),/拒绝保存/);
});
test('failed metadata save is visible, retried without creating replacement Wiki',async t=>{
 const db=new MemoryStorageAdapter(),vm=new VaultManager();await vm.init();t.after(()=>vm.dispose());
 const vcs=new MiniVCS(db,vm);let attempts=0;
 const ctx={chatId:'a',chat:[{mes:'opening'}],chatMetadata:{},saveMetadata:async()=>{if(++attempts===1)throw Error('host offline')}};
 const binding=createChatBinding({getCtx:()=>ctx,vcs,countFloors:x=>x.length,getThreshold:()=>20,delay:async()=>{}});
 assert.equal((await binding.request()).status,'needs-cold-start');await assert.rejects(binding.persist(vcs.buildMetadataPointer(await vcs.initializeNewVault())),/host offline/);assert.equal(binding.getStatus().status,'save-failed');assert.equal(binding.canUse(),false);
 const pointer=ctx.chatMetadata.wikicore;assert.ok(pointer.head_commit);
 assert.equal((await binding.request()).status,'bound');assert.equal(attempts,2);assert.deepEqual(ctx.chatMetadata.wikicore,pointer);assert.equal(binding.canUse(),true);
});
