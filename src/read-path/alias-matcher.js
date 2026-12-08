// 正名/别名/强制正名映射确定性多模匹配器

import { normalizePageId } from '../engine/vault-manager.js';

// 过于泛化的 2 字通用称呼停用词：防止 AI 自动塞进 aliases 的泛称（如「少女」「少年」「老板」）导致无关实体误触发本轮点名
const GENERIC_ALIAS_STOPWORDS = new Set([
    '少女', '少年', '女孩', '男孩', '女人', '男人', '女子', '男子',
    '小孩', '孩子', '老人', '学生', '老师', '先生', '小姐', '老板',
    '客人', '前辈', '后辈', '学姐', '学长', '同学', '朋友', '伙伴',
    '对手', '主角', '反派', '师父', '师傅', '母亲', '父亲', '妈妈',
    '爸爸', '哥哥', '姐姐', '弟弟', '妹妹', '大人', '骑士', '女仆'
]);

export class AliasMatcher {
    constructor() {
        this._entries = []; // [{ term, lowerTerm, pageId, canonicalTitle, priority }]
        this._canonicalMap = new Map(); // lowerAlias -> canonicalName
    }

    rebuild(pagesList = [], canonicalAliases = []) {
        this._entries = [];
        this._canonicalMap.clear();

        const seen = new Map(); // lowerTerm -> entry

        // 1. 用户强制正名映射表优先
        for (const row of canonicalAliases || []) {
            const alias = String(row?.alias || '').trim();
            const canonical = String(row?.canonical || '').trim();
            if (!alias || !canonical) continue;
            this._canonicalMap.set(alias.toLowerCase(), canonical);
            const pid = normalizePageId(canonical);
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
            const title = String(p.title || p.page_id || '').trim();
            const pid = p.page_id || normalizePageId(title);
            if (!title || !pid) continue;

            const addTerm = (t, priority) => {
                const clean = String(t || '').trim();
                if (clean.length < 2) return; // 跳过单字，防误触发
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

            addTerm(title, 3);
            for (const a of p.aliases || []) {
                const cleanAlias = String(a || '').trim();
                if (!cleanAlias || GENERIC_ALIAS_STOPWORDS.has(cleanAlias)) continue;
                addTerm(cleanAlias, 2);
                if (!this._canonicalMap.has(cleanAlias.toLowerCase())) {
                    this._canonicalMap.set(cleanAlias.toLowerCase(), title);
                }
            }
        }

        // 按词长降序，优先匹配更精确的长正名/长别名
        this._entries = Array.from(seen.values()).sort((a, b) => b.term.length - a.term.length);
    }

    resolveCanonical(name) {
        const clean = String(name || '').trim();
        if (!clean) return '';
        return this._canonicalMap.get(clean.toLowerCase()) || clean;
    }

    matchText(text) {
        const hay = String(text || '').toLowerCase();
        if (!hay || this._entries.length === 0) return [];

        const matchedByPage = new Map();
        for (const entry of this._entries) {
            if (hay.includes(entry.lowerTerm)) {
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
            }
        }
        return Array.from(matchedByPage.values());
    }
}
