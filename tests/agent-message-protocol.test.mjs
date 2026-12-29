import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentSession, runAgentTurn, buildAgentMessages, compactAgentSession } from '../src/agent/wiki-agent.js';
import { createLintReview, createLintAwareToolRunner, lintReviewRemaining } from '../src/agent/lint-review.js';
import { chatCompletionTurn } from '../src/write-path/api-client.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';

function nativeRecord(id, group, content, assistantContent='') {
    return {
        role:'tool', tool:'read_page', content, toolCallId:id,turnGroupId:group,assistantContent,
        rawArguments:JSON.stringify({page:id}),callJson:JSON.stringify({tool:'read_page',args:{page:id}})
    };
}

// Enforce the observable API contract. This is a local strict gateway, not a claim about the user's actual upstream implementation.
function checkTurns(payload) {
    const messages=payload.messages;
    assert.equal(messages[0]?.role,'system');
    assert.equal(messages[1]?.role,'user','first history turn must be user');
    for(let i=1;i<messages.length;i++) {
        const m=messages[i],prev=messages[i-1];
        if(m.role==='assistant' && m.tool_calls?.length) {
            assert.ok(payload.tools?.length,'native assistant calls sent without tools');
            assert.ok(['user','tool'].includes(prev.role),'function call turn must follow a user or function response turn');
            const batch=messages.slice(i+1,i+1+m.tool_calls.length);
            assert.deepEqual(batch.map(x=>[x.role,x.tool_call_id]),m.tool_calls.map(x=>['tool',x.id]));
            i+=m.tool_calls.length;
            continue;
        }
        assert.notEqual(m.role,'tool','orphan native function response');
        if(m.role==='assistant' || m.role==='user') assert.notEqual(prev.role,m.role,'adjacent same plain roles');
    }
    if(!payload.tools?.length) assert.ok(messages.every(m=>m.role!=='tool'&&!m.tool_calls),'fallback contains native tool structures');
}
function response(status, body) {
    return {ok:status>=200&&status<300,status,headers:{get:()=>null},text:async()=>JSON.stringify(body)};
}
const protocolError='Please ensure that function call turn comes immediately after a user turn or after a function response turn.';
function mockStrictGateway(responder,{rejectTools=false}={}) {
    const payloads=[],errors=[],urls=[];
    return {payloads,errors,urls,fetchImpl:async(url,init)=>{
        urls.push(url);
        const payload=JSON.parse(init.body);
        payloads.push(payload);
        try{checkTurns(payload);}catch(e){errors.push(e.message);return response(400,{error:{code:3,message:protocolError}});}
        if(rejectTools&&payload.tools?.length)return response(400,{error:{message:'tools unsupported'}});
        return response(200,{choices:[{message:responder(payload,payloads.length),finish_reason:'stop'}]});
    }};
}
function modelCall(gateway,extra={}) {
    return (messages,{tools,signal,fallbackMessages}={})=>chatCompletionTurn({
        profile:{baseUrl:'https://local-fixture.invalid/v1',model:'mock-gemini',maxTokens:4096,retries:0},
        apiKey:'fixture-only',messages,tools,signal,fallbackMessages,fetchImpl:gateway.fetchImpl,...extra
    });
}

test('旧版200条盲切后以原生工具响应开头：真实 Agent→API 严格网关需保留结果并恢复首个合法用户轮',async()=>{
    const session=createAgentSession('旧版恢复');
    // Recreate a saved 326-entry audit after the old cap removed the opening user turn and first result of one group.
    session.lintReview=createLintReview(Array.from({length:326},(_,i)=>({page_id:'页'+(i+1),severity:'WARNING',code:'ORPHAN_PAGE',detail:'检查项'+(i+1)})),{vaultId:'vault'});
    for(let i=1;i<=200;i++)session.lintReview.decisions[i]={outcome:i<=64?'no_change':'needs_change',reason:'已反馈'};
    session.messages=[nativeRecord('remain_2','old_group','较早工具结果甲'),nativeRecord('remain_3','old_group','较早工具结果乙'),{role:'assistant',content:'旧核查阶段结束'}];
    const gateway=mockStrictGateway((payload,n)=>({content:n===1?'继续核查完成':'完成'}));
    const result=await runAgentTurn({session,userText:'接着继续执行',tools:{run:async()=>({ok:true,text:'ok'})},callModel:modelCall(gateway)});
    assert.equal(result.protocol,'native');
    assert.deepEqual(gateway.errors,[]);
    checkTurns(gateway.payloads[0]);
    assert.deepEqual(gateway.payloads[0].messages.filter(m=>m.role==='tool').map(m=>m.content),['较早工具结果甲','较早工具结果乙']);
    assert.equal(lintReviewRemaining(session.lintReview),126);
    assert.equal(session.lintReview.items.length,326);
    assert.equal(Object.keys(session.lintReview.decisions).length,200);
});

