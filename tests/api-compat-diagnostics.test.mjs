import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SettingsStore } from '../src/config/settings-store.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { isInputContextLimitError } from '../src/engine/input-context-limit.js';
import {
    chatCompletionTurn,
    clearRequestDiagnostics,
    formatDiagnosticsForCopy,
    getRecentRequestDiagnostics,
    recordRequestDiagnostic
} from '../src/write-path/api-client.js';

function jsonResponse(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers }
    });
}

test('关闭强制 response_format 按接口保存，重载后影响请求体且对照组不受影响', async () => {
    clearRequestDiagnostics();
    const db = new MemoryStorageAdapter();
    const store = new SettingsStore(db);
    await store.load();
    await store.update((d) => {
        Object.assign(d.api.profiles[0], {
            name: '兼容接口',
            model: 'compat-model',
            baseUrl: 'https://example.invalid/v1',
            disableResponseFormatJson: true
        });
        d.api.profiles.push({
            ...d.api.profiles[0],
            id: 'control-profile',
            name: '对照接口',
            disableResponseFormatJson: false
        });
        return d;
    });

    const reloaded = new SettingsStore(db);
    await reloaded.load();
    const bodies = [];
    for (const profile of reloaded.get().api.profiles.filter((p) => p.model === 'compat-model')) {
        await chatCompletionTurn({
            profile,
            responseFormatJson: true,
            taskType: 'extract',
            presetApplied: true,
            presetEntryCount: 4,
            messages: [{ role: 'user', content: '私密剧情正文_绝不入诊断' }],
            fetchImpl: async (_url, init) => {
                bodies.push(JSON.parse(init.body));
                return jsonResponse({
                    model: profile.model,
                    choices: [{ finish_reason: 'stop', message: { content: '{}' } }]
                });
            }
        });
    }

    assert.equal(bodies.length, 2);
    assert.equal('response_format' in bodies[0], false);
    assert.deepEqual(bodies[1].response_format, { type: 'json_object' });

    const diags = getRecentRequestDiagnostics();
    assert.equal(diags.length, 2);
    // 最新在前：对照接口在前，兼容接口在后
    assert.equal(diags[0].profileName, '对照接口');
    assert.equal(diags[0].sentResponseFormat, true);
    assert.equal(diags[0].presetApplied, true);
    assert.equal(diags[0].presetEntryCount, 4);
    assert.equal(diags[0].httpStatus, 200);
    assert.equal(diags[0].finishReason, 'stop');
    assert.equal(diags[1].profileName, '兼容接口');
    assert.equal(diags[1].sentResponseFormat, false);
    assert.equal(JSON.stringify(diags).includes('私密剧情正文_绝不入诊断'), false);
});

test('内存环形缓冲最多保留最近 5 条，支持清空', () => {
    clearRequestDiagnostics();
    assert.equal(getRecentRequestDiagnostics().length, 0);

    for (let i = 1; i <= 7; i++) {
        recordRequestDiagnostic({
            taskType: 'extract',
            profileName: `接口${i}`,
            model: `model-${i}`,
            sentResponseFormat: i % 2 === 0,
            presetApplied: i > 3,
            presetEntryCount: i,
            httpStatus: 200,
            finishReason: 'stop',
            elapsedMs: i * 10,
            errorSummary: ''
        });
    }

    const entries = getRecentRequestDiagnostics();
    assert.equal(entries.length, 5);
    assert.deepEqual(entries.map((e) => e.model), ['model-7', 'model-6', 'model-5', 'model-4', 'model-3']);

    // 返回副本不应被外部篡改污染内部状态
    entries[0].model = 'mutated';
    assert.equal(getRecentRequestDiagnostics()[0].model, 'model-7');

    clearRequestDiagnostics();
    assert.equal(getRecentRequestDiagnostics().length, 0);
});

