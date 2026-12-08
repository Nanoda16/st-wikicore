// 独立本地原文证据加载器：
// 将「查完整原楼」与「发消息注入短引文」彻底解耦，提供按需单文件读取、消息 UID 哈希复核、
// 严格 POV 出端门禁、去水文句子裁剪（总计 200-300 token）以及防旧文风模仿隔离信封。

import { DEFAULT_STRIP_TAGS } from '../config/defaults.js';
import { computeMessageUid, sanitizeRpMessageForCompile } from '../write-path/extractor.js';
import { estimateTokens } from './view-renderer.js';

const EXPLICIT_FLOOR_RE = /(?:第\s*(\d{1,5})\s*楼|(?<![a-zA-Z0-9])F0*(\d{1,5})(?![a-zA-Z0-9])|(\d{1,5})\s*楼(?:原话|说过|那句|提到))/gi;
const VERBATIM_INTENT_RE = /原话|怎么说的|一字不差|口令|暗号|密码|具体金额|多少钱|几两|数字是多少|信里写|纸条上写|当初说了什么/;

/** 提取用户本轮输入中明确点名的楼层号（最多返回 2 个）。 */
export function detectExplicitFloorRequests(userQuery = '', maxFloors = 2) {
    const s = String(userQuery || '');
    if (!s) return [];
    const found = [];
    const seen = new Set();
    for (const m of s.matchAll(EXPLICIT_FLOOR_RE)) {
        const num = Number(m[1] || m[2] || m[3] || 0);
        if (num > 0 && !seen.has(num)) {
            seen.add(num);
            found.push(num);
            if (found.length >= maxFloors) break;
        }
    }
    return found;
}

/** 检测用户是否在追问字面原话、口令、数字等需要原文核对的细节。 */
export function hasVerbatimEvidenceIntent(userQuery = '') {
    return VERBATIM_INTENT_RE.test(String(userQuery || ''));
}

/** 零 Blob 读取：仅从 head.tree 键名定位包含目标楼层号的 raw/chats/fXXXX-YYYY.md 路径。 */
export function findRawPathForFloor(tree = {}, floorNum = 0) {
    const fl = Math.floor(Number(floorNum) || 0);
    if (fl <= 0 || !tree || typeof tree !== 'object') return '';
    for (const relPath of Object.keys(tree)) {
        const m = relPath.match(/^raw\/chats\/f(\d+)-(\d+)\.md$/i);
        if (!m) continue;
        const s = Number(m[1]);
        const e = Number(m[2]);
        if (fl >= s && fl <= e) return relPath;
    }
    return '';
}

