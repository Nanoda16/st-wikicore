import { createDrafts } from './drafts.js';
// 页签：提示约束（渐进披露版：首屏只留「记忆详略」与「题材规则」，主预设适配、标签黑名单正名与底层模板全收进折叠面板）

import {
    DEFAULT_PROMPTS,
    DEFAULT_STRIP_TAGS,
    EXTRACT_DETAIL_PRESETS,
    GENRE_PRESETS,
    LOCKED_EXTRACTION_SCHEMA,
    resolveExtractDetailPreset
} from '../config/defaults.js';
import { extractStPresetMessages, listAvailableStPresets, resolveInsertPosition } from '../write-path/st-preset-bridge.js';
import { esc } from './dom-utils.js';
import { showToast } from './workspace-dialog.js';

const TEMPLATE_META = [
    { id: 'extract', label: '① 批次抽取', vars: '{{custom_rules}} {{entity_index}} {{batch_id}} {{raw_batch}}' },
    { id: 'polish', label: '② 历史折叠（预留）', vars: '{{custom_rules}} {{entity_name}} {{facts_to_fold}}' },
    { id: 'arc', label: '③ 整卷归档', vars: '{{custom_rules}} {{arc_range}} {{episodes_text}}' }
];

const QUICK_RULE_CHIPS = [
    {
        id: 'location-layout',
        label: '+ 地点布局与陈设',
        text: '重点记录重要地点的方位、布局、主要陈设及封锁或损毁变化，没有原文依据时不补写。'
    },
    {
        id: 'item-detail',
        label: '+ 物品外观用途与归属',
        text: '重点记录关键物品的外观、材质、数量、用途以及归属变更，易主或遗失时及时更新当前状态。'
    },
    {
        id: 'faction-rules',
        label: '+ 势力规则与层级',
        text: '重点记录各势力的层级架构、核心成员、运行规则与限制条件，结盟或敌对变化同步更新状态。'
    }
];

function normalizeRuleTextForDedup(text) {
    return String(text || '').replace(/[\s，。；：、,.!?;:·\-—]+/g, '').toLowerCase();
}

