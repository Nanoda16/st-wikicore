// 写路径 Step 0 & Step 1：只读原始批次切片生成、动态拼接自定义约束 + 锁定 JSON Schema 抽取与强校验

import { DEFAULT_PROMPTS, DEFAULT_STRIP_TAGS, LOCKED_EXTRACTION_SCHEMA, resolveExtractDetailPreset } from '../config/defaults.js';
import { hash8 } from '../storage/mini-vcs.js';
import { createFloorSpace, isCompilableMessage } from '../engine/floors.js';
import { loadOrBootstrapLedger, selectLoopsForAudit } from '../engine/loop-ledger.js';
import { parsePageMarkdown, parseSectionBullets } from '../engine/markdown-ast.js';
import { composeMessagesWithStPreset } from './st-preset-bridge.js';

export const VALID_REALITIES = new Set([
    'fact',
    'dream',
    'imagination',
    'lie',
    'rumor',
    'flashback'
]);

const VALID_TEMPORALS = new Set([
    'present',
    'flashback',
    'parallel'
]);

export const VALID_CATEGORIES = new Set([
    'character',
    'location',
    'faction',
    'item',
    'lore'
]);

export function padFloor(n) {
    return String(Math.max(0, Number(n) || 0)).padStart(4, '0');
}

export function makeBatchId(startFloor, endFloor) {
    return `F${padFloor(startFloor)}-F${padFloor(endFloor)}`;
}

export function makeRawRelPath(startFloor, endFloor) {
    return `raw/chats/f${padFloor(startFloor)}-${padFloor(endFloor)}.md`;
}

export function computeMessageUid(msg) {
    const stamp = String(msg?.send_date || msg?.timestamp || 'nodate').replace(/\s+/g, '_');
    return `${stamp}_${hash8(msg?.mes || msg?.content || '')}`;
}

function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SKIP_TIME_EXTRACT_TAG_RE = /^(?:think|thought|reasoning|cot|comment|style|script)/i;
const TIME_KEY_ORDER = ['date', 'year', 'month', 'day', 'day_count', 'weekday', 'week', 'time', 'period'];
const TIME_KEY_ALIASES = new Map([
    ['date', 'date'], ['日期', 'date'], ['年月日', 'date'], ['纪年', 'date'],
    ['year', 'year'], ['年份', 'year'], ['month', 'month'], ['月份', 'month'],
    ['day', 'day'], ['天数', 'day_count'], ['第几天', 'day_count'], ['day_count', 'day_count'],
    ['weekday', 'weekday'], ['星期', 'weekday'], ['周几', 'weekday'], ['week', 'week'],
    ['time', 'time'], ['时间', 'time'], ['时刻', 'time'], ['clock', 'time'],
    ['period', 'period'], ['时段', 'period']
]);
const NATURAL_TIME_LINE_RE = /(?:\d{2,4}年\s*\d{1,2}月(?:\s*\d{1,2}[日号])?|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|第[0-9一二三四五六七八九十百]+[天日])|(?:\b(?:[01]?\d|2[0-3]):[0-5]\d\b)/;