test('上下文压缩切入并行组时，真实 harness 继续原生调用，保留完整组与摘要内容',async()=>{
    const session=createAgentSession('压缩后的旧会话');
    session.messages=[
        {role:'user',content:'原核查目标'}, {role:'assistant',content:'早期答复'},
        {role:'user',content:'继续查三页'},
        nativeRecord('a','parallel','甲结果','正在查询三页'),
        nativeRecord('b','parallel','乙结果'),
        nativeRecord('c','parallel','丙结果'),
        {role:'assistant',content:'上一轮结论'}
    ];
    await compactAgentSession({session,keepRecent:3,callModel:async()=> '这是保留旧核查目标的摘要内容和阶段性已完成事实，需要继续下一批。'});
    const gateway=mockStrictGateway(()=>({content:'后续核查完成'}));
    await runAgentTurn({session,userText:'继续',tools:{run:async()=>({ok:true,text:'ok'})},callModel:modelCall(gateway)});
    assert.deepEqual(gateway.errors,[]);
    const m=gateway.payloads[0].messages;
    assert.ok(m.some(row=>String(row.content).includes('保留旧核查目标')));
    assert.deepEqual(m.filter(row=>row.role==='tool').map(row=>row.content),['甲结果','乙结果','丙结果']);
    assert.equal(m.find(row=>row.tool_calls).tool_calls.length,3);
    assert.ok(String(m.find(row=>row.tool_calls).content).includes('正在查询三页'));
});

test('原生工具已在旧历史使用，网关能力降级必须同时转换完整历史，避免剥 tools 而留下 functionCalls',async()=>{
    const session=createAgentSession('接口降级');
    session.messages=[{role:'user',content:'旧任务'},
        nativeRecord('oldcall','old','历史证据结果','旧助手说明'),{role:'assistant',content:'上一轮阶段总结'}];
    const gateway=mockStrictGateway(()=>({content:'兼容通道核查完成'}),{rejectTools:true});
    const result=await runAgentTurn({session,userText:'继续',tools:{run:async()=>({ok:true,text:'ok'})},callModel:modelCall(gateway)});
    assert.deepEqual(gateway.errors,[]);
    assert.equal(result.protocol,'fallback');
    assert.equal(gateway.payloads.length,2,'成功切换协议后不重复发请求');
    const fallback=gateway.payloads[1];
    assert.ok(!fallback.tools);
    assert.ok(fallback.messages[0].content.includes('回复格式'));
    assert.ok(fallback.messages.some(row=>String(row.content).includes('历史证据结果')));
    assert.ok(fallback.messages.some(row=>String(row.content).includes('旧助手说明')));
    assert.ok(fallback.messages.some(row=>String(row.content).includes('oldcall')));
    assert.ok(fallback.messages.every(row=>row.role!=='tool'&&!row.tool_calls));
});

test('会话保存保留超过200条消息和全部体检状态，不裁断并行工具组；旧会话重载不修改已存记录',async()=>{
    const {persistAgentSession}=await import('../src/ui/tab-agent.js');
    const storage=await new MemoryStorageAdapter().init();
    const session=createAgentSession('长期核查');
    session.lintReview=createLintReview(Array.from({length:326},(_,i)=>({page_id:'页'+(i+1)})),{vaultId:'v'});
    session.messages.push({role:'user',content:'最初目标'});
    for(let i=0;i<230;i++)session.messages.push(nativeRecord('id'+i,'group'+i,'结果'+i));
    const old=JSON.stringify(session.messages);
    await persistAgentSession(storage,session,'v');
    const reloaded=await storage.get('agent_sessions',session.id);
    assert.equal(reloaded.messages.length,231);
    assert.equal(JSON.stringify(reloaded.messages),old);
    assert.equal(reloaded.lintReview.items.length,326);
    checkTurns({tools:[{}],messages:buildAgentMessages(reloaded,{protocol:'native'})});
    assert.equal(JSON.stringify(reloaded.messages),old,'request projection does not mutate persisted history');
});

test('历史普通助手文字紧接原生函数组：合并同一模型轮并保留文字和响应',()=>{
    const session={messages:[{role:'user',content:'核查任务'},{role:'assistant',content:'中间说明'},
        nativeRecord('x','g','真实响应','函数说明'),{role:'user',content:'继续'}]};
    const messages=buildAgentMessages(session,{protocol:'native'});
    checkTurns({tools:[{}],messages});
    assert.match(messages.find(x=>x.tool_calls).content,/中间说明\n\n函数说明/);
    assert.equal(messages.find(x=>x.role==='tool').content,'真实响应');
});