export function createPromptsTab(app) {
    const drafts = createDrafts();
    let activeTpl = 'extract';
    let showPresetPreview = false;
    let openPresetPanel = false;
    let openCleanPanel = false;
    let openTplPanel = false;

    return async function renderPrompts(container) {
        const settings = app.settingsStore.get();
        const p = settings.prompts;
        const stPreset = {
            enabled: false,
            presetName: '',
            insertPosition: 'chat_history',
            autoFilter: true,
            injectModeSwitch: true,
            excludedByPreset: {},
            overridesByPreset: {},
            applyTo: { extract: true, synthesis: true, arc: true },
            ...(p.stPreset || {})
        };
        stPreset.insertPosition = resolveInsertPosition(stPreset);
        stPreset.autoFilter = p.stPreset?.autoFilter !== false;
        stPreset.injectModeSwitch = p.stPreset?.injectModeSwitch !== false;
        stPreset.excludedByPreset = (p.stPreset?.excludedByPreset && typeof p.stPreset.excludedByPreset === 'object') ? p.stPreset.excludedByPreset : {};
        stPreset.overridesByPreset = (p.stPreset?.overridesByPreset && typeof p.stPreset.overridesByPreset === 'object') ? p.stPreset.overridesByPreset : {};
        stPreset.applyTo = { extract: true, synthesis: true, arc: true, ...(p.stPreset?.applyTo || {}) };

        container.innerHTML = '';

        // ==================== 1. 首屏主区：记忆详略程度 ====================
        const activeDetailId = EXTRACT_DETAIL_PRESETS[p.detailPreset] ? p.detailPreset : 'telegraph';
        const resolvedDetail = resolveExtractDetailPreset(settings);
        const detailSec = document.createElement('section');
        detailSec.className = 'wc-section';
        detailSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">记忆写多细（抽取详略档位）</h3>
                <span class="wc-tag wc-tag-ok">${esc(resolvedDetail.shortLabel || resolvedDetail.label)}</span>
            </div>
            <div class="wc-detail-grid" role="radiogroup" aria-label="抽取详略档位">
                ${Object.values(EXTRACT_DETAIL_PRESETS).map((d) => {
                    const checked = activeDetailId === d.id;
                    return `
                        <label class="wc-detail-card${checked ? ' is-selected' : ''}">
                            <div class="wc-detail-card-head">
                                <input type="radio" name="wc-detail-preset" value="${d.id}" ${checked ? 'checked' : ''} />
                                <strong>${esc(d.label)}</strong>
                            </div>
                            <div class="wc-detail-badge">${esc(d.badge)}</div>
                            <div class="wc-muted" style="font-size:12px;line-height:1.5;">${esc(d.desc)}</div>
                        </label>
                    `;
                }).join('')}
            </div>
            ${activeDetailId === 'custom' ? `
                <label class="wc-field" style="margin-top:8px;">
                    <span class="wc-label">自定义详略要求</span>
                    <textarea class="wc-textarea" id="wc-custom-detail-inst" rows="3" placeholder="例如：events 精选 8–20 条，每条 150 字以内，保留关键对白与承诺。">${esc(p.customDetailInstruction || '')}</textarea>
                </label>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-primary" id="wc-save-custom-detail">保存自定义详略</button>
                </div>
            ` : ''}
        `;
        detailSec.querySelectorAll('[name="wc-detail-preset"]').forEach((radio) => {
            radio.addEventListener('change', async () => {
                await app.settingsStore.setPath('prompts.detailPreset', radio.value);
                showToast(`已切换详略档位：${EXTRACT_DETAIL_PRESETS[radio.value]?.shortLabel || radio.value}`);
                renderPrompts(container);
            });
        });
        const detailInput = detailSec.querySelector('#wc-custom-detail-inst');
        const detailDraft = detailInput && drafts.bind(detailInput, 'detail');
        detailSec.querySelector('#wc-save-custom-detail')?.addEventListener('click', async () => {
            const val = detailSec.querySelector('#wc-custom-detail-inst').value.trim();
            await app.settingsStore.setPath('prompts.customDetailInstruction', val);
            detailDraft.clear();
            showToast('自定义详略已保存', 'ok');
        });
        container.appendChild(detailSec);

        // ==================== 2. 首屏主区：题材风格与本局编译规矩 ====================
        const rulesSec = document.createElement('section');
        rulesSec.className = 'wc-section';
        rulesSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">题材风格与记录规矩</h3>
                <div class="wc-row" style="gap:6px;">
                    <select class="wc-select" id="wc-genre-select" style="width:auto;min-width:170px;">
                        ${Object.values(GENRE_PRESETS).map((g) => `<option value="${g.id}" ${p.genrePreset === g.id ? 'selected' : ''}>${esc(g.label)}</option>`).join('')}
                    </select>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-apply-genre">一键填充</button>
                </div>
            </div>
            <div class="wc-quick-chips" role="group" aria-label="快捷追加记录重点">
                ${QUICK_RULE_CHIPS.map((chip) => `<button type="button" class="wc-quick-chip" data-quick-rule="${chip.id}" aria-pressed="false">${esc(chip.label)}</button>`).join('')}
            </div>
            <textarea class="wc-textarea" id="wc-custom-rules" rows="4" placeholder="例如：记下房间布局与陈设、物品用途；没有原文依据的细节不记。">${esc(p.customRules || '')}</textarea>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-rules">保存规矩</button>
            </div>
        `;
        const rulesInput = rulesSec.querySelector('#wc-custom-rules');
        const rulesDraft = drafts.bind(rulesInput, 'rules');
        const syncQuickChipStates = () => {
            const normVal = normalizeRuleTextForDedup(rulesInput.value);
            rulesSec.querySelectorAll('[data-quick-rule]').forEach((btn) => {
                const chip = QUICK_RULE_CHIPS.find((c) => c.id === btn.dataset.quickRule);
                const exists = Boolean(chip && normVal.includes(normalizeRuleTextForDedup(chip.text)));
                btn.classList.toggle('is-active', exists);
                btn.setAttribute('aria-pressed', exists ? 'true' : 'false');
            });
        };
        syncQuickChipStates();
        rulesInput.addEventListener('input', syncQuickChipStates);
        rulesSec.querySelectorAll('[data-quick-rule]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const chip = QUICK_RULE_CHIPS.find((c) => c.id === btn.dataset.quickRule);
                if (!chip) return;
                const current = rulesInput.value.trim();
                const normCurrent = normalizeRuleTextForDedup(current);
                if (normCurrent.includes(normalizeRuleTextForDedup(chip.text))) {
                    showToast('该条规矩已在输入框中');
                    rulesInput.focus();
                    return;
                }
                rulesInput.value = current ? `${current}\n${chip.text}` : chip.text;
                rulesInput.dispatchEvent(new Event('input'));
                rulesInput.focus();
                showToast('已追加到输入框，点击保存规矩生效');
            });
        });
        rulesSec.querySelector('#wc-apply-genre').addEventListener('click', async () => {
            const presetId = rulesSec.querySelector('#wc-genre-select').value;
            const preset = GENRE_PRESETS[presetId];
            if (!preset) return;
            await app.settingsStore.update((draft) => {
                draft.prompts.genrePreset = presetId;
                draft.prompts.customRules = preset.customRules;
                return draft;
            });
            rulesDraft.clear();
            showToast(`已填入：${preset.label}`);
            renderPrompts(container);
        });
        rulesSec.querySelector('#wc-save-rules').addEventListener('click', async () => {
            await app.settingsStore.setPath('prompts.customRules', rulesSec.querySelector('#wc-custom-rules').value);
            rulesDraft.clear();
            showToast('记录规矩已保存', 'ok');
        });
        container.appendChild(rulesSec);

        // ==================== 3. 折叠面板 1：酒馆主预设适配（破限防拒答） ====================
        const stContext = typeof app.getStContext === 'function' ? app.getStContext() : null;
        const presetInfo = listAvailableStPresets(stContext);
        const extractedPreview = (openPresetPanel && showPresetPreview)
            ? extractStPresetMessages(stContext, {
                presetName: stPreset.presetName || '',
                excludedByPreset: stPreset.excludedByPreset,
                overridesByPreset: stPreset.overridesByPreset,
                autoFilter: stPreset.autoFilter
            })
            : null;

        const renderPresetPreviewList = (preview) => {
            if (!preview?.ok) {
                return `<div class="wc-log-box" style="margin-top:8px;">${esc(`未读到有效预设条目：${preview?.reason || '未知原因'}`)}</div>`;
            }
            const pos = stPreset.insertPosition;
            const beforeAll = preview.allMessages.filter((m) => m.section === 'before_history');
            const afterAll = preview.allMessages.filter((m) => m.section === 'after_history');
            const activeTotalCount = preview.beforeHistory.length + (pos === 'before_history' ? 0 : preview.afterHistory.length);
            const renderItemRow = (m, idx, skippedByMode = false) => `
                <label class="wc-preset-entry ${m.excluded || skippedByMode ? 'is-muted' : ''}">
                    <input type="checkbox" data-preset-entry-key="${esc(m.key)}" data-preset-entry-hash="${esc(m.contentHash || '')}" ${!m.excluded ? 'checked' : ''} ${skippedByMode ? 'disabled' : ''} />
                    <div class="wc-preset-entry-body">
                        <div class="wc-preset-entry-head">
                            <span class="wc-tag wc-mono">${idx}. ${esc(m.role)}</span>
                            <strong class="wc-preset-entry-name">${esc(m.name)}</strong>
                            ${skippedByMode
                                ? '<span class="wc-tag">后段已跳过</span>'
                                : (m.autoExcluded
                                    ? `<span class="wc-tag">自动屏蔽 · ${esc(m.reason)}</span>`
                                    : (m.excluded ? '<span class="wc-tag">已排除</span>' : (m.verdict === 'keep' ? `<span class="wc-tag wc-tag-ok">${esc(m.reason)}</span>` : '')))}
                        </div>
                        <div class="wc-muted wc-preset-entry-snippet">${esc(m.content.slice(0, 100))}${m.content.length > 100 ? '…' : ''}</div>
                    </div>
                </label>
            `;
            const taskBanner = `
                <div class="wc-preset-insert-marker">
                    <span class="wc-tag wc-tag-ok wc-mono">任务插入点</span>
                    <strong>ST-WikiCore 编译任务 + JSON 协议</strong>
                </div>
            `;
            const rows = [];
            let seq = 0;
            for (const m of beforeAll) { seq++; rows.push(renderItemRow(m, seq, false)); }
            if (pos === 'chat_history' && preview.hasChatHistoryMarker) rows.push(taskBanner);
            for (const m of afterAll) { seq++; rows.push(renderItemRow(m, seq, pos === 'before_history')); }
            if (pos !== 'chat_history' || !preview.hasChatHistoryMarker) rows.push(taskBanner);

            return `
                <div class="wc-preset-preview-box">
                    <div class="wc-row" style="justify-content:space-between;margin-bottom:6px;">
                        <span class="wc-muted" style="font-size:12px;">发送 <strong>${activeTotalCount}</strong> / ${preview.allMessages.length} 条</span>
                        <div class="wc-row" style="gap:6px;">
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-preset-reset-auto">智能预筛</button>
                            ${preview.hasChatHistoryMarker ? '<button type="button" class="wc-btn wc-btn-sm" id="wc-preset-only-before">仅前段</button>' : ''}
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-preset-enable-all">全选</button>
                        </div>
                    </div>
                    <div class="wc-preset-entry-list">${rows.join('')}</div>
                </div>
            `;
        };

        const stPresetSec = document.createElement('section');
        stPresetSec.className = 'wc-section';
        const presetBadge = stPreset.enabled
            ? `已开启 · ${stPreset.presetName || presetInfo.activePresetName || '跟随主预设'}`
            : '未开启（默认纯内置）';
        stPresetSec.innerHTML = `
            <details class="wc-disclosure" id="wc-preset-details" ${openPresetPanel ? 'open' : ''}>
                <summary>
                    <span>酒馆主预设适配（挂破限防拒答）</span>
                    <span class="wc-tag ${stPreset.enabled ? 'wc-tag-ok' : ''}" style="margin-left:auto;">${esc(presetBadge)}</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-row" style="justify-content:space-between;">
                        <label class="wc-check-row" style="min-height:32px;">
                            <input type="checkbox" id="wc-st-preset-toggle" ${stPreset.enabled ? 'checked' : ''} />
                            <span>开启酒馆主预设适配</span>
                        </label>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-preview-st-preset">${showPresetPreview ? '收起条目预览' : '预览与勾选条目'}</button>
                    </div>
                    <div class="wc-grid-2">
                        <label class="wc-field">
                            <span class="wc-label">选用预设</span>
                            <select class="wc-select" id="wc-st-preset-select" ${!stPreset.enabled ? 'disabled' : ''}>
                                <option value="" ${!stPreset.presetName ? 'selected' : ''}>自动跟随当前主预设${presetInfo.activePresetName ? `（${esc(presetInfo.activePresetName)}）` : ''}</option>
                                ${presetInfo.presetNames.map((name) => `<option value="${esc(name)}" ${stPreset.presetName === name ? 'selected' : ''}>${esc(name)}</option>`).join('')}
                            </select>
                        </label>
                        <label class="wc-field">
                            <span class="wc-label">插入位置</span>
                            <select class="wc-select" id="wc-st-preset-position" ${!stPreset.enabled ? 'disabled' : ''}>
                                <option value="chat_history" ${stPreset.insertPosition === 'chat_history' ? 'selected' : ''}>Chat History 位置（推荐）</option>
                                <option value="before_history" ${stPreset.insertPosition === 'before_history' ? 'selected' : ''}>仅保留前段，任务置底</option>
                                <option value="append_end" ${stPreset.insertPosition === 'append_end' ? 'selected' : ''}>全部前置，任务置底</option>
                            </select>
                        </label>
                    </div>
                    <div class="wc-row" style="gap:14px;">
                        <label class="wc-check-row" style="min-height:30px;">
                            <input type="checkbox" id="wc-st-preset-autofilter" ${stPreset.autoFilter ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} />
                            <span>自动屏蔽字数、状态栏与文风项</span>
                        </label>
                        <label class="wc-check-row" style="min-height:30px;">
                            <input type="checkbox" id="wc-st-preset-modeswitch" ${stPreset.injectModeSwitch ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} />
                            <span>插入防续写切换问答</span>
                        </label>
                    </div>
                    <div class="wc-row" style="gap:12px;">
                        <span class="wc-label" style="margin:0;">生效阶段：</span>
                        <label class="wc-check-row" style="min-height:28px;"><input type="checkbox" data-preset-stage="extract" ${stPreset.applyTo.extract ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} /><span>抽取</span></label>
                        <label class="wc-check-row" style="min-height:28px;"><input type="checkbox" data-preset-stage="synthesis" ${stPreset.applyTo.synthesis ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} /><span>画像</span></label>
                        <label class="wc-check-row" style="min-height:28px;"><input type="checkbox" data-preset-stage="arc" ${stPreset.applyTo.arc ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} /><span>结卷</span></label>
                    </div>
                    ${showPresetPreview ? renderPresetPreviewList(extractedPreview) : ''}
                </div>
            </details>
        `;
        stPresetSec.querySelector('#wc-preset-details').addEventListener('toggle', (e) => {
            openPresetPanel = e.target.open;
        });
        stPresetSec.querySelector('#wc-st-preset-toggle').addEventListener('change', async (e) => {
            openPresetPanel = true;
            await app.settingsStore.setPath('prompts.stPreset.enabled', e.target.checked);
            showToast(e.target.checked ? '已开启酒馆主预设适配' : '已切回纯内置模式');
            renderPrompts(container);
        });
        stPresetSec.querySelector('#wc-st-preset-select').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('prompts.stPreset.presetName', e.target.value);
            if (showPresetPreview) renderPrompts(container);
        });
        stPresetSec.querySelector('#wc-st-preset-position').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('prompts.stPreset.insertPosition', e.target.value);
            if (showPresetPreview) renderPrompts(container);
        });
        stPresetSec.querySelector('#wc-st-preset-autofilter')?.addEventListener('change', async (e) => {
            await app.settingsStore.setPath('prompts.stPreset.autoFilter', e.target.checked);
            if (showPresetPreview) renderPrompts(container);
        });
        stPresetSec.querySelector('#wc-st-preset-modeswitch')?.addEventListener('change', (e) => {
            app.settingsStore.setPath('prompts.stPreset.injectModeSwitch', e.target.checked);
        });
        stPresetSec.querySelectorAll('[data-preset-stage]').forEach((cb) => {
            cb.addEventListener('change', () => app.settingsStore.setPath(`prompts.stPreset.applyTo.${cb.dataset.presetStage}`, cb.checked));
        });
        stPresetSec.querySelector('#wc-preview-st-preset').addEventListener('click', () => {
            openPresetPanel = true;
            showPresetPreview = !showPresetPreview;
            renderPrompts(container);
        });
        if (openPresetPanel && showPresetPreview && extractedPreview?.ok) {
            const targetPresetKey = extractedPreview.presetName;
            stPresetSec.querySelectorAll('[data-preset-entry-key]').forEach((cb) => {
                cb.addEventListener('change', async () => {
                    await app.settingsStore.update((draft) => {
                        if (!draft.prompts.stPreset.overridesByPreset) draft.prompts.stPreset.overridesByPreset = {};
                        if (!draft.prompts.stPreset.overridesByPreset[targetPresetKey]) draft.prompts.stPreset.overridesByPreset[targetPresetKey] = {};
                        draft.prompts.stPreset.overridesByPreset[targetPresetKey][cb.dataset.presetEntryKey] = {
                            excluded: !cb.checked,
                            contentHash: cb.dataset.presetEntryHash || ''
                        };
                        return draft;
                    });
                    renderPrompts(container);
                });
            });
            stPresetSec.querySelector('#wc-preset-reset-auto')?.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    draft.prompts.stPreset.autoFilter = true;
                    if (draft.prompts.stPreset.excludedByPreset) delete draft.prompts.stPreset.excludedByPreset[targetPresetKey];
                    if (draft.prompts.stPreset.overridesByPreset) delete draft.prompts.stPreset.overridesByPreset[targetPresetKey];
                    return draft;
                });
                showToast('已恢复智能预筛');
                renderPrompts(container);
            });
            stPresetSec.querySelector('#wc-preset-only-before')?.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    if (!draft.prompts.stPreset.overridesByPreset) draft.prompts.stPreset.overridesByPreset = {};
                    const map = {};
                    for (const m of extractedPreview.allMessages) {
                        map[m.key] = { excluded: m.section === 'after_history', contentHash: m.contentHash || '' };
                    }
                    draft.prompts.stPreset.overridesByPreset[targetPresetKey] = map;
                    return draft;
                });
                renderPrompts(container);
            });
            stPresetSec.querySelector('#wc-preset-enable-all')?.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    if (draft.prompts.stPreset.excludedByPreset) delete draft.prompts.stPreset.excludedByPreset[targetPresetKey];
                    if (!draft.prompts.stPreset.overridesByPreset) draft.prompts.stPreset.overridesByPreset = {};
                    const map = {};
                    for (const m of extractedPreview.allMessages) {
                        map[m.key] = { excluded: false, contentHash: m.contentHash || '' };
                    }
                    draft.prompts.stPreset.overridesByPreset[targetPresetKey] = map;
                    return draft;
                });
                renderPrompts(container);
            });
        }
        container.appendChild(stPresetSec);

        // ==================== 4. 折叠面板 2：标签过滤、黑名单与正名映射 ====================
        const stripTags = Array.isArray(p.stripTags) ? p.stripTags : DEFAULT_STRIP_TAGS;
        const blacklist = p.blacklist || [];
        const aliases = p.canonicalAliases || [];
        const cleanSec = document.createElement('section');
        cleanSec.className = 'wc-section';
        cleanSec.innerHTML = `
            <details class="wc-disclosure" id="wc-clean-details" ${openCleanPanel ? 'open' : ''}>
                <summary>
                    <span>清洗过滤与词典干预（标签剥离、黑名单、强制正名）</span>
                    <span class="wc-tag" style="margin-left:auto;">${stripTags.length} 标签 · ${blacklist.length} 黑名单 · ${aliases.length} 映射</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-field">
                        <div class="wc-row" style="justify-content:space-between;">
                            <span class="wc-label">剥离标签（送副模型前自动清理）</span>
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tags">恢复默认</button>
                        </div>
                        <div class="wc-row">
                            <div class="wc-chip-bar wc-grow">
                                ${stripTags.map((t, idx) => `<span class="wc-tag wc-mono">&lt;${esc(t)}&gt; <button type="button" class="wc-btn-ghost" style="border:none;cursor:pointer;padding:0 3px;color:inherit;" data-del-tag="${idx}">×</button></span>`).join('') || '<span class="wc-muted">无</span>'}
                            </div>
                            <input class="wc-input" id="wc-add-tag-input" placeholder="如 think_nya" style="max-width:150px;" />
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-add-tag-btn">添加</button>
                        </div>
                    </div>
                    <div class="wc-field">
                        <span class="wc-label">禁止建页黑名单</span>
                        <div class="wc-row">
                            <div class="wc-chip-bar wc-grow">
                                ${blacklist.map((w, idx) => `<span class="wc-tag">${esc(w)} <button type="button" class="wc-btn-ghost" style="border:none;cursor:pointer;padding:0 3px;color:inherit;" data-del-bl="${idx}">×</button></span>`).join('') || '<span class="wc-muted">无</span>'}
                            </div>
                            <input class="wc-input" id="wc-add-bl-input" placeholder="如：路人甲" style="max-width:150px;" />
                            <button type="button" class="wc-btn wc-btn-sm" id="wc-add-bl-btn">添加</button>
                        </div>
                    </div>
                    <div class="wc-field">
                        <span class="wc-label">强制正名映射（别名 → 正名）</span>
                        <div class="wc-row">
                            <input class="wc-input wc-grow" id="wc-map-alias" placeholder="别名（如：雪儿）" />
                            <input class="wc-input wc-grow" id="wc-map-canonical" placeholder="正名（如：林雪）" />
                            <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-add-map-btn">添加映射</button>
                        </div>
                        ${aliases.length > 0 ? `
                            <div class="wc-table-wrap" tabindex="0">
                                <table class="wc-table">
                                    <thead><tr><th>别名</th><th>归并正名</th><th>操作</th></tr></thead>
                                    <tbody>
                                        ${aliases.map((row, idx) => `
                                            <tr>
                                                <td data-label="别名">${esc(row.alias)}</td>
                                                <td data-label="归并正名" style="font-weight:600;">${esc(row.canonical)}</td>
                                                <td data-label="操作"><button type="button" class="wc-btn wc-btn-sm wc-btn-danger" data-del-map="${idx}">删除</button></td>
                                            </tr>
                                        `).join('')}
                                    </tbody>
                                </table>
                            </div>
                        ` : ''}
                    </div>
                </div>
            </details>
        `;
        cleanSec.querySelector('#wc-clean-details').addEventListener('toggle', (e) => { openCleanPanel = e.target.open; });
        cleanSec.querySelectorAll('[data-del-tag]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    const arr = Array.isArray(draft.prompts.stripTags) ? draft.prompts.stripTags : [...DEFAULT_STRIP_TAGS];
                    arr.splice(Number(b.dataset.delTag), 1);
                    draft.prompts.stripTags = arr;
                    return draft;
                });
                renderPrompts(container);
            });
        });
        cleanSec.querySelector('#wc-add-tag-btn').addEventListener('click', async () => {
            const raw = cleanSec.querySelector('#wc-add-tag-input').value.trim().replace(/^<\/?|\/?>$/g, '');
            if (!raw) return;
            await app.settingsStore.update((draft) => {
                const arr = Array.isArray(draft.prompts.stripTags) ? draft.prompts.stripTags : [...DEFAULT_STRIP_TAGS];
                if (!arr.includes(raw)) arr.push(raw);
                draft.prompts.stripTags = arr;
                return draft;
            });
            renderPrompts(container);
        });
        cleanSec.querySelector('#wc-reset-tags').addEventListener('click', async () => {
            await app.settingsStore.setPath('prompts.stripTags', [...DEFAULT_STRIP_TAGS]);
            renderPrompts(container);
        });
        cleanSec.querySelectorAll('[data-del-bl]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    draft.prompts.blacklist.splice(Number(b.dataset.delBl), 1);
                    return draft;
                });
                renderPrompts(container);
            });
        });
        cleanSec.querySelector('#wc-add-bl-btn').addEventListener('click', async () => {
            const w = cleanSec.querySelector('#wc-add-bl-input').value.trim();
            if (!w) return;
            await app.settingsStore.update((draft) => {
                if (!draft.prompts.blacklist.includes(w)) draft.prompts.blacklist.push(w);
                return draft;
            });
            renderPrompts(container);
        });
        cleanSec.querySelector('#wc-add-map-btn').addEventListener('click', async () => {
            const alias = cleanSec.querySelector('#wc-map-alias').value.trim();
            const canonical = cleanSec.querySelector('#wc-map-canonical').value.trim();
            if (!alias || !canonical) return;
            await app.settingsStore.update((draft) => {
                draft.prompts.canonicalAliases.push({ alias, canonical });
                return draft;
            });
            renderPrompts(container);
        });
        cleanSec.querySelectorAll('[data-del-map]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    draft.prompts.canonicalAliases.splice(Number(b.dataset.delMap), 1);
                    return draft;
                });
                renderPrompts(container);
            });
        });
        container.appendChild(cleanSec);

        // ==================== 5. 折叠面板 3：高级底层 Prompt 模板与 Schema ====================
        const curTplMeta = TEMPLATE_META.find((t) => t.id === activeTpl) || TEMPLATE_META[0];
        const tplSec = document.createElement('section');
        tplSec.className = 'wc-section';
        tplSec.innerHTML = `
            <details class="wc-disclosure" id="wc-tpl-details" ${openTplPanel ? 'open' : ''}>
                <summary>
                    <span>高级：底层提示词模板与锁定 Schema</span>
                    <span class="wc-tag" style="margin-left:auto;">一般无需修改</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-row" style="justify-content:space-between;">
                        <div class="wc-segmented" role="group" aria-label="Prompt 阶段切换">
                            ${TEMPLATE_META.map((t) => `<button type="button" class="wc-seg-btn" data-tpl="${t.id}" aria-pressed="${activeTpl === t.id}">${t.label}</button>`).join('')}
                        </div>
                        <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tpl">恢复默认</button>
                    </div>
                    <div class="wc-muted wc-mono" style="font-size:12px;">可用变量：${esc(curTplMeta.vars)}</div>
                    <textarea class="wc-textarea wc-textarea-mono" id="wc-tpl-editor" style="min-height:170px;">${esc(p.templates?.[activeTpl] || DEFAULT_PROMPTS[activeTpl])}</textarea>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-primary" id="wc-save-tpl">保存模板</button>
                    </div>
                    ${activeTpl === 'extract' ? `
                        <label class="wc-field">
                            <span class="wc-label">底层锁定 JSON Schema 协议（只读）</span>
                            <textarea class="wc-textarea wc-textarea-mono" readonly style="min-height:120px;opacity:0.78;">${esc(LOCKED_EXTRACTION_SCHEMA)}</textarea>
                        </label>
                    ` : ''}
                </div>
            </details>
        `;
        tplSec.querySelector('#wc-tpl-details').addEventListener('toggle', (e) => { openTplPanel = e.target.open; });
        tplSec.querySelectorAll('[data-tpl]').forEach((b) => {
            b.addEventListener('click', () => { activeTpl = b.dataset.tpl; openTplPanel = true; renderPrompts(container); });
        });
        const templateDraft = drafts.bind(tplSec.querySelector('#wc-tpl-editor'), activeTpl + ':template');
        tplSec.querySelector('#wc-save-tpl').addEventListener('click', async () => {
            await app.settingsStore.setPath(`prompts.templates.${activeTpl}`, tplSec.querySelector('#wc-tpl-editor').value);
            templateDraft.clear();
            showToast('模板已保存', 'ok');
        });
        tplSec.querySelector('#wc-reset-tpl').addEventListener('click', async () => {
            await app.settingsStore.setPath(`prompts.templates.${activeTpl}`, DEFAULT_PROMPTS[activeTpl]);
            templateDraft.clear();
            showToast('已恢复默认模板');
            renderPrompts(container);
        });
        container.appendChild(tplSec);
    };
}
