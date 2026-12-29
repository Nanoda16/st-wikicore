import { LINT_REVIEW_TOOLS, lintReviewInstruction } from './lint-review.js';
import { sha256HexSync } from '../storage/mini-vcs.js';
import { normalizeEntityName } from '../engine/entity-name.js';
// Wiki 维护助手（Agent Harness）：权限受限在查、改 Wiki 内容范围内的对话助手。
// 用法示例：「核对某角色页里的人际关系，对照 F90-F130 原文，写错了就改」。
// 协议：统一使用 JSON 动作协议，每轮输出纯文本或 {"tool":"...","args":{...}}。
// 权限分三档（settings.agent.permission）：readonly / ask / auto，所有写入走独立 commit 可回滚。

import { parsePageMarkdown, serializePageMarkdown, isPageLocked } from '../engine/markdown-ast.js';
import {
    CREATE_PAGE_DIRS,
    buildNewPageMarkdown,
    findConflictingEntity,
    normalizeEntryBullets,
    normalizeLookupKey,
    validateNewPageInput
} from '../ui/create-page-dialog.js';
import { stripReasoningTags, unwrapCodeFence } from '../engine/llm-output.js';
import { parseRawSliceFloors, extractRawFloorRange as extractRawFloorRangeBase } from '../engine/raw-slice.js';
import { estimateTokens } from '../read-path/view-renderer.js';
import { DEFAULT_STRIP_TAGS } from '../config/defaults.js';
import { sanitizeRpMessageForCompile } from '../write-path/extractor.js';

export { parseRawSliceFloors };

export const AGENT_PERMISSIONS = Object.freeze(['readonly', 'ask', 'auto']);
export const AGENT_MAX_TOOL_ROUNDS = 32;
export const AGENT_DEFAULT_CONTEXT_BUDGET = 32000;
const TOOL_RESULT_BUDGET = 7000;
const PAGE_READ_BUDGET = 7000;

export { normalizeEntryBullets, findConflictingEntity };

export function createConflict(files, title, aliases = []) {
    if (!files || typeof files !== 'object') return '未加载当前 Wiki，不能新建';
    const conflict = findConflictingEntity(files, title, aliases);
    return conflict ? conflict.reason : '';
}

export const AGENT_OPENAI_TOOLS = Object.freeze([
    { type: 'function', function: {
        name: 'create_page', description: '按用户明确要求创建新词条，不覆盖同名词条或同别名词条；事实须有原文依据。',
        parameters: { type: 'object', properties: {
            title: { type: 'string' }, category: { type: 'string', enum: [...CREATE_PAGE_DIRS.keys()] },
            aliases: { type: 'string', description: '可选，多个别名用逗号或中文逗号分隔' },
            summary: { type: 'string' }, body: { type: 'string', description: '可选的已核实正文，每行一条要点' }
        }, required: ['title','category','summary'] }
    } },
    {
        type: 'function',
        function: {
            name: 'list_pages',
            description: '列出 Wiki 页面清单，可按分类筛选。',
            parameters: {
                type: 'object',
                properties: {
                    category: { type: 'string', description: '可选分类：character、location、faction、item、lore、episode、arc、_meta' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'search_wiki',
            description: '按关键词检索 Wiki 页面。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: '检索关键词' }
                },
                required: ['query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_page',
            description: '读取指定 Wiki 页面或指定小节内容，超长页可传 section 或 offset 分页读取。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    section: { type: 'string', description: '可选小节名，如 已知事实、人际关系' },
                    offset: { type: 'integer', description: '可选字符偏移量，用于分页续读' }
                },
                required: ['page']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'grep_page',
            description: '在指定页面内按关键词检索匹配行及所属小节。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    pattern: { type: 'string', description: '检索关键词' }
                },
                required: ['page', 'pattern']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_raw',
            description: '按楼层闭区间精准读取原始聊天正文（自动剥离思考标签），超长可用 offset 分页续读。',
            parameters: {
                type: 'object',
                properties: {
                    startFloor: { type: 'integer', description: '起始楼层号（1 起算）' },
                    endFloor: { type: 'integer', description: '结束楼层号（含）' },
                    offset: { type: 'integer', description: '可选字符偏移量，用于分页续读' }
                },
                required: ['startFloor', 'endFloor']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'replace_text',
            description: '精确替换指定页面中的单处文本片段。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    oldText: { type: 'string', description: '页面中现有的精确原文片段' },
                    newText: { type: 'string', description: '替换后的新文本' }
                },
                required: ['page', 'oldText', 'newText']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'edit_section',
            description: '重写指定页面的某个非锁定小节正文。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    heading: { type: 'string', description: '小节标题，如 已知事实、人际关系' },
                    content: { type: 'string', description: '重写后的小节完整正文' }
                },
                required: ['page', 'heading', 'content']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'delete_bullets',
            description: '删除指定页面某小节中包含匹配文本的条目行。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    heading: { type: 'string', description: '小节标题' },
                    matchText: { type: 'string', description: '用于定位待删条目行的关键词片段' }
                },
                required: ['page', 'heading', 'matchText']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'delete_page',
            description: '删除确认无用的孤立路人页或重复碎片页，不可删 _meta 核心页或锁定页。',
            parameters: {
                type: 'object',
                properties: {
                    page: { type: 'string', description: '页面标题或路径' },
                    reason: { type: 'string', description: '删除原因' }
                },
                required: ['page', 'reason']
            }
        }
    }
]);

export const AGENT_NATIVE_SYSTEM_PROMPT = `你是 WikiCore 的 Wiki 维护助手，负责核查和修正 SillyTavern 长期记忆 Wiki。

工作方式：
- 接口已挂载原生函数工具，需要查页、检索、读原文或修改词条时直接发起工具调用；如需要同时核对多个页面或多段楼层，可在同一步并行调用多个只读查询工具以提高效率。
- 全部核查或修改完成后，直接输出清晰的最终中文答复。

规则：
1. 核对事实正误只认 read_raw 读到的原始楼层，不凭印象脑补。
2. 改动保持最小范围，能用 replace_text 就不整节重写；精简时保留 [Fxxx] 出处。
3. 需要修改多处时连续调工具全部完成再汇报，最终答复写明改了哪页、哪处以及依据楼层。
4. 找不到页面或原文时如实说明，不编造。`;

