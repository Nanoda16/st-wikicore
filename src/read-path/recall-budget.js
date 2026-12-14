// 用 1/25 Token 为单位累加，避免逐条向上取整浪费预算。
export function units(text = '') {
    let cost = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        cost += (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
            (c >= 0x3000 && c <= 0x303f) ? 18 : 7;
    }
    return cost;
}

const tokens = cost => Math.ceil(cost / 25);
export const estimateTokens = text => tokens(units(String(text || '')));
const nl = units('\n');

// 仅在单个文本本身过长时按 Unicode 码点截断，省略号也占预算。
function clip(text, limit) {
    const suffix = '…';
    let left = limit - units(suffix);
    let end = 0;
    for (const char of text) {
        left -= units(char);
        if (left < 0) break;
        end += char.length;
    }
    return end ? text.slice(0, end).trimEnd() + suffix : '';
}

// 先满足需求小于份额的页面，剩余份额按权重重新分配。
export function allocateShares(demands, available) {
    if (demands.reduce((sum, d) => sum + d.need, 0) <= available) return demands.map(d => d.need);
    const shares = demands.map(() => 0);
    let weight = demands.reduce((sum, d) => sum + d.weight, 0);
    const order = demands.map(({ need, weight }, i) => ({ need, weight, i }))
        .sort((a, b) => a.need / a.weight - b.need / b.weight);
    for (const d of order) {
        const share = Math.min(d.need, Math.floor(available * d.weight / weight));
        shares[d.i] = share;
        available -= share;
        weight -= d.weight;
    }
    return shares;
}

function asPage(entry) {
    if (entry.page) return entry.page;
    const text = entry.renderedText || '';
    const items = entry.lines || [text];
    return {
        header: entry.header || '', limit: 0,
        sections: [{ heading: entry.title, prefix: '', items: items.map(content => ({
            content, priority: 1, atomic: entry.category === '_evidence' || entry.category === '_meta'
        })) }]
    };
}

function makeState(entry) {
    const page = asPage(entry);
    const headerCost = units(page.header);
    let raw = headerCost;
    const candidates = [];
    const sections = page.sections.map(section => {
        const label = section.countLabel?.(section.items.length) || '';
        const prefixCost = section.prefix ? units(section.prefix + label) + nl : 0;
        const group = {
            heading: section.heading, items: section.items, prefix: section.prefix,
            countLabel: section.countLabel, reserve: section.reserve, prefixCost,
            kept: [], duplicates: 0, reserveIndex: 0, reordered: false
        };
        if (section.items.length) raw += prefixCost;
        section.items.forEach((item, index) => {
            const cost = units(item.content);
            raw += cost + (raw ? nl : 0);
            candidates.push({
                content: item.content, core: item.core, atomic: item.atomic,
                dedupKey: item.dedupKey, priority: item.priority, group, index, cost
            });
        });
        return group;
    });
    const limit = page.limit > 0 ? Math.floor(page.limit) * 25 : Infinity;
    const weight = entry.retroFocus ? 2.5 : entry.category === '_evidence' ? 2 :
        [0, 2, 1.25, 0.75, 0.55][entry.priorityTier] || 1;
    return { entry, page, weight, limit, raw, headerCost, candidates, sections,
        need: Math.min(raw, limit), used: 0, clipped: false, pending: [] };
}

function publicEntry({ page, renderedText, retroFocus, header, lines, requiredFloors, ...info }) {
    return info;
}

function finish(state) {
    const { entry, page, raw, used, sections, clipped } = state;
    const info = publicEntry(entry);
    const parts = [page.header];
    const prunedSections = [];
    for (const group of sections) {
        const kept = group.kept;
        if (group.reordered) kept.sort((a, b) => a.index - b.index);
        const total = group.items.length - group.duplicates;
        if (kept.length < total) prunedSections.push({ heading: group.heading, kept: kept.length, total });
        if (kept.length) {
            const prefix = group.prefix + (group.countLabel?.(kept.length) || '');
            if (prefix) parts.push(prefix);
            for (const item of kept) parts.push(item.content);
        }
    }
    const renderedText = parts.filter(Boolean).join('\n');
    const trimmedBy = clipped ? 'hard_truncate' : prunedSections.length ? 'smart_prune' : 'none';
    const fair = state.share < state.need;
    const truncated = trimmedBy !== 'none';
    return {
        ...info, renderedText, tokens: estimateTokens(renderedText), rawTokens: tokens(raw),
        configuredCharBudget: page.limit || 0,
        charTokenBudget: fair ? tokens(Math.max(used, state.share)) : (page.limit || 0),
        charBudgetTruncated: clipped && !fair, trimmedBy, prunedSections, truncated,
        budgetCapReason: truncated ? (fair ? 'fair_share' : 'tier_budget') : '',
        truncatedBy: !truncated ? '' : clipped ? (fair ? 'recallBudget' : 'charTokenBudget') : 'charSmartPrune'
    };
}