function parseTimeFromMetadataBlock(blockText) {
    const clean = String(blockText || '')
        .replace(/<[^>]+>/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
    if (!clean) return '';

    // 1. 优先识别通用键值对格式（如 date=... | weekday=... | time=... 或 日期：... 时间：...）
    const fields = new Map();
    const segments = clean.split(/[\n|｜;；]+/).map((x) => x.trim()).filter(Boolean);
    for (const seg of segments) {
        const kv = seg.match(/^([a-zA-Z_\u4e00-\u9fa5]{1,12})\s*[:=：]\s*(.+)$/);
        if (!kv) continue;
        const normKey = TIME_KEY_ALIASES.get(kv[1].trim().toLowerCase());
        if (!normKey) continue;
        const val = kv[2].trim().replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ');
        if (!val || val.length > 40 || /[{};<>]/.test(val)) continue;
        if (!fields.has(normKey)) fields.set(normKey, val);
    }
    if (fields.size > 0) {
        const ordered = [];
        for (const key of TIME_KEY_ORDER) {
            const val = fields.get(key);
            if (val && !ordered.includes(val)) ordered.push(val);
        }
        const joined = ordered.join(' ').trim();
        if (joined && joined.length <= 80) return joined;
    }

    // 2. 回退匹配无键名的自然时间行（例如状态栏单行写出“2026年5月3日 周一 08:30”）
    for (const seg of segments) {
        if (seg.length < 4 || seg.length > 64) continue;
        if (/[{};<>]|https?:\/\/|JSONPatch/i.test(seg)) continue;
        if (NATURAL_TIME_LINE_RE.test(seg)) {
            return seg.replace(/^[-*•·\s]+/, '').replace(/\s+/g, ' ').trim();
        }
    }
    return '';
}

// 在清洗 HTML 注释与自定义状态栏标签之前，通用抽取其中包含的剧情时间元数据，兼容各类时间/状态栏插件
export function extractExternalTimeMarkers(rawText, stripTags = DEFAULT_STRIP_TAGS) {
    const s = String(rawText || '');
    if (!s) return [];
    const candidates = [];
    const pushMarker = (text) => {
        const parsed = parseTimeFromMetadataBlock(text);
        if (parsed && !candidates.includes(parsed)) candidates.push(parsed);
    };

    // 扫描 HTML 注释块
    for (const m of s.matchAll(/<!--([\s\S]*?)-->/g)) {
        if (candidates.length >= 2) break;
        pushMarker(m[1]);
    }

    // 扫描即将被剥离的非思考类自定义标签块（如 <status> 等），严格排除思考链与点评标签
    const tags = Array.isArray(stripTags) && stripTags.length > 0 ? stripTags : DEFAULT_STRIP_TAGS;
    for (const rawTag of tags) {
        if (candidates.length >= 2) break;
        const clean = String(rawTag || '').trim().replace(/^<\/?|\/?>$/g, '');
        if (!clean || SKIP_TIME_EXTRACT_TAG_RE.test(clean)) continue;
        const pattern = clean.endsWith('*')
            ? `${escapeRegExp(clean.slice(0, -1))}[a-zA-Z0-9_-]*`
            : escapeRegExp(clean);
        const pairRe = new RegExp(`<(${pattern})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi');
        for (const m of s.matchAll(pairRe)) {
            if (candidates.length >= 2) break;
            pushMarker(m[2]);
        }
    }
    return candidates;
}

// 清洗酒馆 RP 单楼中的自定义闭合标签（如 <think_nya>、<UpdateVariable>、<comment>）、<style>/<script> 与冗余 HTML 标记
export function sanitizeRpMessageForCompile(rawText, { maxCharsPerFloor = 3600, stripTags = DEFAULT_STRIP_TAGS } = {}) {
    const raw = String(rawText || '');
    const externalTimeMarkers = extractExternalTimeMarkers(raw, stripTags);
    let s = raw;
    // 1. 始终剥离样式表、脚本与 HTML 注释
    s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    s = s.replace(/<!--[\s\S]*?-->/g, '');

    // 2. 按用户配置的自定义闭合标签列表精确剥离（支持成对闭合 <tag>...</tag>、自闭合 <tag/> 及通配前缀如 think*）
    const tags = Array.isArray(stripTags) && stripTags.length > 0 ? stripTags : DEFAULT_STRIP_TAGS;
    for (const rawTag of tags) {
        const clean = String(rawTag || '').trim().replace(/^<\/?|\/?>$/g, '');
        if (!clean) continue;
        const pattern = clean.endsWith('*')
            ? `${escapeRegExp(clean.slice(0, -1))}[a-zA-Z0-9_-]*`
            : escapeRegExp(clean);
        // 先剥离成对闭合块
        const pairRe = new RegExp(`<(${pattern})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi');
        s = s.replace(pairRe, '');
        // 对思考链类标签（think/thinking/thought 等），若出现未闭合开标签则一并截去到文末，防止思考正文泄漏进抽取输入
        if (/^think/i.test(clean) || /^thought/i.test(clean)) {
            const unclosedRe = new RegExp(`<(${pattern})\\b[^>]*>[\\s\\S]*$`, 'gi');
            s = s.replace(unclosedRe, '');
        }
        // 再剥离自闭合标签，如 <StatusPlaceHolderImpl/>
        const selfCloseRe = new RegExp(`<(${pattern})\\b[^>]*\\/?>`, 'gi');
        s = s.replace(selfCloseRe, '');
    }

    // 3. 将块级 HTML 标签换为换行，剥离其余内联标签保留文字内容
    s = s.replace(/<\/?(?:div|p|br|tr|li|section|article|header|footer|h[1-6])[^>]*>/gi, '\n');
    s = s.replace(/<[^>]+>/g, ' ');

    // 4. 清理多余空白与空行
    s = s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (externalTimeMarkers.length > 0) {
        const freshMarkers = externalTimeMarkers.filter((mk) => !s.includes(mk));
        if (freshMarkers.length > 0) {
            const prefix = `[外部时间标记：${freshMarkers.join(' | ')}]`;
            s = s ? `${prefix}\n${s}` : prefix;
        }
    }
    if (s.length > maxCharsPerFloor) {
        const head = Math.floor(maxCharsPerFloor * 0.65);
        const tail = maxCharsPerFloor - head;
        s = `${s.slice(0, head)}\n…（本楼过长，已自动省略中间冗余排版）…\n${s.slice(-tail)}`;
    }
    return s;
}

// Step 0：将选定逻辑楼层区间切片序列化为只读 raw/chats/fXXXX-YYYY.md（通过 FloorSpace 映射当前聊天数组下标）
export function formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize = false, stripTags = DEFAULT_STRIP_TAGS, floorOffset = 0 } = {}) {
    const lines = [
        `# Raw Chat Slice ${makeBatchId(startFloor, endFloor)}`,
        ''
    ];
    const fs = createFloorSpace(floorOffset);
    const slice = fs.sliceLiveByWikiRange(messages, startFloor, endFloor);
    for (const { wikiFloor, msg } of slice) {
        if (!isCompilableMessage(msg)) continue; // /hide 楼（is_system）也是正常对话，必须编译；只跳过空消息与酒馆注释
        // 原始切片保留署名。编译只使用来源标签，避免将账号或作品标题提取为人物。
        const speaker = sanitize
            ? (msg.is_user ? '用户输入' : '模型回复')
            : String(msg.name || (msg.is_user ? '主角' : '角色')).trim();
        const uid = computeMessageUid(msg);
        const rawBody = String(msg.mes || msg.content || '').trim();
        const body = sanitize ? sanitizeRpMessageForCompile(rawBody, { stripTags }) : rawBody;
        lines.push(`## F${padFloor(wikiFloor)} | ${speaker} | ${uid}`);
        lines.push(body);
        lines.push('');
    }
    return lines.join('\n');
}

