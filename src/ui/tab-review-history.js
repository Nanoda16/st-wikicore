import { createLintReview, getCurrentLintReviews, lintIssueKey, loadLintReviews, removeLintReview } from '../agent/lint-review.js';
import { extractRawFloorRange } from '../agent/wiki-agent.js';
import { createDrafts } from './drafts.js';
// 页签 6：待审队列（红绿 Diff）、全库体检（wiki_lint + rp_lint + 小白X 冲突单）、版本时光机（<50ms 回滚）与 Obsidian .zip / 脱敏配置互通

import { buildLegacyConflictChecklist, detectLegacyXiaoBaiXData } from '../migrate/cold-start.js';
import { exportObsidianZipWithMeta, importObsidianZip, previewObsidianZipImport } from '../storage/obsidian-zip.js';
import { runCombinedLint } from '../write-path/rp-lint.js';
import { normalizeConflictDetails, parseConflictMessage } from '../write-path/vault-transaction.js';
import {
    canShareFile,
    createKeptBlobUrl,
    esc,
    formatBytes,
    isLikelyMobileWebView,
    triggerAnchorDownload,
    triggerDataUrlDownload,
    triggerDownload
} from './dom-utils.js';
import { showToast } from './workspace-dialog.js';

function renderLineDiff(before, after) {
    const oldLines = String(before || '').split('\n');
    const newLines = String(after || '').split('\n');
    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    const rows = [];

    for (const l of oldLines) {
        if (!newSet.has(l) && l.trim() !== '') {
            rows.push(`<div class="wc-diff-line wc-diff-del">- ${esc(l)}</div>`);
        }
    }
    for (const l of newLines) {
        if (!oldSet.has(l) && l.trim() !== '') {
            rows.push(`<div class="wc-diff-line wc-diff-add">+ ${esc(l)}</div>`);
        }
    }
    return rows.join('') || '<div class="wc-diff-line wc-muted">（仅空白或顺序微调）</div>';
}

export function buildLintAgentPrompt(issues = [], { paged = false } = {}) {
    const picked = (Array.isArray(issues) ? issues : []).filter(Boolean);
    if (!picked.length) return '';
    const lines = [
        '请帮我逐条核查以下全库体检发现的问题，先用工具读取对应词条，必要时查对应楼层原文核实后再按当前权限修改：',
        '- 孤立词条或零入链：若核实确实无用或重复碎片，按权限删除；只有存在事实依据的关联才补双链。合理的孤立词条可核实为无需修改，不要为消除体检提示凭空补链。',
        '- 双链误写为词条名称不代表它是无用页：先核对实际词条与裸名同名页的事实、来源和别名，再使用百科的重命名/合并入口，未确认时记录待处理；不要仅凭名称删页。',
        '- 长期未更新或关系滞后：对照后续楼层原文核实最新关系；确有新证据才修改关系或更新时间，关系仍正确可记录无需修改，不要凭空改楼层。',
        '- 断链、死人复活或设定冲突：先查原文确认事实，再修正词条。',
        '',
        '待核查清单：'
    ];
    if (paged) {
        lines.push(`共 ${picked.length} 项，完整清单已绑定本次会话，请调用 list_lint_issues 分页读取，并逐条使用 record_lint_review 记下真实结论。`);
        return lines.join('\n');
    }
    picked.forEach((iss, i) => {
        const sev = iss.severity || 'WARNING';
        const code = iss.code || 'ISSUE';
        const page = iss.page_id || '未知词条';
        const detail = String(iss.detail || '').trim();
        lines.push(`${i + 1}. [${sev}][${code}] 词条「${page}」：${detail}`);
    });
    return lines.join('\n');
}

function resolveConflictItems(err, fallbackReview = null, liveItems = null) {
    if (Array.isArray(liveItems) && liveItems.length > 0) {
        return normalizeConflictDetails(liveItems);
    }
    if (Array.isArray(err?.conflicts) && err.conflicts.length > 0) {
        return normalizeConflictDetails(err.conflicts);
    }
    const parsed = parseConflictMessage(err?.message || String(err || ''));
    if (parsed.length > 0) return parsed;
    return [{
        path: fallbackReview?.batchId || '当前批次',
        section: '批次合入',
        reason: String(err?.message || err || '发生冲突'),
        code: 'conflict'
    }];
}

function renderConflictCardHtml(conflictEntry, availablePaths = new Set()) {
    const items = Array.isArray(conflictEntry?.items) ? conflictEntry.items : [];
    const listHtml = items.map((item) => {
        const canFocus = item.path && availablePaths.has(item.path);
        return `
            <div class="wc-conflict-item">
                <div class="wc-grow" style="min-width:0;">
                    <div class="wc-row" style="gap:6px;">
                        <span class="wc-mono" style="font-size:12.5px;font-weight:600;overflow-wrap:anywhere;">${esc(item.path)}</span>
                        <span class="wc-tag wc-tag-danger">${esc(item.section)}</span>
                    </div>
                    <div style="font-size:12.5px;margin-top:2px;line-height:1.45;">${esc(item.reason)}</div>
                </div>
                ${canFocus ? `<button type="button" class="wc-btn wc-btn-sm" data-focus-conflict-file="${esc(item.path)}">展开冲突文件微调</button>` : ''}
            </div>
        `;
    }).join('');
    return `
        <div class="wc-conflict-card" role="alert">
            <div class="wc-row" style="justify-content:space-between;align-items:flex-start;">
                <div class="wc-grow">
                    <strong>合并冲突，已停在此批次</strong>
                    <div class="wc-muted" style="font-size:12px;margin-top:2px;">未静默覆盖任何文件；当前批次及后续批次均已保留待审。</div>
                </div>
                <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-dismiss-conflict>收起提示</button>
            </div>
            <div class="wc-list" style="margin-top:6px;gap:6px;">${listHtml}</div>
        </div>
    `;
}

// 只处理点按时明确列入确认的批次，不追赶运行期间产生的新待审。
export async function approveReviewSequence(queue, reviews, sameVault = () => true, options = {}) {
    const applied = [];
    for (const review of reviews) {
        try {
            if (!sameVault()) throw new Error('聊天已切换');
            await queue.approveReview(review.id);
            applied.push(review.batchId);
        } catch (err) {
            let liveItems = null;
            if (!err?.conflicts?.length && typeof options?.inspectConflicts === 'function') {
                try {
                    liveItems = await options.inspectConflicts(review, err);
                } catch {
                    liveItems = null;
                }
            }
            const conflicts = resolveConflictItems(err, review, liveItems);
            return {
                applied,
                stopped: review.batchId,
                stoppedReviewId: review.id,
                error: String(err?.message || err),
                conflicts
            };
        }
    }
    return { applied, stopped: null, stoppedReviewId: null, error: '', conflicts: [] };
}

