import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once, getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { DecisionRouter } from '../src/read-path/decision-router.js';
import { formatAttemptLabel } from '../src/ui/tab-api.js';
import {
    chatCompletion, chatCompletionTurn, testConnection, clearRequestDiagnostics,
    fetchModels, fetchDecisionModels, createEmbeddingsBatch, testEmbeddingConnection, testDecisionsConnection,
    getRecentRequestDiagnostics as recent, formatDiagnosticsForCopy
} from '../src/write-path/api-client.js';

beforeEach(clearRequestDiagnostics);

test('HTTP 200 鉴权失败不重复发送，暂时性错误仍可恢复', async () => {
    for (const [type, attempts] of [['auth_error', 1], ['server_error', 2]]) {
        let calls = 0;
        const request = chatCompletion({
            profile: { ...profile, retries: 2 }, messages,
            fetchImpl: async () => Response.json(++calls === 1 ? { error: { type } } : completion('ok'))
        });
        if (attempts === 1) await assert.rejects(request, { code: 'INVALID_MODEL_JSON' });
        else assert.equal(await request, 'ok');
        assert.equal(calls, attempts);
    }
});

const messages = [{ role: 'user', content: '私密文本' }];
const profile = { model: 'local', baseUrl: 'https://example.invalid', retries: 0 };
const completion = content => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

