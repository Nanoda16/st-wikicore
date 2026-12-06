// 页签 4：提示词与约束规则（题材预设一键填充、自定义编译约束、分阶段 Prompt 编辑器 + 只读 JSON Schema 护栏、黑名单与强制正名映射表）

import { DEFAULT_PROMPTS, DEFAULT_STRIP_TAGS, EXTRACT_DETAIL_PRESETS, GENRE_PRESETS, LOCKED_EXTRACTION_SCHEMA } from '../config/defaults.js';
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
    { id: 'polish', label: '② 状态小节润色（未启用 · 预留）', vars: '{{custom_rules}}, {{entity_name}}, {{facts_to_fold}}' },
    { id: 'arc', label: '③ 整卷归档提炼（运行页「结卷归档」触发）', vars: '{{custom_rules}}, {{arc_range}}, {{episodes_text}}' }
];

export function createPromptsTab(app) {
    let activeTpl = 'extract';

    return async function renderPrompts(container) {
        const settings = app.settingsStore.get();
        const p = settings.prompts;

        container.innerHTML = '';

        // 1. 题材预设与自定义全局编译约束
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

        // 1.5 抽取详略预设（详细程度由提示词决定：给三档现成的，也保留下方自定义约束/模板的完全自由）
        const detailSec = document.createElement('section');
        detailSec.className = 'wc-section';
        detailSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">抽取详略预设（事实写多细）</h3>
            </div>
            <div class="wc-muted" style="margin-bottom:8px;">决定每批事件写成多细。想再个性化：上面的「本局专属编译纪律」和下面的分阶段模板都还能自由改，会和所选档位一起生效。</div>
            ${Object.values(EXTRACT_DETAIL_PRESETS).map((d) => `
                <label class="wc-row" style="align-items:flex-start;gap:8px;padding:6px 0;cursor:pointer;">
                    <input type="radio" name="wc-detail-preset" value="${d.id}" ${(p.detailPreset || 'telegraph') === d.id ? 'checked' : ''} style="width:18px;height:18px;margin-top:2px;" />
                    <span><strong>${esc(d.label)}</strong><br /><span class="wc-muted">${esc(d.desc)}</span></span>
                </label>
            `).join('')}
        `;
        detailSec.querySelectorAll('[name="wc-detail-preset"]').forEach((radio) => {
            radio.addEventListener('change', async () => {
                await app.settingsStore.setPath('prompts.detailPreset', radio.value);
                showToast(`已切换详略档位：${EXTRACT_DETAIL_PRESETS[radio.value]?.label || radio.value}（下一批起生效）`);
            });
        });
        container.appendChild(detailSec);

        // 2. 分阶段 Prompt 模板编辑器 + 底部只读 JSON Schema 协议护栏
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
            ${activeTpl === 'polish' ? '<div class="wc-muted" style="margin:4px 0;">提示：此模板目前没有任何流程会调用（预留功能），改它暂时不会影响编译效果。</div>' : ''}
            <textarea class="wc-textarea wc-textarea-mono" id="wc-tpl-editor" style="min-height:190px;">${esc(p.templates?.[activeTpl] || DEFAULT_PROMPTS[activeTpl])}</textarea>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary" id="wc-save-tpl">保存当前阶段模板</button>
            </div>
            ${activeTpl === 'extract' ? `
                <div class="wc-field">
                    <span class="wc-label">底层锁定 JSON Schema 协议护栏（只读，保障代码合并器稳定解析）</span>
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

        // 3. 自定义闭合标签过滤（过滤思维链、状态变量更新、预设自带小总结等，避免进入副模型与 Wiki）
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

        // 4. 词典干预表（黑名单 + 强制正名映射表 @container 响应式）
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
