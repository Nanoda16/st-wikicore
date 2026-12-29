// 统一「新建词条」原生 <dialog> 弹窗与无 DOM 纯函数校验层：
// - 顶层绝不访问 document / window，确保 node --test 导入 wiki-agent.js 时零 DOM 依赖报错。
// - 手动新建直接调用 app.commitFilesMutation 落盘，绝不走维护助手 AI 的 readonly / ask 审批流。

import {
    createCharacterTemplate,
    createGenericEntityTemplate,
    ensureSection,
    parsePageMarkdown,
    serializePageMarkdown
} from '../engine/markdown-ast.js';
import { normalizePageId } from '../engine/vault-manager.js';
import { normalizeEntityName } from '../engine/entity-name.js';
import { commitVaultTransaction } from '../write-path/vault-transaction.js';
import { esc } from './dom-utils.js';

export const CREATE_PAGE_CATEGORIES = Object.freeze([
    Object.freeze({ value: 'character', label: '人物', dir: 'characters' }),
    Object.freeze({ value: 'location', label: '地点', dir: 'locations' }),
    Object.freeze({ value: 'item', label: '物品', dir: 'items' }),
    Object.freeze({ value: 'faction', label: '势力', dir: 'factions' }),
    Object.freeze({ value: 'lore', label: '设定', dir: 'lore' })
]);

export const CREATE_PAGE_DIRS = new Map(CREATE_PAGE_CATEGORIES.map((c) => [c.value, c.dir]));

export const CREATE_PAGE_CATEGORY_LABELS = new Map([
    ...CREATE_PAGE_CATEGORIES.map((c) => [c.value, c.label]),
    ['_meta', '全局快照'],
    ['episode', '幕与卷'],
    ['arc', '卷']
]);

const RESERVED_TITLE_RE = /^[._]|[.]$|\.md$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const ILLEGAL_TITLE_CHAR_RE = /[\\/:*?"<>|#\x00-\x1f]/u;

/** 解析别名输入：支持数组或英文/中文逗号分隔字符串，按归一化结果去重。 */
export function parseAliasesInput(rawAliases) {
    const rawList = Array.isArray(rawAliases)
        ? rawAliases
        : (typeof rawAliases === 'string' ? rawAliases.split(/[,，]/) : []);
    const seen = new Set();
    const result = [];
    for (const item of rawList) {
        if (typeof item !== 'string') continue;
        const cleaned = normalizeEntityName(item.trim().normalize('NFKC'));
        if (!cleaned) continue;
        const key = normalizePageId(cleaned);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(cleaned);
    }
    return result;
}

/**
 * 规范化多行初始正文为标准 Markdown 列表：
 * - 忽略空行与纯空白行；
 * - 已带 `- ` 或 `* ` 前缀的行原样保留，绝不重复拼成 `- -` 或 `- *`；
 * - 其余普通文本行自动补上 `- ` 前缀。
 */
export function normalizeEntryBullets(rawText) {
    if (rawText === null || rawText === undefined) return '';
    return String(rawText)
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (/^[-*]\s+/.test(line) ? line : `- ${line}`))
        .join('\n');
}

function inferCategoryFromPath(relPath) {
    const p = String(relPath || '');
    if (p.startsWith('wiki/characters/')) return 'character';
    if (p.startsWith('wiki/locations/')) return 'location';
    if (p.startsWith('wiki/items/')) return 'item';
    if (p.startsWith('wiki/factions/')) return 'faction';
    if (p.startsWith('wiki/lore/')) return 'lore';
    if (p.startsWith('wiki/_meta/')) return '_meta';
    if (p.startsWith('wiki/episodes/')) return 'episode';
    if (p.startsWith('wiki/arcs/')) return 'arc';
    return '';
}

export function normalizeLookupKey(raw) {
    const name = normalizeEntityName(String(raw ?? '').trim().normalize('NFKC'));
    // 路径的末段也可能是历史误写的 [[标题]].md。
    return name ? normalizeEntityName(normalizePageId(name)) : '';
}

