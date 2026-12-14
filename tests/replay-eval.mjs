// 离线回放评测脚本（纯合成脱敏长程回放样本，不涉及任何真实用户聊天记录）：
// 固定注入预算，对比「纯本地检索」「本地 + 原文引文证据」「本地 + 条件式决策路由」的命中率、POV 拦截率与耗时分位数。
// 用法：node tests/replay-eval.mjs，追加 --benchmark 预热 3 轮后统计 20 轮

import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { ReadPipeline } from '../src/read-path/interceptor.js';
import { computeMessageUid } from '../src/write-path/extractor.js';
import { LOOPS_LEDGER_PATH, serializeLedger } from '../src/engine/loop-ledger.js';

function percentile(arr, p) {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
    return sorted[idx];
}

function buildSyntheticLongCampaign() {
    const floor12Msg = {
        name: '林雪',
        send_date: '2026-01-01 20:00',
        mes: '她压低声音说道：“暗号是残月照松影，半夜三更到旧码头西侧石碑下碰头，别带其他人。”<status>HP:100</status>'
    };
    const floor45Msg = {
        name: '沈清',
        send_date: '2026-01-05 23:30',
        mes: '沈清独自站在暗室中冷笑，心中暗想：镇宗宝鼎的钥匙其实藏在掌门书房暗格里。'
    };

    const allMessages = Array.from({ length: 120 }, (_, i) => {
        if (i === 11) return floor12Msg;
        if (i === 44) return floor45Msg;
        return {
            name: i % 2 === 0 ? '主角' : '林雪',
            send_date: `2026-01-${String(Math.floor(i / 4) + 1).padStart(2, '0')} 12:00`,
            mes: `第 ${i + 1} 楼日常推进对话。`
        };
    });

    const files = {
        'wiki/_meta/canon.md': '---\ntitle: 世界观\ncategory: _meta\n---\n## 铁律\n- 严禁剧透未在场机密',
        'wiki/_meta/state.md': '---\ntitle: 当前状态\ncategory: _meta\n---\n## 当前在场角色\n- [[林雪]]\n- [[主角]]',
        'wiki/_meta/foreshadowing.md': '---\ntitle: 伏笔\ncategory: _meta\n---\n## 未回收伏笔\n- [fs-001][F12] 查明旧码头接头人的真实身份',
        [LOOPS_LEDGER_PATH]: serializeLedger({
            version: 1,
            updatedThrough: 120,
            items: [
                { id: 'fs-001', kind: 'foreshadow', scope: 'long_term', owners: ['林雪'], text: '查明旧码头接头人的真实身份', status: 'open', pinned: true, createdFloor: 12, lastProgressedFloor: 12 },
                { id: 'lp-002', kind: 'promise', scope: 'immediate', owners: ['林雪'], text: '去东市买桂花糕', status: 'expired', closedFloor: 105, createdFloor: 80, lastProgressedFloor: 80 }
            ]
        }),
        'wiki/characters/林雪.md': [
            '---', 'title: 林雪', 'category: character', 'tier: core', 'aliases:', '  - 师姐', 'summary: 青云宗核心弟子', '---',
            '## 当前状态', '- 所在地：山门客栈',
            '## 已知事实',
            '- [F12] 与主角在旧码头约定接头暗号与时间 cite:raw/chats/f0001-0020.md#F0012',
            '- [F95] 与主角在山门客栈落脚'
        ].join('\n'),
        'wiki/characters/沈清.md': [
            '---', 'title: 沈清', 'category: character', 'tier: major', 'summary: 外门长老', '---',
            '## 已知事实', '- [F30] 曾主持宗门大比',
            '## 秘密', '- [F45] 私藏镇宗宝鼎钥匙线索 cite:raw/chats/f0041-0060.md#F0045'
        ].join('\n'),
        'wiki/locations/旧码头.md': '---\ntitle: 旧码头\ncategory: location\nsummary: 城西荒废河埠\n---\n## 概况\n- 西侧有一座青石碑，是早年秘密接头点。',
        'raw/chats/f0001-0020.md': `# Raw Chat Slice F0001-F0020\n\n## F0012 | 林雪 | ${computeMessageUid(floor12Msg)}\n${floor12Msg.mes}\n`,
        'raw/chats/f0041-0060.md': `# Raw Chat Slice F0041-F0060\n\n## F0045 | 沈清 | ${computeMessageUid(floor45Msg)}\n${floor45Msg.mes}\n`
    };

    const cases = [
        { name: '普通日常推进', query: '我端起茶杯看着师姐笑了笑', secretMode: 'gm', expectInclude: ['林雪'], expectExclude: ['残月照松影'] },
        { name: '显式原话口令查证', query: '师姐，第12楼你说的接头暗号原话是什么？', secretMode: 'gm', expectInclude: ['残月照松影', '历史原话核对档案'], expectExclude: ['HP:100'] },
        { name: '追问原话自动锚点穿透', query: '当初在旧码头约定的暗号原话怎么说的？', secretMode: 'gm', expectInclude: ['残月照松影'], expectExclude: ['HP:100'] },
        { name: '严格 POV 拦截他人内心独白', query: '第45楼沈清当时说了什么？', secretMode: 'pov', expectInclude: [], expectExclude: ['镇宗宝鼎的钥匙'] },
        { name: '近期已作废反向防重提', query: '林雪我们接下来去哪？', secretMode: 'gm', expectInclude: ['近期已完结事项', '桂花糕'], expectExclude: [] }
    ];

    return { allMessages, files, cases };
}