/** 从单个 raw/chats/ 切片文本中精准解析指定楼层的说话人、消息 UID 哈希与正文。 */
export function parseFloorBlockFromRawMarkdown(rawMarkdown = '', floorNum = 0) {
    const fl = Math.floor(Number(floorNum) || 0);
    if (fl <= 0 || !rawMarkdown) return null;
    const lines = String(rawMarkdown).split(/\r?\n/);
    let capturing = false;
    let speaker = '';
    let uid = '';
    const bodyLines = [];

    for (const line of lines) {
        const header = line.match(/^##\s+F0*(\d+)\s*\|\s*([^|]*?)\s*\|\s*(.+?)\s*$/i);
        if (header) {
            if (capturing) break;
            if (Number(header[1]) === fl) {
                capturing = true;
                speaker = String(header[2] || '').trim();
                uid = String(header[3] || '').trim();
            }
            continue;
        }
        if (capturing) {
            bodyLines.push(line);
        }
    }
    if (!capturing) return null;
    return {
        floor: fl,
        speaker: speaker || '角色',
        uid,
        body: bodyLines.join('\n').trim()
    };
}

/** 核验 raw 切片记录的消息指纹是否仍与当前聊天窗口对应楼层一致，防删楼/编辑/换 Swipe 锚点漂移。 */
export function verifyFloorUidMatchesLiveChat(rawUid = '', floorNum = 0, allMessages = []) {
    const fl = Math.floor(Number(floorNum) || 0);
    if (!Array.isArray(allMessages) || allMessages.length === 0) {
        return { ok: true, checkedLive: false, reason: '' };
    }
    if (fl <= 0 || fl > allMessages.length) {
        return { ok: false, checkedLive: true, reason: `第 F${fl} 楼已超出当前聊天总楼数（${allMessages.length} 楼）` };
    }
    const liveMsg = allMessages[fl - 1];
    if (!liveMsg || typeof liveMsg !== 'object') {
        return { ok: false, checkedLive: true, reason: `第 F${fl} 楼在当前聊天中为空` };
    }
    if (!rawUid) {
        return { ok: true, checkedLive: true, reason: '' };
    }
    const liveUid = computeMessageUid(liveMsg);
    if (liveUid !== rawUid) {
        return {
            ok: false,
            checkedLive: true,
            reason: `第 F${fl} 楼内容或 Swipe 已变动，旧原文锚点失效，已回退 Wiki 事实`
        };
    }
    return { ok: true, checkedLive: true, reason: '' };
}

function extractDialogueQuotes(text = '') {
    const quotes = [];
    const re = /(?:“[^”]{2,260}”|「[^」]{2,260}」|『[^』]{2,260}』|"[^"\n]{2,260}")/g;
    for (const m of String(text || '').matchAll(re)) {
        const q = m[0].trim();
        if (q) quotes.push(q);
    }
    return quotes;
}

function splitSentences(text = '') {
    return String(text || '')
        .split(/(?<=[。！？!?…\n])/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter((s) => s.length >= 2);
}

function scoreSentenceForQuery(sentence, queryTerms) {
    let score = 0;
    if (/[“”「」『』"]/.test(sentence)) score += 2.5;
    if (/\d/.test(sentence)) score += 0.6;
    for (const t of queryTerms) {
        if (sentence.includes(t)) score += 3;
    }
    return score;
}

function clipToTokenBudget(text, maxTokens) {
    let s = String(text || '').trim();
    if (!s || estimateTokens(s) <= maxTokens) return s;
    const ratio = maxTokens / Math.max(1, estimateTokens(s));
    const approxChars = Math.max(24, Math.floor(s.length * ratio * 0.92));
    return `${s.slice(0, approxChars).trim()}…`;
}

/** 剥离状态栏与水文，围绕对白和查询关键词裁剪核心片段，并在严格 POV 下实施出端门禁。 */
export function extractEvidenceSnippet(rawBody = '', {
    queryText = '',
    secretMode = 'gm',
    hasPovVisibility = true,
    stripTags = DEFAULT_STRIP_TAGS,
    maxTokens = 140
} = {}) {
    const cleaned = sanitizeRpMessageForCompile(rawBody, { maxCharsPerFloor: 4000, stripTags });
    if (!cleaned) {
        return { blocked: true, reason: '清洗后正文为空', snippet: '', tokens: 0 };
    }

    const qTerms = Array.from(new Set(
        (String(queryText || '').match(/[\u4e00-\u9fff]{2,}|[a-zA-Z0-9]{2,}/g) || [])
            .flatMap((run) => {
                if (/^[a-zA-Z0-9]+$/.test(run)) return [run];
                const out = [];
                for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
                return out;
            })
    ));

    // 严格 POV 出端门禁：禁止放行上帝视角旁白与他人内心独白
    if (secretMode === 'pov') {
        if (!hasPovVisibility) {
            return {
                blocked: true,
                reason: '严格 POV 模式下缺乏当前场景可见性证据，已拦截原文穿透并回退 Wiki 事实',
                snippet: '',
                tokens: 0
            };
        }
        const dialogues = extractDialogueQuotes(cleaned);
        if (dialogues.length === 0) {
            return {
                blocked: true,
                reason: '严格 POV 模式下该楼无公开引号对白（可能为旁白或心理描写），已拦截原文穿透',
                snippet: '',
                tokens: 0
            };
        }
        const ranked = dialogues
            .map((d, idx) => ({ d, idx, score: scoreSentenceForQuery(d, qTerms) }))
            .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
            .slice(0, 2)
            .sort((a, b) => a.idx - b.idx)
            .map((x) => x.d);
        const snippet = clipToTokenBudget(ranked.join(' '), maxTokens);
        return { blocked: false, reason: '', snippet, tokens: estimateTokens(snippet) };
    }

    const sentences = splitSentences(cleaned);
    if (sentences.length === 0) {
        const snippet = clipToTokenBudget(cleaned, maxTokens);
        return { blocked: false, reason: '', snippet, tokens: estimateTokens(snippet) };
    }
    const ranked = sentences
        .map((s, idx) => ({ s, idx, score: scoreSentenceForQuery(s, qTerms) }))
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    const chosen = [];
    let usedTok = 0;
    for (const item of ranked) {
        const t = estimateTokens(item.s);
        if (chosen.length >= 2 && usedTok + t > maxTokens) break;
        chosen.push(item);
        usedTok += t;
        if (usedTok >= maxTokens || chosen.length >= 3) break;
    }
    chosen.sort((a, b) => a.idx - b.idx);
    const snippet = clipToTokenBudget(chosen.map((x) => x.s).join(' '), maxTokens);
    return { blocked: false, reason: '', snippet, tokens: estimateTokens(snippet) };
}

/** 按需读取最多 2 楼的本地原文证据，执行哈希校验、POV 门禁与防模仿隔离封装。 */
export async function loadFloorEvidenceQuotes({
    requestedFloors = [],
    tree = {},
    readTreePathsFn = null,
    allMessages = [],
    queryText = '',
    secretMode = 'gm',
    povVisibleFloors = null,
    stripTags = DEFAULT_STRIP_TAGS,
    maxFloors = 2,
    maxTotalTokens = 280
} = {}) {
    const floors = Array.from(new Set(
        (requestedFloors || [])
            .map((n) => Math.floor(Number(n) || 0))
            .filter((n) => n > 0)
    )).slice(0, maxFloors);

    if (floors.length === 0 || !tree || typeof readTreePathsFn !== 'function') {
        return { requestedFloors: floors, quotes: [], blocked: [], renderedText: '', totalTokens: 0 };
    }

    const floorToPath = new Map();
    const rawPathsToRead = [];
    const blocked = [];

    for (const fl of floors) {
        const rp = findRawPathForFloor(tree, fl);
        if (!rp) {
            blocked.push({ floor: fl, reason: `本地 raw/ 档案中未找到第 F${fl} 楼` });
            continue;
        }
        floorToPath.set(fl, rp);
        if (!rawPathsToRead.includes(rp)) rawPathsToRead.push(rp);
    }

    if (rawPathsToRead.length === 0) {
        return { requestedFloors: floors, quotes: [], blocked, renderedText: '', totalTokens: 0 };
    }

    const rawFiles = await readTreePathsFn(tree, rawPathsToRead);
    const quotes = [];
    let totalTokens = 0;
    const perFloorBudget = Math.max(90, Math.floor(maxTotalTokens / Math.max(1, floors.length)));

    for (const fl of floors) {
        const rp = floorToPath.get(fl);
        if (!rp) continue;
        const parsed = parseFloorBlockFromRawMarkdown(rawFiles[rp] || '', fl);
        if (!parsed) {
            blocked.push({ floor: fl, reason: `未在 ${rp} 中解析出第 F${fl} 楼内容` });
            continue;
        }
        const verify = verifyFloorUidMatchesLiveChat(parsed.uid, fl, allMessages);
        if (!verify.ok) {
            blocked.push({ floor: fl, reason: verify.reason });
            continue;
        }
        const hasPovVisibility = secretMode !== 'pov'
            || !povVisibleFloors
            || povVisibleFloors.has(fl);
        const remainBudget = Math.max(60, Math.min(perFloorBudget, maxTotalTokens - totalTokens));
        const extracted = extractEvidenceSnippet(parsed.body, {
            queryText,
            secretMode,
            hasPovVisibility,
            stripTags,
            maxTokens: remainBudget
        });
        if (extracted.blocked || !extracted.snippet) {
            blocked.push({ floor: fl, reason: extracted.reason || '引文裁剪为空' });
            continue;
        }
        quotes.push({
            floor: fl,
            speaker: parsed.speaker,
            relPath: rp,
            snippet: extracted.snippet,
            tokens: extracted.tokens
        });
        totalTokens += extracted.tokens;
        if (totalTokens >= maxTotalTokens) break;
    }

    if (quotes.length === 0) {
        return { requestedFloors: floors, quotes: [], blocked, renderedText: '', totalTokens: 0 };
    }

    const lines = [
        '### 历史原话核对档案（仅供核实以下楼层的字面台词与细节，不代表当前时空状态，严禁模仿本段旧文风、句式与排版）',
        ...quotes.map((q) => `- [F${q.floor} · ${q.speaker}] ${q.snippet}`)
    ];
    const renderedText = lines.join('\n');
    return {
        requestedFloors: floors,
        quotes,
        blocked,
        renderedText,
        totalTokens: estimateTokens(renderedText)
    };
}
