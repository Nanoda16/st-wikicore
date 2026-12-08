// 页签：注入预算与实时透视镜（GM/POV 模式、直接数字输入与快捷参考档位并行、无硬上限预算、透视镜截断原因诊断）

import { DEFAULT_TIER_BUDGETS } from '../read-path/view-renderer.js';
import { showToast } from './workspace-dialog.js';

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function fmtPresetChip(v) {
    if (v >= 1000 && v % 1000 === 0) return `${v / 1000}k`;
    if (v >= 1000 && v % 500 === 0) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
}

// 渲染「直接填数字 + 快捷参考档位」并行控件（不设人为 max 上限）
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
        label: '长线细节优先',
        desc: '500–1000 楼推荐，显著减少人物回忆被截断',
        injection: { pinnedBudget: 6000, recallBudget: 16000, topK: 8, historyCap: 48000, overlap: 4, maxFactsPerCharacter: 16 },
        tiers: {
            core: { label: '核心人物', tokenBudget: 6000, maxFacts: 25, foldFacts: 48 },
            major: { label: '主要角色', tokenBudget: 3000, maxFacts: 14, foldFacts: 28 },
            minor: { label: '次要配角', tokenBudget: 1200, maxFacts: 6, foldFacts: 12 }
        }
    },
    unbounded: {
        label: '高预算拉满（超长线）',
        desc: '不在乎预算上限，128k 窗口 + 64k 动态召回，基本不砍词条',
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
    let showWeights = false;

    return async function renderInjection(container) {
        const settings = app.settingsStore.get();
        const inj = settings.injection;
        const viewInspect = activeInspect || app.readPipeline.lastInspection;

        container.innerHTML = '';

        // 0. 一键参考配置（套用后下方任意数字都还能直接手填，如 128000）
        const presetSec = document.createElement('section');
        presetSec.className = 'wc-section';
        presetSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">一键参考配置（可先点档位，再直接改下方任意数字）</h3>
            </div>
            <div class="wc-row">
                ${Object.entries(INJ_PRESETS).map(([key, p]) => `
                    <button type="button" class="wc-btn" data-inj-preset="${key}" title="${esc(p.desc)}">${esc(p.label)}</button>
                `).join('')}
            </div>
            <div class="wc-muted" style="margin-top:6px;line-height:1.6;">
                点上方按钮会同步更新「总召回预算」与「人物分级单页上限」；如果玩到 500–1000+ 楼且不在乎预算上限，可以直接选「高预算拉满」，或在下方任意框内手填大数字（如 128000）。
            </div>
        `;
        presetSec.querySelectorAll('[data-inj-preset]').forEach((b) => {
            b.addEventListener('click', async () => {
                const cfg = INJ_PRESETS[b.dataset.injPreset];
                if (!cfg) return;
                await app.settingsStore.update((draft) => {
                    Object.assign(draft.injection, cfg.injection);
                    draft.injection.characterTiers = structuredClone(cfg.tiers);
                    return draft;
                });
                showToast(`已应用参考配置：${cfg.label}`);
                renderInjection(container);
            });
        });
        container.appendChild(presetSec);

        // 1. 秘密与认知模式 + 阶梯式原文窗口与总预算（全数字输入 + 参考档位，无上限锁）
        const modeSec = document.createElement('section');
        modeSec.className = 'wc-section';
        modeSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">认知隔离与上下文预算（支持手填任意上限）</h3>
            </div>
            <div class="wc-segmented" role="group" aria-label="秘密注入模式">
                <button type="button" class="wc-seg-btn" data-smode="gm" aria-pressed="${inj.secretMode === 'gm'}">GM 伏笔模式（注入秘密并警告禁剧透）</button>
                <button type="button" class="wc-seg-btn" data-smode="pov" aria-pressed="${inj.secretMode === 'pov'}">严格角色 POV 模式（物理剥离秘密）</button>
            </div>
            <label class="wc-check-row">
                <input type="checkbox" id="wc-takeover-win" ${inj.takeoverWindow ? 'checked' : ''} />
                <span>接管阶梯式原文窗口裁剪（同批次内锚定起点不动，保护 Prompt Cache）</span>
            </label>
            <div class="wc-grid-2">
                ${renderNumberWithRefs({
                    id: 'wc-num-recall',
                    label: '动态召回总预算 recallBudget',
                    unit: 'tok',
                    value: inj.recallBudget,
                    min: 200,
                    step: 500,
                    refs: [4000, 10000, 24000, 64000, 128000],
                    hint: '每轮所有召回词条合计上限；如果人物记忆被砍，优先把这里调大。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-hcap',
                    label: '原文窗口硬上限 historyCap',
                    unit: 'tok',
                    value: inj.historyCap,
                    min: 1000,
                    step: 1000,
                    refs: [16000, 28000, 64000, 128000],
                    hint: '最近未隐藏原文最多保留多少 token，超出后按 4 楼步长裁剪。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-pinned',
                    label: '常驻快照预算 (canon+state)',
                    unit: 'tok',
                    value: inj.pinnedBudget,
                    min: 200,
                    step: 500,
                    refs: [2000, 3500, 8000, 16000, 32000],
                    hint: '世界观设定 + 当前场景快照每轮常驻上限。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-topk',
                    label: '动态召回页数 topK',
                    unit: '页',
                    value: inj.topK,
                    min: 1,
                    step: 1,
                    refs: [4, 6, 8, 12, 20],
                    hint: '每轮最多召回多少页人物/地点/设定词条（未了之事不占名额）。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-overlap',
                    label: '发送原文重叠缓冲 overlap',
                    unit: '楼',
                    value: inj.overlap,
                    min: 0,
                    step: 1,
                    refs: [0, 2, 4, 6, 10],
                    hint: '已编译楼层在发给主模型时额外保留最近几楼原文（与自动隐藏楼层数独立）。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-depth',
                    label: '注入深度 depth',
                    unit: '层',
                    value: inj.depth,
                    min: 0,
                    step: 1,
                    refs: [0, 1, 2, 4],
                    hint: '动态记忆插入到对话末尾往上数第几条，0 表示紧贴最新消息。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-imm-decay',
                    label: '日常约定自动休眠跨度',
                    unit: '楼',
                    value: inj.immediateLoopDecayFloors ?? 50,
                    min: 0,
                    step: 10,
                    refs: [0, 30, 50, 80, 120],
                    hint: '日常小约定超过该楼数无进展时退出每轮直通，不删记录，主动提起仍可召回；填 0 永不休眠。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-arc-decay',
                    label: '阶段目标自动休眠跨度',
                    unit: '楼',
                    value: inj.arcLoopDecayFloors ?? 180,
                    min: 0,
                    step: 20,
                    refs: [0, 100, 180, 300],
                    hint: '篇章目标超过该楼数无进展时退出每轮直通，主线伏笔与置顶项豁免；填 0 永不休眠。'
                })}
                ${renderNumberWithRefs({
                    id: 'wc-num-closed-win',
                    label: '近期已完结防重提窗口',
                    unit: '楼',
                    value: inj.recentClosedLoopWindow ?? 40,
                    min: 0,
                    step: 10,
                    refs: [0, 20, 40, 60],
                    hint: '约定兑现或作废后在此楼数内顺带提醒主模型勿再重提；填 0 关闭。'
                })}
            </div>
        `;

        modeSec.querySelectorAll('[data-smode]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('injection.secretMode', b.dataset.smode);
                renderInjection(container);
            });
        });
        modeSec.querySelector('#wc-takeover-win').addEventListener('change', (e) => {
            app.settingsStore.setPath('injection.takeoverWindow', e.target.checked);
        });

        const bindNumField = (root, inputId, path, { min = 0, isFloat = false } = {}) => {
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
                const safeVal = Math.max(min, parsed);
                input.value = String(safeVal);
                syncActiveChips(safeVal);
                await app.settingsStore.setPath(path, safeVal);
            };
            input.addEventListener('change', () => commit(input.value));
            root.querySelectorAll(`[data-ref-for="${inputId}"]`).forEach((btn) => {
                btn.addEventListener('click', () => commit(btn.dataset.refVal));
            });
        };

        bindNumField(modeSec, 'wc-num-recall', 'injection.recallBudget', { min: 200 });
        bindNumField(modeSec, 'wc-num-hcap', 'injection.historyCap', { min: 1000 });
        bindNumField(modeSec, 'wc-num-pinned', 'injection.pinnedBudget', { min: 200 });
        bindNumField(modeSec, 'wc-num-topk', 'injection.topK', { min: 1 });
        bindNumField(modeSec, 'wc-num-overlap', 'injection.overlap', { min: 0 });
        bindNumField(modeSec, 'wc-num-depth', 'injection.depth', { min: 0 });
        bindNumField(modeSec, 'wc-num-imm-decay', 'injection.immediateLoopDecayFloors', { min: 0 });
        bindNumField(modeSec, 'wc-num-arc-decay', 'injection.arcLoopDecayFloors', { min: 0 });
        bindNumField(modeSec, 'wc-num-closed-win', 'injection.recentClosedLoopWindow', { min: 0 });
        container.appendChild(modeSec);

        // 1.5 可选条件式决策模型路由（全部控制收拢在工作台 UI，不向主界面外加按钮）
        const decCfg = {
            mode: 'off',
            timeoutMs: 2800,
            skipEmbeddingWhenTriggered: true,
            ...(inj.decision || {})
        };
        const decisionProfileId = settings?.api?.activeProfiles?.decision || '';
        const decisionProfile = decisionProfileId ? app.settingsStore.getProfileById(decisionProfileId) : null;
        const decSec = document.createElement('section');
        decSec.className = 'wc-section';
        decSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">决策模型智能路由（可选）</h3>
                <span class="wc-tag">${decisionProfile?.model ? esc(decisionProfile.model) : '未绑定模型（请去接口连接绑定）'}</span>
            </div>
            <div class="wc-segmented" role="group" aria-label="决策模型模式">
                <button type="button" class="wc-seg-btn" data-decmode="off" aria-pressed="${decCfg.mode === 'off'}">关闭（默认纯本地）</button>
                <button type="button" class="wc-seg-btn" data-decmode="auto" aria-pressed="${decCfg.mode === 'auto'}">智能按需（推荐常开）</button>
                <button type="button" class="wc-seg-btn" data-decmode="always" aria-pressed="${decCfg.mode === 'always'}">始终开启（每轮把关）</button>
            </div>
            <div class="wc-muted" style="font-size:12px;line-height:1.6;">
                智能按需模式下，平时正常推进直接走本地零等待；只有出现“上次你答应的那个”这类隐晦指代或本地拿不准时，才请轻量模型花 1–2 秒改写检索词回喂本地引擎二次捞取，重刷 Swipe 自动复用缓存。
            </div>
            <div class="wc-grid-2" style="margin-top:8px;">
                ${renderNumberWithRefs({
                    id: 'wc-num-dec-timeout',
                    label: '前台决策硬超时上限',
                    unit: 'ms',
                    value: decCfg.timeoutMs,
                    min: 800,
                    step: 200,
                    refs: [1800, 2800, 3500, 5000],
                    hint: '超时立刻取消请求并无缝放行本地检索结果，绝不卡死发送。'
                })}
                <label class="wc-check-row" style="align-self:center;">
                    <input type="checkbox" id="wc-dec-skip-emb" ${decCfg.skipEmbeddingWhenTriggered ? 'checked' : ''} />
                    <span>本轮触发决策时跳过前台向量请求（防止反代中转并发 429 撞车）</span>
                </label>
            </div>
        `;
        decSec.querySelectorAll('[data-decmode]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.setPath('injection.decision.mode', b.dataset.decmode);
                showToast(`已切换决策模型为：${b.dataset.decmode === 'off' ? '关闭' : (b.dataset.decmode === 'auto' ? '智能按需' : '始终开启')}`);
                renderInjection(container);
            });
        });
        bindNumField(decSec, 'wc-num-dec-timeout', 'injection.decision.timeoutMs', { min: 800 });
        decSec.querySelector('#wc-dec-skip-emb')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('injection.decision.skipEmbeddingWhenTriggered', e.target.checked);
        });
        container.appendChild(decSec);

        // 2. 人物重要度三级差异化预算（取消硬上限，数字框 + 快捷参考档位并行）
        const tiers = inj.characterTiers || DEFAULT_TIER_BUDGETS;
        const tierList = [
            {
                key: 'core',
                title: '核心人物（主角 / 主女主）',
                data: { ...DEFAULT_TIER_BUDGETS.core, ...(tiers.core || {}) },
                tokenRefs: [3500, 8000, 16000, 32000, 128000],
                factRefs: [15, 30, 60, 200]
            },
            {
                key: 'major',
                title: '主要角色（常驻重要配角，默认）',
                data: { ...DEFAULT_TIER_BUDGETS.major, ...(tiers.major || {}) },
                tokenRefs: [1600, 4000, 8000, 16000],
                factRefs: [8, 16, 30, 100]
            },
            {
                key: 'minor',
                title: '次要配角（低频 / 辅助角色）',
                data: { ...DEFAULT_TIER_BUDGETS.minor, ...(tiers.minor || {}) },
                tokenRefs: [600, 1500, 3000, 6000],
                factRefs: [4, 8, 16, 40]
            }
        ];
        const tierSec = document.createElement('section');
        tierSec.className = 'wc-section';
        tierSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">人物单页分级预算（单页 Token 上限 · 精选事实条数）</h3>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tiers">恢复默认分级</button>
            </div>
            <div class="wc-muted">在「Wiki 知识库」可为每个角色切换「核心 / 主要 / 次要」。单页预算与上方「动态召回总预算」共同生效：想让长线人物不被砍，需同时保证这里的单页上限与上方总预算足够大（可直接手填 32000、128000 等）。</div>
            <div class="wc-list">
                ${tierList.map((t) => `
                    <div class="wc-section-block" style="border-top:none;padding:10px 0;">
                        <div style="font-weight:600;font-size:14px;margin-bottom:6px;">${esc(t.title)}</div>
                        <div class="wc-grid-2">
                            ${renderNumberWithRefs({
                                id: `wc-tier-${t.key}-tok`,
                                label: '单页注入上限',
                                unit: 'tok',
                                value: t.data.tokenBudget,
                                min: 150,
                                step: 500,
                                refs: t.tokenRefs,
                                dataAttrs: `data-tier="${t.key}" data-field="tokenBudget"`
                            })}
                            ${renderNumberWithRefs({
                                id: `wc-tier-${t.key}-facts`,
                                label: '注入精选事实',
                                unit: '条',
                                value: t.data.maxFacts,
                                min: 1,
                                step: 1,
                                refs: t.factRefs,
                                dataAttrs: `data-tier="${t.key}" data-field="maxFacts"`
                            })}
                        </div>
                    </div>
                `).join('')}
            </div>
        `;
        const saveTierInput = async (inp, rawVal) => {
            const tk = inp.dataset.tier;
            const fld = inp.dataset.field;
            const minVal = fld === 'tokenBudget' ? 150 : 1;
            const parsed = Math.floor(Number(rawVal));
            if (!Number.isFinite(parsed)) return;
            const val = Math.max(minVal, parsed);
            inp.value = String(val);
            tierSec.querySelectorAll(`[data-ref-for="${inp.id}"]`).forEach((btn) => {
                btn.classList.toggle('is-active', Number(btn.dataset.refVal) === val);
            });
            await app.settingsStore.update((draft) => {
                if (!draft.injection.characterTiers) {
                    draft.injection.characterTiers = structuredClone(DEFAULT_TIER_BUDGETS);
                }
                if (!draft.injection.characterTiers[tk]) {
                    draft.injection.characterTiers[tk] = { ...DEFAULT_TIER_BUDGETS[tk] };
                }
                draft.injection.characterTiers[tk][fld] = val;
                return draft;
            });
            showToast('人物分级预算已保存', 'ok');
        };
        tierSec.querySelectorAll('input[data-tier]').forEach((inp) => {
            inp.addEventListener('change', () => saveTierInput(inp, inp.value));
            tierSec.querySelectorAll(`[data-ref-for="${inp.id}"]`).forEach((btn) => {
                btn.addEventListener('click', () => saveTierInput(inp, btn.dataset.refVal));
            });
        });
        tierSec.querySelector('#wc-reset-tiers').addEventListener('click', async () => {
            await app.settingsStore.setPath('injection.characterTiers', structuredClone(DEFAULT_TIER_BUDGETS));
            showToast('已恢复默认人物分级预算');
            renderInjection(container);
        });
        container.appendChild(tierSec);

        // 3. 实时注入透视镜（提前到检索权重上方，方便调完预算立刻模拟验证）
        const inspectSec = document.createElement('section');
        inspectSec.className = 'wc-section';
        const effectiveRecallBudget = viewInspect?.recallBudget || inj.recallBudget;
        const droppedHits = Array.isArray(viewInspect?.droppedHits) ? viewInspect.droppedHits : [];
        const hasRecallTrunc = Boolean(
            droppedHits.length > 0 ||
            (viewInspect?.hits || []).some((h) => h.truncatedBy === 'recallBudget')
        );
        const hasCharTrunc = Boolean(
            (viewInspect?.hits || []).some((h) => h.truncatedBy === 'charTokenBudget' || h.charBudgetTruncated)
        );

        inspectSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">实时注入透视镜</h3>
                ${viewInspect ? `<span class="wc-tag wc-tag-ok">耗时 ${viewInspect.elapsedMs.toFixed(2)}ms · 总注入 ${viewInspect.totalInjectionTokens} tok</span>` : ''}
            </div>
            <div class="wc-row">
                <input class="wc-input wc-grow" id="wc-sim-query" placeholder="输入任意测试台词，毫秒级查看命中的记忆与预算使用情况" value="${esc(simQuery)}" />
                <button type="button" class="wc-btn wc-btn-primary" id="wc-sim-run-btn">模拟检索</button>
                <button type="button" class="wc-btn" id="wc-last-real-btn">上一轮真实注入</button>
            </div>
            ${viewInspect ? `
                <div class="wc-metrics-bar">
                    <div class="wc-metric">
                        <span class="wc-metric-label">阶梯窗口起点</span>
                        <span class="wc-metric-val">F${viewInspect.windowInfo.windowStart}–F${viewInspect.windowInfo.windowEnd}</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">常驻快照</span>
                        <span class="wc-metric-val">${viewInspect.pinnedTokens} / ${viewInspect.pinnedBudget || inj.pinnedBudget} tok</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">动态召回</span>
                        <span class="wc-metric-val">${viewInspect.recallTokens} / ${effectiveRecallBudget} tok</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">总上下文估算</span>
                        <span class="wc-metric-val">${viewInspect.estimatedContextTokens} tok</span>
                    </div>
                </div>
                ${viewInspect?.embeddingInfo?.active ? `
                    <div class="wc-muted" style="font-size:12px;margin:4px 0;">
                        外接向量状态：${viewInspect.embeddingInfo.degraded
                            ? `已降级回本地检索（${esc(viewInspect.embeddingInfo.error || '超时')}）`
                            : (viewInspect.embeddingInfo.needsWarmup
                                ? `已绑定 ${esc(viewInspect.embeddingInfo.model)}，尚未构建向量索引（请前往「接口连接」点击构建）`
                                : `${esc(viewInspect.embeddingInfo.model)} · ${viewInspect.embeddingInfo.dim} 维 · 语义命中 ${viewInspect.embeddingInfo.hitCount} 页`)}
                    </div>
                ` : ''}
                ${viewInspect?.decisionInfo?.triggered ? `
                    <div class="wc-muted" style="font-size:12px;margin:4px 0;">
                        决策模型路由：${viewInspect.decisionInfo.degraded
                            ? `已降级放行本地结果（${esc(viewInspect.decisionInfo.error || '超时')} · ${viewInspect.decisionInfo.elapsedMs.toFixed(0)}ms）`
                            : `${esc(viewInspect.decisionInfo.model || '决策模型')}${viewInspect.decisionInfo.fromCache ? ' · 命中 Swipe 缓存' : ''} · ${viewInspect.decisionInfo.elapsedMs.toFixed(0)}ms · 触发(${esc((viewInspect.decisionInfo.gateReasons || []).join('/') || viewInspect.decisionInfo.mode)})${viewInspect.decisionInfo.expandTerms?.length ? ` · 改写词[${esc(viewInspect.decisionInfo.expandTerms.join(' / '))}]` : ''}${viewInspect.decisionInfo.pickPageIds?.length ? ` · 指名 ${viewInspect.decisionInfo.pickPageIds.length} 项` : ''}`}
                    </div>
                ` : ''}
                ${(viewInspect?.evidenceInfo?.quotes?.length || viewInspect?.evidenceInfo?.blocked?.length) ? `
                    <div class="wc-muted" style="font-size:12px;margin:4px 0;">
                        原文引文证据：${viewInspect.evidenceInfo.quotes?.length
                            ? `已注入 ${viewInspect.evidenceInfo.quotes.map((q) => `F${q.floor}（${esc(q.speaker)}，${q.tokens} tok）`).join('、')}`
                            : '未注入原文引文'}${viewInspect.evidenceInfo.blocked?.length
                            ? ` ｜ 已拦截 ${viewInspect.evidenceInfo.blocked.map((b) => `F${b.floor}：${esc(b.reason)}`).join('；')}`
                            : ''}
                    </div>
                ` : ''}
                ${(hasRecallTrunc || hasCharTrunc) ? `
                    <div class="wc-callout wc-callout-warn" style="margin:6px 0;">
                        <strong>检测到预算截断：</strong>
                        ${hasRecallTrunc ? `动态召回已触及总预算（${effectiveRecallBudget} tok）${droppedHits.length ? `，另有 ${droppedHits.length} 页未装下（${droppedHits.map((d) => esc(d.title)).join('、')}）` : ''}，可在上方调大「动态召回总预算 recallBudget」。` : ''}
                        ${hasCharTrunc ? '部分人物词条触及单页上限，可在上方「人物单页分级预算」中调大对应级别的单页 Token 上限。' : ''}
                    </div>
                ` : ''}
                <div class="wc-table-wrap" tabindex="0" role="region" aria-label="命中页面列表">
                    <table class="wc-table">
                        <thead>
                            <tr>
                                <th>命中词条</th>
                                <th>分类</th>
                                <th>命中原因</th>
                                <th>Token / 预算</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${viewInspect.hits.map((h) => {
                                const truncTag = h.truncatedBy === 'recallBudget'
                                    ? ' <span class="wc-tag wc-tag-warn">触及总召回预算</span>'
                                    : ((h.truncatedBy === 'charTokenBudget' || h.charBudgetTruncated)
                                        ? ' <span class="wc-tag wc-tag-warn">触及单页上限</span>'
                                        : '');
                                return `
                                    <tr>
                                        <td data-label="命中词条" style="font-weight:600;">${esc(h.title)}${h.charTierLabel ? ` <span class="wc-tag">${esc(h.charTierLabel)}</span>` : ''}${truncTag}</td>
                                        <td data-label="分类">${esc(h.category)}</td>
                                        <td data-label="命中原因">${esc((h.reasons || []).join(' + '))}</td>
                                        <td data-label="Token / 预算" class="wc-mono">${h.tokens}${h.charTokenBudget ? ` / ${h.charTokenBudget}` : ''}</td>
                                    </tr>
                                `;
                            }).join('') || '<tr><td colspan="4" class="wc-muted">无动态召回词条</td></tr>'}
                        </tbody>
                    </table>
                </div>
                <div class="wc-field">
                    <span class="wc-label">最终拼装注入文本预览（${esc(viewInspect.secretMode.toUpperCase())} 模式 · depth ${viewInspect.depth}）</span>
                    <div class="wc-log-box" style="max-height:260px;">${esc(viewInspect.finalPromptPreview || '（空）')}</div>
                </div>
            ` : '<div class="wc-muted">输入测试台词并点击「模拟检索」，即可毫秒级查看命中原因、是否触发截断以及最终注入文本。</div>'}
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
            if (!app.readPipeline.lastInspection) {
                showToast('尚未捕获真实发送记录，可先点击模拟检索');
                return;
            }
            activeInspect = app.readPipeline.lastInspection;
            renderInjection(container);
        });
        container.appendChild(inspectSec);

        // 4. 检索权重与包裹元指令（低频参数收进原生折叠面板，同样改为数字框 + 参考档位）
        const weightSec = document.createElement('section');
        weightSec.className = 'wc-section';
        weightSec.innerHTML = `
            <details class="wc-disclosure" id="wc-weight-details" ${showWeights ? 'open' : ''}>
                <summary>高级设置：检索权重与包裹指令</summary>
                <div class="wc-disclosure-body">
                    <div class="wc-grid-2">
                        ${renderNumberWithRefs({
                            id: 'wc-num-bm25',
                            label: 'BM25 关键词权重',
                            value: inj.bm25Weight,
                            min: 0,
                            step: 0.1,
                            refs: [0.5, 1.0, 1.5, 2.0]
                        })}
                        ${renderNumberWithRefs({
                            id: 'wc-num-vecw',
                            label: '语义向量权重（本地与外接共用）',
                            value: inj.vectorWeight ?? 0.6,
                            min: 0,
                            step: 0.1,
                            refs: [0.3, 0.6, 1.0, 1.5]
                        })}
                        ${renderNumberWithRefs({
                            id: 'wc-num-gboost',
                            label: '双链图一跳加权',
                            value: inj.graphNeighborBoost,
                            min: 0,
                            step: 0.05,
                            refs: [0, 0.1, 0.2, 0.4]
                        })}
                        ${renderNumberWithRefs({
                            id: 'wc-num-maxfacts',
                            label: '未分级默认事实上限',
                            unit: '条',
                            value: inj.maxFactsPerCharacter,
                            min: 1,
                            step: 1,
                            refs: [8, 16, 30, 60]
                        })}
                    </div>
                    <div class="wc-grid-2">
                        <label class="wc-field">
                            <span class="wc-label">XML 包裹标签名</span>
                            <input class="wc-input" id="wc-wrap-tag" value="${esc(inj.wrapperTag)}" />
                        </label>
                        <label class="wc-field">
                            <span class="wc-label">防复述元指令（注入时放在记忆档案最前面的说明文字）</span>
                            <textarea class="wc-textarea" id="wc-wrap-inst" rows="4">${esc(inj.wrapperInstruction)}</textarea>
                        </label>
                    </div>
                </div>
            </details>
        `;
        weightSec.querySelector('#wc-weight-details').addEventListener('toggle', (e) => {
            showWeights = e.target.open;
        });
        bindNumField(weightSec, 'wc-num-bm25', 'injection.bm25Weight', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-vecw', 'injection.vectorWeight', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-gboost', 'injection.graphNeighborBoost', { min: 0, isFloat: true });
        bindNumField(weightSec, 'wc-num-maxfacts', 'injection.maxFactsPerCharacter', { min: 1, isFloat: false });
        weightSec.querySelector('#wc-wrap-tag').addEventListener('change', (e) => app.settingsStore.setPath('injection.wrapperTag', e.target.value.trim() || 'memory_archive'));
        weightSec.querySelector('#wc-wrap-inst').addEventListener('change', (e) => app.settingsStore.setPath('injection.wrapperInstruction', e.target.value));
        container.appendChild(weightSec);
    };
}
