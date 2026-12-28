import { chatCompletion } from './api-client.js';

// 业务任务与预设组装阶段可以不同。保持消息数组身份，让诊断保留实际插入的预设统计。
// 选用哪个接口、是否由外层重试及取消信号均由任务调用方决定。
export function requestWriteTask(queue, settings, taskType, {
    profile, apiKey, messages, signal, onRetry,
    stContext = queue.stContextProvider?.() ?? null,
    responseFormatJson = true
}) {
    return chatCompletion({
        taskType, profile, apiKey, messages, signal, onRetry, stContext, responseFormatJson,
        connectionMode: settings.api.connectionMode,
        useStProxy: settings.api.useStProxy,
        fetchImpl: queue.fetchImpl
    });
}
