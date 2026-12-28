// 页签：注入透视（渐进披露版：首屏仅放「场景档位 + 视角与决策开关 + 实时透视镜」，所有精细数字预算与检索权重收进带摘要的折叠面板）

import { resolveDecisionProtocol } from '../config/profile-protocol.js';
import { DEFAULT_TIER_BUDGETS } from '../read-path/view-renderer.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';

function fmtPresetChip(v) {
    if (v >= 1000 && v % 1000 === 0) return `${v / 1000}k`;
    if (v >= 1000 && v % 500 === 0) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
}

function renderNumberWithRefs({ id, label, unit = '', value, min = 0, step = 1, refs = [], hint = '', dataAttrs = '' }) {
    const numVal = Number(value);
    return `
        <div class="wc-field wc-num-ref-field">
            <label class="wc-label" for="${id}">
                <span>${esc(label)}</span>
                ${unit ? `<span class="wc-label-value">${esc(unit)}</span>` : ''}
            </label>
            <div class="wc-num-ref-row">
                <input class="wc-input wc-num-input" type="number" id="${id}" min="${min}" step="${step}" value="${esc(value)}" ${dataAttrs} />
                ${refs.length ? `
                    <div class="wc-ref-chips" role="group" aria-label="${esc(label)}参考配置">
                        ${refs.map((r) => {
                            const rv = typeof r === 'object' ? r.value : r;
                            const rl = typeof r === 'object' ? r.label : fmtPresetChip(r);
                            const active = Number.isFinite(numVal) && Math.abs(numVal - rv) < 1e-6;
                            return `<button type="button" class="wc-ref-chip${active ? ' is-active' : ''}" data-ref-for="${id}" data-ref-val="${rv}">${esc(rl)}</button>`;
                        }).join('')}
                    </div>
                ` : ''}
            </div>
            ${hint ? `<span class="wc-muted" style="font-size:12px;">${esc(hint)}</span>` : ''}
        </div>
    `;
}

const INJ_PRESETS = {
    eco: {
        label: '省 token',
        desc: '最小上下文开销，适合低预算短对话',
        injection: { pinnedBudget: 2000, recallBudget: 2500, topK: 3, historyCap: 16000, overlap: 2, maxFactsPerCharacter: 5 },
        tiers: {
            core: { label: '核心人物', tokenBudget: 1800, maxFacts: 10, foldFacts: 36 },
            major: { label: '主要角色', tokenBudget: 1000, maxFacts: 5, foldFacts: 20 },
            minor: { label: '次要配角', tokenBudget: 400, maxFacts: 3, foldFacts: 10 }
        }
    },
    balanced: {
        label: '均衡（默认）',
        desc: '出厂默认配置，日常长线稳妥平衡',
        injection: { pinnedBudget: 3500, recallBudget: 6000, topK: 5, historyCap: 28000, overlap: 4, maxFactsPerCharacter: 8 },
        tiers: structuredClone(DEFAULT_TIER_BUDGETS)
    },
    detail: {
        label: '长线细节',
        desc: '500–1000 楼推荐，显著减少人物回忆截断',
        injection: { pinnedBudget: 6000, recallBudget: 16000, topK: 8, historyCap: 48000, overlap: 4, maxFactsPerCharacter: 16 },
        tiers: {
            core: { label: '核心人物', tokenBudget: 6000, maxFacts: 25, foldFacts: 48 },
            major: { label: '主要角色', tokenBudget: 3000, maxFacts: 14, foldFacts: 28 },
            minor: { label: '次要配角', tokenBudget: 1200, maxFacts: 6, foldFacts: 12 }
        }
    },
    unbounded: {
        label: '高预算拉满',
        desc: '128k 窗口 + 64k 动态召回，基本不砍词条',
        injection: { pinnedBudget: 16000, recallBudget: 64000, topK: 12, historyCap: 128000, overlap: 4, maxFactsPerCharacter: 40 },
        tiers: {
            core: { label: '核心人物', tokenBudget: 24000, maxFacts: 60, foldFacts: 80 },
            major: { label: '主要角色', tokenBudget: 12000, maxFacts: 30, foldFacts: 48 },
            minor: { label: '次要配角', tokenBudget: 4000, maxFacts: 15, foldFacts: 24 }
        }
    }
};

