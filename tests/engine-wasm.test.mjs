import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import createWikiCoreModule from '../vendor/wikicore.mjs';

async function run() {
    console.log('[M1] 加载单线程 wikicore.wasm ...');
    const mod = await createWikiCoreModule();
    const vault = new mod.InMemoryWikiVault();

    // 1. 写入原始资料与含中文 [[双链]] / aliases / _meta 的页面
    vault.upsertRawSource('raw/chats/f0565-0584.md', 'a1b2c3d4e5f60001', 4096);

    const resLinxue = JSON.parse(vault.upsertPage(
        'wiki/characters/林雪.md',
        [
            '---',
            'title: 林雪',
            'category: character',
            'summary: 青云宗核心女修，持有残月玉佩',
            'aliases: [雪儿, 林师姐]',
            'tags: [青云宗, 盟友]',
            'status: alive',
            'first_floor: 12',
            'updated_through: 584',
            'sources: [raw/chats/f0565-0584.md@a1b2c3d4]',
            '---',
            '## 当前状态',
            '- 所在位置：[[藏经阁]]二层',
            '## 人际关系',
            '- [[主角]]：秘密盟友',
            '## 已知事实',
            '- [F571] 交出半枚[[残月玉佩]]达成同盟 cite:raw/chats/f0565-0584.md#F0571',
            '## 秘密',
            '- 身负血月教卧底密令'
        ].join('\n')
    ));
    assert.equal(resLinxue.ok, true);
    assert.equal(resLinxue.page_id, '林雪');
    assert.equal(resLinxue.aliases_count, 2);

    vault.upsertPage(
        'wiki/locations/藏经阁.md',
        [
            '---',
            'title: 藏经阁',
            'category: location',
            'summary: 青云宗存放秘籍的禁地',
            'aliases:',
            '  - 藏书楼',
            '  - 后山阁楼',
            '---',
            '## 核心设定',
            '常由[[林雪]]轮值看守。'
        ].join('\n')
    );

    vault.upsertPage(
        'wiki/items/残月玉佩.md',
        [
            '---',
            'title: 残月玉佩',
            'category: item',
            'summary: 刻有血月暗纹的半枚古玉',
            'aliases: [半枚残玉]',
            '---',
            '原归[[林雪]]所有。'
        ].join('\n')
    );

    vault.upsertPage(
        'wiki/characters/主角.md',
        [
            '---',
            'title: 主角',
            'category: character',
            'summary: 外门弟子',
            '---',
            '与[[林雪]]结盟。'
        ].join('\n')
    );

    // 枢纽元页面：链接全部角色，验证 exclude_categories: ['_meta'] 能否彻底过滤
    vault.upsertPage(
        'wiki/_meta/state.md',
        [
            '---',
            'title: 当前状态快照',
            'category: _meta',
            'summary: 林师姐 雪儿 正在藏经阁',
            '---',
            '在场：[[林雪]]、[[主角]]、[[藏经阁]]、[[残月玉佩]]。'
        ].join('\n')
    );

    const rebuildStats = JSON.parse(vault.rebuildIndex());
    assert.equal(rebuildStats.ok, true);
    assert.equal(rebuildStats.page_count, 5);

    // 2. 验证 getPage 返回完整中文双链、aliases、frontmatter、citations、sections
    const pageLinxue = JSON.parse(vault.getPage('林雪'));
    assert.equal(pageLinxue.found, true);
    assert.deepEqual(pageLinxue.aliases, ['雪儿', '林师姐']);
    assert.ok(pageLinxue.out_links.includes('藏经阁'));
    assert.ok(pageLinxue.out_links.includes('残月玉佩'));
    assert.ok(pageLinxue.in_links.includes('藏经阁'));
    assert.equal(pageLinxue.frontmatter.status, 'alive');
    assert.ok(pageLinxue.citations.length >= 1);
    assert.ok(pageLinxue.sections.length >= 4);

    // 3. 验证单层 aliases 高权检索 + _meta 排除过滤
    const searchAlias = JSON.parse(vault.search('林师姐 雪儿', 5, JSON.stringify({
        exclude_categories: ['_meta']
    })));
    assert.ok(searchAlias.hits.length > 0);
    assert.equal(searchAlias.hits[0].page_id, '林雪', '别名检索应将林雪排在首位');
    for (const h of searchAlias.hits) {
        assert.notEqual(h.category, '_meta', '_meta 枢纽页必须被排除');
    }

    const searchMultiAlias = JSON.parse(vault.search('后山阁楼 藏书楼', 3, JSON.stringify({
        exclude_categories: ['_meta']
    })));
    assert.equal(searchMultiAlias.hits[0].page_id, '藏经阁', '多行 YAML aliases 应能高权命中');

    // 4. 验证 runLint（默认忽略循环引用，林雪<->藏经阁互指不报环；写入断链后应检出 BROKEN_LINK）
    const lintClean = JSON.parse(vault.runLint(true));
    assert.equal(lintClean.error_count, 0, '合法库且忽略环时应为 0 ERROR');
    const lintWithCycles = JSON.parse(vault.runLint(false));
    assert.ok(
        lintWithCycles.issues.some((i) => i.code === 'CIRCULAR_REFERENCE'),
        'ignoreCircular=false 时应检出人物/地点互指环'
    );

    vault.upsertPage(
        'wiki/lore/断链测试.md',
        '---\ntitle: 断链测试\ncategory: lore\nsummary: 测试断链\n---\n引用不存在页面 [[未知秘境]] 与 cite:raw/chats/not-found.md#F999。\n'
    );
    const lintBroken = JSON.parse(vault.runLint(true));
    assert.ok(lintBroken.issues.some((i) => i.code === 'BROKEN_LINK'));
    assert.ok(lintBroken.issues.some((i) => i.code === 'MISSING_SOURCE'));
    assert.equal(vault.removePage('断链测试'), true);

    // 5. 验证 exportSnapshot / importSnapshot CRC32 二进制往返完全一致 & 损坏拦截
    const snapBytes = vault.exportSnapshot();
    assert.ok(snapBytes instanceof Uint8Array);
    assert.ok(snapBytes.byteLength > 64);

    const vault2 = new mod.InMemoryWikiVault();
    assert.equal(vault2.importSnapshot(snapBytes), true);
    const page2 = JSON.parse(vault2.getPage('林雪'));
    assert.equal(page2.found, true);
    assert.deepEqual(page2.aliases, ['雪儿', '林师姐']);
    assert.equal(page2.frontmatter.status, 'alive');
    assert.deepEqual(page2.out_links, pageLinxue.out_links);

    const searchAfterImport = JSON.parse(vault2.search('半枚残玉', 3, JSON.stringify({
        exclude_categories: ['_meta']
    })));
    assert.equal(searchAfterImport.hits[0].page_id, '残月玉佩');

    // 篡改一个字节应触发 CRC32 校验失败
    const corrupted = new Uint8Array(snapBytes);
    corrupted[40] ^= 0x55;
    const vaultBad = new mod.InMemoryWikiVault();
    assert.equal(vaultBad.importSnapshot(corrupted), false, 'CRC32 损坏的快照必须被拒绝');

    // 6. 千页规模模拟检索性能测试（硬验收：<5ms）
    const benchVault = new mod.InMemoryWikiVault();
    benchVault.upsertRawSource('raw/chats/f0001-1000.md', 'deadbeef00001111', 999999);
    const tBuild0 = performance.now();
    for (let i = 0; i < 1000; i++) {
        const next = (i + 1) % 1000;
        const cat = i === 0 ? '_meta' : (i % 4 === 0 ? 'character' : i % 4 === 1 ? 'location' : i % 4 === 2 ? 'item' : 'episode');
        const extraAlias = i === 777 ? 'aliases: [玄霜剑主, 寒渊孤影]' : `aliases: [代号${i}]`;
        const extraBody = i === 777
            ? '在寒渊绝壁以玄霜剑斩断血月阵眼，留下半截冰晶玉簪。'
            : `第 ${i} 号档案记录了青云宗外门巡逻与灵石交接事务，关联 [[实体${next}]]。`;
        benchVault.stagePage(
            `wiki/${cat}/实体${i}.md`,
            `---\ntitle: 实体${i}\ncategory: ${cat}\nsummary: 档案摘要${i}\n${extraAlias}\n---\n${extraBody}\n`
        );
    }
    const benchRebuild = JSON.parse(benchVault.rebuildIndex());
    const tBuildMs = performance.now() - tBuild0;
    assert.equal(benchRebuild.page_count, 1000);

    // 预热 1 次后测 20 次不同查询（避免命中 LRU 缓存，测真实冷查询耗时）
    benchVault.search('玄霜剑主 冰晶玉簪', 5, JSON.stringify({ exclude_categories: ['_meta'] }));
    const queries = [
        '玄霜剑主 寒渊绝壁',
        '血月阵眼 冰晶玉簪',
        '代号512 巡逻',
        '代号888 灵石交接',
        '实体256 实体257',
        '寒渊孤影 玄霜剑',
        '代号101 外门',
        '代号640 档案摘要',
        '代号999 关联',
        '代号333 灵石'
    ];
    const tQuery0 = performance.now();
    let targetFound = false;
    for (const q of queries) {
        const r = JSON.parse(benchVault.search(q, 5, JSON.stringify({ exclude_categories: ['_meta'] })));
        if (q.includes('玄霜剑主') && r.hits[0]?.page_id === '实体777') {
            targetFound = true;
        }
        assert.ok(r.hits.every((h) => h.category !== '_meta'));
    }
    const avgQueryMs = (performance.now() - tQuery0) / queries.length;
    assert.equal(targetFound, true, '千页库中通过别名应精确召回实体777');
    console.log(
        `[M1] 千页全量构建耗时: ${tBuildMs.toFixed(2)}ms (索引构建 ${benchRebuild.elapsed_ms.toFixed(2)}ms) | ` +
        `千页冷检索平均耗时: ${avgQueryMs.toFixed(3)}ms`
    );
    assert.ok(avgQueryMs < 5.0, `千页检索平均耗时应 <5ms，实际 ${avgQueryMs.toFixed(3)}ms`);

    // 清理 C++ WASM 对象
    vault.delete();
    vault2.delete();
    vaultBad.delete();
    benchVault.delete();

    console.log('[M1] ALL ENGINE WASM TESTS PASSED ✓');
}

run().catch((err) => {
    console.error('[M1] TEST FAILED:', err);
    process.exit(1);
});
