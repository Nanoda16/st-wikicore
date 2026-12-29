import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WikiAgentTools, runAgentTurn, createAgentSession,
    buildAgentMessages
} from '../src/agent/wiki-agent.js';
import { buildLintAgentPrompt } from '../src/ui/tab-review-history.js';
import {
    createLintReview, listLintReview, lintReviewRemaining, createLintAwareToolRunner,
    loadLintReviews, getCurrentLintReviews, removeLintReview, lintIssueKey
} from '../src/agent/lint-review.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { sha256HexSync } from '../src/storage/mini-vcs.js';
import { buildLegacyConflictChecklist } from '../src/migrate/cold-start.js';

const issueSet = Array.from({length: 37}, (_, i) => ({
    severity: i === 24 ? 'ERROR' : 'WARNING', code: 'ORPHAN_PAGE',
    page_id: `测试页${i + 1}`, detail: `核查问题 ${i + 1}`, line_number: i
}));
const pathOf = i => `wiki/lore/测试页${i}.md`;
const pageContent = i => `---\ntitle: 测试页${i}\ncategory: lore\n---\n# 测试页${i}\n\n## 摘要\n有效词条 ${i}\n`;
const files = Object.fromEntries(issueSet.map((_, i) => [pathOf(i + 1), pageContent(i + 1)]));
const tree = Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha256HexSync(c)]));

