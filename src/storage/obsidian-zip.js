// 标准 Obsidian Vault .zip 纯前端内存打包导出与导入 Diff 合并（零外部服务、物理剥离 secrets）

import { zipSync, unzipSync, strToU8, strFromU8 } from '../../vendor/fflate.mjs';
import { normalizeFloorOffset } from '../engine/floors.js';
import { CORE_META_PATHS, buildCoreMetaPageAst, serializePageMarkdown } from '../engine/markdown-ast.js';
import {
    LOOPS_LEDGER_PATH,
    inspectLedger,
    reconcileLedgerWithMarkdownDiff,
    syncLedgerToMarkdownFiles
} from '../engine/loop-ledger.js';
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
    const treePaths = Object.keys(head.tree || {});
    const targetPaths = treePaths.filter((relPath) => relPath.startsWith('wiki/') || (includeRaw && relPath.startsWith('raw/')));
    // 仅导出 Wiki 时按需读取 wiki/ 对应 Blob，彻底跳过数十 MB 的 raw/ 聊天原文，避免移动端内存峰值和手势超时
    const files = typeof vcs.readTreePaths === 'function'
        ? await vcs.readTreePaths(head.tree, targetPaths)
        : await vcs.readTreeFiles(head.tree);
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
    zipEntries['wikicore-export.json'] = strToU8(JSON.stringify({
        schema: 'st-wikicore-export-v1',
        mode: includeRaw ? 'full' : 'wiki-only',
        vaultId: head.vaultId || '',
        commitId: head.commitId || '',
        compiledThrough: Number(head.compiledThrough ?? 0),
        wikiCount,
        rawCount,
        exportedAt: new Date().toISOString()
    }, null, 2));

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

function unpackZipForImport(zipBytes) {
    const u8 = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
    const entries = unzipSync(u8);

    // 自动剥离可能存在的一层顶层包装文件夹（例如 "角色-vault/wiki/..."）
    const rawPaths = Object.keys(entries).filter((p) => !p.endsWith('/') && !p.includes('__MACOSX/'));
    let stripPrefix = '';
    if (rawPaths.length > 0) {
        const firstSegs = new Set(rawPaths.map((p) => p.split('/')[0]));
        if (firstSegs.size === 1) {
            const candidate = Array.from(firstSegs)[0];
            if (!['wiki', 'raw', 'index.md', 'log.md', 'AGENTS.md', 'wikicore-export.json'].includes(candidate)) {
                stripPrefix = `${candidate}/`;
            }
        }
    }

    let manifest = null;
    const incomingFiles = {};
    let incomingRawCount = 0;
    let incomingWikiCount = 0;

    for (const p of rawPaths) {
        const rel = (stripPrefix && p.startsWith(stripPrefix) ? p.slice(stripPrefix.length) : p)
            .replace(/\\/g, '/')
            .replace(/^\/+/, '');
        if (rel === 'wikicore-export.json') {
            try { manifest = JSON.parse(strFromU8(entries[p])); } catch { /* ignore */ }
            continue;
        }
        if (!rel.startsWith('wiki/') && !rel.startsWith('raw/')) {
            continue; // 跳过 index.md / log.md / AGENTS.md / .obsidian 等非源树文件
        }
        if (rel.includes('/.')) continue;
        incomingFiles[rel] = strFromU8(entries[p]);
        if (rel.startsWith('raw/')) incomingRawCount += 1;
        else if (rel.startsWith('wiki/')) incomingWikiCount += 1;
    }

    const importMode = manifest?.mode === 'wiki-only' || incomingRawCount === 0 ? 'wiki-only' : 'full';
    return { incomingFiles, incomingRawCount, incomingWikiCount, manifest, importMode };
}

function inferMaxFloorFromFiles(filesMap = {}) {
    let maxFloor = 0;
    for (const relPath of Object.keys(filesMap || {})) {
        const mRaw = relPath.match(/^raw\/chats\/f(\d+)-(\d+)\.md$/i);
        if (mRaw) {
            maxFloor = Math.max(maxFloor, Number(mRaw[2]) || 0);
            continue;
        }
        const mEp = relPath.match(/^wiki\/episodes\/ep-(\d+)-(\d+)\.md$/i);
        if (mEp) {
            maxFloor = Math.max(maxFloor, Number(mEp[2]) || 0);
        }
    }
    return maxFloor;
}

