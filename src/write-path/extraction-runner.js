// 写路径 Step 1 面向过程抽取执行管线：
// 将错误分类、恢复策略规划与递归对半拆分执行解耦，消除深层嵌套 try/catch 与重复切分逻辑。

import { makeBatchId } from './extractor.js';
import { getContentRefusalError } from '../engine/llm-output.js';
import { isInputContextLimitError } from '../engine/input-context-limit.js';

const FORMAT_OR_EMPTY_RE = /JSON|空正文|为空|截断|不完整|格式不合法/i;
const ERROR_SUMMARIES = {
    CONTENT_REFUSAL: '上游触发内容安全拦截',
    INVALID_MODEL_JSON: '副模型返回的 JSON 不完整或格式不合法',
    EMPTY_MODEL_RESPONSE: '副模型返回空正文',
    REASONING_TRUNCATED: '推理模型耗尽输出额度'
};

/** 将抽取阶段抛出的异常分类为明确的策略枚举。 */
export function classifyExtractionError(err, signal = null) {
    if (signal?.aborted) return 'aborted';
    if (err?.code === 'CONTENT_REFUSAL') return 'content_refusal';
    if (err?.code === 'INVALID_MODEL_JSON' || err?.code === 'EMPTY_MODEL_RESPONSE') return 'format_or_truncated';
    if (err?.code === 'REASONING_TRUNCATED') return 'other';
    const status = Number(err?.status || 0);
    if (status === 401 || status === 403 || status === 404) return 'fatal_auth';
    if (isInputContextLimitError(err)) return 'input_context_limit';
    if (err?.code) return 'other';
    const msg = stripErrorDetails(err);
    if (getContentRefusalError(msg)) return 'content_refusal';
    if (FORMAT_OR_EMPTY_RE.test(msg)) return 'format_or_truncated';
    return 'other';
}

function stripErrorDetails(err) {
    return String(err?.message || err || '').split(/(?:返回|原始)片段\s*[:：]/, 1)[0].trim();
}

