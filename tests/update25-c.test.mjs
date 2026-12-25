import test from 'node:test';
import assert from 'node:assert/strict';
import { WikiAgentTools, AGENT_WRITE_TOOLS, runAgentTurn, createAgentSession } from '../src/agent/wiki-agent.js';
import { createAgentTab } from '../src/ui/tab-agent.js';
import { parsePageMarkdown, createGenericEntityTemplate } from '../src/engine/markdown-ast.js';

const page={title:'Tea Room',category:'location',summary:'西窗临河',body:'两把椅子'};
const path='wiki/locations/Tea-Room.md';
function fixture(permission='ask') {
    const state={files:{},vault:'test',writes:[]};
    const tools=new WikiAgentTools({permission, getVaultId:()=>state.vault, getHeadFiles:async()=>state.files,
        vaultManager:{listPages:()=>Object.entries(state.files).filter(([,md])=>typeof md==='string').map(([relPath,md])=>({...parsePageMarkdown(md).frontmatter,relPath}))},
        saveFiles:async(p,s,t)=>{state.writes.push({p,s,t});for(const [k,v] of Object.entries(p)){if(v===null)delete state.files[k];else state.files[k]=v;}}});
    return {state,tools,create:(delta={})=>tools.run('create_page',{...page,...delta})};
}
test('create/validate on the write permission boundary',async()=>{
    assert.ok(AGENT_WRITE_TOOLS.includes('create_page'));
    const {create,tools,state}=fixture('readonly');
    assert.equal((await create()).ok,false);
    tools.setPermission('auto');
    for(const args of [{category:'raw'},{title:'../room'},{title:'room.md'},{title:'CON'},{title:'---'},{summary:'x\ny'},{summary:'  '},{body:45},{title:null},{body:'x'.repeat(20001)}]) assert.equal((await create(args)).ok,false);
    state.vault=null;assert.equal((await create()).ok,false);
    state.vault='test';state.files={'wiki/items/旧页.md':null};assert.equal((await create()).ok,false);
    assert.equal(state.writes.length,0);
});
test('ask mode queues, allows rejection, checks approved page, existing edit and delete stay usable',async()=>{
    const {create,state,tools}=fixture();
    const a=await create();assert.ok(a.pending);assert.equal(state.writes.length,0);
    assert.equal((await create({title:'ＴＥＡ_room'})).ok,false);
    assert.ok(tools.rejectPendingWrite(a.pending).ok);assert.equal(state.writes.length,0);
    const b=await create();assert.ok((await tools.confirmPendingWrite(b.pending)).ok);
    assert.deepEqual(state.writes[0].t,['Tea Room']);const md=state.files[path];
    assert.equal(parsePageMarkdown(md).frontmatter.category,'location');assert.match(md,/两把椅子/);
    assert.match((await tools.run('read_page',{page:'Tea Room'})).text,/西窗临河/);
    tools.setPermission('auto');assert.ok((await tools.run('replace_text',{page:'Tea Room',oldText:'两把椅子',newText:'三把椅子'})).ok);
    assert.match(state.files[path],/三把椅子/);assert.ok((await tools.run('delete_page',{page:'Tea Room',reason:'重复'})).ok);assert.equal(state.files[path],undefined);
});
test('existing file path, title or alias blocks duplicate across categories; never overwrites',async()=>{
    const {create,state}=fixture('auto');const existing=createGenericEntityTemplate({title:'别名示例',category:'item',summary:'保持现状',aliases:['Tea Room']});
    state.files={'wiki/items/Teapot.md':existing};
    for(const title of ['teapot','别名示例','TEA_room']) assert.equal((await create({title})).ok,false);
    assert.equal(state.writes.length,0);assert.equal(state.files['wiki/items/Teapot.md'],existing);
});
test('checks HEAD at approval; batch keeps conflict and applies independent page once',async()=>{
    const {create,state,tools}=fixture();await create();await create({title:'书房'});
    state.files[path]=createGenericEntityTemplate({...page,summary:'先到的版本'});
    const res=await tools.confirmAllPendingWrites();
    assert.equal(res.okCount,1);assert.equal(res.total,2);assert.equal(res.results[0].ok,false);assert.equal(state.writes.length,1);
    assert.match(state.files[path],/先到的版本/);assert.ok(state.files['wiki/locations/书房.md']);
    const {pending}=await create({title:'丙'});state.vault='other';assert.equal((await tools.confirmPendingWrite(pending)).ok,false);
    const {pending:id}=await create({title:'丁'});tools.setPermission('readonly');assert.equal((await tools.confirmPendingWrite(id)).ok,false);assert.equal(state.writes.length,1);
});
for(const protocol of ['native','fallback']) test(protocol+' maintenance conversation creates a character using real tool dispatcher',async()=>{
    const {state,tools}=fixture('auto');let calls=0;
    const args={...page,title:'麻美',category:'character'};
    await runAgentTurn({session:createAgentSession(),userText:'请新建麻美词条',initialProtocol:protocol,tools,callModel:async(msg,opts)=>{
        if(++calls===1){
            if(protocol==='native'){assert.ok(opts.tools.some(t=>t.function.name==='create_page'));return {toolCalls:[{name:'create_page',args}]};}
            assert.match(msg[0].content,/create_page/);return JSON.stringify({tool:'create_page',args});
        }
        return '完成';}});
    assert.equal(calls,2);assert.equal(state.writes.length,1);assert.match(state.files['wiki/characters/麻美.md'],/## 核心设定/);
});
test('manual form submits to vault commit without a model',async()=>{
    const commits=[];let listener;
    const app={vcs:{activeVaultId:'v',activeHeadCommitId:'h',getActiveFiles:async()=>({})}, vaultManager:{},storage:{keys:async()=>[],set:async()=>{}},
        settingsStore:{get:()=>({agent:{permission:'auto'},api:{profiles:[]}})},commitFilesMutation:async m=>commits.push(m)};
    const form={querySelector:()=>({disabled:false}),addEventListener:(t,l)=>{if(t==='submit')listener=l;}};
    const host={querySelector:s=>s==='[data-create-form]'?form:null,querySelectorAll:()=>[]};
    await createAgentTab(app)(host);assert.match(host.innerHTML,/手动新建词条/);assert.equal(typeof listener,'function');
    const original=globalThis.FormData;try{globalThis.FormData=class {constructor(f){assert.equal(f,form);} [Symbol.iterator](){return Object.entries(page)[Symbol.iterator]();}};
        await listener({preventDefault(){},currentTarget:form});
    } finally {globalThis.FormData=original;}
    assert.equal(commits.length,1);assert.match(commits[0].filesMap[path],/两把椅子/);assert.equal(commits[0].source,'agent-edit');assert.equal(commits[0].expectedHeadId,'h');assert.equal(commits[0].expectedVaultId,'v');
});
test('manual form → vault transaction → real WASM page lookup; persists on checkout; duplicate does not commit',async(t)=>{
    const {MemoryStorageAdapter}=await import('../src/storage/adapter.js');
    const {VaultManager}=await import('../src/engine/vault-manager.js');const {MiniVCS}=await import('../src/storage/mini-vcs.js');
    const storage=new MemoryStorageAdapter();const vm=new VaultManager();await vm.init();t.after(()=>vm.dispose());
    const vcs=new MiniVCS(storage,vm);await vcs.initializeNewVault();
    const first=vcs.activeHeadCommitId;let listener,pointer;
    const app={vcs,storage,vaultManager:vm,settingsStore:{get:()=>({agent:{permission:'auto'},api:{profiles:[]}})},
        syncStatus:async()=>{},persistMetadataPointer:async p=>{pointer=p;}};
    const form={querySelector:()=>({disabled:false}),addEventListener:(type,l)=>{if(type==='submit')listener=l;}};
    const host={querySelector:s=>s==='[data-create-form]'?form:null,querySelectorAll:()=>[]};
    await createAgentTab(app)(host);
    const original=globalThis.FormData;try{
        globalThis.FormData=class{[Symbol.iterator](){return Object.entries(page)[Symbol.iterator]();}};
        const event={preventDefault(){},currentTarget:form};
        await listener(event);const saved=vcs.activeHeadCommitId;
        assert.notEqual(first,saved);assert.equal(pointer.head_commit,saved);
        await vcs.checkoutCommit(first);assert.ok(!vm.mainVault.listPages().some(p=>p.title===page.title));
        await vcs.checkoutCommit(saved);assert.ok(vm.mainVault.listPages().some(p=>p.title===page.title && p.category==='location'));
        assert.match((await vcs.getActiveFiles())[path],/两把椅子/);
        await listener(event);assert.equal(vcs.activeHeadCommitId,saved);
    }finally{globalThis.FormData=original;}
});
test('changed HEAD between duplicate scan and fallback commit leaves winning data untouched',async()=>{
    const writes=[];let listener,reads=0;
    const vcs={activeVaultId:'v',activeHeadCommitId:'h1',getActiveFiles:async()=>{reads++;return {};},
        getHeadCommit:async()=>{vcs.activeHeadCommitId='h2';return {commitId:'h2',vaultId:'v',tree:{[path]:'already-committed'}};},
        createCommit:async x=>{writes.push(x);}};
    const app={vcs,storage:{keys:async()=>[],set:async()=>{}},vaultManager:{},settingsStore:{get:()=>({agent:{permission:'auto'},api:{profiles:[]}})}};
    const form={addEventListener:(_,l)=>{listener=l;},querySelector:()=>({disabled:false})};
    await createAgentTab(app)({querySelector:s=>s==='[data-create-form]'?form:null,querySelectorAll:()=>[]});
    const orig=globalThis.FormData;try{globalThis.FormData=class{[Symbol.iterator](){return Object.entries(page)[Symbol.iterator]();}};
        await listener({preventDefault(){},currentTarget:form});
    }finally{globalThis.FormData=orig;}
    assert.equal(reads,2);assert.equal(vcs.activeHeadCommitId,'h2');assert.deepEqual(writes,[]);
});
test('existing Wiki editor button uses same duplicate checks and immutable displayed HEAD',async()=>{
    const {createWikiEditorPage}=await import('../src/ui/tab-wiki-editor.js');
    const existing=createGenericEntityTemplate({title:'Teahouse',category:'item',summary:'保持',aliases:['Tea Room']});
    const head={vaultId:'v',commitId:'h',tree:{}};
    const writes=[];
    const files={'wiki/items/Teahouse.md':existing};
    const vcs={activeVaultId:'v',activeHeadCommitId:'h',readTreeFiles:async()=>files};
    const app={vcs,commitFilesMutation:async m=>writes.push(m)};
    assert.equal((await createWikiEditorPage(app,head,page)).ok,false);
    assert.equal(writes.length,0);
    const result=await createWikiEditorPage(app,head,{...page,title:'书房'});
    assert.equal(result.ok,true);assert.equal(result.relPath,'wiki/locations/书房.md');
    assert.equal(writes[0].expectedHeadId,'h');assert.equal(writes[0].expectedVaultId,'v');assert.equal(writes[0].filesMap['wiki/items/Teahouse.md'],existing);
    vcs.activeHeadCommitId='other';await assert.rejects(createWikiEditorPage(app,head,page),/版本/);
    vcs.activeHeadCommitId='h';vcs.readTreeFiles=async()=>{vcs.activeVaultId='other-vault';return files;};
    await assert.rejects(createWikiEditorPage(app,head,page),/版本/);
    assert.equal(writes.length,1);
});
