// 页签：提示词与约束规则（接入酒馆主预设适配模式、题材预设与自定义约束、可视化详略档位与示例、分阶段 Prompt 编辑器、标签过滤与词典干预）

import {
    DEFAULT_PROMPTS,
    DEFAULT_STRIP_TAGS,
    EXTRACT_DETAIL_PRESETS,
    GENRE_PRESETS,
    LOCKED_EXTRACTION_SCHEMA,
    resolveExtractDetailPreset
} from '../config/defaults.js';
import { extractStPresetMessages, listAvailableStPresets } from '../write-path/st-preset-bridge.js';
import { showToast } from './workspace-dialog.js';

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const TEMPLATE_META = [
    { id: 'extract', label: '① 事件与变更抽取', vars: '{{custom_rules}}, {{entity_index}}, {{batch_id}}, {{raw_batch}}' },
    { id: 'polish', label: '② 状态小节润色（预留）', vars: '{{custom_rules}}, {{entity_name}}, {{facts_to_fold}}' },
    { id: 'arc', label: '③ 整卷归档提炼（结卷触发）', vars: '{{custom_rules}}, {{arc_range}}, {{episodes_text}}' }
];

export function createPromptsTab(app) {
    let activeTpl = 'extract';
    let showPresetPreview = false;

    return async function renderPrompts(container) {
        const settings = app.settingsStore.get();
        const p = settings.prompts;
        const stPreset = {
            enabled: false,
            presetName: '',
            applyTo: { extract: true, synthesis: true, arc: true },
            ...(p.stPreset || {})
        };
        stPreset.applyTo = {
            extract: true,
            synthesis: true,
            arc: true,
            ...(p.stPreset?.applyTo || {})
        };

        container.innerHTML = '';

        // 0. 接入酒馆主预设适配模式（前置挂载酒馆预设提示词，将编译任务与 JSON 格式放入 User 消息栏）
        const stContext = typeof app.getStContext === 'function' ? app.getStContext() : null;
        const presetInfo = listAvailableStPresets(stContext);
        const extractedPreview = showPresetPreview
            ? extractStPresetMessages(stContext, { presetName: stPreset.presetName || '' })
            : null;

        const stPresetSec = document.createElement('section');
        stPresetSec.className = 'wc-section';
        stPresetSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">酒馆主预设适配（将任务与 JSON 格式放入用户输入栏）</h3>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-preview-st-preset">${showPresetPreview ? '收起预设预览' : '预览读到的预设'}</button>
            </div>
            <label class="wc-check-row" style="min-height:36px;">
                <input type="checkbox" id="wc-st-preset-toggle" ${stPreset.enabled ? 'checked' : ''} />
                <span>开启酒馆预设适配：发送副模型时前置挂载酒馆主预设提示词，并把编译任务与 JSON 输出格式全部放入最后一条 User 消息</span>
            </label>
            <div class="wc-muted" style="line-height:1.6;">
                适合使用各类酒馆破限预设、防截断预设或自定义系统预设的玩家。开启后会自动跳过主聊天历史、世界书与角色卡占位符，只带入预设中的有效系统/破限条目；关闭时则使用纯内置的 System + User 精简结构。
            </div>
            <div class="wc-grid-2" style="margin-top:8px;">
                <label class="wc-field">
                    <span class="wc-label">选用酒馆预设</span>
                    <select class="wc-select" id="wc-st-preset-select" ${!stPreset.enabled ? 'disabled' : ''}>
                        <option value="" ${!stPreset.presetName ? 'selected' : ''}>自动跟随当前激活的酒馆主预设${presetInfo.activePresetName ? `（当前：${esc(presetInfo.activePresetName)}）` : ''}</option>
                        ${presetInfo.presetNames.map((name) => `<option value="${esc(name)}" ${stPreset.presetName === name ? 'selected' : ''}>${esc(name)}</option>`).join('')}
                    </select>
                </label>
                <div class="wc-field">
                    <span class="wc-label">生效阶段</span>
                    <div class="wc-row" style="gap:12px;min-height:38px;">
                        <label class="wc-check-row" style="min-height:32px;">
                            <input type="checkbox" data-preset-stage="extract" ${stPreset.applyTo.extract ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} />
                            <span>批次抽取</span>
                        </label>
                        <label class="wc-check-row" style="min-height:32px;">
                            <input type="checkbox" data-preset-stage="synthesis" ${stPreset.applyTo.synthesis ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} />
                            <span>画像刷新</span>
                        </label>
                        <label class="wc-check-row" style="min-height:32px;">
                            <input type="checkbox" data-preset-stage="arc" ${stPreset.applyTo.arc ? 'checked' : ''} ${!stPreset.enabled ? 'disabled' : ''} />
                            <span>整卷归档</span>
                        </label>
                    </div>
                </div>
            </div>
            ${!presetInfo.available ? '<div class="wc-muted" style="font-size:12px;">当前环境未探测到酒馆 Chat Completion 预设列表（在酒馆对话页中打开本插件时将自动读取）。</div>' : ''}
            ${showPresetPreview ? `
                <div class="wc-log-box" style="max-height:200px;margin-top:8px;">${
                    extractedPreview?.ok
                        ? esc(`已从「${extractedPreview.presetName}」读取 ${extractedPreview.messages.length} 条有效预设消息（已自动跳过 ${extractedPreview.skippedCount} 条占位符/空条目）：\n\n` +
                            extractedPreview.messages.map((m, idx) => `${idx + 1}. [${m.role}] ${m.name}\n${m.content.slice(0, 140)}${m.content.length > 140 ? '…' : ''}`).join('\n\n') +
                            '\n\n最后附加：[user] ST-WikiCore 任务指令 + 锁定 JSON Schema + 待编译原文')
                        : esc(`未能读取到有效预设条目：${extractedPreview?.reason || '未知原因'}。实际运行时仍会将任务与 JSON 格式放入 User 消息兜底发送。`)
                }</div>
            ` : ''}
        `;

        stPresetSec.querySelector('#wc-st-preset-toggle').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('prompts.stPreset.enabled', e.target.checked);
            showToast(e.target.checked ? '已开启酒馆主预设适配模式' : '已切换回纯内置模板模式');
            renderPrompts(container);
        });
        stPresetSec.querySelector('#wc-st-preset-select').addEventListener('change', async (e) => {
            await app.settingsStore.setPath('prompts.stPreset.presetName', e.target.value);
            showToast(e.target.value ? `已指定预设：${e.target.value}` : '已设为自动跟随当前激活主预设');
            if (showPresetPreview) renderPrompts(container);
        });
        stPresetSec.querySelectorAll('[data-preset-stage]').forEach((cb) => {
            cb.addEventListener('change', async () => {
                await app.settingsStore.setPath(`prompts.stPreset.applyTo.${cb.dataset.presetStage}`, cb.checked);
            });
        });
        stPresetSec.querySelector('#wc-preview-st-preset').addEventListener('click', () => {
            showPresetPreview = !showPresetPreview;
            renderPrompts(container);
        });
        container.appendChild(stPresetSec);

        // 1. 抽取详略档位（卡片化展示篇幅指标与同事件对照示例 + 支持自定义手写要求）
        const activeDetailId = EXTRACT_DETAIL_PRESETS[p.detailPreset] ? p.detailPreset : 'telegraph';
        const resolvedDetail = resolveExtractDetailPreset(settings);
        const detailSec = document.createElement('section');
        detailSec.className = 'wc-section';
        detailSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">抽取详略程度（单批事件写多细）</h3>
            </div>
            <div class="wc-muted" style="margin-bottom:8px;">决定副模型把聊天整理成百科条目时的篇幅与细节保留度；下面给出同一段剧情在不同档位下的实际效果对比，也可以选「自定义详略要求」自己规定字数与重点。</div>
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
                            <div class="wc-muted" style="font-size:12px;line-height:1.55;">${esc(d.desc)}</div>
                            <div class="wc-detail-example">${esc(d.example)}</div>
                        </label>
                    `;
                }).join('')}
            </div>
            ${activeDetailId === 'custom' ? `
                <label class="wc-field" style="margin-top:10px;">
                    <span class="wc-label">自定义详略要求（直接拼在每次抽取请求末尾）</span>
                    <textarea class="wc-textarea" id="wc-custom-detail-inst" rows="3" placeholder="例如：events 精选 8–20 条，每条 150 字以内，完整保留人物重要对白原话与约定细节。episode_summary 600–900 字。">${esc(p.customDetailInstruction || '')}</textarea>
                </label>
                <div class="wc-row">
                    <button type="button" class="wc-btn wc-btn-primary" id="wc-save-custom-detail">保存自定义详略</button>
                </div>
            ` : `
                <div class="wc-muted" style="margin-top:8px;font-size:12px;">当前附带指令：<span class="wc-mono">${esc(resolvedDetail.tailInstruction)}</span></div>
            `}
        `;
        detailSec.querySelectorAll('[name="wc-detail-preset"]').forEach((radio) => {
            radio.addEventListener('change', async () => {
                await app.settingsStore.setPath('prompts.detailPreset', radio.value);
                showToast(`已切换详略档位：${EXTRACT_DETAIL_PRESETS[radio.value]?.label || radio.value}（下一批起生效）`);
                renderPrompts(container);
            });
        });
        detailSec.querySelector('#wc-save-custom-detail')?.addEventListener('click', async () => {
            const val = detailSec.querySelector('#wc-custom-detail-inst').value.trim();
            await app.settingsStore.setPath('prompts.customDetailInstruction', val);
            showToast('自定义详略要求已保存', 'ok');
        });
        container.appendChild(detailSec);

        // 2. 题材预设与自定义全局编译约束
        const rulesSec = document.createElement('section');
        rulesSec.className = 'wc-section';
        rulesSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">题材预设与自定义全局编译约束</h3>
                <div class="wc-row">
                    <select class="wc-select" id="wc-genre-select" style="width:auto;min-width:200px;">
                        ${Object.values(GENRE_PRESETS).map((g) => `<option value="${g.id}" ${p.genrePreset === g.id ? 'selected' : ''}>${esc(g.label)}</option>`).join('')}
                    </select>
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-apply-genre">一键填充预设</button>
                </div>
            </div>
            <label class="wc-field">
                <span class="wc-label">本局专属编译纪律（每次抽取高优先级拼入）</span>
                <textarea class="wc-textarea" id="wc-custom-rules" rows="5">${esc(p.customRules || '')}</textarea>
            </label>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-rules">保存自定义约束</button>
            </div>
        `;
        rulesSec.querySelector('#wc-apply-genre').addEventListener('click', async () => {
            const presetId = rulesSec.querySelector('#wc-genre-select').value;
            const preset = GENRE_PRESETS[presetId];
            if (!preset) return;
            await app.settingsStore.update((draft) => {
                draft.prompts.genrePreset = presetId;
                draft.prompts.customRules = preset.customRules;
                return draft;
            });
            showToast(`已应用预设：${preset.label}`);
            renderPrompts(container);
        });
        rulesSec.querySelector('#wc-save-rules').addEventListener('click', async () => {
            const val = rulesSec.querySelector('#wc-custom-rules').value;
            await app.settingsStore.setPath('prompts.customRules', val);
            showToast('自定义编译约束已保存');
        });
        container.appendChild(rulesSec);

        // 3. 分阶段 Prompt 模板编辑器 + 底部只读 JSON Schema 协议护栏
        const curTplMeta = TEMPLATE_META.find((t) => t.id === activeTpl) || TEMPLATE_META[0];
        const tplSec = document.createElement('section');
        tplSec.className = 'wc-section';
        tplSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">分阶段 Prompt 模板</h3>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tpl">恢复默认模板</button>
            </div>
            <div class="wc-segmented" role="group" aria-label="Prompt 阶段切换">
                ${TEMPLATE_META.map((t) => `<button type="button" class="wc-seg-btn" data-tpl="${t.id}" aria-pressed="${activeTpl === t.id}">${t.label}</button>`).join('')}
            </div>
            <div class="wc-muted wc-mono">可用变量：${esc(curTplMeta.vars)}</div>
            ${activeTpl === 'polish' ? '<div class="wc-muted" style="margin:4px 0;">提示：此模板目前为预留功能，改它暂时不会影响编译效果。</div>' : ''}
            <textarea class="wc-textarea wc-textarea-mono" id="wc-tpl-editor" style="min-height:190px;">${esc(p.templates?.[activeTpl] || DEFAULT_PROMPTS[activeTpl])}</textarea>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-tpl">保存当前阶段模板</button>
            </div>
            ${activeTpl === 'extract' ? `
                <div class="wc-field">
                    <span class="wc-label">底层锁定 JSON Schema 协议护栏（只读，保障代码合并器稳定解析${stPreset.enabled ? '；已开启酒馆预设适配，将自动随任务一起放入 User 消息' : ''}）</span>
                    <textarea class="wc-textarea wc-textarea-mono" readonly style="min-height:140px;opacity:0.78;">${esc(LOCKED_EXTRACTION_SCHEMA)}</textarea>
                </div>
            ` : ''}
        `;
        tplSec.querySelectorAll('[data-tpl]').forEach((b) => {
            b.addEventListener('click', () => {
                activeTpl = b.dataset.tpl;
                renderPrompts(container);
            });
        });
        tplSec.querySelector('#wc-save-tpl').addEventListener('click', async () => {
            const val = tplSec.querySelector('#wc-tpl-editor').value;
            await app.settingsStore.setPath(`prompts.templates.${activeTpl}`, val);
            showToast('模板已保存');
        });
        tplSec.querySelector('#wc-reset-tpl').addEventListener('click', async () => {
            await app.settingsStore.setPath(`prompts.templates.${activeTpl}`, DEFAULT_PROMPTS[activeTpl]);
            showToast('已恢复默认模板');
            renderPrompts(container);
        });
        container.appendChild(tplSec);

        // 4. 自定义闭合标签过滤
        const stripSec = document.createElement('section');
        stripSec.className = 'wc-section';
        const stripTags = Array.isArray(p.stripTags) ? p.stripTags : DEFAULT_STRIP_TAGS;
        stripSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">自定义闭合标签过滤（送入副模型前自动剥离）</h3>
                <button type="button" class="wc-btn wc-btn-sm" id="wc-reset-tags">恢复默认标签</button>
            </div>
            <div class="wc-muted">填标签名（如 <span class="wc-mono">think_nya</span>、<span class="wc-mono">UpdateVariable</span>、<span class="wc-mono">comment</span>，支持前缀通配如 <span class="wc-mono">think*</span>），自动剥离其成对闭合块与自闭合标签。</div>
            <div class="wc-row">
                <div class="wc-chip-bar wc-grow">
                    ${stripTags.map((t, idx) => `
                        <span class="wc-tag wc-mono">&lt;${esc(t)}&gt; <button type="button" class="wc-btn-ghost" style="border:none;cursor:pointer;padding:0 3px;color:inherit;" data-del-tag="${idx}" aria-label="移除标签 ${esc(t)}">×</button></span>
                    `).join('') || '<span class="wc-muted">无过滤标签</span>'}
                </div>
                <input class="wc-input" id="wc-add-tag-input" placeholder="标签名（如 think_nya）" style="max-width:190px;" />
                <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-add-tag-btn">添加过滤标签</button>
            </div>
        `;
        stripSec.querySelectorAll('[data-del-tag]').forEach((b) => {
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
        stripSec.querySelector('#wc-add-tag-btn').addEventListener('click', async () => {
            const raw = stripSec.querySelector('#wc-add-tag-input').value.trim().replace(/^<\/?|\/?>$/g, '');
            if (!raw) return;
            await app.settingsStore.update((draft) => {
                const arr = Array.isArray(draft.prompts.stripTags) ? draft.prompts.stripTags : [...DEFAULT_STRIP_TAGS];
                if (!arr.includes(raw)) arr.push(raw);
                draft.prompts.stripTags = arr;
                return draft;
            });
            showToast(`已添加过滤标签 <${raw}>`, 'ok');
            renderPrompts(container);
        });
        stripSec.querySelector('#wc-reset-tags').addEventListener('click', async () => {
            await app.settingsStore.setPath('prompts.stripTags', [...DEFAULT_STRIP_TAGS]);
            showToast('已恢复默认过滤标签');
            renderPrompts(container);
        });
        container.appendChild(stripSec);

        // 5. 词典干预表（黑名单 + 强制正名映射表）
        const dictSec = document.createElement('section');
        dictSec.className = 'wc-section';
        const blacklist = p.blacklist || [];
        const aliases = p.canonicalAliases || [];

        dictSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">词典干预：禁止建页黑名单与强制正名映射</h3>
            </div>
            <div class="wc-field">
                <span class="wc-label">禁止建页黑名单</span>
                <div class="wc-row">
                    <div class="wc-chip-bar wc-grow">
                        ${blacklist.map((w, idx) => `
                            <span class="wc-tag">${esc(w)} <button type="button" class="wc-btn-ghost" style="border:none;cursor:pointer;padding:0 3px;color:inherit;" data-del-bl="${idx}" aria-label="移除 ${esc(w)}">×</button></span>
                        `).join('') || '<span class="wc-muted">无黑名单词</span>'}
                    </div>
                    <input class="wc-input" id="wc-add-bl-input" placeholder="如：路人甲" style="max-width:170px;" />
                    <button type="button" class="wc-btn wc-btn-sm" id="wc-add-bl-btn">添加黑名单</button>
                </div>
            </div>
            <div class="wc-field">
                <span class="wc-label">强制正名映射表（别名 → 正名）</span>
                <div class="wc-row">
                    <input class="wc-input wc-grow" id="wc-map-alias" placeholder="别名 / 昵称（如：雪儿）" />
                    <input class="wc-input wc-grow" id="wc-map-canonical" placeholder="归并正名（如：林雪）" />
                    <button type="button" class="wc-btn wc-btn-sm wc-btn-primary" id="wc-add-map-btn">添加映射</button>
                </div>
                <div class="wc-table-wrap" tabindex="0" role="region" aria-label="强制正名映射表">
                    <table class="wc-table">
                        <thead>
                            <tr>
                                <th>别名 / 称谓</th>
                                <th>归并正名</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${aliases.map((row, idx) => `
                                <tr>
                                    <td data-label="别名">${esc(row.alias)}</td>
                                    <td data-label="归并正名" style="font-weight:600;">${esc(row.canonical)}</td>
                                    <td data-label="操作"><button type="button" class="wc-btn wc-btn-sm wc-btn-danger" data-del-map="${idx}">删除</button></td>
                                </tr>
                            `).join('') || '<tr><td colspan="3" class="wc-muted">暂无强制映射条目</td></tr>'}
                        </tbody>
                    </table>
                </div>
            </div>
        `;

        dictSec.querySelectorAll('[data-del-bl]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    draft.prompts.blacklist.splice(Number(b.dataset.delBl), 1);
                    return draft;
                });
                renderPrompts(container);
            });
        });
        dictSec.querySelector('#wc-add-bl-btn').addEventListener('click', async () => {
            const val = dictSec.querySelector('#wc-add-bl-input').value.trim();
            if (!val) return;
            await app.settingsStore.update((draft) => {
                if (!draft.prompts.blacklist.includes(val)) draft.prompts.blacklist.push(val);
                return draft;
            });
            renderPrompts(container);
        });
        dictSec.querySelector('#wc-add-map-btn').addEventListener('click', async () => {
            const alias = dictSec.querySelector('#wc-map-alias').value.trim();
            const canonical = dictSec.querySelector('#wc-map-canonical').value.trim();
            if (!alias || !canonical) return;
            await app.settingsStore.update((draft) => {
                draft.prompts.canonicalAliases.push({ alias, canonical });
                return draft;
            });
            app.readPipeline.syncAliasMatcher();
            renderPrompts(container);
        });
        dictSec.querySelectorAll('[data-del-map]').forEach((b) => {
            b.addEventListener('click', async () => {
                await app.settingsStore.update((draft) => {
                    draft.prompts.canonicalAliases.splice(Number(b.dataset.delMap), 1);
                    return draft;
                });
                app.readPipeline.syncAliasMatcher();
                renderPrompts(container);
            });
        });

        container.appendChild(dictSec);
    };
}