function summarizeExtractionError(err, kind) {
    if (Object.hasOwn(ERROR_SUMMARIES, err?.code)) return ERROR_SUMMARIES[err.code];
    const first = stripErrorDetails(err)
        .split(/[（()）\[\]【】{}「」『』“”"《》‘’<>。！？；\r\n]|(?<=[.!?])\s/, 1)[0]
        .replace(/[：:，,\s]+$/, '');
    if (first && first.length <= 100) return first;
    return kind === 'content_refusal' ? ERROR_SUMMARIES.CONTENT_REFUSAL : ERROR_SUMMARIES.INVALID_MODEL_JSON;
}

/** 合并对半切分后的前后两段结构化变更集。 */
export function mergeSplitChangesets(firstCs, secondCs, mergedBatchId) {
    return {
        batch_id: mergedBatchId,
        story_time: {
            start: firstCs.story_time?.start || secondCs.story_time?.start || '',
            end: secondCs.story_time?.end || firstCs.story_time?.end || ''
        },
        locations: Array.from(new Set([...(firstCs.locations || []), ...(secondCs.locations || [])])),
        episode_summary: [firstCs.episode_summary, secondCs.episode_summary].filter(Boolean).join('\n'),
        active_cast: secondCs.active_cast?.length ? secondCs.active_cast : (firstCs.active_cast || []),
        events: [...(firstCs.events || []), ...(secondCs.events || [])],
        entity_ops: [...(firstCs.entity_ops || []), ...(secondCs.entity_ops || [])],
        new_entities: [...(firstCs.new_entities || []), ...(secondCs.new_entities || [])],
        foreshadowing_ops: [...(firstCs.foreshadowing_ops || []), ...(secondCs.foreshadowing_ops || [])],
        loop_audit: [...(firstCs.loop_audit || []), ...(secondCs.loop_audit || [])],
        conflicts: [...(firstCs.conflicts || []), ...(secondCs.conflicts || [])]
    };
}

/**
 * 根据首轮失败原因生成扁平有序的恢复策略队列：
 * - 内容安全拦截（PROHIBITED_CONTENT 等）：优先保留当前主预设对半切分打散高敏密度，仍失败再回退纯净编目框架；
 * - JSON 损坏或 Max Tokens 截断：优先关闭主预设排除文风干扰，仍失败再对半切分减小输出体积。
 */
export function buildExtractionRecoveryPlan(errorKind, { hasStPreset = false, floorSpan = 0 } = {}) {
    const canSplit = floorSpan >= 4;
    if (errorKind === 'content_refusal') {
        const plan = [];
        if (canSplit) {
            plan.push({
                id: 'keep_preset_split',
                useStPreset: hasStPreset,
                forceInitialSplit: true,
                maxSplitDepth: 2
            });
        }
        if (hasStPreset) {
            plan.push({
                id: 'pure_framework_split',
                useStPreset: false,
                forceInitialSplit: false,
                maxSplitDepth: canSplit ? 2 : 0
            });
        }
        return plan;
    }

    if (errorKind === 'format_or_truncated') {
        const plan = [];
        if (hasStPreset) {
            plan.push({
                id: 'pure_framework_whole',
                useStPreset: false,
                forceInitialSplit: false,
                maxSplitDepth: 0
            });
        }
        if (canSplit) {
            plan.push({
                id: 'pure_framework_split',
                useStPreset: false,
                forceInitialSplit: true,
                maxSplitDepth: 2
            });
        }
        return plan;
    }

    return [];
}

function buildEffectiveSettings(baseSettings, useStPreset) {
    if (useStPreset || !baseSettings?.prompts?.stPreset?.enabled) {
        return baseSettings;
    }
    return {
        ...baseSettings,
        prompts: {
            ...baseSettings.prompts,
            stPreset: {
                ...baseSettings.prompts.stPreset,
                enabled: false
            }
        }
    };
}

/**
 * 执行单批次结构化抽取管线（首轮常规请求 + 按错误类别声明式策略降级与最多两层对半拆分）。
 */
export async function runBatchExtractionPipeline({
    startFloor,
    endFloor,
    cleanedFullBatch,
    formatSliceFn,
    callAndParseFn,
    settings,
    signal = null,
    pushLog = () => {}
}) {
    const fullBatchId = makeBatchId(startFloor, endFloor);
    const preset = settings?.prompts?.stPreset;
    const hasStPreset = Boolean(preset?.enabled) && preset.applyTo?.extract !== false;
    const floorSpan = endFloor - startFloor + 1;

    const runRange = async (segStart, segEnd, effSettings, maxSplitDepth, depth = 0, { forceSplitHere = false, splitReasonLog = '' } = {}) => {
        const segId = makeBatchId(segStart, segEnd);
        const span = segEnd - segStart + 1;

        const splitAndMerge = async (nextDepth, customLog = '') => {
            const mid = Math.floor((segStart + segEnd) / 2);
            const idA = makeBatchId(segStart, mid);
            const idB = makeBatchId(mid + 1, segEnd);
            pushLog(customLog || `[${segId}] ⚠ 自动对半切分为 ${idA} 与 ${idB} 重试抽取`);
            const csA = await runRange(segStart, mid, effSettings, maxSplitDepth, nextDepth);
            const csB = await runRange(mid + 1, segEnd, effSettings, maxSplitDepth, nextDepth);
            return mergeSplitChangesets(csA, csB, segId);
        };

        if (forceSplitHere && span >= 4) {
            return await splitAndMerge(depth + 1, splitReasonLog);
        }

        const segRaw = (segStart === startFloor && segEnd === endFloor)
            ? cleanedFullBatch
            : formatSliceFn(segStart, segEnd);

        try {
            return await callAndParseFn(segRaw, segId, effSettings);
        } catch (segErr) {
            const kind = classifyExtractionError(segErr, signal);
            if (kind === 'input_context_limit') {
                if (span === 1) throw singleFloorLimit(segStart, segErr);
                return await splitAndMerge(depth + 1, `[${segId}] 输入上下文超限，按原楼号拆分重试（原文不截断，副模型请求次数会增加）`);
            }
            const splittable = (kind === 'content_refusal' || kind === 'format_or_truncated')
                && depth < maxSplitDepth
                && span >= 4;
            if (!splittable) {
                throw segErr;
            }
            return await splitAndMerge(depth + 1);
        }
    };

    // 不自动截去长楼的中段。如果整批无法放入提供商上下文，从真实楼层边界拆分。
    // 任一分段失败，仍由原批次事务处理失败：不提交部分数据、不推进编译游标。
    const singleFloorLimit = (floor, cause) => Object.assign(
        new Error(`F${floor} 单楼及抽取提示词超过副模型输入上下文/请求体限制。请使用上下文更大的模型、缩减预设/自定义提示词或减少 Max Tokens（为输入留出空间）后重试。原文未截断，批次未提交。`, { cause }),
        { code: 'WIKI_SINGLE_FLOOR_CONTEXT_LIMIT' }
    );
    try {
        return await callAndParseFn(cleanedFullBatch, fullBatchId, settings);
    } catch (firstErr) {
        const errorKind = classifyExtractionError(firstErr, signal);
        if (errorKind === 'input_context_limit') {
            if (floorSpan === 1) throw singleFloorLimit(startFloor, firstErr);
            const mid = Math.floor((startFloor + endFloor) / 2);
            pushLog(`[${fullBatchId}] 输入上下文超限，对半拆分重试（原文不截断，副模型请求次数会增加）`);
            const csA = await runRange(startFloor, mid, settings, 2);
            const csB = await runRange(mid + 1, endFloor, settings, 2);
            return mergeSplitChangesets(csA, csB, fullBatchId);
        }
        const plan = buildExtractionRecoveryPlan(errorKind, { hasStPreset, floorSpan });
        if (plan.length === 0) {
            throw firstErr;
        }

        const errPreview = summarizeExtractionError(firstErr, errorKind);
        for (const step of plan) {
            const effSettings = buildEffectiveSettings(settings, step.useStPreset);
            const mid = Math.floor((startFloor + endFloor) / 2);
            const idA = makeBatchId(startFloor, mid);
            const idB = makeBatchId(mid + 1, endFloor);

            let splitReasonLog = '';
            if (step.id === 'keep_preset_split') {
                splitReasonLog = `[${fullBatchId}] ⚠ 触发内容安全拦截（${errPreview}），保留当前预设对半切分为 ${idA} 与 ${idB} 重试`;
            } else if (step.id === 'pure_framework_whole') {
                pushLog(`[${fullBatchId}] ⚠ 主预设模式抽取失败（${errPreview}），自动回退纯净编目框架重试`);
            } else if (step.id === 'pure_framework_split' && errorKind === 'content_refusal') {
                const reason = floorSpan >= 4 ? '保留预设对半重试未成功' : '触发内容安全拦截，批次不足 4 楼，跳过切分';
                pushLog(`[${fullBatchId}] ⚠ ${reason}，回退纯净编目框架重试`);
            } else if (step.id === 'pure_framework_split') {
                splitReasonLog = `[${fullBatchId}] ⚠ 自动对半切分为 ${idA} 与 ${idB} 重试抽取`;
            }

            try {
                return await runRange(startFloor, endFloor, effSettings, step.maxSplitDepth, 0, {
                    forceSplitHere: step.forceInitialSplit,
                    splitReasonLog
                });
            } catch (stepErr) {
                // 用户取消或致命鉴权/路径错误立即早退，不再继续消耗后续恢复策略
                if (signal?.aborted || stepErr?.code === 'WIKI_SINGLE_FLOOR_CONTEXT_LIMIT' || stepErr?.status === 401 || stepErr?.status === 403 || stepErr?.status === 404) {
                    throw stepErr;
                }
                // 当前策略未恢复，继续尝试队列中的下一级策略
            }
        }
        throw firstErr;
    }
}