function resolveImportedCompiledThrough({ manifest = null, finalFiles = {}, head = null, importMode = 'full', preservedRawCount = 0 } = {}) {
    const manifestFloor = Math.max(0, Math.floor(Number(manifest?.compiledThrough) || 0));
    const inferredFloor = inferMaxFloorFromFiles(finalFiles);
    const headFloor = Math.max(0, Math.floor(Number(head?.compiledThrough) || 0));
    const zipFloor = Math.max(manifestFloor, inferredFloor);
    if (importMode === 'wiki-only' && preservedRawCount > 0) {
        return Math.max(headFloor, zipFloor);
    }
    return zipFloor > 0 ? zipFloor : headFloor;
}

// 导入前预演计算：识别是否「仅 Wiki 包」、支持原聊天恢复与新聊天搬家继承（FloorSpace offset），缓存文件哈希避免二次计算
export async function previewObsidianZipImport(zipBytes, vcs, {
    preserveExistingRaw = 'auto',
    preserveMissingMeta = true,
    currentChatFloors = null,
    migrateToNewChat = 'auto'
} = {}) {
    const { incomingFiles, incomingRawCount, incomingWikiCount, manifest, importMode } = unpackZipForImport(zipBytes);
    const head = await vcs.getHeadCommit();
    const oldTree = head?.tree || {};
    const finalFiles = { ...incomingFiles };

    const shouldPreserveRaw = preserveExistingRaw === true
        || (preserveExistingRaw === 'auto' && incomingRawCount === 0);

    const existingRawPaths = (shouldPreserveRaw && head)
        ? Object.keys(oldTree).filter((p) => p.startsWith('raw/') && !(p in finalFiles))
        : [];
    const missingMetaPaths = (preserveMissingMeta && head)
        ? CORE_META_PATHS.filter((p) => (p in oldTree) && !(p in finalFiles))
        : [];

    let preservedRawCount = 0;
    const preservedMetaPaths = [];
    const pathsToPreserve = [...existingRawPaths, ...missingMetaPaths];
    if (pathsToPreserve.length > 0 && head) {
        const oldFiles = typeof vcs.readTreePaths === 'function'
            ? await vcs.readTreePaths(head.tree, pathsToPreserve)
            : await vcs.readTreeFiles(head.tree);
        for (const rp of existingRawPaths) {
            if (typeof oldFiles[rp] === 'string') {
                finalFiles[rp] = oldFiles[rp];
                preservedRawCount += 1;
            }
        }
        for (const mp of missingMetaPaths) {
            if (typeof oldFiles[mp] === 'string') {
                finalFiles[mp] = oldFiles[mp];
                preservedMetaPaths.push(mp);
            }
        }
    }
    // 若导入包含有 Wiki 词条却缺失核心 _meta，且当前为全新空库无旧 _meta 可继承，直接用共享标准模板自愈补齐骨架
    if (preserveMissingMeta && incomingWikiCount > 0) {
        for (const mp of CORE_META_PATHS) {
            if (!(mp in finalFiles)) {
                const ast = buildCoreMetaPageAst(mp);
                if (ast) {
                    finalFiles[mp] = serializePageMarkdown(ast);
                    preservedMetaPaths.push(mp);
                }
            }
        }
    }

    const zipFloor = Math.max(
        Math.max(0, Math.floor(Number(manifest?.compiledThrough) || 0)),
        inferMaxFloorFromFiles(finalFiles)
    );
    const headFloor = Math.max(0, Math.floor(Number(head?.compiledThrough) || 0));
    const headOffset = normalizeFloorOffset(head?.floorOffset || 0);
    const safeCurrentFloors = currentChatFloors === null || currentChatFloors === undefined
        ? null
        : Math.max(0, Math.floor(Number(currentChatFloors) || 0));
    // 当前聊天楼数明显小于包内历史进度且当前库尚未开始编译时，判定为「新聊天搬家续写」场景
    const migrationRecommended = Boolean(
        zipFloor > 0
        && safeCurrentFloors !== null
        && safeCurrentFloors < zipFloor
        && headFloor <= headOffset
    );
    const migrationApplied = migrateToNewChat === true
        || (migrateToNewChat === 'auto' && migrationRecommended);
    const appliedFloorOffset = migrationApplied ? zipFloor : headOffset;
    const restoredCompiledThrough = migrationApplied
        ? zipFloor
        : resolveImportedCompiledThrough({
            manifest,
            finalFiles,
            head,
            importMode,
            preservedRawCount
        });

    // 若外部在 Obsidian 中编辑了人物页或 foreshadowing.md 而未改动 ZIP 内的 loops.json，
    // 先校验账本完好性再生成基准投影并对比协调；若包内 loops.json 损坏则原样保留绝不覆写。
    if (finalFiles[LOOPS_LEDGER_PATH]) {
        const zipLedgerState = inspectLedger(finalFiles[LOOPS_LEDGER_PATH]);
        if (zipLedgerState.status === 'valid') {
            const baselineFiles = { ...finalFiles };
            syncLedgerToMarkdownFiles(zipLedgerState.ledger, baselineFiles);
            const rec = reconcileLedgerWithMarkdownDiff(baselineFiles, finalFiles, {
                removedPromiseMode: 'delete',
                currentFloor: restoredCompiledThrough
            });
            if (rec.reconciled) {
                Object.assign(finalFiles, rec.filesMap);
            }
        }
    }

    const diff = { added: [], modified: [], removed: [] };
    const fileHashes = {};
    for (const [rel, content] of Object.entries(finalFiles)) {
        const h = sha256HexSync(content);
        fileHashes[rel] = h;
        if (!oldTree[rel]) diff.added.push(rel);
        else if (oldTree[rel] !== h) diff.modified.push(rel);
    }
    for (const oldRel of Object.keys(oldTree)) {
        if (!(oldRel in finalFiles)) {
            diff.removed.push(oldRel);
        }
    }

    return {
        head,
        finalFiles,
        fileHashes,
        diff,
        manifest,
        importMode,
        incomingWikiCount,
        incomingRawCount,
        preservedRawCount,
        preservedMetaPaths,
        zipFloor,
        migrationRecommended,
        migrationApplied,
        appliedFloorOffset,
        restoredCompiledThrough
    };
}

