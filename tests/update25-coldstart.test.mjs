import test from 'node:test';
import assert from 'node:assert/strict';
import { startColdStartWizard } from '../src/migrate/cold-start.js';

test('手动冷启动途中老存档指针迟到：不写入替代指针、不排队、不动原元数据', async () => {
    const original={vault_id:'old',head_commit:'saved'};
    const chatMetadata={}; let saved=0,jobs=0;
    const vcs={async initializeNewVault(){chatMetadata.wikicore=original;return {commitId:'new'};},buildMetadataPointer(){throw Error('不应产生替代指针');}};
    await assert.rejects(startColdStartWizard({
        vcs,chatMetadata,jobQueue:{async enqueueRange(){jobs++;}},importLegacyCards:false,
        canInitialize:()=>!chatMetadata.wikicore,persistMetadata:async()=>{saved++;}
    }),/未覆盖/);
    assert.equal(chatMetadata.wikicore,original); assert.equal(saved,0);assert.equal(jobs,0);
});