/**
 * 在 filesMap 中查找同名、同路径或同别名的已有词条。
 * 无冲突返回 null；有冲突返回 { path, title, category, categoryLabel, matchedBy, matchedValue, queryKind, queryValue, unloaded, reason }。
 */
export function findConflictingEntity(filesMap, name, aliases = []) {
    if (!filesMap || typeof filesMap !== 'object') return null;

    const queryItems = [];
    const primaryKey = normalizeLookupKey(name);
    if (primaryKey) {
        queryItems.push({ queryKind: 'title', raw: String(name).trim().normalize('NFKC'), key: primaryKey });
    }
    const aliasList = parseAliasesInput(aliases);
    for (const alias of aliasList) {
        const key = normalizeLookupKey(alias);
        if (!key || key === primaryKey) continue;
        queryItems.push({ queryKind: 'alias', raw: alias, key });
    }
    if (!queryItems.length) return null;

    const queryByKey = new Map();
    for (const q of queryItems) {
        if (!queryByKey.has(q.key)) queryByKey.set(q.key, q);
    }

    for (const [path, md] of Object.entries(filesMap)) {
        if (!path.startsWith('wiki/') || !path.endsWith('.md')) continue;
        if (typeof md !== 'string') {
            return {
                path,
                title: '',
                category: inferCategoryFromPath(path),
                categoryLabel: CREATE_PAGE_CATEGORY_LABELS.get(inferCategoryFromPath(path)) || '词条',
                matchedBy: 'unloaded',
                matchedValue: '',
                queryKind: 'title',
                queryValue: queryItems[0].raw,
                unloaded: true,
                reason: '词条未完整加载，不能核对重名'
            };
        }
        const fm = parsePageMarkdown(md).frontmatter;
        const candidates = [
            { matchedBy: 'path', matchedValue: path, key: normalizeLookupKey(path) }
        ];
        if (fm.title) {
            candidates.push({
                matchedBy: 'title',
                matchedValue: String(fm.title).trim(),
                key: normalizeLookupKey(fm.title)
            });
        }
        for (const existingAlias of fm.aliases || []) {
            if (!existingAlias) continue;
            candidates.push({
                matchedBy: 'alias',
                matchedValue: String(existingAlias).trim(),
                key: normalizeLookupKey(existingAlias)
            });
        }

        for (const cand of candidates) {
            if (!cand.key || !queryByKey.has(cand.key)) continue;
            const hit = queryByKey.get(cand.key);
            const title = String(fm.title || '').trim() || normalizePageId(path);
            const category = String(fm.category || '').trim() || inferCategoryFromPath(path);
            const categoryLabel = CREATE_PAGE_CATEGORY_LABELS.get(category) || category || '词条';
            let reason;
            if (hit.queryKind === 'alias') {
                reason = `别名「${hit.raw}」与已有词条冲突：${title}，分类 ${categoryLabel}，路径 ${path}`;
            } else if (cand.matchedBy === 'alias') {
                reason = `名称「${hit.raw}」与已有词条别名「${cand.matchedValue}」冲突：${title}，分类 ${categoryLabel}，路径 ${path}`;
            } else {
                reason = `名称或别名已存在：${title}，分类 ${categoryLabel}，路径 ${path}`;
            }
            return {
                path,
                title,
                category,
                categoryLabel,
                matchedBy: cand.matchedBy,
                matchedValue: cand.matchedValue,
                queryKind: hit.queryKind,
                queryValue: hit.raw,
                unloaded: false,
                reason
            };
        }
    }
    return null;
}