// 首轮只消费自己的份额。二轮只补入剩余空间能容纳的内容，不撤回已接纳的事实。
export function planRecall(entries, available, keys = new Set()) {
    const states = entries.map(makeState);
    let remaining = Math.max(0, available);
    const shares = allocateShares(states, Math.max(0, remaining - Math.max(0, states.length - 1) * 2 * nl));
    let started = 0;
    const anchors = entries.some(e => e.requiredFloors?.length) ? new Set() : null;
    function accept(s, item, cap, allowClip) {
        const group = item.group;
        if (s.entry.requiredFloors?.some(f => !anchors.has(f))) return false;
        while (item.dedupKey && keys.has(item.dedupKey)) {
            // 主选事实已由其他页面采用，用同页下一条独有事实补位。
            group.spares ??= group.reserve?.() || [];
            const spare = group.spares[group.reserveIndex++];
            if (spare) {
                Object.assign(item, spare, { cost: units(spare.content) });
                continue;
            }
            group.duplicates++;
            return true;
        }
        const separator = !s.used && started ? 2 * nl : 0;
        const prefix = (s.used ? 0 : s.headerCost) + (s.used || s.headerCost ? nl : 0)
            + (group.kept.length ? 0 : group.prefixCost);
        const room = Math.min(cap - s.used, remaining - separator) - prefix;
        if (room < 0) return false;
        let { cost, content } = item;
        if (cost > room) {
            if (!allowClip || item.atomic || item.dedupKey || !room) return false;
            content = clip(content, room);
            if (!content) return false;
            cost = units(content);
            s.clipped = true;
        }
        if (!s.used) started++;
        s.used += prefix + cost;
        remaining -= separator + prefix + cost;
        if (group.kept.length && group.kept[group.kept.length - 1].index > item.index) group.reordered = true;
        item.content = content;
        group.kept.push(item);
        if (item.dedupKey) keys.add(item.dedupKey);
        if (anchors && !s.clipped && s.entry.category !== '_evidence') {
            for (const m of content.matchAll(/\[F0*(\d+)\]/gi)) anchors.add(Number(m[1]));
        }
        return true;
    }

    for (const [index, s] of states.entries()) {
        s.share = shares[index];
        if (s.raw > s.share) {
            s.page.rank?.(s.candidates);
            s.candidates.sort((a, b) => b.priority - a.priority);
        }
        for (const item of s.candidates) {
            const oversized = item.cost > s.limit - s.headerCost - item.group.prefixCost - nl;
            const clipCore = item.core && !s.used && (oversized || (s.candidates.length === 1 && s.share < s.need));
            if (!accept(s, item, s.share, clipCore)) s.pending.push(item);
        }
        // 没有正文的极简人物仍可注入身份和生死信息。
        if (!s.used && s.headerCost && !s.pending.length && s.headerCost <= s.share) {
            const sep = started ? 2 * nl : 0;
            if (s.headerCost + sep <= remaining) {
                s.used = s.headerCost;
                remaining -= s.used + sep;
                started++;
            }
        }
    }
    for (const s of states) {
        for (const item of s.pending) {
            if (!accept(s, item, s.limit, false) && !s.used) s.firstOversize ??= item;
        }
    }
    // 无法完整放下任何条目的页面，才考虑截短单条正文。引文、事实以及待办保持完整。
    for (const s of states) {
        if (!s.used && s.firstOversize) accept(s, s.firstOversize, s.limit, true);
    }

    const includedEntries = [];
    const droppedEntries = [];
    for (const s of states) {
        if (s.used) includedEntries.push(finish(s));
        else if (s.raw) {
            droppedEntries.push({ ...publicEntry(s.entry), tokens: tokens(s.raw), droppedBy: 'recallBudget' });
        }
    }
    return { includedEntries, droppedEntries };
}