export function buildEntityBriefTable(vaultManager, maxItems = 120, filesByRelPath = null, { rawBatchText = '' } = {}) {
    const pages = vaultManager?.mainVault ? vaultManager.mainVault.listPages() : [];
    const filtered = pages.filter((p) => p.category !== '_meta' && p.category !== 'episode' && p.category !== 'arc' && p.category !== 'archive');
    if (filtered.length === 0) return '（当前知识库尚无实体，请按剧情提取核心实体）';

    const clip = (t, n) => {
        const x = String(t || '').replace(/\s+/g, ' ').trim();
        return x.length > n ? `${x.slice(0, n)}…` : x;
    };
    // 人物页附带「当前状态 / 人际关系 / 未兑现约定」现状：模型看得见旧值，才会发现关系已过时并发更新指令
    // （注意 WASM listPages 返回 snake_case 的 rel_path，必须同时兼容 relPath 与 rel_path）。
    const stateLines = (page) => {
        if (!filesByRelPath || page.category !== 'character') return '';
        const rel = page.relPath || page.rel_path || '';
        const content = rel ? filesByRelPath[rel] : '';
        if (!content) return '';
        try {
            const parsed = parsePageMarkdown(content);
            const out = [];
            const stateSec = parsed.sections.find((x) => x.heading === '当前状态');
            if (stateSec) {
                const items = parseSectionBullets(stateSec.content).slice(0, 3).map((b) => clip(b, 56));
                if (items.length) out.push(`现状：${items.join('；')}`);
            }
            const relSec = parsed.sections.find((x) => x.heading === '人际关系');
            if (relSec) {
                const items = parseSectionBullets(relSec.content).slice(0, 5).map((b) => clip(b, 56));
                if (items.length) out.push(`关系：${items.join('；')}`);
            }
            const promSec = parsed.sections.find((x) => x.heading === '未兑现约定');
            if (promSec) {
                const items = parseSectionBullets(promSec.content).slice(0, 6).map((b) => clip(b, 72));
                if (items.length) out.push(`未了约定：${items.join('；')}`);
            }
            const mentionedInBatch = !rawBatchText
                || rawBatchText.includes(page.title)
                || (Array.isArray(page.aliases) && page.aliases.some((a) => a && rawBatchText.includes(a)));
            if (mentionedInBatch) {
                const secretSec = parsed.sections.find((x) => x.heading === '秘密');
                if (secretSec) {
                    const items = parseSectionBullets(secretSec.content).slice(-4).map((b) => clip(b, 72));
                    if (items.length) out.push(`当前秘密：${items.join('；')}`);
                }
                const hearsaySec = parsed.sections.find((x) => x.heading === '认知边界');
                if (hearsaySec) {
                    const items = parseSectionBullets(hearsaySec.content).slice(-4).map((b) => clip(b, 72));
                    if (items.length) out.push(`当前认知：${items.join('；')}`);
                }
            }
            return out.length ? `\n  ${out.join('\n  ')}` : '';
        } catch { return ''; }
    };

    const entityLines = filtered
        .slice(0, maxItems)
        .map((p) => {
            const aliases = p.aliases?.length ? ` | 别名: ${p.aliases.join('、')}` : '';
            const sum = p.summary ? ` — ${p.summary}` : '';
            return `- [${p.category}] ${p.title}${aliases}${sum}${stateLines(p)}`;
        })
        .join('\n');

    // 从统一待办账本筛选与本批强关联的 3–8 条待审计约定/伏笔（外加 1 条轮巡名额），要求副模型在 loop_audit 逐项表态
    let openLoopsBlock = '';
    if (filesByRelPath) {
        try {
            const ledger = loadOrBootstrapLedger(filesByRelPath);
            const activeNames = filtered
                .filter((p) => p.category === 'character')
                .map((p) => p.title)
                .filter((t) => !rawBatchText || rawBatchText.includes(t));
            const auditItems = selectLoopsForAudit(ledger, {
                activeNames,
                rawText: rawBatchText,
                maxItems: 10
            });
            if (auditItems.length > 0) {
                const lines = auditItems.map((it) => {
                    const who = it.owners.length ? `[${it.owners.join('/')}]` : '';
                    const dorm = it.status === 'dormant' ? '[休眠待复核]' : '';
                    const st = it.status === 'progressed' && it.progressNote ? `｜当前进展:${clip(it.progressNote, 32)}` : '';
                    return `- [${it.id}][F${it.createdFloor || 0}]${dorm}${who} ${clip(it.text, 76)}${st}`;
                });
                openLoopsBlock = `\n\n【当前未回收伏笔与本批待核查约定（请在 loop_audit 中按原 id 逐项表态 keep / progressed / resolved / expired）】\n${lines.join('\n')}`;
            }
        } catch { /* ignore */ }
    }

    return `${entityLines}${openLoopsBlock}`;
}

