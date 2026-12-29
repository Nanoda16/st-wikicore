import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { createCharacterTemplate, parsePageMarkdown } from '../src/engine/markdown-ast.js';
import { runCombinedLint } from '../src/write-path/rp-lint.js';
import { buildLintAgentPrompt } from '../src/ui/tab-review-history.js';
import { createAgentSession, WikiAgentTools, runAgentTurn } from '../src/agent/wiki-agent.js';
import { createLintReview, createLintAwareToolRunner, lintIssueKey, loadLintReviews } from '../src/agent/lint-review.js';
import { mergeEntityPages } from '../src/write-path/merger.js';

test('全库真实体检发现15项后的包装坏名：按精确路径核查、保留真实事实；手动合并正常未锁定人物页保留双方条目与正常别名', async (t) => {
    const storage=new MemoryStorageAdapter();
    const vm=new VaultManager();
    await vm.init();t.after(()=>vm.dispose());
    const vcs=new MiniVCS(storage,vm);await vcs.initializeNewVault();
    const files=await vcs.getActiveFiles();
    for(let i=1;i<=23;i++) files['wiki/lore/排查页'+i+'.md']=
        `---\ntitle: 排查页${i}\ncategory: lore\nsummary: 测试\n---\n## 摘要\n- 提及未建页 [[不存在${i}]]\n`;
    const oldPath='wiki/characters/[[空银子]].md', normalPath='wiki/characters/空银子.md';
    files[oldPath]=createCharacterTemplate({title:'[[空银子]]',aliases:['[[銀子]]','旧昵称[棋士]'],summary:'旧页档案',coreSetting:'旧包装页独立事实'});
    files[normalPath]=createCharacterTemplate({title:'空银子',aliases:['银[棋]'],summary:'裸名档案',coreSetting:'原正常页独立事实'});
    const head=await vcs.createCommit({filesMap:files,summary:'双页真实测试库'});
    const lint=runCombinedLint({stagingVault:vm.mainVault,currentFiles:files,nextFiles:files});
    const session=createAgentSession('全体检核查');
    session.lintReview=createLintReview(lint.issues,{vaultId:head.vaultId,head});
    const item=session.lintReview.items.find(x=>x.issue.code==='ENTITY_TITLE_WIKILINK');
    assert.ok(item && item.id>15,'真实全库体检的第15项之后仍应能核查坏名页');
    assert.deepEqual(Object.keys(item.pageHashes),[oldPath]);
    const prompt=buildLintAgentPrompt(lint.issues,{paged:true});
    assert.match(prompt,/不要仅凭名称删页/);
    const tools=new WikiAgentTools({vaultManager:vm.mainVault,getVaultId:()=>vcs.activeVaultId,
        getHeadFiles:()=>vcs.getActiveFiles(),permission:'readonly'});
    const run=createLintAwareToolRunner({review:session.lintReview,tools,storage,
        getHead:()=>vcs.getHeadCommit(),getVaultId:()=>vcs.activeVaultId,
        persistSession:()=>storage.set('agent_sessions',session.id,session)});
    const actions=[
        {name:'list_lint_issues',args:{offset:item.id-1,limit:1}},
        {name:'read_page',args:{page:normalPath,section:'核心设定'}},
        {name:'record_lint_review',args:{id:item.id,outcome:'no_change',reason:'错误地只读取了裸名正常页'}},
        {name:'read_page',args:{page:oldPath,section:'核心设定'}},
        {name:'record_lint_review',args:{id:item.id,outcome:'needs_change',reason:'双方各自含独立事实；需要用户核对合并，不能直接删坏名页'}}
    ];
    let i=0;
    await runAgentTurn({session,userText:prompt,initialProtocol:'native',tools:{run},
        callModel:async()=>i<actions.length?{toolCalls:[actions[i++]]}:'需核对后合并'});
    const messages=session.messages.filter(m=>m.role==='tool');
    assert.ok(messages[0].content.includes('实际词条路径：'+oldPath));
    assert.match(messages[1].content,/原正常页独立事实/);
    assert.match(messages[2].content,/需先读取/);
    assert.match(messages[3].content,/旧包装页独立事实/);
    assert.equal(session.lintReview.decisions[item.id].outcome,'needs_change');
    assert.equal((await loadLintReviews(storage,head.vaultId))[lintIssueKey(item.issue)],undefined);
    assert.equal((await vcs.getHeadCommit()).commitId,head.commitId);
    assert.deepEqual(await vcs.getActiveFiles(),files,'助手核查不能自动删除旧页或写坏名页');
    // Explicit ordinary manual merge, not an assistant action or a blanket migration.
    const merged=mergeEntityPages(files,{sourceRelPath:oldPath,targetRelPath:normalPath});
    assert.equal(merged.nextFiles[oldPath],undefined);
    const dst=merged.nextFiles[normalPath];
    assert.match(dst,/原正常页独立事实/);
    assert.match(dst,/旧包装页独立事实/);
    const ali=parsePageMarkdown(dst).frontmatter.aliases;
    assert.ok(ali.includes('銀子')&&ali.includes('旧昵称[棋士]')&&ali.includes('银[棋]'));
    assert.ok(!ali.includes('[[空银子]]')&&!ali.includes('[[銀子]]')&&!ali.includes('空银子'));
    const staging=vm.createStagingVault();
    try {
        vm.loadFilesIntoVault(staging,merged.nextFiles);
        const after=runCombinedLint({stagingVault:staging,currentFiles:merged.nextFiles,nextFiles:merged.nextFiles});
        assert.ok(!after.issues.some(x=>x.code==='ENTITY_TITLE_WIKILINK'));
    } finally {staging.dispose();}
});