export const AGENT_SYSTEM_PROMPT = `你是 WikiCore 的 Wiki 维护助手，负责核查和修正 SillyTavern 长期记忆 Wiki。

回复格式：每轮只做一件事，要么调用一个工具，要么输出最终中文答复。
若接口已提供原生函数工具，请直接调用对应工具函数；否则仅输出单个纯文本 JSON 对象，不加其他文字：{"tool":"工具名","args":{...}}

可用工具：
- create_page：{"tool":"create_page","args":{"category":"location","title":"旧书屋","summary":"用户给出的摘要","body":"原文已知细节"}}；只按明确要求新建。
- list_pages：{"tool":"list_pages","args":{"category":"character"}}，category 可省略，列出页面清单。
- search_wiki：{"tool":"search_wiki","args":{"query":"关键词"}}，按关键词检索页面。
- read_page：{"tool":"read_page","args":{"page":"标题或路径","section":"小节名可选","offset":0}}，读取页面或指定小节，超长页可传 section 或 offset 分页读取。
- grep_page：{"tool":"grep_page","args":{"page":"标题或路径","pattern":"关键词"}}，在超长页内按关键词检索匹配行及所属小节。
- read_raw：{"tool":"read_raw","args":{"startFloor":90,"endFloor":95,"offset":0}}，按楼层精准读取原始聊天正文（自动剥离思考过程标签），超长时可缩小范围或用 offset 分页续读。
- replace_text：{"tool":"replace_text","args":{"page":"标题或路径","oldText":"原文片段","newText":"替换文本"}}，精确替换单处文本。
- edit_section：{"tool":"edit_section","args":{"page":"标题或路径","heading":"已知事实","content":"新正文"}}，整节重写。
- delete_bullets：{"tool":"delete_bullets","args":{"page":"标题或路径","heading":"已知事实","matchText":"匹配文本"}}，删除包含该文本的条目行。
- delete_page：{"tool":"delete_page","args":{"page":"标题或路径","reason":"删除原因"}}，删除确认无用的孤立路人页或重复碎片页，不可删 _meta 核心页或锁定页。

规则：
1. 核对事实正误只认 read_raw 读到的原始楼层，不凭印象脑补。
2. 改动保持最小范围，能用 replace_text 就不整节重写；精简时保留 [Fxxx] 出处。
3. 需要修改多处时连续调工具全部完成再汇报，最终答复写明改了哪页、哪处以及依据楼层。
4. 找不到页面或原文时如实说明，不编造。`;

function truncate(text, budget) {
const s = String(text || '');
return s.length > budget? `${s.slice(0, budget)}\n…（已截断，共 ${s.length} 字）`: s;
}

/**
 * 按指定闭区间 [startFloor, endFloor] 精准抽取原始聊天正文（复用共享 raw-slice 解析层并默认接入思考标签剥离）。
 */
export function extractRawFloorRange({
    files = {},
    liveMessages = [],
    floorOffset = 0,
    startFloor = 1,
    endFloor = 1,
    stripTags = DEFAULT_STRIP_TAGS,
    includeRawTags = false,
    maxCharsPerFloor = 2400
} = {}) {
    return extractRawFloorRangeBase({
        files,
        liveMessages,
        floorOffset,
        startFloor,
        endFloor,
        sanitizeFn: sanitizeRpMessageForCompile,
        stripTags,
        includeRawTags,
        maxCharsPerFloor
    });
}

/** 从模型回复里解析工具调用：纯 JSON 或 ```json 代码块，或混杂文本中的第一个含 tool 的对象。 */
export function parseAgentToolCall(text) {
const raw = stripReasoningTags(text, { includeExtended: true });
const candidates = [];
const unwrapped = unwrapCodeFence(raw);
if (unwrapped && unwrapped !== raw) candidates.push(unwrapped);
candidates.push(raw);
const braceStart = raw.indexOf('{');
if (braceStart >= 0) candidates.push(raw.slice(braceStart));
for (const cand of candidates) {
try {
const obj = JSON.parse(cand);
if (obj && typeof obj.tool === 'string') return { tool: obj.tool, args: obj.args || {}};
} catch { /* try next */}
// 容错：截到最后一个} 再试一次
const lastBrace = cand.lastIndexOf('}');
if (lastBrace > 0) {
try {
const obj = JSON.parse(cand.slice(0, lastBrace + 1));
if (obj && typeof obj.tool === 'string') return { tool: obj.tool, args: obj.args || {}};
} catch { /* give up on this candidate */}
}
}
return null;
}

export const AGENT_WRITE_TOOLS = Object.freeze(['create_page', 'replace_text', 'edit_section', 'delete_bullets', 'delete_page', 'record_lint_review']);

