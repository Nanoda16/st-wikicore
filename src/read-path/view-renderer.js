// 视角化精简视图渲染器：Token 估算、GM/POV 秘密隔离、非事实强标注与 <memory_archive> 组装

import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { normalizePageId } from '../engine/vault-manager.js';

// 快速准确的混合中英文 Token 估算器（无需在前端加载 tiktoken 大词表）
export function estimateTokens(text) {
    const s = String(text || '');
    if (!s) return 0;
    let cjk = 0;
    let other = 0;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f)) {
            cjk++;
        } else {
            other++;
        }
    }
    return Math.ceil(cjk * 0.72 + other * 0.28);
}

export function truncateByTokens(text, maxTokens) {
    const s = String(text || '');
    if (maxTokens <= 0) return '';
    if (estimateTokens(s) <= maxTokens) return s;
    const lines = s.split('\n');
    const kept = [];
    let used = 0;
    for (const line of lines) {
        const t = estimateTokens(line) + 1;
        if (used + t > maxTokens) break;
        kept.push(line);
        used += t;
    }
    if (kept.length === 0) {
        return s.slice(0, Math.max(20, Math.floor(maxTokens * 1.3))) + '…';
    }
    return kept.join('\n') + '\n…（已按预算截断）';
}

export function parseActiveCastFromState(stateMarkdown) {
    if (!stateMarkdown) return [];
    const parsed = parsePageMarkdown(stateMarkdown);
    const castSec = parsed.sections.find((s) => s.heading.includes('在场'));
    if (!castSec) return [];
    const names = [];
    const linkRe = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
    let m;
    while ((m = linkRe.exec(castSec.content)) !== null) {
        const n = m[1].trim();
        if (n && !names.includes(n)) names.push(n);
    }
    if (names.length === 0) {
        for (const item of parseSectionBullets(castSec.content)) {
            const clean = item.replace(/（.*?）|\(.*?\)/g, '').trim();
            if (clean && !names.includes(clean)) names.push(clean);
        }
    }
    return names.map((name) => ({ name, pageId: normalizePageId(name) }));
}

export const DEFAULT_TIER_BUDGETS = Object.freeze({
    core: { label: '核心人物', tokenBudget: 3500, maxFacts: 15, foldFacts: 36 },
    major: { label: '主要角色', tokenBudget: 1600, maxFacts: 8, foldFacts: 20 },
    minor: { label: '次要配角', tokenBudget: 600, maxFacts: 4, foldFacts: 10 }
});

export function resolveCharacterTierConfig(rawTier, characterTiers = null, fallbackMaxFacts = 8) {
    const key = ['core', 'major', 'minor'].includes(String(rawTier || '').toLowerCase())
        ? String(rawTier).toLowerCase()
        : 'major';
    const def = DEFAULT_TIER_BUDGETS[key];
    const custom = characterTiers?.[key] || {};
    return {
        tier: key,
        label: custom.label || def.label,
        tokenBudget: Math.max(150, Number(custom.tokenBudget ?? def.tokenBudget)),
        maxFacts: Math.max(1, Number(custom.maxFacts ?? (key === 'major' ? fallbackMaxFacts : def.maxFacts))),
        foldFacts: Math.max(6, Number(custom.foldFacts ?? def.foldFacts))
    };
}

/** 生成事实条目的跨页去重指纹（忽略 cite 后缀与空白差异），避免同时召回多位同行角色时把同一件事发两三遍。 */
export function normalizeFactDedupKey(bullet) {
    const clean = String(bullet || '')
        .replace(/\s+cite:\S+/g, '')
        .replace(/\s+/g, '')
        .trim();
    if (!clean) return '';
    return clean.slice(0, 48);
}