async function main() {
    const vm = new VaultManager();
    await vm.init();
    const storage = new MemoryStorageAdapter();
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    const vcs = new MiniVCS(storage, vm);
    const { allMessages, files, cases } = buildSyntheticLongCampaign();
    await vcs.createCommit({
        vaultId: 'eval_vault',
        filesMap: files,
        floorRange: [1, 120],
        compiledThrough: 120,
        activate: true
    });

    const pipeline = new ReadPipeline({ vaultManager: vm, vcs, settingsStore });
    const latencies = [];
    let passed = 0;

    const benchmark = process.argv.includes('--benchmark');
    const warmup = benchmark ? 3 * cases.length : 0;
    const samples = (benchmark ? 20 : 1) * cases.length;
    for (let i = 0; i < warmup + samples; i++) {
        const tc = cases[i % cases.length];
        await settingsStore.setPath('injection.secretMode', tc.secretMode);
        const res = await pipeline.retrieveAndAssemble({
            queryText: tc.query,
            recentMessages: [{ is_user: true, mes: tc.query }],
            allMessages
        });
        if (i >= warmup) latencies.push(res.inspection.elapsedMs);
        const fullText = `${res.pinnedText}\n${res.recallText}`;
        const incOk = tc.expectInclude.every((kw) => fullText.includes(kw));
        const excOk = tc.expectExclude.every((kw) => !fullText.includes(kw));
        const ok = incOk && excOk;
        if (ok) passed++;
        if (!benchmark || !ok) console.log(`[Eval] ${ok ? 'PASS' : 'FAIL'} | ${tc.name} | ${res.inspection.elapsedMs.toFixed(2)}ms | quotes=${res.inspection.evidenceInfo?.quotes?.length || 0} blocked=${res.inspection.evidenceInfo?.blocked?.length || 0}`);
        if (!ok) {
            console.error('  expectInclude:', tc.expectInclude, 'expectExclude:', tc.expectExclude);
        }
    }

    console.log(`[Eval Summary] passed=${passed}/${warmup + samples} measured=${latencies.length} | p50=${percentile(latencies, 0.5).toFixed(2)}ms | p95=${percentile(latencies, 0.95).toFixed(2)}ms`);
    vm.dispose();
    if (passed !== warmup + samples) process.exit(1);
}

main().catch((err) => {
    console.error('[Eval] ERROR:', err);
    process.exit(1);
});
