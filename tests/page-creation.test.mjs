import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createManualPage,
    findConflictingEntity,
    normalizeEntryBullets,
    parseAliasesInput,
    buildNewPageMarkdown
} from '../src/ui/create-page-dialog.js';
import {
    WikiAgentTools,
    AGENT_WRITE_TOOLS,
    runAgentTurn,
    createAgentSession
} from '../src/agent/wiki-agent.js';
import { createAgentTab } from '../src/ui/tab-agent.js';
import { parsePageMarkdown, createGenericEntityTemplate } from '../src/engine/markdown-ast.js';

const BASE_PAGE = {
    title: 'Tea Room',
    category: 'location',
    summary: '西窗临河的旧茶室',
    body: '西窗临河\n两把木椅'
};
const BASE_PATH = 'wiki/locations/Tea-Room.md';

function makeAgentFixture(permission = 'ask') {
    const state = { files: {}, vault: 'test', writes: [] };
    const tools = new WikiAgentTools({
        permission,
        getVaultId: () => state.vault,
        getHeadFiles: async () => state.files,
        vaultManager: {
            listPages: () => Object.entries(state.files)
                .filter(([, md]) => typeof md === 'string')
                .map(([relPath, md]) => ({ ...parsePageMarkdown(md).frontmatter, relPath }))
        },
        saveFiles: async (partial, summary, titles) => {
            state.writes.push({ partial, summary, titles });
            for (const [k, v] of Object.entries(partial)) {
                if (v === null) delete state.files[k];
                else state.files[k] = v;
            }
        }
    });
    return {
        state,
        tools,
        create: (delta = {}) => tools.run('create_page', { ...BASE_PAGE, ...delta })
    };
}

test('normalizeEntryBullets：按行规范化、忽略空行、不产生 - - 且保留已带 - / * 的行', () => {
    assert.equal(normalizeEntryBullets(''), '');
    assert.equal(normalizeEntryBullets(null), '');
    assert.equal(normalizeEntryBullets('   \n\n\t  '), '');

    const mixed = [
        '',
        '  第一行纯文本  ',
        '- 已有横线前缀',
        '  * 已有星号前缀  ',
        '',
        '第四行继续',
        '- 再一条横线'
    ].join('\r\n');

    const normalized = normalizeEntryBullets(mixed);
    assert.equal(
        normalized,
        [
            '- 第一行纯文本',
            '- 已有横线前缀',
            '* 已有星号前缀',
            '- 第四行继续',
            '- 再一条横线'
        ].join('\n')
    );
    assert.doesNotMatch(normalized, /^-\s+-\s+/m);
    assert.doesNotMatch(normalized, /^-\s+\*\s+/m);
    assert.equal(normalizeEntryBullets(normalized), normalized);
});

test('buildNewPageMarkdown：人物与非人物模板均不拼出 - - 或 - *，且写入别名', () => {
    const locMd = buildNewPageMarkdown({
        title: '青石书屋',
        category: 'location',
        summary: '城北旧书屋',
        aliases: ['旧书屋', '北城书铺'],
        body: '- 门前有两盏纸灯\n* 柜台在东侧\n二楼常年锁着'
    });
    const parsedLoc = parsePageMarkdown(locMd);
    assert.equal(parsedLoc.frontmatter.category, 'location');
    assert.deepEqual(parsedLoc.frontmatter.aliases, ['旧书屋', '北城书铺']);
    const coreLoc = parsedLoc.sections.find((s) => s.heading === '核心设定')?.content || '';
    assert.equal(coreLoc, '- 门前有两盏纸灯\n* 柜台在东侧\n- 二楼常年锁着');
    assert.doesNotMatch(coreLoc, /^-\s+[-*]\s+/m);

    const charMd = buildNewPageMarkdown({
        title: '苏晚晴',
        category: 'character',
        summary: '书屋掌柜',
        body: '性子沉静\n- 左手有旧疤'
    });
    const parsedChar = parsePageMarkdown(charMd);
    assert.equal(parsedChar.frontmatter.category, 'character');
    const coreChar = parsedChar.sections.find((s) => s.heading === '核心设定')?.content || '';
    assert.equal(coreChar, '- 性子沉静\n- 左手有旧疤');
});

