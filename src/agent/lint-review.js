// Full-library findings are a durable checklist, not a truncated chat prompt.
// No-change decisions are local review metadata, never exceptions in the write-path lint gate.
import { sha256HexSync } from '../storage/mini-vcs.js';
import { normalizePageId } from '../engine/vault-manager.js';

export function lintIssueKey(issue) {
    return sha256HexSync(JSON.stringify([
        issue?.severity || '', issue?.code || '', issue?.page_id || '',
        issue?.line_number || 0, String(issue?.detail || ''), issue?.source_hash || ''
    ]));
}
const storeKey = (vaultId) => `lint_reviews::${vaultId}`;

export function createLintReview(issues, { vaultId, head } = {}) {
    const pages = new Map();
    for (const [path, hash] of Object.entries(head?.tree || {})) {
        if (!path.startsWith('wiki/')) continue;
        const id = normalizePageId(path);
        if (!pages.has(id)) pages.set(id, {});
        pages.get(id)[path] = hash;
    }
    return {
        vaultId, commitId: head?.commitId || null,
        items: (issues || []).filter(Boolean).map((issue, i) => ({
            id: i + 1, issue, key: lintIssueKey(issue),
            pageHashes: pages.get(normalizePageId(issue.page_id)) || {}
        })),
        decisions: {}, evidence: {}
    };
}

export function lintReviewProgress(review) {
    const progress = { total: review?.items?.length || 0, unreviewed: 0, no_change: 0, needs_change: 0, unable: 0 };
    for (const { id } of review?.items || []) {
        const outcome = review.decisions?.[id]?.outcome;
        if (outcome === 'no_change' || outcome === 'needs_change' || outcome === 'unable') progress[outcome]++;
        else progress.unreviewed++;
    }
    return progress;
}

export function lintReviewRemaining(review) {
    return lintReviewProgress(review).unreviewed;
}

export function formatLintReviewProgress(review) {
    const p = lintReviewProgress(review);
    return `共 ${p.total} 项，未反馈 ${p.unreviewed} 项 / 无需修改 ${p.no_change} 项 / 待处理或复检 ${p.needs_change} 项 / 无法核实 ${p.unable} 项`;
}

export function listLintReview(review, { offset, limit = 10 } = {}) {
    if (!review) return { ok: false, text: '当前会话没有体检任务' };
    // Without an explicit offset, continue at the first unanswered item; explicit offsets still expose the whole stable checklist.
    const firstMissing = review.items.findIndex(({ id }) => !review.decisions?.[id]);
    const start = offset == null ? (firstMissing < 0 ? review.items.length : firstMissing) : Math.max(0, Math.floor(Number(offset) || 0));
    const count = Math.max(1, Math.floor(Number(limit) || 10));
    const rows = review.items.slice(start, start + count);
    const lines = [formatLintReviewProgress(review) + '（下标稳定）。'];
    for (const { id, issue, pageHashes } of rows) {
        const paths = Object.keys(pageHashes || {});
        const status = review.decisions?.[id]?.outcome || '未核查';
        lines.push(`#${id} [${status}][${issue.severity}][${issue.code}] ${issue.page_id}：${issue.detail}${paths.length ? '；实际词条路径：' + paths.join('、') : ''}`);
    }
    if (start + rows.length < review.items.length) {
        lines.push(`后续清单：list_lint_issues(offset=${start + rows.length})；首次或续跑时省略 offset，直接跳到最早未反馈项。`);
    } else lines.push('已到清单末尾。可按稳定下标回看任意一页（例如 offset=0）；待处理或无法核实项仍保留供复检。');
    return { ok: true, text: lines.join('\n') };
}

export function rememberLintEvidence(review, evidence) {
    if (!review || !evidence) return;
    const key = evidence.path || evidence.range;
    if (key) review.evidence[key] = evidence;
}

export async function loadLintReviews(storage, vaultId) {
    if (!vaultId) return {};
    return await storage.get('settings', storeKey(vaultId)) || {};
}

// Compare the actual evidence, not the commit id: unrelated edits do not erase a decision.
export async function lintReviewIsCurrent(record, { tree = {}, readRawRange } = {}) {
    if (!record || !record.evidence?.length) return false;
    for (const evidence of record.evidence) {
        if (evidence.path) {
            if (tree[evidence.path] !== evidence.hash) return false;
        } else if (evidence.range && readRawRange) {
            let raw;
            try {
                raw = await readRawRange(evidence.start, evidence.end, { includeRawTags: evidence.includeRawTags });
            } catch {
                return false;
            }
            if (!raw || sha256HexSync(raw) !== evidence.hash) return false;
        } else return false;
    }
    return true;
}

export async function getCurrentLintReviews(issues, records, context) {
    const result = new Map();
    for (const issue of issues || []) {
        const key = lintIssueKey(issue);
        const record = records[key];
        if (record && await lintReviewIsCurrent(record, context)) result.set(key, record);
    }
    return result;
}

export async function removeLintReview(storage, vaultId, key) {
    const saved = await loadLintReviews(storage, vaultId);
    delete saved[key];
    await storage.set('settings', storeKey(vaultId), saved);
}

