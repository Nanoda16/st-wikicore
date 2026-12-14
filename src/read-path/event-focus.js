import { parsePageMarkdown, parseSectionBullets, extractBulletFloor } from '../engine/markdown-ast.js';

// 只在本轮命中的幕中寻找同一条事件，不用近楼上下文给历史事件加分。
export async function findEventFocus({ hits, direct, main, matcher, read, currentFloor, retrospective, query }) {
    if (!direct.length || !hits.length) return null;
    const anchors = direct.map(hit => ({
        ...hit, category: main.getPage(hit.pageId)?.category
    })).filter(a => a.category && !['episode', 'arc', '_meta', 'archive'].includes(a.category));
    const subjects = anchors.filter(a => a.category === 'character');
    const objects = anchors.filter(a => a.category !== 'character');
    if (!anchors.length || (!retrospective && (!objects.length || !subjects.length))) return null;
    const names = a => [...new Set([a.canonicalTitle, ...a.matchedTerms])].filter(Boolean);
    let residual = query;
    for (const name of anchors.flatMap(names).sort((a, b) => b.length - a.length)) residual = residual.replaceAll(name, ' ');
    const terms = residual.split(/[的了着过吗呢吧啊呀么是在有和跟把被让给这那我你他她它都还也就又才只很太几多什哪怎别\s，。！？、]+/).filter(t => t.length >= 2);
    if (!retrospective && (!terms.length || query.length > 48)) return null;
    const pages = hits.filter(h => h.bm25_score > 0).map(h => main.getPage(h.page_id))
        .filter(p => p?.category === 'episode' && p.rel_path?.startsWith('wiki/episodes/')).slice(0, 3);
    if (!pages.length) return null;
    const files = await read(pages.map(p => p.rel_path));
    const matches = [];
    for (const page of pages) {
        const parsed = parsePageMarkdown(files[page.rel_path] || '');
        const index = parsed.sections.find(s => s.heading === '关键事件索引');
        for (const line of parseSectionBullets(index?.content || '')) {
            const floor = extractBulletFloor(line);
            if (!floor) continue;
            const text = line.replace(/\s+cite:\S+/g, '');
            const found = anchors.filter(a => names(a).some(n => text.includes(n)));
            const paired = found.some(a => objects.includes(a)) && found.some(a => subjects.includes(a));
            const overlap = terms.filter(t => text.includes(t)).length;
            // 不能仅凭同名人物或一个地点把普通对话切换成回忆。
            if (!paired && !(retrospective && found.length && overlap)) continue;
            matches.push({ page, floor, line, text, found, score: found.length + overlap });
        }
    }
    matches.sort((a, b) => b.score - a.score);
    const best = matches[0];
    if (!best || (!retrospective && currentFloor - best.floor < 40)) return null;
    if (!retrospective && matches.some(m => m.score === best.score && m.page !== best.page && currentFloor - m.floor < 40)) return null;
    const related = matches.filter(m => m.page === best.page && m.score === best.score);
    const people = new Map();
    for (const m of related) {
        for (const actor of matcher.matchText(m.text)) {
            if (main.getPage(actor.pageId)?.category !== 'character') continue;
            const prev = people.get(actor.pageId);
            // 一条事件内的全名和简称只计一次。优先保留贯穿多条记录的人物。
            people.set(actor.pageId, { ...actor, mentions: (prev?.mentions || 0) + 1 });
        }
    }
    return {
        episode: best.page.page_id, floors: new Set(related.map(m => m.floor)),
        lines: new Set(related.map(m => m.line)),
        records: related.map(m => m.text),
        topics: [...new Set([...best.found.filter(a => a.category !== 'character').flatMap(names), ...terms])],
        actors: [...people.values()],
        names: [...new Set([...anchors, ...people.values()].flatMap(names))]
    };
}

// 仅摘取含主题词，或同时有事件参与者和共享短语的原句。仅日期、地名重叠不够。
export function selectEventSummary(body, event) {
    const participants = event.actors.flatMap(a => [a.canonicalTitle, ...a.matchedTerms]).filter(n => n.length >= 2);
    const phrases = new Set();
    for (const line of event.records) {
        for (const run of line.match(/[\u3400-\u9fff]{4,}/g) || []) {
            for (let i = 0; i <= run.length - 4; i++) phrases.add(run.slice(i, i + 4));
        }
    }
    return body.split(/(?<=[。！？!?])|\n/).map(s => s.trim()).filter(sentence => {
        if (event.topics.some(t => t.length >= 2 && sentence.includes(t))) return true;
        if (!participants.some(n => sentence.includes(n))) return false;
        for (const phrase of phrases) if (sentence.includes(phrase)) return true;
        return false;
    }).join('\n');
}