test('诊断记录覆盖降级剥离 response_format、429、finish_reason 截断与空正文，且严防密钥与正文泄露', async () => {
    clearRequestDiagnostics();
    const secretKey = 'sk-super-secret-value-987654';
    const customToken = 'custom-non-sk-token-654321';
    const chatSecret = '主角加密聊天正文不应泄露XYZ';
    const profile = {
        name: '网关测试',
        model: 'gpt-compat',
        baseUrl: 'https://example.invalid/v1',
        retries: 0,
        disableResponseFormatJson: false
    };

    // 1. 400 降级剥离 response_format 重试成功
    const sentPayloads = [];
    await chatCompletionTurn({
        profile,
        apiKey: secretKey,
        responseFormatJson: true,
        taskType: 'extract',
        messages: [{ role: 'user', content: chatSecret }],
        fetchImpl: async (_url, init) => {
            sentPayloads.push(JSON.parse(init.body));
            if (sentPayloads.length === 1) {
                return jsonResponse(
                    { error: { message: `bad response_format Authorization: Bearer ${secretKey} api_key=${customToken}` } },
                    400
                );
            }
            return jsonResponse({
                model: 'gpt-compat',
                choices: [{ finish_reason: 'length', message: { content: '{"ok":true}' } }]
            });
        }
    });
    assert.equal('response_format' in sentPayloads[0], true);
    assert.equal('response_format' in sentPayloads[1], false);

    // 2. 429 错误（retries: 0，直接失败）
    await assert.rejects(() => chatCompletionTurn({
        profile,
        apiKey: customToken,
        taskType: 'profile_synth',
        messages: [{ role: 'user', content: chatSecret }],
        fetchImpl: async () => jsonResponse(
            { error: { message: `rate limit with key ${customToken} and Bearer sk-leaked-999999` } },
            429,
            { 'retry-after': '1' }
        )
    }));

    // 3. 空正文（附带敏感原始片段）
    await assert.rejects(() => chatCompletionTurn({
        profile,
        apiKey: secretKey,
        taskType: 'extract',
        messages: [{ role: 'user', content: chatSecret }],
        fetchImpl: async () => jsonResponse({
            model: 'gpt-compat',
            choices: [{ finish_reason: 'stop', message: { content: '' }, raw_leak: chatSecret }]
        })
    }));

    const diags = getRecentRequestDiagnostics();
    assert.equal(diags.length, 4);
    assert.equal(diags[0].httpStatus, 200);
    assert.equal(diags[0].finishReason, 'stop');
    assert.equal(diags[1].httpStatus, 429);
    assert.equal(diags[1].taskType, 'profile_synth');
    assert.equal(diags[2].httpStatus, 200);
    assert.equal(diags[2].sentResponseFormat, false);
    assert.equal(diags[2].finishReason, 'length');
    assert.equal(diags[3].httpStatus, 400);
    assert.equal(diags[3].sentResponseFormat, true);
    assert.match(diags[3].errorSummary, /response_format/);

    const serialized = JSON.stringify(diags);
    const copied = formatDiagnosticsForCopy(diags);
    for (const haystack of [serialized, copied]) {
        assert.equal(haystack.includes(secretKey), false);
        assert.equal(haystack.includes(customToken), false);
        assert.equal(haystack.includes('sk-leaked-999999'), false);
        assert.equal(haystack.includes(chatSecret), false);
        assert.equal(haystack.includes('raw_leak'), false);
    }
});

test('formatDiagnosticsForCopy 对空记录与含敏感字段的脏对象均安全格式化', () => {
    clearRequestDiagnostics();
    assert.match(formatDiagnosticsForCopy(), /无记录/);

    const text = formatDiagnosticsForCopy([
        {
            ts: '2026-12-26T00:00:00.000Z',
            taskType: 'extract',
            profileName: '主接口',
            model: 'demo-model',
            sentResponseFormat: true,
            presetApplied: true,
            presetEntryCount: 6,
            httpStatus: 500,
            finishReason: 'stop',
            elapsedMs: 321,
            apiKey: 'sk-must-not-appear-1234',
            authorization: 'Bearer secret-hdr-token',
            messages: [{ role: 'user', content: '聊天秘密文本' }],
            errorSummary: 'Authorization=Bearer sk-secret-should-hide-999 rate limit exceeded api_key=abc123 原始片段：这里有聊天正文'
        }
    ]);

    assert.match(text, /ST-WikiCore 最近请求诊断/);
    assert.match(text, /task=extract/);
    assert.match(text, /preset=on\(6\)/);
    assert.match(text, /http=500/);
    assert.match(text, /elapsed=321ms/);
    assert.match(text, /Authorization=\[REDACTED\]/);
    assert.match(text, /api_key=\[REDACTED\]/);
    assert.equal(text.includes('$1'), false);
    assert.equal(text.includes('[REDACTED]]'), false);
    assert.equal(text.includes('sk-must-not-appear-1234'), false);
    assert.equal(text.includes('secret-hdr-token'), false);
    assert.equal(text.includes('sk-secret-should-hide-999'), false);
    assert.equal(text.includes('abc123'), false);
    assert.equal(text.includes('聊天秘密文本'), false);
    assert.equal(text.includes('这里有聊天正文'), false);
});

