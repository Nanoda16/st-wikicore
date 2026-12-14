import { parsePageMarkdown, parseSectionBullets, extractBulletFloor } from '../engine/markdown-ast.js';

const nameForms = actor => [...new Set([actor.canonicalTitle, ...actor.matchedTerms])].filter(Boolean);
const stripCite = line => line.replace(/\s+cite:\S+/g, '');
const canonicalText = text => text.replace(/[「」『』“”《》]/g, '');
const includesName = (text, forms) => forms.some(name => text.includes(canonicalText(name)));
const QUESTION = /谁|哪[个人位次]|何时|什么时候|怎么|为何|为什么|是否|[？?]/;

function queryWithoutNames(query, anchors) {
    let text = canonicalText(query);
    for (const name of anchors.flatMap(a => a.forms).sort((a, b) => b.length - a.length)) {
        text = text.replaceAll(canonicalText(name), ' ');
    }
    return text.trim();
}

function topicPhrases(text) {
    return [...new Set(text.split(/与谁|和谁|什么|为什么|怎么|一起|[的了着过吗呢吧啊呀么是在有和跟把被让给这那我你他她它都还也就又才只很太几多什哪怎别谁\s，。！？、?]+/).flatMap(run => {
        if (run.length < 2) return [];
        const phrases = [run];
        if (run.length >= 3) {
            for (let i = 0; i < run.length - 1; i++) phrases.push(run.slice(i, i + 2));
        }
        return phrases;
    }))].filter(term => !/^(回忆|记得|当时|以前|曾经|发生|后来|之前|为何|以及)$/.test(term));
}

function bestPhrase(text, topics) {
    return topics.reduce((score, term) => text.includes(term) ? Math.max(score, term.length) : score, 0);
}

function resolveActors(records, matcher, main) {
    const people = new Map();
    for (const record of records) {
        for (const actor of matcher.matchText(record)) {
            if (main.getPage(actor.pageId)?.category !== 'character') continue;
            people.set(actor.pageId, { ...actor, mentions: (people.get(actor.pageId)?.mentions || 0) + 1 });
        }
    }
    return [...people.values()];
}

// 在本轮检索结果中按证据挑选幕。近楼上下文继续参与普通候选排序。
export async function findEventFocus({ searchEpisodes, direct, main, matcher, read, currentFloor, retrospective, query }) {
    if (!direct.length || !query || query.length > 80) return null;
    const anchors = direct.map(hit => ({
        forms: nameForms(hit),
        category: main.getPage(hit.pageId)?.category
    })).filter(a => a.category && !['episode', 'arc', '_meta', 'archive'].includes(a.category));
    const question = QUESTION.test(query);
    const topics = topicPhrases(queryWithoutNames(query, anchors));
    const hasObject = anchors.some(a => a.category !== 'character');
    if (!anchors.length || (!question && !retrospective && !hasObject)) return null;
    // 保留输入中的动作信号。单纯点名物件不会触发回忆。
    if (!topics.length && !retrospective) return null;
    const pages = searchEpisodes(query).filter(h => h.bm25_score > 0)
        .map(h => ({ page: main.getPage(h.page_id), lexicalScore: h.bm25_score }))
        .filter(({ page }) => page?.category === 'episode' && page.rel_path?.startsWith('wiki/episodes/'))
        .sort((a, b) => b.lexicalScore - a.lexicalScore).slice(0, 3);
    if (!pages.length) return null;

    const files = await read(pages.map(({ page }) => page.rel_path));
    const candidates = [];
    for (const { page, lexicalScore } of pages) {
        const sections = parsePageMarkdown(files[page.rel_path] || '').sections;
        const index = sections.find(s => s.heading === '关键事件索引');
        const records = [];
        for (const line of parseSectionBullets(index?.content || '')) {
            const floor = extractBulletFloor(line);
            if (!floor || (!question && !retrospective && currentFloor - floor < 40)) continue;
            const text = canonicalText(stripCite(line));
            const found = anchors.filter(a => includesName(text, a.forms));
            if (!found.length) continue;
            const overlap = bestPhrase(text, topics);
            // 人物问句必须在同一条记录中同时找到人物和主题。
            if (!hasObject && !overlap) continue;
            records.push({ line, floor, score: found.length * 2 + overlap });
        }
        if (records.length) {
            const score = Math.max(...records.map(r => r.score));
            candidates.push({ page, lexicalScore, score, records: records.filter(r => r.score >= score - 1) });
        }
    }
    candidates.sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore);
    const best = candidates[0];
    if (!best) return null;
    const records = best.records.map(r => stripCite(r.line));
    const actors = resolveActors(records, matcher, main);

    return {
        episode: best.page.page_id, floors: new Set(best.records.map(r => r.floor)),
        lines: new Set(best.records.map(r => r.line)),
        records, actors,
        topics: [...new Set([...anchors.filter(a => a.category !== 'character').flatMap(a => a.forms), ...topics])],
        names: [...new Set([...anchors.flatMap(a => a.forms), ...actors.flatMap(nameForms)])]
    };
}

// 摘取与事件记录相符的原句，再补入相邻且共享参与者的动作句。
export function selectEventSummary(body, event) {
    const participants = event.actors.flatMap(nameForms).filter(n => n.length >= 2);
    const phrases = new Set();
    for (const line of event.records) {
        for (const run of line.match(/[\u3400-\u9fff]{4,}/g) || []) {
            for (let i = 0; i <= run.length - 4; i++) phrases.add(run.slice(i, i + 4));
        }
    }
    const sentences = body.split(/(?<=[。！？!?])|\n/).map(s => s.trim()).filter(Boolean);
    const strong = sentences.map(sentence => {
        if (bestPhrase(canonicalText(sentence), event.topics)) return true;
        if (!participants.some(n => sentence.includes(n))) return false;
        for (const phrase of phrases) if (sentence.includes(phrase)) return true;
        return false;
    });
    return sentences.filter((sentence, i) => {
        if (strong[i]) return true;
        const neighbors = [i - 1, i + 1].filter(j => strong[j]);
        return participants.filter(n => sentence.includes(n) && neighbors.some(j => sentences[j].includes(n))).length >= 2;
    }).join('\n');
}