export function buildExtractionMessages({ rawBatch, batchId, entityIndex, settings, stContext = null }) {
    const tpl = settings?.prompts?.templates?.extract || DEFAULT_PROMPTS.extract;
    const customRules = (settings?.prompts?.customRules || '').trim() || '（无额外自定义约束）';

    // 详略档位（精简速记/均衡叙事/完整还原/自定义）决定尾部篇幅指令；用户自定义模板与约束照常生效
    const detailPreset = resolveExtractDetailPreset(settings);
    const userContent = tpl
        .replaceAll('{{custom_rules}}', customRules)
        .replaceAll('{{entity_index}}', entityIndex)
        .replaceAll('{{batch_id}}', batchId)
        .replaceAll('{{raw_batch}}', rawBatch) +
        `\n\n仅输出单个合法 JSON 对象，不加解释与围栏。详略档位：${detailPreset.label}。${detailPreset.tailInstruction}`;

    const systemContent = [
        '楼层标题中的用户输入和模型回复仅表示消息来源。只按正文识别人物及其身份，不把来源标签当作人物，不猜测尚未揭示的设定。',
        '严格返回单个合法 JSON 对象，不输出解释文字或多余围栏；若前置指令触发思考过程，最终 JSON 必须完整放入 <wikicore_json>...</wikicore_json> 标签内。',
        '字段约束：\n1. set_status 只允许 alive / dead / missing / sealed，禁止写入剧情句子。\n2. set_state 的 field 固定选用 状态 / 身体状况 / 所在地 / 目标 / 进度，只记本批结束时仍持续成立的状态，不记一次性瞬时动作。\n3. set_relation 对照实体简表，关系明显深化或改变时更新为本批结束时的真实关系。\n4. 角色定下新承诺发 add_promise，可标 scope 为 immediate（日常短期）/ arc（篇章目标）/ long_term（全书主线）；对照【当前未回收伏笔与本批待核查约定】在 loop_audit 中逐项按原 id 表态：仍有效填 keep，有推进填 progressed，已兑现或已揭晓填 resolved，因剧情转向作废失效填 expired；也可通过 resolve_promise 或 foreshadowing_ops 的 resolve / expire 及时核销。\n5. 角色新隐藏的心事或暗中行动发 add_secret；对照实体简表中「当前秘密」，若旧秘密已曝光或坦白发 reveal_secret（转入已知事实）；若心事随阶段演变发 evolve_secret（target 填旧秘密关键词，value 填演变后的新秘密）；若因和解或境遇改变自行消解、无需公开曝光发 retire_secret（target 填旧秘密关键词，静默归档）。\n6. 对照实体简表中「当前认知」，若旧认知已过时或被新消息修正，发 update_hearsay（target 填旧认知关键词，value 填最新认知）或 retire_hearsay 移除已失效的旧认知，避免过期判断长期滞留。\n7. 当人物某条明确旧伤痊愈、阵营转变或长期状态被新事实彻底推翻时，可发 supersede_fact 并在 value 填入足以唯一指向该单条旧事实的精准关键词（严禁填宽泛通用词）。\n8. 不为无名群体或一次性路人建 new_entities。\n9. 所有 floor 填原文标题中的绝对楼层号，禁止填批内相对序号。',
        '按场景记录可独立核对的人物互动。即使玩家角色缺席，也要把有意义的对话、共同经历和关系转折写成独立事件。共同动作的双方均填 actors，摘要写明双方姓名、动作和结果。只旁观的人填 witnesses。幕摘要中的关键人物互动也需有对应的 events 条目及来源楼层。若楼层正文顶部带有 [外部时间标记：...]，视为该楼剧情时间锚点，优先用于填写 story_time 与事件时间坐标。',
        '底层 JSON Schema 契约：',
        LOCKED_EXTRACTION_SCHEMA
    ].join('\n\n');

    return composeMessagesWithStPreset({
        baseSystemContent: systemContent,
        userTaskContent: userContent,
        settings,
        stContext,
        stage: 'extract'
    });
}

