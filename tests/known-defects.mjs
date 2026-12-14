import assert from 'node:assert/strict';
import { syncTimelineAnnotationsToCharacters as sync } from '../src/write-path/arc-compiler.js';

// 已知缺陷单独运行。修复时把对应断言移至正式回归套件。
const md = '---\ncategory: character\ntitle: 小林\n---\n## 已知事实\n- [F12] 小林今天在车站购买车票。';
const files = { 'wiki/characters/test.md': md };
assert.equal(sync(files, [{ floor: 12, kind: 'flashback', sourceLine: '小林今天回忆起童年游泳。' }]).movedFlashbacks, 1, 'Beta 3 复核误移');
assert.equal(sync(files, [{ floor: 12, kind: 'event', parallel: true, time: '清晨', sourceLine: '另一人在公园散步。' }]).taggedFacts, 1, 'Beta 3 复核误标');
console.log('已复现 2 个已知问题，由 Beta 3 处理');