export function createReviewHistoryTab(app) {
    let lastLintReport = null;
    let lastLintMeta = { vaultId: null, commitId: null, checkedAt: 0 };
    let dismissedIssueKeys = new Set();
    let lastExportArtifact = null; // { filename, blob, url, byteLength, fileCount, wikiCount, rawCount }
    const drafts = createDrafts();
    let conflictState = { vaultId: null, byReviewId: new Map() };

    const issueKey = lintIssueKey;
    let showReviewed = false;

    let generation = 0;
    return async function renderReviewHistory(container) {
        const seq = ++generation;
        const settings = app.settingsStore.get();
        const revPolicy = settings.review.policy;
        const flags = settings.review.riskFlags;
        const qState = app.jobQueue?.getState?.() || { reviews: [] };
        const loadStatus = app.getChatLoadStatus?.() || null;
        const loadBlocked = Boolean(loadStatus?.blocked);

        let head = null;
        let history = [];
        let readError = '';
        if (app.vcs?.getHeadCommit) {
            try {
                head = await app.vcs.getHeadCommit();
                history = head && app.vcs.getHistory ? await app.vcs.getHistory(head.commitId, 40) : [];
            } catch (err) {
                readError = String(err?.message || err);
            }
        }

        // 切换聊天记忆库后自动清空旧聊天的体检报告、忽略列表与冲突提示
        if (seq !== generation) return;
        const curVaultId = head?.vaultId || app.vcs?.activeVaultId || null;
        if (lastLintMeta.vaultId && curVaultId && lastLintMeta.vaultId !== curVaultId) {
            lastLintReport = null;
            lastLintMeta = { vaultId: null, commitId: null, checkedAt: 0 };
            dismissedIssueKeys = new Set();
            showReviewed = false;
        }
        if (conflictState.vaultId && curVaultId && conflictState.vaultId !== curVaultId) {
            conflictState = { vaultId: curVaultId, byReviewId: new Map() };
        } else if (!conflictState.vaultId && curVaultId) {
            conflictState.vaultId = curVaultId;
        }
        const liveReviewIds = new Set((qState.reviews || []).map((r) => r.id));
        for (const rid of [...conflictState.byReviewId.keys()]) {
            if (!liveReviewIds.has(rid)) conflictState.byReviewId.delete(rid);
        }

        container.innerHTML = '';

        if (loadBlocked || readError) {
            const protectNote = document.createElement('div');
            protectNote.className = 'wc-callout wc-callout-warn';
            protectNote.style.marginBottom = '10px';
            protectNote.style.fontSize = '12.5px';
            protectNote.style.lineHeight = '1.5';
            protectNote.textContent = loadBlocked
                ? '当前处于加载保护态，已暂停待审合入、体检与版本回滚等写入操作。下方完整备份导出、导入与配置恢复区仍可直接使用。'
                : `读取当前记忆库版本历史失败：${readError}。下方备份导出、导入与配置恢复区仍可直接使用。`;
            container.appendChild(protectNote);
        }

        // 1. 审核拦截风控策略
        const policySec = document.createElement('section');
        policySec.className = 'wc-section';
        policySec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">审核拦截风控策略</h3>
            </div>
            <div class="wc-segmented" role="group" aria-label="审核策略">
                <button type="button" class="wc-seg-btn" data-rpol="auto" aria-pressed="${revPolicy === 'auto'}">全自动静默入库</button>
                <button type="button" class="wc-seg-btn" data-rpol="risk" aria-pressed="${revPolicy === 'risk'}">仅拦截高风险变更</button>
                <button type="button" class="wc-seg-btn" data-rpol="always" aria-pressed="${revPolicy === 'always'}">每批均需人工审批</button>
            </div>
            ${revPolicy === 'risk' ? `
                <div class="wc-row">
                    <label class="wc-check-row"><input type="checkbox" data-rflag="deathOrMissing" ${flags.deathOrMissing ? 'checked' : ''} /><span>死亡/失踪</span></label>
                    <label class="wc-check-row"><input type="checkbox" data-rflag="secretChanged" ${flags.secretChanged ? 'checked' : ''} /><span>核心秘密变更</span></label>
                    <label class="wc-check-row"><input type="checkbox" data-rflag="relationFlip" ${flags.relationFlip ? 'checked' : ''} /><span>关系敌友反转</span></label>
                    <label class="wc-check-row"><input type="checkbox" data-rflag="shrinkOver30" ${flags.shrinkOver30 ? 'checked' : ''} /><span>单页缩水 >30%</span></label>
                    <label class="wc-check-row"><input type="checkbox" data-rflag="conflictAlert" ${flags.conflictAlert ? 'checked' : ''} /><span>设定冲突告警</span></label>
                </div>
            ` : ''}
        `;
        policySec.querySelectorAll('[data-rpol]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('review.policy', b.dataset.rpol);
                renderReviewHistory(container);
            });
        });
        policySec.querySelectorAll('[data-rflag]').forEach((cb) => {
            cb.addEventListener('change', (e) => {
                app.settingsStore.setPath(`review.riskFlags.${cb.dataset.rflag}`, e.target.checked);
            });
        });
        container.appendChild(policySec);

        // 2. 红绿 Diff 待审列表
        const revSec = document.createElement('section');
        revSec.className = 'wc-section';
        revSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">待审变更队列（${qState.reviews.length}）</h3>
            </div>
            ${qState.reviews.length === 0 ? '<div class="wc-muted">当前没有待审批的高风险变更。</div>' : ''}
        `;

        // 按楼层从早到晚展示：审批有强制顺序（见 approveReview），界面顺序必须与之一致，
        // 不能再用队列的 unshift 倒序诱导用户先批晚批次
        const sortedReviews = [...qState.reviews].sort((a, b) => Number(a.floorRange?.[0] ?? 0) - Number(b.floorRange?.[0] ?? 0));
        const vault = app.vcs?.activeVaultId;
        const localReviews = sortedReviews.filter(r => vault && r.vaultId === vault);
        const overlaps = rev => sortedReviews.some(other => other !== rev &&
            other.floorRange?.[0] <= rev.floorRange?.[1] && other.floorRange?.[1] >= rev.floorRange?.[0]);
        const covered = rev => rev.floorRange?.[0] <= (head?.compiledThrough || 0);
        let scrollToReviewId = '';
        if (localReviews.length > 1) {
            const btn = document.createElement('button');
            btn.type = 'button'; btn.className = 'wc-btn wc-btn-sm';
            btn.textContent = '按顺序批量审批（遇冲突停止）';
            btn.disabled = loadBlocked;
            btn.onclick = async () => {
                if (app.getChatLoadStatus?.()?.blocked) {
                    showToast('当前处于加载保护态，暂不可审批'); return;
                }
                if (revSec.querySelector('.wc-diff-pick:not(:checked)') ||
                    [...revSec.querySelectorAll('.wc-diff-edit')].some(e => e.value !== e.defaultValue)) {
                    showToast('请先逐批合入或撤销已勾选/微调的修改'); return;
                }
                if (localReviews.some(r => overlaps(r) || covered(r))) {
                    showToast('有区间重叠或已编译的批次，请逐批检查后合入', 'warn');
                    return;
                }
                if (!window.confirm('按楼层顺序审批当前库的 ' + localReviews.length + ' 个完整批次？遇冲突保留该批及后续批次，不强制覆盖。')) return;
                btn.disabled = true;
                const result = await approveReviewSequence(
                    app.jobQueue,
                    localReviews,
                    () => app.vcs?.activeVaultId === vault
                );
                if (result.stopped && result.stoppedReviewId) {
                    conflictState.byReviewId.set(result.stoppedReviewId, {
                        batchId: result.stopped,
                        message: result.error,
                        items: result.conflicts || []
                    });
                    scrollToReviewId = result.stoppedReviewId;
                }
                for (const review of localReviews.slice(0, result.applied.length)) {
                    conflictState.byReviewId.delete(review.id);
                }
                app.syncStatus();
                showToast(
                    result.error
                        ? `已合入 ${result.applied.length} 批，已停在 ${result.stopped}，请在卡片顶部查看冲突详情`
                        : `已合入 ${result.applied.length} 批`
                );
                await renderReviewHistory(container);
                if (scrollToReviewId) {
                    const target = [...container.querySelectorAll('[data-review-id]')].find((el) => el.dataset.reviewId === scrollToReviewId);
                    target?.querySelector('.wc-conflict-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                }
            };
            revSec.appendChild(btn);
        }
        for (const rev of sortedReviews) {
            const box = document.createElement('div');
            box.className = 'wc-section-block';
            box.dataset.reviewId = rev.id;
            const availablePaths = new Set((rev.fileDiffs || []).map((d) => d.relPath).filter(Boolean));
            const reasonsHtml = (rev.reasons || []).length > 0
                ? `<div class="wc-review-reasons">${(rev.reasons || []).map((r) => `<div class="wc-review-reason">${esc(r)}</div>`).join('')}</div>`
                : '';
            box.innerHTML = `
                <div class="wc-section-head">
                    <div class="wc-review-head-meta">
                        <strong class="wc-mono">${esc(rev.batchId)}</strong>
                        ${reasonsHtml}
                    </div>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" data-approve="${esc(rev.id)}" ${loadBlocked ? 'disabled' : ''}>合入已勾选变更</button>
                        <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" data-reject="${esc(rev.id)}" ${loadBlocked ? 'disabled' : ''}>驳回整批</button>
                    </div>
                </div>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-sm" data-expand-diffs>展开 ${(rev.fileDiffs || []).length} 个文件变更（默认折叠，避免待审一多就卡死）</button>
                </div>
                <div class="wc-list" data-diff-list hidden></div>
            `;

            // 懒渲染：Diff 与全文编辑框只在用户展开这一条待审或点击定位冲突文件时才生成 DOM。
            // 以前一次性渲染全部待审的全部文件全文，囤十几条就能把手机页面拖死。
            const draftKey = (path, type) => JSON.stringify([curVaultId, rev.id, path, type]);
            const edits = [];
            let diffsRendered = false;
            const expandBtn = box.querySelector('[data-expand-diffs]');
            const ensureDiffsExpanded = () => {
                const list = box.querySelector('[data-diff-list]');
                if (!diffsRendered) {
                    diffsRendered = true;
                    list.innerHTML = (rev.fileDiffs || []).map((d, idx) => `
                        <div class="wc-section-block" data-diff-row="${esc(d.relPath)}" style="border-top:none;padding-top:8px;">
                            <div class="wc-row">
                                <label class="wc-check-row" style="min-height:34px;">
                                    <input type="checkbox" class="wc-diff-pick" data-rel="${esc(d.relPath)}" checked />
                                    <span class="wc-mono" style="font-size:13px;">${esc(d.relPath)}</span>
                                    <span class="wc-tag">${esc(d.status)}</span>
                                </label>
                                <button type="button" class="wc-btn wc-btn-sm" data-toggle-edit="${idx}">行内微调</button>
                            </div>
                            <div class="wc-diff-view">${renderLineDiff(d.before, d.after)}</div>
                            <textarea class="wc-textarea wc-textarea-mono wc-diff-edit" data-rel="${esc(d.relPath)}" hidden style="min-height:130px;">${esc(d.after)}</textarea>
                        </div>
                    `).join('');
                    for (const field of list.querySelectorAll('.wc-diff-edit, .wc-diff-pick')) {
                        const edit = drafts.bind(field, draftKey(field.dataset.rel, field.type));
                        edits.push(edit);
                        if (edit.restored) field.hidden = false;
                    }
                    list.querySelectorAll('[data-toggle-edit]').forEach((btn) => {
                        btn.addEventListener('click', () => {
                            const idx = Number(btn.dataset.toggleEdit);
                            const ta = list.querySelectorAll('.wc-diff-edit')[idx];
                            if (ta) ta.hidden = !ta.hidden;
                        });
                    });
                }
                list.hidden = false;
                if (expandBtn) expandBtn.textContent = '收起文件变更';
                return list;
            };

            if ([...availablePaths].some(path => drafts.has(draftKey(path, 'textarea')) ||
                drafts.has(draftKey(path, 'checkbox')))) ensureDiffsExpanded();

            const mountConflictCard = (conflictEntry) => {
                box.querySelector('.wc-conflict-card')?.remove();
                if (!conflictEntry || !conflictEntry.items?.length) return;
                const holder = document.createElement('div');
                holder.innerHTML = renderConflictCardHtml(conflictEntry, availablePaths);
                const card = holder.firstElementChild;
                if (!card) return;
                card.querySelector('[data-dismiss-conflict]')?.addEventListener('click', () => {
                    conflictState.byReviewId.delete(rev.id);
                    card.remove();
                });
                card.querySelectorAll('[data-focus-conflict-file]').forEach((focusBtn) => {
                    focusBtn.addEventListener('click', () => {
                        const targetPath = focusBtn.dataset.focusConflictFile;
                        const list = ensureDiffsExpanded();
                        const editor = [...list.querySelectorAll('.wc-diff-edit')].find((el) => el.dataset.rel === targetPath);
                        if (editor) {
                            editor.hidden = false;
                            editor.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                            editor.focus?.();
                        } else {
                            const row = [...list.querySelectorAll('[data-diff-row]')].find((el) => el.dataset.diffRow === targetPath);
                            row?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                        }
                    });
                });
                box.insertBefore(card, box.firstChild);
            };

            const existingConflict = conflictState.byReviewId.get(rev.id);
            if (existingConflict) {
                mountConflictCard(existingConflict);
            }

            expandBtn.addEventListener('click', () => {
                const list = box.querySelector('[data-diff-list]');
                if (list.hidden) {
                    ensureDiffsExpanded();
                } else {
                    list.hidden = true;
                    expandBtn.textContent = `展开 ${(rev.fileDiffs || []).length} 个文件变更`;
                }
            });

            box.querySelector('[data-approve]').addEventListener('click', async () => {
                if (app.getChatLoadStatus?.()?.blocked) {
                    showToast('当前处于加载保护态，暂不可审批');
                    return;
                }
                if (covered(rev) &&
                    !window.confirm('该区间已有编译结果，继续可能重新加入先前排除的内容。确认合入？')) return;
                // 未展开 Diff 时传 null = 整批按三方合并合入；展开后才按勾选/微调合入
                const checks = box.querySelectorAll('.wc-diff-pick');
                let approvedMap = null;
                if (checks.length) {
                    approvedMap = {};
                    const editors = box.querySelectorAll('.wc-diff-edit');
                    checks.forEach((cb, i) => {
                        if (cb.checked) {
                            approvedMap[cb.dataset.rel] = editors[i].value;
                        }
                    });
                }
                try {
                    await app.jobQueue.approveReview(rev.id, approvedMap);
                } catch (err) {
                    const items = resolveConflictItems(err, rev);
                    const entry = { batchId: rev.batchId, message: String(err?.message || err), items };
                    conflictState.byReviewId.set(rev.id, entry);
                    mountConflictCard(entry);
                    box.querySelector('.wc-conflict-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                    showToast(`批处理冲突，已在卡片顶部展示定位详情`);
                    return;
                }
                edits.forEach(edit => edit.clear());
                conflictState.byReviewId.delete(rev.id);
                app.syncStatus();
                showToast(`已合入待审批次 ${rev.batchId}`);
                renderReviewHistory(container);
            });

            box.querySelector('[data-reject]').addEventListener('click', async () => {
                if (app.getChatLoadStatus?.()?.blocked) {
                    showToast('当前处于加载保护态，暂不可驳回');
                    return;
                }
                await app.jobQueue.rejectReview(rev.id);
                edits.forEach(edit => edit.clear());
                conflictState.byReviewId.delete(rev.id);
                app.syncStatus();
                showToast(`已驳回 ${rev.batchId}`);
                renderReviewHistory(container);
            });

            revSec.appendChild(box);
        }
        container.appendChild(revSec);

        // 3. 一键全库体检（wiki_lint + rp_lint + 小白X 核查单，点击直跳页签 2 或一键移交维护助手核查修复）
        const lintSec = document.createElement('section');
        lintSec.className = 'wc-section';
        const rawLintIssues = lastLintReport?.issues || [];
        const records = lastLintReport && head?.vaultId
            ? await loadLintReviews(app.storage, head.vaultId) : {};
        let currentFilesPromise;
        const reviewed = await getCurrentLintReviews(rawLintIssues, records, {
            tree: head?.tree || {},
            readRawRange: async (startFloor, endFloor, { includeRawTags }) => extractRawFloorRange({
                files: await (currentFilesPromise ||= app.vcs.getActiveFiles()),
                liveMessages: app.getMessages(), floorOffset: head?.floorOffset || 0,
                stripTags: app.settingsStore.get()?.prompts?.stripTags,
                startFloor, endFloor, includeRawTags
            })
        });
        if (seq !== generation || (head?.vaultId && head.vaultId !== app.vcs.activeVaultId)) return;
        const reviewedCount = rawLintIssues.filter(iss => reviewed.has(issueKey(iss))).length;
        const lintIssues = rawLintIssues.filter((iss) => !dismissedIssueKeys.has(issueKey(iss))
            && (showReviewed || !reviewed.has(issueKey(iss))));
        const pendingIssues = lintIssues.filter(iss => !reviewed.has(issueKey(iss)));
        const visibleErrCount = pendingIssues.filter((iss) => iss.severity === 'ERROR').length;
        const visibleWarnCount = pendingIssues.filter((iss) => iss.severity === 'WARNING').length;
        const visibleInfoCount = pendingIssues.filter((iss) => iss.severity === 'INFO').length;
        const defaultPickedCount = visibleErrCount + visibleWarnCount;
        const lintOutdated = Boolean(lastLintReport && head?.commitId && lastLintMeta.commitId && lastLintMeta.commitId !== head.commitId);
        const checkedTimeStr = lastLintMeta.checkedAt
            ? new Date(lastLintMeta.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })
            : '';

        lintSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">全库健康体检</h3>
                <div class="wc-row">
                    ${lastLintReport ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" id="wc-clear-lint-btn">清空列表</button>' : ''}
                    <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" id="wc-run-lint-btn" ${loadBlocked ? 'disabled' : ''}>${lintOutdated ? '重新全库体检' : '一键全库体检'}</button>
                </div>
            </div>
            ${lintOutdated ? `
                <div class="wc-banner" data-tone="warn" style="padding:10px 12px;font-size:13px;">
                    <span>知识库已有新提交（如维护助手刚刚落盘修改），下方仍是 ${esc(checkedTimeStr)} 的旧体检快照，请点击右上角「重新全库体检」刷新。</span>
                </div>
            ` : ''}
            ${lastLintReport ? `
                <div class="wc-row" style="justify-content:space-between;">
                    <div class="wc-row">
                        <span class="wc-tag ${visibleErrCount ? 'wc-tag-danger' : 'wc-tag-ok'}">ERROR ${visibleErrCount}</span>
                        <span class="wc-tag ${visibleWarnCount ? 'wc-tag-warn' : ''}">WARNING ${visibleWarnCount}</span>
                        <span class="wc-tag">INFO ${visibleInfoCount}</span>
                        ${reviewedCount ? `<button type="button" class="wc-btn wc-btn-sm" id="wc-show-reviewed">已核实无需修改 ${reviewedCount} · ${showReviewed ? '收起' : '查看'}</button>` : ''}
                        ${checkedTimeStr ? `<span class="wc-muted" style="font-size:12px;">检查于 ${esc(checkedTimeStr)}</span>` : ''}
                    </div>
                    ${lintIssues.length ? `
                        <div class="wc-row">
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-lint-toggle-all">全选/反选</button>
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-lint-prefill-agent">填入助手输入框</button>
                            <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" id="wc-lint-send-agent">交给维护助手核查（${defaultPickedCount || lintIssues.length}）</button>
                        </div>
                    ` : ''}
                </div>
                <div class="wc-table-wrap" tabindex="0" role="region" aria-label="体检问题表">
                    <table class="wc-table">
                        <thead>
                            <tr>
                                <th>选</th>
                                <th>级别</th>
                                <th>代码</th>
                                <th>词条</th>
                                <th>详情</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${lintIssues.map((iss, idx) => {
                                const checked = reviewed.get(issueKey(iss));
                                const autoCheck = !checked && (iss.severity === 'ERROR' || iss.severity === 'WARNING' || defaultPickedCount === 0);
                                return `
                                    <tr>
                                        <td data-label="选中"><input type="checkbox" class="wc-lint-pick" data-lint-idx="${idx}" ${autoCheck ? 'checked' : ''} aria-label="选中第 ${idx + 1} 条体检问题" /></td>
                                        <td data-label="级别"><span class="wc-tag ${iss.severity === 'ERROR' ? 'wc-tag-danger' : (iss.severity === 'WARNING' ? 'wc-tag-warn' : '')}">${esc(iss.severity)}</span></td>
                                        <td data-label="代码" class="wc-mono">${esc(iss.code)}</td>
                                        <td data-label="词条"><button type="button" class="wc-wikilink" data-lint-jump="${esc(iss.page_id)}">${esc(iss.page_id)}</button></td>
                                        <td data-label="详情">${esc(iss.detail)}${checked ? `<div class="wc-muted">已核实：${esc(checked.reason)}</div>` : ''}</td>
                                        <td data-label="操作">
                                            <div class="wc-row" style="gap:4px;">
                                                <button type="button" class="wc-btn wc-btn-sm" data-lint-one-agent="${idx}">交给助手</button>
                                                ${checked ? `<button type="button" class="wc-btn wc-btn-sm" data-lint-unreview="${idx}">撤销核实</button>` : ''}
                                                <button type="button" class="wc-btn wc-btn-sm wc-btn-ghost" data-lint-dismiss="${idx}">忽略</button>
                                            </div>
                                        </td>
                                    </tr>
                                `;
                            }).join('') || '<tr><td colspan="6" class="wc-muted">体检通过，当前无待处理问题。</td></tr>'}
                        </tbody>
                    </table>
                </div>
            ` : '<div class="wc-muted">点击右侧按钮执行图谱体检、RP 逻辑体检与旧摘要对照核查，发现的问题可直接交给维护助手核实修改。</div>'}
        `;
        lintSec.querySelector('#wc-show-reviewed')?.addEventListener('click', async () => {
            showReviewed = !showReviewed;
            await renderReviewHistory(container);
        });
        lintSec.querySelectorAll('[data-lint-unreview]').forEach(btn => btn.addEventListener('click', async () => {
            const selected = lintIssues[Number(btn.dataset.lintUnreview)];
            if (selected && curVaultId === app.vcs.activeVaultId) {
                await removeLintReview(app.storage, curVaultId, issueKey(selected));
                await renderReviewHistory(container);
            }
        }));
        lintSec.querySelector('#wc-clear-lint-btn')?.addEventListener('click', () => {
            lastLintReport = null;
            lastLintMeta = { vaultId: null, commitId: null, checkedAt: 0 };
            dismissedIssueKeys = new Set();
            renderReviewHistory(container);
        });
        lintSec.querySelector('#wc-run-lint-btn').addEventListener('click', async () => {
            await app.vaultManager.init();
            if (!app.vaultManager.mainVault) return;
            const headNow = await app.vcs.getHeadCommit();
            const curFiles = await app.vcs.getActiveFiles();
            if (headNow?.vaultId !== app.vcs.activeVaultId || headNow?.commitId !== app.vcs.activeHeadCommitId) {
                showToast('体检过程中知识库已变化，请重新执行');
                return;
            }
            // 体检前确保使用独立最新影子索引，避免内存中残留已修改前的旧页面或旧链接关系
            const freshVault = app.vaultManager.createStagingVault();
            let combined;
            try {
                const rawHashes = {};
                for (const [k, v] of Object.entries(curFiles)) {
                    if (k.startsWith('raw/')) rawHashes[k] = headNow?.tree?.[k] || '';
                }
                app.vaultManager.loadFilesIntoVault(freshVault, curFiles, rawHashes);
                combined = runCombinedLint({
                    stagingVault: freshVault,
                    currentFiles: curFiles,
                    nextFiles: curFiles,
                    maxValidFloor: app.getMessages().length,
                    canonicalAliases: app.settingsStore.get()?.prompts?.canonicalAliases || []
                });
            } finally {
                freshVault.dispose();
            }
            const legacyCards = detectLegacyXiaoBaiXData({
                chatMetadata: app.getChatMetadata(),
                messages: app.getMessages()
            });
            const legacyChecks = buildLegacyConflictChecklist(legacyCards, curFiles);
            combined.issues.push(...legacyChecks);
            combined.info_count += legacyChecks.length;
            dismissedIssueKeys = new Set();
            lastLintReport = combined;
            lastLintMeta = {
                vaultId: headNow?.vaultId || app.vcs.activeVaultId || null,
                commitId: headNow?.commitId || null,
                checkedAt: Date.now()
            };
            showToast(`体检完成：${combined.error_count} 错误 / ${combined.warning_count} 警告 / ${combined.info_count} 提示`);
            await renderReviewHistory(container);
        });
        lintSec.querySelectorAll('[data-lint-dismiss]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const iss = lintIssues[Number(btn.dataset.lintDismiss)];
                if (iss) {
                    dismissedIssueKeys.add(issueKey(iss));
                    renderReviewHistory(container);
                }
            });
        });
        const getPickedLintIssues = () => {
            const checks = [...lintSec.querySelectorAll('.wc-lint-pick:checked')];
            return checks.map((cb) => lintIssues[Number(cb.dataset.lintIdx)]).filter(Boolean);
        };
        const syncLintSendLabel = () => {
            const sendBtn = lintSec.querySelector('#wc-lint-send-agent');
            if (!sendBtn) return;
            const n = lintSec.querySelectorAll('.wc-lint-pick:checked').length;
            sendBtn.textContent = `交给维护助手核查（${n}）`;
            sendBtn.disabled = n === 0;
        };
        lintSec.querySelectorAll('.wc-lint-pick').forEach((cb) => {
            cb.addEventListener('change', syncLintSendLabel);
        });
        syncLintSendLabel();
        lintSec.querySelector('#wc-lint-toggle-all')?.addEventListener('click', () => {
            const cbs = [...lintSec.querySelectorAll('.wc-lint-pick')];
            const allChecked = cbs.length > 0 && cbs.every((c) => c.checked);
            cbs.forEach((c) => { c.checked = !allChecked; });
            syncLintSendLabel();
        });
        const dispatchLintToAgent = (items, { autoSend = true } = {}) => {
            if (!items.length) {
                showToast('请先勾选至少一条体检问题');
                return;
            }
            if (lintOutdated || curVaultId !== app.vcs.activeVaultId) {
                showToast('体检快照已过时，请先重新全库体检');
                return;
            }
            const prompt = buildLintAgentPrompt(items, { paged: true });
            const lintReview = createLintReview(items, { vaultId: curVaultId, head });
            const title = items.length === 1
                ? `核查：${String(items[0].page_id || items[0].code || '体检项').slice(0, 14)}`
                : `体检核查 (${items.length}项)`;
            app.workspace.selectTab('agent', {
                payload: {
                    prompt, lintReview,
                    autoSend,
                    newSession: true,
                    title
                }
            });
        };
        lintSec.querySelector('#wc-lint-send-agent')?.addEventListener('click', () => {
            dispatchLintToAgent(getPickedLintIssues(), { autoSend: true });
        });
        lintSec.querySelector('#wc-lint-prefill-agent')?.addEventListener('click', () => {
            dispatchLintToAgent(getPickedLintIssues(), { autoSend: false });
        });
        lintSec.querySelectorAll('[data-lint-one-agent]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const iss = lintIssues[Number(btn.dataset.lintOneAgent)];
                if (iss) dispatchLintToAgent([iss], { autoSend: true });
            });
        });
        lintSec.querySelectorAll('[data-lint-jump]').forEach((btn) => {
            btn.addEventListener('click', () => {
                app.workspace.selectTab('wiki', { payload: { pageId: btn.dataset.lintJump } });
            });
        });
        container.appendChild(lintSec);

        // 4. 版本时光机与 Obsidian .zip / 脱敏配置导入导出（加载保护态下保持备份恢复区可用）
        const noExportHead = Boolean(loadBlocked && !app.vcs?.activeHeadCommitId);
        const histSec = document.createElement('section');
        histSec.className = 'wc-section';
        histSec.setAttribute('data-section', 'backup-restore');
        histSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">版本时光机与备份互通</h3>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-export-zip" title="包含全部词条与原始楼层存档，适合日常备份、换设备迁移或换新聊天搬家续写">导出完整备份 (.zip)</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-export-wiki-only" title="仅打包百科词条与元文件、跳过 raw 原文，体积小且打包快，适合放进 Obsidian 编辑或轻量分享">仅导出 Wiki (.zip)</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-import-zip">导入百科 / 备份 (.zip)</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-export-cfg">导出脱敏配置</button>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-import-cfg">导入配置</button>
                    <input type="file" id="wc-zip-file" accept=".zip" hidden />
                    <input type="file" id="wc-cfg-file" accept=".json" hidden />
                </div>
            </div>
            <div class="wc-muted" style="font-size:12px;margin:-4px 0 8px;line-height:1.5;">
                完整备份包含词条与原始楼层记录，适合防丢备份、跨设备迁移和换新聊天搬家续写；仅导出 Wiki 跳过原始楼层，体积更轻，适合进 Obsidian 浏览编辑，改完导回时会自动保留当前库内原文。
            </div>
            ${noExportHead ? `
                <div class="wc-callout wc-callout-warn" style="margin:6px 0 8px;font-size:12.5px;line-height:1.5;" data-recovery-export-note>
                    当前聊天的记忆库指针尚未成功载入，暂无法直接打包导出 .zip；脱敏配置导出与导入仍可使用，导入完整备份 .zip 可替换异常指针并恢复绑定。
                </div>
            ` : ''}
            <div id="wc-export-ready-box" hidden></div>
            <div class="wc-list">
                ${history.map((c) => {
                    const isHead = head && c.commitId === head.commitId;
                    const dt = new Date(c.timestamp || 0).toLocaleString('zh-CN', { hour12: false });
                    const range = Array.isArray(c.floorRange) ? `F${c.floorRange[0]}–F${c.floorRange[1]}` : '';
                    return `
                        <div class="wc-list-row wc-history-row">
                            <div class="wc-grow wc-history-info">
                                <div class="wc-row">
                                    <span class="wc-mono" style="font-size:13px;font-weight:600;">${esc(c.commitId.slice(0, 14))}</span>
                                    <span class="wc-tag">${esc(c.source)}</span>
                                    <span class="wc-tag">${esc(range)}</span>
                                    ${isHead ? '<span class="wc-tag wc-tag-ok">当前 HEAD</span>' : ''}
                                    ${c.starTag ? `<span class="wc-tag wc-tag-warn">${esc(c.starTag)}</span>` : ''}
                                </div>
                                <div style="margin-top:4px;font-size:14px;overflow-wrap:anywhere;">${esc(c.summary || '无摘要')}</div>
                                <div class="wc-muted" style="font-size:12px;">${esc(dt)}</div>
                            </div>
                            <div class="wc-row wc-history-actions">
                                <button type="button" class="wc-btn wc-btn-sm" data-star="${esc(c.commitId)}" ${loadBlocked ? 'disabled' : ''}>${c.starTag ? '取消星标' : '星标'}</button>
                                <button type="button" class="wc-btn wc-btn-sm ${isHead ? '' : 'wc-btn-primary'}" data-rollback="${esc(c.commitId)}" ${isHead || loadBlocked ? 'disabled' : ''}>回滚至此</button>
                                <button type="button" class="wc-btn wc-btn-sm wc-btn-danger" data-del-commit="${esc(c.commitId)}" ${isHead || loadBlocked ? 'disabled' : ''}>删除备份</button>
                            </div>
                        </div>
                    `;
                }).join('') || `<div class="wc-muted" style="padding:10px 0;">${loadBlocked ? '当前处于加载保护态，暂不展示版本回滚列表；上方备份导出与导入仍可操作。' : '暂无版本历史'}</div>`}
            </div>
        `;

        histSec.querySelectorAll('[data-del-commit]').forEach((b) => {
            b.addEventListener('click', async () => {
                if (app.jobQueue.isRunning || app.vcs.isWriting()) {
                    showToast('编译或写入任务进行中，请暂停或完成后再删除备份', 'warn');
                    return;
                }
                const targetId = b.dataset.delCommit;
                const pendingParentIds = new Set((app.jobQueue.reviews || []).map((r) => r.parentCommitId).filter(Boolean));
                if (pendingParentIds.has(targetId)) {
                    showToast('该备份正被待审队列引用，请先处理对应待审项后再删', 'warn');
                    return;
                }
                if (!window.confirm('确认删除这笔备份吗？删除后将无法回滚到该版本（当前版本不受影响）。')) return;
                try {
                    const n = await app.vcs.deleteCommits([targetId]);
                    showToast(n > 0 ? '已删除该备份' : '删除失败（当前 HEAD 不可删）');
                    renderReviewHistory(container);
                } catch (err) {
                    showToast(`删除备份失败：${err?.message || err}`, 'danger');
                }
            });
        });
        const cleanBtn = document.createElement('div');
        cleanBtn.className = 'wc-row';
        cleanBtn.style.marginTop = '10px';
        cleanBtn.innerHTML = `
            <button type="button" class="wc-btn wc-btn-danger" id="wc-clean-backups" ${loadBlocked ? 'disabled' : ''}>清理未星标的旧备份（保留当前版本与星标）</button>
            <button type="button" class="wc-btn" id="wc-gc-blobs" ${loadBlocked ? 'disabled' : ''}>清理孤立存储块 (GC)</button>
        `;
        histSec.appendChild(cleanBtn);
        cleanBtn.querySelector('#wc-clean-backups').addEventListener('click', async () => {
            if (app.jobQueue.isRunning || app.vcs.isWriting()) {
                showToast('编译或写入任务进行中，请暂停或完成后再清理备份与存储块', 'warn');
                return;
            }
            const headNow = await app.vcs.getHeadCommit();
            if (!headNow) return;
            const all = await app.vcs.listVaultCommits(headNow.vaultId);
            const pendingParentIds = new Set((app.jobQueue.reviews || []).map((r) => r.parentCommitId).filter(Boolean));
            const targets = all
                .filter((c) => c.commitId !== headNow.commitId && !c.starTag && !pendingParentIds.has(c.commitId))
                .map((c) => c.commitId);
            if (!targets.length) { showToast('没有可清理的旧备份'); return; }
            if (!window.confirm(`将删除 ${targets.length} 笔未星标的旧备份，只保留当前版本、星标备份与待审依赖，并自动回收孤立存储块。确定吗？`)) return;
            try {
                const n = await app.vcs.deleteCommits(targets);
                const gc = await app.vcs.gcOrphanBlobs();
                showToast(`已清理 ${n} 笔旧备份，回收 ${gc.removedCount} 个孤立块（${formatBytes(gc.removedBytes)}）`);
                renderReviewHistory(container);
            } catch (err) {
                showToast(`清理失败：${err?.message || err}`, 'danger');
            }
        });
        cleanBtn.querySelector('#wc-gc-blobs').addEventListener('click', async () => {
            if (app.jobQueue.isRunning || app.vcs.isWriting()) {
                showToast('编译或写入任务进行中，请暂停或完成后再执行 GC', 'warn');
                return;
            }
            try {
                const gc = await app.vcs.gcOrphanBlobs();
                if (gc.removedCount === 0) {
                    showToast(`当前无孤立存储块（共 ${gc.remainingCount} 块有效）`);
                } else {
                    showToast(`GC 完成：已回收 ${gc.removedCount} 个孤立块（约释放 ${formatBytes(gc.removedBytes)}）`);
                }
            } catch (err) {
                showToast(`GC 跳过：${err?.message || err}`, 'warn');
            }
        });
        histSec.querySelectorAll('[data-star]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.vcs.toggleStar(b.dataset.star);
                renderReviewHistory(container);
            });
        });
        histSec.querySelectorAll('[data-rollback]').forEach((b) => {
            b.addEventListener('click', async () => {
                if (app.jobQueue.isRunning || app.vcs.isWriting()) {
                    showToast('编译或写入任务进行中，请暂停或完成后再回滚', 'warn');
                    return;
                }
                try {
                    const target = history.find(c => c.commitId === b.dataset.rollback);
                    if (!target || head.commitId !== app.vcs.activeHeadCommitId) {
                        showToast('版本已变化，请刷新后再回滚', 'warn');
                        return;
                    }
                    if (!window.confirm(`回滚到 F${target.compiledThrough || 0}？当前历史中较新的 ${history.indexOf(target)} 笔提交将不再显示，相关隐藏楼层将恢复。`)) return;
                    const res = await app.vcs.checkoutCommit(b.dataset.rollback);
                    await app.persistMetadataPointer(app.vcs.buildMetadataPointer(res.commit));
                    const unhideRes = await app.jobQueue.unhideAfterRollback(res.commit);
                    const headFiles = await app.vcs.readTreeFiles(res.commit.tree);
                    app.jobQueue?._syncEmbeddingsBackground?.(res.commit.vaultId, headFiles, '版本回滚');
                    app.syncStatus();
                    const unhideNote = unhideRes?.unhiddenCount > 0 ? `，已恢复 ${unhideRes.unhiddenCount} 楼原文显示` : '';
                    showToast(`已回滚至 ${res.commit.commitId.slice(0, 12)}（耗时 ${res.elapsedMs.toFixed(1)}ms${unhideNote}）`);
                    renderReviewHistory(container);
                } catch (err) {
                    showToast(`回滚失败：${err?.message || err}`, 'danger');
                }
            });
        });

        const exportReadyBox = histSec.querySelector('#wc-export-ready-box');
        const renderExportReadyBox = () => {
            if (!exportReadyBox) return;
            if (!lastExportArtifact) {
                exportReadyBox.hidden = true;
                exportReadyBox.innerHTML = '';
                return;
            }
            const art = lastExportArtifact;
            const shareable = canShareFile(art.blob, art.filename);
            const allowDataUrl = art.byteLength <= 8 * 1024 * 1024;
            exportReadyBox.hidden = false;
            exportReadyBox.className = 'wc-banner wc-row';
            exportReadyBox.style.justifyContent = 'space-between';
            exportReadyBox.innerHTML = `
                <div class="wc-grow" style="font-size:13px;">
                    <strong>已打包就绪：${esc(art.filename)}</strong>
                    <div class="wc-muted" style="font-size:12px;margin-top:2px;">
                        实际大小 ${esc(formatBytes(art.byteLength))} · 共 ${art.fileCount} 个文件（Wiki ${art.wikiCount} / 原文 ${art.rawCount}）。若手机端直接下载为 0B，请点右侧「系统分享」或「兼容下载」。
                    </div>
                </div>
                <div class="wc-row" style="flex-shrink:0;">
                    <a class="wc-btn wc-btn-sm" href="${esc(art.url)}" download="${esc(art.filename)}" style="text-decoration:none;">重新下载</a>
                    ${shareable ? '<button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-export-share">系统分享</button>' : ''}
                    ${allowDataUrl ? '<button type="button" class="wc-btn wc-btn-sm" id="wc-export-dataurl">兼容下载(防0B)</button>' : ''}
                </div>
            `;
            exportReadyBox.querySelector('#wc-export-share')?.addEventListener('click', async () => {
                try {
                    const file = new File([art.blob], art.filename, { type: 'application/zip' });
                    await navigator.share({ files: [file], title: art.filename });
                } catch (err) {
                    if (err?.name !== 'AbortError') {
                        showToast(`系统分享失败：${err?.message || err}`, 'danger');
                    }
                }
            });
            exportReadyBox.querySelector('#wc-export-dataurl')?.addEventListener('click', async (ev) => {
                const btn = ev.currentTarget;
                btn.disabled = true;
                const oldText = btn.textContent;
                btn.textContent = '转换中…';
                try {
                    await triggerDataUrlDownload(art.blob, art.filename);
                    showToast(`已通过兼容模式触发下载（${formatBytes(art.byteLength)}）`);
                } catch (err) {
                    showToast(`兼容下载失败：${err?.message || err}`, 'danger');
                } finally {
                    btn.disabled = false;
                    btn.textContent = oldText;
                }
            });
        };
        renderExportReadyBox();

        const runZipExport = async ({ includeRaw = true, triggerBtn }) => {
            if (triggerBtn) triggerBtn.disabled = true;
            const prevLabel = triggerBtn ? triggerBtn.textContent : '';
            if (triggerBtn) triggerBtn.textContent = '正在打包…';
            try {
                const packed = await exportObsidianZipWithMeta(app.vcs, app.vaultManager, { includeRaw });
                const charName = (app.getCharacterInfo().characterName || 'vault').replace(/[\\/:*?"<>|]/g, '-');
                const suffix = includeRaw ? 'vault' : 'wiki-only';
                const filename = `${charName}-F${packed.compiledThrough}-${suffix}.zip`;
                const blob = new Blob([packed.bytes], { type: 'application/zip' });
                if (blob.size !== packed.byteLength || blob.size < 22) {
                    throw new Error(`生成的 Blob 大小异常（${blob.size} B）`);
                }
                const url = createKeptBlobUrl(blob);
                // 移动端 WebView 对 blob: 协议下载容易落盘为 0B；4MB 以内的包（含仅 Wiki 包）自动优先走 DataURL 兼容通道
                let usedCompatDownload = false;
                if (isLikelyMobileWebView() && packed.byteLength <= 4 * 1024 * 1024) {
                    try {
                        await triggerDataUrlDownload(blob, filename);
                        usedCompatDownload = true;
                    } catch {
                        triggerAnchorDownload(url, filename);
                    }
                } else {
                    triggerAnchorDownload(url, filename);
                }
                lastExportArtifact = {
                    filename,
                    blob,
                    url,
                    byteLength: packed.byteLength,
                    fileCount: packed.fileCount,
                    wikiCount: packed.wikiCount,
                    rawCount: packed.rawCount
                };
                renderExportReadyBox();
                showToast(`已打包 ${formatBytes(packed.byteLength)}（${packed.fileCount} 个文件${usedCompatDownload ? '，已启用兼容防0B通道' : ''}）`);
            } catch (err) {
                showToast(`导出失败：${err.message}`, 'danger');
            } finally {
                if (triggerBtn) {
                    triggerBtn.disabled = false;
                    triggerBtn.textContent = prevLabel;
                }
            }
        };

        histSec.querySelector('#wc-export-zip').addEventListener('click', (e) => {
            runZipExport({ includeRaw: true, triggerBtn: e.currentTarget });
        });
        histSec.querySelector('#wc-export-wiki-only').addEventListener('click', (e) => {
            runZipExport({ includeRaw: false, triggerBtn: e.currentTarget });
        });
        const zipInput = histSec.querySelector('#wc-zip-file');
        histSec.querySelector('#wc-import-zip').addEventListener('click', () => zipInput.click());
        zipInput.addEventListener('change', async () => {
            const file = zipInput.files?.[0];
            zipInput.value = '';
            if (!file) return;
            if (app.jobQueue?.getState?.()?.isRunning || app.vcs?.isWriting?.()) {
                showToast('编译或写入任务进行中，请暂停或完成后再导入备份', 'warn');
                return;
            }
            // 保护态守卫：绝不在必败的 persistMetadataPointer 路径上先写入孤立 commit
            const liveLoadStatus = app.getChatLoadStatus?.() || null;
            const isBlocked = Boolean(liveLoadStatus?.blocked);
            const isRecovery = liveLoadStatus?.status === 'recovery-required';
            let recoveryCtx = null;
            if (isBlocked) {
                if (!isRecovery) {
                    showToast('当前聊天仍在加载或指针未确认保存，暂不可导入备份', 'warn');
                    return;
                }
                if (typeof app.captureChatBindContext !== 'function' || typeof app.rebindRecoveredVault !== 'function') {
                    showToast('当前宿主尚未就绪恢复重绑能力，已阻止写入孤立备份提交', 'warn');
                    return;
                }
                recoveryCtx = app.captureChatBindContext();
                if (!recoveryCtx || !recoveryCtx.meta || recoveryCtx.loadStatus?.status !== 'recovery-required') {
                    showToast('当前聊天状态已变化，已取消导入以防误覆盖指针', 'warn');
                    return;
                }
            }
            const isSameRecoveryCtx = () => {
                if (!isRecovery) return true;
                const nowCtx = app.captureChatBindContext?.();
                return Boolean(
                    nowCtx
                    && nowCtx.gen === recoveryCtx.gen
                    && nowCtx.meta === recoveryCtx.meta
                    && nowCtx.loadStatus?.status === 'recovery-required'
                );
            };
            try {
                const buf = new Uint8Array(await file.arrayBuffer());
                const currentChatFloors = typeof app.getMessages === 'function' ? (app.getMessages()?.length || 0) : null;
                const preview = await previewObsidianZipImport(buf, app.vcs, {
                    preserveExistingRaw: 'auto',
                    currentChatFloors,
                    migrateToNewChat: 'auto'
                });
                const totalIncoming = preview.incomingWikiCount + preview.incomingRawCount;
                if (totalIncoming === 0) {
                    showToast('该 ZIP 中未检测到 wiki/ 或 raw/ 目录，已取消导入', 'danger');
                    return;
                }
                const packTypeLabel = preview.importMode === 'wiki-only' ? '仅 Wiki 包' : '完整 Obsidian 含原文包';
                const lines = [];
                if (isRecovery) {
                    lines.push('【恢复替换确认】当前聊天处于加载保护态。继续操作将导入此备份，并把当前聊天的异常记忆库指针替换为这份新导入备份以解除保护态。若只是想重试读取旧库，请点击取消。');
                }
                lines.push(
                    `确认导入「${file.name}」（识别为：${packTypeLabel}）？`,
                    `变更预览：新增 +${preview.diff.added.length} / 修改 ~${preview.diff.modified.length} / 删除 -${preview.diff.removed.length}`
                );
                if (preview.migrationApplied && preview.appliedFloorOffset > 0) {
                    lines.push(`已自动识别为「新聊天搬家继承模式」：导入前史归档为 F1–F${preview.appliedFloorOffset}，新聊天的后续楼层将从 F${preview.appliedFloorOffset + 1} 起无缝自动编译，绝不覆盖前史或误报删楼。`);
                }
                if (preview.preservedRawCount > 0) {
                    lines.push(`已自动保留当前库中的 ${preview.preservedRawCount} 份 raw/ 聊天原文（不会丢失溯源）。`);
                }
                if (preview.preservedMetaPaths?.length > 0) {
                    lines.push(`导入包缺少 ${preview.preservedMetaPaths.length} 个核心元文件，将自动保留当前库的 _meta 骨架，不会被移除。`);
                }
                const prevFloor = Number(preview.head?.compiledThrough || 0);
                if (!preview.migrationApplied && preview.restoredCompiledThrough > 0 && preview.restoredCompiledThrough !== prevFloor) {
                    lines.push(`已编译进度将同步恢复为 F${preview.restoredCompiledThrough}。`);
                }
                if (preview.diff.removed.length > 0) {
                    const sampleRemoved = preview.diff.removed.slice(0, 6).join('\n  - ');
                    lines.push(`将被移除的文件（${preview.diff.removed.length} 个）：\n  - ${sampleRemoved}${preview.diff.removed.length > 6 ? '\n  - …' : ''}`);
                }
                if (!window.confirm(lines.join('\n\n'))) return;

                if (isRecovery && !isSameRecoveryCtx()) {
                    showToast('确认期间聊天已切换或状态变化，已取消导入，未写入任何数据', 'warn');
                    return;
                }

                // 直接复用已预演的 preview，避免二次解压与重复计算全树 SHA-256
                const res = await importObsidianZip(buf, app.vcs, app.vaultManager, {
                    preserveExistingRaw: 'auto',
                    currentChatFloors,
                    migrateToNewChat: preview.migrationApplied,
                    preview
                });
                const nextPointer = app.vcs.buildMetadataPointer(res.commit);
                if (isRecovery) {
                    try {
                        await app.rebindRecoveredVault(nextPointer, {
                            expectedMeta: recoveryCtx.meta,
                            expectedGen: recoveryCtx.gen
                        });
                    } catch (rebindErr) {
                        showToast(`恢复绑定未完成：${rebindErr?.message || rebindErr}。已阻止覆盖其他聊天指针`, 'danger');
                        return;
                    }
                } else {
                    await app.persistMetadataPointer(nextPointer);
                }
                app.jobQueue?._syncEmbeddingsBackground?.(res.commit.vaultId, res.finalFiles, 'ZIP导入');
                app.syncStatus();
                const toastNotes = [];
                if (isRecovery) toastNotes.push('已替换异常指针并解除保护态');
                if (res.migrationApplied && res.appliedFloorOffset > 0) toastNotes.push(`搬家继承前史 F1–F${res.appliedFloorOffset}`);
                if (res.preservedRawCount) toastNotes.push(`保留 ${res.preservedRawCount} 份 raw`);
                if (res.preservedMetaPaths?.length) toastNotes.push(`保留 ${res.preservedMetaPaths.length} 份 _meta`);
                if (res.restoredCompiledThrough > 0) toastNotes.push(`进度 F${res.restoredCompiledThrough}`);
                showToast(`导入成功：+${res.diff.added.length} / ~${res.diff.modified.length} / -${res.diff.removed.length}${toastNotes.length ? `（${toastNotes.join('，')}）` : ''}`);
                await renderReviewHistory(container);
            } catch (err) {
                showToast(`导入失败：${err.message}`, 'danger');
            }
        });

        histSec.querySelector('#wc-export-cfg').addEventListener('click', () => {
            const text = app.settingsStore.exportSanitizedConfig();
            triggerDownload(new Blob([text], { type: 'application/json' }), 'st-wikicore-config-sanitized.json');
            showToast('已导出脱敏配置（不含任何 API Key）');
        });
        const cfgInput = histSec.querySelector('#wc-cfg-file');
        histSec.querySelector('#wc-import-cfg').addEventListener('click', () => cfgInput.click());
        cfgInput.addEventListener('change', async () => {
            const file = cfgInput.files?.[0];
            if (!file) return;
            try {
                await app.settingsStore.importSanitizedConfig(await file.text());
                app.syncStatus();
                showToast('脱敏配置已导入');
                renderReviewHistory(container);
            } catch (err) {
                showToast(`配置导入失败：${err.message}`);
            }
        });

        container.appendChild(histSec);
    };
}