function extractJsonObjectText(rawText) {
    let s = String(rawText || '').trim();
    // 优先提取最后一个 <wikicore_json>...</wikicore_json> 收口标签，兼容前置预设触发思维链
    const tagMatches = Array.from(s.matchAll(/<wikicore_json>([\s\S]*?)<\/wikicore_json>/gi));
    if (tagMatches.length > 0) {
        s = tagMatches[tagMatches.length - 1][1].trim();
    } else if (/<wikicore_json>/i.test(s)) {
        const openIdx = s.toLowerCase().lastIndexOf('<wikicore_json>');
        s = s.slice(openIdx + '<wikicore_json>'.length).trim();
    }
    // 剥离模型可能夹带的 <think>...</think> 推理段
    s = s.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
        s = fence[1].trim();
    } else if (/^```(?:json)?/i.test(s)) {
        // 截断时可能只有开头 ```json 没有结尾 ```
        s = s.replace(/^```(?:json)?\s*/i, '').trim();
    }
    const firstBrace = s.indexOf('{');
    if (firstBrace >= 0) {
        const lastBrace = s.lastIndexOf('}');
        // 如果完整闭合取到最后一个 }，否则保留从 { 到末尾交给截断修复器
        s = lastBrace > firstBrace ? s.slice(firstBrace) : s.slice(firstBrace);
    }
    return s;
}

