import test from 'node:test';
import assert from 'node:assert/strict';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { chatCompletion } from '../src/write-path/api-client.js';
import { buildExtractionMessages } from '../src/write-path/extractor.js';
import { runBatchExtractionPipeline } from '../src/write-path/extraction-runner.js';

test('编译队列跟随晚加载和重挂的 fetch，保留显式注入', async () => {
    const original = globalThis.fetch;
    const reply = value => async () => new Response(JSON.stringify({ choices: [{ message: { content: value } }] }));
    try {
        globalThis.fetch = reply('initial');
        const queue = new CompileJobQueue({});
        const custom = new CompileJobQueue({ fetchImpl: reply('custom') });
        const send = q => chatCompletion({
            profile: { baseUrl: 'https://example.invalid/v1', model: 'test', retries: 0 },
            messages: [{ role: 'user', content: 'test' }], fetchImpl: q.fetchImpl
        });
        for (const value of ['late', 'reloaded']) {
            globalThis.fetch = reply(value);
            assert.equal(await send(queue), value);
            assert.equal(await send(custom), 'custom');
        }
    } finally {
        globalThis.fetch = original;
    }
});

test('抽取统计仅计入实际插入的预设，回退时报告激活名称', () => {
    const preset = content => ({ prompts: [
        { identifier: 'a', content }, { identifier: 'chatHistory', marker: true },
        { identifier: 'b', content: 'tail' }
    ] });
    const stContext = {
        chatCompletionSettings: preset('active'),
        getPresetManager: () => ({
            getSelectedPresetName: () => 'A',
            getCompletionPresetByName: name => name === 'B' ? preset('selected') : null
        })
    };
    for (const [presetName, name, content] of [['B', 'B', 'selected'], ['missing', 'A', 'active']]) {
        let stats;
        const messages = buildExtractionMessages({
            rawBatch: 'test', batchId: 'test', entityIndex: '', stContext,
            settings: { prompts: { stPreset: { enabled: true, presetName, insertPosition: 'before_history' } } },
            onPreset: info => { stats = info; }
        });
        assert.deepEqual(stats, { name, count: 1, chars: content.length });
        assert.equal(messages[0].content, content);
        assert.ok(!messages.some(m => m.content === 'tail'));
    }
});

test('两楼拒答直接回退，不误报切分', async () => {
    const logs = [];
    const attempts = [];
    await runBatchExtractionPipeline({
        startFloor: 71, endFloor: 72, cleanedFullBatch: 'test',
        settings: { prompts: { stPreset: { enabled: true } } },
        pushLog: msg => logs.push(msg),
        callAndParseFn: async (_, id, settings) => {
            attempts.push(settings.prompts.stPreset.enabled);
            if (attempts.length === 1) throw Object.assign(new Error(), { code: 'CONTENT_REFUSAL' });
            return {};
        }
    });
    assert.deepEqual(attempts, [true, false]);
    assert.match(logs.join(' '), /跳过切分/);
});