// Explicit outcomes only. A prose summary, interrupted turn or failed write must not suppress findings.
export async function recordLintReview(review, args, { storage, getHead, getVaultId, readRawRange, persistSession } = {}) {
    if (!review || review.vaultId !== getVaultId()) return { ok: false, text: '当前会话没有本库体检任务' };
    const item = review.items.find((x) => x.id === Number(args.id));
    const reason = String(args.reason || '').trim();
    const outcome = args.outcome;
    if (!item || !reason || !['no_change', 'needs_change', 'unable'].includes(outcome)) {
        return { ok: false, text: '请提供有效的检查项编号、结论及依据' };
    }
    if (outcome !== 'no_change') {
        // Rechecking a previously accepted item may overturn the old conclusion.
        const saved = await loadLintReviews(storage, review.vaultId);
        if (getVaultId() !== review.vaultId) return { ok: false, text: '聊天已切换' };
        if (saved[item.key]) {
            delete saved[item.key];
            await storage.set('settings', storeKey(review.vaultId), saved);
        }
        review.decisions[item.id] = { outcome, reason };
        await persistSession();
        return { ok: true, text: `已记录 #${item.id} ${outcome}；仍保留给下一次体检验证，未忽略。` };
    }
    // A verified warning is distinct from a modified/failed/unchecked item.
    const primary = Object.entries(item.pageHashes || {}).filter(([path, hash]) => review.evidence[path]?.hash === hash);
    if (primary.length !== 1) return { ok: false, text: '需先读取本次问题对应词条的原始版本，再提交无需修改的结论；如词条已变更，请重新体检。' };
    const evidence = [review.evidence[primary[0][0]]];
    for (const key of Array.isArray(args.evidence) ? args.evidence : []) {
        if (!review.evidence[key]) return { ok: false, text: `证据 ${key} 本会话未成功读取，请先用工具核实。` };
        if (!evidence.includes(review.evidence[key])) evidence.push(review.evidence[key]);
    }
    const head = await getHead();
    if (head?.vaultId !== review.vaultId || !await lintReviewIsCurrent({ evidence }, { tree: head.tree, readRawRange }) ||
            getVaultId() !== review.vaultId) {
        return { ok: false, text: '核查依据或所在记忆库已经变化，请重新体检。' };
    }
    const saved = await loadLintReviews(storage, review.vaultId);
    if (getVaultId() !== review.vaultId) return { ok: false, text: '聊天已切换' };
    saved[item.key] = { outcome, reason, evidence, checkedAt: Date.now() };
    await storage.set('settings', storeKey(review.vaultId), saved);
    review.decisions[item.id] = { outcome, reason };
    await persistSession();
    return { ok: true, text: `已核实 #${item.id} 无需修改，依据不变时后续体检会单列此项；依据变化后重新出现。` };
}

export const LINT_REVIEW_TOOLS = [
    { type: 'function', function: {
        name: 'list_lint_issues', description: '分页读取本次体检选中的完整问题清单，省略 offset 直接从最早未反馈项开始，显式 offset 从 0 开始可回看任意页；工具返回下一页偏移。',
        parameters: { type: 'object', properties: { offset: { type: 'integer' }, limit: { type: 'integer' } } }
    } },
    { type: 'function', function: {
        name: 'record_lint_review', description: '逐项记录真实核查结论；仅 no_change 表示已读对应词条和必要原文、确认无需修改；needs_change（包括待确认或已修改待复检）、unable 均不忽略。',
        parameters: { type: 'object', properties: {
            id: { type: 'integer' }, outcome: { type: 'string', enum: ['no_change', 'needs_change', 'unable'] },
            reason: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' }, description: '如使用其他词条或原文作证，列出已读取的文件路径或工具返回的原文证据编号。' }
        }, required: ['id', 'outcome', 'reason'] }
    } }
];

export function lintReviewInstruction(review) {
    if (!review) return '';
    return `\n本会话是全库体检核查：${formatLintReviewProgress(review)}。初次或续跑先调用 list_lint_issues()（不传 offset，直接定位最早未反馈项），核查当前页后再调用以继续；已反馈的项目通常不必重复处理，需要时可按 offset 回看。逐项用 read_page 和必要 read_raw 确认证据后调用 record_lint_review(id, outcome, reason, evidence)。无须修改必须明确调用 no_change，不能用口头结论代替记录。待修改、已修改待复查、待用户确认均记录 needs_change；无法核实记录 unable 并继续下一项，两者都保留给下次体检而非当作解决。不要遗漏后续项，未反馈为 0 后汇总各类结果。如本轮步数耗尽，保留进度供继续。纯文本 JSON 工具形式：{"tool":"list_lint_issues","args":{}}；{"tool":"record_lint_review","args":{"id":1,"outcome":"no_change","reason":"核实原因","evidence":[]}}。`;
}

// Shared dispatcher for native and fallback turns. Review state lives outside compressed chat messages.
export function createLintAwareToolRunner({ review, tools, storage, getHead, getVaultId, persistSession }) {
    return async function run(name, args = {}) {
        if (name === 'list_lint_issues') return listLintReview(review, args);
        if (name === 'record_lint_review') return recordLintReview(review, args, {
            storage, getHead, getVaultId, readRawRange: tools.deps.readRawRange, persistSession
        });
        const result = await tools.run(name, args);
        if (result.ok && review) {
            rememberLintEvidence(review, result.reviewEvidence);
            if (result.reviewEvidence?.range) return { ...result, text: `${result.text}\n原文证据编号：${result.reviewEvidence.range}` };
        }
        return result;
    };
}