// 事实级相关性挑选：支持「主页面已知事实 + 归档页历史事实」联合挑选 + 跨页去重。
// - 平时优先保留近期且与本轮话题/同框人物相关的常规事实；
// - 一旦本轮对话提及古早关键词，自动从 archiveBullets 精准捞出对应条目；
// - 若传入 excludeFactKeys（前序角色卡片已注入的事实指纹），自动跳过重复事实，把名额留给当前角色独有的经历。
export function selectFactsForInjection(bullets, {
    maxFacts = 8,
    factQuery = '',
    focusNames = [],
    selfNames = [],
    archiveBullets = [],
    excludeFactKeys = null
} = {}) {
    const isExcluded = (b) => {
        if (!excludeFactKeys || excludeFactKeys.size === 0) return false;
        const k = normalizeFactDedupKey(b);
        return Boolean(k && excludeFactKeys.has(k));
    };
    const rawMain = Array.isArray(bullets) ? bullets : [];
    const rawArc = Array.isArray(archiveBullets) ? archiveBullets : [];
    const filteredMain = rawMain.filter((b) => !isExcluded(b));
    const mainList = filteredMain.length > 0 ? filteredMain : rawMain.slice(-Math.min(2, maxFacts));
    const arcList = rawArc.filter((b) => !isExcluded(b));

    const normSet = (arr) => new Set((arr || []).map((x) => String(x || '').trim()).filter(Boolean));
    const selfSet = normSet(selfNames);
    const otherNames = Array.from(normSet(focusNames)).filter((n) => !selfSet.has(n));

    const grams = new Set();
    const q = String(factQuery || '');
    for (let i = 0; i + 1 < q.length && grams.size < 80; i++) {
        const g = q.slice(i, i + 2);
        if (/^[\u4e00-\u9fa5a-zA-Z0-9]{2}$/.test(g)) grams.add(g);
    }

    const scoreBullet = (b, idx, total, isArchive) => {
        const s = String(b || '');
        const recency = total > 0 ? (idx / total) : 0;
        const selfHit = selfSet.size > 0 && Array.from(selfSet).some((n) => s.includes(n));
        let otherHits = 0;
        for (const n of otherNames) {
            if (s.includes(n)) otherHits++;
        }
        let gramHits = 0;
        for (const g of grams) {
            if (s.includes(g)) gramHits++;
        }
        // 真正的双人同框：同时命中自身与其他焦点人物，或命中 >= 2 位其他焦点人物
        const coOccurrence = (selfHit && otherHits >= 1) || otherHits >= 2;
        let score = isArchive ? 0 : recency;
        if (otherHits > 0) score += otherHits * 4;
        if (coOccurrence) score += 6;
        score += Math.min(6, gramHits * 1.2);
        // 若未传 selfNames（兼容旧调用），保持对 focusNames 的去重累加
        if (selfSet.size === 0 && otherHits === 1) score += 0.5;
        return { b: s, idx, isArchive, score, otherHits, gramHits };
    };

    // 1. 从归档页捞取高相关古早事实（必须明确命中本轮关键词，避免平时塞进无关旧账）
    const maxArchiveRecall = Math.max(1, Math.min(3, Math.floor(maxFacts * 0.4)));
    const arcPicked = arcList.length > 0 && grams.size > 0
        ? arcList
            .map((b, idx) => scoreBullet(b, idx, arcList.length, true))
            .filter((x) => x.gramHits >= 2 || (x.otherHits >= 1 && x.gramHits >= 1))
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, maxArchiveRecall)
        : [];

    if (mainList.length + arcPicked.length <= maxFacts) {
        const seen = new Set();
        const merged = [];
        for (const x of [...arcPicked.sort((a, b) => a.idx - b.idx).map((i) => i.b), ...mainList]) {
            if (!seen.has(x)) { seen.add(x); merged.push(x); }
        }
        return merged;
    }

    const mainBudget = Math.max(1, maxFacts - arcPicked.length);
    const mainScored = mainList.map((b, idx) => scoreBullet(b, idx, mainList.length, false));
    // 保底留 2 条最新主页面事实（若预算允许），其余按相关性挑选
    const recentReserve = Math.min(2, mainBudget, mainScored.length);
    const reservedSet = new Set();
    for (let i = mainScored.length - recentReserve; i < mainScored.length; i++) {
        if (i >= 0) reservedSet.add(i);
    }
    const mainPicked = [
        ...mainScored.filter((x) => reservedSet.has(x.idx)),
        ...mainScored
            .filter((x) => !reservedSet.has(x.idx))
            .sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
            .slice(0, Math.max(0, mainBudget - reservedSet.size))
    ].sort((a, b) => a.idx - b.idx);

    const seen = new Set();
    const out = [];
    for (const x of [...arcPicked.sort((a, b) => a.idx - b.idx).map((i) => i.b), ...mainPicked.map((i) => i.b)]) {
        if (!seen.has(x)) { seen.add(x); out.push(x); }
    }
    return out;
}