/**
* 工具执行器：deps 由宿主注入。
* deps = {
* vaultManager, // listPages()/getPageByTitle()/resolvePage()
* searchFn(query) -> [{title, category, summary, score}], // 可空
* readRawRange(startFloor, endFloor) -> Promise<string>, // 读原始楼层文本
* saveFiles(filesMap, summary) -> Promise<void>, // 一笔版本提交
* permission: 'readonly'|'ask'|'auto',
*}
*/
export class WikiAgentTools {
constructor(deps) {
this.deps = deps;
// ask 档位下挂起的写入：{id, tool, args, pageTitle, preview}
this.pendingWrites = [];
this._pendingSeq = 0;
}

setPermission(p) {
this.deps.permission = AGENT_PERMISSIONS.includes(p)? p: 'ask';
}

_resolvePage(pageRef) {
const vm = this.deps.vaultManager;
if (!vm ||!pageRef) return null;
const pages = (vm.listPages() || []).map((x) => ({ ...x, relPath: x.relPath || x.rel_path || '' }));
        const ref = String(pageRef || '').trim();
        if (!ref) return null;
        const name = normalizeEntityName(ref);
        return pages.find((x) => x.relPath === ref)
            || pages.find((x) => x.title === name)
            || pages.find((x) => x.title === ref || x.id === ref || x.page_id === ref)
            || pages.find((x) => x.title && normalizeEntityName(x.title) === name)
            || pages.find((x) => x.title && (ref.includes(x.title) || x.title.includes(ref)))
            || null;
}

async _headFiles() {
return this.deps.getHeadFiles? await this.deps.getHeadFiles(): null;
}

/** 取得某页最新内容：若 ask 模式下已有未确认的挂起修改，在此基础上继续叠加，避免同页多处修改互相覆盖。 */
_latestContentFor(relPath, headFiles) {
for (let i = this.pendingWrites.length - 1; i >= 0; i--) {
if (this.pendingWrites[i].relPath === relPath) return this.pendingWrites[i].newContent;
}
return headFiles?.[relPath];
}

async run(tool, args = {}) {
switch (tool) {
case 'create_page': return this._createPage(args);
case 'list_pages': return this._listPages(args);
case 'search_wiki': return this._search(args);
case 'read_page': return this._readPage(args);
case 'grep_page': return this._grepPage(args);
case 'read_raw': return this._readRaw(args);
case 'replace_text':
case 'edit_section':
case 'delete_bullets':
case 'delete_page':
return this._write(tool, args);
default:
return { ok: false, text: `未知工具：${tool}`};
}
}

async _createPage(args) {
    if (this.deps.permission === 'readonly') return { ok:false, text:'只读权限不能新建词条' };
    const validated = validateNewPageInput(args);
    if (!validated.ok) return { ok:false, text:validated.error };
    const { title, category, summary, aliases, body, normalizedBody, relPath } = validated.value;
    const vault = this.deps.getVaultId?.();
    if (this.deps.getVaultId && !vault) return {ok:false,text:'当前 Wiki 尚未加载，请先打开或编译 Wiki'};
    const files = await this._headFiles();
    if (vault !== this.deps.getVaultId?.()) return {ok:false,text:'当前 Wiki 已切换，请重新创建'};
    const checkKeys = new Set([title, ...aliases].map(normalizeLookupKey).filter(Boolean));
    const pendingDup = this.pendingWrites.find((p) => {
        if (p.tool !== 'create_page') return false;
        const pNames = [p.pageTitle, ...(p.args?.aliases ? (Array.isArray(p.args.aliases) ? p.args.aliases : String(p.args.aliases).split(/[,，]/)) : [])];
        return pNames.some((n) => checkKeys.has(normalizeLookupKey(n)));
    })?.preview;
    const duplicate = createConflict(files, title, aliases) || pendingDup;
    if (duplicate) return { ok:false, text:`未创建：${duplicate}` };
    const newContent = buildNewPageMarkdown({ title, category, summary, aliases, normalizedBody });
    const aliasHint = aliases.length ? `，别名：${aliases.join('、')}` : '';
    const lineHint = normalizedBody ? `，初始条目 ${normalizedBody.split('\n').length} 条` : '';
    const preview = `新建「${title}」→ ${relPath}：${summary}${aliasHint}${lineHint}`;
    if (this.deps.permission !== 'auto') {
        const id = `pw${++this._pendingSeq}`;
        this.pendingWrites.push({id, vault, tool:'create_page', args:{title, category, summary, aliases, body}, pageTitle:title, relPath, newContent, preview});
        return { ok:true, pending:id, text:`待确认：${preview}` };
    }
    await this.deps.saveFiles({[relPath]:newContent}, preview, [title]);
    return { ok:true, text:`已创建：${preview}` };
}

_listPages(args) {
const pages = this.deps.vaultManager?.listPages() || [];
const cat = String(args.category || '').trim();
const rows = pages
.filter((p) =>!cat || p.category === cat)
.slice(0, 120)
.map((p) => `- ${p.title}（${p.category}，${p.relPath || p.rel_path || ''}）${p.summary? `：${p.summary}`: ''}`);
return { ok: true, text: rows.length? rows.join('\n'): '（没有符合条件的页面）'};
}

async _search(args) {
const query = String(args.query || '').trim();
if (!query) return { ok: false, text: 'search_wiki 需要 query'};
if (!this.deps.searchFn) return { ok: false, text: '当前环境没有接入检索'};
const hits = await this.deps.searchFn(query);
const rows = (hits || []).slice(0, 10).map((h) => `- ${h.title}（${h.category}${h.relPath ? `，${h.relPath}` : ''}）${h.summary? `：${h.summary}`: ''}`);
return { ok: true, text: rows.length? rows.join('\n'): '（没有命中）'};
}

async _readPage(args) {
        const page = this._resolvePage(String(args.page || ''));
        if (!page) return { ok: false, text: `找不到页面：${args.page}` };
        const files = await this._headFiles();
        const content = this._latestContentFor(page.relPath, files) ?? '';
        if (!content) return { ok: false, text: `页面「${page.title}」暂时读不到内容` };

        const reviewEvidence = { path: page.relPath, hash: sha256HexSync(content) };
        const sectionName = String(args.section || '').trim();
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));

        // 按指定小节精准读取（解决超长人物页后半段被 7000 字预算截断的问题）
        if (sectionName) {
            const parsed = parsePageMarkdown(content);
            const sec = parsed.sections.find((s) => s.heading === sectionName)
                || parsed.sections.find((s) => s.heading.includes(sectionName));
            if (!sec) {
                const toc = parsed.sections.map((s) => `${s.heading}(${(s.content || '').length}字)`).join('、');
                return { ok: false, text: `页面「${page.title}」没有小节「${sectionName}」。现有小节：${toc || '无'}` };
            }
            const body = String(sec.content || '');
            const slice = body.slice(offset, offset + PAGE_READ_BUDGET);
            const hasMore = offset + slice.length < body.length;
            const tailHint = hasMore
                ? `\n…（已显示 ${offset}–${offset + slice.length} / 共 ${body.length} 字，可用 offset=${offset + slice.length} 或 grep_page 续读）`
                : '';
            return {
                ok: true, reviewEvidence,
                text: `# ${page.title} · ## ${sec.heading}（${page.relPath}，共 ${body.length} 字）\n\n${slice}${tailHint}`
            };
        }

        // 未指定小节且全文超预算时，先给小节目录再给分页片段，引导按需读节或页内检索
        if (content.length > PAGE_READ_BUDGET || offset > 0) {
            const parsed = parsePageMarkdown(content);
            const tocLines = parsed.sections.map((s) => {
                const len = (s.content || '').length;
                const linesCount = (s.content || '').split('\n').filter((l) => l.trim().startsWith('- ')).length;
                return `${s.heading}(${linesCount}条/${len}字)`;
            });
            const header = `# ${page.title}（${page.relPath}，全文共 ${content.length} 字）\n小节目录：${tocLines.join(' | ') || '无'}\n\n`;
            const bodyBudget = Math.max(2000, PAGE_READ_BUDGET - header.length);
            const slice = content.slice(offset, offset + bodyBudget);
            const hasMore = offset + slice.length < content.length;
            const tailHint = hasMore
                ? `\n…（已显示 ${offset}–${offset + slice.length} / 共 ${content.length} 字；请用 read_page(section="小节名")、offset=${offset + slice.length} 或 grep_page 精读其余部分）`
                : '';
            return { ok: true, reviewEvidence, text: `${header}${slice}${tailHint}` };
        }

        return { ok: true, reviewEvidence, text: `# ${page.title}（${page.relPath}）\n\n${content}` };
    }

    async _grepPage(args) {
        const page = this._resolvePage(String(args.page || ''));
        if (!page) return { ok: false, text: `找不到页面：${args.page}` };
        const pattern = String(args.pattern || args.query || '').trim();
        if (!pattern) return { ok: false, text: 'grep_page 需要 pattern 参数' };
        const files = await this._headFiles();
        const content = this._latestContentFor(page.relPath, files) ?? '';
        if (!content) return { ok: false, text: `页面「${page.title}」暂时读不到内容` };

        const needle = pattern.toLowerCase();
        const lines = content.split('\n');
        let currentHeading = 'Frontmatter/开头';
        const hits = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const hm = line.match(/^##\s+(.+?)\s*$/);
            if (hm) currentHeading = hm[1].replace(/<!--\s*locked\s*-->/gi, '').trim();
            if (line.toLowerCase().includes(needle)) {
                hits.push(`[L${i + 1} · ${currentHeading}] ${line.trim()}`);
            }
        }
        if (!hits.length) {
            return { ok: true, text: `页面「${page.title}」中未找到包含「${pattern}」的内容` };
        }
        const shown = hits.slice(0, 30);
        const tail = hits.length > shown.length ? `\n…（共命中 ${hits.length} 行，已显示前 ${shown.length} 行）` : '';
        return {
            ok: true,
            text: truncate(`页面「${page.title}」命中「${pattern}」共 ${hits.length} 行：\n${shown.join('\n')}${tail}`, TOOL_RESULT_BUDGET)
        };
    }

