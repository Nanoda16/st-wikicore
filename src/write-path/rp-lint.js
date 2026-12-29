// 写路径 Step 3：RP 专有逻辑体检（死人复活 / 楼层越界 / 别名撞车 / 缩水保护）与风控分流判定

import { extractBulletFloor, parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { normalizePageId } from '../engine/vault-manager.js';
import { normalizeEntityName } from '../engine/entity-name.js';

export function runRpLint({
    currentFiles = {},
    nextFiles = {},
    changeset = null,
    maxValidFloor = 0,
    canonicalAliases = []
} = {}) {
    const issues = [];
    const riskSignals = [];

    const addIssue = (severity, code, pageId, detail, lineNumber = 0) => {
        issues.push({ severity, code, page_id: pageId, line_number: lineNumber, detail });
    };

    // 1. 解析全库页面元数据，建立状态表与别名表
    const statusById = new Map();
    const titleById = new Map();
    const aliasOwners = new Map(); // lowerAlias -> [{ pageId, title }]
    const aliasToPageId = new Map(); // lowerName -> pageId
    const literalTitleKeys = new Set();
    const wrappedTitleFallbacks = [];

    for (const [relPath, content] of Object.entries(nextFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const pid = normalizePageId(relPath);
        const parsed = parsePageMarkdown(content);
        const fm = parsed.frontmatter;
        const title = fm.title || pid;
        const bareName = normalizeEntityName(title);
        if (['character', 'location', 'faction', 'item', 'lore'].includes(fm.category) && bareName && bareName !== title) {
            wrappedTitleFallbacks.push([bareName.toLowerCase(), pid]);
            addIssue('WARNING', 'ENTITY_TITLE_WIKILINK', pid,
                `词条正名误写为双链「${title}」，实际路径 ${relPath}，裸正名应为「${bareName}」。请核对原页与同名页内容；独立页可在百科中重命名，重复页需保留并核对各自事实、别名与来源后处理，不要按名字直接删除。`);
        } else {
            literalTitleKeys.add(String(title).trim().toLowerCase());
        }
        titleById.set(pid, title);
        aliasToPageId.set(String(title).trim().toLowerCase(), pid);
        if (fm.status) {
            statusById.set(pid, fm.status.toLowerCase());
        }
        // 记录所有别名以检测撞车与死亡角色别名反查
        for (const a of fm.aliases || []) {
            const key = String(a || '').trim().toLowerCase();
            if (!key) continue;
            if (!aliasOwners.has(key)) aliasOwners.set(key, []);
            aliasOwners.get(key).push({ pageId: pid, title, alias: a });
            if (!aliasToPageId.has(key)) aliasToPageId.set(key, pid);
        }
    }

    // 与合并器一致：正常标题优先，旧坏名仅是未重命名时的回退（包括死亡状态核对）。
    for (const [name, pid] of wrappedTitleFallbacks) {
        if (!literalTitleKeys.has(name)) aliasToPageId.set(name, pid);
    }

    // 合入用户配置的强制正名别名表
    for (const rule of canonicalAliases || []) {
        const canonical = String(rule?.canonical || '').trim();
        if (!canonical) continue;
        const canonicalPid = aliasToPageId.get(canonical.toLowerCase()) || normalizePageId(canonical);
        for (const a of rule?.aliases || []) {
            const k = String(a || '').trim().toLowerCase();
            if (k) aliasToPageId.set(k, canonicalPid);
        }
    }

    // 同时检查旧库中已死亡的角色（防止本次变更把死人静默改成其他状态或直接让死人行动）
    const prevStatusById = new Map();
    for (const [relPath, content] of Object.entries(currentFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const pid = normalizePageId(relPath);
        const parsed = parsePageMarkdown(content);
        if (parsed.frontmatter.status) {
            prevStatusById.set(pid, parsed.frontmatter.status.toLowerCase());
        }
    }

    // 1.5 关系过时检测：人物页事实已推进很远，但某条人际关系还停在很早的楼层。
    // 防误报规则（与 profile-synthesizer 保持一致）：
    // - 近期刚做过人物画像综合刷新（synthesized_through 距最新事实 < 60 楼）不重复误报；
    // - 关系对象在停滞楼层之后从未在本页事实里再次出现过（久未登场的老熟人），不误报。
    for (const [relPath, content] of Object.entries(nextFiles)) {
        if (!relPath.startsWith('wiki/characters/') || !relPath.endsWith('.md')) continue;
        const pid = normalizePageId(relPath);
        const parsed = parsePageMarkdown(content);
        const factSec = parsed.sections.find((x) => x.heading === '已知事实');
        const relSec = parsed.sections.find((x) => x.heading === '人际关系');
        if (!factSec || !relSec) continue;
        const floorOf = (line) => {
            const tagged = extractBulletFloor(line);
            if (tagged !== null) return tagged;
            // 旧人物页用行尾括号记录事实与关系的更新时间。
            const legacy = line.match(/[（(]F0*(\d+)[）)]\s*$/i);
            return legacy ? Number(legacy[1]) : null;
        };
        const factBullets = parseSectionBullets(factSec.content);
        const factFloors = factBullets.map(floorOf).filter((n) => n != null);
        if (!factFloors.length) continue;
        const maxFactFloor = Math.max(...factFloors);
        const synthThrough = Number(parsed.frontmatter?.extra?.synthesized_through || 0);
        if (synthThrough > 0 && maxFactFloor - synthThrough < 60) continue;

        for (const bullet of parseSectionBullets(relSec.content)) {
            const f = floorOf(bullet);
            if (f == null || maxFactFloor - f < 150) continue;
            const tm = String(bullet).match(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/);
            const targetName = tm ? tm[1].trim() : '';
            if (targetName) {
                const seenAny = factBullets.some((fb) => fb.includes(targetName));
                const seenLater = factBullets.some((fb) => {
                    const ff = floorOf(fb);
                    return ff != null && ff > f + 20 && fb.includes(targetName);
                });
                // 若在早期事实里确实出现过此人，但 f 楼之后从未再登场，说明是久未碰面的老熟人，不误报过时
                if (seenAny && !seenLater) continue;
            }
            addIssue('WARNING', 'STALE_RELATION', pid,
                `人际关系「${bullet}」停在 F${f}，但本页事实已到 F${maxFactFloor}，建议对照原文核实并同步更新末尾楼层号`);
        }
    }

    // 2. 别名撞车检测
    for (const [key, owners] of aliasOwners.entries()) {
        if (owners.length > 1) {
            const names = owners.map((o) => o.title).join(' / ');
            addIssue(
                'WARNING',
                'ALIAS_COLLISION',
                owners[0].pageId,
                `别名“${owners[0].alias}”同时归属于多个词条：${names}（请在【提示词与约束 -> 强制正名映射表】或词条页消歧）`
            );
        }
    }

    // 3. 单页非预期缩水 >30% 检测
    for (const [relPath, before] of Object.entries(currentFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const after = nextFiles[relPath];
        if (after === undefined) continue;
        if (before.length >= 120) {
            const ratio = (before.length - after.length) / before.length;
            if (ratio > 0.30) {
                const pid = normalizePageId(relPath);
                const pct = Math.round(ratio * 100);
                addIssue(
                    'WARNING',
                    'UNEXPECTED_SHRINK',
                    pid,
                    `页面 ${relPath} 内容缩水 ${pct}%（${before.length} → ${after.length} 字符），疑似信息丢失`
                );
                riskSignals.push({
                    kind: 'shrinkOver30',
                    entity: titleById.get(pid) || pid,
                    detail: `${relPath} 缩水 ${pct}%`
                });
            }
        }
    }

    // 4. 基于 changeset 的实时事件体检（死人复活 + 楼层越界）
    if (changeset && Array.isArray(changeset.events)) {
        for (const ev of changeset.events) {
            const fl = Number(ev.floor) || 0;
            if (maxValidFloor > 0 && (fl < 1 || fl > maxValidFloor)) {
                addIssue(
                    'ERROR',
                    'FLOOR_OUT_OF_RANGE',
                    'timeline',
                    `事件楼层号 F${fl} 越界（有效楼层范围 1..${maxValidFloor}）：${ev.summary}`
                );
            }

            if (ev.reality === 'fact') {
                for (const actor of ev.actors || []) {
                    const actorKey = normalizeEntityName(actor).toLowerCase();
                    const pid = aliasToPageId.get(actorKey) || normalizePageId(actor);
                    const curStatus = statusById.get(pid) || prevStatusById.get(pid);
                    if (curStatus === 'dead') {
                        addIssue(
                            'ERROR',
                            'DEAD_ACTOR_REVIVED',
                            pid,
                            `已死亡角色“${actor}”(status=dead) 在 F${fl} 作为客观事实(fact)行动者出现：“${ev.summary}”`
                        );
                        riskSignals.push({
                            kind: 'conflictAlert',
                            entity: actor,
                            detail: `死人复活告警：${actor} 在 F${fl} 作为 fact 行动者`
                        });
                    }
                }
            }
        }
    }

    const error_count = issues.filter((i) => i.severity === 'ERROR').length;
    const warning_count = issues.filter((i) => i.severity === 'WARNING').length;
    const info_count = issues.filter((i) => i.severity === 'INFO').length;

    return {
        error_count,
        warning_count,
        info_count,
        issues,
        riskSignals
    };
}

// 别名感知的断链解析：WASM wiki_lint 只按页标题精确匹配 [[双链]]，
// 但正文常使用别名、小名或简称（如 小雪->林雪、寒->沈寒、半枚残玉->残月玉佩）。
// 若目标能被页标题、aliases、强制正名表、小名规则或唯一后缀确定，就不算断链；
// 无法确定的断链仅作提示降为 WARNING，不计入 ERROR。
export function buildLinkResolver(nextFiles = {}, canonicalAliases = []) {
    const titles = [];
    const aliasToTitle = new Map(); // lowerAlias -> title
    for (const [relPath, content] of Object.entries(nextFiles)) {
        if (!relPath.startsWith('wiki/') || !relPath.endsWith('.md')) continue;
        const parsed = parsePageMarkdown(content);
        const title = parsed.frontmatter.title || normalizePageId(relPath);
        titles.push(title);
        aliasToTitle.set(title.toLowerCase(), title);
        for (const a of parsed.frontmatter.aliases || []) {
            const key = String(a || '').trim().toLowerCase();
            if (key && !aliasToTitle.has(key)) aliasToTitle.set(key, title);
        }
    }
    for (const row of canonicalAliases || []) {
        const a = String(row?.alias || '').trim().toLowerCase();
        const c = String(row?.canonical || '').trim();
        if (a && c) aliasToTitle.set(a, c);
    }
    return { titles, aliasToTitle };
}

export function resolveLinkTarget(target, resolver) {
    const clean = String(target || '').trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    if (resolver.aliasToTitle.has(lower)) return resolver.aliasToTitle.get(lower);
    // 小名规则：「小雪」-> 标题或别名以「雪」结尾或等于「雪」
    if (clean.length >= 2 && clean.startsWith('小')) {
        const core = clean.slice(1).toLowerCase();
        if (resolver.aliasToTitle.has(core)) return resolver.aliasToTitle.get(core);
        const hits = resolver.titles.filter((ttl) => ttl.toLowerCase().endsWith(core));
        if (hits.length === 1) return hits[0];
    }
    // 简称规则：目标是某标题的唯一后缀
    const suffixHits = resolver.titles.filter((ttl) => ttl.length > clean.length && ttl.toLowerCase().endsWith(lower));
    if (suffixHits.length === 1) return suffixHits[0];
    return null;
}

export function runCombinedLint({ stagingVault, currentFiles, nextFiles, changeset = null, maxValidFloor = 0, canonicalAliases = [] }) {
    const wasmLint = stagingVault.runLint(true);
    const rpLint = runRpLint({ currentFiles, nextFiles, changeset, maxValidFloor, canonicalAliases });

    // 断链后处理：别名可解析的直接消解；不可解析的降级 WARNING（指向未建页不是致命错误，
    // 且体检跑的是全库，历史断链若计 ERROR 会滚雪球卡死每一批新批次）
    const resolver = buildLinkResolver(nextFiles, canonicalAliases);
    const issues = [];
    for (const iss of [...wasmLint.issues, ...rpLint.issues]) {
        if (iss.code !== 'BROKEN_LINK') { issues.push(iss); continue; }
        const m = String(iss.detail || '').match(/target page '([^']+)'/) || String(iss.detail || '').match(/\[\[(.+?)\]\]/);
        const target = m ? m[1] : '';
        const resolved = target ? resolveLinkTarget(target, resolver) : null;
        if (resolved) continue; // 别名/小名/简称可达，不算问题
        issues.push({ ...iss, severity: 'WARNING', detail: `${iss.detail}（指向未建页，已降级为提示，不阻塞入库）` });
    }

    const count = (sev) => issues.filter((i) => i.severity === sev).length;
    return {
        total_pages: wasmLint.total_pages,
        total_raw_sources: wasmLint.total_raw_sources,
        error_count: count('ERROR'),
        warning_count: count('WARNING'),
        info_count: count('INFO'),
        issues,
        wasmLint,
        rpLint,
        riskSignals: rpLint.riskSignals
    };
}

export function evaluateReviewGate({ combinedLint, mergerRiskSignals = [], settings }) {
    const policy = settings?.review?.policy || 'risk';
    const flags = settings?.review?.riskFlags || {};
    const allRisks = [...(mergerRiskSignals || []), ...(combinedLint?.riskSignals || [])];

    // 区分“阻塞性致命逻辑错误”与“普通图谱断链提示”：
    // BROKEN_LINK 在长线 RP 中极常见（AI 提及未建页名词），不作为强制拦截审核条件，防止历史断链滚雪球卡死后续批次！
    const blockingErrors = (combinedLint?.issues || []).filter(
        (iss) => iss.severity === 'ERROR' && iss.code !== 'BROKEN_LINK'
    );

    const reasons = [];

    if (policy === 'always') {
        reasons.push('当前审核策略设为「每批均需人工审批」');
    } else if (policy === 'auto') {
        // 全自动静默入库模式：仅在“死人复活”这种严重设定崩坏时拦截，普通问题直接放行入库
        const deadErrs = blockingErrors.filter((e) => e.code === 'DEAD_ACTOR_REVIVED');
        for (const de of deadErrs) {
            reasons.push(`死人复活告警：${de.detail}`);
        }
    } else {
        // 默认 risk 模式：仅拦截致命逻辑 ERROR（死人复活/楼层越界/缺失源文件）或用户勾选的高风险变更
        if (blockingErrors.length > 0) {
            const first = blockingErrors[0];
            reasons.push(`存在 ${blockingErrors.length} 项逻辑错误（${first.code}：${first.detail.slice(0, 48)}）`);
        }
        for (const r of allRisks) {
            if (flags[r.kind] !== false) {
                reasons.push(r.detail);
            }
        }
    }

    return {
        needsReview: reasons.length > 0,
        reasons: Array.from(new Set(reasons)),
        allRisks,
        blockingErrorCount: blockingErrors.length
    };
}