/** 校验并规整新建词条字段，供弹窗手动新建与维护助手 create_page 工具共用。 */
export function validateNewPageInput(args = {}) {
    const category = typeof args?.category === 'string' ? args.category.trim() : '';
    const title = typeof args?.title === 'string' ? normalizeEntityName(args.title.trim().normalize('NFKC')) : '';
    const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
    const body = args?.body === undefined || args?.body === null ? '' : args.body;

    if (!CREATE_PAGE_DIRS.has(category)) {
        return { ok: false, error: '请选择有效分类：人物、地点、物品、势力或设定' };
    }
    if (
        !normalizePageId(title)
        || title.length > 100
        || ILLEGAL_TITLE_CHAR_RE.test(title)
        || RESERVED_TITLE_RE.test(title)
    ) {
        return { ok: false, error: '分类或标题无效；请输入词条名称而非路径' };
    }
    if (!summary || summary.length > 2000 || /[\r\n]/.test(summary)) {
        return { ok: false, error: '请填写单行一句话摘要，最多 2000 字' };
    }
    if (typeof body !== 'string' || body.length > 20000) {
        return { ok: false, error: '初始正文须为文本，最多 20000 字' };
    }

    const titleKey = normalizeLookupKey(title);
    const aliases = parseAliasesInput(args?.aliases).filter((a) => normalizeLookupKey(a) !== titleKey);
    for (const alias of aliases) {
        if (alias.length > 100 || /[\r\n]/.test(alias)) {
            return { ok: false, error: '单个别名最多 100 字且不能换行' };
        }
    }

    const relPath = `wiki/${CREATE_PAGE_DIRS.get(category)}/${title.replace(/\s+/g, '-')}.md`;
    const normalizedBody = normalizeEntryBullets(body);
    return {
        ok: true,
        value: { title, category, summary, aliases, body, normalizedBody, relPath }
    };
}

/** 生成新建词条 Markdown；先传空正文再回填规范化列表，规避模板层直接拼出 `- -`。 */
export function buildNewPageMarkdown({ title, category, summary, aliases = [], body = '', normalizedBody }) {
    const opts = { title, category, summary, aliases, firstFloor: 0, updatedThrough: 0 };
    const template = category === 'character'
        ? createCharacterTemplate({ ...opts, coreSetting: '' })
        : createGenericEntityTemplate({ ...opts, body: '' });
    const bullets = normalizedBody !== undefined ? normalizedBody : normalizeEntryBullets(body);
    if (!bullets) return template;
    const parsed = parsePageMarkdown(template);
    const coreSec = ensureSection(parsed, '核心设定');
    coreSec.content = bullets;
    return serializePageMarkdown(parsed);
}

/**
 * 手动新建词条直接落盘通道：
 * - 不检查 settings.agent.permission，绝不进入 AI 的 ask 待确认队列；
 * - 严格校对当前 Wiki HEAD 与重名/同别名冲突，绝不静默覆盖并发提交。
 */