async _readRaw(args) {
const start = Math.max(1, Math.floor(Number(args.startFloor) || 1));
const end = Math.max(start, Math.floor(Number(args.endFloor) || start));
const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
const includeRawTags = Boolean(args.includeRawTags);
if (end - start > 200) return { ok: false, text: '一次最多读 200 楼，请缩小范围'};
if (!this.deps.readRawRange) return { ok: false, text: '当前环境读不到原始楼层'};
const text = await this.deps.readRawRange(start, end, { includeRawTags });
if (!text) return { ok: false, text: `F${start}-F${end} 没有可读的原始记录`};
const s = String(text);
const range = `raw:F${start}-F${end}${includeRawTags ? ':tags' : ''}`;
const reviewEvidence = { range, start, end, includeRawTags, hash: sha256HexSync(s) };
if (offset > 0 || s.length > TOOL_RESULT_BUDGET) {
const slice = s.slice(offset, offset + TOOL_RESULT_BUDGET);
const hasMore = offset + slice.length < s.length;
const tail = hasMore
? `\n…（已显示 ${offset}–${offset + slice.length} / 共 ${s.length} 字，可用 read_raw(startFloor=${start}, endFloor=${end}, offset=${offset + slice.length}) 续读或缩小楼层范围）`
: '';
return { ok: true, reviewEvidence, text: `${slice}${tail}` };
}
return { ok: true, reviewEvidence, text: s };
}

/** 计算写入结果（不落盘）：返回 {files, preview} 或 {error}。 */
_computeWrite(tool, args, currentContent) {
const page = this._resolvePage(String(args.page || ''));
if (!page) return { error: `找不到页面：${args.page}`};
if (isPageLocked(parsePageMarkdown(currentContent || ''))) return { error: `页面「${page.title}」已锁定，拒绝修改` };
return { page};
}

async _write(tool, args) {
const permission = this.deps.permission || 'ask';
if (permission === 'readonly') {
return { ok: false, text: '当前是「只读」权限，维护助手不能修改 Wiki。请告诉用户切换权限后再试。'};
}
const files0 = await this._headFiles();
        const probe = this._resolvePage(String(args.page || ''));
        if (!probe) return { ok: false, text: `找不到页面：${args.page}` };
        const baseContent = this._latestContentFor(probe.relPath, files0);
        if (typeof baseContent !== 'string') {
            return { ok: false, text: `读不到页面当前内容：${probe.relPath}` };
        }
        const { page, error } = this._computeWrite(tool, args, baseContent);
        if (error) return { ok: false, text: error };
        if (tool === 'delete_page' && (page.relPath.startsWith('wiki/_meta/') || !page.relPath.startsWith('wiki/'))) {
            return { ok: false, text: `禁止删除核心元数据页：${page.relPath}` };
        }
        const built = buildEditedContent(tool, args, baseContent);
if (built.error) return { ok: false, text: built.error};
const preview = built.preview;
if (permission === 'ask') {
const pending = {
id: `pw${++this._pendingSeq}`,
tool,
args: JSON.parse(JSON.stringify(args || {})),
pageTitle: page.title,
relPath: page.relPath,
newContent: built.newContent,
preview
};
this.pendingWrites.push(pending);
return {
ok: true,
pending: pending.id,
text: `修改已加入待确认清单（${page.title}）：${preview}。用户会在本轮结束后统一确认，你不要停下来等——请继续完成剩下的查改工作，全部做完后在最终答复里汇总所有待确认的修改。`
};
}
await this.deps.saveFiles({ [page.relPath]: built.newContent}, `维护助手：${preview}`);
return { ok: true, text: `已修改并保存（${page.title}）：${preview}。该修改是一笔独立版本提交，可在时光机回滚。`};
}

/** ask 档：用户确认后基于当前最新 HEAD 重新应用该条修改并落盘，避免同页多条待确认修改互相覆盖。 */
async confirmPendingWrite(id) {
const idx = this.pendingWrites.findIndex((p) => p.id === id);
if (idx < 0) return { ok: false, text: '这条待确认修改已不存在'};
const [pending] = this.pendingWrites.splice(idx, 1);
const headFiles = await this._headFiles();
if (pending.tool === 'create_page') {
    const conflict = pending.vault !== this.deps.getVaultId?.() ? '当前 Wiki 已切换，未创建' : createConflict(headFiles, pending.pageTitle, pending.args?.aliases);
    if (conflict || this.deps.permission === 'readonly') return {ok:false,text:conflict || '只读权限不能创建'};
    await this.deps.saveFiles({[pending.relPath]:pending.newContent}, pending.preview, [pending.pageTitle]);
    return {ok:true,text:`已创建：${pending.preview}`};
}
const currentContent = headFiles?.[pending.relPath];
let contentToSave = pending.newContent;
if (typeof currentContent === 'string') {
const lockCheck = this._computeWrite(pending.tool, pending.args, currentContent);
if (lockCheck.error) return { ok: false, text: `确认落盘失败：${lockCheck.error}` };
const reapplied = buildEditedContent(pending.tool, pending.args, currentContent);
if (reapplied.error) {
return { ok: false, text: `页面内容已变化，无法安全重放该修改（${reapplied.error}）` };
}
contentToSave = reapplied.newContent;
}
await this.deps.saveFiles({ [pending.relPath]: contentToSave}, `维护助手：${pending.preview}`);
return { ok: true, text: `已按确认修改「${pending.pageTitle}」：${pending.preview}`};
}