test('上游输入上下文超限错误识别不退化，且 chatCompletionTurn 早退不重试并记录状态码', async () => {
    clearRequestDiagnostics();
    assert.equal(isInputContextLimitError({ status: 413, message: 'payload too large' }), true);
    assert.equal(isInputContextLimitError({ code: 'context_length_exceeded', message: 'too long' }), true);
    assert.equal(isInputContextLimitError({ message: 'maximum context length is 32768 tokens' }), true);
    assert.equal(isInputContextLimitError({ message: '输入上下文超限，请缩短' }), true);
    assert.equal(isInputContextLimitError({ status: 400, message: 'invalid parameter temperature' }), false);
    assert.equal(isInputContextLimitError({ code: 'REASONING_TRUNCATED', message: 'length limit' }), false);

    let callCount = 0;
    await assert.rejects(
        () => chatCompletionTurn({
            profile: {
                name: '长楼测试',
                model: 'demo-chat',
                baseUrl: 'https://example.invalid/v1',
                retries: 2
            },
            taskType: 'extract',
            messages: [{ role: 'user', content: 'x' }],
            fetchImpl: async () => {
                callCount += 1;
                return jsonResponse({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }, 400);
            }
        }),
        (err) => isInputContextLimitError(err)
    );
    assert.equal(callCount, 1);
    const [latest] = getRecentRequestDiagnostics();
    assert.equal(latest.httpStatus, 400);
    assert.match(latest.errorSummary, /输入上下文超限/);
});

test('旧版 update25 临时指南已删除且 README 不再引用', () => {
    const root = process.cwd();
    assert.equal(fs.existsSync(path.join(root, 'docs', 'update25-guide.md')), false);
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.equal(readme.includes('docs/update25-guide.md'), false);
});

test('主力直连新默认 300 秒；已有接口 90 秒及用户自选值重载后保留', async () => {
    const db = new MemoryStorageAdapter();
    const store = new SettingsStore(db);
    await store.load();
    assert.equal(store.get().api.profiles[0].timeoutMs, 300000);
    for (const timeoutMs of [90000, 450000]) {
        await store.update(d => { d.api.profiles[0].timeoutMs = timeoutMs; return d; });
        const again = new SettingsStore(db);
        await again.load();
        assert.equal(again.get().api.profiles[0].timeoutMs, timeoutMs);
    }
});

test('直连超时按次计时，可不重试；逐次诊断显示实际尝试数', async () => {
    const realTimer = globalThis.setTimeout;
    const armed = [];
    globalThis.setTimeout = (cb, ms, ...args) => { armed.push(ms); return realTimer(cb, 0, ...args); };
    try {
        for (const retries of [0, 1]) {
            clearRequestDiagnostics();
            armed.length = 0;
            let calls = 0;
            await assert.rejects(chatCompletionTurn({
                profile: {model:'lab', baseUrl:'https://example.invalid', retries, timeoutMs:5000},
                messages:[{role:'user',content:'test'}],
                fetchImpl: async (_url, {signal}) => {
                    calls++;
                    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
                }
            }), new RegExp('5000ms.*第 ' + (retries+1) + '/' + (retries+1) + ' 次尝试，已结束'));
            assert.equal(calls, retries + 1);
            assert.equal(armed.filter(x => x===5000).length, retries + 1);
            if (retries) assert.ok(getRecentRequestDiagnostics().some(d => d.errorSummary.includes('即将重试')));
        }
    } finally { globalThis.setTimeout = realTimer; }
});

test('收到响应头但响应体迟迟未结束，仍能触发本次超时或手动取消', async () => {
    for (const manual of [false, true]) {
        const realTimer = globalThis.setTimeout;
        const external = new AbortController();
        let enteredBody = false;
        try {
            globalThis.setTimeout = (cb, ms, ...args) => realTimer(cb, ms === 5000 ? 20 : ms, ...args);
            const pending = chatCompletionTurn({
                profile: {model:'lab',baseUrl:'https://example.invalid',retries:0,timeoutMs:5000},
                messages:[{role:'user',content:'test'}], signal:external.signal,
                fetchImpl: async (_url, {signal}) => ({text: () => new Promise((_,reject) => {
                    enteredBody = true;
                    signal.addEventListener('abort', () => reject(new DOMException('aborted','AbortError')), {once:true});
                    if (manual) external.abort(new Error('用户已停止'));
                })})
            });
            await assert.rejects(pending, manual ? /用户已停止/ : /5000ms.*1\/1/);
            assert.equal(enteredBody, true);
        } finally { globalThis.setTimeout = realTimer; }
    }
});
