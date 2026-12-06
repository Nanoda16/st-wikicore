// 独立归档整理与历史归档合回工具（与写入路径解耦）
//
// - compactVaultFiles：按需把超长人物页的旧事实无损搬到 *-archive.md；
// - mergeArchivesIntoMainPages：把历史遗留的 *-archive.md 无损合回人物主页并清理拆页。

import { parsePageMarkdown, serializePageMarkdown, parseSectionBullets, formatSectionBullets} from '../engine/markdown-ast.js';

export const DEFAULT_COMPACTION_BUDGETS = Object.freeze({
defaultKeepFacts: 40,
byTier: { core: 60, major: 36, minor: 16},
byCategory: {},
byTitle: {}
});

export function resolveKeepFacts(page, budgets = {}) {
    const fm = page.frontmatter || {};
    const b = { ...DEFAULT_COMPACTION_BUDGETS, ...budgets };
    if (fm.title && b.byTitle && Number(b.byTitle[fm.title]) > 0) return Number(b.byTitle[fm.title]);
    if (fm.tier && b.byTier && Number(b.byTier[fm.tier]) > 0) return Number(b.byTier[fm.tier]);
    if (fm.category && b.byCategory && Number(b.byCategory[fm.category]) > 0) return Number(b.byCategory[fm.category]);
    return Number(b.defaultKeepFacts) || 40;
}

function archiveRelPath(relPath) {
return relPath.replace(/\.md$/, '-archive.md');
}

// 对全库执行一次预算整理：把人物页「已知事实」中超预算的最旧事实搬到归档页。
// 返回 { files, report}，report 记录每页搬了多少条（0 搬动则 files 与入参等价）。
export function compactVaultFiles(files, budgets = {}) {
const out = {...files};
const report = [];

for (const relPath of Object.keys(files)) {
if (!relPath.startsWith('wiki/') ||!relPath.endsWith('.md') || relPath.endsWith('-archive.md')) continue;
const page = parsePageMarkdown(files[relPath]);
if (page.frontmatter.category!== 'character') continue;
const factSec = page.sections.find((s) => s.heading === '已知事实');
if (!factSec) continue;

const keep = resolveKeepFacts(page, budgets);
const bullets = parseSectionBullets(factSec.content || '');
if (bullets.length <= keep) continue;

const older = bullets.slice(0, bullets.length - keep);
const recent = bullets.slice(bullets.length - keep);
factSec.content = formatSectionBullets(recent);

// 归档页：创建或追加，原文照搬（无损）
const arcPath = archiveRelPath(relPath);
let arcPage;
if (out[arcPath]) {
arcPage = parsePageMarkdown(out[arcPath]);
} else {
arcPage = {
frontmatter: {
title: `${page.frontmatter.title || relPath}·归档`,
category: 'archive',
summary: `${page.frontmatter.title || ''} 的历史事实归档（由预算整理搬入，原文无损保留）`,
aliases: [], tags: [], status: '', tier: '', first_floor: '', updated_through: '', locked: false, locked_sections: [], sources: [], extra: {}
},
intro: '',
sections: [{ heading: '归档事实', content: '', locked: false}]
};
}
let arcSec = arcPage.sections.find((s) => s.heading === '归档事实');
if (!arcSec) { arcSec = { heading: '归档事实', content: '', locked: false}; arcPage.sections.push(arcSec);}
const existing = new Set(parseSectionBullets(arcSec.content || ''));
const toAdd = older.filter((b) =>!existing.has(b));
const mergedArc = [...parseSectionBullets(arcSec.content || ''), ...toAdd].map((b, i) => {
    const m = String(b).match(/\[F(\d+)/) || String(b).match(/#F(\d+)/);
    return { b, i, k: m ? Number(m[1]) : Number.MAX_SAFE_INTEGER };
});
mergedArc.sort((x, y) => (x.k - y.k) || (x.i - y.i));
arcSec.content = formatSectionBullets(mergedArc.map((x) => x.b));

out[relPath] = serializePageMarkdown(page);
out[arcPath] = serializePageMarkdown(arcPage);
report.push({ relPath, archiveRelPath: arcPath, title: page.frontmatter.title || relPath, moved: toAdd.length, kept: recent.length, budget: keep});
}

return { files: out, report};
}

/** 列出库里所有历史遗留的人物归档页（wiki/characters/*-archive.md）。 */
export function listLegacyArchivePaths(files = {}) {
    return Object.keys(files || {})
        .filter((rp) => rp.startsWith('wiki/characters/') && rp.endsWith('-archive.md'))
        .sort();
}

/**
 * 将历史遗留的 *-archive.md 无损合回对应人物主页面的「已知事实」小节（去重并按楼层升序排列），
 * 然后移除对应的归档拆页。返回 { files, report }。
 */
export function mergeArchivesIntoMainPages(files = {}) {
    const out = { ...files };
    const report = [];
    const floorOf = (line) => {
        const m = String(line || '').match(/\[F(\d+)/) || String(line || '').match(/#F(\d+)/);
        return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
    };

    for (const arcPath of listLegacyArchivePaths(files)) {
        const mainPath = arcPath.replace(/-archive\.md$/, '.md');
        const arcPage = parsePageMarkdown(out[arcPath] || '');
        const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
        const arcBullets = arcSec ? parseSectionBullets(arcSec.content || '') : [];

        if (!out[mainPath]) {
            // 若主页面已不存在，跳过不误删孤立归档
            continue;
        }
        const mainPage = parsePageMarkdown(out[mainPath]);
        let factSec = mainPage.sections.find((s) => s.heading === '已知事实');
        if (!factSec) {
            factSec = { heading: '已知事实', content: '', locked: false };
            mainPage.sections.push(factSec);
        }
        const mainBullets = parseSectionBullets(factSec.content || '');
        const seen = new Set(mainBullets);
        const added = arcBullets.filter((b) => b && !seen.has(b));
        const merged = [...mainBullets, ...added].map((b, i) => ({ b, i, k: floorOf(b) }));
        merged.sort((x, y) => (x.k - y.k) || (x.i - y.i));
        factSec.content = formatSectionBullets(merged.map((x) => x.b));

        out[mainPath] = serializePageMarkdown(mainPage);
        delete out[arcPath];
        report.push({
            mainPath,
            archivePath: arcPath,
            title: mainPage.frontmatter.title || mainPath,
            restored: added.length,
            totalFacts: merged.length
        });
    }

    return { files: out, report };
}
