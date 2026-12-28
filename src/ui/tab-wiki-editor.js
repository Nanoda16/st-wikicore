import { diffFileSnapshots } from '../write-path/file-diffs.js';
import { createDrafts } from './drafts.js';
// 页签 2：Wiki 知识库编辑器（分类筛选、WASM 混合检索分数、卡片表单/源码双模编辑、双链跳转、原楼层浮窗、小节/整页锁、重命名与合并）

import {
    CHARACTER_STANDARD_SECTIONS,
    ensureSection,
    formatSectionBullets,
    isPageLocked,
    parsePageMarkdown,
    parseSectionBullets,
    parseWikiBullet,
    serializePageMarkdown,
    setPageLocked,
    setSectionLocked
} from '../engine/markdown-ast.js';
import { createFloorSpace } from '../engine/floors.js';
import { findOverlappingRawPaths, parseFloorBlockFromRawMarkdown, resolveRawFloorCandidates } from '../engine/raw-slice.js';
import { normalizePageId } from '../engine/vault-manager.js';
import { sanitizeRpMessageForCompile } from '../write-path/extractor.js';
import {
    closeLoopInFiles,
    togglePinLoopInFiles
} from '../engine/loop-ledger.js';
import { commitVaultTransaction } from '../write-path/vault-transaction.js';
import { mergeEntityPages, renameEntityPage, revealSecretInPage } from '../write-path/merger.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';
import { CREATE_PAGE_DIRS, createManualPage, openCreatePageDialog } from './create-page-dialog.js';
import {
    openProfileManagerDialog,
    readProfileListsFromApp,
    toggleCharacterProfileListState
} from './profile-manager-dialog.js';
import {
    describeProfileResult,
    getProfileRunState,
    runTrackedProfileRefresh,
    stopProfileRun,
    subscribeProfileRunState
} from './profile-result.js';

/** 楼号查询（并非特定历史 cite 路径）：先映射逻辑楼号，再确认当前聊天中的选中版本。 */
export async function readWikiFloorSource(app, floorNum) {
    const head = await app.vcs.getHeadCommit();
    const msgs = app.getMessages();
    const paths = findOverlappingRawPaths(head?.tree || {}, floorNum, floorNum);
    const files = paths.length ? await app.vcs.readTreePaths(head.tree, paths) : {};
    const fresh = await app.vcs.getHeadCommit();
    if (fresh?.commitId !== head?.commitId || app.getMessages() !== msgs) return {entry:null,reason:'聊天或 Wiki 版本已变化，请重新打开原文。'};
    const loc = createFloorSpace(head?.floorOffset || 0).locateLiveMessage(msgs, floorNum);
    const candidates = paths.map(relPath => {
        const block = parseFloorBlockFromRawMarkdown(files[relPath], floorNum);
        return block && {...block,relPath};
    }).filter(Boolean);
    const resolved = resolveRawFloorCandidates(candidates, loc.msg, floorNum);
    if (resolved.entry && (loc.kind !== 'out_of_range' || !msgs.length)) return {...resolved,source:resolved.entry.relPath};
    if (loc.msg) return {entry:{speaker:loc.msg.name || (loc.msg.is_user ? '主角':'角色'),body:String(loc.msg.mes || loc.msg.content || '')},source:'当前聊天（未核实为历史引用）',reason:resolved.reason};
    return {entry:null,reason:loc.kind==='out_of_range'&&msgs.length ? `第 F${floorNum} 楼超出当前聊天范围。` : resolved.reason};
}

/** 编辑器和维护助手共用新建校验与落盘逻辑；从点击时展示的 HEAD 直接写入，绝不走 AI ask 审批或覆盖并发编译。 */
export async function createWikiEditorPage(app, displayedHead, args) {
    const result = await createManualPage(app, args, { expectedHead: displayedHead });
    return { ...result, relPath: result.ok ? result.relPath : undefined };
}

const LOCK_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>`;
const UNLOCK_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 4.6-1.3"/></svg>`;

const CATEGORIES = [
    { id: 'entities', label: '核心实体' },
    { id: 'character', label: '人物' },
    { id: '_meta', label: '全局快照' },
    { id: 'location', label: '地点' },
    { id: 'faction', label: '势力' },
    { id: 'item', label: '物品' },
    { id: 'lore', label: '设定' },
    { id: 'episode', label: '幕与卷' },
    { id: 'raw', label: '原始楼层' },
    { id: 'all', label: '全部' }
];

const ENTITY_CATEGORIES = new Set(['character', '_meta', 'location', 'faction', 'item', 'lore']);

const CATEGORY_ORDER = {
    character: 1,
    _meta: 2,
    location: 3,
    faction: 4,
    item: 5,
    lore: 6,
    episode: 7,
    arc: 8
};

// 从条目文本中剥离 cite:raw/...#Fxxxx 底层溯源尾巴，同时提取楼层号供清爽胶囊展示
function parseDisplayBullet(rawLine) {
    const info = parseWikiBullet(rawLine);
    return { cleanText: info.displayText, floorNum: info.floorNum, rawLine };
}

function renderPreviewHtml(markdown) {
    const body = String(markdown || '').replace(/^---[\s\S]*?---\s*/, '');
    const lines = body.split('\n');
    const out = [];
    let inList = false;

    const formatInline = (text) => {
        let html = esc(text);
        // [[target|display]] -> 可点击页内跳转按钮
        html = html.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, target, display) => {
            const label = display || target;
            return `<button type="button" class="wc-wikilink" data-jump-page="${esc(target.trim())}">${esc(label.trim())}</button>`;
        });
        // #F0540 或 [F540] -> 原楼层浮窗触发按钮
        html = html.replace(/(?:cite:[^\s#]+)?#F(\d+)/gi, (_m, num) => {
            return `<button type="button" class="wc-floor-link" data-floor-num="${Number(num)}">#F${num}</button>`;
        });
        html = html.replace(/\[F(\d+)\]/gi, (_m, num) => {
            return `<button type="button" class="wc-floor-link" data-floor-num="${Number(num)}">[F${num}]</button>`;
        });
        return html;
    };

    for (const line of lines) {
        const t = line.trim();
        if (!t) {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            continue;
        }
        if (/^##\s+/.test(t)) {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            const cleanH = t.replace(/^##\s+/, '').replace(/<!--\s*locked\s*-->/i, '').trim();
            const isL = /<!--\s*locked\s*-->/i.test(t);
            out.push(`<h2>${esc(cleanH)}${isL ? ' <span class="wc-tag">已锁定</span>' : ''}</h2>`);
        } else if (/^###\s+/.test(t)) {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            out.push(`<h3>${esc(t.replace(/^###\s+/, ''))}</h3>`);
        } else if (/^[-*]\s+/.test(t)) {
            if (!inList) {
                out.push('<ul>');
                inList = true;
            }
            out.push(`<li>${formatInline(t.replace(/^[-*]\s+/, ''))}</li>`);
        } else {
            if (inList) {
                out.push('</ul>');
                inList = false;
            }
            out.push(`<p>${formatInline(t)}</p>`);
        }
    }
    if (inList) out.push('</ul>');
    return out.join('\n') || '<p class="wc-muted">暂无正文内容</p>';
}

export function mergeManualEdit(original, edited, latest) {
    const result = { ...latest };
    for (const { relPath, status } of diffFileSnapshots(original, edited)) {
        if (latest[relPath] !== original[relPath] && latest[relPath] !== edited[relPath]) {
            throw new Error('文件已有更新，请核对后再保存：' + relPath);
        }
        if (status === 'removed') delete result[relPath];
        else result[relPath] = edited[relPath];
    }
    return result;
}