/** ask 档批量确认：基于最新 HEAD 顺序重放全部待确认修改后合并为单笔提交落盘，消除 N 次快照写放大。 */
async confirmAllPendingWrites() {
const items = this.pendingWrites.splice(0, this.pendingWrites.length);
if (!items.length) return { okCount: 0, total: 0, results: [] };
const headFiles = await this._headFiles();
const working = { ...(headFiles || {}) };
const partial = {};
const results = [];
let okCount = 0;
const created = [];
for (const pending of items) {
if (pending.tool === 'create_page') {
    const conflict = pending.vault !== this.deps.getVaultId?.() ? '当前 Wiki 已切换，未创建' : createConflict(headFiles && working, pending.pageTitle, pending.args?.aliases);
    if (conflict || this.deps.permission === 'readonly') { results.push({ok:false,text:conflict || '只读权限不能创建'}); continue; }
    created.push(pending.pageTitle);
}
const currentContent = working[pending.relPath];
let contentToSave = pending.newContent;
if (typeof currentContent === 'string') {
const lockCheck = this._computeWrite(pending.tool, pending.args, currentContent);
if (lockCheck.error) {
results.push({ ok: false, text: `确认落盘失败（${pending.pageTitle}）：${lockCheck.error}` });
continue;
}
const reapplied = buildEditedContent(pending.tool, pending.args, currentContent);
if (reapplied.error) {
results.push({ ok: false, text: `页面内容已变化，无法安全重放（${pending.pageTitle}：${reapplied.error}）` });
continue;
}
contentToSave = reapplied.newContent;
}
working[pending.relPath] = contentToSave;
partial[pending.relPath] = contentToSave;
okCount++;
results.push({ ok: true, text: `已按确认修改「${pending.pageTitle}」：${pending.preview}` });
}
if (okCount > 0) {
await this.deps.saveFiles(partial, `维护助手批量落盘（${okCount} 处修改）`, created);
}
return { okCount, total: items.length, results };
}

rejectPendingWrite(id) {
const idx = this.pendingWrites.findIndex((p) => p.id === id);
if (idx < 0) return { ok: false, text: '这条待确认修改已不存在'};
const [pending] = this.pendingWrites.splice(idx, 1);
return { ok: true, text: `已放弃对「${pending.pageTitle}」的修改：${pending.preview}`};
}
}

/** 纯函数：按写入工具把页面内容算出新版本 + 人类可读预览（可单测）。 */
export function buildEditedContent(tool, args, oldContent) {
const parsed = parsePageMarkdown(oldContent);
if (tool === 'delete_page') {
    const reason = String(args.reason || '清理孤立或重复词条').trim();
    return { newContent: null, preview: `删除词条页：${reason}` };
}
if (tool === 'replace_text') {
const oldText = String(args.oldText || '');
const newText = String(args.newText || '');
if (!oldText) return { error: 'replace_text 需要 oldText'};
if (!oldContent.includes(oldText)) return { error: `在页面里找不到这段原文，无法替换：「${oldText.slice(0, 60)}…」`};
if (oldContent.split(oldText).length > 2) return { error: '这段原文在页面里出现了多次，请给更长的 oldText 精确定位'};
// 检查锁定小节保护：绝不允许 replace_text 绕过小节锁改写已锁内容
const hitPos = oldContent.indexOf(oldText);
const hitEnd = hitPos + oldText.length;
const fmEnd = oldContent.startsWith('---') ? oldContent.indexOf('\n---', 3) : -1;
if (fmEnd > 0 && hitPos < fmEnd + 4 && /\blocked(_sections)?\s*:/i.test(oldText)) {
return { error: '拒绝通过 replace_text 修改页面的锁定元数据' };
}
for (const sec of parsed.sections || []) {
if (!sec.locked) continue;
const headingToken = `## ${sec.heading}`;
const secStart = oldContent.indexOf(headingToken);
if (secStart < 0) continue;
const nextHeading = oldContent.indexOf('\n## ', secStart + headingToken.length);
const secEnd = nextHeading >= 0 ? nextHeading : oldContent.length;
if (hitPos < secEnd && hitEnd > secStart) {
return { error: `小节「${sec.heading}」已锁定，拒绝修改` };
}
}
return {
newContent: oldContent.replace(oldText, newText),
preview: `把「${oldText.slice(0, 50)}…」改为「${newText.slice(0, 50)}…」`
};
}
const heading = String(args.heading || '').trim();
if (!heading) return { error: `${tool} 需要 heading`};
const sec = parsed.sections.find((s) => s.heading === heading);
if (!sec) return { error: `页面里没有「${heading}」小节`};
if (sec.locked) return { error: `小节「${heading}」已锁定，拒绝修改`};
if (tool === 'edit_section') {
const content = String(args.content || '');
sec.content = content;
return {
newContent: serializePageMarkdown(parsed),
preview: `重写小节「${heading}」（新内容 ${content.length} 字）`
};
}
if (tool === 'delete_bullets') {
const matchText = String(args.matchText || '').trim();
if (!matchText) return { error: 'delete_bullets 需要 matchText'};
const lines = String(sec.content || '').split('\n');
const kept = lines.filter((l) =>!(l.trim().startsWith('- ') && l.includes(matchText)));
const removed = lines.length - kept.length;
if (!removed) return { error: `「${heading}」里没有包含「${matchText.slice(0, 40)}」的条目`};
sec.content = kept.join('\n');
return {
newContent: serializePageMarkdown(parsed),
preview: `从「${heading}」删除 ${removed} 条包含「${matchText.slice(0, 40)}」的条目`
};
}
return { error: `未知写入工具：${tool}`};
}

/**
 * 统一归一化 callModel 单步返回结果：
 * - 原生结构化模式：直接接收 chatCompletionTurn 返回的 { content, toolCalls, usedNativeTools }，支持单步多工具与真实 tool_call_id；
 * - 纯字符串兼容模式：兼容单测 mock 或降级网关返回的纯文本 / {"tool":"...","args":{...}}。
 */
export function normalizeAgentModelTurn(rawResponse) {
    if (rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse)) {
        const content = String(rawResponse.content ?? '');
        const nativeCalls = Array.isArray(rawResponse.toolCalls) ? rawResponse.toolCalls : [];
        if (nativeCalls.length > 0) {
            return {
                content,
                usedNativeTools: true,
                toolCalls: nativeCalls.map((tc, idx) => ({
                    id: String(tc.id || `call_${Date.now().toString(36)}_${idx}`),
                    name: String(tc.name || tc.tool || '').trim(),
                    args: (tc.args && typeof tc.args === 'object') ? tc.args : {},
                    rawArguments: typeof tc.rawArguments === 'string' ? tc.rawArguments : JSON.stringify(tc.args || {})
                })).filter((tc) => Boolean(tc.name))
            };
        }
        const parsedFromText = parseAgentToolCall(content);
        if (parsedFromText) {
            return {
                content: '',
                usedNativeTools: false,
                toolCalls: [{
                    id: null,
                    name: parsedFromText.tool,
                    args: parsedFromText.args || {},
                    rawArguments: JSON.stringify(parsedFromText.args || {})
                }]
            };
        }
        return {
            content,
            usedNativeTools: Boolean(rawResponse.usedNativeTools),
            toolCalls: []
        };
    }

    const text = String(rawResponse ?? '');
    const parsed = parseAgentToolCall(text);
    if (parsed) {
        return {
            content: '',
            usedNativeTools: false,
            toolCalls: [{
                id: null,
                name: parsed.tool,
                args: parsed.args || {},
                rawArguments: JSON.stringify(parsed.args || {})
            }]
        };
    }
    return {
        content: text,
        usedNativeTools: false,
        toolCalls: []
    };
}