export function renderPageForInjection(markdown, {
    secretMode = 'gm',
    maxFactsPerCharacter = 8,
    characterTiers = null,
    isPresentInScene = true,
    factQuery = '',
    focusNames = [],
    archiveMarkdown = '',
    excludeFactKeys = null
} = {}) {
    const parsed = parsePageMarkdown(markdown);
    const fm = parsed.frontmatter;
    const isChar = fm.category === 'character';
    const tierCfg = isChar ? resolveCharacterTierConfig(fm.tier, characterTiers, maxFactsPerCharacter) : null;
    const effectiveMaxFacts = tierCfg ? tierCfg.maxFacts : maxFactsPerCharacter;

    let archiveBullets = [];
    if (isChar && archiveMarkdown) {
        try {
            const arcPage = parsePageMarkdown(archiveMarkdown);
            const arcSec = arcPage.sections.find((s) => s.heading === '归档事实') || arcPage.sections[0];
            if (arcSec) archiveBullets = parseSectionBullets(arcSec.content || '');
        } catch { /* 归档页解析失败不影响主页面 */ }
    }

    const headerBits = [`### ${fm.title || '未命名词条'}`];
    const metaBadges = [];
    if (fm.category) metaBadges.push(`分类:${fm.category}`);
    if (tierCfg) metaBadges.push(`重要度:${tierCfg.label}`);
    if (fm.status) metaBadges.push(`状态:${fm.status}`);
    if (fm.aliases?.length) metaBadges.push(`别名:${fm.aliases.join('/')}`);
    if (metaBadges.length) headerBits.push(`[${metaBadges.join(' | ')}]`);

    const outLines = [headerBits.join(' ')];
    if (fm.summary) {
        outLines.push(`> 摘要：${fm.summary}`);
    }

    for (const sec of parsed.sections) {
        const body = (sec.content || '').trim();
        if (!body) continue;

        // 秘密小节严格遵循 GM 伏笔模式 / 严格 POV 模式
        if (sec.heading === '秘密') {
            if (secretMode === 'pov') {
                continue; // 严格 POV 模式物理剥离
            }
            outLines.push(`#### 秘密`);
            outLines.push('[叙事层机密：角色本人尚不知情，严禁在台词或心理中直接说破]');
            outLines.push(body);
            continue;
        }

        // 严格 POV 模式下，非在场角色的私人认知边界不暴露
        if (secretMode === 'pov' && !isPresentInScene && sec.heading === '认知边界') {
            continue;
        }

        // 非事实记录强标注
        if (sec.heading === '非事实记录') {
            outLines.push(`#### 非事实记录`);
            outLines.push('[非客观事实：梦境/臆想/谎言/传言，严禁当作真实发生过的事件引用]');
            outLines.push(body);
            continue;
        }

        // 已知事实按该角色级别上限做「相关性优先 + 归档古早精准捞取 + 跨页去重 + 最近保底」挑选
        if (isChar && sec.heading === '已知事实' && effectiveMaxFacts > 0) {
            const bullets = parseSectionBullets(body);
            const sliced = selectFactsForInjection(bullets, {
                maxFacts: effectiveMaxFacts,
                factQuery,
                focusNames,
                selfNames: [fm.title, ...(fm.aliases || [])],
                archiveBullets,
                excludeFactKeys
            });
            if (sliced.length > 0) {
                const totalPool = bullets.length + archiveBullets.length;
                outLines.push(`#### 已知事实`);
                if (totalPool > sliced.length) {
                    outLines.push(`（全历史共 ${totalPool} 条${archiveBullets.length ? `，含归档 ${archiveBullets.length} 条` : ''}，已按相关性精选 ${sliced.length} 条）`);
                }
                for (const b of sliced) {
                    outLines.push(`- ${b}`);
                    if (excludeFactKeys instanceof Set) {
                        const k = normalizeFactDedupKey(b);
                        if (k) excludeFactKeys.add(k);
                    }
                }
            }
            continue;
        }

        if (isChar && sec.heading === '未兑现约定') {
            outLines.push(`#### 未兑现约定（尚未兑现的承诺与小约定）`);
            outLines.push(body);
            continue;
        }

        outLines.push(`#### ${sec.heading}`);
        outLines.push(body);
    }

    let rendered = outLines.join('\n').trim();
    // 人物页严格套用对应重要度级别的专属单页 Token 预算（核心高预算、配角低预算）
    if (tierCfg && tierCfg.tokenBudget > 0 && estimateTokens(rendered) > tierCfg.tokenBudget) {
        rendered = truncateByTokens(rendered, tierCfg.tokenBudget);
    }
    return rendered;
}