test('完整清单分页可达第37项，提示词无静默丢弃；旧摘要超过50张仍逐一体检', () => {
    const plain = buildLintAgentPrompt(issueSet);
    assert.match(plain, /核查问题 37/);
    const review = createLintReview(issueSet, { vaultId: 'A', head: {commitId:'1',tree} });
    const first = listLintReview(review, {offset:0,limit:15});
    assert.match(first.text, /#15 /);
    assert.match(first.text, /offset=15/);
    const second = listLintReview(review, {offset:15,limit:15});
    assert.match(second.text, /#30 /);
    assert.match(second.text, /offset=30/);
    const third = listLintReview(review, {offset:30,limit:15});
    assert.match(third.text, /#37 /);
    assert.match(third.text, /已到清单末尾/);
    assert.equal(review.items.length, 37);
    assert.equal(lintReviewRemaining(review), 37);
    assert.equal(buildLegacyConflictChecklist(Array.from({length:61},(_,i)=>({id:i,text:'死亡确认待核查'}))).length,61);
});

test('真实 Agent 工具入口：完整队列越过15，已核实元数据持久化且仅相关依据变化失效', async () => {
    const storage = await new MemoryStorageAdapter().init();
    let activeVaultId = 'A', raw = 'F3 词条有效';
    let head = { vaultId: activeVaultId, tree: {...tree}, commitId:'1' };
    const session = createAgentSession('体检');
    session.lintReview = createLintReview(issueSet, { vaultId: activeVaultId, head });
    const save = async () => storage.set('agent_sessions', session.id, JSON.parse(JSON.stringify(session)));
    const tools = new WikiAgentTools({
        getVaultId: () => activeVaultId,
        vaultManager: { listPages: () => issueSet.map((iss,i)=>({title:iss.page_id,relPath:pathOf(i+1)})) },
        getHeadFiles: async () => files, readRawRange: async () => raw, permission:'readonly'
    });
    const run = createLintAwareToolRunner({review:session.lintReview,tools,storage, getHead:async()=>head,
        getVaultId:()=>activeVaultId, persistSession:save});
    // 原生和纯文本通道共享真实 dispatch，保留记录不依赖对话摘要或模型口头报告。
    const operations = [
        ['list_lint_issues',{offset:0,limit:15}],
        ['record_lint_review',{id:1,outcome:'no_change',reason:'没读过不应成功'}],
        ['read_page',{page:'测试页1'}], ['read_raw',{startFloor:3,endFloor:3}],
        ['record_lint_review',{id:1,outcome:'no_change',reason:'原文证实有效孤立页',evidence:['raw:F3-F3']}],
        ['list_lint_issues',{offset:15,limit:15}],
        ['read_page',{page:'测试页16'}], ['record_lint_review',{id:16,outcome:'no_change',reason:'合理孤立词条'}],
        ['read_page',{page:'测试页25'}], ['replace_text',{page:'测试页25',oldText:'错误事实',newText:'正确事实'}], ['record_lint_review',{id:25,outcome:'needs_change',reason:'真实冲突待修'}],
        ['list_lint_issues',{offset:30,limit:15}],
        ['read_page',{page:'测试页37'}], ['record_lint_review',{id:37,outcome:'unable',reason:'原文缺失'}]
    ];
    let index=0;
    await runAgentTurn({ session, userText:buildLintAgentPrompt(issueSet,{paged:true}),
        initialProtocol:'fallback', maxRounds:32, tools:{run},
        callModel:async()=>index < operations.length ? JSON.stringify({tool:operations[index][0],args:operations[index++][1]}) : '核查了部分事项'
    });
    assert.equal(lintReviewRemaining(session.lintReview),33);
    assert.match(session.messages.find(m=>m.tool==='record_lint_review').content,/需先读取/);
    assert.match(session.messages.find(m=>m.tool==='replace_text').content,/只读/);
    const persisted=(await storage.get('agent_sessions',session.id)).lintReview;
    assert.equal(persisted.items.length,37);
    assert.equal(persisted.decisions[16].outcome,'no_change');
    const records=await loadLintReviews(storage,'A');
    assert.equal(Object.keys(records).length,2);
    assert.deepEqual(await loadLintReviews(storage,'B'),{});
    assert.equal((await getCurrentLintReviews(issueSet,records,{tree:head.tree,readRawRange:async()=>raw})).size,2);
    // unrelated commit and unrelated page edits do not clear accepted findings.
    head={...head,commitId:'2',tree:{...head.tree,[pathOf(9)]:sha256HexSync('new')}};
    assert.equal((await getCurrentLintReviews(issueSet,records,{tree:head.tree,readRawRange:async()=>raw})).size,2);
    // The original evidence and actual target page can separately invalidate the review.
    raw='旧证据已改';
    assert.equal((await getCurrentLintReviews(issueSet,records,{tree:head.tree,readRawRange:async()=>raw})).size,1);
    head.tree[pathOf(16)]=sha256HexSync('目标词条已改');
    assert.equal((await getCurrentLintReviews(issueSet,records,{tree:head.tree,readRawRange:async()=>raw})).size,0);
    assert.equal((await run('record_lint_review',{id:16,outcome:'no_change',reason:'过时证据'})).ok,false);
    activeVaultId='B';
    assert.equal((await run('record_lint_review',{id:1,outcome:'no_change',reason:'跨库'})).ok,false);
    activeVaultId='A';
    assert.equal((await run('record_lint_review',{id:1,outcome:'needs_change',reason:'重新核查发现真实冲突'})).ok,true);
    assert.equal(Object.keys(await loadLintReviews(storage,'A')).length,1);
    await removeLintReview(storage,'A',lintIssueKey(issueSet[15]));
    assert.equal(Object.keys(await loadLintReviews(storage,'A')).length,0);
    assert.match(buildAgentMessages(session,{protocol:'native'})[0].content,/完整|共 37 项/);
});

test('126 项在真实 Agent 单轮32步限制、提前汇报、API失败及会话重载后继续，兼容旧版200条对话缓存影响', async (t) => {
    const { lintReviewProgress, formatLintReviewProgress } = await import('../src/agent/lint-review.js');
    const { createAgentTab, recordTurnFailure } = await import('../src/ui/tab-agent.js');
    const all = Array.from({length:126},(_,i)=>({
        severity:'WARNING',code:'ORPHAN_PAGE',page_id:'批量页'+(i+1),detail:'检查项'+(i+1)
    }));
    const pages = all.map((issue,i)=>({ title:issue.page_id,relPath:'wiki/lore/'+issue.page_id+'.md'}));
    const contents = Object.fromEntries(pages.map(p=>[p.relPath,'# '+p.title+'\n有效词条']));
    const head = {vaultId:'large',commitId:'seed',tree:Object.fromEntries(Object.entries(contents).map(([p,c])=>[p,sha256HexSync(c)]))};
    const storage = await new MemoryStorageAdapter().init();
    let session = createAgentSession('大库体检');
    session.vaultId = head.vaultId;
    session.lintReview = createLintReview(all,{vaultId:head.vaultId,head});
    const save = async () => {
        // Reproduce old beta.2's record-count cap on reloaded sessions; newer versions preserve the full transcript.
        if(session.messages.length>200) session.messages=session.messages.slice(-200);
        await storage.set('agent_sessions',session.id,JSON.parse(JSON.stringify(session)));
    };
    const listAll=listLintReview(session.lintReview,{offset:0,limit:126});
    assert.match(listAll.text,/#126 /,'显式请求完整清单无固定上限');
    const tools = new WikiAgentTools({getVaultId:()=>head.vaultId,getHeadFiles:async()=>contents,
        vaultManager:{listPages:()=>pages},permission:'readonly'});
    let rounds=0, maxStops=0, exits=0, failed=false;
    const encountered=new Set();
    while(lintReviewRemaining(session.lintReview)) {
        rounds++;
        // No model memory is relied on: it only receives the system prompt and actual list tool output.
        const run=createLintAwareToolRunner({review:session.lintReview,tools,storage,getHead:async()=>head,
            getVaultId:()=>head.vaultId,persistSession:save});
        let first=true, callsThisRun=0, readTarget=null, onPage=[];
        const callModel=async ()=>{
            callsThisRun++;
            if (first) {
                first=false;
                return JSON.stringify({tool:'list_lint_issues',args:{}});
            }
            const last=session.messages.at(-1);
            if(last?.tool==='list_lint_issues') {
                onPage=last.content.split('\n').flatMap(line=>{
                    const m=line.match(/^#(\d+) \[未核查\]/);
                    return m?[Number(m[1])]:[];
                });
                assert.ok(onPage.length,'默认列表必须直达未反馈项而非重扫旧清单');
            }
            // Stop once after a short run (model returned prose) and once after initial tools with an API failure.
            if(rounds===2 && callsThisRun===5) return '稍后继续';
            if(rounds===3 && callsThisRun===3) throw Error('模拟副模型断线');
            if(readTarget!=null && last?.tool==='read_page'){
                const id=readTarget;
                readTarget=null;
                const outcome=id===25?'needs_change':id===71?'unable':'no_change';
                return JSON.stringify({tool:'record_lint_review',args:{id,outcome,reason:'核查记录 '+id}});
            }
            while(onPage.length&&session.lintReview.decisions[onPage[0]]) onPage.shift();
            if(onPage.length){
                readTarget=onPage.shift();
                encountered.add(readTarget);
                return JSON.stringify({tool:'read_page',args:{page:all[readTarget-1].page_id}});
            }
            if(lintReviewRemaining(session.lintReview)) return JSON.stringify({tool:'list_lint_issues',args:{}});
            return '反馈完毕';
        };
        try {
            const res=await runAgentTurn({session,userText:'核查下一批',initialProtocol:'fallback',tools:{run},callModel,maxRounds:32});
            if(res.hitMaxRounds) maxStops++; else exits++;
        } catch(err) {
            assert.match(err.message,/模拟副模型断线/);
            assert.ok(readTarget && !session.lintReview.decisions[readTarget], '只读了词条但未写结论的失败项仍待核查');
            recordTurnFailure(session,'核查下一批',err,true);
            assert.equal(session.failure.retryText,'');
            failed=true;
        }
        await save();
        session=await storage.get('agent_sessions',session.id);
        assert.equal(session.lintReview.items.length,126);
        assert.ok(rounds<20,'跨多轮应能持续推进，而不是总从第1项开始');
        if(rounds===3) {
            assert.ok(lintReviewRemaining(session.lintReview)>0);
            const resume=listLintReview(session.lintReview).text;
            const next=session.lintReview.items.find(x=>!session.lintReview.decisions[x.id]).id;
            assert.match(resume,new RegExp('#'+next+' \\[未核查\\]'));
            const app={
                vcs:{activeVaultId:'large'}, vaultManager:{},
                storage, settingsStore:{get:()=>({agent:{},api:{profiles:[]}})}
            };
            const host={querySelector:()=>null,querySelectorAll:()=>[]};
            await createAgentTab(app)(host);
            assert.match(host.innerHTML,/未反馈 \d+ 项/);
            assert.match(host.innerHTML,/待处理或复检/);
            assert.match(host.innerHTML,/data-agent="continue-turn"/);
        }
    }
    const progress=lintReviewProgress(session.lintReview);
    assert.deepEqual(progress,{total:126,unreviewed:0,no_change:124,needs_change:1,unable:1});
    assert.equal(encountered.size,126);
    assert.ok(maxStops>0 && exits>0 && failed);
    t.diagnostic(`实际 ${rounds} 轮；${maxStops} 轮命中32步上限；${exits} 轮自然/提前结束；1轮断线后恢复；${encountered.size}项全部可达`);
    const records=await loadLintReviews(storage,head.vaultId);
    assert.equal(Object.keys(records).length,124);
    assert.equal(records[lintIssueKey(all[24])],undefined);
    assert.equal(records[lintIssueKey(all[70])],undefined);
    assert.match(formatLintReviewProgress(session.lintReview),/待处理或复检 1 项 \/ 无法核实 1 项/);
    assert.match(listLintReview(session.lintReview,{offset:24,limit:1}).text,/#25 \[needs_change\]/);
    assert.match(listLintReview(session.lintReview,{offset:70,limit:1}).text,/#71 \[unable\]/);
});