export function createWikiEditorTab(app) {
    let activeCategory = 'entities';
    let displayedVault;
    let searchQuery = '';
    let selectedRelPath = '';
    let editorMode = 'card'; // 'card' | 'source' | 'preview'
    let mobileView = 'list'; // 窄屏/手机端两级视图：'list' | 'detail'
    let savedListScrollTop = 0;
    const navHistory = []; // 双链/反链跳转历史，支持原路返回
    let batchMode = false;
    const checkedPaths = new Set();
    const expandedSections = new Set();
    let floorDialog = null;
    let itemDialog = null;
    let floorShowRaw = false;
    let profileUnsub = null;
    let subscribedVaultId = null;
    let cooldownTimer = null;

    function clearCooldownTimer() {
        if (cooldownTimer) {
            clearTimeout(cooldownTimer);
            cooldownTimer = null;
        }
    }

    function teardownProfileSub() {
        clearCooldownTimer();
        if (typeof profileUnsub === 'function') {
            try { profileUnsub(); } catch { /* ignore */ }
            profileUnsub = null;
        }
        subscribedVaultId = null;
    }

    function buildProfileStatusHtml(vaultId) {
        if (!vaultId) return '';
        const st = getProfileRunState(vaultId);
        if (st.running) {
            const who = st.currentName || (Array.isArray(st.currentNames) ? st.currentNames.join('、') : '');
            const progressText = `画像刷新中 ${st.completed || 0}/${st.total || 0}${who ? `：${who}` : ''}`;
            return `
                <span class="wc-profile-tag">${esc(progressText)}</span>
                <div class="wc-profile-actions">
                    <button type="button" class="wc-btn wc-btn-sm" data-wiki-profile-stop ${st.canStop === false ? 'disabled' : ''}>停止</button>
                </div>
            `;
        }
        const retryPaths = Array.isArray(st.retryPaths) ? st.retryPaths : [];
        const cdSec = Math.max(0, Number(st.cooldownRemainingSec) || 0);
        let text = '';
        if (typeof st.lastResult === 'string') {
            text = st.lastResult;
        } else if (st.lastResult && typeof st.lastResult === 'object') {
            text = st.lastResult.text || st.lastResult.summary || '';
            if (!text && (st.lastResult.report || st.lastResult.failures || st.lastResult.switchedContext || st.lastResult.conflicted)) {
                const req = Number(st.lastResult.requested || st.total || ((st.lastResult.report?.length || 0) + (st.lastResult.failures?.length || 0) + retryPaths.length));
                text = describeProfileResult(st.lastResult, req);
            }
        }
        if (cdSec > 0 && !/冷却/.test(text)) {
            text = text ? `${text}；限流冷却剩余约 ${cdSec} 秒` : `画像刷新限流冷却中，剩余约 ${cdSec} 秒`;
        }
        if (!text && !retryPaths.length) return '';
        return `
            <span class="wc-muted" style="font-size:12px;line-height:1.45;word-break:break-word;">${esc(text || `待重试 ${retryPaths.length} 人`)}</span>
            ${retryPaths.length > 0 && cdSec <= 0 ? `
                <div class="wc-profile-actions">
                    <button type="button" class="wc-btn wc-btn-sm" data-wiki-profile-retry>重试失败与未执行 (${retryPaths.length})</button>
                </div>
            ` : ''}
        `;
    }

    function updateProfileStatusSlot(container, vaultId) {
        const slot = container?.querySelector?.('[data-wiki-profile-status]');
        const synthBtn = container?.querySelector?.('#wc-synth-profiles-btn');
        const st = vaultId ? getProfileRunState(vaultId) : null;
        if (synthBtn) synthBtn.disabled = Boolean(st?.running);
        if (!slot) return;
        const html = buildProfileStatusHtml(vaultId);
        if (slot.dataset.rendered === html) return;
        slot.dataset.rendered = html;
        slot.innerHTML = html;
        slot.hidden = !html;
        slot.querySelector('[data-wiki-profile-stop]')?.addEventListener('click', () => {
            stopProfileRun(vaultId, app.jobQueue);
            showToast('正在停止人物画像刷新…');
        });
        slot.querySelector('[data-wiki-profile-retry]')?.addEventListener('click', async () => {
            const cur = getProfileRunState(vaultId);
            const paths = Array.isArray(cur?.retryPaths) ? [...cur.retryPaths] : [];
            if (!paths.length) return;
            try {
                const res = await runTrackedProfileRefresh(app, { relPaths: paths, requestedCount: paths.length });
                showToast(describeProfileResult(res, paths.length));
                renderWikiEditor(container);
            } catch (err) {
                showToast(`重试失败：${err?.message || err}`, 'warn');
                updateProfileStatusSlot(container, vaultId);
            }
        });
        clearCooldownTimer();
        if (st && st.cooldownRemainingSec > 0 && container?.isConnected) {
            cooldownTimer = setTimeout(() => {
                if (!container?.isConnected) {
                    teardownProfileSub();
                    return;
                }
                updateProfileStatusSlot(container, vaultId);
            }, 1000);
        }
    }

    function ensureProfileSubscription(container, vaultId) {
        if (!vaultId) {
            teardownProfileSub();
            return;
        }
        if (subscribedVaultId === vaultId && profileUnsub) return;
        teardownProfileSub();
        subscribedVaultId = vaultId;
        profileUnsub = subscribeProfileRunState(vaultId, () => {
            if (!container?.isConnected) {
                teardownProfileSub();
                return;
            }
            updateProfileStatusSlot(container, vaultId);
        });
    }

    function getScrollHost(container) {
        return container?.closest?.('.wc-body') || container?.parentElement || null;
    }

    function isCompactViewport() {
        return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(max-width: 860px)').matches
            : false;
    }

    function openDetailPage(container, targetRelPath, { pushHistory = false } = {}) {
        if (!targetRelPath) return;
        const scrollHost = getScrollHost(container);
        if (mobileView === 'list' && scrollHost) {
            savedListScrollTop = scrollHost.scrollTop || 0;
        }
        if (pushHistory && selectedRelPath && selectedRelPath !== targetRelPath) {
            navHistory.push(selectedRelPath);
            if (navHistory.length > 20) navHistory.shift();
        }
        selectedRelPath = targetRelPath;
        mobileView = 'detail';
        renderWikiEditor(container).then(() => {
            const host = getScrollHost(container);
            if (host && (isCompactViewport() || pushHistory)) {
                host.scrollTop = 0;
            }
        });
    }

    function backToList(container) {
        mobileView = 'list';
        navHistory.length = 0;
        renderWikiEditor(container).then(() => {
            const host = getScrollHost(container);
            if (host) {
                requestAnimationFrame(() => {
                    host.scrollTop = savedListScrollTop;
                });
            }
        });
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

    let floorPopoverSeq = 0;
    async function openFloorPopover(floorNum) {
        const seq = ++floorPopoverSeq;
        let source;
        try { source = await readWikiFloorSource(app,floorNum); }
        catch(err) { source = {entry:null,reason:`原文读取失败：${err.message || err}`}; }
        if (seq !== floorPopoverSeq) return;
        const msg = source.entry;
        if (!floorDialog) {
            floorDialog = document.createElement('dialog');
            floorDialog.className = 'wc-root wc-floor-popover';
            floorDialog.setAttribute('closedby', 'any');
            bindBackdropClose(floorDialog);
            document.body.appendChild(floorDialog);
        }
        const renderPop = () => {
            const rawText = msg ? msg.body : (source.reason || `未找到第 ${floorNum} 楼原文。`);
            const stripTags = app.settingsStore.get()?.prompts?.stripTags;
            const displayText = floorShowRaw
                ? rawText
                : (msg ? sanitizeRpMessageForCompile(rawText, { maxCharsPerFloor: 16000, stripTags }) : rawText);

            floorDialog.setAttribute('data-wc-theme', app.settingsStore.get().theme || 'auto');
            floorDialog.innerHTML = `
                <div class="wc-header">
                    <h3 class="wc-title">原楼层 #F${floorNum}${msg ? ` · ${esc(msg.speaker)}` : ''}</h3>
                    <div class="wc-header-actions">
                        <button type="button" class="wc-btn wc-btn-sm" data-toggle-raw>${floorShowRaw ? '仅看纯剧情' : '原始源码'}</button>
                        <button type="button" class="wc-btn wc-btn-sm" data-close-pop>关闭</button>
                    </div>
                </div>
                <div class="wc-panel-inner" style="overflow-y:auto;flex:1 1 auto;">
                    ${source.source ? `<div class="wc-muted">来源：${esc(source.source)}</div>` : ''}
                    <div class="wc-preview-box" style="white-space:pre-wrap;">${esc(displayText || '（清洗后正文为空，可点右上角查看原始源码）')}</div>
                </div>
            `;
            floorDialog.querySelector('[data-toggle-raw]').addEventListener('click', () => {
                floorShowRaw = !floorShowRaw;
                renderPop();
            });
            floorDialog.querySelector('[data-close-pop]').addEventListener('click', () => floorDialog.close());
        };
        renderPop();
        if (!floorDialog.open) floorDialog.showModal();
    }

    function openItemDetailModal({
        saveManualEdit, selectedRelPath,
        container,
        files,
        parsed,
        sec,
        bullets,
        idx,
        isFactLike,
        otherChars,
        onDone
    }) {
        if (!itemDialog) {
            itemDialog = document.createElement('dialog');
            itemDialog.className = 'wc-root wc-item-modal';
            itemDialog.setAttribute('closedby', 'any');
            bindBackdropClose(itemDialog);
            document.body.appendChild(itemDialog);
        }
        const fm = parsed.frontmatter;
        const rawLine = bullets[idx] || '';
        const info = parseDisplayBullet(rawLine);
        const citePartMatch = rawLine.match(/(\s*cite:[^\s#]+(?:#F\d+)?)/i);
        const preservedCite = citePartMatch ? citePartMatch[1] : '';

        const isPromiseSection = sec.heading === '未兑现约定';
        const isOpenLoopSection = sec.heading === '未回收伏笔';
        const isSecretSection = sec.heading === '秘密';
        itemDialog.setAttribute('data-wc-theme', app.settingsStore.get().theme || 'auto');
        itemDialog.innerHTML = `
            <div class="wc-header">
                <h3 class="wc-title">${esc(sec.heading)} · 条目详情</h3>
                <div class="wc-header-actions">
                    ${info.floorNum ? `<button type="button" class="wc-btn wc-btn-sm" data-pop-floor="${info.floorNum}">看 F${info.floorNum} 原话</button>` : ''}
                    <button type="button" class="wc-btn wc-btn-sm" data-close-item>关闭</button>
                </div>
            </div>
            <div class="wc-panel-inner" style="overflow-y:auto;flex:1 1 auto;">
                <label class="wc-field">
                    <span class="wc-label">条目内容（保存时自动保留底层溯源标记）</span>
                    <textarea class="wc-textarea" id="wc-item-edit-box" rows="6">${esc(rawLine.replace(/\s*cite:[^\s#]+(?:#F\d+)?/gi, '').trim())}</textarea>
                </label>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-primary" id="wc-item-save-btn">保存修改</button>
                    ${isPromiseSection ? '<button type="button" class="wc-btn" id="wc-item-resolve-promise-btn">标记已兑现</button>' : ''}
                    ${isOpenLoopSection ? '<button type="button" class="wc-btn" id="wc-item-resolve-loop-btn">标记已回收</button>' : ''}
                    ${isSecretSection ? '<button type="button" class="wc-btn" id="wc-item-reveal-secret-btn">标记已曝光（转入已知事实）</button>' : ''}
                    ${(isPromiseSection || isOpenLoopSection) ? '<button type="button" class="wc-btn" id="wc-item-expire-loop-btn">标为已作废</button>' : ''}
                    ${(isPromiseSection || isOpenLoopSection) ? '<button type="button" class="wc-btn" id="wc-item-pin-loop-btn">置顶 / 取消置顶</button>' : ''}
                    ${isFactLike ? '<button type="button" class="wc-btn" id="wc-item-nonfact-btn">移入非事实区</button>' : ''}
                    ${otherChars.length > 0 && fm.category === 'character' ? '<button type="button" class="wc-btn" id="wc-item-transfer-btn">转交其他角色</button>' : ''}
                    <button type="button" class="wc-btn wc-btn-danger" id="wc-item-del-btn">删除条目</button>
                </div>
            </div>
        `;

        itemDialog.querySelector('[data-close-item]').addEventListener('click', () => itemDialog.close());
        const popFloorBtn = itemDialog.querySelector('[data-pop-floor]');
        if (popFloorBtn) {
            popFloorBtn.addEventListener('click', () => openFloorPopover(Number(popFloorBtn.dataset.popFloor)));
        }

        itemDialog.querySelector('#wc-item-save-btn').addEventListener('click', async () => {
            const edited = itemDialog.querySelector('#wc-item-edit-box').value.trim();
            if (!edited) return;
            bullets[idx] = preservedCite && !/cite:/i.test(edited) ? `${edited}${preservedCite}` : edited;
            sec.content = formatSectionBullets(bullets);
            const nextFiles = { ...files, [selectedRelPath]: serializePageMarkdown(parsed) };
            if (!await saveManualEdit(nextFiles, `修改条目：${fm.title}##${sec.heading}`)) return;
            itemDialog.close();
            showToast('条目已更新', 'ok');
            onDone();
        });

        const nfBtn = itemDialog.querySelector('#wc-item-nonfact-btn');
        if (nfBtn) {
            nfBtn.addEventListener('click', async () => {
                const label = window.prompt('标注非事实类型（dream / rumor / lie / imagination）：', 'dream') || 'dream';
                const [moved] = bullets.splice(idx, 1);
                sec.content = formatSectionBullets(bullets);
                const nfSec = ensureSection(parsed, '非事实记录');
                const nfItems = parseSectionBullets(nfSec.content);
                nfItems.push(`[${label.trim()}] ${moved}`);
                nfSec.content = formatSectionBullets(nfItems);
                const nextFiles = { ...files, [selectedRelPath]: serializePageMarkdown(parsed) };
                if (!await saveManualEdit(nextFiles, `移入非事实区：${fm.title}`)) return;
                itemDialog.close();
                showToast('已移入非事实记录区', 'ok');
                onDone();
            });
        }

        const trBtn = itemDialog.querySelector('#wc-item-transfer-btn');
        if (trBtn) {
            trBtn.addEventListener('click', async () => {
                const names = otherChars.map((c) => c.name).join(' / ');
                const targetName = window.prompt(`转交给哪位角色？（可选：${names}）`, otherChars[0]?.name || '');
                if (!targetName) return;
                const target = otherChars.find((c) => c.name === targetName.trim());
                if (!target) {
                    showToast('未找到目标角色词条', 'danger');
                    return;
                }
                const [moved] = bullets.splice(idx, 1);
                sec.content = formatSectionBullets(bullets);
                const targetPage = parsePageMarkdown(files[target.relPath]);
                const targetSec = ensureSection(targetPage, sec.heading);
                const tBullets = parseSectionBullets(targetSec.content);
                tBullets.push(moved);
                targetSec.content = formatSectionBullets(tBullets);
                const nextFiles = {
                    ...files,
                    [selectedRelPath]: serializePageMarkdown(parsed),
                    [target.relPath]: serializePageMarkdown(targetPage)
                };
                if (!await saveManualEdit(nextFiles, `条目转交：${fm.title} -> ${target.name}`)) return;
                itemDialog.close();
                showToast(`已转交给 ${target.name}`, 'ok');
                onDone();
            });
        }

        const applyManualLoopStatus = async (nextStatus, toastMsg) => {
            const movedLine = bullets[idx] || '';
            const idMatch = movedLine.match(/^\[(fs-[^\]]+|lp-[^\]]+)\]/i);
            const nextFiles = { ...files };
            const headCommit = await app.vcs.getHeadCommit().catch(() => null);
            const curFloor = Number(headCommit?.compiledThrough || fm.updated_through || 0);
            try {
                if (nextStatus === 'pin') {
                    const pinRes = togglePinLoopInFiles(nextFiles, {
                        id: idMatch ? idMatch[1] : '',
                        queryText: movedLine,
                        allowBootstrap: true,
                        onCorrupt: 'throw'
                    });
                    if (pinRes.changed && pinRes.result?.target) {
                        const target = pinRes.result.target;
                        if (!await saveManualEdit(nextFiles, `${target.pinned ? '置顶' : '取消置顶'}待办：${fm.title}`)) return;
                        itemDialog.close();
                        showToast(target.pinned ? '已置顶，不再自动休眠' : '已取消置顶', 'ok');
                        onDone();
                        return;
                    }
                    bullets[idx] = /\[置顶\]/.test(movedLine) ? movedLine.replace(/\[置顶\]\s*/g, '') : `[置顶] ${movedLine}`;
                    sec.content = formatSectionBullets(bullets);
                    nextFiles[selectedRelPath] = serializePageMarkdown(parsed);
                    if (!await saveManualEdit(nextFiles, `切换待办置顶：${fm.title}`)) return;
                    itemDialog.close();
                    showToast('已更新置顶标记', 'ok');
                    onDone();
                    return;
                }
                const closeRes = closeLoopInFiles(nextFiles, {
                    id: idMatch ? idMatch[1] : '',
                    queryText: movedLine,
                    owner: isPromiseSection ? fm.title : '',
                    status: nextStatus,
                    floor: curFloor,
                    allowBootstrap: true,
                    onCorrupt: 'throw'
                });
                if (!closeRes.changed) {
                    const [moved] = bullets.splice(idx, 1);
                    sec.content = formatSectionBullets(bullets);
                    if (isOpenLoopSection) {
                        const resolvedSec = ensureSection(parsed, '已回收伏笔');
                        const resolvedItems = parseSectionBullets(resolvedSec.content);
                        const badge = nextStatus === 'expired' ? '[已手动标为作废]' : '[已手动回收]';
                        resolvedItems.push(`${badge} ${moved}`);
                        resolvedSec.content = formatSectionBullets(resolvedItems);
                    }
                    nextFiles[selectedRelPath] = serializePageMarkdown(parsed);
                }
                if (!await saveManualEdit(nextFiles, `${nextStatus === 'expired' ? '标为作废' : '手动核销'}：${fm.title}`)) return;
                itemDialog.close();
                showToast(toastMsg, 'ok');
                onDone();
            } catch (err) {
                showToast(String(err?.message || err), 'warn');
            }
        };

        itemDialog.querySelector('#wc-item-resolve-promise-btn')?.addEventListener('click', () => {
            applyManualLoopStatus('resolved', '已标记为兑现并同步台账');
        });

        itemDialog.querySelector('#wc-item-resolve-loop-btn')?.addEventListener('click', () => {
            applyManualLoopStatus('resolved', '已移入已回收伏笔区并同步台账');
        });

        itemDialog.querySelector('#wc-item-expire-loop-btn')?.addEventListener('click', () => {
            applyManualLoopStatus('expired', '已标记为过期作废并同步台账');
        });

        itemDialog.querySelector('#wc-item-pin-loop-btn')?.addEventListener('click', () => {
            applyManualLoopStatus('pin', '已切换置顶状态');
        });

        itemDialog.querySelector('#wc-item-reveal-secret-btn')?.addEventListener('click', async () => {
            const headCommit = await app.vcs.getHeadCommit().catch(() => null);
            const curFloor = Number(headCommit?.compiledThrough || fm.updated_through || 0);
            revealSecretInPage(parsed, { bulletIndex: idx, floor: curFloor });
            const nextFiles = { ...files, [selectedRelPath]: serializePageMarkdown(parsed) };
            if (!await saveManualEdit(nextFiles, `核销已曝光秘密：${fm.title}`)) return;
            itemDialog.close();
            showToast('秘密已核销并转入已知事实', 'ok');
            onDone();
        });

        itemDialog.querySelector('#wc-item-del-btn').addEventListener('click', async () => {
            bullets.splice(idx, 1);
            sec.content = formatSectionBullets(bullets);
            const nextFiles = { ...files, [selectedRelPath]: serializePageMarkdown(parsed) };
            if (!await saveManualEdit(nextFiles, `删除条目：${fm.title}##${sec.heading}`)) return;
            itemDialog.close();
            showToast('已删除条目');
            onDone();
        });

        if (!itemDialog.open) itemDialog.showModal();
    }

    async function commitEdit(head, baseFiles, nextFiles, summary) {
        if (app.commitFilesMutation) {
            await app.commitFilesMutation({
                prevFiles: baseFiles, filesMap: nextFiles, summary, source: 'manual-edit',
                expectedHeadId: head.commitId, expectedVaultId: head.vaultId
            });
            return;
        }
        await commitVaultTransaction({
            vcs: app.vcs,
            baseHead: head,
            onHeadConflict: 'throw',
            baseFiles,
            nextFiles,
            reconcileLedger: {
                enabled: true,
                removedPromiseMode: 'delete',
                currentFloor: Number(head?.compiledThrough || 0),
                onCorrupt: 'preserve'
            },
            commitMeta: {
                vaultId: head?.vaultId || `vault_${Date.now().toString(36)}`,
                parentId: head?.commitId || null,
                floorRange: head?.floorRange || [0, 0],
                compiledThrough: head?.compiledThrough || 0,
                source: 'manual-edit',
                summary
            },
            afterCommit: {
                onPersisted: async (commit) => {
                    await app.persistMetadataPointer(app.vcs.buildMetadataPointer(commit));
                },
                onEvent: () => app.syncStatus()
            }
        });
    }

    const drafts = createDrafts();
    let renderSeq = 0;

    async function renderWikiEditor(container, payload = null) {
        const mySeq = ++renderSeq;
        if (displayedVault !== app.vcs.activeVaultId) {
            displayedVault = app.vcs.activeVaultId;
            selectedRelPath = searchQuery = '';
            navHistory.length = 0;
            checkedPaths.clear();
            expandedSections.clear();
            batchMode = false;
            mobileView = 'list';
            savedListScrollTop = 0;
        }
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const restoreFocus = activeEl && container.contains(activeEl) && activeEl.id;
        const hadSearchFocus = Boolean(activeEl && activeEl.id === 'wc-wiki-search' && container.contains(activeEl));
        const selStart = hadSearchFocus ? activeEl.selectionStart : null;
        const selEnd = hadSearchFocus ? activeEl.selectionEnd : null;

        const head = await app.vcs.getHeadCommit();
        if (mySeq !== renderSeq) return;
        const files = head ? await app.vcs.readTreeFiles(head.tree) : {};
        if (mySeq !== renderSeq) return;
        const main = app.vaultManager.mainVault;

        // 若通过外部跳转（如体检直跳或双链跳转）指定了 pageId
        if (payload?.pageId) {
            const pageInfo = main?.getPage(payload.pageId);
            if (pageInfo?.found && files[pageInfo.rel_path]) {
                selectedRelPath = pageInfo.rel_path;
                mobileView = 'detail';
            }
        }

        // 组装分类计数与列表条目（支持搜索与分类过滤）
        const allWikiPages = main ? main.listPages() : [];
        const rawKeys = Object.keys(files).filter((p) => p.startsWith('raw/')).sort();
        const catCounts = {
            entities: 0,
            character: 0,
            _meta: 0,
            location: 0,
            faction: 0,
            item: 0,
            lore: 0,
            episode: 0,
            raw: rawKeys.length,
            all: allWikiPages.length
        };
        for (const p of allWikiPages) {
            if (ENTITY_CATEGORIES.has(p.category)) catCounts.entities++;
            if (p.category === 'episode' || p.category === 'arc') {
                catCounts.episode++;
            } else if (p.category in catCounts) {
                catCounts[p.category]++;
            }
        }
        if (activeCategory === 'entities' && catCounts.entities === 0 && catCounts.all > 0) {
            activeCategory = 'all';
        }

        const matchesCategory = (cat) => {
            if (activeCategory === 'all') return true;
            if (activeCategory === 'entities') return ENTITY_CATEGORIES.has(cat);
            if (activeCategory === 'episode') return cat === 'episode' || cat === 'arc';
            return cat === activeCategory;
        };

        let listItems = [];
        if (activeCategory === 'raw') {
            listItems = rawKeys
                .map((relPath) => ({
                    relPath,
                    pageId: relPath,
                    title: relPath.replace(/^raw\//, ''),
                    category: 'raw',
                    summary: `${files[relPath].length} 字符`,
                    scoreLabel: ''
                }));
            if (searchQuery.trim()) {
                const q = searchQuery.trim().toLowerCase();
                listItems = listItems.filter((i) => i.title.toLowerCase().includes(q) || files[i.relPath].toLowerCase().includes(q));
            }
        } else if (searchQuery.trim() && main) {
            const sr = main.search(searchQuery.trim(), 30, {});
            listItems = (sr.hits || [])
                .filter(h => matchesCategory(h.category) && (h.bm25_score > 0 ||
                    [h.title, h.summary, files[h.rel_path]].some(text => text?.toLowerCase().includes(searchQuery.trim().toLowerCase()))))
                .map((h) => ({
                    relPath: h.rel_path,
                    pageId: h.page_id,
                    title: h.title,
                    category: h.category,
                    summary: h.summary,
                    scoreLabel: h.bm25_score > 0 ? `BM25 ${h.bm25_score.toFixed(1)}` : '文本匹配'
                }));
        } else {
            listItems = allWikiPages
                .filter((p) => matchesCategory(p.category))
                .sort((a, b) => {
                    const oa = CATEGORY_ORDER[a.category] ?? 9;
                    const ob = CATEGORY_ORDER[b.category] ?? 9;
                    if (oa !== ob) return oa - ob;
                    return a.title.localeCompare(b.title, 'zh-CN');
                })
                .map((p) => ({
                    relPath: p.rel_path,
                    pageId: p.page_id,
                    title: p.title,
                    category: p.category,
                    summary: p.summary,
                    scoreLabel: `入链 ${p.in_degree}`
                }));
        }

        if (!selectedRelPath || !(selectedRelPath in files)) {
            selectedRelPath = listItems[0]?.relPath || Object.keys(files).find((k) => k.startsWith('wiki/')) || '';
            if (!selectedRelPath) mobileView = 'list';
        }

        const activeCatLabel = CATEGORIES.find((c) => c.id === activeCategory)?.label || '全部';
        const curListIdx = listItems.findIndex((i) => i.relPath === selectedRelPath);
        const prevItem = curListIdx > 0 ? listItems[curListIdx - 1] : null;
        const nextItem = curListIdx >= 0 && curListIdx + 1 < listItems.length ? listItems[curListIdx + 1] : null;

        // 外层包裹：窄屏时按 list / detail 两级切换，彻底消除嵌套滚动与误触切换词条
        const rootWrap = document.createElement('div');
        rootWrap.className = 'wc-wiki-shell';
        rootWrap.dataset.mobileView = (mobileView === 'detail' && selectedRelPath && !batchMode) ? 'detail' : 'list';

        const currentVaultId = head?.vaultId || app.vcs.activeVaultId || '';
        const draftKey = JSON.stringify([currentVaultId, selectedRelPath]);
        const pagePath = selectedRelPath;
        // 用渲染时的快照计算改动，只将改动应用到最新版本。
        async function saveManualEdit(edited, summary) {
            try {
                const latest = await app.vcs.getHeadCommit();
                if (!latest || latest.vaultId !== currentVaultId || app.vcs.activeVaultId !== currentVaultId) {
                    throw new Error('聊天已切换，未保存修改');
                }
                const current = latest.commitId === head.commitId ? files : await app.vcs.readTreeFiles(latest.tree);
                await commitEdit(latest, current, mergeManualEdit(files, edited, current), summary);
                return true;
            } catch (err) {
                showToast(err.message, 'warn');
                renderWikiEditor(container);
                return false;
            }
        }
        const profileStatusHtml = buildProfileStatusHtml(currentVaultId);
        const profileRunning = Boolean(currentVaultId && getProfileRunState(currentVaultId)?.running);

        // 顶部分类筛选 + 实时搜索 + 新建词条 + 画像刷新入口（与概览调度对齐）
        const topBar = document.createElement('div');
        topBar.className = 'wc-section wc-wiki-topbar';
        topBar.innerHTML = `
            <div class="wc-row">
                <input class="wc-input wc-grow" type="search" id="wc-wiki-search" placeholder="搜索词条、别名或剧情" value="${esc(searchQuery)}" />
                <button type="button" class="wc-btn" id="wc-new-page-btn">+ 新建词条</button>
                <button type="button" class="wc-btn" id="wc-batch-mode-btn" aria-pressed="${batchMode}">${batchMode ? '退出批量' : '批量管理'}</button>
                <button type="button" class="wc-btn wc-btn-primary" id="wc-synth-profiles-btn" ${profileRunning ? 'disabled' : ''}>刷新过时</button>
                <button type="button" class="wc-btn" id="wc-profile-manager-btn">名单与策略</button>
                <button type="button" class="wc-btn wc-btn-danger" id="wc-wipe-btn">全量清理</button>
            </div>
            <div class="wc-profile-status-bar" data-wiki-profile-status ${profileStatusHtml ? '' : 'hidden'}>${profileStatusHtml}</div>
            <div class="wc-chip-bar" role="group" aria-label="词条分类筛选">
                ${CATEGORIES.map((c) => {
                    const cnt = catCounts[c.id] ?? 0;
                    return `<button type="button" class="wc-chip" data-cat="${c.id}" aria-pressed="${activeCategory === c.id}">${c.label} <span class="wc-chip-count">${cnt}</span></button>`;
                }).join('')}
            </div>
        `;
        const searchInput = topBar.querySelector('#wc-wiki-search');
        searchInput.addEventListener('input', (e) => {
            searchQuery = e.target.value;
            renderWikiEditor(container);
        });
        topBar.querySelectorAll('[data-cat]').forEach((btn) => {
            btn.addEventListener('click', () => {
                activeCategory = btn.dataset.cat;
                mobileView = 'list';
                savedListScrollTop = 0;
                renderWikiEditor(container);
            });
        });
        topBar.querySelector('#wc-new-page-btn').addEventListener('click', () => {
            const initialCategory = CREATE_PAGE_DIRS.has(activeCategory) ? activeCategory : 'character';
            openCreatePageDialog(app, {
                initialCategory,
                expectedHead: head,
                closeOnCreated: true,
                onCreated: (res) => {
                    showToast(res.text, 'ok');
                    if (app.vcs.activeVaultId === res.vaultId) openDetailPage(container, res.relPath);
                },
                onOpenExisting: (relPath) => {
                    openDetailPage(container, relPath, { pushHistory: true });
                }
            });
        });
        topBar.querySelector('#wc-synth-profiles-btn').addEventListener('click', async () => {
            try {
                const st = await app.jobQueue.getProfileSynthesisStatus();
                const staleCandidates = (st?.candidates || []).filter((c) => c.isStale);
                if (!staleCandidates.length) {
                    showToast('当前没有需要刷新的过时人物画像');
                    return;
                }
                const names = staleCandidates.slice(0, 12).map((c) => c.title).join('、')
                    + (staleCandidates.length > 12 ? ` 等 ${staleCandidates.length} 人` : '');
                if (!window.confirm(`将按当前名单与策略综合刷新过时人物画像，候选 ${staleCandidates.length} 人：\n${names}\n\n原始事实一条不删，结果可去时光机一键回滚。继续吗？`)) return;
                const result = await runTrackedProfileRefresh(app, { onlyStale: true });
                showToast(describeProfileResult(result, Number(result?.requested ?? staleCandidates.length)));
                renderWikiEditor(container);
            } catch (err) {
                showToast(`刷新人物画像失败：${err?.message || err}`, 'warn');
                updateProfileStatusSlot(container, app.vcs.activeVaultId);
            }
        });
        topBar.querySelector('#wc-profile-manager-btn').addEventListener('click', () => {
            openProfileManagerDialog(app, {
                onDone: () => renderWikiEditor(container)
            });
        });
        topBar.querySelector('#wc-batch-mode-btn').addEventListener('click', () => {
            batchMode = !batchMode;
            if (batchMode) mobileView = 'list';
            if (!batchMode) checkedPaths.clear();
            renderWikiEditor(container);
        });
        topBar.querySelector('#wc-wipe-btn').addEventListener('click', async () => {
            const totalFiles = Object.keys(files).length;
            if (!totalFiles) { showToast('当前 Wiki 已经是空的'); return; }
            if (!window.confirm(`全量清理将删除当前 Wiki 的全部 ${totalFiles} 个文件（词条页 + 原始楼层存档），并把编译进度归零、清空待审与批次记录。\n\n聊天记录本身不会动；清理本身是一笔提交，删错了可以去「时光机」回滚恢复。\n\n确定要清空并从第 1 楼重新编译吗？`)) return;
            if (!window.confirm('再确认一次：真的要全量清理吗？')) return;
            const headNow = await app.vcs.getHeadCommit();
            const commit = await app.vcs.createCommit({
                vaultId: headNow?.vaultId || `vault_${Date.now().toString(36)}`,
                parentId: headNow?.commitId || null,
                filesMap: {},
                floorRange: [0, 0],
                compiledThrough: 0,
                source: 'manual-edit',
                summary: '全量清理 Wiki（重建前清零）'
            });
            await app.persistMetadataPointer(app.vcs.buildMetadataPointer(commit));
            await app.jobQueue.clearAllHistory();
            checkedPaths.clear();
            batchMode = false;
            selectedRelPath = '';
            mobileView = 'list';
            await app.syncStatus();
            showToast('Wiki 已全量清理，编译进度已归零，可以从第 1 楼重新编译');
            renderWikiEditor(container);
        });
        rootWrap.appendChild(topBar);

        // 批量管理工具条（仅批量模式显示）
        if (batchMode) {
            const batchBar = document.createElement('div');
            batchBar.className = 'wc-section';
            batchBar.innerHTML = `
                <div class="wc-row">
                    <span class="wc-grow" style="font-weight:600;">已选 ${checkedPaths.size} 条（点列表条目即可勾选/取消）</span>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-batch-all">全选当前列表</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-batch-invert">反选</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-batch-none">清空选择</button>
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-batch-del" ${checkedPaths.size ? '' : 'disabled'}>删除所选 (${checkedPaths.size})</button>
                </div>
            `;
            batchBar.querySelector('#wc-batch-all').addEventListener('click', () => {
                listItems.forEach((i) => checkedPaths.add(i.relPath));
                renderWikiEditor(container);
            });
            batchBar.querySelector('#wc-batch-invert').addEventListener('click', () => {
                listItems.forEach((i) => { if (checkedPaths.has(i.relPath)) checkedPaths.delete(i.relPath); else checkedPaths.add(i.relPath); });
                renderWikiEditor(container);
            });
            batchBar.querySelector('#wc-batch-none').addEventListener('click', () => {
                checkedPaths.clear();
                renderWikiEditor(container);
            });
            batchBar.querySelector('#wc-batch-del').addEventListener('click', async () => {
                const targets = [...checkedPaths].filter((rp) => rp in files);
                if (!targets.length) return;
                if (!window.confirm(`确定删除所选 ${targets.length} 条吗？（一次提交完成，可在时光机回滚恢复）`)) return;
                const nextFiles = { ...files };
                targets.forEach((rp) => { delete nextFiles[rp]; });
                if (!await saveManualEdit(nextFiles, `批量删除 ${targets.length} 条：${targets.slice(0, 3).join('、')}${targets.length > 3 ? ' 等' : ''}`)) return;
                if (targets.includes(selectedRelPath)) selectedRelPath = '';
                checkedPaths.clear();
                showToast(`已批量删除 ${targets.length} 条`);
                renderWikiEditor(container);
            });
            rootWrap.appendChild(batchBar);
        }

        // 主双栏区域（宽屏左右并排 + 左栏吸顶；窄屏自动两级切换：目录页 ⇄ 详情页）
        const layout = document.createElement('div');
        layout.className = 'wc-wiki-layout';

        // 左栏：1px 细线词条列表（摘要单行省略，手机端无内部嵌套滚动条）
        const sidebar = document.createElement('aside');
        sidebar.className = 'wc-wiki-sidebar';
        sidebar.innerHTML = `
            <div class="wc-section-head">
                <span class="wc-section-title">${esc(activeCatLabel)} (${listItems.length})</span>
                ${!batchMode && selectedRelPath ? '<button type="button" class="wc-btn wc-btn-sm wc-mobile-only" id="wc-mobile-resume-detail">继续阅读当前页 ›</button>' : ''}
            </div>
            <div class="wc-list wc-wiki-dir-list">
                ${listItems.map((item) => `
                    <div class="wc-list-row wc-list-row-clickable wc-wiki-dir-item ${item.relPath === selectedRelPath ? 'wc-list-row-active' : ''}" data-select-path="${esc(item.relPath)}">
                        ${batchMode ? `<input type="checkbox" data-batch-check="${esc(item.relPath)}" ${checkedPaths.has(item.relPath) ? 'checked' : ''} style="width:18px;height:18px;flex:none;" aria-label="选择 ${esc(item.title)}" />` : ''}
                        <div class="wc-wiki-dir-main">
                            <div class="wc-wiki-dir-title">${esc(item.title)}</div>
                            <div class="wc-muted wc-wiki-dir-summary">${esc(item.summary || item.relPath)}</div>
                        </div>
                        <span class="wc-tag wc-wiki-dir-tag">${esc(item.scoreLabel || item.category)}</span>
                        ${!batchMode ? '<span class="wc-wiki-dir-arrow wc-mobile-only" aria-hidden="true">›</span>' : ''}
                    </div>
                `).join('') || '<div class="wc-muted" style="padding:12px 4px;">当前分类下没有匹配的词条</div>'}
            </div>
        `;
        sidebar.querySelector('#wc-mobile-resume-detail')?.addEventListener('click', () => {
            openDetailPage(container, selectedRelPath);
        });
        sidebar.querySelectorAll('[data-select-path]').forEach((row) => {
            row.addEventListener('click', () => {
                if (batchMode) {
                    const rp = row.dataset.selectPath;
                    if (checkedPaths.has(rp)) checkedPaths.delete(rp); else checkedPaths.add(rp);
                    renderWikiEditor(container);
                    return;
                }
                openDetailPage(container, row.dataset.selectPath);
            });
        });
        layout.appendChild(sidebar);

        // 右栏：双模无损编辑器
        const pane = document.createElement('section');
        pane.className = 'wc-wiki-editor-pane';

        if (!selectedRelPath || !(selectedRelPath in files)) {
            pane.innerHTML = '<div class="wc-muted">请从左侧选择一个词条，或点击右上角“新建词条”。</div>';
            layout.appendChild(pane);
            rootWrap.appendChild(layout);
            container.replaceChildren(rootWrap);
            ensureProfileSubscription(container, currentVaultId);
            updateProfileStatusSlot(container, currentVaultId);
            return;
        }

        const rawContent = files[selectedRelPath];
        const isRawFile = selectedRelPath.startsWith('raw/');
        const parsed = isRawFile ? null : parsePageMarkdown(rawContent, { title: normalizePageId(selectedRelPath) });
        const pageLocked = parsed ? isPageLocked(parsed) : true;
        const isCharPage = Boolean(parsed && parsed.frontmatter.category === 'character' && !selectedRelPath.endsWith('-archive.md'));
        const pageMeta = !isRawFile && main ? main.getPage(normalizePageId(selectedRelPath)) : null;
        const curPageTitle = parsed ? (parsed.frontmatter.title || selectedRelPath) : selectedRelPath;
        let profileListMode = 'blacklist';
        let charInProfileList = false;
        let charSkippedByProfileList = false;
        if (isCharPage) {
            let lists = { mode: 'blacklist', blacklist: [], whitelist: [] };
            try {
                const loaded = await readProfileListsFromApp(app);
                if (mySeq !== renderSeq) return;
                if (loaded && typeof loaded === 'object') lists = loaded;
            } catch { /* fallback default blacklist */ }
            profileListMode = lists.mode === 'whitelist' ? 'whitelist' : 'blacklist';
            const activeNames = profileListMode === 'whitelist' ? (lists.whitelist || []) : (lists.blacklist || []);
            const charNorm = normalizePageId(curPageTitle);
            charInProfileList = activeNames.some((n) => String(n || '').trim() === curPageTitle || (charNorm && normalizePageId(n) === charNorm));
            charSkippedByProfileList = profileListMode === 'whitelist' ? !charInProfileList : charInProfileList;
        }
        const profileListToggleLabel = profileListMode === 'whitelist'
            ? (charInProfileList ? '已在白名单' : '加入白名单')
            : (charInProfileList ? '已跳过画像刷新' : '跳过画像刷新');

        // 窄屏吸顶返回导航栏 + 桌面端双链返回条
        const detailNav = document.createElement('div');
        detailNav.className = navHistory.length > 0 ? 'wc-wiki-detail-nav wc-wiki-detail-nav-always' : 'wc-wiki-detail-nav wc-mobile-only';
        detailNav.innerHTML = `
            <div class="wc-row-nowrap" style="gap:6px;min-width:0;flex:1 1 auto;">
                <button type="button" class="wc-btn wc-btn-sm wc-mobile-only" id="wc-back-to-dir">← 返回目录 (${listItems.length})</button>
                ${navHistory.length > 0 ? '<button type="button" class="wc-btn wc-btn-sm" id="wc-nav-back-prev">↩ 返回上一词条</button>' : ''}
                <span class="wc-wiki-nav-title">${esc(curPageTitle)}</span>
            </div>
            <div class="wc-row-nowrap" style="gap:4px;flex-shrink:0;">
                <button type="button" class="wc-btn wc-btn-sm" id="wc-nav-prev-item" ${prevItem ? '' : 'disabled'} aria-label="上一条词条">‹</button>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-nav-next-item" ${nextItem ? '' : 'disabled'} aria-label="下一条词条">›</button>
            </div>
        `;
        detailNav.querySelector('#wc-back-to-dir')?.addEventListener('click', () => backToList(container));
        detailNav.querySelector('#wc-nav-back-prev')?.addEventListener('click', () => {
            const prev = navHistory.pop();
            if (prev && prev in files) {
                selectedRelPath = prev;
                renderWikiEditor(container);
            }
        });
        detailNav.querySelector('#wc-nav-prev-item')?.addEventListener('click', () => {
            if (prevItem) openDetailPage(container, prevItem.relPath);
        });
        detailNav.querySelector('#wc-nav-next-item')?.addEventListener('click', () => {
            if (nextItem) openDetailPage(container, nextItem.relPath);
        });
        pane.appendChild(detailNav);

        // 顶部操作栏
        const toolbar = document.createElement('div');
        toolbar.className = 'wc-section-head';
        toolbar.innerHTML = `
            <div class="wc-grow">
                <h3 class="wc-section-title" style="font-size:16px;">${esc(parsed ? (parsed.frontmatter.title || selectedRelPath) : selectedRelPath)}</h3>
                <div class="wc-muted wc-mono" style="font-size:12px;">${esc(selectedRelPath)}</div>
            </div>
            <div class="wc-row">
                ${!isRawFile ? `
                    <div class="wc-segmented" role="group" aria-label="编辑模式">
                        <button type="button" class="wc-seg-btn" data-edmode="card" aria-pressed="${editorMode === 'card'}">卡片表单</button>
                        <button type="button" class="wc-seg-btn" data-edmode="source" aria-pressed="${editorMode === 'source'}">源码</button>
                        <button type="button" class="wc-seg-btn" data-edmode="preview" aria-pressed="${editorMode === 'preview'}">预览</button>
                    </div>
                    ${isCharPage ? `
                        <button type="button" class="wc-btn wc-btn-sm ${charInProfileList ? 'wc-btn-primary' : ''}" id="wc-profile-list-toggle-btn" aria-pressed="${charInProfileList}">${esc(profileListToggleLabel)}</button>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-synth-one-btn" ${pageLocked ? 'disabled' : ''}>刷新此人画像</button>
                    ` : ''}
                    <button type="button" class="wc-btn wc-btn-sm ${pageLocked ? 'wc-btn-primary' : ''}" id="wc-page-lock-btn" aria-pressed="${pageLocked}">
                        ${pageLocked ? LOCK_SVG : UNLOCK_SVG}
                        <span>${pageLocked ? '整页已锁' : '锁定整页'}</span>
                    </button>
                ` : '<span class="wc-tag">只读原始溯源</span> <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" id="wc-delete-raw-btn">删除此存档</button>'}
            </div>
        `;

        if (!isRawFile) {
            toolbar.querySelectorAll('[data-edmode]').forEach((b) => {
                b.addEventListener('click', () => {
                    editorMode = b.dataset.edmode;
                    renderWikiEditor(container);
                });
            });
            const profileListToggleBtn = toolbar.querySelector('#wc-profile-list-toggle-btn');
            if (profileListToggleBtn) {
                profileListToggleBtn.addEventListener('click', async () => {
                    const who = parsed?.frontmatter?.title || selectedRelPath;
                    profileListToggleBtn.disabled = true;
                    try {
                        const res = await toggleCharacterProfileListState(app, who);
                        if (res?.mode === 'whitelist') {
                            showToast(res.inList ? `已将「${who}」加入白名单` : `已将「${who}」移出白名单`, 'ok');
                        } else {
                            showToast(res?.inList ? `已将「${who}」设为跳过画像刷新` : `已恢复「${who}」参与画像刷新`, 'ok');
                        }
                        renderWikiEditor(container);
                    } catch (err) {
                        showToast(`更新名单失败：${err?.message || err}`, 'danger');
                        profileListToggleBtn.disabled = false;
                    }
                });
            }
            const synthOneBtn = toolbar.querySelector('#wc-synth-one-btn');
            if (synthOneBtn) {
                synthOneBtn.addEventListener('click', async () => {
                    const who = parsed?.frontmatter?.title || selectedRelPath;
                    if (charSkippedByProfileList) {
                        showToast(profileListMode === 'whitelist'
                            ? `「${who}」不在白名单中，请先点击「加入白名单」`
                            : `「${who}」已设为跳过画像刷新，请先解除跳过`, 'warn');
                        return;
                    }
                    if (!window.confirm(`根据全量已知事实与双向关系，重新综合刷新「${who}」的「核心设定 / 当前状态 / 人际关系 / 未兑现约定」？\n\n原始事实一条不删，可随时在时光机回滚。`)) return;
                    synthOneBtn.disabled = true;
                    synthOneBtn.textContent = '刷新中…';
                    try {
                        const result = await runTrackedProfileRefresh(app, { relPaths: [selectedRelPath], requestedCount: 1 });
                        showToast(describeProfileResult(result, 1));
                        renderWikiEditor(container);
                    } catch (err) {
                        showToast(`刷新失败：${err?.message || err}`, 'warn');
                        synthOneBtn.disabled = false;
                        synthOneBtn.textContent = '刷新此人画像';
                    }
                });
            }
            toolbar.querySelector('#wc-page-lock-btn').addEventListener('click', async () => {
                setPageLocked(parsed, !pageLocked);
                const nextFiles = { ...files, [pagePath]: serializePageMarkdown(parsed) };
                if (!await saveManualEdit(nextFiles, `${!pageLocked ? '锁定' : '解锁'}整页：${parsed.frontmatter.title}`)) return;
                showToast(!pageLocked ? '已锁定整页（AI 将跳过任何改写）' : '已解除整页锁定');
                renderWikiEditor(container);
            });
        }
        pane.appendChild(toolbar);

        // 原始文件直接展示只读全文
        const delRawBtn = toolbar.querySelector('#wc-delete-raw-btn');
        if (delRawBtn) {
            delRawBtn.addEventListener('click', async () => {
                if (!window.confirm(`确认删除原始存档「${selectedRelPath}」？\n重复切分产生的多余切片可在此清理；已抽取入库的事实不会因此消失。删除是一笔提交，可在时光机回滚。`)) return;
                const nextFiles = { ...files };
                delete nextFiles[pagePath];
                if (!await saveManualEdit(nextFiles, `删除原始存档：${selectedRelPath}`)) return;
                selectedRelPath = '';
                showToast('已删除原始存档');
                renderWikiEditor(container);
            });
        }

        if (isRawFile) {
            const rawBox = document.createElement('div');
            rawBox.className = 'wc-preview-box wc-mono';
            rawBox.style.whiteSpace = 'pre-wrap';
            rawBox.textContent = rawContent;
            pane.appendChild(rawBox);
            layout.appendChild(pane);
            rootWrap.appendChild(layout);
            container.replaceChildren(rootWrap);
            ensureProfileSubscription(container, currentVaultId);
            updateProfileStatusSlot(container, currentVaultId);
            return;
        }

        // 模式 A：卡片表单模式（手机默认）
        if (editorMode === 'card') {
            const fm = parsed.frontmatter;
            const isCharPage = fm.category === 'character';
            const metaBlock = document.createElement('div');
            metaBlock.className = 'wc-wiki-meta-block';
            metaBlock.innerHTML = `
                <label class="wc-field">
                    <span class="wc-label">摘要</span>
                    <textarea class="wc-textarea wc-textarea-auto" id="wc-card-summary" rows="2" placeholder="一句话概括该词条的核心定位">${esc(fm.summary || '')}</textarea>
                </label>
                <div class="${isCharPage ? 'wc-grid-2' : ''}" style="margin-top:10px;">
                    <label class="wc-field">
                        <span class="wc-label">角色状态</span>
                        <select class="wc-select" id="wc-card-status">
                            <option value="" ${!fm.status ? 'selected' : ''}>无（非角色）</option>
                            <option value="alive" ${fm.status === 'alive' ? 'selected' : ''}>alive（存活）</option>
                            <option value="dead" ${fm.status === 'dead' ? 'selected' : ''}>dead（已死亡）</option>
                            <option value="missing" ${fm.status === 'missing' ? 'selected' : ''}>missing（失踪）</option>
                            <option value="sealed" ${fm.status === 'sealed' ? 'selected' : ''}>sealed（封印）</option>
                        </select>
                    </label>
                    ${isCharPage ? `
                        <label class="wc-field">
                            <span class="wc-label">人物重要度（决定注入预算）</span>
                            <select class="wc-select" id="wc-card-tier">
                                <option value="core" ${fm.tier === 'core' ? 'selected' : ''}>核心人物（高预算）</option>
                                <option value="major" ${!fm.tier || fm.tier === 'major' ? 'selected' : ''}>主要角色（中预算）</option>
                                <option value="minor" ${fm.tier === 'minor' ? 'selected' : ''}>次要配角（低预算）</option>
                            </select>
                        </label>
                    ` : ''}
                </div>
            `;
            const summaryTa = metaBlock.querySelector('#wc-card-summary');
            const autoResizeSummary = () => {
                if (!summaryTa) return;
                summaryTa.style.height = 'auto';
                summaryTa.style.height = `${Math.max(58, summaryTa.scrollHeight + 2)}px`;
            };
            summaryTa?.addEventListener('input', autoResizeSummary);
            requestAnimationFrame(autoResizeSummary);
            pane.appendChild(metaBlock);

            // 别名标签增删
            const aliasBlock = document.createElement('div');
            aliasBlock.className = 'wc-field';
            aliasBlock.innerHTML = `
                <span class="wc-label">别名列表（BM25 高权检索）</span>
                <div class="wc-row">
                    <div class="wc-chip-bar wc-grow" id="wc-alias-chips">
                        ${(fm.aliases || []).map((a, idx) => `
                            <span class="wc-tag">${esc(a)} <button type="button" class="wc-btn-ghost" style="border:none;cursor:pointer;padding:0 3px;color:inherit;" data-del-alias="${idx}" aria-label="删除别名 ${esc(a)}">×</button></span>
                        `).join('') || '<span class="wc-muted">无别名</span>'}
                    </div>
                    <input class="wc-input" id="wc-new-alias" placeholder="新增别名" style="max-width:160px;" />
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-add-alias-btn">添加</button>
                </div>
            `;
            aliasBlock.querySelectorAll('[data-del-alias]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    fm.aliases.splice(Number(btn.dataset.delAlias), 1);
                    const nextFiles = { ...files, [pagePath]: serializePageMarkdown(parsed) };
                    saveManualEdit(nextFiles, `删除别名：${fm.title}`).then(saved => saved && renderWikiEditor(container));
                });
            });
            aliasBlock.querySelector('#wc-add-alias-btn').addEventListener('click', async () => {
                const val = aliasBlock.querySelector('#wc-new-alias').value.trim();
                if (!val) return;
                if (!fm.aliases.includes(val)) fm.aliases.push(val);
                const nextFiles = { ...files, [pagePath]: serializePageMarkdown(parsed) };
                if (!await saveManualEdit(nextFiles, `添加别名 ${val} -> ${fm.title}`)) return;
                renderWikiEditor(container);
            });
            pane.appendChild(aliasBlock);

            // 保证人物页具备标准小节列表便于逐条编辑
            if (fm.category === 'character') {
                for (const h of CHARACTER_STANDARD_SECTIONS) ensureSection(parsed, h);
            }

            // 其他可转交角色清单（直接复用 WASM listPages 索引，避免全库重复解析 Markdown）
            const titleByRel = new Map(allWikiPages.map((pg) => [pg.rel_path, pg.title]));
            const otherChars = Object.keys(files)
                .filter((p) => p.startsWith('wiki/characters/') && !p.endsWith('-archive.md') && p !== selectedRelPath)
                .map((p) => ({ relPath: p, name: titleByRel.get(p) || normalizePageId(p) }));

            const FOLD_THRESHOLD = 18;
            const VISIBLE_RECENT = 15;

            for (const sec of parsed.sections) {
                const secDiv = document.createElement('div');
                secDiv.className = 'wc-section-block';
                const bullets = parseSectionBullets(sec.content);
                const isFactLike = sec.heading === '已知事实' || sec.heading === '认知边界' || sec.heading === '秘密';
                const secKey = `${selectedRelPath}::${sec.heading}`;
                const isLong = bullets.length > FOLD_THRESHOLD;
                const isExpanded = expandedSections.has(secKey);
                const startIdx = isLong && !isExpanded ? bullets.length - VISIBLE_RECENT : 0;
                const hiddenCount = startIdx;

                const isLoopSec = sec.heading === '未兑现约定' || sec.heading === '未回收伏笔';
                const currentHeadFloor = Math.max(Number(head?.compiledThrough || 0), Number(fm.updated_through || 0));
                const visibleRows = bullets.slice(startIdx).map((line, offset) => {
                    const i = startIdx + offset;
                    const info = parseDisplayBullet(line);
                    const stallFloors = (isLoopSec && info.floorNum && currentHeadFloor > info.floorNum && !/\[置顶\]|\[休眠\]/.test(line))
                        ? (currentHeadFloor - info.floorNum)
                        : 0;
                    return { line, i, info, stallFloors, isStalled: stallFloors >= 80 };
                });
                if (isLoopSec) {
                    visibleRows.sort((a, b) => (Number(b.isStalled) - Number(a.isStalled)) || (b.stallFloors - a.stallFloors) || (a.i - b.i));
                }

                secDiv.innerHTML = `
                    <div class="wc-section-head">
                        <span class="wc-section-title">${esc(sec.heading)} (${bullets.length})</span>
                        <div class="wc-row">
                            <button type="button" class="wc-btn wc-btn-sm ${sec.locked ? 'wc-btn-primary' : ''}" data-sec-lock="${esc(sec.heading)}" aria-pressed="${sec.locked}">
                                ${sec.locked ? LOCK_SVG : UNLOCK_SVG}
                                <span>${sec.locked ? '已锁定' : '锁定小节'}</span>
                            </button>
                            <button type="button" class="wc-btn wc-btn-sm" data-sec-add="${esc(sec.heading)}">添加条目</button>
                        </div>
                    </div>
                    ${isLong ? `
                        <div class="wc-row" style="margin:4px 0 6px;">
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-toggle-fold>
                                ${isExpanded ? `收起更早的 ${bullets.length - VISIBLE_RECENT} 条（仅看最近 ${VISIBLE_RECENT} 条）` : `展开更早的 ${hiddenCount} 条历史记录`}
                            </button>
                        </div>
                    ` : ''}
                    <div class="wc-list">
                        ${visibleRows.map(({ line, i, info, stallFloors, isStalled }) => {
                            return `
                                <div class="wc-fact-item" data-open-detail="${i}" role="button" tabindex="0">
                                    <div class="wc-fact-body">
                                        <div class="wc-fact-clamp">${esc(info.cleanText || line)}</div>
                                        ${(info.floorNum || isStalled) ? `
                                            <div class="wc-fact-meta">
                                                ${isStalled ? `<span class="wc-tag wc-tag-warn">已挂起 ${stallFloors} 楼 · 疑似过期</span>` : ''}
                                                ${info.floorNum ? `<button type="button" class="wc-floor-link" data-quick-floor="${info.floorNum}">F${info.floorNum}</button>` : ''}
                                            </div>
                                        ` : ''}
                                    </div>
                                    <span class="wc-fact-chevron">详情 ›</span>
                                </div>
                            `;
                        }).join('') || '<div class="wc-muted" style="padding:6px 0;">空</div>'}
                    </div>
                `;

                secDiv.querySelector('[data-toggle-fold]')?.addEventListener('click', () => {
                    if (expandedSections.has(secKey)) expandedSections.delete(secKey);
                    else expandedSections.add(secKey);
                    renderWikiEditor(container);
                });

                secDiv.querySelector('[data-sec-lock]').addEventListener('click', async () => {
                    setSectionLocked(parsed, sec.heading, !sec.locked);
                    const nextFiles = { ...files, [pagePath]: serializePageMarkdown(parsed) };
                    if (!await saveManualEdit(nextFiles, `${sec.locked ? '锁定' : '解锁'}小节：${fm.title}##${sec.heading}`)) return;
                    showToast(sec.locked ? `已锁定小节「${sec.heading}」` : `已解锁小节「${sec.heading}」`);
                    renderWikiEditor(container);
                });

                secDiv.querySelector('[data-sec-add]').addEventListener('click', async () => {
                    const text = window.prompt(`向【${sec.heading}】添加一条记录：`);
                    if (!text || !text.trim()) return;
                    bullets.push(text.trim());
                    sec.content = formatSectionBullets(bullets);
                    const nextFiles = { ...files, [pagePath]: serializePageMarkdown(parsed) };
                    if (!await saveManualEdit(nextFiles, `编辑小节：${fm.title}##${sec.heading}`)) return;
                    renderWikiEditor(container);
                });

                secDiv.querySelectorAll('[data-quick-floor]').forEach((btn) => {
                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openFloorPopover(Number(btn.dataset.quickFloor));
                    });
                });

                secDiv.querySelectorAll('[data-open-detail]').forEach((row) => {
                    const trigger = () => {
                        openItemDetailModal({
                            saveManualEdit, selectedRelPath: pagePath,
                            container,
                            files,
                            parsed,
                            sec,
                            bullets,
                            idx: Number(row.dataset.openDetail),
                            isFactLike,
                            otherChars,
                            onDone: () => renderWikiEditor(container)
                        });
                    };
                    row.addEventListener('click', trigger);
                    row.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            trigger();
                        }
                    });
                });

                pane.appendChild(secDiv);
            }

            const metaDrafts = [...metaBlock.querySelectorAll('textarea, select')].map(field =>
                drafts.bind(field, draftKey + field.id));
            const saveBar = document.createElement('div');
            saveBar.className = 'wc-row';
            saveBar.innerHTML = `
                <button type="button" class="wc-btn wc-btn-primary" id="wc-card-save-meta">保存摘要与状态</button>
                <button type="button" class="wc-btn" id="wc-rename-page-btn">重命名并修全库双链</button>
                <button type="button" class="wc-btn" id="wc-merge-page-btn">合并至其他词条</button>
                <button type="button" class="wc-btn wc-btn-danger" id="wc-delete-page-btn">删除词条</button>
            `;
            saveBar.querySelector('#wc-card-save-meta').addEventListener('click', async () => {
                if (!metaDrafts.every(d => d.canSave())) return;
                fm.summary = metaBlock.querySelector('#wc-card-summary').value.replace(/\r?\n+/g, ' ').trim();
                fm.status = metaBlock.querySelector('#wc-card-status').value;
                const tierSel = metaBlock.querySelector('#wc-card-tier');
                if (tierSel) fm.tier = tierSel.value;
                if (!await saveManualEdit({ ...files, [pagePath]: serializePageMarkdown(parsed) }, `更新词条元数据：${fm.title}`)) return;
                metaDrafts.forEach(d => d.clear());
                showToast('已保存并生成快照', 'ok');
                renderWikiEditor(container);
            });
            saveBar.querySelector('#wc-rename-page-btn').addEventListener('click', async () => {
                const oldTitle = fm.title;
                const newTitle = window.prompt('输入新正名（将自动级联替换全库 [[双链]] 与待办归属）：', oldTitle);
                if (!newTitle || !newTitle.trim() || newTitle.trim() === oldTitle) return;
                try {
                    const renamed = renameEntityPage(files, {
                        sourceRelPath: pagePath,
                        newTitle: newTitle.trim()
                    });
                    if (!await saveManualEdit(renamed.nextFiles, `重命名词条：${renamed.oldTitle} → ${renamed.newTitle}`)) return;
                    selectedRelPath = renamed.newRelPath;
                    showToast(`已重命名并修复全库双链`);
                    renderWikiEditor(container);
                } catch (err) {
                    showToast(err?.message || '重命名失败', 'danger');
                }
            });
            saveBar.querySelector('#wc-merge-page-btn').addEventListener('click', async () => {
                const targetTitle = window.prompt('输入要并入的目标词条正名（当前词条事实、归档与别名将无损合并至目标页，并自动修复全库双链）：');
                if (!targetTitle || !targetTitle.trim()) return;
                const targetMeta = main?.getPage(targetTitle.trim());
                if (!targetMeta?.found || !files[targetMeta.rel_path] || targetMeta.rel_path === selectedRelPath) {
                    showToast('未找到有效的目标词条', 'danger');
                    return;
                }
                try {
                    const merged = mergeEntityPages(files, {
                        sourceRelPath: pagePath,
                        targetRelPath: targetMeta.rel_path
                    });
                    if (!await saveManualEdit(merged.nextFiles, `合并词条：${merged.srcTitle} → ${merged.dstTitle}`)) return;
                    if (merged.srcTitle && merged.dstTitle && merged.srcTitle !== merged.dstTitle) {
                        await app.settingsStore.update((d) => {
                            const list = Array.isArray(d.prompts.canonicalAliases) ? d.prompts.canonicalAliases : [];
                            if (!list.some((x) => x.alias === merged.srcTitle)) {
                                list.push({ alias: merged.srcTitle, canonical: merged.dstTitle });
                            }
                            d.prompts.canonicalAliases = list;
                            return d;
                        });
                    }
                    selectedRelPath = targetMeta.rel_path;
                    showToast(`已并入「${merged.dstTitle}」（修复 ${merged.rewrittenLinks} 处双链）`, 'ok');
                    renderWikiEditor(container);
                } catch (err) {
                    showToast(err?.message || '合并失败', 'danger');
                }
            });
            saveBar.querySelector('#wc-delete-page-btn').addEventListener('click', async () => {
                if (!window.confirm(`确认删除词条「${fm.title}」？（可在时光机回滚恢复）`)) return;
                const nextFiles = { ...files };
                delete nextFiles[pagePath];
                if (!await saveManualEdit(nextFiles, `删除词条：${fm.title}`)) return;
                selectedRelPath = '';
                mobileView = 'list';
                showToast('已删除词条');
                renderWikiEditor(container);
            });
            pane.appendChild(saveBar);
        } else if (editorMode === 'source') {
            // 模式 B：Markdown 源码编辑
            const ta = document.createElement('textarea');
            ta.className = 'wc-textarea wc-textarea-mono';
            ta.style.minHeight = '360px';
            ta.value = rawContent;
            const sourceDraft = drafts.bind(ta, draftKey + 'source');

            const actions = document.createElement('div');
            actions.className = 'wc-row';
            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'wc-btn wc-btn-primary';
            saveBtn.textContent = '保存源码并生成快照';
            saveBtn.addEventListener('click', async () => {
                if (!sourceDraft.canSave()) return;
                if (!await saveManualEdit({ ...files, [pagePath]: ta.value }, `源码编辑：${pagePath}`)) return;
                sourceDraft.clear();
                showToast('源码已保存');
                renderWikiEditor(container);
            });
            actions.appendChild(saveBtn);
            pane.append(ta, actions);
        } else {
            // 模式 C：预览模式（支持 [[词条]] 页内跳转 + #F0540 原楼层浮窗 + 反向链接）
            const preview = document.createElement('div');
            preview.className = 'wc-preview-box';
            preview.innerHTML = renderPreviewHtml(rawContent);
            preview.querySelectorAll('[data-jump-page]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const target = btn.dataset.jumpPage;
                    const targetMeta = main?.getPage(target);
                    if (targetMeta?.found && files[targetMeta.rel_path]) {
                        openDetailPage(container, targetMeta.rel_path, { pushHistory: true });
                    } else {
                        showToast(`词条「${target}」尚未建立`);
                    }
                });
            });
            preview.querySelectorAll('[data-floor-num]').forEach((btn) => {
                btn.addEventListener('click', () => openFloorPopover(Number(btn.dataset.floorNum)));
            });
            pane.appendChild(preview);
        }

        // 底部反向链接区
        if (pageMeta?.found) {
            const backlinks = pageMeta.in_links || [];
            const blDiv = document.createElement('div');
            blDiv.className = 'wc-section-block';
            blDiv.innerHTML = `
                <span class="wc-section-title">反向链接（${backlinks.length}）</span>
                <div class="wc-chip-bar">
                    ${backlinks.map((pid) => `<button type="button" class="wc-wikilink" data-bl="${esc(pid)}">[[${esc(pid)}]]</button>`).join('') || '<span class="wc-muted">暂无页面引用此词条</span>'}
                </div>
            `;
            blDiv.querySelectorAll('[data-bl]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const m = main?.getPage(btn.dataset.bl);
                    if (m?.found && files[m.rel_path]) {
                        openDetailPage(container, m.rel_path, { pushHistory: true });
                    }
                });
            });
            pane.appendChild(blDiv);
        }

        layout.appendChild(pane);
        rootWrap.appendChild(layout);
        container.replaceChildren(rootWrap);
        ensureProfileSubscription(container, currentVaultId);
        updateProfileStatusSlot(container, currentVaultId);

        if (restoreFocus && !hadSearchFocus && document.activeElement === document.body) {
            container.querySelector('#' + CSS.escape(restoreFocus))?.focus({ preventScroll: true });
        }
        // 异步重绘完成后再恢复搜索框焦点与光标位置，彻底防止手机端和桌面端输入时频繁失焦
        if (hadSearchFocus) {
            const refreshedSearch = container.querySelector('#wc-wiki-search');
            if (refreshedSearch) {
                refreshedSearch.focus({ preventScroll: true });
                const endPos = selEnd ?? searchQuery.length;
                const startPos = selStart ?? endPos;
                try { refreshedSearch.setSelectionRange(startPos, endPos); } catch { /* ignore */ }
            }
        }
    }

    return renderWikiEditor;
}