test('真实维护助手 UI 读取旧失败会话，点击 retry 经酒馆代理使用正确原生历史和纯文本降级',async()=>{
    const {createAgentTab}=await import('../src/ui/tab-agent.js');
    const storage=await new MemoryStorageAdapter().init();
    const session=createAgentSession('旧失败会话');
    session.vaultId='v';session.updatedAt=1234;
    session.failure={retryText:'接着继续执行',error:'API 请求失败 (400): '+protocolError};
    session.messages=[nativeRecord('legacy','legacy_group','旧工具响应'),{role:'assistant',content:'上一阶段结论'}];
    session.lintReview=createLintReview(Array.from({length:326},(_,i)=>({page_id:'页'+(i+1)})),{vaultId:'v'});
    for(let i=1;i<=200;i++)session.lintReview.decisions[i]={outcome:i<=64?'no_change':'needs_change',reason:'旧结果'};
    await storage.set('agent_sessions',session.id,session);
    const gateway=mockStrictGateway(()=>({content:'已通过兼容协议继续'}),{rejectTools:true});
    // Only the known retry control is needed here; actual tab renderer, callbacks, storage and API path are exercised.
    const retry={addEventListener:(type,handler)=>{if(type==='click')retry.click=handler;}};
    const host={querySelector:selector=>selector==='[data-agent="retry"]'?retry:null,querySelectorAll:()=>[]};
    const profile={id:'p',name:'fixture',baseUrl:'https://local-fixture.invalid/v1',model:'mock-gemini',retries:0};
    const app={storage,vcs:{activeVaultId:'v'},vaultManager:{mainVault:null},fetchImpl:gateway.fetchImpl,
        settingsStore:{get:()=>({agent:{permission:'readonly',autoCompact:false},api:{profiles:[profile],connectionMode:'direct',useStProxy:true}}),
            getProfileForTask:()=>profile,getApiKey:async()=>''}};
    const prevWindow=globalThis.window;
    globalThis.window={SillyTavern:{getContext:()=>({getRequestHeaders:()=>({'X-Fixture-Host':'proxy'})})}};
    try {
        await createAgentTab(app)(host);
        assert.match(host.innerHTML,/data-agent="retry"/);
        await retry.click();
        const saved=await storage.get('agent_sessions',session.id);
        assert.deepEqual(gateway.errors,[]);
        assert.equal(gateway.payloads.length,2);
        assert.ok(gateway.urls.every(url=>url.startsWith('/proxy/')));
        assert.equal(saved.failure,undefined);
        assert.equal(saved.protocol,'fallback');
        assert.ok(saved.messages.some(m=>m.content==='旧工具响应'));
        assert.equal(saved.lintReview.items.length,326);
        assert.equal(lintReviewRemaining(saved.lintReview),126);
        assert.match(host.innerHTML,/未反馈 126 项/);
        assert.match(host.innerHTML,/data-agent="continue-turn"/);
    } finally {globalThis.window=prevWindow;}
});

test('宿主 Profile 纯文本通道读取同一旧原生会话，不将 tool_calls 透传给宿主',async()=>{
    const {createAgentTab}=await import('../src/ui/tab-agent.js');
    const storage=await new MemoryStorageAdapter().init();
    const session=createAgentSession('宿主续接');
    session.vaultId='v';session.updatedAt=1234;
    session.failure={retryText:'继续',error:'旧错误'};
    session.messages=[nativeRecord('legacy','legacy_group','旧原生工具响应','旧模型说明')];
    await storage.set('agent_sessions',session.id,session);
    const retry={addEventListener:(type,h)=>{if(type==='click')retry.click=h;}};
    const host={querySelector:s=>s==='[data-agent="retry"]'?retry:null,querySelectorAll:()=>[]};
    const profile={id:'p',name:'fixture',model:'mock',stProfileId:'fixture-id'};
    let got;
    const app={storage,vcs:{activeVaultId:'v'},vaultManager:{mainVault:null},
        getStContext:()=>({ConnectionManagerRequestService:{sendRequest:async(id,messages)=>{got={id,messages};return '兼容成功';}}}),
        settingsStore:{get:()=>({agent:{permission:'readonly',autoCompact:false},api:{profiles:[profile],connectionMode:'st_profile',useStProxy:false}}),getProfileForTask:()=>profile,getApiKey:async()=>''}};
    await createAgentTab(app)(host);
    await retry.click();
    assert.equal(got.id,'fixture-id');
    checkTurns({messages:got.messages});
    assert.ok(got.messages.some(m=>String(m.content).includes('旧原生工具响应')));
    assert.ok(got.messages.some(m=>String(m.content).includes('旧模型说明')));
    assert.ok((await storage.get('agent_sessions',session.id)).messages.at(-1).content.includes('兼容成功'));
});
