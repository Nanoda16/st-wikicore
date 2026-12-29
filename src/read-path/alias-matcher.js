// 正名/别名/强制正名映射确定性多模匹配器

import { normalizePageId } from '../engine/vault-manager.js';
import { normalizeEntityName } from '../engine/entity-name.js';

// 过于泛化的 2 字通用称呼停用词：防止 AI 自动塞进 aliases 的泛称（如「少女」「少年」「老板」）导致无关实体误触发本轮点名
const GENERIC_ALIAS_STOPWORDS = new Set([
    '少女', '少年', '女孩', '男孩', '女人', '男人', '女子', '男子',
    '小孩', '孩子', '老人', '学生', '老师', '先生', '小姐', '老板',
    '客人', '前辈', '后辈', '学姐', '学长', '同学', '朋友', '伙伴',
    '对手', '主角', '反派', '师父', '师傅', '母亲', '父亲', '妈妈',
    '爸爸', '哥哥', '姐姐', '弟弟', '妹妹', '大人', '骑士', '女仆'
]);

// 单字正名受控边界集合：仅在整句直呼或明确句界/标点/虚词边界内触发，避免把「水墨」「墨汁」「石墨」等复合词误判为角色点名
const SINGLE_CHAR_STRIP_PUNCT_RE = /^[\s，,。！？!?、：:；;“”"'‘’（）()【】\[\]《》<>…·—\-~～]+|[\s，,。！？!?、：:；;“”"'‘’（）()【】\[\]《》<>…·—\-~～]+$/g;
const SINGLE_CHAR_HARD_BOUNDARY_RE = /[\s，,。！？!?、：:；;“”"'‘’（）()【】\[\]《》<>…·—\-~～/\\|]/;
const SINGLE_CHAR_LEFT_PARTICLES = new Set(['对', '向', '给', '和', '跟', '把', '被', '让', '叫', '问', '看', '替', '帮', '找']);
const SINGLE_CHAR_RIGHT_PARTICLES = new Set([
    '的', '呢', '吗', '吧', '啊', '呀', '在', '说', '问', '也', '都', '还', '就',
    '是', '有', '没', '不', '和', '跟', '对', '把', '被', '去', '来', '刚', '正'
]);

function matchesSingleCharWithBoundary(hay, ch) {
    if (!hay || !ch || ch.length !== 1) return false;
    const stripped = hay.replace(SINGLE_CHAR_STRIP_PUNCT_RE, '');
    if (stripped === ch) return true;

    let pos = hay.indexOf(ch);
    while (pos >= 0) {
        const prev = pos > 0 ? hay[pos - 1] : '';
        const next = pos + 1 < hay.length ? hay[pos + 1] : '';
        const leftHard = !prev || SINGLE_CHAR_HARD_BOUNDARY_RE.test(prev);
        const rightHard = !next || SINGLE_CHAR_HARD_BOUNDARY_RE.test(next);

        if (leftHard && (rightHard || SINGLE_CHAR_RIGHT_PARTICLES.has(next))) {
            return true;
        }
        if (prev && SINGLE_CHAR_LEFT_PARTICLES.has(prev) && (rightHard || SINGLE_CHAR_RIGHT_PARTICLES.has(next))) {
            const prev2 = pos > 1 ? hay[pos - 2] : '';
            if (!prev2 || SINGLE_CHAR_HARD_BOUNDARY_RE.test(prev2) || SINGLE_CHAR_RIGHT_PARTICLES.has(prev2) || /[我你他她它]/.test(prev2)) {
                return true;
            }
        }
        pos = hay.indexOf(ch, pos + 1);
    }
    return false;
}

export class AliasMatcher {
    constructor() {
        this._entries = []; // [{ term, lowerTerm, pageId, canonicalTitle, priority }]
        this._singleCharEntries = []; // 仅收录单字实体正名与用户强制映射，走受控边界匹配
        this._canonicalMap = new Map(); // lowerAlias -> canonicalName
    }

    rebuild(pagesList = [], canonicalAliases = []) {
        this._entries = [];
        this._singleCharEntries = [];
        this._canonicalMap.clear();

        const seen = new Map(); // lowerTerm -> entry
        const seenSingle = new Map(); // lowerSingleChar -> entry

        const addSingleChar = (t, pageId, canonicalTitle, priority) => {
            const clean = String(t || '').trim();
            if (clean.length !== 1) return;
            const low = clean.toLowerCase();
            if (!seenSingle.has(low) || seenSingle.get(low).priority < priority) {
                seenSingle.set(low, {
                    term: clean,
                    lowerTerm: low,
                    pageId,
                    canonicalTitle,
                    priority
                });
            }
        };

        // 旧坏名仅作为兼容读取回退，不覆盖已存在的裸正名。引用仍使用真实 page_id。
        const pageIdsByName = new Map();
        for (const p of pagesList || []) {
            if (!p || p.category === '_meta') continue;
            const rawTitle = String(p.title || p.page_id || '').trim();
            const title = normalizeEntityName(rawTitle);
            const pageId = p.page_id || normalizePageId(rawTitle);
            if (!title || !pageId) continue;
            const key = title.toLowerCase();
            if (rawTitle === title || !pageIdsByName.has(key)) pageIdsByName.set(key, pageId);
        }

        // 1. 用户强制正名映射表优先
        for (const row of canonicalAliases || []) {
            const alias = normalizeEntityName(row?.alias);
            const canonical = normalizeEntityName(row?.canonical);
            if (!alias || !canonical) continue;
            this._canonicalMap.set(alias.toLowerCase(), canonical);
            const pid = pageIdsByName.get(canonical.toLowerCase()) || normalizePageId(canonical);
            if (alias.length === 1) {
                addSingleChar(alias, pid, canonical, 2);
                continue;
            }
            seen.set(alias.toLowerCase(), {
                term: alias,
                lowerTerm: alias.toLowerCase(),
                pageId: pid,
                canonicalTitle: canonical,
                priority: 2
            });
        }

        // 2. 全库页面的 title 与 aliases（排除 _meta 枢纽页）
        for (const p of pagesList || []) {
            if (!p || p.category === '_meta') continue;
            const rawTitle = String(p.title || p.page_id || '').trim();
            const title = normalizeEntityName(rawTitle);
            const pid = p.page_id || normalizePageId(rawTitle);
            if (!title || !pid) continue;
            const titlePriority = rawTitle === title ? 3 : 2.5;

            const addTerm = (t, priority) => {
                const clean = String(t || '').trim();
                if (clean.length < 2) return; // 普通子串匹配跳过单字，防误触发
                const low = clean.toLowerCase();
                if (!seen.has(low) || seen.get(low).priority < priority) {
                    seen.set(low, {
                        term: clean,
                        lowerTerm: low,
                        pageId: pid,
                        canonicalTitle: title,
                        priority
                    });
                }
            };

            if (title.length === 1) {
                addSingleChar(title, pid, title, titlePriority);
            } else {
                addTerm(title, titlePriority);
            }
            for (const a of p.aliases || []) {
                const cleanAlias = normalizeEntityName(a);
                if (!cleanAlias || GENERIC_ALIAS_STOPWORDS.has(cleanAlias)) continue;
                addTerm(cleanAlias, 2);
                if (!this._canonicalMap.has(cleanAlias.toLowerCase())) {
                    this._canonicalMap.set(cleanAlias.toLowerCase(), title);
                }
            }
        }

        // 按词长降序，优先匹配更精确的长正名/长别名
        this._entries = Array.from(seen.values()).sort((a, b) => b.term.length - a.term.length);
        this._singleCharEntries = Array.from(seenSingle.values());
    }

    resolveCanonical(name) {
        const clean = normalizeEntityName(name);
        if (!clean) return '';
        return this._canonicalMap.get(clean.toLowerCase()) || clean;
    }

    matchText(text) {
        const hay = String(text || '').toLowerCase();
        if (!hay || (this._entries.length === 0 && this._singleCharEntries.length === 0)) return [];

        const matchedByPage = new Map();
        const recordHit = (entry) => {
            if (!matchedByPage.has(entry.pageId)) {
                matchedByPage.set(entry.pageId, {
                    pageId: entry.pageId,
                    canonicalTitle: entry.canonicalTitle,
                    matchedTerms: [entry.term]
                });
            } else {
                const prev = matchedByPage.get(entry.pageId);
                if (!prev.matchedTerms.includes(entry.term)) {
                    prev.matchedTerms.push(entry.term);
                }
            }
        };

        for (const entry of this._entries) {
            if (hay.includes(entry.lowerTerm)) {
                recordHit(entry);
            }
        }
        for (const entry of this._singleCharEntries) {
            if (matchesSingleCharWithBoundary(hay, entry.lowerTerm)) {
                recordHit(entry);
            }
        }
        return Array.from(matchedByPage.values());
    }
}
