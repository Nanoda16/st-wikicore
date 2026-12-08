// 写路径 Step 0 & Step 1：只读原始批次切片生成、动态拼接自定义约束 + 锁定 JSON Schema 抽取与强校验

import { DEFAULT_PROMPTS, DEFAULT_STRIP_TAGS, LOCKED_EXTRACTION_SCHEMA, resolveExtractDetailPreset } from '../config/defaults.js';
import { hash8 } from '../storage/mini-vcs.js';
import { isCompilableMessage } from '../engine/floors.js';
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

// 清洗酒馆 RP 单楼中的自定义闭合标签（如 <think_nya>、<UpdateVariable>、<comment>）、<style>/<script> 与冗余 HTML 标记
export function sanitizeRpMessageForCompile(rawText, { maxCharsPerFloor = 3600, stripTags = DEFAULT_STRIP_TAGS } = {}) {
    let s = String(rawText || '');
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
        // 先剥离成对闭合块（支持未闭合残留到文末的 think 标签）
        const pairRe = new RegExp(`<(${pattern})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi');
        s = s.replace(pairRe, '');
        // 再剥离自闭合标签，如 <StatusPlaceHolderImpl/>
        const selfCloseRe = new RegExp(`<${pattern}\\b[^>]*\\/?>`, 'gi');
        s = s.replace(selfCloseRe, '');
    }

    // 3. 将块级 HTML 标签换为换行，剥离其余内联标签保留文字内容
    s = s.replace(/<\/?(?:div|p|br|tr|li|section|article|header|footer|h[1-6])[^>]*>/gi, '\n');
    s = s.replace(/<[^>]+>/g, ' ');

    // 4. 清理多余空白与空行
    s = s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (s.length > maxCharsPerFloor) {
        const head = Math.floor(maxCharsPerFloor * 0.65);
        const tail = maxCharsPerFloor - head;
        s = `${s.slice(0, head)}\n…（本楼过长，已自动省略中间冗余排版）…\n${s.slice(-tail)}`;
    }
    return s;
}

// Step 0：将选定楼层切片序列化为只读 raw/chats/fXXXX-YYYY.md
export function formatRawBatchMarkdown(messages, startFloor, endFloor, { sanitize = false, stripTags = DEFAULT_STRIP_TAGS } = {}) {
    const lines = [
        `# Raw Chat Slice ${makeBatchId(startFloor, endFloor)}`,
        ''
    ];
    for (let floor = startFloor; floor <= endFloor; floor++) {
        const msg = messages[floor - 1]; // 1-based 楼层号对应 0-based 数组下标
        if (!isCompilableMessage(msg)) continue; // /hide 楼（is_system）也是正常对话，必须编译；只跳过空消息与酒馆注释
        const speaker = String(msg.name || (msg.is_user ? '主角' : '角色')).trim();
        const uid = computeMessageUid(msg);
        const rawBody = String(msg.mes || msg.content || '').trim();
        const body = sanitize ? sanitizeRpMessageForCompile(rawBody, { stripTags }) : rawBody;
        lines.push(`## F${padFloor(floor)} | ${speaker} | ${uid}`);
        lines.push(body);
        lines.push('');
    }
    return lines.join('\n');
}

export function buildEntityBriefTable(vaultManager, maxItems = 120, filesByRelPath = null) {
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
                const items = parseSectionBullets(promSec.content).slice(0, 3).map((b) => clip(b, 56));
                if (items.length) out.push(`未了约定：${items.join('；')}`);
            }
            return out.length ? `\n  ${out.join('\n  ')}` : '';
        } catch { return ''; }
    };

    return filtered
        .slice(0, maxItems)
        .map((p) => {
            const aliases = p.aliases?.length ? ` | 别名: ${p.aliases.join('、')}` : '';
            const sum = p.summary ? ` — ${p.summary}` : '';
            return `- [${p.category}] ${p.title}${aliases}${sum}${stateLines(p)}`;
        })
        .join('\n');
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
        '严格返回单个合法 JSON 对象，不输出解释文字、思考过程或多余围栏。',
        '字段约束：\n1. set_status 只允许 alive / dead / missing / sealed，禁止写入剧情句子。\n2. set_state 的 field 固定选用 状态 / 身体状况 / 所在地 / 目标 / 进度，只记本批结束时仍持续成立的状态，不记一次性瞬时动作。\n3. set_relation 对照实体简表，关系明显深化或改变时更新为本批结束时的真实关系。\n4. foreshadowing_ops 同时记录角色间的长期约定，写明涉及对象，兑现后发 resolve。\n5. 不为无名群体或一次性路人建 new_entities。\n6. 所有 floor 填原文标题中的绝对楼层号，禁止填批内相对序号。',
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
    // 剥离模型可能夹带的 <think>...</think> 推理段
    s = s.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '').trim();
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
                return {
                    floor: Number(e.floor) || 0,
                    // 任何未知 reality 严禁当作 fact，降级为 rumor 守住防幻觉底线
                    reality: VALID_REALITIES.has(rawReality) ? rawReality : 'rumor',
                    actors: toStrArr(e.actors),
                    witnesses: toStrArr(e.witnesses),
                    summary: String(e.summary || '').trim(),
                    importance: Math.min(5, Math.max(1, Number(e.importance) || 3))
                };
            })
        : [];

    const entity_ops = Array.isArray(obj.entity_ops)
        ? obj.entity_ops
            .filter((op) => op && typeof op === 'object' && op.entity && op.op)
            .map((op) => ({
                entity: String(op.entity).trim(),
                category: VALID_CATEGORIES.has(String(op.category || '').toLowerCase())
                    ? String(op.category).toLowerCase()
                    : 'character',
                op: String(op.op).trim().toLowerCase(),
                field: String(op.field || '').trim(),
                target: String(op.target || '').trim(),
                from: String(op.from || '').trim(),
                value: String(op.value || '').trim(),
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

    const foreshadowing_ops = Array.isArray(obj.foreshadowing_ops)
        ? obj.foreshadowing_ops
            .filter((f) => f && typeof f === 'object' && (f.text || f.id))
            .map((f) => ({
                op: String(f.op || 'open').toLowerCase() === 'resolve' ? 'resolve' : 'open',
                id: String(f.id || `fs-${Date.now().toString(36).slice(-4)}`).trim(),
                text: String(f.text || '').trim(),
                floor: Number(f.floor) || 0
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
        conflicts
    };
}
