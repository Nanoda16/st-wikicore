// 页签 5：注入预算与实时透视镜（GM/POV 模式、阶梯窗口与预算滑块、检索权重、10ms 模拟检索与上一轮详情）

import { DEFAULT_TIER_BUDGETS } from '../read-path/view-renderer.js';
import { showToast } from './workspace-dialog.js';

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function createInjectionTab(app) {
    let simQuery = '';
    let activeInspect = null;

    return async function renderInjection(container) {
        const settings = app.settingsStore.get();
        const inj = settings.injection;
        const viewInspect = activeInspect || app.readPipeline.lastInspection;

        container.innerHTML = '';

        // 1. 秘密与认知模式 + 阶梯式原文窗口预算
        const modeSec = document.createElement('section');
        modeSec.className = 'wc-section';
        modeSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">秘密与认知边界模式</h3>
            </div>
            <div class="wc-segmented" role="group" aria-label="秘密注入模式">
                <button type="button" class="wc-seg-btn" data-smode="gm" aria-pressed="${inj.secretMode === 'gm'}">GM 伏笔模式（注入秘密并强警告禁剧透）</button>
                <button type="button" class="wc-seg-btn" data-smode="pov" aria-pressed="${inj.secretMode === 'pov'}">严格角色 POV 模式（物理剥离秘密）</button>
            </div>
            <label class="wc-check-row">
                <input type="checkbox" id="wc-takeover-win" ${inj.takeoverWindow ? 'checked' : ''} />
                <span>接管阶梯式原文窗口裁剪（同批次内锚定 windowStart 不动，保护 Prompt Cache）</span>
            </label>
            <div class="wc-grid-2">
                <label class="wc-field">
                    <span class="wc-label"><span>重叠缓冲楼数 overlap</span><span class="wc-label-value" id="wc-val-overlap">${inj.overlap} 楼</span></span>
                    <input class="wc-range" type="range" id="wc-rng-overlap" min="0" max="12" step="1" value="${inj.overlap}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>原文窗口硬上限 historyCap</span><span class="wc-label-value" id="wc-val-hcap">${inj.historyCap} tok</span></span>
                    <input class="wc-range" type="range" id="wc-rng-hcap" min="4000" max="60000" step="1000" value="${inj.historyCap}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>常驻快照预算 (canon+state)</span><span class="wc-label-value" id="wc-val-pinned">${inj.pinnedBudget} tok</span></span>
                    <input class="wc-range" type="range" id="wc-rng-pinned" min="800" max="12000" step="200" value="${inj.pinnedBudget}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>动态召回总预算 recallBudget</span><span class="wc-label-value" id="wc-val-recall">${inj.recallBudget} tok</span></span>
                    <input class="wc-range" type="range" id="wc-rng-recall" min="1000" max="24000" step="200" value="${inj.recallBudget}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>动态召回页数 topK</span><span class="wc-label-value" id="wc-val-topk">${inj.topK} 页</span></span>
                    <input class="wc-range" type="range" id="wc-rng-topk" min="1" max="12" step="1" value="${inj.topK}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>注入深度 depth</span><span class="wc-label-value" id="wc-val-depth">depth ${inj.depth}</span></span>
                    <input class="wc-range" type="range" id="wc-rng-depth" min="0" max="10" step="1" value="${inj.depth}" />
                </label>
            </div>
            <div class="wc-muted" style="margin-top:8px;line-height:1.7;">
                名词翻译：<br />
                · 重叠缓冲：已编译的楼也会再带最后几楼原文，免得话说一半被切断。<br />
                · 原文窗口硬上限：最近原文最多保留多少 token，超了从前面按段切掉。<br />
                · 常驻快照预算：世界观设定 + 当前场景这块每轮都带的内容，最多多大。<br />
                · 动态召回总预算：每轮按话题找回来的记忆，总共最多多大。<br />
                · 动态召回页数：每轮最多带几页词条进去。<br />
                · 注入深度：这包记忆插在对话往上数第几条的位置，0 是紧贴最新消息。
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

        const bindRange = (rngId, valId, path, suffix, isFloat = false) => {
            const el = modeSec.querySelector(rngId);
            const valEl = modeSec.querySelector(valId);
            el.addEventListener('input', () => {
                valEl.textContent = `${el.value}${suffix}`;
            });
            el.addEventListener('change', async () => {
                await app.settingsStore.setPath(path, isFloat ? parseFloat(el.value) : Number(el.value));
            });
        };
        // 0. 一键预设（先套个大概，再用下面的滑杆微调）
        const presetSec = document.createElement('section');
        presetSec.className = 'wc-section';
        presetSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">一键预设（不懂下面的名词先用这个）</h3>
            </div>
            <div class="wc-row">
                <button type="button" class="wc-btn" data-inj-preset="eco">省 token</button>
                <button type="button" class="wc-btn" data-inj-preset="balanced">均衡（默认）</button>
                <button type="button" class="wc-btn" data-inj-preset="detail">细节优先</button>
            </div>
            <div class="wc-muted" style="margin-top:6px;">省 token：每轮带进去的记忆最少，最省钱但更容易忘事。均衡：出厂设置。细节优先：带进去的记忆最多、最全，最适合长线剧情，代价是每轮更贵。</div>
        `;
        const INJ_PRESETS = {
            eco: { pinnedBudget: 2000, recallBudget: 2000, topK: 3, historyCap: 16000, overlap: 2, maxFactsPerCharacter: 5 },
            balanced: { pinnedBudget: 3500, recallBudget: 4000, topK: 4, historyCap: 28000, overlap: 4, maxFactsPerCharacter: 8 },
            detail: { pinnedBudget: 6000, recallBudget: 10000, topK: 8, historyCap: 45000, overlap: 6, maxFactsPerCharacter: 14 }
        };
        presetSec.querySelectorAll('[data-inj-preset]').forEach((b) => {
            b.addEventListener('click', async () => {
                const cfg = INJ_PRESETS[b.dataset.injPreset];
                await app.settingsStore.update((draft) => {
                    Object.assign(draft.injection, cfg);
                    return draft;
                });
                showToast(`已应用预设：${b.textContent}`);
                renderInjection(container);
            });
        });
        container.appendChild(presetSec);

        bindRange('#wc-rng-overlap', '#wc-val-overlap', 'injection.overlap', ' 楼');
        bindRange('#wc-rng-hcap', '#wc-val-hcap', 'injection.historyCap', ' tok');
        bindRange('#wc-rng-pinned', '#wc-val-pinned', 'injection.pinnedBudget', ' tok');
        bindRange('#wc-rng-recall', '#wc-val-recall', 'injection.recallBudget', ' tok');
        bindRange('#wc-rng-topk', '#wc-val-topk', 'injection.topK', ' 页');
        bindRange('#wc-rng-depth', '#wc-val-depth', 'injection.depth', '');
        container.appendChild(modeSec);

        // 1.5 人物重要度三级差异化预算（可在【Wiki 知识库】逐个指定每个人物为 核心/主要/次要）
        const tiers = inj.characterTiers || DEFAULT_TIER_BUDGETS;
        const tierList = [
            { key: 'core', title: '核心人物（主角 / 主女主）', data: { ...DEFAULT_TIER_BUDGETS.core, ...(tiers.core || {}) } },
            { key: 'major', title: '主要角色（常驻重要配角，默认）', data: { ...DEFAULT_TIER_BUDGETS.major, ...(tiers.major || {}) } },
            { key: 'minor', title: '次要配角（低频 / 辅助角色）', data: { ...DEFAULT_TIER_BUDGETS.minor, ...(tiers.minor || {}) } }
        ];
        const tierSec = document.createElement('section');
        tierSec.className = 'wc-section';
        tierSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">人物分级预算（关键高预算 · 非关键低预算）</h3>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tiers">恢复默认分级</button>
            </div>
            <div class="wc-muted">在【Wiki 知识库】卡片表单中可为每个角色切换「核心 / 主要 / 次要」级别；发消息时按此上限精选最相关的事实送给主模型（不会删减或拆分人物页里的历史事实）。</div>
            <div class="wc-list">
                ${tierList.map((t) => `
                    <div class="wc-section-block" style="border-top:none;padding:10px 0;">
                        <div style="font-weight:600;font-size:14px;margin-bottom:6px;">${esc(t.title)}</div>
                        <div class="wc-grid-2">
                            <label class="wc-field">
                                <span class="wc-label">单页注入上限 (Token)</span>
                                <input class="wc-input" type="number" min="200" max="16000" step="100" data-tier="${t.key}" data-field="tokenBudget" value="${t.data.tokenBudget}" />
                            </label>
                            <label class="wc-field">
                                <span class="wc-label">注入精选事实 (条)</span>
                                <input class="wc-input" type="number" min="1" max="50" step="1" data-tier="${t.key}" data-field="maxFacts" value="${t.data.maxFacts}" />
                            </label>
                        </div>
                    </div>
                `).join('')}
            </div>
        `;
        tierSec.querySelectorAll('input[data-tier]').forEach((inp) => {
            inp.addEventListener('change', async () => {
                const tk = inp.dataset.tier;
                const fld = inp.dataset.field;
                const val = Math.max(1, Number(inp.value) || 1);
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
            });
        });
        tierSec.querySelector('#wc-reset-tiers').addEventListener('click', async () => {
            await app.settingsStore.setPath('injection.characterTiers', structuredClone(DEFAULT_TIER_BUDGETS));
            showToast('已恢复默认人物分级预算');
            renderInjection(container);
        });
        container.appendChild(tierSec);

        // 2. 检索权重与包裹元指令
        const weightSec = document.createElement('section');
        weightSec.className = 'wc-section';
        weightSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">检索权重与包裹指令</h3>
            </div>
            <div class="wc-muted" style="margin-bottom:8px;">BM25 权重：按关键词找记忆时，关键词匹配占多大分量。双链图一跳：聊到某人时，把和他直接相关的人/地点也顺带捎上的力度。人物单页事实上限：没有单独分级的人物，一页最多带几条事实（分级人物按上面的分级走）。</div>
            <div class="wc-grid-3">
                <label class="wc-field">
                    <span class="wc-label"><span>BM25 权重</span><span class="wc-label-value" id="wc-val-bm25">${inj.bm25Weight}</span></span>
                    <input class="wc-range" type="range" id="wc-rng-bm25" min="0" max="2" step="0.1" value="${inj.bm25Weight}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>双链图一跳加权</span><span class="wc-label-value" id="wc-val-gboost">${inj.graphNeighborBoost}</span></span>
                    <input class="wc-range" type="range" id="wc-rng-gboost" min="0" max="0.6" step="0.05" value="${inj.graphNeighborBoost}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label"><span>人物单页事实上限</span><span class="wc-label-value" id="wc-val-maxfacts">${inj.maxFactsPerCharacter} 条</span></span>
                    <input class="wc-range" type="range" id="wc-rng-maxfacts" min="2" max="20" step="1" value="${inj.maxFactsPerCharacter}" />
                </label>
            </div>
            <div class="wc-grid-2">
                <label class="wc-field">
                    <span class="wc-label">XML 包裹标签名</span>
                    <input class="wc-input" id="wc-wrap-tag" value="${esc(inj.wrapperTag)}" />
                </label>
                <label class="wc-field">
                    <span class="wc-label">防复述元指令（注入时放在记忆档案最前面的说明文字）</span>
                    <textarea class="wc-textarea" id="wc-wrap-inst" rows="5">${esc(inj.wrapperInstruction)}</textarea>
                </label>
            </div>
        `;
        const bindWRange = (rngId, valId, path, suffix, isFloat = true) => {
            const el = weightSec.querySelector(rngId);
            const valEl = weightSec.querySelector(valId);
            el.addEventListener('input', () => { valEl.textContent = `${el.value}${suffix}`; });
            el.addEventListener('change', async () => {
                await app.settingsStore.setPath(path, isFloat ? parseFloat(el.value) : Number(el.value));
            });
        };
        bindWRange('#wc-rng-bm25', '#wc-val-bm25', 'injection.bm25Weight', '');
        bindWRange('#wc-rng-gboost', '#wc-val-gboost', 'injection.graphNeighborBoost', '');
        bindWRange('#wc-rng-maxfacts', '#wc-val-maxfacts', 'injection.maxFactsPerCharacter', ' 条', false);
        weightSec.querySelector('#wc-wrap-tag').addEventListener('change', (e) => app.settingsStore.setPath('injection.wrapperTag', e.target.value.trim() || 'memory_archive'));
        weightSec.querySelector('#wc-wrap-inst').addEventListener('change', (e) => app.settingsStore.setPath('injection.wrapperInstruction', e.target.value));
        container.appendChild(weightSec);

        // 3. 实时注入透视镜（10ms 模拟检索 / 查看上一轮真实注入）
        const inspectSec = document.createElement('section');
        inspectSec.className = 'wc-section';
        inspectSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">实时注入透视镜</h3>
                ${viewInspect ? `<span class="wc-tag wc-tag-ok">耗时 ${viewInspect.elapsedMs.toFixed(2)}ms · 总注入 ${viewInspect.totalInjectionTokens} tok</span>` : ''}
            </div>
            <div class="wc-row">
                <input class="wc-input wc-grow" id="wc-sim-query" placeholder="输入任意测试台词（如：林师姐，残月玉佩还在藏经阁吗？）" value="${esc(simQuery)}" />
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
                        <span class="wc-metric-val">${viewInspect.pinnedTokens} tok</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">动态召回</span>
                        <span class="wc-metric-val">${viewInspect.recallTokens} tok</span>
                    </div>
                    <div class="wc-metric">
                        <span class="wc-metric-label">总上下文估算</span>
                        <span class="wc-metric-val">${viewInspect.estimatedContextTokens} tok</span>
                    </div>
                </div>
                <div class="wc-table-wrap" tabindex="0" role="region" aria-label="命中页面列表">
                    <table class="wc-table">
                        <thead>
                            <tr>
                                <th>命中词条</th>
                                <th>分类</th>
                                <th>命中原因</th>
                                <th>Token</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${viewInspect.hits.map((h) => `
                                <tr>
                                    <td data-label="命中词条" style="font-weight:600;">${esc(h.title)}${h.charTierLabel ? ` <span class="wc-tag">${esc(h.charTierLabel)}</span>` : ''}</td>
                                    <td data-label="分类">${esc(h.category)}</td>
                                    <td data-label="命中原因">${esc((h.reasons || []).join(' + '))}</td>
                                    <td data-label="Token" class="wc-mono">${h.tokens}${h.charTokenBudget ? ` / ${h.charTokenBudget}` : ''}</td>
                                </tr>
                            `).join('') || '<tr><td colspan="4" class="wc-muted">无动态召回词条</td></tr>'}
                        </tbody>
                    </table>
                </div>
                <div class="wc-field">
                    <span class="wc-label">最终拼装注入文本预览（${esc(viewInspect.secretMode.toUpperCase())} 模式 · depth ${viewInspect.depth}）</span>
                    <div class="wc-log-box" style="max-height:260px;">${esc(viewInspect.finalPromptPreview || '（空）')}</div>
                </div>
            ` : '<div class="wc-muted">输入测试台词并点击「模拟检索」，即可毫秒级查看命中原因与最终注入文本。</div>'}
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
    };
}