export function createInjectionTab(app) {
    let simQuery = '';
    let activeInspect = null;
    let openBudgetPanel = false;
    let openWeightsPanel = false;

    const bindNumField = (root, inputId, path, { min = 0, max = Infinity, isFloat = false } = {}) => {
        const input = root.querySelector(`#${inputId}`);
        if (!input) return;
        const syncActiveChips = (curVal) => {
            root.querySelectorAll(`[data-ref-for="${inputId}"]`).forEach((btn) => {
                const rv = Number(btn.dataset.refVal);
                btn.classList.toggle('is-active', Number.isFinite(curVal) && Math.abs(curVal - rv) < 1e-6);
            });
        };
        const commit = async (rawVal) => {
            const parsed = isFloat ? parseFloat(rawVal) : Math.floor(Number(rawVal));
            if (!Number.isFinite(parsed)) return;
            const safeVal = Math.min(max, Math.max(min, parsed));
            input.value = String(safeVal);
            syncActiveChips(safeVal);
            await app.settingsStore.setPath(path, safeVal);
        };
        input.addEventListener('change', () => commit(input.value));
        root.querySelectorAll(`[data-ref-for="${inputId}"]`).forEach((btn) => {
            btn.addEventListener('click', () => commit(btn.dataset.refVal));
        });
    };

    return async function renderInjection(container) {
        const settings = app.settingsStore.get();
        const inj = settings.injection;
        const viewInspect = activeInspect || app.readPipeline.lastInspection;
        const decCfg = {
            mode: 'off',
            timeoutMs: 4500,
            skipEmbeddingWhenTriggered: true,
            ...(inj.decision || {})
        };
        const embTimeoutMs = Math.max(800, Math.min(30000, Number(inj.embeddingTimeoutMs ?? 5000) || 5000));
        const decisionProfileId = settings?.api?.activeProfiles?.decision || '';
        const decisionProfile = decisionProfileId
            ? ((settings.api.profiles || []).find((p) => p.id === decisionProfileId) || null)
            : null;
        const decisionProtocol = decisionProfile ? resolveDecisionProtocol(decisionProfile) : '';

        container.innerHTML = '';

        // ==================== 1. 首屏主区：一键档位 + 视角与决策路由开关 ====================
        const quickSec = document.createElement('section');
        quickSec.className = 'wc-section';
        quickSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">常用注入设置</h3>
                <span class="wc-tag">召回 ${fmtPresetChip(inj.recallBudget)} · topK ${inj.topK}</span>
            </div>
            <div class="wc-field">
                <span class="wc-label">一键上下文档位</span>
                <div class="wc-row">
                    ${Object.entries(INJ_PRESETS).map(([key, p]) => `
                        <button type="button" class="wc-btn" aria-pressed="${Object.entries(p.injection).every(([field, value]) => inj[field] === value) && Object.entries(p.tiers).every(([tier, spec]) => Object.entries(spec).every(([field, value]) => (inj.characterTiers || DEFAULT_TIER_BUDGETS)[tier]?.[field] === value))}" data-inj-preset="${key}" title="${esc(p.desc)}">${esc(p.label)}</button>
                    `).join('')}
                </div>
            </div>
            <div class="wc-field">
                <span class="wc-label">秘密与视角隔离</span>
                <div class="wc-segmented" role="group" aria-label="秘密注入模式">
                    <button type="button" class="wc-seg-btn" data-smode="gm" aria-pressed="${inj.secretMode === 'gm'}">GM 伏笔模式（保留暗线防剧透）</button>
                    <button type="button" class="wc-seg-btn" data-smode="pov" aria-pressed="${inj.secretMode === 'pov'}">严格 POV 模式（物理剥离秘密）</button>
                </div>
            </div>
            <div class="wc-field">
                <div class="wc-row" style="justify-content:space-between;">
                    <span class="wc-label" style="margin:0;">决策模型智能路由（可选）</span>
                    <span class="wc-tag ${decisionProfile ? 'wc-tag-ok' : ''}">
                        ${decisionProfile
                            ? `${decisionProtocol === 'gemini_decisions' ? 'Gemini Decisions' : 'LLM'} · ${esc(decisionProfile.model || decisionProfile.name)}`
                            : '未绑定模型（请到接口连接页展开配置）'}
                    </span>
                </div>
                <div class="wc-segmented" role="group" aria-label="决策模型模式">
                    <button type="button" class="wc-seg-btn" data-decmode="off" aria-pressed="${decCfg.mode === 'off'}">关闭（默认纯本地）</button>
                    <button type="button" class="wc-seg-btn" data-decmode="auto" aria-pressed="${decCfg.mode === 'auto'}">智能按需（推荐）</button>
                    <button type="button" class="wc-seg-btn" data-decmode="always" aria-pressed="${decCfg.mode === 'always'}">始终开启</button>
                </div>
            </div>
            <label class="wc-check-row" style="min-height:32px;">
                <input type="checkbox" id="wc-takeover-win" ${inj.takeoverWindow ? 'checked' : ''} />
                <span>接管阶梯式原文窗口裁剪，保护主模型 Prompt Cache</span>
            </label>
            <div class="wc-callout" style="font-size:12.5px;line-height:1.55;">
                <strong>三项边界说明：</strong>
                自动隐藏只折叠酒馆聊天历史里的旧楼层，不删 Wiki 词条；
                原文窗口上限决定发给主模型的聊天正文长度；
                Wiki 召回预算独立控制百科注入量，彼此互不挤占。
            </div>
            <label class="wc-check-row" style="min-height:32px;">
                <input type="checkbox" id="wc-character-only-mode" ${inj.injectEpisodeSummaries === false ? 'checked' : ''} />
                <span>仅注入人物状态与设定，跳过剧情摘要、进行中事件与人物历史流水账，适合搭配其他记忆插件</span>
            </label>
        `;
        quickSec.querySelectorAll('[data-inj-preset]').forEach((b) => {
            b.addEventListener('click', async () => {
                const cfg = INJ_PRESETS[b.dataset.injPreset];
                if (!cfg) return;
                await app.settingsStore.update((draft) => {
                    Object.assign(draft.injection, cfg.injection);
                    draft.injection.characterTiers = structuredClone(cfg.tiers);
                    return draft;
                });
                showToast(`已切换档位：${cfg.label}`, 'ok');
                renderInjection(container);
            });
        });
        quickSec.querySelectorAll('[data-smode]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('injection.secretMode', b.dataset.smode);
                renderInjection(container);
            });
        });
        quickSec.querySelectorAll('[data-decmode]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('injection.decision.mode', b.dataset.decmode);
                showToast(`决策路由：${b.dataset.decmode === 'off' ? '已关闭' : (b.dataset.decmode === 'auto' ? '智能按需' : '始终开启')}`);
                renderInjection(container);
            });
        });
        quickSec.querySelector('#wc-takeover-win').addEventListener('change', (e) => {
            app.settingsStore.setPath('injection.takeoverWindow', e.target.checked);
        });
        quickSec.querySelector('#wc-character-only-mode')?.addEventListener('change', async (e) => {
            const skipSummaries = e.target.checked;
            await app.settingsStore.setPath('injection.injectEpisodeSummaries', !skipSummaries);
            showToast(skipSummaries ? '已开启人物状态与设定共存模式，已跳过历史摘要与人物流水账' : '已恢复完整注入模式，包含剧情摘要与人物已知事实');
            renderInjection(container);
        });
        container.appendChild(quickSec);

        // ==================== 2. 首屏主区：实时注入透视镜 ====================
        const inspectSec = document.createElement('section');
        inspectSec.className = 'wc-section';
        const effectiveRecallBudget = viewInspect?.recallBudget || inj.recallBudget;
        const droppedHits = Array.isArray(viewInspect?.droppedHits) ? viewInspect.droppedHits : [];
        const allViewHits = Array.isArray(viewInspect?.hits) ? viewInspect.hits : [];
        const recallTruncHits = allViewHits.filter((h) => h.truncatedBy === 'recallBudget');
        const smartPrunedHits = allViewHits.filter((h) => h.trimmedBy === 'smart_prune' || h.truncatedBy === 'charSmartPrune');
        const hardTruncHits = allViewHits.filter((h) => h.trimmedBy === 'hard_truncate' || h.truncatedBy === 'charTokenBudget' || h.charBudgetTruncated);
        const hasRecallTrunc = Boolean(droppedHits.length > 0 || recallTruncHits.length > 0);
        const hasCharTrim = Boolean(smartPrunedHits.length > 0 || hardTruncHits.length > 0);
        const hasHeavyRecallTrunc = Boolean(
            droppedHits.length >= 2
            || recallTruncHits.length >= 2
            || (droppedHits.length + recallTruncHits.length > 0 && droppedHits.length + recallTruncHits.length >= Math.max(1, allViewHits.length / 2))
        );

        const winMeta = viewInspect?.windowInfo || null;
        const winStart = Number(winMeta?.windowStart ?? 0);
        const winEnd = Number(winMeta?.windowEnd ?? 0);
        const winKept = Number.isFinite(Number(winMeta?.keptCount)) ? Number(winMeta.keptCount) : Math.max(0, winEnd - winStart);
        const winTrimmed = Number(winMeta?.trimmedCount ?? winStart);
        const winTokens = Number(winMeta?.windowTokens ?? 0);
        const winOverlap = Number(winMeta?.overlap ?? inj.overlap ?? 4);
        const winHistoryCap = Number(winMeta?.historyCap ?? inj.historyCap ?? 28000);
        const winTakeover = winMeta?.takeoverWindow !== undefined ? Boolean(winMeta.takeoverWindow) : Boolean(inj.takeoverWindow);
        const narrowWindowReasons = [];
        if (viewInspect && winTakeover && winEnd > 0) {
            if (winTrimmed > 0 && (winKept <= 2 || (winOverlap >= 2 && winKept < winOverlap))) {
                narrowWindowReasons.push(`本轮已裁掉前 ${winTrimmed} 楼，仅保留最近 ${winKept} 楼，低于重叠缓冲 ${winOverlap} 楼或仅剩极少对话，当前约 ${winTokens} tok。`);
            }
            if (winTokens > winHistoryCap) {
                narrowWindowReasons.push(`当前保留楼层已达 ${winTokens} tok，超出原文窗口上限 ${winHistoryCap} tok，可能存在单条超长消息，已触发兜底保留至少最后一条。`);
            }
        }
        const hasNarrowWindow = narrowWindowReasons.length > 0;

        const formatTrimDetail = (h) => {
            const rawT = Number(h.rawTokens || 0);
            const curT = Number(h.tokens || 0);
            const capT = Number(h.charTokenBudget || 0);
            const reasonText = h.budgetCapReason === 'fair_share'
                ? `总预算吃紧触发防霸占分摊上限 ${capT} tok`
                : `触及${h.charTierLabel || '人物'}单页上限 ${capT} tok`;
            const secText = Array.isArray(h.prunedSections) && h.prunedSections.length > 0
                ? `，精简了 ${h.prunedSections.map((s) => `${s.heading}(留${s.kept}/${s.total}条)`).join('、')}`
                : '';
            const rawPart = rawT > curT ? `原 ${rawT} → ${curT} tok` : `${curT} tok`;
            return `${h.title}（${rawPart}，${reasonText}${secText}）`;
        };

        const trimNoticeLines = [];
        if (hasRecallTrunc) {
            const droppedNames = droppedHits.map((d) => `${d.title}(${d.tokens}t)`).join('、');
            const clipNames = recallTruncHits.map((h) => `${h.title}(截为${h.tokens}t)`).join('、');
            const detail = [
                clipNames ? `超长内容已截短：${clipNames}` : '',
                droppedNames ? `未装下被丢弃：${droppedNames}` : ''
            ].filter(Boolean).join('；');
            trimNoticeLines.push(`动态召回触及总预算上限 ${effectiveRecallBudget} tok${detail ? `（${detail}）` : ''}，可在下方高级预算调大「动态召回预算」。`);
        }
        if (smartPrunedHits.length > 0) {
            trimNoticeLines.push(`已按预算精简条目：${smartPrunedHits.map(formatTrimDetail).join('；')}。`);
        }
        if (hardTruncHits.length > 0) {
            trimNoticeLines.push(`单条内容超长，已截短：${hardTruncHits.map(formatTrimDetail).join('；')}。`);
        }
        const isAlreadyMaxPreset = effectiveRecallBudget >= 64000;
        const trimAdvice = isAlreadyMaxPreset
            ? '当前已开启高预算档位，如需放宽单页容量，请展开下方「高级：上下文预算、人物分级与待办休眠跨度」继续调大对应人物单页上限，或对超长角色做一次归档压缩。'
            : '可点上方「高预算拉满」，或在下方高级预算中单独调大对应项。';

        const renderHitBadge = (h) => {
            if (h.truncatedBy === 'recallBudget') return ' <span class="wc-tag wc-tag-danger">总预算截断</span>';
            if (h.trimmedBy === 'hard_truncate' || h.charBudgetTruncated) return ' <span class="wc-tag wc-tag-danger">单条截短</span>';
            if (h.trimmedBy === 'smart_prune' || h.truncatedBy === 'charSmartPrune') return ' <span class="wc-tag wc-tag-warn">智能瘦身</span>';
            return '';
        };

        const renderHitTokenCell = (h) => {
            const cap = h.charTokenBudget ? ` / ${h.charTokenBudget}` : '';
            const rawExtra = h.rawTokens && h.rawTokens > h.tokens ? ` <span class="wc-muted">(原${h.rawTokens})</span>` : '';
            return `${h.tokens}${cap}${rawExtra}`;
        };

        inspectSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">实时注入透视镜</h3>
                ${viewInspect ? `<span class="wc-tag wc-tag-ok">${viewInspect.elapsedMs.toFixed(1)}ms · ${viewInspect.totalInjectionTokens} tok</span>` : ''}
            </div>
            <div class="wc-row">
                <input class="wc-input wc-grow" id="wc-sim-query" placeholder="输入测试台词，立刻查看命中了哪些记忆与证据" value="${esc(simQuery)}" />
                <button type="button" class="wc-btn wc-btn-primary" id="wc-sim-run-btn">模拟检索</button>
                <button type="button" class="wc-btn" id="wc-last-real-btn">上一轮真实注入</button>
            </div>
            ${viewInspect ? `
                <div class="wc-metrics-bar">
                    <div class="wc-metric">
                        <span class="wc-metric-label">原文窗口</span>
                        <span class="wc-metric-val">F${viewInspect.windowInfo.windowStart}–F${viewInspect.windowInfo.windowEnd}</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">常驻快照</span>
                        <span class="wc-metric-val">${viewInspect.pinnedTokens} / ${viewInspect.pinnedBudget || inj.pinnedBudget}</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">动态召回</span>
                        <span class="wc-metric-val">${viewInspect.recallTokens} / ${effectiveRecallBudget}</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">总上下文估算</span>
                        <span class="wc-metric-val">${viewInspect.estimatedContextTokens} tok</span>
                    </div>
                </div>
                ${viewInspect?.embeddingInfo?.active ? `
                    <div class="wc-muted" style="font-size:12px;">
                        外接向量：${viewInspect.embeddingInfo.degraded
                            ? `已降级回本地（${esc(viewInspect.embeddingInfo.error || '超时')}）`
                            : (viewInspect.embeddingInfo.needsWarmup
                                ? `${esc(viewInspect.embeddingInfo.model)} 尚未构建索引`
                                : `${esc(viewInspect.embeddingInfo.model)} · 命中 ${viewInspect.embeddingInfo.hitCount} 页`)}
                    </div>
                ` : ''}
                ${viewInspect?.decisionInfo?.triggered ? `
                    <div class="wc-muted" style="font-size:12px;">
                        决策路由（${viewInspect.decisionInfo.protocol === 'gemini_decisions' ? '专化决策' : 'LLM'}）：${viewInspect.decisionInfo.degraded
                            ? `已降级（${esc(viewInspect.decisionInfo.error || '超时')} · ${viewInspect.decisionInfo.elapsedMs.toFixed(0)}ms）`
                            : `${esc(viewInspect.decisionInfo.model || '')}${viewInspect.decisionInfo.fromCache ? ' · 命中缓存' : ''} · ${viewInspect.decisionInfo.elapsedMs.toFixed(0)}ms${viewInspect.decisionInfo.expandTerms?.length ? ` · 改写[${esc(viewInspect.decisionInfo.expandTerms.join('/'))}]` : ''}${viewInspect.decisionInfo.pickPageIds?.length ? ` · 选中 ${viewInspect.decisionInfo.pickPageIds.length} 项` : ''}`}
                    </div>
                ` : ''}
                ${(viewInspect?.evidenceInfo?.quotes?.length || viewInspect?.evidenceInfo?.blocked?.length) ? `
                    <div class="wc-muted" style="font-size:12px;">
                        原文引文：${viewInspect.evidenceInfo.quotes?.length
                            ? `已注入 ${viewInspect.evidenceInfo.quotes.map((q) => `F${q.floor}(${esc(q.speaker)}, ${q.tokens}tok)`).join('、')}`
                            : '未注入'}${viewInspect.evidenceInfo.blocked?.length
                            ? ` ｜ 拦截 ${viewInspect.evidenceInfo.blocked.map((b) => `F${b.floor}:${esc(b.reason)}`).join('；')}`
                            : ''}
                    </div>
                ` : ''}
                ${hasNarrowWindow ? `
                    <div class="wc-callout wc-callout-warn" style="margin:6px 0;font-size:12.5px;line-height:1.55;">
                        <strong>原文窗口极窄，主模型可能出现“失忆”：</strong>
                        ${narrowWindowReasons.map((line) => `<div>${esc(line)}</div>`).join('')}
                        <div class="wc-muted" style="margin-top:4px;">请先调大下方「原文窗口硬上限 historyCap」，并确认没有把近期对话误隐藏；Wiki 召回预算与原文窗口相互独立。</div>
                    </div>
                ` : ''}
                ${(hasRecallTrunc || hasCharTrim) ? `
                    <div class="wc-callout ${hardTruncHits.length > 0 || hasRecallTrunc ? 'wc-callout-warn' : ''}" style="margin:6px 0;font-size:12.5px;line-height:1.55;">
                        <strong>${hasHeavyRecallTrunc ? '动态召回大量超预算被砍：' : (hardTruncHits.length > 0 || hasRecallTrunc ? '预算截断明细：' : '单页预算智能瘦身：')}</strong>
                        ${trimNoticeLines.map((line) => `<div>${esc(line)}</div>`).join('')}
                        <div class="wc-muted" style="margin-top:4px;">${esc(trimAdvice)}</div>
                    </div>
                ` : ''}
                <div class="wc-table-wrap" tabindex="0" role="region" aria-label="命中页面列表">
                    <table class="wc-table">
                        <thead>
                            <tr><th>命中词条</th><th>分类</th><th>命中原因</th><th>Token / 生效上限</th></tr>
                        </thead>
                        <tbody>
                            ${allViewHits.map((h) => `
                                <tr>
                                    <td data-label="命中词条" style="font-weight:600;">${esc(h.title)}${h.charTierLabel ? ` <span class="wc-tag">${esc(h.charTierLabel)}</span>` : ''}${renderHitBadge(h)}</td>
                                    <td data-label="分类">${esc(h.category)}</td>
                                    <td data-label="命中原因">${esc((h.reasons || []).join(' + '))}</td>
                                    <td data-label="Token" class="wc-mono">${renderHitTokenCell(h)}</td>
                                </tr>
                            `).join('') || '<tr><td colspan="4" class="wc-muted">无动态召回词条</td></tr>'}
                        </tbody>
                    </table>
                </div>
                ${viewInspect.filterReasons?.length ? `
                    <div class="wc-field">
                        <span class="wc-label">本轮过滤与降级原因</span>
                        <ul>${viewInspect.filterReasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
                    </div>` : ''}
                <div class="wc-field">
                    <span class="wc-label">最终拼装注入文本预览（${esc(viewInspect.secretMode.toUpperCase())} · depth ${viewInspect.depth}）</span>
                    <div class="wc-log-box" style="max-height:240px;">${esc(viewInspect.finalPromptPreview || '（空）')}</div>
                </div>
            ` : '<div class="wc-muted" style="font-size:12px;">输入测试台词点击「模拟检索」，可即时查看命中原因、截断情况与完整注入文本。</div>'}
        `;
        inspectSec.querySelector('#wc-sim-run-btn').addEventListener('click', async () => {
            simQuery = inspectSec.querySelector('#wc-sim-query').value;
            const res = await app.readPipeline.retrieveAndAssemble({
                queryText: simQuery,
                allMessages: app.getMessages()
            });
            activeInspect = res.inspection;
            renderInjection(container);
        });
        inspectSec.querySelector('#wc-last-real-btn').addEventListener('click', () => {
            if (!app.readPipeline.lastInspection) { showToast('尚未捕获真实发送记录'); return; }
            activeInspect = app.readPipeline.lastInspection;
            renderInjection(container);
        });
        container.appendChild(inspectSec);

        // ==================== 3. 折叠面板 1：高级精细预算、人物分级与待办休眠 ====================
        const tiers = inj.characterTiers || DEFAULT_TIER_BUDGETS;
        const TIER_META = [
            { key: 'core', label: '核心人物', desc: '主角与主要攻略/核心同伴', tokRefs: [2000, 3500, 6000, 12000, 24000], factRefs: [10, 15, 25, 40, 60] },
            { key: 'major', label: '主要角色', desc: '常驻重要配角', tokRefs: [1000, 1600, 3000, 6000, 12000], factRefs: [5, 8, 15, 25] },
            { key: 'minor', label: '次要配角', desc: '低频出场配角', tokRefs: [400, 600, 1200, 2500], factRefs: [3, 4, 8, 15] }
        ];
        const budgetSec = document.createElement('section');
        budgetSec.className = 'wc-section';
        const budgetSummary = `召回 ${fmtPresetChip(inj.recallBudget)} · 原文 ${fmtPresetChip(inj.historyCap)} · 休眠 ${inj.immediateLoopDecayFloors ?? 50}/${inj.arcLoopDecayFloors ?? 180}楼`;
        budgetSec.innerHTML = `
            <details class="wc-disclosure" id="wc-budget-details" ${openBudgetPanel ? 'open' : ''}>
                <summary>
                    <span>高级：上下文预算、人物分级与待办休眠</span>
                    <span class="wc-tag" style="margin-left:auto;">${esc(budgetSummary)}${inj.injectEpisodeSummaries === false ? ' · 仅人物状态' : ''}</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-grid-2">
                        ${renderNumberWithRefs({ id: 'wc-num-recall', label: '动态召回总预算 recallBudget', unit: 'tok', value: inj.recallBudget, min: 200, step: 500, refs: [4000, 10000, 24000, 64000, 128000] })}
                        ${renderNumberWithRefs({ id: 'wc-num-hcap', label: '原文窗口硬上限 historyCap', unit: 'tok', value: inj.historyCap, min: 1000, step: 1000, refs: [16000, 28000, 64000, 128000] })}
                        ${renderNumberWithRefs({ id: 'wc-num-pinned', label: '常驻快照预算 (canon+state)', unit: 'tok', value: inj.pinnedBudget, min: 200, step: 500, refs: [2000, 3500, 8000, 16000] })}
                        ${renderNumberWithRefs({ id: 'wc-num-topk', label: '动态召回页数 topK', unit: '页', value: inj.topK, min: 1, step: 1, refs: [4, 6, 8, 12, 20] })}
                        ${renderNumberWithRefs({ id: 'wc-num-overlap', label: '发送原文重叠缓冲 overlap', unit: '楼', value: inj.overlap, min: 0, step: 1, refs: [0, 2, 4, 6, 10] })}
                        ${renderNumberWithRefs({ id: 'wc-num-depth', label: '注入深度 depth', unit: '层', value: inj.depth, min: 0, step: 1, refs: [0, 1, 2, 4] })}
                        ${renderNumberWithRefs({ id: 'wc-num-imm-decay', label: '日常约定自动休眠跨度', unit: '楼', value: inj.immediateLoopDecayFloors ?? 50, min: 0, step: 10, refs: [0, 30, 50, 80, 120], hint: '超期退出每轮直通但不删记录；0 表示永不休眠。' })}
                        ${renderNumberWithRefs({ id: 'wc-num-arc-decay', label: '阶段目标自动休眠跨度', unit: '楼', value: inj.arcLoopDecayFloors ?? 180, min: 0, step: 20, refs: [0, 100, 180, 300], hint: '主线伏笔与置顶项豁免；0 表示永不休眠。' })}
                        ${renderNumberWithRefs({ id: 'wc-num-closed-win', label: '近期已完结防重提窗口', unit: '楼', value: inj.recentClosedLoopWindow ?? 40, min: 0, step: 10, refs: [0, 20, 40, 60], hint: '核销或作废后在此楼数内提醒主模型勿重提；0 关闭。' })}
                    </div>
                    <hr style="border:none;border-top:1px solid var(--wc-border);margin:8px 0;" />
                    <div class="wc-row" style="justify-content:space-between;">
                        <strong style="font-size:13px;">人物单页分级预算</strong>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tiers">恢复默认分级</button>
                    </div>
                    <div class="wc-tier-cards">
                        ${TIER_META.map((tm) => {
                            const cfg = tiers[tm.key] || DEFAULT_TIER_BUDGETS[tm.key];
                            return `
                                <div class="wc-tier-card">
                                    <div class="wc-tier-card-head">
                                        <strong>${esc(tm.label)}</strong>
                                        <span class="wc-muted" style="font-size:12px;">${esc(tm.desc)}</span>
                                    </div>
                                    <div class="wc-grid-3">
                                        ${renderNumberWithRefs({ id: `wc-tier-${tm.key}-tok`, label: '单页预算', unit: 'tok', value: cfg.tokenBudget, min: 200, step: 200, refs: tm.tokRefs, dataAttrs: `data-tier="${tm.key}" data-tier-field="tokenBudget"` })}
                                        ${renderNumberWithRefs({ id: `wc-tier-${tm.key}-facts`, label: '最多注入条数', unit: '条', value: cfg.maxFacts, min: 1, step: 1, refs: tm.factRefs, dataAttrs: `data-tier="${tm.key}" data-tier-field="maxFacts"` })}
                                        ${renderNumberWithRefs({ id: `wc-tier-${tm.key}-fold`, label: '自动归档阈值', unit: '条', value: cfg.foldFacts, min: 4, step: 2, refs: [12, 24, 36, 60, 80], dataAttrs: `data-tier="${tm.key}" data-tier-field="foldFacts"` })}
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>
                </div>
            </details>
        `;
        budgetSec.querySelector('#wc-budget-details').addEventListener('toggle', (e) => { openBudgetPanel = e.target.open; });
        bindNumField(budgetSec, 'wc-num-recall', 'injection.recallBudget', { min: 200 });
        bindNumField(budgetSec, 'wc-num-hcap', 'injection.historyCap', { min: 1000 });
        bindNumField(budgetSec, 'wc-num-pinned', 'injection.pinnedBudget', { min: 200 });
        bindNumField(budgetSec, 'wc-num-topk', 'injection.topK', { min: 1 });
        bindNumField(budgetSec, 'wc-num-overlap', 'injection.overlap', { min: 0 });
        bindNumField(budgetSec, 'wc-num-depth', 'injection.depth', { min: 0 });
        bindNumField(budgetSec, 'wc-num-imm-decay', 'injection.immediateLoopDecayFloors', { min: 0 });
        bindNumField(budgetSec, 'wc-num-arc-decay', 'injection.arcLoopDecayFloors', { min: 0 });
        bindNumField(budgetSec, 'wc-num-closed-win', 'injection.recentClosedLoopWindow', { min: 0 });
        const saveTierInput = async (inp, rawVal) => {
            const tk = inp.dataset.tier;
            const fld = inp.dataset.tierField;
            const val = Math.max(Number(inp.min || 1), Math.floor(Number(rawVal) || 0));
            inp.value = String(val);
            await app.settingsStore.update((draft) => {
                if (!draft.injection.characterTiers) draft.injection.characterTiers = structuredClone(DEFAULT_TIER_BUDGETS);
                if (!draft.injection.characterTiers[tk]) draft.injection.characterTiers[tk] = { ...DEFAULT_TIER_BUDGETS[tk] };
                draft.injection.characterTiers[tk][fld] = val;
                return draft;
            });
            showToast('人物分级预算已保存', 'ok');
        };
        budgetSec.querySelectorAll('input[data-tier]').forEach((inp) => {
            inp.addEventListener('change', () => saveTierInput(inp, inp.value));
            budgetSec.querySelectorAll(`[data-ref-for="${inp.id}"]`).forEach((btn) => {
                btn.addEventListener('click', () => saveTierInput(inp, btn.dataset.refVal));
            });
        });
        budgetSec.querySelector('#wc-reset-tiers').addEventListener('click', async () => {
            await app.settingsStore.setPath('injection.characterTiers', structuredClone(DEFAULT_TIER_BUDGETS));
            showToast('已恢复默认人物分级');
            renderInjection(container);
        });
        container.appendChild(budgetSec);

        // ==================== 4. 折叠面板 2：检索权重、决策超时防 429 与包裹指令 ====================
        const weightSec = document.createElement('section');
        weightSec.className = 'wc-section';
        weightSec.innerHTML = `
            <details class="wc-disclosure" id="wc-weight-details" ${openWeightsPanel ? 'open' : ''}>
                <summary>
                    <span>高级：检索权重、超时上限与包裹指令</span>
                    <span class="wc-tag" style="margin-left:auto;">向量 ${embTimeoutMs}ms · 决策 ${decCfg.timeoutMs}ms</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-grid-2">
                        ${renderNumberWithRefs({ id: 'wc-num-bm25', label: 'BM25 关键词权重', value: inj.bm25Weight, min: 0, step: 0.1, refs: [0.5, 1.0, 1.5, 2.0] })}
                        ${renderNumberWithRefs({ id: 'wc-num-vecw', label: '语义向量权重', value: inj.vectorWeight ?? 0.6, min: 0, step: 0.1, refs: [0.3, 0.6, 1.0, 1.5] })}
                        ${renderNumberWithRefs({ id: 'wc-num-gboost', label: '双链图一跳加权', value: inj.graphNeighborBoost, min: 0, step: 0.05, refs: [0, 0.1, 0.2, 0.4] })}
                        ${renderNumberWithRefs({ id: 'wc-num-emb-timeout', label: '前台向量检索超时上限', unit: 'ms', value: embTimeoutMs, min: 800, max: 30000, step: 500, refs: [2500, 5000, 10000, 20000] })}
                        ${renderNumberWithRefs({ id: 'wc-num-dec-timeout', label: '决策模型硬超时上限', unit: 'ms', value: decCfg.timeoutMs, min: 800, max: 30000, step: 500, refs: [3000, 5000, 10000, 20000] })}
                    </div>
                    <label class="wc-check-row">
                        <input type="checkbox" id="wc-dec-skip-emb" ${decCfg.skipEmbeddingWhenTriggered ? 'checked' : ''} />
                        <span>同厂商端点触发决策时跳过前台向量请求（跨厂商自动双开，同端点防 429 限流）</span>
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">注入外层标签名</span>
                        <input class="wc-input wc-mono" id="wc-wrap-tag" value="${esc(inj.wrapperTag || 'memory_archive')}" />
                    </label>
                    <label class="wc-field">
                        <span class="wc-label">包裹元指令</span>
                        <textarea class="wc-textarea" id="wc-wrap-inst" rows="2">${esc(inj.wrapperInstruction || '')}</textarea>
                    </label>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-save-wrap">保存包裹配置</button>
                    </div>
                </div>
            </details>
        `;
        weightSec.querySelector('#wc-weight-details').addEventListener('toggle', (e) => { openWeightsPanel = e.target.open; });
        bindNumField(weightSec, 'wc-num-bm25', 'injection.bm25Weight', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-vecw', 'injection.vectorWeight', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-gboost', 'injection.graphNeighborBoost', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-emb-timeout', 'injection.embeddingTimeoutMs', { min: 800, max: 30000 });
        bindNumField(weightSec, 'wc-num-dec-timeout', 'injection.decision.timeoutMs', { min: 800, max: 30000 });
        weightSec.querySelector('#wc-dec-skip-emb')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('injection.decision.skipEmbeddingWhenTriggered', e.target.checked);
        });
        weightSec.querySelector('#wc-save-wrap').addEventListener('click', async () => {
            const tag = weightSec.querySelector('#wc-wrap-tag').value.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'memory_archive';
            const inst = weightSec.querySelector('#wc-wrap-inst').value.trim();
            await app.settingsStore.update((draft) => {
                draft.injection.wrapperTag = tag;
                draft.injection.wrapperInstruction = inst;
                return draft;
            });
            showToast('包裹配置已保存', 'ok');
        });
        container.appendChild(weightSec);
    };
}