// 解包 Obsidian .zip，识别新增/修改/删除文件（支持复用预演对象避免二次解压与重复哈希，并自动设置搬家 floorOffset）
export async function importObsidianZip(zipBytes, vcs, vaultManager, {
    preserveExistingRaw = 'auto',
    preserveMissingMeta = true,
    currentChatFloors = null,
    migrateToNewChat = 'auto',
    preview = null
} = {}) {
    const resolvedPreview = (preview && preview.finalFiles && typeof preview.finalFiles === 'object')
        ? preview
        : await previewObsidianZipImport(zipBytes, vcs, {
            preserveExistingRaw,
            preserveMissingMeta,
            currentChatFloors,
            migrateToNewChat
        });
    const {
        head,
        finalFiles,
        fileHashes = {},
        diff,
        preservedRawCount,
        preservedMetaPaths,
        importMode,
        migrationApplied = false,
        appliedFloorOffset = 0,
        restoredCompiledThrough
    } = resolvedPreview;

    // 影子库体检
    await vaultManager.init();
    const staging = vaultManager.createStagingVault();
    const rawHashes = {};
    for (const [rel, content] of Object.entries(finalFiles)) {
        if (rel.startsWith('raw/')) rawHashes[rel] = fileHashes[rel] || sha256HexSync(content);
    }
    vaultManager.loadFilesIntoVault(staging, finalFiles, rawHashes);
    const lintReport = staging.runLint(true);

    const floorRange = restoredCompiledThrough > 0
        ? [1, restoredCompiledThrough]
        : (head?.floorRange || [0, 0]);

    const summaryExtras = [];
    if (migrationApplied && appliedFloorOffset > 0) summaryExtras.push(`搬家继承前史 F1–F${appliedFloorOffset}`);
    if (preservedRawCount) summaryExtras.push(`保留原 raw ${preservedRawCount} 份`);
    if (preservedMetaPaths.length) summaryExtras.push(`保留核心 _meta ${preservedMetaPaths.length} 份`);
    if (restoredCompiledThrough > 0) summaryExtras.push(`进度 F${restoredCompiledThrough}`);

    const commit = await vcs.createCommit({
        vaultId: head?.vaultId || vcs.activeVaultId || `vault_${Date.now().toString(36)}`,
        parentId: head?.commitId || null,
        filesMap: finalFiles,
        floorRange,
        compiledThrough: restoredCompiledThrough,
        floorOffset: appliedFloorOffset,
        source: 'import',
        summary: `百科 ZIP 导入（+${diff.added.length} / ~${diff.modified.length} / -${diff.removed.length}${summaryExtras.length ? `，${summaryExtras.join('，')}` : ''}）`,
        stagingVault: staging,
        activate: true
    });

    return {
        commit,
        finalFiles,
        diff,
        lintReport,
        preservedRawCount,
        preservedMetaPaths,
        importMode,
        migrationApplied,
        appliedFloorOffset,
        restoredCompiledThrough
    };
}