/**
 * 跑一轮用户消息：组装上下文 → 可选自动压缩 → 双通道协议状态机（原生 tool_calls / 纯文本 JSON 自动降级） → 返回 {reply, activities, hitMaxRounds, aborted, compactedCount, protocol}。
 */
export async function runAgentTurn({
    session,
    userText,
    callModel,
    tools,
    onActivity = null,
    maxRounds = AGENT_MAX_TOOL_ROUNDS,
    contextBudgetTokens = AGENT_DEFAULT_CONTEXT_BUDGET,
    autoCompact = false,
    autoCompactThreshold = 0.8,
    keepRecentMessages = 8,
    initialProtocol = 'native',
    signal = null
}) {
    session.messages.push({ role: 'user', content: String(userText || ''), ts: Date.now() });
    const activities = [];
    const availableTools = session.lintReview ? [...AGENT_OPENAI_TOOLS, ...LINT_REVIEW_TOOLS] : AGENT_OPENAI_TOOLS;
    const safeMaxRounds = Math.max(1, Math.min(120, Math.floor(Number(maxRounds) || AGENT_MAX_TOOL_ROUNDS)));
    let compactedCount = 0;
    let activeProtocol = initialProtocol === 'fallback' ? 'fallback' : 'native';
    const note = (text) => {
        activities.push(text);
        if (onActivity) { try { onActivity(text); } catch { /* UI 回调不影响主流程 */ } }
    };

    for (let round = 0; round < safeMaxRounds; round++) {
        if (signal?.aborted) {
            const reply = '已按你的要求停止本轮核查，前面查到的内容已保留在当前会话中。';
            session.messages.push({ role: 'assistant', content: reply, ts: Date.now() });
            return { reply, activities, hitMaxRounds: false, aborted: true, compactedCount, protocol: activeProtocol };
        }

        // 达到阈值时自动压缩早期上下文，防止多轮 read_page/read_raw 撑爆窗口
        if (autoCompact && contextBudgetTokens > 0) {
            const stat = estimateAgentContext(session, contextBudgetTokens);
            if (stat.tokens >= Math.round(contextBudgetTokens * autoCompactThreshold) && session.messages.length > keepRecentMessages + 2) {
                note(`上下文已达 ${stat.percent}%（${stat.tokens} tok），正在自动压缩早期记录…`);
                const cRes = await compactAgentSession({
                    session,
                    callModel,
                    keepRecent: keepRecentMessages,
                    signal
                });
                if (cRes.compacted) {
                    compactedCount++;
                    note(`已自动压缩上下文：${cRes.beforeTokens} → ${cRes.afterTokens} tok`);
                }
            }
        }

        note(`第 ${round + 1}/${safeMaxRounds} 步 · 思考下一步动作…`);
        let rawResp = null;
        let callErr = null;
        const maxRetries = activeProtocol === 'native' ? 3 : 1;
        for (let retry = 0; retry < maxRetries; retry++) {
            try {
                if (activeProtocol === 'fallback' || retry === 2) {
                    if (retry === 2) {
                        note(`第 ${round + 1}/${safeMaxRounds} 步 · 切换纯文本 JSON 模式重试…`);
                        activeProtocol = 'fallback';
                    }
                    const fbMessages = buildAgentMessages(session, { protocol: 'fallback' });
                    const reqMsgs = retry === 2
                        ? [
                            ...fbMessages,
                            {
                                role: 'user',
                                content: '【系统纠偏】本次请求已关闭原生函数调用，严禁发起任何原生函数调用。请直接以普通纯文本输出单行 JSON 动作对象 {"tool":"...","args":{...}}，或直接输出中文答复。'
                            }
                        ]
                        : fbMessages;
                    rawResp = await callModel(reqMsgs, { signal, tools: null });
                } else {
                    const nativeMsgs = buildAgentMessages(session, { protocol: 'native' });
                    if (retry === 0) {
                        rawResp = await callModel(nativeMsgs, { signal, tools: availableTools,
                            fallbackMessages: () => buildAgentMessages(session, { protocol: 'fallback' }) });
                    } else {
                        note(`第 ${round + 1}/${safeMaxRounds} 步 · 工具调用格式被模型侧拦截，正在纠偏重试…`);
                        const retryMsgs = [
                            ...nativeMsgs,
                            {
                                role: 'user',
                                content: '【系统纠偏】上一轮工具调用格式异常。请仅调用已声明的工具之一并确保参数均为合法 JSON；如无需再调工具，请直接输出最终中文答复。'
                            }
                        ];
                        rawResp = await callModel(retryMsgs, { signal, tools: availableTools,
                            fallbackMessages: () => buildAgentMessages(session, { protocol: 'fallback' }) });
                    }
                }
                callErr = null;
                break;
            } catch (err) {
                callErr = err;
                const msg = String(err?.message || err || '');
                const isMalformedTool = /MALFORMED_FUNCTION_CALL|function_call_filter/i.test(msg);
                if (signal?.aborted || !isMalformedTool || retry >= maxRetries - 1) {
                    throw err;
                }
            }
        }
        if (callErr) throw callErr;

        // 若底层网络层在首次原生尝试时剥离了 tools 降级，此时刚发出的 nativeMsgs 不含纯文本 JSON 协议教学：
        // 若未产生任何工具调用，立即用 fallback 协议（含完整工具说明与 JSON 教学）补跑当前步一次，绝不直接拿无工具纯文本结束本轮。
        let turn = normalizeAgentModelTurn(rawResp);
        if (rawResp && typeof rawResp === 'object' && rawResp.usedNativeTools === false && activeProtocol === 'native') {
            activeProtocol = 'fallback';
            if (turn.toolCalls.length === 0 && !rawResp.usedFallbackMessages && !signal?.aborted) {
                note(`第 ${round + 1}/${safeMaxRounds} 步 · 当前通道不支持原生工具，自动切纯文本 JSON 模式续查…`);
                const fbMessages = buildAgentMessages(session, { protocol: 'fallback' });
                const retryRaw = await callModel(fbMessages, { signal, tools: null });
                turn = normalizeAgentModelTurn(retryRaw);
            }
        }

        if (turn.toolCalls.length === 0) {
            const reply = stripReasoningTags(turn.content, { includeExtended: true }) || '（助手没有返回内容）';
            session.messages.push({ role: 'assistant', content: reply, ts: Date.now() });
            return { reply, activities, hitMaxRounds: false, aborted: false, compactedCount, protocol: activeProtocol };
        }

        const calls = turn.toolCalls;
        const turnGroupId = `tg_${Date.now().toString(36)}_${round}`;
        const allReadOnly = calls.length > 1 && calls.every((tc) => !AGENT_WRITE_TOOLS.includes(tc.name));

        if (allReadOnly) {
            note(`第 ${round + 1}/${safeMaxRounds} 步 · 并行调用 ${calls.length} 个查询工具 (${calls.map((c) => c.name).join(', ')})`);
            const results = await Promise.all(calls.map((tc) => tools.run(tc.name, tc.args || {})));
            for (let ci = 0; ci < calls.length; ci++) {
                const tc = calls[ci];
                const result = results[ci];
                session.messages.push({
                    role: 'tool',
                    content: result.text,
                    tool: tc.name,
                    toolCallId: tc.id || null,
                    turnGroupId: tc.id ? turnGroupId : null,
                    assistantContent: ci === 0 && turn.content ? turn.content : '',
                    rawArguments: tc.rawArguments || JSON.stringify(tc.args || {}),
                    callJson: JSON.stringify({ tool: tc.name, args: tc.args || {} }),
                    pending: result.pending || null,
                    ts: Date.now()
                });
            }
            const okCount = results.filter((r) => r.ok).length;
            note(`第 ${round + 1}/${safeMaxRounds} 步 · 并行工具完成 (${okCount}/${calls.length} 成功)`);
        } else {
            for (let ci = 0; ci < calls.length; ci++) {
                const tc = calls[ci];
                note(`第 ${round + 1}/${safeMaxRounds} 步 · 调用工具 ${tc.name}`);
                const result = await tools.run(tc.name, tc.args || {});
                session.messages.push({
                    role: 'tool',
                    content: result.text,
                    tool: tc.name,
                    toolCallId: tc.id || null,
                    turnGroupId: tc.id ? turnGroupId : null,
                    assistantContent: ci === 0 && turn.content ? turn.content : '',
                    rawArguments: tc.rawArguments || JSON.stringify(tc.args || {}),
                    callJson: JSON.stringify({ tool: tc.name, args: tc.args || {} }),
                    pending: result.pending || null,
                    ts: Date.now()
                });
                note(result.ok
                    ? `第 ${round + 1}/${safeMaxRounds} 步 · 工具 ${tc.name} 完成`
                    : `第 ${round + 1}/${safeMaxRounds} 步 · 工具 ${tc.name} 未成功：${result.text.slice(0, 60)}`);
            }
        }
    }

    const reply = `已达到单轮工具上限（${safeMaxRounds} 步），暂时停下来等你确认。前面查到的内容都已保存在会话里，点「接着继续」可无缝续跑，或去右上角「助手设置」调大单轮步数上限。`;
    session.messages.push({ role: 'assistant', content: reply, ts: Date.now() });
    return { reply, activities, hitMaxRounds: true, aborted: false, compactedCount, protocol: activeProtocol };
}

