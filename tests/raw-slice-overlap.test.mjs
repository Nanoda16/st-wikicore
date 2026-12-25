import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRawBatchMarkdown, makeRawRelPath, parseAndValidateChangeset } from '../src/write-path/extractor.js';
import { mergeChangeset, purgeFloorRangeFromFiles } from '../src/write-path/merger.js';
import { loadFloorEvidenceQuotes } from '../src/read-path/evidence-loader.js';
import { extractRawFloorRange } from '../src/agent/wiki-agent.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { computeFloorBoundaryAnchor } from '../src/engine/floors.js';
import { parseFloorBlockFromRawMarkdown } from '../src/engine/raw-slice.js';
import { readWikiFloorSource } from '../src/ui/tab-wiki-editor.js';

const orig = Array.from({ length: 6 }, (_, i) => ({ name: '叙述者', mes: `这是第${i + 1}楼独立内容。` }));
const newer = orig.map((m, i) => (i === 2 ? { ...m, mes: '她说：“红铜钥匙在北边柜子里。”' } : m));

async function compile(files, msgs, start, end) {
    return (await mergeChangeset({
        currentFiles: files,
        rawRelPath: makeRawRelPath(start, end),
        rawMarkdown: formatRawBatchMarkdown(msgs, start, end),
        floorRange: [start, end],
        changeset: parseAndValidateChangeset(JSON.stringify({ batch_id: 'batch', entity_ops: [] })),
        recompileRange: !!Object.keys(files).length
    })).nextFiles;
}

async function evidence(files, floor, live = [], floorOffset = 0) {
    return loadFloorEvidenceQuotes({
        requestedFloors: [floor],
        tree: files,
        readTreePathsFn: async (t, p) => Object.fromEntries(p.map((k) => [k, t[k]])),
        allMessages: live,
        floorOffset,
        queryText: '钥匙'
    });
}

test('不同区间重编保留双份原文，实时聊天 UID 精确消歧当前分支', async () => {
    const original = await compile({}, orig, 1, 6);
    const files = await compile(original, newer, 3, 4);
    assert.equal(files[makeRawRelPath(1, 6)], original[makeRawRelPath(1, 6)]);
    assert.ok(files[makeRawRelPath(3, 4)]);
    for (const tree of [files, Object.fromEntries(Object.entries(files).reverse())]) {
        const result = await evidence(tree, 3, newer);
        assert.equal(result.quotes.length, 1);
        assert.equal(result.quotes[0].relPath, makeRawRelPath(3, 4));
        assert.match(result.renderedText, /红铜钥匙/);
        assert.match(extractRawFloorRange({ files: tree, liveMessages: newer, startFloor: 3, endFloor: 3 }), /红铜钥匙/);
    }
    assert.equal((await evidence(files, 3, orig)).quotes[0].relPath, makeRawRelPath(1, 6));
    assert.equal((await evidence(files, 3, [...newer.slice(0, 2), { mes: '第三版本' }, ...newer.slice(3)])).quotes.length, 0);
});

test('无实时聊天时同内容重叠正常返回，内容冲突时诊断阻断不任意二选一', async () => {
    const original = await compile({}, orig, 1, 6);
    const files = await compile(original, newer, 3, 4);
    const conflicted = await evidence(files, 3, [{ mes: '新聊天' }], 6);
    assert.match(conflicted.blocked[0].reason, /冲突/);
    assert.equal(conflicted.quotes.length, 0);
    const maintenance = extractRawFloorRange({ files, liveMessages: [{ mes: '新聊天' }], floorOffset: 6, startFloor: 3, endFloor: 4 });
    assert.match(maintenance, /冲突/);
    assert.doesNotMatch(maintenance, /红铜钥匙/);
    assert.equal((await evidence(files, 4)).quotes.length, 1);
    assert.match(extractRawFloorRange({ files, liveMessages: [{ mes: '续写正文' }], floorOffset: 6, startFloor: 7, endFloor: 7 }), /续写正文/);
});

test('无祖先删楼对齐保留跨界切片有效前缀及原路径，旧提交 Blob 不变', async (t) => {
    const db = new MemoryStorageAdapter();
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(db, vm);
    const msgs = Array.from({ length: 30 }, (_, i) => ({ name: '讲述者', mes: `故事${i + 1}。` }));
    const path = makeRawRelPath(11, 30);
    const raw = formatRawBatchMarkdown(msgs, 11, 30);
    const before = await vcs.createCommit({
        vaultId: 'v',
        filesMap: { [path]: raw },
        floorRange: [11, 30],
        compiledThrough: 30,
        boundaryAnchor: computeFloorBoundaryAnchor(msgs, 30),
        activate: true
    });
    const result = await vcs.alignToFloorDrift(msgs.slice(0, 15), { purgeFn: purgeFloorRangeFromFiles });
    assert.equal(result.mode, 'purge_no_backup');
    assert.equal(result.safeFloor, 15);
    const after = await vcs.readTreeFiles(result.commit.tree);
    assert.ok(after[path]);
    assert.equal(parseFloorBlockFromRawMarkdown(after[path], 15).body, '故事15。');
    assert.equal(parseFloorBlockFromRawMarkdown(after[path], 16), null);
    assert.equal((await vcs.readTreeFiles(before.tree))[path], raw);
    assert.equal((await evidence(after, 15, msgs.slice(0, 15))).quotes.length, 1);
    assert.equal((await evidence(after, 16, msgs.slice(0, 15))).quotes.length, 0);
});

test('长楼层中段关键证据在 token 裁剪前能被检索命中', async () => {
    const long = { name: '讲述者', mes: '普通的晴空白云。'.repeat(500) + '她说：“红铜钥匙在北边柜子里。”' + '静静的晚风吹过。'.repeat(500) };
    const files = await compile({}, [long], 1, 1);
    const result = await evidence(files, 1, [long]);
    assert.match(result.renderedText, /红铜钥匙在北边柜子里/);
    assert.ok(result.totalTokens <= 280);
});

test('Wiki 溯源弹窗正确解析搬家偏移、重叠冲突与当前实时楼层回退', async () => {
    const old = await compile({}, orig, 1, 6);
    const files = await compile(old, newer, 3, 4);
    const live = [{ name: '续写者', mes: '迁移后第一楼' }];
    const head = { commitId: 'h', floorOffset: 6, tree: files };
    const app = {
        getMessages: () => live,
        vcs: {
            getHeadCommit: async () => head,
            readTreePaths: async (t, p) => Object.fromEntries(p.map((k) => [k, t[k]]))
        }
    };
    assert.match((await readWikiFloorSource(app, 3)).reason, /冲突/);
    assert.match((await readWikiFloorSource(app, 4)).entry.body, /独立内容/);
    assert.equal((await readWikiFloorSource(app, 7)).entry.body, '迁移后第一楼');
    assert.equal((await readWikiFloorSource(app, 8)).entry, null);
    head.floorOffset = 0;
    app.getMessages = () => newer;
    assert.match((await readWikiFloorSource(app, 3)).entry.body, /红铜钥匙/);
});