export async function createManualPage(app, input, { expectedHead = null } = {}) {
    const validated = validateNewPageInput(input);
    if (!validated.ok) return { ok: false, text: validated.error };
    const val = validated.value;

    const vcs = app?.vcs;
    if (!vcs) return { ok: false, text: '当前 Wiki 尚未加载，不能新建词条' };

    const expectedHeadId = expectedHead?.commitId ?? vcs.activeHeadCommitId;
    const expectedVaultId = expectedHead?.vaultId ?? vcs.activeVaultId;
    const isCurrent = () => Boolean(
        expectedHeadId
        && expectedVaultId
        && vcs.activeHeadCommitId === expectedHeadId
        && vcs.activeVaultId === expectedVaultId
    );
    const driftMessage = '当前 Wiki 尚未加载、版本或聊天已变化，请刷新后重试';
    if (!isCurrent()) throw new Error(driftMessage);

    const files = expectedHead?.tree
        ? await vcs.readTreeFiles(expectedHead.tree)
        : await vcs.getActiveFiles();
    if (!isCurrent()) throw new Error(driftMessage);

    if (!files || typeof files !== 'object') {
        return { ok: false, text: '未加载当前 Wiki，不能新建' };
    }
    const conflict = findConflictingEntity(files, val.title, val.aliases);
    if (conflict) {
        return { ok: false, conflict, text: conflict.reason };
    }

    const newContent = buildNewPageMarkdown(val);
    const nextFiles = { ...files, [val.relPath]: newContent };
    const preview = `新建「${val.title}」→ ${val.relPath}：${val.summary}`;

    if (typeof app.commitFilesMutation === 'function') {
        await app.commitFilesMutation({
            prevFiles: files,
            filesMap: nextFiles,
            summary: preview,
            source: 'manual-edit',
            expectedHeadId,
            expectedVaultId
        });
    } else {
        const baseHead = expectedHead || await vcs.getHeadCommit();
        if (baseHead?.commitId !== expectedHeadId || baseHead?.vaultId !== expectedVaultId) {
            throw new Error(driftMessage);
        }
        const tx = await commitVaultTransaction({
            vcs,
            baseHead,
            baseFiles: files,
            nextFiles,
            onHeadConflict: 'throw',
            isContextValid: () => vcs.activeVaultId === expectedVaultId,
            reconcileLedger: {
                enabled: true,
                removedPromiseMode: 'delete',
                currentFloor: Number(baseHead?.compiledThrough || 0),
                onCorrupt: 'preserve'
            },
            commitMeta: {
                vaultId: expectedVaultId,
                parentId: expectedHeadId,
                floorRange: baseHead?.floorRange || [0, 0],
                compiledThrough: baseHead?.compiledThrough || 0,
                source: 'manual-edit',
                summary: preview
            },
            afterCommit: {
                onPersisted: async (commit) => {
                    await app.persistMetadataPointer?.(vcs.buildMetadataPointer(commit));
                },
                onEvent: () => app.syncStatus?.()
            }
        });
        if (!tx.committed) throw new Error(driftMessage);
    }

    return {
        ok: true,
        relPath: val.relPath,
        title: val.title,
        category: val.category,
        categoryLabel: CREATE_PAGE_CATEGORY_LABELS.get(val.category) || val.category,
        vaultId: expectedVaultId,
        text: `已创建：${preview}`
    };
}

function bindBackdropClose(dlg) {
    dlg.addEventListener('click', (e) => {
        if (e.target !== dlg) return;
        const r = dlg.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
            dlg.close();
        }
    });
}

function jumpToEntity(app, onOpenExisting, relPath, entityInfo) {
    if (typeof onOpenExisting === 'function') {
        onOpenExisting(relPath, entityInfo);
        return;
    }
    const pageId = entityInfo?.title || normalizePageId(relPath);
    app?.workspace?.open?.('wiki', { pageId });
}

/**
 * 打开统一的原生 <dialog>「新建词条」弹窗。
 * 成功后直接落盘，不走维护助手 ask 二次确认。
 */