/** 估算当前 Agent 会话的字符数、Token 数与预算占比。 */
export function estimateAgentContext(session, budgetTokens = AGENT_DEFAULT_CONTEXT_BUDGET) {
    const chars = agentContextChars(session);
    let tokens = estimateTokens(AGENT_SYSTEM_PROMPT);
    let toolCount = 0;
    const msgs = session?.messages || [];
    for (const m of msgs) {
        if (m.role === 'tool') {
            toolCount++;
            tokens += estimateTokens(m.callJson || '') + estimateTokens(m.content || '') + 8;
        } else {
            tokens += estimateTokens(m.content || '') + 6;
        }
    }
    const safeBudget = Math.max(2000, Number(budgetTokens) || AGENT_DEFAULT_CONTEXT_BUDGET);
    const percent = Math.min(999, Math.round((tokens / safeBudget) * 100));
    return {
        chars,
        tokens,
        budgetTokens: safeBudget,
        percent,
        messageCount: msgs.length,
        toolCount
    };
}

function buildLocalFallbackSummary(olderMessages = []) {
    const lines = [];
    for (const m of olderMessages) {
        if (m.role === 'user') {
            lines.push(`- 用户指令：${String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 140)}`);
        } else if (m.role === 'assistant') {
            lines.push(`- 助手结论：${String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 160)}`);
        } else if (m.role === 'tool') {
            const head = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            lines.push(`- 工具 ${m.tool || 'tool'}：${head}`);
        }
    }
    return `【上下文压缩摘要（本地脱水）】\n以下为更早 ${olderMessages.length} 条核查记录的精简备忘：\n${lines.slice(-24).join('\n')}`;
}

/**
* 压缩维护助手早期会话上下文：保留最近 keepRecent 条消息原样不动，
* 将更早的冗长工具返回与对话压成 1 条紧凑工作摘要（优先调模型提炼，失败或无模型时走本地确定性脱水）。
*/
export async function compactAgentSession({
    session,
    callModel = null,
    keepRecent = 8,
    signal = null
} = {}) {
    if (!session || !Array.isArray(session.messages)) {
        return { compacted: false, reason: '会话为空', beforeTokens: 0, afterTokens: 0 };
    }
    const beforeStat = estimateAgentContext(session);
    const keep = Math.max(2, Math.floor(Number(keepRecent) || 8));

    if (session.messages.length <= keep) {
        let trimmed = false;
        for (let i = 0; i < session.messages.length - 1; i++) {
            const m = session.messages[i];
            if (m.role === 'tool' && String(m.content || '').length > 600) {
                const origLen = String(m.content).length;
                m.content = `${String(m.content).slice(0, 500)}\n…（早期工具输出已压缩，原文共 ${origLen} 字）`;
                trimmed = true;
            }
        }
        const afterStat = estimateAgentContext(session);
        return {
            compacted: trimmed,
            mode: 'trim-tools',
            beforeTokens: beforeStat.tokens,
            afterTokens: afterStat.tokens,
            removedCount: 0
        };
    }

    let cutIdx = session.messages.length - keep;
    // 若切分点恰好劈开了同一轮并行工具调用组，前移对齐至该组起点，保持 assistant.tool_calls 与 tool 消息成套完整
    while (
        cutIdx > 0
        && session.messages[cutIdx]?.turnGroupId
        && session.messages[cutIdx - 1]?.turnGroupId === session.messages[cutIdx].turnGroupId
    ) {
        cutIdx--;
    }
    const older = cutIdx > 0 ? session.messages.slice(0, cutIdx) : [];
    const recent = session.messages.slice(cutIdx);
    if (older.length === 0) {
        return { compacted: false, reason: '并行工具组保持完整未切分', beforeTokens: beforeStat.tokens, afterTokens: beforeStat.tokens };
    }

    let summaryText = '';
    let mode = 'local';
    if (typeof callModel === 'function') {
        try {
            const digest = older.map((m) => {
                if (m.role === 'tool') {
                    return `[工具 ${m.tool}] ${String(m.content || '').slice(0, 480)}`;
                }
                return `[${m.role}] ${String(m.content || '').slice(0, 600)}`;
            }).join('\n').slice(0, 12000);
            const compactPrompt = [
                {
                    role: 'system',
                    content: '你是维护助手的上下文压缩器。请把以下早期核查与工具调用记录压缩成 300–500 字的紧凑中文工作备忘，务必保留：1. 用户的核心核查目标；2. 已经查明的事实与楼层依据 [Fxxx]；3. 已经修改落盘或待确认的页面与改动点；4. 尚未查完的剩余清单。只输出精简备忘正文，不加客套。'
                },
                { role: 'user', content: digest }
            ];
            const rawSum = await callModel(compactPrompt, { signal, tools: null });
            const rawSumText = (rawSum && typeof rawSum === 'object') ? String(rawSum.content || '') : String(rawSum || '');
            const cleanSum = stripReasoningTags(rawSumText, { includeExtended: true });
            if (cleanSum.length >= 20) {
                summaryText = `【上下文压缩摘要】\n${cleanSum}`;
                mode = 'llm';
            }
        } catch {
            // 模型压缩失败时自动降级为本地确定性脱水，绝不阻断流程
        }
    }

    if (!summaryText) {
        summaryText = buildLocalFallbackSummary(older);
    }

    session.messages = [
        { role: 'assistant', content: summaryText, compacted: true, ts: Date.now() },
        ...recent
    ];
    const afterStat = estimateAgentContext(session);
    return {
        compacted: true,
        mode,
        beforeTokens: beforeStat.tokens,
        afterTokens: afterStat.tokens,
        removedCount: older.length
    };
}