// 截断 JSON 自动闭合修复器：救回因模型输出触及 max_tokens 而在末尾截断的合法前缀
export function repairTruncatedJson(rawText) {
    let s = extractJsonObjectText(rawText);
    if (!s) throw new Error('模型返回内容为空（请检查 API Key、模型 ID 及 Max Tokens 设置）');

    // 先尝试直接解析（含去除尾逗号的小容错）
    try {
        return JSON.parse(s);
    } catch {
        // 如果末尾多出了非 JSON 尾部文字，截到最后一个 } 再试
        const lastBrace = s.lastIndexOf('}');
        if (lastBrace > 0) {
            try {
                return JSON.parse(s.slice(0, lastBrace + 1));
            } catch {
                // 继续走截断修复
            }
        }
    }

    // 扫描字符串与嵌套栈，记录最后一个安全的边界位置并自动补全缺失的闭合括号
    let inStr = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inStr = false;
            }
            continue;
        }
        if (ch === '"') {
            inStr = true;
        } else if (ch === '{' || ch === '[') {
            stack.push(ch);
        } else if (ch === '}' && stack[stack.length - 1] === '{') {
            stack.pop();
        } else if (ch === ']' && stack[stack.length - 1] === '[') {
            stack.pop();
        }
    }

    // 优先回退到完整对象结尾 `},`，避免保留缺字段的残缺尾对象；次选 `],` / `",`，最后保底补全半句
    const candidates = [];
    let cutObj = s;
    for (let tries = 0; tries < 4; tries++) {
        const idx = cutObj.lastIndexOf('},');
        if (idx <= 0) break;
        cutObj = cutObj.slice(0, idx + 1);
        candidates.push(cutObj);
    }
    let cutAny = s;
    for (let tries = 0; tries < 4; tries++) {
        const idx = Math.max(cutAny.lastIndexOf('],'), cutAny.lastIndexOf('",'));
        if (idx <= 0) break;
        cutAny = cutAny.slice(0, idx + 1);
        candidates.push(cutAny);
    }
    let trimmed = s;
    if (inStr) {
        trimmed = trimmed.replace(/\\+$/, '') + '"';
    }
    candidates.push(trimmed);

    for (const cand of candidates) {
        // 重新计算该候选串的未闭合栈并闭合
        let cInStr = false;
        let cEsc = false;
        const cStack = [];
        for (let i = 0; i < cand.length; i++) {
            const ch = cand[i];
            if (cInStr) {
                if (cEsc) cEsc = false;
                else if (ch === '\\') cEsc = true;
                else if (ch === '"') cInStr = false;
                continue;
            }
            if (ch === '"') cInStr = true;
            else if (ch === '{' || ch === '[') cStack.push(ch);
            else if (ch === '}' && cStack[cStack.length - 1] === '{') cStack.pop();
            else if (ch === ']' && cStack[cStack.length - 1] === '[') cStack.pop();
        }
        let fixed = cand.trim().replace(/,\s*$/, '');
        if (cInStr) fixed = fixed.replace(/\\+$/, '') + '"';
        // 清理结尾悬挂的 "key": 残片
        fixed = fixed.replace(/,\s*"[^"]*"\s*:\s*$/, '');
        fixed = fixed.replace(/,\s*$/, '');
        for (let j = cStack.length - 1; j >= 0; j--) {
            fixed += cStack[j] === '{' ? '}' : ']';
        }
        try {
            const parsed = JSON.parse(fixed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch {
            // 试下一个更早的安全截断点
        }
    }

    const sample = String(rawText || '').slice(0, 180).replace(/\s+/g, ' ');
    throw new Error(
        `副模型返回的 JSON 不完整或格式不合法（常见原因：单批楼层原文过长导致输出触及 Max Tokens 截断，建议将单批跨度设为 5–10 楼或将 Max Tokens 调至 8192）。返回片段：${sample}`
    );
}

export function parseAndValidateChangeset(rawText, fallbackBatchId = '') {
    const obj = typeof rawText === 'string'
        ? repairTruncatedJson(rawText)
        : rawText;

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('副模型返回结果不是合法 JSON 对象');
    }

    const toStrArr = (v) => (Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : []);

    const events = Array.isArray(obj.events)
        ? obj.events
            .filter((e) => e && typeof e === 'object' && e.summary)
            .map((e) => {
                const rawReality = String(e.reality || 'fact').trim().toLowerCase();
                const rawTemporal = String(e.temporal || '').trim().toLowerCase();
                // 兼容旧模型把回忆写在 reality="flashback"：真实性与时间性正交拆分，非虚构回忆归为 fact + flashback
                let reality = VALID_REALITIES.has(rawReality) ? rawReality : 'rumor';
                let temporal = VALID_TEMPORALS.has(rawTemporal) ? rawTemporal : 'present';
                if (reality === 'flashback') {
                    reality = 'fact';
                    temporal = 'flashback';
                }
                const storyTime = String(e.story_time || e.storyTime || '').trim().replace(/[\r\n\[\]]+/g, ' ').slice(0, 40);
                return {
                    floor: Number(e.floor) || 0,
                    // 任何未知 reality 严禁当作 fact，降级为 rumor 守住防幻觉底线
                    reality,
                    temporal,
                    story_time: storyTime,
                    actors: toStrArr(e.actors),
                    witnesses: toStrArr(e.witnesses),
                    summary: String(e.summary || '').trim(),
                    importance: Math.min(5, Math.max(1, Number(e.importance) || 3))
                };
            })
        : [];

    const normEntityOp = (raw) => {
        const op = String(raw || '').trim().toLowerCase();
        if (op === 'reveal_secret' || op === 'resolve_secret' || op === 'remove_secret' || op === 'expose_secret' || op === 'clear_secret' || op === 'unhide_secret') {
            return 'reveal_secret';
        }
        if (op === 'evolve_secret' || op === 'update_secret' || op === 'revise_secret') {
            return 'evolve_secret';
        }
        if (op === 'retire_secret' || op === 'dissolve_secret' || op === 'archive_secret' || op === 'expire_secret') {
            return 'retire_secret';
        }
        if (op === 'update_hearsay' || op === 'correct_hearsay' || op === 'revise_hearsay') {
            return 'update_hearsay';
        }
        if (op === 'retire_hearsay' || op === 'clear_hearsay' || op === 'remove_hearsay' || op === 'expire_hearsay') {
            return 'retire_hearsay';
        }
        if (op === 'resolve_promise' || op === 'fulfill_promise' || op === 'close_promise' || op === 'complete_promise' || op === 'expire_promise') {
            return 'resolve_promise';
        }
        return op;
    };

    const entity_ops = Array.isArray(obj.entity_ops)
        ? obj.entity_ops
            .filter((op) => op && typeof op === 'object' && op.entity && op.op)
            .map((op) => ({
                entity: String(op.entity).trim(),
                category: VALID_CATEGORIES.has(String(op.category || '').toLowerCase())
                    ? String(op.category).toLowerCase()
                    : 'character',
                op: normEntityOp(op.op),
                field: String(op.field || '').trim(),
                target: String(op.target || '').trim(),
                from: String(op.from || '').trim(),
                scope: String(op.scope || '').trim().toLowerCase(),
                value: String(op.value || '').trim(),
                event_id: String(op.event_id || op.eventId || '').trim(),
                floor: Number(op.floor) || 0
            }))
        : [];

    const new_entities = Array.isArray(obj.new_entities)
        ? obj.new_entities
            .filter((ne) => ne && typeof ne === 'object' && ne.name)
            .map((ne) => ({
                name: String(ne.name).trim(),
                category: VALID_CATEGORIES.has(String(ne.category || '').toLowerCase())
                    ? String(ne.category).toLowerCase()
                    : 'lore',
                aliases: toStrArr(ne.aliases),
                summary: String(ne.summary || '').trim(),
                first_floor: Number(ne.first_floor) || 0
            }))
        : [];

    const fsBatchStamp = Date.now().toString(36).slice(-4);
    const foreshadowing_ops = Array.isArray(obj.foreshadowing_ops)
        ? obj.foreshadowing_ops
            .filter((f) => f && typeof f === 'object' && (f.text || f.id))
            .map((f, idx) => {
                const rawOp = String(f.op || 'open').trim().toLowerCase();
                const normOp = /^(expire|expired|abandoned|abandon|cancel|cancelled|invalid|obsolete|dropped|void|已作废|已失效|作废|失效|取消)$/.test(rawOp)
                    ? 'expire'
                    : (/^(resolve|resolved|fulfilled|fulfill|close|closed|done|complete|completed|settled|已回收|已完成|已兑现|已解决|回收|兑现|完成)$/.test(rawOp)
                        ? 'resolve'
                        : 'open');
                const fallbackId = `fs-${fsBatchStamp}${idx > 0 ? `-${idx}` : ''}`;
                const cleanId = String(f.id || fallbackId).trim().replace(/^\[+|\]+$/g, '');
                return {
                    op: normOp,
                    id: cleanId || fallbackId,
                    scope: String(f.scope || '').trim().toLowerCase(),
                    text: String(f.text || '').trim(),
                    floor: Number(f.floor) || 0
                };
            })
        : [];

    const loop_audit = Array.isArray(obj.loop_audit)
        ? obj.loop_audit
            .filter((a) => a && typeof a === 'object' && (a.id || a.text || a.note) && a.status)
            .map((a) => ({
                id: String(a.id || '').trim().replace(/^\[+|\]+$/g, ''),
                text: String(a.text || '').trim(),
                status: String(a.status).trim().toLowerCase(),
                note: String(a.note || '').trim(),
                floor: Number(a.floor) || 0
            }))
        : [];

    const conflicts = Array.isArray(obj.conflicts)
        ? obj.conflicts.map((c) => (typeof c === 'string'
            ? { entity: '', floor: 0, detail: c }
            : {
                entity: String(c?.entity || '').trim(),
                floor: Number(c?.floor) || 0,
                detail: String(c?.detail || c?.message || '').trim()
            })).filter((c) => c.detail)
        : [];

    return {
        batch_id: String(obj.batch_id || fallbackBatchId).trim(),
        story_time: {
            start: String(obj.story_time?.start || '').trim(),
            end: String(obj.story_time?.end || '').trim()
        },
        locations: toStrArr(obj.locations),
        episode_summary: String(obj.episode_summary || '').trim(),
        active_cast: toStrArr(obj.active_cast),
        events,
        entity_ops,
        new_entities,
        foreshadowing_ops,
        loop_audit,
        conflicts
    };
}