test('parseAliasesInput：兼容中英文逗号分隔与 NFKC 去重', () => {
    assert.deepEqual(parseAliasesInput('晚晴，小苏, 晚晴 , 苏老板，'), ['晚晴', '小苏', '苏老板']);
    assert.deepEqual(parseAliasesInput(['Tea Room', 'ＴＥＡ　room', '旧茶馆']), ['Tea Room', '旧茶馆']);
});

test('findConflictingEntity：精准拦截重名、同路径与同别名并返回名称/分类/路径', () => {
    const existing = createGenericEntityTemplate({
        title: '茶壶',
        category: 'item',
        summary: '旧铜壶',
        aliases: ['Tea Room', '铜壶']
    });
    const files = { 'wiki/items/Teapot.md': existing };

    const byPath = findConflictingEntity(files, 'teapot');
    assert.ok(byPath);
    assert.equal(byPath.path, 'wiki/items/Teapot.md');
    assert.equal(byPath.title, '茶壶');
    assert.equal(byPath.category, 'item');
    assert.equal(byPath.categoryLabel, '物品');
    assert.equal(byPath.matchedBy, 'path');

    const byTitle = findConflictingEntity(files, '茶壶');
    assert.ok(byTitle);
    assert.equal(byTitle.path, 'wiki/items/Teapot.md');
    assert.equal(byTitle.matchedBy, 'title');

    const byExistingAlias = findConflictingEntity(files, 'ＴＥＡ_room');
    assert.ok(byExistingAlias);
    assert.equal(byExistingAlias.path, 'wiki/items/Teapot.md');
    assert.equal(byExistingAlias.matchedBy, 'alias');
    assert.match(byExistingAlias.reason, /wiki\/items\/Teapot\.md/);

    const byInputAlias = findConflictingEntity(files, '新地点', '北门, 铜壶');
    assert.ok(byInputAlias);
    assert.equal(byInputAlias.path, 'wiki/items/Teapot.md');
    assert.equal(byInputAlias.queryKind, 'alias');
    assert.equal(byInputAlias.queryValue, '铜壶');

    assert.equal(findConflictingEntity(files, '完全不同的新词条', ['新别名']), null);

    const unloaded = findConflictingEntity({ 'wiki/items/旧页.md': null }, '新词条');
    assert.ok(unloaded);
    assert.equal(unloaded.unloaded, true);
});