export function assembleInjectionBlocks({
    canonMarkdown = '',
    stateMarkdown = '',
    recalledEntries = [],
    injectionSettings
}) {
    const pinnedBudget = Number(injectionSettings?.pinnedBudget ?? 3500);
    const recallBudget = Number(injectionSettings?.recallBudget ?? 4000);
    const tag = String(injectionSettings?.wrapperTag || 'memory_archive').replace(/[^a-zA-Z0-9_-]/g, '') || 'memory_archive';
    const instruction = String(injectionSettings?.wrapperInstruction || '').trim();

    // 1. 常驻稳定块（canon + state，置于前部最大化 Prompt Cache 命中）
    const pinnedParts = [];
    if (canonMarkdown.trim()) {
        pinnedParts.push('## [常驻设定 · Canon]\n' + canonMarkdown.replace(/^---[\s\S]*?---\s*/, '').trim());
    }
    if (stateMarkdown.trim()) {
        pinnedParts.push('## [当前场景快照 · State]\n' + stateMarkdown.replace(/^---[\s\S]*?---\s*/, '').trim());
    }
    const pinnedRaw = pinnedParts.join('\n\n');
    const pinnedText = pinnedRaw
        ? `<${tag}_pinned>\n${truncateByTokens(pinnedRaw, pinnedBudget)}\n</${tag}_pinned>`
        : '';
    const pinnedTokens = estimateTokens(pinnedText);

    // 2. 动态召回块（按预算截断）
    const includedEntries = [];
    let usedRecallTokens = estimateTokens(instruction) + 24;
    const recallBodyParts = [];

    for (const entry of recalledEntries) {
        const rendered = entry.renderedText;
        if (!rendered) continue;
        const tok = estimateTokens(rendered);
        if (usedRecallTokens + tok > recallBudget) {
            const remaining = recallBudget - usedRecallTokens;
            if (remaining >= 120) {
                const clipped = truncateByTokens(rendered, remaining);
                recallBodyParts.push(clipped);
                includedEntries.push({ ...entry, tokens: estimateTokens(clipped), truncated: true });
                usedRecallTokens += estimateTokens(clipped);
            }
            break;
        }
        recallBodyParts.push(rendered);
        includedEntries.push({ ...entry, tokens: tok, truncated: false });
        usedRecallTokens += tok;
    }

    const recallText = recallBodyParts.length > 0
        ? [
            `<${tag}>`,
            instruction ? `[档案使用纪律] ${instruction}` : '',
            recallBodyParts.join('\n\n'),
            `</${tag}>`
        ].filter(Boolean).join('\n')
        : '';
    const recallTokens = estimateTokens(recallText);

    return {
        pinnedText,
        pinnedTokens,
        recallText,
        recallTokens,
        includedEntries,
        totalTokens: pinnedTokens + recallTokens
    };
}