export function openCreatePageDialog(app, {
    initialCategory = 'character',
    initialName = '',
    onCreated = null,
    onOpenExisting = null,
    closeOnCreated = undefined,
    expectedHead = null
} = {}) {
    if (typeof document === 'undefined') return null;

    const validInitialCat = CREATE_PAGE_DIRS.has(initialCategory) ? initialCategory : 'character';
    const shouldCloseOnCreate = closeOnCreated !== undefined ? Boolean(closeOnCreated) : Boolean(onCreated);

    const dialog = document.createElement('dialog');
    dialog.className = 'wc-root wc-dialog wc-create-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'wc-create-page-title');
    dialog.setAttribute('data-wc-theme', app?.settingsStore?.get?.()?.theme || 'auto');
    bindBackdropClose(dialog);

    let filesSnapshot = null;
    let submitting = false;
    let createdResult = null;
    let liveHead = expectedHead || null;

    dialog.innerHTML = `
        <header class="wc-dialog-head">
            <h3 class="wc-title" id="wc-create-page-title">新建词条</h3>
            <button type="button" class="wc-btn wc-btn-sm" data-create-close>关闭</button>
        </header>
        <form class="wc-dialog-body" data-create-form novalidate>
            <div class="wc-create-fields" data-create-fields>
                <div class="wc-grid-2">
                    <label class="wc-field">
                        <span class="wc-label">分类</span>
                        <select class="wc-select" name="category" aria-label="词条分类">
                            ${CREATE_PAGE_CATEGORIES.map((c) => (
                                `<option value="${c.value}" ${c.value === validInitialCat ? 'selected' : ''}>${c.label}</option>`
                            )).join('')}
                        </select>
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">唯一正名</span>
                        <input class="wc-input" type="text" name="title" maxlength="100" required placeholder="例如：苏晚晴、青石书屋" value="${esc(initialName)}" />
                    </label>
                </div>
                <label class="wc-field">
                    <span class="wc-label">别名，可选，多个别名用逗号或中文逗号分隔</span>
                    <input class="wc-input" type="text" name="aliases" placeholder="例如：晚晴，小苏" />
                </label>
                <label class="wc-field">
                    <span class="wc-label">一句话摘要</span>
                    <input class="wc-input" type="text" name="summary" maxlength="2000" required placeholder="简短说明该词条是谁、是什么或核心定位" />
                </label>
                <label class="wc-field">
                    <span class="wc-label">初始正文，可选，每行一条要点</span>
                    <textarea class="wc-textarea" name="body" rows="5" maxlength="20000" placeholder="可留空。每行自动整理为列表，已带 - 或 * 前缀的行不会重复拼接横线。"></textarea>
                </label>
                <div data-create-conflict></div>
                <div data-create-error></div>
            </div>
            <div data-create-success hidden></div>
        </form>
        <footer class="wc-dialog-foot" data-create-foot>
            <button type="button" class="wc-btn" data-create-cancel>取消</button>
            <button type="submit" class="wc-btn wc-btn-primary" form="wc-create-page-form" data-create-submit>创建词条</button>
        </footer>
    `;

    const form = dialog.querySelector('[data-create-form]');
    form.id = 'wc-create-page-form';
    const fieldsWrap = dialog.querySelector('[data-create-fields]');
    const successWrap = dialog.querySelector('[data-create-success]');
    const conflictSlot = dialog.querySelector('[data-create-conflict]');
    const errorSlot = dialog.querySelector('[data-create-error]');
    const footEl = dialog.querySelector('[data-create-foot]');
    const submitBtn = dialog.querySelector('[data-create-submit]');
    const titleInput = form.querySelector('[name="title"]');
    const aliasesInput = form.querySelector('[name="aliases"]');
    const categorySelect = form.querySelector('[name="category"]');
    const summaryInput = form.querySelector('[name="summary"]');
    const bodyInput = form.querySelector('[name="body"]');

    const renderError = (msg) => {
        if (!msg) {
            errorSlot.innerHTML = '';
            return;
        }
        errorSlot.innerHTML = `<div class="wc-callout wc-callout-warn" role="alert">${esc(msg)}</div>`;
    };

    const renderConflict = (conflict) => {
        if (!conflict) {
            conflictSlot.innerHTML = '';
            submitBtn.disabled = submitting;
            return;
        }
        submitBtn.disabled = true;
        if (conflict.unloaded) {
            conflictSlot.innerHTML = `
                <div class="wc-conflict-inline" role="alert">
                    <div>
                        <strong>无法核对重名</strong>
                        <div class="wc-muted">${esc(conflict.reason)}</div>
                    </div>
                </div>
            `;
            return;
        }
        conflictSlot.innerHTML = `
            <div class="wc-conflict-inline" role="alert">
                <div>
                    <strong>已存在同名或同别名词条</strong>
                    <div class="wc-muted">
                        名称：${esc(conflict.title)} · 分类：${esc(conflict.categoryLabel)}
                    </div>
                    <div class="wc-muted wc-mono" style="font-size:12px;word-break:break-all;">${esc(conflict.path)}</div>
                </div>
                <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-open-conflict>打开该词条</button>
            </div>
        `;
        conflictSlot.querySelector('[data-open-conflict]')?.addEventListener('click', () => {
            dialog.close();
            jumpToEntity(app, onOpenExisting, conflict.path, conflict);
        });
    };

    const refreshConflictPreview = () => {
        if (!filesSnapshot) return;
        const conflict = findConflictingEntity(filesSnapshot, titleInput.value, aliasesInput.value);
        renderConflict(conflict);
    };

    const loadSnapshot = async () => {
        try {
            if (!app?.vcs) return;
            if (!liveHead && typeof app.vcs.getHeadCommit === 'function') {
                liveHead = await app.vcs.getHeadCommit();
            }
            filesSnapshot = liveHead?.tree
                ? await app.vcs.readTreeFiles(liveHead.tree)
                : await app.vcs.getActiveFiles?.();
            refreshConflictPreview();
        } catch {
            filesSnapshot = null;
        }
    };

    const showCreatedState = (result) => {
        createdResult = result;
        fieldsWrap.hidden = true;
        successWrap.hidden = false;
        successWrap.innerHTML = `
            <div class="wc-callout">
                <div style="font-weight:600;margin-bottom:4px;">已创建新词条：${esc(result.title)}</div>
                <div class="wc-muted">分类：${esc(result.categoryLabel)}</div>
                <div class="wc-muted wc-mono" style="font-size:12px;word-break:break-all;">${esc(result.relPath)}</div>
            </div>
        `;
        footEl.innerHTML = `
            <button type="button" class="wc-btn" data-create-another>继续新建</button>
            <button type="button" class="wc-btn" data-create-done>完成</button>
            <button type="button" class="wc-btn wc-btn-primary" data-create-open-new>打开该词条</button>
        `;
        footEl.querySelector('[data-create-another]')?.addEventListener('click', () => {
            createdResult = null;
            titleInput.value = '';
            aliasesInput.value = '';
            summaryInput.value = '';
            bodyInput.value = '';
            conflictSlot.innerHTML = '';
            renderError('');
            successWrap.hidden = true;
            fieldsWrap.hidden = false;
            footEl.innerHTML = '';
            footEl.append(cancelBtn, submitBtn);
            submitBtn.disabled = false;
            liveHead = null;
            loadSnapshot();
            titleInput.focus();
        });
        footEl.querySelector('[data-create-done]')?.addEventListener('click', () => dialog.close());
        footEl.querySelector('[data-create-open-new]')?.addEventListener('click', () => {
            dialog.close();
            jumpToEntity(app, onOpenExisting, result.relPath, result);
        });
    };

    const cancelBtn = footEl.querySelector('[data-create-cancel]');
    dialog.querySelector('[data-create-close]')?.addEventListener('click', () => dialog.close());
    cancelBtn?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), { once: true });

    titleInput.addEventListener('input', () => {
        renderError('');
        refreshConflictPreview();
    });
    aliasesInput.addEventListener('input', () => {
        renderError('');
        refreshConflictPreview();
    });
    summaryInput.addEventListener('input', () => renderError(''));
    categorySelect.addEventListener('change', () => renderError(''));

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (submitting || createdResult) return;
        renderError('');
        submitting = true;
        submitBtn.disabled = true;
        submitBtn.textContent = '创建中…';
        try {
            const result = await createManualPage(app, {
                category: categorySelect.value,
                title: titleInput.value,
                aliases: aliasesInput.value,
                summary: summaryInput.value,
                body: bodyInput.value
            }, { expectedHead: liveHead });
            if (!result.ok) {
                if (result.conflict) {
                    renderConflict(result.conflict);
                } else {
                    renderError(result.text);
                    submitBtn.disabled = false;
                }
                return;
            }
            if (typeof onCreated === 'function') {
                onCreated(result);
            }
            if (shouldCloseOnCreate) {
                dialog.close();
            } else {
                showCreatedState(result);
            }
        } catch (err) {
            renderError(String(err?.message || err));
            submitBtn.disabled = false;
        } finally {
            submitting = false;
            if (submitBtn.isConnected) {
                submitBtn.textContent = '创建词条';
            }
        }
    });

    document.body.appendChild(dialog);
    dialog.showModal();
    loadSnapshot();
    if (titleInput.value.trim()) {
        summaryInput.focus();
    } else {
        titleInput.focus();
    }
    return dialog;
}