test('手动弹窗通道 createManualPage：不受 AI readonly/ask 限制，直接调用 commitFilesMutation 落盘', async () => {
    const commits = [];
    const files = {};
    const app = {
        vcs: {
            activeVaultId: 'v1',
            activeHeadCommitId: 'h1',
            getActiveFiles: async () => files
        },
        settingsStore: {
            get: () => ({ agent: { permission: 'ask' } })
        },
        commitFilesMutation: async (payload) => {
            commits.push(payload);
            Object.assign(files, payload.filesMap);
        }
    };

    const resAsk = await createManualPage(app, {
        title: '南山客栈',
        category: 'location',
        aliases: '老客栈，山脚驿站',
        summary: '进山前的歇脚处',
        body: '- 门口挂着旧灯笼\n* 掌柜姓周\n后院有马厩'
    });
    assert.equal(resAsk.ok, true);
    assert.equal(resAsk.relPath, 'wiki/locations/南山客栈.md');
    assert.equal(commits.length, 1);
    assert.equal(commits[0].source, 'manual-edit');
    assert.equal(commits[0].expectedHeadId, 'h1');
    assert.equal(commits[0].expectedVaultId, 'v1');
    const savedMd = commits[0].filesMap['wiki/locations/南山客栈.md'];
    assert.match(savedMd, /- 门口挂着旧灯笼\n\* 掌柜姓周\n- 后院有马厩/);
    assert.deepEqual(parsePageMarkdown(savedMd).frontmatter.aliases, ['老客栈', '山脚驿站']);

    // readonly 档下手动新建依然直接落盘
    app.settingsStore.get = () => ({ agent: { permission: 'readonly' } });
    const resReadonly = await createManualPage(app, {
        title: '玄铁令',
        category: 'item',
        summary: '旧帮信物'
    });
    assert.equal(resReadonly.ok, true);
    assert.equal(commits.length, 2);

    // 重名与同别名拦截，绝不覆盖
    const dup = await createManualPage(app, {
        title: '山脚驿站',
        category: 'location',
        summary: '试图覆盖'
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.conflict?.path, 'wiki/locations/南山客栈.md');
    assert.equal(commits.length, 2);
});

test('createManualPage：HEAD 或 vault 漂移时抛错拒绝写入', async () => {
    const writes = [];
    const vcs = {
        activeVaultId: 'v1',
        activeHeadCommitId: 'h1',
        readTreeFiles: async () => {
            vcs.activeHeadCommitId = 'h2';
            return {};
        }
    };
    const app = {
        vcs,
        commitFilesMutation: async (m) => writes.push(m)
    };
    await assert.rejects(
        createManualPage(app, BASE_PAGE, { expectedHead: { vaultId: 'v1', commitId: 'h1', tree: {} } }),
        /版本/
    );
    assert.equal(writes.length, 0);
});

test('AI create_page 工具严格受控于 readonly / ask / auto 三档权限，且校验字段与重名/同别名', async () => {
    assert.ok(AGENT_WRITE_TOOLS.includes('create_page'));

    // readonly 禁止
    const ro = makeAgentFixture('readonly');
    const roRes = await ro.create();
    assert.equal(roRes.ok, false);
    assert.equal(ro.state.writes.length, 0);

    // ask 仅挂起预览，不落盘；待确认时重复标题或别名均拦截；确认后落盘，拒绝则丢弃
    const ask = makeAgentFixture('ask');
    const pendingRes = await ask.create({ aliases: '西窗茶室，河畔小馆', body: '- 临河\n* 有木椅\n常卖青茶' });
    assert.equal(pendingRes.ok, true);
    assert.ok(pendingRes.pending);
    assert.match(pendingRes.text, /待确认/);
    assert.match(pendingRes.text, /Tea Room/);
    assert.equal(ask.state.writes.length, 0);

    assert.equal((await ask.create({ title: 'ＴＥＡ_room' })).ok, false);
    assert.equal((await ask.create({ title: '河畔小馆' })).ok, false);

    assert.equal(ask.tools.rejectPendingWrite(pendingRes.pending).ok, true);
    assert.equal(ask.state.writes.length, 0);

    const pendingRes2 = await ask.create({ body: '- 临河\n* 有木椅\n常卖青茶' });
    assert.equal((await ask.tools.confirmPendingWrite(pendingRes2.pending)).ok, true);
    assert.equal(ask.state.writes.length, 1);
    const md = ask.state.files[BASE_PATH];
    assert.match(md, /- 临河\n\* 有木椅\n- 常卖青茶/);
    assert.doesNotMatch(md, /^-\s+[-*]\s+/m);

    // auto 直接落盘，且仍拦截非法参数与重名/同别名
    const auto = makeAgentFixture('auto');
    for (const bad of [
        { category: 'raw' },
        { title: '../room' },
        { title: 'room.md' },
        { title: 'CON' },
        { title: '---' },
        { summary: 'x\ny' },
        { summary: '   ' },
        { body: 42 },
        { body: 'x'.repeat(20001) }
    ]) {
        assert.equal((await auto.create(bad)).ok, false);
    }
    assert.equal(auto.state.writes.length, 0);

    auto.state.files['wiki/items/OldCup.md'] = createGenericEntityTemplate({
        title: '旧茶杯',
        category: 'item',
        summary: '保持原样',
        aliases: ['Tea Room']
    });
    const dupRes = await auto.create();
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.text, /wiki\/items\/OldCup\.md/);
    assert.equal(auto.state.writes.length, 0);
});

