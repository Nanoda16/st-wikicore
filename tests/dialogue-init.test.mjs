import test from 'node:test';
import assert from 'node:assert/strict';
import { VaultManager } from '../src/engine/vault-manager.js';
import { CORE_META_PATHS } from '../src/engine/markdown-ast.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { prescanCandidateEntities, startColdStartWizard } from '../src/migrate/cold-start.js';
import { formatRawBatchMarkdown } from '../src/write-path/extractor.js';

const labels = { characterName: '远航故事集', userName: '默认昵称', characterDescription: '尚未登场的幕后人' };
const messages = [
    { name: labels.characterName, mes: '「蓝港」迎来清晨。', is_user: false },
    { name: labels.userName, mes: '我叫北辰，刚到「蓝港」。', is_user: true }
];
const forbidden = /远航故事集|默认昵称|幕后人/;

test('新对话和旧档补录都只创建四个元文件，已绑定档案不重建', async t => {
    const vm = new VaultManager();
    await vm.init();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(new MemoryStorageAdapter(), vm);
    const chatMetadata = {};
    const first = await vcs.bindChatContext({ ...labels, chatMetadata, validFloorCount: 2 });
    const old = await vcs.createCommit({
        vaultId: first.commit.vaultId, parentId: first.commit.commitId,
        filesMap: { ...await vcs.readTreeFiles(first.commit.tree),
            'wiki/characters/远航故事集.md': '## 核心设定\n- 已有内容' }, activate: true
    });
    chatMetadata.wikicore = vcs.buildMetadataPointer(old);
    const cold = await startColdStartWizard({
        ...labels, vcs, messages, jobQueue: { enqueueRange: async job => [job] }
    });
    assert.equal(cold.jobs[0].endFloor, 2);
    for (const commit of [first.commit, cold.commit]) {
        const files = await vcs.readTreeFiles(commit.tree);
        assert.deepEqual(Object.keys(files).sort(), [...CORE_META_PATHS].sort());
        assert.doesNotMatch(JSON.stringify([files, commit.summary]), forbidden);
    }
    const restored = await vcs.bindChatContext({ chatMetadata, ...labels });
    assert.equal(restored.commit.commitId, old.commitId);
    assert.match((await vcs.getActiveFiles())['wiki/characters/远航故事集.md'], /已有内容/);
});

test('预扫只使用楼层正文中的重复称呼', () => {
    assert.deepEqual(prescanCandidateEntities(messages, labels), [{ name: '蓝港', category: 'lore', hits: 2 }]);
    assert.deepEqual(prescanCandidateEntities([], labels), []);
});

test('编译输入隔离宿主昵称，原文归档保留来源，正文中的真实同名不受影响', () => {
    const input = formatRawBatchMarkdown(messages, 1, 2, { sanitize: true });
    assert.doesNotMatch(input, forbidden);
    assert.match(input, /我叫北辰/);
    const archive = formatRawBatchMarkdown(messages, 1, 2);
    assert.match(archive, /远航故事集/);
    assert.match(archive, /默认昵称/);
    const named = [{ name: labels.characterName, mes: '书名就叫远航故事集。' }];
    assert.match(formatRawBatchMarkdown(named, 1, 1, { sanitize: true }), /书名就叫远航故事集/);
});