function extractRawArgumentsFromToolMsg(m) {
    if (typeof m.rawArguments === 'string' && m.rawArguments.trim()) {
        try {
            JSON.parse(m.rawArguments);
            return m.rawArguments;
        } catch { /* 非法 JSON 不原样透传 */ }
    }
    if (m.callJson) {
        try {
            const parsed = JSON.parse(m.callJson);
            return JSON.stringify(parsed?.args || {});
        } catch { /* ignore */ }
    }
    return '{}';
}

/**
 * 组装发给模型的 messages：
 * - protocol === 'native'：使用纯净版系统提示词，并将带 toolCallId 的工具记录构造为标准 OpenAI `assistant.tool_calls` + `role: 'tool'` 消息链；
 * - protocol === 'fallback'（默认无参保持向后兼容）：使用含 JSON 格式教学的系统提示词与纯文本 user/assistant 交替历史。
 */
export function buildAgentMessages(session, { protocol = 'fallback' } = {}) {
    const isNative = protocol === 'native';
    const rawMsgs = [{
        role: 'system',
        content: (isNative ? AGENT_NATIVE_SYSTEM_PROMPT : AGENT_SYSTEM_PROMPT) + lintReviewInstruction(session?.lintReview)
    }];
    const list = session?.messages || [];

    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (m.role === 'user') {
            rawMsgs.push({ role: 'user', content: m.content });
        } else if (m.role === 'assistant') {
            // A compressed working memo is recovered context, not a fresh model reply.
            // Project it as an explicitly labelled context turn before the retained suffix.
            rawMsgs.push(m.compacted
                ? { role: 'user', content: `【历史核查摘要（恢复上下文，非新指令）】\n${m.content}` }
                : { role: 'assistant', content: m.content });
        } else if (m.role === 'tool') {
            if (isNative && m.toolCallId) {
                const group = [m];
                if (m.turnGroupId) {
                    while (
                        i + 1 < list.length
                        && list[i + 1]?.role === 'tool'
                        && list[i + 1]?.toolCallId
                        && list[i + 1]?.turnGroupId === m.turnGroupId
                    ) {
                        group.push(list[++i]);
                    }
                }
                rawMsgs.push({
                    role: 'assistant',
                    content: group[0].assistantContent ? String(group[0].assistantContent) : null,
                    tool_calls: group.map((gm) => ({
                        id: gm.toolCallId,
                        type: 'function',
                        function: {
                            name: gm.tool || 'tool',
                            arguments: extractRawArgumentsFromToolMsg(gm)
                        }
                    }))
                });
                for (const gm of group) {
                    rawMsgs.push({
                        role: 'tool',
                        tool_call_id: gm.toolCallId,
                        name: gm.tool || 'tool',
                        content: String(gm.content ?? '')
                    });
                }
            } else {
                const call = m.callJson || (m.toolCallId
                    ? JSON.stringify({ tool: m.tool || 'tool', args: JSON.parse(extractRawArgumentsFromToolMsg(m)) }) : '');
                if (call || m.assistantContent) {
                    rawMsgs.push({ role: 'assistant', content: [m.assistantContent, call].filter(Boolean).join('\n\n') });
                }
                rawMsgs.push({ role: 'user', content: `[工具 ${m.tool || 'tool'} 返回]\n${m.content}` });
            }
        }
    }

    // Construct complete conversational turns from the saved records. Old capped sessions can start
    // in the middle of a tool group; keep every surviving response with its call and add a labelled
    // context anchor rather than pretending there was a new user instruction or discarding history.
    const messages = [];
    for (const raw of rawMsgs) {
        const msg = { ...raw };
        let prev = messages[messages.length - 1];
        if (msg.role === 'assistant' && prev?.role === 'system') {
            messages.push({ role: 'user', content: '【历史会话续接（恢复上下文，非新指令）】以下为此前保留的核查记录。' });
            prev = messages[messages.length - 1];
        }
        const adjacentPlain = prev?.role === msg.role && (msg.role === 'user' || msg.role === 'assistant') && !prev.tool_calls;
        if (adjacentPlain && msg.tool_calls?.length) {
            // Historical assistant text and the following function call belong to one model turn
            // when no user/function response intervenes. Preserve the text before the calls.
            messages.pop();
            msg.content = [prev.content, msg.content].filter(Boolean).join('\n\n') || null;
            messages.push(msg);
        } else if (adjacentPlain && !msg.tool_calls) {
            prev.content = `${prev.content || ''}\n\n${msg.content || ''}`.trim();
        } else {
            messages.push(msg);
        }
    }
    return messages;
}

/** 会话上下文字符数（给 UI 的「上下文字符数查看」用）：系统提示 + 全部消息。 */
export function agentContextChars(session) {
let total = AGENT_SYSTEM_PROMPT.length;
for (const m of session.messages) total += String(m.content || '').length;
return total;
}

export function createAgentSession(title = '') {
const now = Date.now();
return {
id: `s${now.toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
title: title || `会话 ${new Date(now).toLocaleString()}`,
createdAt: now,
updatedAt: now,
messages: []
};
}
