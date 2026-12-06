// 标准 Obsidian Vault .zip 纯前端内存打包导出与导入 Diff 合并（零外部服务、物理剥离 secrets）

import { zipSync, unzipSync, strToU8, strFromU8 } from '../../vendor/fflate.mjs';
import { sha256HexSync } from './mini-vcs.js';

function buildAgentsGuide(vaultMeta = {}) {
    return [
        '# ST-WikiCore Obsidian Vault',
        '',
        `> Vault ID: ${vaultMeta.vaultId || 'unknown'} | Commit: ${vaultMeta.commitId || 'HEAD'} | Compiled Through: F${vaultMeta.compiledThrough ?? 0}`,
        '',
        '## 目录约定',
        '- `raw/`：只读聊天楼层与外部原始资料溯源层，请勿随意改动已引用楼层编号。',
        '- `wiki/_meta/`：世界观铁律（canon.md）、当前场景快照（state.md）、时间线与伏笔追踪。',
        '- `wiki/{characters,locations,factions,items,lore,episodes,arcs}/`：实体与剧情词条，支持 `[[双向链接]]`。',
        '- 在小节标题后加 `<!-- locked -->` 或在 Frontmatter 中添加 `locked: true` 可防止后台 AI 改写该内容。',
        '',
        '修改完成后重新打包为 `.zip` 并拖入 ST-WikiCore 工作台【待审与时光机 -> 导入 Obsidian (.zip)】即可自动比对合并。'
    ].join('\n');
}

function buildLogMarkdown(history = []) {
    const lines = ['# Wiki Operation Log', ''];
    for (const c of history) {
        const dt = new Date(c.timestamp || Date.now()).toISOString().replace('T', ' ').slice(0, 19);
        const range = Array.isArray(c.floorRange) ? `F${c.floorRange[0]}-F${c.floorRange[1]}` : '';
        lines.push(`## [${dt}] ${c.source || 'commit'} | ${c.commitId} ${range}`);
        if (c.summary) lines.push(c.summary);
        lines.push('');
    }
    return lines.join('\n');
}

// 导出当前 HEAD 为标准 Obsidian Vault .zip 并返回元信息（绝不触碰 secrets 表）
export async function exportObsidianZipWithMeta(vcs, vaultManager, { includeRaw = true, level = 3 } = {}) {
    const head = await vcs.getHeadCommit();
    if (!head) {
        throw new Error('当前没有可导出的记忆库提交');
    }
    const files = await vcs.readTreeFiles(head.tree);
    const history = await vcs.getHistory(head.commitId, 60);

    const zipEntries = {};
    let wikiCount = 0;
    let rawCount = 0;
    for (const [relPath, text] of Object.entries(files)) {
        // 严格只导出 raw/ 与 wiki/，物理杜绝配置或密钥渗入
        const isWiki = relPath.startsWith('wiki/');
        const isRaw = relPath.startsWith('raw/');
        if (!isWiki && !(includeRaw && isRaw)) continue;
        zipEntries[relPath] = strToU8(typeof text === 'string' ? text : String(text ?? ''));
        if (isWiki) wikiCount += 1;
        else if (isRaw) rawCount += 1;
    }

    const indexMd = vaultManager?.mainVault ? vaultManager.mainVault.generateIndexMarkdown() : '# Wiki Index\n';
    zipEntries['index.md'] = strToU8(String(indexMd ?? '# Wiki Index\n'));
    zipEntries['log.md'] = strToU8(buildLogMarkdown(history));
    zipEntries['AGENTS.md'] = strToU8(buildAgentsGuide({
        vaultId: head.vaultId,
        commitId: head.commitId,
        compiledThrough: head.compiledThrough
    }));

    const packed = zipSync(zipEntries, { level });
    // 拷贝为独立零偏移 Uint8Array，防止某些移动端 WebView 对共享 ArrayBuffer 视图读取异常
    const bytes = packed instanceof Uint8Array ? packed.slice() : new Uint8Array(packed || 0);
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        throw new Error(`ZIP 打包产物异常（${bytes.byteLength} B）`);
    }

    return {
        bytes,
        byteLength: bytes.byteLength,
        fileCount: Object.keys(zipEntries).length,
        wikiCount,
        rawCount,
        compiledThrough: Number(head.compiledThrough ?? 0),
        vaultId: head.vaultId || '',
        commitId: head.commitId || ''
    };
}

// 兼容旧签名：导出当前 HEAD 为标准 Obsidian Vault .zip（绝不触碰 secrets 表）
export async function exportObsidianZip(vcs, vaultManager, options = {}) {
    const res = await exportObsidianZipWithMeta(vcs, vaultManager, options);
    return res.bytes;
}

// 解包 Obsidian .zip，识别新增/修改/删除文件，走 StagingVault 体检并生成 import Commit
export async function importObsidianZip(zipBytes, vcs, vaultManager) {
    const u8 = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
    const entries = unzipSync(u8);

    // 自动剥离可能存在的一层顶层包装文件夹（例如 "林雪-vault/wiki/..."）
    const rawPaths = Object.keys(entries).filter((p) => !p.endsWith('/') && !p.includes('__MACOSX/'));
    let stripPrefix = '';
    if (rawPaths.length > 0) {
        const firstSegs = new Set(rawPaths.map((p) => p.split('/')[0]));
        if (firstSegs.size === 1) {
            const candidate = Array.from(firstSegs)[0];
            if (!['wiki', 'raw', 'index.md', 'log.md', 'AGENTS.md'].includes(candidate)) {
                stripPrefix = `${candidate}/`;
            }
        }
    }

    const incomingFiles = {};
    for (const p of rawPaths) {
        const rel = (stripPrefix && p.startsWith(stripPrefix) ? p.slice(stripPrefix.length) : p)
            .replace(/\\/g, '/')
            .replace(/^\/+/, '');
        if (!rel.startsWith('wiki/') && !rel.startsWith('raw/')) {
            continue; // 跳过 index.md / log.md / AGENTS.md / .obsidian 等非源树文件
        }
        if (rel.includes('/.')) continue;
        incomingFiles[rel] = strFromU8(entries[p]);
    }

    const head = await vcs.getHeadCommit();
    const oldTree = head?.tree || {};
    const diff = { added: [], modified: [], removed: [] };

    for (const [rel, content] of Object.entries(incomingFiles)) {
        const h = sha256HexSync(content);
        if (!oldTree[rel]) diff.added.push(rel);
        else if (oldTree[rel] !== h) diff.modified.push(rel);
    }
    for (const oldRel of Object.keys(oldTree)) {
        if (!(oldRel in incomingFiles)) {
            diff.removed.push(oldRel);
        }
    }

    // 影子库体检
    await vaultManager.init();
    const staging = vaultManager.createStagingVault();
    const rawHashes = {};
    for (const [rel, content] of Object.entries(incomingFiles)) {
        if (rel.startsWith('raw/')) rawHashes[rel] = sha256HexSync(content);
    }
    vaultManager.loadFilesIntoVault(staging, incomingFiles, rawHashes);
    const lintReport = staging.runLint(true);

    const commit = await vcs.createCommit({
        vaultId: head?.vaultId || vcs.activeVaultId || `vault_${Date.now().toString(36)}`,
        parentId: head?.commitId || null,
        filesMap: incomingFiles,
        floorRange: head?.floorRange || [0, 0],
        compiledThrough: head?.compiledThrough || 0,
        source: 'import',
        summary: `Obsidian ZIP 导入（+${diff.added.length} / ~${diff.modified.length} / -${diff.removed.length}）`,
        stagingVault: staging,
        activate: true
    });

    return { commit, diff, lintReport };
}