async function localApi(t, respond) {
    const bodies = [];
    const server = createServer(async (req, res) => {
        if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
            res.writeHead(404).end();
            return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        bodies.push(JSON.parse(raw));
        res.setHeader('content-type', 'application/json');
        respond(res, bodies.length);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    return { baseUrl: 'http://127.0.0.1:' + server.address().port, bodies };
}

test('真实编译队列 → 本机服务：参数降级、限流重试、抽取预设与耗时均可追踪', async t => {
    const { baseUrl, bodies } = await localApi(t, (res, n) => {
        if (n === 1) return res.writeHead(422).end('unsupported response_format');
        if (n === 2) return res.writeHead(429, { 'Retry-After': '0.05' }).end('私密文本');
        res.end(JSON.stringify(completion('{"episode_summary":"旧屋阅读。","events":[]}')));
    });
    const storage = new MemoryStorageAdapter();
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    await settingsStore.update(s => {
        Object.assign(s.api.profiles[0], { baseUrl, model: 'local', retries: 1, timeoutMs: 90000 });
        Object.assign(s.prompts.stPreset, { enabled: true, insertPosition: 'before_history' });
        s.runner.autoHideCompiledFloors = false;
        s.review.policy = 'auto';
        return s;
    });
    const vaultManager = new VaultManager();
    await vaultManager.init();
    t.after(() => vaultManager.dispose());
    const vcs = new MiniVCS(storage, vaultManager);
    await vcs.initializeNewVault();
    const stContextProvider = () => ({ chatCompletionSettings: { prompts: [
        { identifier: 'a', content: '预设指令' }, { identifier: 'chatHistory', marker: true },
        { identifier: 'b', content: '尾部指令' }
    ] } });
    const queue = new CompileJobQueue({ storage, vaultManager, vcs, settingsStore, stContextProvider });
    await queue.executeSingleBatch({
        startFloor: 1, endFloor: 2,
        messages: [{ is_user: true, mes: '私密文本' }, { is_user: false, mes: '旧屋阅读。' }]
    });
    assert.equal((await vcs.getHeadCommit()).compiledThrough, 2);
    assert.deepEqual(bodies.map(b => Boolean(b.response_format)), [true, false, false]);
    for (const body of bodies) {
        assert.equal(body.messages[0].content, '预设指令');
        assert.ok(!body.messages.some(m => m.content === '尾部指令'));
        assert.deepEqual(Object.keys(body.messages[0]), ['role', 'content']);
        assert.ok(!('taskType' in body));
    }
    const attempts = recent().reverse();
    assert.deepEqual(attempts.map(a => [a.httpStatus, a.attempt, a.retry, a.action]), [
        [422, 1, 0, 'downgrade'], [429, 2, 0, 'retry'], [200, 3, 1, 'stop']
    ]);
    assert.equal(attempts[1].delayMs, 50);
    assert.ok(attempts[2].totalElapsedMs >= 40);
    for (const a of attempts) {
        assert.equal(a.requestId, attempts[0].requestId);
        assert.equal(a.timeoutMs, 90000);
        assert.equal(a.taskType, 'extract');
        assert.equal(a.presetEntryCount, 1);
        assert.equal(a.presetApplied, true);
    }
    assert.doesNotMatch(formatDiagnosticsForCopy(), /私密文本|预设指令|尾部指令/);
});

test('本机服务发送响应头后停滞，保留 HTTP 状态，客户端到期确实断开连接', { timeout: 5000 }, async t => {
    const closed = Promise.withResolvers();
    const { baseUrl } = await localApi(t, res => {
        res.once('close', closed.resolve);
        res.writeHead(200);
        res.write('{"choices":[');
    });
    await assert.rejects(testConnection({ baseUrl, model: 'slow', timeoutMs: 350 }), { code: 'WIKI_REQUEST_TIMEOUT' });
    await closed.promise;
    const [d] = recent();
    assert.deepEqual([d.taskType, d.route, d.httpStatus, d.outcome], ['test_connection', 'direct', 200, 'timeout']);
    assert.match(formatAttemptLabel(d), /直连 · HTTP 200/);
});

test('无 HTTP 状态的直连、代理、宿主回退以实际通道区分，错误正文不进复制报告', async t => {
    const old = globalThis.window;
    globalThis.window = { SillyTavern: { getContext: () => ({ getRequestHeaders: () => ({}) }) } };
    t.after(() => { if (old === undefined) delete globalThis.window; else globalThis.window = old; });
    for (const useStProxy of [false, true]) {
        let target;
        await assert.rejects(chatCompletion({
            profile, messages, useStProxy, fetchImpl: async url => {
                target = url;
                throw new Error('插件回显私密文本');
            }
        }), /插件回显/);
        assert.equal(target.startsWith('/proxy/'), useStProxy);
        const [d] = recent();
        assert.equal(d.httpStatus, null);
        assert.equal(d.route, useStProxy ? 'st_proxy' : 'direct');
        assert.match(formatAttemptLabel(d), useStProxy ? /酒馆代理 · 无 HTTP/ : /直连 · 无 HTTP/);
    }
    assert.equal(await chatCompletion({
        profile, messages, connectionMode: 'st_profile', stContext: { generateQuietPrompt: async () => 'reply' }
    }), 'reply');
    assert.match(formatAttemptLabel(recent()[0]), /酒馆 Profile → 酒馆主 API/);
    assert.match(formatDiagnosticsForCopy(), /route=st_main .*requested=st_profile/);
    assert.doesNotMatch(formatDiagnosticsForCopy(), /私密文本/);
});

test('Profile 选择不污染持久化接口，宿主收到 ID 和信号，用户中止后迟到结果作废', async () => {
    const store = new SettingsStore(new MemoryStorageAdapter());
    await store.load();
    await store.update(s => {
        s.api.connectionMode = 'st_profile';
        s.api.stProfileId = '本地档案';
        s.api.profiles.push({ ...profile, id: 'custom', kind: 'chat', retries: 2 });
        return s;
    });
    const selected = store.getProfileForTask('polish', 'custom');
    assert.equal(selected.id, 'custom');
    assert.equal(selected.stProfileId, '本地档案');
    assert.ok(!('stProfileId' in store.get().api.profiles[1]));
    const external = new AbortController();
    const deferred = Promise.withResolvers();
    const started = Promise.withResolvers();
    const stContext = {
        extensionSettings: { connectionManager: { profiles: [{ name: '本地档案', id: 'st-id' }] } },
        ConnectionManagerRequestService: { sendRequest(...args) { started.resolve(args); return deferred.promise; } }
    };
    const pending = chatCompletionTurn({
        profile: selected, messages, stContext, connectionMode: 'st_profile', signal: external.signal
    });
    const [id, sent, , options] = await started.promise;
    assert.equal(id, 'st-id');
    assert.equal(sent, messages);
    const reason = new Error('用户停止');
    external.abort(reason);
    await assert.rejects(pending, e => e === reason);
    assert.equal(options.signal.reason, reason);
    assert.equal(getEventListeners(external.signal, 'abort').length, 0);
    deferred.resolve('too late');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(recent().map(d => [d.route, d.outcome]), [['st_profile', 'cancelled']]);
});

test('宿主主 API 或不配合的 fetch 插件均须按时结束等待，已取消时不发请求', async () => {
    for (const connectionMode of ['direct', 'st_main']) {
        let calls = 0;
        const hang = () => { calls++; return new Promise(() => {}); };
        const options = {
            profile: { ...profile, timeoutMs: 40, retries: connectionMode === 'direct' ? 0 : 2 },
            messages, connectionMode, stContext: { generateQuietPrompt: hang },
            fetchImpl: hang, minTimeoutMs: 1
        };
        await assert.rejects(chatCompletion({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
        await assert.rejects(chatCompletion(options), { code: 'WIKI_REQUEST_TIMEOUT' });
        assert.equal(calls, 1);
        assert.equal(recent()[0].route, connectionMode);
        assert.equal(recent()[0].outcome, 'timeout');
    }
});

test('429 退避中止立刻退出，无额外请求或遗留监听器', { timeout: 2000 }, async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = chatCompletion({
        profile: { ...profile, retries: 2 }, messages, signal: controller.signal, fetchImpl: async () => {
            calls++;
            return new Response('slow down', { status: 429, headers: { 'retry-after': '10' } });
        }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(recent()[0].delayMs, 10000);
    controller.abort(new Error('手动停止'));
    await assert.rejects(pending, /手动停止/);
    assert.equal(calls, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.deepEqual(recent().map(item => [item.httpStatus, item.action]), [[429, 'cancelled']]);
    assert.match(formatAttemptLabel(recent()[0]), /已取消/);
});

test('决策通道重用绑定解析；同模型切换宿主 Profile 后不返回旧缓存', async () => {
    const settingsStore = new SettingsStore(new MemoryStorageAdapter());
    await settingsStore.load();
    await settingsStore.update(s => {
        s.api.activeProfiles.decision = s.api.activeProfiles.extract;
        s.api.connectionMode = 'st_profile';
        s.api.stProfileId = 'first';
        s.injection.decision.mode = 'always';
        return s;
    });
    const ids = [];
    const router = new DecisionRouter({ settingsStore, stContextProvider: () => ({
        ConnectionManagerRequestService: { sendRequest: async id => {
            ids.push(id);
            return JSON.stringify({ expand: [id] });
        } }
    }) });
    assert.equal(router.isReady(), true);
    const route = () => router.route({ userQuery: 'query', pagesList: [] });
    assert.deepEqual((await route()).expandTerms, ['first']);
    assert.equal((await route()).fromCache, true);
    await settingsStore.setPath('api.stProfileId', 'second');
    assert.deepEqual((await route()).expandTerms, ['second']);
    assert.deepEqual(ids, ['first', 'second']);
    assert.equal(recent()[0].taskType, 'decision');
    assert.equal(recent()[0].timeoutMs, 4500);
});

test('服务端明确返回 499 与 Wiki 自身超时分别报告，插件不能让诊断带上回显内容', async t => {
    const { baseUrl } = await localApi(t, res => res.writeHead(499).end('context canceled 私密文本'));
    await assert.rejects(chatCompletion({ profile: { ...profile, baseUrl }, messages }), { status: 499 });
    assert.deepEqual(recent().map(d => [d.outcome, d.httpStatus, d.route]), [['http_error', 499, 'direct']]);
    assert.doesNotMatch(formatDiagnosticsForCopy(), /私密文本|timeout=0ms/);
});

test('重试期间 fetch 重新挂载，超时记录按次统计，显式注入保持独立', async t => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        globalThis.fetch = async () => Response.json(completion('new plugin'));
        return new Response('wait', { status: 429, headers: { 'retry-after': '0.01' } });
    };
    const result = await chatCompletion({ profile: { ...profile, retries: 1 }, messages });
    assert.equal(result, 'new plugin');
    assert.equal(calls, 1);
    assert.deepEqual(recent().map(item => item.retry), [1, 0]);
    assert.equal(await chatCompletion({
        profile, messages, fetchImpl: async () => Response.json(completion('custom'))
    }), 'custom');
});

test('直连测试保留非 JSON 提醒，HTTP 200 错误信封不再误报成功', async () => {
    const result = await testConnection({ ...profile, fetchImpl: async () => Response.json(completion('plain text')) });
    assert.equal(result.jsonValid, false);
    assert.equal(recent()[0].outcome, 'non_json');
    await assert.rejects(testConnection({
        ...profile, fetchImpl: async () => Response.json({ error: { message: '私密文本' } })
    }), { code: 'INVALID_MODEL_JSON' });
    assert.equal(recent()[0].outcome, 'envelope');
    assert.doesNotMatch(formatDiagnosticsForCopy(), /私密文本/);
});

test('外部 AbortError 允许按预算重试，用户取消仍直接停止', async () => {
    let calls = 0;
    const reply = await chatCompletion({
        profile: { ...profile, retries: 1 }, messages,
        fetchImpl: async () => {
            if (!calls++) throw new DOMException('upstream', 'AbortError');
            return Response.json(completion('ok'));
        }
    });
    assert.equal(reply, 'ok');
    assert.equal(calls, 2);
});

test('模型列表、向量和专化决策测试响应取消信号，不发出已取消请求', async () => {
    let sent = 0;
    const options = { ...profile, signal: AbortSignal.abort(), fetchImpl: async () => { sent++; } };
    for (const request of [fetchModels, fetchDecisionModels, testEmbeddingConnection, testDecisionsConnection]) {
        await assert.rejects(request(options), { name: 'AbortError' });
    }
    assert.equal(sent, 0);
});

test('向量测试与批量请求共用协议，按索引复位，数组不受支持时回退单条', async () => {
    const inputs = ['甲', '乙'];
    const fetchImpl = async (_, init) => {
        const { input } = JSON.parse(init.body);
        if (Array.isArray(input)) return new Response('', { status: 422 });
        return Response.json({ data: [{ embedding: [input.length, inputs.indexOf(input)] }] });
    };
    assert.equal((await testEmbeddingConnection({ ...profile, fetchImpl })).dim, 2);
    const fallback = await createEmbeddingsBatch({ profile, inputs, fetchImpl });
    assert.deepEqual(fallback.map(v => [...v]), [[1, 0], [1, 1]]);
    const ordered = await createEmbeddingsBatch({ profile, inputs, fetchImpl: async () =>
        Response.json({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }) });
    assert.deepEqual(ordered.map(v => [...v]), [[1], [2]]);
});

test('决策列表不因模型别名缺少关键词而隐藏可选项', async () => {
    const models = await fetchDecisionModels({
        baseUrl: profile.baseUrl,
        fetchImpl: async () => Response.json({ models: ['my-alias', { id: 'decision-test' }] })
    });
    assert.deepEqual(models.map(m => m.id), ['decision-test', 'my-alias']);
});