for (const protocol of ['native', 'fallback']) {
    test(`runAgentTurn ${protocol} 通道调用 create_page 遵守 ask 审批并返回待确认`, async () => {
        const { state, tools } = makeAgentFixture('ask');
        let calls = 0;
        const args = { title: '麻美', category: 'character', summary: '新登场角色', body: '- 性格开朗\n爱喝红茶' };
        await runAgentTurn({
            session: createAgentSession(),
            userText: '请新建麻美词条',
            initialProtocol: protocol,
            tools,
            callModel: async (msgs, opts) => {
                if (++calls === 1) {
                    if (protocol === 'native') {
                        assert.ok(opts.tools.some((t) => t.function.name === 'create_page'));
                        return { toolCalls: [{ name: 'create_page', args }] };
                    }
                    assert.match(msgs[0].content, /create_page/);
                    return JSON.stringify({ tool: 'create_page', args });
                }
                return '已加入待确认清单';
            }
        });
        assert.equal(calls, 2);
        assert.equal(state.writes.length, 0);
        assert.equal(tools.pendingWrites.length, 1);
        assert.match(tools.pendingWrites[0].newContent, /- 性格开朗\n- 爱喝红茶/);
    });
}

test('tab-agent 移除聊天框上方裸建词条表单，顶栏提供统一 + 新建词条 按钮', async () => {
    const app = {
        vcs: { activeVaultId: 'v', activeHeadCommitId: 'h', getActiveFiles: async () => ({}) },
        vaultManager: {},
        storage: { keys: async () => [], set: async () => {} },
        settingsStore: { get: () => ({ agent: { permission: 'ask' }, api: { profiles: [] } }) }
    };
    const host = {
        querySelector: () => null,
        querySelectorAll: () => []
    };
    await createAgentTab(app)(host);
    assert.doesNotMatch(host.innerHTML, /wc-agent-create/);
    assert.doesNotMatch(host.innerHTML, /data-create-form/);
    assert.match(host.innerHTML, /data-agent="create-page"/);
    assert.match(host.innerHTML, /\+ 新建词条/);
});

test('createManualPage 通过真实 MiniVCS 与 WASM VaultManager 落盘且可回滚', async (t) => {
    const { MemoryStorageAdapter } = await import('../src/storage/adapter.js');
    const { VaultManager } = await import('../src/engine/vault-manager.js');
    const { MiniVCS } = await import('../src/storage/mini-vcs.js');
    const storage = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(storage, vm);
    await vcs.initializeNewVault();
    const firstHead = vcs.activeHeadCommitId;
    let pointer = null;
    const app = {
        vcs,
        storage,
        vaultManager: vm,
        settingsStore: { get: () => ({ agent: { permission: 'readonly' }, api: { profiles: [] } }) },
        syncStatus: async () => {},
        persistMetadataPointer: async (p) => { pointer = p; }
    };

    const created = await createManualPage(app, {
        title: '雾港灯塔',
        category: 'location',
        aliases: '旧灯塔，海角塔',
        summary: '常年亮着黄灯的老灯塔',
        body: '- 塔身漆皮剥落\n顶层藏着旧海图'
    });
    assert.equal(created.ok, true);
    const savedHead = vcs.activeHeadCommitId;
    assert.notEqual(firstHead, savedHead);
    assert.equal(pointer.head_commit, savedHead);

    await vcs.checkoutCommit(firstHead);
    assert.ok(!vm.mainVault.listPages().some((p) => p.title === '雾港灯塔'));
    await vcs.checkoutCommit(savedHead);
    assert.ok(vm.mainVault.listPages().some((p) => p.title === '雾港灯塔' && p.category === 'location'));
    const md = (await vcs.getActiveFiles())[created.relPath];
    assert.match(md, /- 塔身漆皮剥落\n- 顶层藏着旧海图/);

    const dup = await createManualPage(app, {
        title: '海角塔',
        category: 'location',
        summary: '重复别名'
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.conflict?.path, created.relPath);
    assert.equal(vcs.activeHeadCommitId, savedHead);
});
