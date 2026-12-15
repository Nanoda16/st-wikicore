import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultSettings } from '../src/config/defaults.js';
import { SettingsStore } from '../src/config/settings-store.js';
import {
    EVENT_LINKS_PATH, computeEventFingerprint, computeLegacyEventFingerprint,
    findBulletIndexByFingerprint, findEventLinkByTimelineLine, makeEventId, matchIndexedEventBullet,
    normalizeEventBody, threeWayMergeEventLinksJson, upsertEventLink
} from '../src/engine/event-links.js';
import { extractBulletFloor, parsePageMarkdown, parseSectionBullets, serializePageMarkdown } from '../src/engine/markdown-ast.js';
import { VaultManager } from '../src/engine/vault-manager.js';
import { MemoryStorageAdapter } from '../src/storage/adapter.js';
import { MiniVCS } from '../src/storage/mini-vcs.js';
import { chatCompletion, chatCompletionTurn } from '../src/write-path/api-client.js';
import {
    applyTimelineIndexPatch, decorateTimelineBullet, extractTimelineAnnotationsFromLines, syncTimelineAnnotationsToCharacters
} from '../src/write-path/arc-compiler.js';
import { classifyExtractionError, runBatchExtractionPipeline } from '../src/write-path/extraction-runner.js';
import { parseAndValidateChangeset, repairTruncatedJson } from '../src/write-path/extractor.js';
import { CompileJobQueue } from '../src/write-path/job-queue.js';
import { findBestMatchingBulletIndex, mergeChangeset, purgeFloorRangeFromFiles } from '../src/write-path/merger.js';
import { commitVaultTransaction, threeWayMergeFileDetailed } from '../src/write-path/vault-transaction.js';

const slash = '\\';

test('标量与列表经过一百次读写后按值与文本保持一致', () => {
    const values = [
        '标题: 「蓝灯」与 "纸桥" #一号\n补记\r\n末行\r', '  前后空格  ', '\t', '',
        '[编号]', '{标签}', "'开头", '一号,二号', '内含"双引号"、单引号\'与逗号,',
        String.raw`Q:\纸桥\虚构资料`, String.raw`\\蓝灯台\档案箱`,
        `${slash.repeat(4)}r`, `${slash.repeat(8)}n`, `${slash.repeat(7)}"`, slash.repeat(8)
    ];
    const frontmatter = {
        title: values[0], category: 'lore', summary: values[1], aliases: [...values, null, undefined], tags: values.slice(4, 11),
        first_floor: ' 12 ', updated_through: '第 18 楼\r',
        extra: Object.fromEntries(values.map((value, i) => [`字段${i}`, value]))
    };
    const expected = {
        ...frontmatter,
        aliases: [values[0].trimEnd(), '前后空格', ...values.slice(4)]
    };
    const original = serializePageMarkdown({ frontmatter });
    let markdown = original;
    for (let i = 0; i < 100; i++) {
        const page = parsePageMarkdown(markdown);
        for (const [key, value] of Object.entries(expected)) assert.deepEqual(page.frontmatter[key], value, key);
        markdown = serializePageMarkdown(page);
        assert.equal(markdown, original);
    }
});

test('旧版高重复转义链止损，普通路径与无法判定的长串保持原样', () => {
    const oldEscape = (value, rounds) => {
        for (let i = 0; i < rounds; i++) value = JSON.stringify(value).slice(1, -1);
        return `"${value}"`;
    };
    const path = String.raw`Q:\r台\虚构卷宗`;
    const share = String.raw`\\r台\虚构卷宗`;
    const ambiguousRun = `${slash.repeat(6)}r`;
    const oldMarkdown = [
        '---', `summary: ${oldEscape('编号: 一\r二\n三"蓝灯"', 5)}`,
        `aliases: ['蓝灯''s, 一号', ${oldEscape('甲, "虚构"', 5)}, ${JSON.stringify(path)}, ${JSON.stringify(share)}]`,
        `首路径: ${path}`, `次路径: ${JSON.stringify(share)}`, `保留: ${JSON.stringify(ambiguousRun)}`,
        String.raw`旧式: "Q:\虚构卷宗\林"`, '---'
    ].join('\n');
    const page = parsePageMarkdown(oldMarkdown);
    assert.equal(page.frontmatter.summary, String.raw`编号: 一\r二\n三"蓝灯"`);
    assert.deepEqual(page.frontmatter.aliases, ["蓝灯's, 一号", '甲, "虚构"', path, share]);
    assert.deepEqual(page.frontmatter.extra, { 首路径: path, 次路径: share, 保留: ambiguousRun, 旧式: String.raw`Q:\虚构卷宗\林` });
    const saved = serializePageMarkdown(page);
    assert.equal(serializePageMarkdown(parsePageMarkdown(saved)), saved);
    assert.ok(saved.length < oldMarkdown.length);
});

const first = '[[纸雀甲]]抵达悬铃栈桥';
const second = '[[纸雀乙]]抵达悬铃栈桥';
const floor = 12;
const relPath = 'wiki/characters/纸雀甲.md';
const bullet = (body, at = floor) => `[F${at}] ${body}`;
const pageWith = (...lines) => `---\ntitle: 纸雀甲\ncategory: character\n---\n## 已知事实\n${lines.map((line) => `- ${line}`).join('\n')}`;
const oldFp = computeLegacyEventFingerprint(first);
const legacyEvent = {
    id: `evt_0012_${oldFp}`, floor, fingerprint: oldFp, summary: ']抵达悬铃栈桥',
    actors: ['纸雀甲'],
    targets: [{ relPath, section: '已知事实', fingerprint: oldFp }]
};

test('新事件身份保留句首双链，旧事件仅在唯一时回退并保留稳定编号', () => {
    assert.equal(normalizeEventBody(`- [F12][同步视角][过往回忆] ${first} cite:raw/test.md#F0012`), first);
    assert.notEqual(computeEventFingerprint(first), computeEventFingerprint(second));
    assert.equal(oldFp, computeLegacyEventFingerprint(second));
    assert.notEqual(oldFp, computeEventFingerprint(first));

    const index = { events: [structuredClone(legacyEvent)] };
    assert.equal(findEventLinkByTimelineLine(index, floor, bullet(first))?.id, legacyEvent.id);
    assert.equal(upsertEventLink(index, { floor, summary: first })?.id, legacyEvent.id);
    assert.equal(index.events[0].fingerprint, computeEventFingerprint(first));
    assert.equal(index.events[0].summary, first);
    assert.equal(upsertEventLink(index, { floor, summary: first })?.id, legacyEvent.id);
    assert.notEqual(upsertEventLink(index, { floor, summary: second })?.id, legacyEvent.id);
    const plain = upsertEventLink(index, { floor, summary: '抵达悬铃栈桥' });
    assert.notEqual(plain.id, legacyEvent.id);
    assert.equal(upsertEventLink(index, { floor, summary: plain.summary })?.id, plain.id);
    assert.equal(index.events.length, 3);

    const collision = { id: '旧索引另一条', floor, fingerprint: oldFp, summary: second };
    const ambiguous = { events: [structuredClone(legacyEvent), collision] };
    assert.equal(findEventLinkByTimelineLine(ambiguous, floor, bullet(first)), null);
    assert.equal(findEventLinkByTimelineLine(ambiguous, floor, bullet(second)), null);
    assert.equal(findEventLinkByTimelineLine({ events: [collision] }, floor, bullet(first)), null);
    const inserted = upsertEventLink(ambiguous, { floor, summary: first });
    assert.equal(ambiguous.events.length, 3);
    assert.equal(ambiguous.events[0].fingerprint, oldFp);
    assert.equal(findEventLinkByTimelineLine(ambiguous, floor, bullet(first)), inserted);
});

test('人物条目与时间线回写优先命中新指纹，拒绝旧指纹歧义', () => {
    const section = '已知事实';
    const a = bullet(first);
    const b = bullet(second);
    assert.equal(findBulletIndexByFingerprint(pageWith(a, b), section, computeEventFingerprint(second), floor), 1);
    assert.equal(findBulletIndexByFingerprint(pageWith(a), section, oldFp, floor), 0);
    assert.equal(findBulletIndexByFingerprint(pageWith(a, b), section, oldFp, floor), -1);
    assert.equal(findBulletIndexByFingerprint(pageWith(a, bullet(second, 13)), section, oldFp, floor), 0);
    assert.equal(findBulletIndexByFingerprint(pageWith(a, bullet('抵达悬铃栈桥'), b), section, oldFp, floor), 1);

    const options = { eventIndex: { events: [legacyEvent] }, relPath, eventId: legacyEvent.id };
    assert.equal(findBestMatchingBulletIndex([a], first, options), 0);
    assert.equal(findBestMatchingBulletIndex([a, b], first, options), 0);
    assert.equal(findBestMatchingBulletIndex([a, a, b], first, options), -1);
    assert.equal(findBestMatchingBulletIndex([b], first, options), -1);
    const annotations = [{ kind: 'flashback', floor, sourceLine: a, time: '纸灯节' }];
    const files = { [EVENT_LINKS_PATH]: JSON.stringify(options.eventIndex) };
    const unique = syncTimelineAnnotationsToCharacters({ ...files, [relPath]: pageWith(a) }, annotations);
    assert.equal(unique.movedFlashbacks, 1);
    assert.equal(JSON.parse(unique.updatedFiles[EVENT_LINKS_PATH]).events[0].fingerprint, computeEventFingerprint(first));
    const ambiguous = syncTimelineAnnotationsToCharacters({ ...files, [relPath]: pageWith(a, a, b) }, annotations);
    assert.equal(ambiguous.movedFlashbacks, 0);
    assert.equal(ambiguous.skippedAmbiguous, 1);
});

test('安全拒答正文与错误信封分类准确，正常 JSON 与截断修复照常处理', () => {
    for (const response of [
        'PROHIBITED_CONTENT', '上游提示 finish_reason=SAFETY', '请求返回 content_filter',
        '无法生成回复，触发安全审核。', 'The response was blocked by the safety policy.',
        '{"message":"I can’t assist due to our safety policy."}',
        '安全服务：{"blockReason":"SAFETY"}', '{"promptFeedback":{"blockReason":"BLOCKLIST"}}',
        '{"choices":[{"finish_reason":"content_filter"}]}', '{"error":{"code":"PROHIBITED_CONTENT"}',
        '<wikicore_json></wikicore_json>\nPROHIBITED_CONTENT'
    ]) {
        assert.throws(() => repairTruncatedJson(response), (err) => {
            assert.equal(classifyExtractionError(err), 'content_refusal', response);
            assert.match(err.message, /上游触发内容安全拦截。.*开启酒馆预设接入、调整批次跨度或更换副模型。返回片段：/);
            assert.doesNotMatch(err.message, /Max Tokens|截断/);
            return true;
        });
    }
    const valid = { episode_summary: '纸雀队把 content_filter 刻在虚构告示牌上。' };
    assert.deepEqual(repairTruncatedJson(JSON.stringify(valid)), valid);
    assert.deepEqual(repairTruncatedJson(JSON.stringify(valid).slice(0, -1)), valid);
    assert.throws(() => repairTruncatedJson('仅有一段虚构旁白'), (err) => {
        assert.equal(classifyExtractionError(err), 'format_or_truncated');
        assert.match(err.message, /Max Tokens/);
        return true;
    });
    assert.throws(() => repairTruncatedJson('虚构旁白误写了 policy 字样'), (err) => {
        assert.equal(classifyExtractionError(err), 'format_or_truncated');
        return true;
    });
});

test('抽取重试日志保留完整首句原因与成对括号', async () => {
    const cases = [
        ['副模型返回的 JSON 不完整或格式不合法（常见原因：单批楼层原文过长导致输出触及 Max Tokens 截断，建议将单批跨度设为 5–10 楼）。返回片段：[悬铃栈桥', '副模型返回的 JSON 不完整或格式不合法'],
        ['上游触发内容安全拦截。可尝试开启酒馆预设接入。返回片段：(悬铃栈桥', '上游触发内容安全拦截'],
        ['JSON 无法解析 (invalid format because an exceptionally long diagnostic follows', 'JSON 无法解析'],
        ['JSON 格式不合法：原始片段：「纸雀队临时记录', 'JSON 格式不合法'],
        ['JSON 格式不合法：「纸雀队临时记录', 'JSON 格式不合法'],
        [Object.assign(new Error('原始片段：「纸雀队 safety policy blocked'), { code: 'EMPTY_MODEL_RESPONSE' }), '副模型返回空正文'],
        [Object.assign(new Error('返回片段：「纸雀队 safety policy blocked'), { code: 'INVALID_MODEL_JSON' }), '副模型返回的 JSON 不完整或格式不合法'],
        [Object.assign(new Error('返回片段：「纸雀队临时记录'), { code: 'CONTENT_REFUSAL' }), '上游触发内容安全拦截']
    ];
    for (const [message, expected] of cases) {
        const logs = [];
        let attempts = 0;
        const result = await runBatchExtractionPipeline({
            startFloor: 1, endFloor: 4, cleanedFullBatch: '悬铃栈桥上的虚构记录',
            formatSliceFn: () => '虚构记录切片', settings: { prompts: { stPreset: { enabled: true } } },
            callAndParseFn: async (_raw, id) => {
                if (!attempts++) throw typeof message === 'string' ? new Error(message) : message;
                return { batch_id: id };
            },
            pushLog: (line) => logs.push(line)
        });
        assert.ok(result.batch_id);
        assert.ok(logs[0].includes(`（${expected}）`));
        assert.deepEqual(logs[0].match(/[()（）]/g), ['（', '）']);
        assert.doesNotMatch(logs[0], /建议将单|返回片段|原始片段|「|临时记录/);
    }
});

test('接口配置持久化且关闭强制 JSON 后仍可解析协议正文', async () => {
    const profile = { ...createDefaultSettings().api.profiles[0], model: '纸雀模型', baseUrl: 'https://example.invalid/v1', retries: 0 };
    assert.equal(profile.disableResponseFormatJson, false);
    const records = new Map();
    const storage = {
        get: async (table, key) => structuredClone(records.get(`${table}/${key}`)),
        set: async (table, key, value) => records.set(`${table}/${key}`, structuredClone(value))
    };
    const settings = new SettingsStore(storage);
    await settings.update((draft) => {
        draft.api.profiles = [{ ...profile, disableResponseFormatJson: true }, { ...profile, id: '另一接口' }];
        return draft;
    });
    const reloaded = new SettingsStore(storage);
    const storedProfiles = (await reloaded.load()).api.profiles;
    assert.deepEqual(storedProfiles.map((item) => item.disableResponseFormatJson), [true, false]);

    const expected = { episode_summary: '纸雀队点亮蓝灯。' };
    const requests = [];
    const messages = [{ role: 'user', content: '请编目这段虚构记录并返回 JSON。' }];
    const request = (item, fetchImpl) => chatCompletion({ profile: item, messages, responseFormatJson: true, fetchImpl });
    const fetchImpl = async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return Response.json({ choices: [{ message: { content: `<wikicore_json>${JSON.stringify(expected)}</wikicore_json>` } }] });
    };
    for (const item of storedProfiles) assert.deepEqual(repairTruncatedJson(await request(item, fetchImpl)), expected);
    assert.equal(Object.hasOwn(requests[0], 'response_format'), false);
    assert.deepEqual(requests[1].response_format, { type: 'json_object' });

    let attempts = 0;
    await assert.rejects(request({ ...profile, retries: 2 }, async () => {
        attempts++;
        return new Response('PROHIBITED_CONTENT', { status: 200 });
    }), (err) => classifyExtractionError(err) === 'content_refusal' && /PROHIBITED_CONTENT/.test(err.message));
    assert.equal(attempts, 1);
});

const modelResponse = (content, finish_reason = 'stop', message = {}) => ({
    choices: [{ finish_reason, message: { content, ...message } }]
});
const testProfile = { id: 'paper-model', model: 'paper-catalog', baseUrl: 'https://example.invalid/v1', retries: 0 };
const gateSubject = '[[云甲]]打开星门';
const gatePath = 'wiki/characters/云甲.md';
const gateCite = 'cite:raw/chats/f0005-0008.md#F0008';
const gateLine = `[F8] ${gateSubject} ${gateCite}`;
const gateOldFingerprint = computeLegacyEventFingerprint(gateSubject);
const gateLegacyEvent = {
    id: 'evt_star_gate', floor: 8, summary: ']打开星门', fingerprint: gateOldFingerprint, actors: ['云甲'],
    targets: [{ relPath: gatePath, section: '已知事实', fingerprint: gateOldFingerprint }]
};
const gateIndex = { [EVENT_LINKS_PATH]: JSON.stringify({ updatedThrough: 9, events: [gateLegacyEvent] }) };

function characterPage(title, aliases, lines = []) {
    return [
        '---', `title: ${title}`, 'category: character', `aliases: ${aliases}`, '---',
        '## 已知事实', ...lines.map((line) => `- ${line}`)
    ].join('\n');
}

function sectionBullets(markdown, heading = '已知事实') {
    return parseSectionBullets(parsePageMarkdown(markdown).sections.find((section) => section.heading === heading)?.content);
}

function applyTestChangeset(currentFiles, changeset, at = 8) {
    return mergeChangeset({
        currentFiles, changeset, settings: {}, floorRange: [at, at],
        rawRelPath: 'raw/chats/f0005-0008.md', rawMarkdown: '虚构星港的编目样例'
    });
}

test('队列区间重编失败时保留旧人物事实、索引、原文和编译游标', async (t) => {
    const half = '{"episode_summary":"正在记录虚构星港","events":[';
    const cases = [
        ['内容策略错误信封', modelResponse('{"error":{"code":"content_policy_violation"}}'), /内容安全拦截/],
        ['安全提示信封', modelResponse('{"message":"SAFETY"}'), /内容安全拦截/],
        ['泛化错误信封', modelResponse('{"error":{"message":"星港模型暂不可用"}}'), /JSON 不完整或格式不合法/],
        ['空对象', modelResponse('{}'), /JSON 不完整或格式不合法/],
        ['单字符截断', modelResponse('{'), /JSON 不完整或格式不合法/],
        ['事件列表刚开始即截断', modelResponse(half), /JSON 不完整或格式不合法/],
        ['残缺事件缺少正文', modelResponse('{"batch_id":"F0005-F0008","events":[{"floor":8'), /JSON 不完整或格式不合法/],
        ['无效事件列表混入空辅助数组', modelResponse('{"events":[{"floor":8}],"conflicts":[]}'), /JSON 不完整或格式不合法/],
        ['错误状态混入空事件列表', modelResponse('{"status":"error","message":"SAFETY","events":[]}'), /内容安全拦截/],
        ['大写 FAILED 错误信封', modelResponse('{"events":[],"status":"FAILED","message":"Blocked by the safety policy"}'), /内容安全拦截/],
        ['大写 ERROR 普通错误信封', modelResponse('{"events":[],"status":"ERROR","message":"upstream timeout"}'), /JSON 不完整或格式不合法/],
        ['blocked 状态安全信封', modelResponse('{"events":[],"status":"blocked","message":"Blocked by safety policy"}'), /内容安全拦截/],
        ['截断的首条实体指令', modelResponse('{"entity_ops":[{"entity":"云甲","op":"set_state","field":"所在地"', 'length'), /JSON 不完整或格式不合法/],
        ['未闭合字段名截断', modelResponse('{"batch_id":"F0005-F0008","episode_summary":"云甲登船","active_cast":["云甲"],"eve', 'length'), /JSON 不完整或格式不合法/],
        ['截断的拒答字段', modelResponse('{"events":[],"refusal":"拒', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 status 字段', modelResponse('{"events":[],"status":"FAI', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 ok 字段', modelResponse('{"events":[],"ok":fal', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 finish_reason 字段', modelResponse('{"events":[],"finish_reason":"content_fil', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 choices 拒答字段', modelResponse('{"events":[],"choices":[{"message":{"refusal":"拒', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 choices 空数组容器', modelResponse('{"events":[],"choices":[', 'length'), /JSON 不完整或格式不合法/],
        ['截断的 candidates 空数组容器', modelResponse('{"events":[],"candidates":[', 'length'), /JSON 不完整或格式不合法/],
        ['第二条事件截断重编不得覆盖旧档', modelResponse('{"events":[{"floor":8,"summary":"云甲登船。","actors":["云甲"]},{"floor":8,"summary":"云甲收', 'length'), /JSON 不完整或格式不合法/],
        ['重编第二条事件正文类型为对象', modelResponse('{"events":[{"floor":8,"summary":"云甲登船。","actors":["云甲"]},{"floor":8,"summary":{}}]}'), /JSON 不完整或格式不合法/],
        ['重编第二条事件参与者类型为字符串', modelResponse('{"events":[{"floor":8,"summary":"云甲登船。","actors":["云甲"]},{"floor":8,"summary":"云甲收帆。","actors":"云甲"}]}'), /JSON 不完整或格式不合法/],
        ['显式 null events 字段', modelResponse('{"events":null,"conflicts":[]}'), /JSON 不完整或格式不合法/],
        ['显式 null events 搭配摘要', modelResponse('{"events":null,"episode_summary":"云甲登船"}'), /JSON 不完整或格式不合法/],
        ['对象类型状态字段名', modelResponse('{"entity_ops":[{"entity":"云甲","op":"set_state","field":{"name":"所在地"},"value":"灯塔"}]}'), /JSON 不完整或格式不合法/],
        ['对象类型 events 字段', modelResponse('{"events":{"summary":"云甲登船"},"conflicts":[]}'), /JSON 不完整或格式不合法/],
        ['布尔类型 events 字段', modelResponse('{"episode_summary":"云甲登船","events":false}'), /JSON 不完整或格式不合法/],
        ['对象类型状态值', modelResponse('{"entity_ops":[{"entity":"云甲","op":"set_state","field":"所在地","value":{"name":"灯塔"}}]}'), /JSON 不完整或格式不合法/],
        ['有正文的结束原因', modelResponse(half, 'content_filter'), /内容安全拦截/],
        ['有正文的结构化拒答', modelResponse('{"events":[]}', 'stop', { refusal: '星港模型拒答' }), /内容安全拦截/]
    ];
    const storage = new MemoryStorageAdapter();
    const vaultManager = new VaultManager();
    t.after(() => vaultManager.dispose());
    const settingsStore = new SettingsStore(storage);
    await settingsStore.load();
    await settingsStore.update((settings) => {
        settings.api.profiles = [testProfile];
        settings.api.activeProfiles.extract = testProfile.id;
        settings.prompts.stPreset.enabled = false;
        return settings;
    });
    const vcs = new MiniVCS(storage, vaultManager);
    const initial = await vcs.initializeNewVault({ characterName: '云甲', userName: '云乙' });
    const saved = await vcs.createCommit({
        vaultId: initial.vaultId, parentId: initial.commitId,
        filesMap: {
            ...await vcs.getActiveFiles(), ...gateIndex,
            [gatePath]: characterPage('云甲', '[]', [gateLine, '[F9] 云甲归还铜灯']),
            'raw/chats/f0005-0008.md': '已有的虚构星港原文'
        },
        floorRange: [5, 9], compiledThrough: 9, source: 'manual-edit', summary: '虚构星港旧事实', activate: true
    });
    const before = await vcs.getActiveFiles();
    const messages = Array.from({ length: 9 }, (_, i) => ({ name: '云甲', mes: `虚构星港楼层 ${i + 1}` }));
    const assertFailedRecompile = async (fetchImpl, error) => {
        const queue = new CompileJobQueue({ storage, settingsStore, vcs, vaultManager, fetchImpl });
        queue.setMessageProvider(() => messages);
        await queue.enqueueRange({ startFloor: 5, endFloor: 8, autoStart: false });
        await queue.processQueue();
        const state = queue.getState();
        assert.equal(state.jobs[0].status, 'failed');
        assert.match(state.jobs[0].error, error);
        assert.equal(state.reviews.length, 0);
        assert.ok(!state.logs.some((line) => line.includes('Step 2')));
        const head = await vcs.getHeadCommit();
        assert.equal(head.commitId, saved.commitId);
        assert.equal(head.compiledThrough, 9);
        assert.deepEqual(await vcs.getActiveFiles(), before);
    };
    for (const [name, response, error] of cases) {
        await t.test(name, () => assertFailedRecompile(async () => Response.json(response), error));
    }
    await t.test('前半段抽取成功、后半段失败时仍完整保留旧库', async () => {
        const responses = [
            modelResponse('{'),
            modelResponse('{"events":[{"floor":6,"actors":["云甲"],"summary":"云甲重挂铜灯"}]}'),
            modelResponse('{"message":"SAFETY"}')
        ];
        let attempts = 0;
        await assertFailedRecompile(async () => Response.json(responses[attempts++]), /JSON 不完整或格式不合法/);
        assert.equal(attempts, responses.length);
    });
});

test('抽取保留正常剧情、分开读取错误字段并优先闭合完整事件列表', async () => {
    const events = [
        { summary: '云甲登船，广播说 safety policy blocked。' },
        { summary: '云乙返航，将 content_filter 写在木牌上。' }
    ];
    const payload = { events, status: 'ok', code: 'ok', message: 'ok', blockReason: '', refusal: null };
    const content = JSON.stringify(payload);
    const request = (response, status = 200) => chatCompletion({
        profile: testProfile, messages: [{ role: 'user', content: '编目虚构星港见闻' }],
        responseFormatJson: true, fetchImpl: async () => Response.json(response, { status })
    });
    assert.equal(await request(modelResponse(content, 'stop', { refusal: null })), content);
    assert.deepEqual(parseAndValidateChangeset(content).events.map((event) => event.summary), events.map((event) => event.summary));
    assert.deepEqual(repairTruncatedJson(content.slice(0, -1)), payload);
    assert.deepEqual(repairTruncatedJson(`{"events":${JSON.stringify(events)}`), { events });
    assert.deepEqual(repairTruncatedJson(`{"events":[${JSON.stringify(events[0])}, {"summary":"半句`), { events: events.slice(0, 1) });
    for (const raw of ['{}', '{', '{"error":"模型离线"}', '{"message":"模型离线","detail":"稍后再试"}', '{"events":false}',
        '{"batch_id":"F0005-F0008","events":[{}]}', '[{"events":[]}]']) {
        assert.throws(() => parseAndValidateChangeset(raw), { code: 'INVALID_MODEL_JSON' });
    }
    assert.throws(() => parseAndValidateChangeset({ message: '安全审核未通过' }), { code: 'CONTENT_REFUSAL' });
    assert.throws(() => parseAndValidateChangeset({ code: 'moderation', detail: '任务 blocked' }), { code: 'INVALID_MODEL_JSON' });
    assert.throws(() => parseAndValidateChangeset({ error: { code: 'policy', message: '任务 blocked' }, events: [] }), {
        code: 'CONTENT_REFUSAL'
    });
    for (const [response, code, kind, status] of [
        [modelResponse(' ', 'stop', { refusal: null }), 'EMPTY_MODEL_RESPONSE', 'format_or_truncated'],
        [modelResponse('', 'length', { reasoning_content: 'safety policy blocked', refusal: null }), 'REASONING_TRUNCATED', 'other'],
        [{ ...modelResponse(content), promptFeedback: { blockReason: 'SAFETY' } }, 'CONTENT_REFUSAL', 'content_refusal'],
        [{ ...modelResponse(content), error: { code: 'content_policy_violation' } }, 'CONTENT_REFUSAL', 'content_refusal', 403],
        [modelResponse(content, 'safety'), 'CONTENT_REFUSAL', 'content_refusal']
    ]) {
        await assert.rejects(request(response, status), (err) => err.code === code && classifyExtractionError(err) === kind);
    }
    for (const [error, expected] of [
        [new Error('接口返回空正文，原始片段：{"refusal":null}'), 'format_or_truncated'],
        [new Error('接口异常 {"refusal":null}'), 'other'],
        [new Error('安全审核未通过'), 'content_refusal'],
        [new Error('请求触发安全策略'), 'content_refusal'],
        [Object.assign(new Error('safety policy blocked'), { code: 'REASONING_TRUNCATED' }), 'other'],
        [Object.assign(new Error('safety policy blocked'), { code: 'ECONNRESET' }), 'other']
    ]) assert.equal(classifyExtractionError(error), expected);
});

test('时间线解析、补丁和人物回写保护句首双链及引文，索引指纹与写入行一致', () => {
    assert.deepEqual(extractTimelineAnnotationsFromLines([], [gateLine]), []);
    const initial = { ...gateIndex, [gatePath]: characterPage('云甲', '[]', [gateLine, '[F8] 打开星门']) };
    for (const kind of ['event', 'parallel', 'flashback']) {
        const patch = applyTimelineIndexPatch([gateLine], [{ id: 1, kind, time: '铜灯节' }]);
        const expectedTag = { event: '铜灯节', parallel: '同步视角·铜灯节', flashback: '过往回忆·铜灯节' }[kind];
        const expected = `[F8][${expectedTag}] ${gateSubject} ${gateCite}`;
        assert.deepEqual([...patch.events, ...patch.flashbacks], [expected]);
        const annotations = extractTimelineAnnotationsFromLines(patch.flashbacks, patch.events);
        assert.equal(annotations[0].time, '铜灯节');
        assert.equal(annotations[0].sourceLine, expected);
        const output = syncTimelineAnnotationsToCharacters(initial, annotations);
        const section = kind === 'flashback' ? '过往历程' : '已知事实';
        const written = sectionBullets(output.updatedFiles[gatePath], section).find((line) => line.includes(gateSubject));
        const [event] = JSON.parse(output.updatedFiles[EVENT_LINKS_PATH]).events;
        assert.equal(written, expected);
        assert.equal(event.id, gateLegacyEvent.id);
        assert.equal(event.summary, gateSubject);
        assert.equal(event.fingerprint, computeEventFingerprint(written));
        assert.deepEqual(event.targets, [{ relPath: gatePath, section, fingerprint: computeEventFingerprint(written) }]);
        assert.ok(sectionBullets(output.updatedFiles[gatePath]).includes('[F8] 打开星门'));
    }

    const annotation = { eventId: gateLegacyEvent.id, kind: 'event', floor: 8, time: '铜灯节', sourceLine: gateLine };
    const collision = characterPage('云甲', '[]', ['[F8] 打开星门', `[F9] ${gateSubject}`]);
    for (const entry of [annotation, { ...annotation, floor: 9, sourceLine: `[F9] ${gateSubject}` }]) {
        const result = syncTimelineAnnotationsToCharacters({ ...gateIndex, [gatePath]: collision }, [entry]);
        assert.deepEqual(result.updatedFiles, {});
        assert.equal(result.skippedConflict, 1);
    }
});

test('旧指纹按主体消歧，取代操作仅归档指定楼层和主体的事实', async () => {
    const otherSubject = '[[云乙]]打开星门';
    const prior = structuredClone(gateLegacyEvent);
    const index = { events: [prior] };
    const other = upsertEventLink(index, {
        floor: 8, summary: otherSubject, actors: ['云乙'],
        targets: [{ relPath: 'wiki/characters/云乙.md', section: '已知事实' }]
    });
    assert.notEqual(other.id, prior.id);
    assert.deepEqual(prior, gateLegacyEvent);
    assert.equal(findEventLinkByTimelineLine(index, 8, gateLine).id, prior.id);
    assert.equal(findEventLinkByTimelineLine(index, 8, '[F8] 打开星门'), null);

    const applySupersede = (facts, query = gateSubject, link = gateLegacyEvent) => applyTestChangeset({
        [EVENT_LINKS_PATH]: JSON.stringify({ events: [link] }),
        [gatePath]: characterPage('云甲', '[]', facts)
    }, { entity_ops: [{ entity: '云甲', op: 'supersede_fact', event_id: link.id, value: query, floor: 10 }] }, 10);
    const plain = '[F8] 打开星门';
    const next = `[F9] ${gateSubject}`;
    for (const facts of [[plain, next], [plain, `[F8] ${otherSubject}`], [plain, gateLine, gateLine]]) {
        const result = await applySupersede(facts);
        assert.deepEqual(sectionBullets(result.nextFiles[gatePath]), facts);
        assert.deepEqual(sectionBullets(result.nextFiles[gatePath], '过往历程'), []);
        assert.ok(result.changeLog.every((entry) => entry.type !== 'supersede_fact'));
    }
    const located = findBulletIndexByFingerprint(characterPage('云甲', '[]', [plain, next, gateLine]), '已知事实', gateOldFingerprint, 8, gateSubject);
    assert.equal(located, 2);
    assert.equal(findBulletIndexByFingerprint(characterPage('云甲', '[]', [plain, next]), '已知事实', gateOldFingerprint, 8, gateSubject), -1);

    const result = await applySupersede([plain, next, gateLine], '', { ...gateLegacyEvent, summary: gateSubject });
    assert.deepEqual(sectionBullets(result.nextFiles[gatePath]), [plain, next]);
    assert.deepEqual(sectionBullets(result.nextFiles[gatePath], '过往历程'), [`[已被F10取代] ${gateLine}`]);
    const [archived] = JSON.parse(result.nextFiles[EVENT_LINKS_PATH]).events;
    assert.equal(archived.id, gateLegacyEvent.id);
    assert.equal(archived.supersededByFloor, 10);
    assert.equal(archived.targets[0].section, '过往历程');
    assert.equal(archived.targets[0].fingerprint, computeEventFingerprint(gateLine));
});

test('句首别名在建档前正名，重复合并保持同一人物页、事实和事件 ID', async () => {
    const changeset = {
        episode_summary: '虚构星门试运行。',
        new_entities: [{ name: '云甲', category: 'character', aliases: [' 云壹 ', '  '] }],
        events: [{ floor: 8, actors: [' 云壹 '], summary: '[[云壹]]打开星门' }]
    };
    let files = { [gatePath]: characterPage('云甲', '[" "]') };
    let id;
    for (let pass = 0; pass < 3; pass++) {
        ({ nextFiles: files } = await applyTestChangeset(files, changeset));
        const events = JSON.parse(files[EVENT_LINKS_PATH]).events;
        assert.equal(events.length, 1);
        id ??= events[0].id;
        assert.equal(events[0].id, id);
        assert.match(id, /^evt_0008_[\da-f]{8}$/);
        assert.deepEqual(events[0].actors, ['云甲']);
        assert.equal(events[0].summary, gateSubject);
        assert.equal(events[0].fingerprint, computeEventFingerprint(gateLine));
        assert.deepEqual(sectionBullets(files[gatePath]), [gateLine]);
        assert.deepEqual(Object.keys(files).filter((path) => path.startsWith('wiki/characters/')), [gatePath]);
    }
});

test('超长反斜杠线性清洗，旧引号列表可恢复，规范列表可被 WASM 读取', async (t) => {
    const longRun = slash.repeat(50_000) + 'x';
    const markdown = `---\nsummary: ${JSON.stringify(longRun)}\n---\n`;
    const start = performance.now();
    const parsed = parsePageMarkdown(markdown);
    const elapsed = performance.now() - start;
    assert.equal(parsed.frontmatter.summary, longRun);
    assert.ok(elapsed < 50, `50,000 个连续反斜杠耗时 ${elapsed.toFixed(2)}ms`);
    for (const [list, first] of [["['北风, 南风, 西风]", "'北风"], ['["北风, 南风, 西风]', '"北风']]) {
        const page = parsePageMarkdown(characterPage('云甲', list));
        assert.deepEqual(page.frontmatter.aliases, [first, '南风', '西风']);
    }
    const vault = await new VaultManager().init();
    t.after(() => vault.dispose());
    const list = [' 云壹 ', '  ', '蓝灯,铜铃', '回声"一号"', String.raw`Q:\虚构星港`];
    const clean = ['云壹', ...list.slice(2)];
    const saved = serializePageMarkdown({ frontmatter: { title: '云甲', category: 'character', aliases: list, tags: list } });
    assert.deepEqual(parsePageMarkdown(saved).frontmatter.aliases, clean);
    assert.deepEqual(parsePageMarkdown(saved).frontmatter.tags, clean);
    assert.equal(vault.mainVault.upsertPage(gatePath, saved).ok, true);
    assert.deepEqual(vault.mainVault.getPage('云甲').aliases, clean);
});

test('空白别名不参与见证人匹配，三方合并只保留清洗后的列表元素', async () => {
    const watchPath = 'wiki/characters/星甲.md';
    const live = characterPage('星甲', '[" 星 ", "", " 星壹 "]');
    const result = threeWayMergeFileDetailed(
        characterPage('星甲', '[" 星 "]'), live, characterPage('星甲', '[星, "  ", " 星贰 "]'), watchPath
    );
    assert.deepEqual(parsePageMarkdown(result.content).frontmatter.aliases, ['星', '星壹', '星贰']);
    const current = {
        [watchPath]: characterPage('星甲', '["  ", " 星壹 "]'),
        'wiki/characters/星乙.md': characterPage('星乙', '[" "]'),
        'wiki/characters/星丙.md': characterPage('星丙', '[" 星铃 "]')
    };
    const changed = await applyTestChangeset(current, {
        events: [{
            floor: 8, summary: '云甲点亮铜灯 星甲看守灯室，星铃记下时刻',
            actors: ['云甲'], witnesses: [' 星壹 ', '星乙', '星丙']
        }]
    });
    assert.equal(sectionBullets(changed.nextFiles[watchPath]).length, 1);
    assert.equal(sectionBullets(changed.nextFiles['wiki/characters/星丙.md']).length, 1);
    assert.equal(sectionBullets(changed.nextFiles['wiki/characters/星乙.md']).length, 0);
    assert.ok(!changed.nextFiles['wiki/characters/星壹.md']);
});

test('P0-A 截断只补外层容器并舍弃未闭合条目，完整事件可继续入库', () => {
    const completed = [{ floor: 2, summary: '云甲登船' }, { floor: 2, summary: '云甲返航' }];
    const json = JSON.stringify({ events: completed });
    for (const cut of [1, 2]) assert.deepEqual(repairTruncatedJson(json.slice(0, -cut)), { events: completed });

    const dreamTail = '{"summary":"梦见星港沉没","floor":2,"actors":["云甲"]';
    const prefix = `{"events":[${JSON.stringify(completed[0])},`;
    assert.deepEqual(repairTruncatedJson(prefix + dreamTail), { events: completed.slice(0, 1) });
    assert.deepEqual(parseAndValidateChangeset(prefix + dreamTail).events.map((e) => e.summary), ['云甲登船']);

    const validOp = { entity: '云甲', op: 'set_state', field: '所在地', value: '灯塔' };
    const opPrefix = `{"events":[],"entity_ops":[${JSON.stringify(validOp)},`;
    const opTail = '{"entity":"云甲","op":"set_state","field":"所在地"';
    assert.deepEqual(repairTruncatedJson(opPrefix + opTail).entity_ops, [validOp]);
    assert.equal(parseAndValidateChangeset(`${opPrefix}${opTail},"value":"外港"`).entity_ops.length, 1);

    for (const raw of [
        '{"episode_summary":"星港见闻","events":[',
        '{"locations":[],"events":[{"floor":2,"summary":"半',
        `{"events":[${dreamTail}`,
        '{"events":[],"error":"模型离',
        '{"events":[],"error":null',
        '{"events":[],"error"',
        String.raw`{"events":[],"err\u006fr":"模型离`
    ]) assert.throws(() => parseAndValidateChangeset(raw), { code: 'INVALID_MODEL_JSON' }, raw);
    assert.deepEqual(parseAndValidateChangeset('{"episode_summary":"灯室无事","events":[]}').events, []);
});

test('P0-B 每个业务数组都验证有效元素，空辅助数组无法掩盖全部失效', () => {
    const invalidEntries = {
        events: { floor: 2 },
        entity_ops: { entity: '云甲', op: 'set_state', field: '所在地' },
        new_entities: { name: '  ' },
        foreshadowing_ops: { id: 'fs-lantern', op: 'open', text: ' ' },
        loop_audit: { id: 'fs-lantern', status: '无效状态' }
    };
    for (const [key, entry] of Object.entries(invalidEntries)) {
        const obj = { episode_summary: '云甲编目港区', conflicts: [], [key]: [entry] };
        assert.throws(() => parseAndValidateChangeset(obj), { code: 'INVALID_MODEL_JSON' }, key);
        assert.throws(() => parseAndValidateChangeset(JSON.stringify(obj)), { code: 'INVALID_MODEL_JSON' }, key);
    }
});

test('P0-B 各类实体指令缺少业务参数时丢弃，完整指令仍可用', () => {
    const required = ['set_state', 'set_status', 'set_core', 'add_hearsay', 'add_secret', 'add_promise', 'supersede_fact'];
    const lifecycle = ['reveal_secret', 'retire_secret', 'retire_hearsay', 'resolve_promise'];
    const invalid = [
        ...required.map((op) => ({ op, target: '旧条目', value: ' ' })),
        { op: 'set_relation', value: '友人' }, { op: 'set_relation', target: '云乙' },
        { op: 'evolve_secret', event_id: 'evt_old' }, { op: 'evolve_secret', value: '新秘密' },
        ...lifecycle.map((op) => ({ op, target: ' ' }))
    ];
    for (const entry of invalid) {
        assert.throws(() => parseAndValidateChangeset({
            events: [], entity_ops: [{ entity: '云甲', ...entry }]
        }), { code: 'INVALID_MODEL_JSON' }, entry.op);
    }
    const valid = [
        ...required.map((op) => ({ op, value: '有效记录' })),
        { op: 'set_relation', target: '云乙', value: '友人' },
        { op: 'evolve_secret', target: '旧秘密', value: '新秘密' },
        { op: 'evolve_secret', event_id: 'evt_old', value: '新秘密' },
        ...lifecycle.flatMap((op) => ['value', 'target', 'event_id'].map((key) => ({ op, [key]: '有效定位' })))
    ];
    const obj = { entity_ops: [...invalid, ...valid].map((entry) => ({ entity: '云甲', ...entry })) };
    assert.deepEqual(parseAndValidateChangeset(obj).entity_ops.map((entry) => entry.op), valid.map((entry) => entry.op));
});

test('P0-B 合并器收到空状态值时保留旧状态', async () => {
    const original = characterPage('云甲', '[]', [gateLine]) + '\n## 当前状态\n- 所在地：星港（F8）';
    const merged = await applyTestChangeset({ [gatePath]: original }, {
        entity_ops: [undefined, '', '  '].map((value) => ({
            entity: '云甲', op: 'set_state', field: '所在地', value
        }))
    }, 9);
    assert.deepEqual(sectionBullets(merged.nextFiles[gatePath], '当前状态'), ['所在地：星港（F8）']);
});

test('P0-C 混合业务数组的错误信封优先分类，正常元数据与剧情词语通过', () => {
    for (const signal of [
        { refusal: '港区编目被拒绝' }, { choices: [{ message: { refusal: '拒绝', content: '{}' } }] },
        { blockReason: 'SAFETY' }, { block_reason: 'SAFETY' }, { promptFeedback: { blockReason: 'SAFETY' } },
        { finish_reason: 'content_filter' }, { finishReason: 'SAFETY' },
        { choices: [{ finish_reason: 'content_filter' }] }, { candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] },
        { error: 'SAFETY' }, { error: { code: 'PROHIBITED_CONTENT' } }, { error: { type: 'content_filter' } },
        { error: { message: 'Blocked by the safety policy' } }, { status: 'error', message: 'SAFETY' },
        { status: 'failed', type: 'content_filter' }, { ok: false, detail: 'Blocked by safety policy' },
        ...['content_policy_violation', 'PROHIBITED_CONTENT', 'content_filter'].map((code) => ({ code }))
    ]) {
        const obj = { events: [], ...signal };
        for (const input of [obj, JSON.stringify(obj)]) {
            assert.throws(() => parseAndValidateChangeset(input), { code: 'CONTENT_REFUSAL' }, JSON.stringify(signal));
        }
    }
    for (const error of [{ error: '模型离线' }, { error: { message: '星港服务繁忙' } }, { status: 'error' }]) {
        assert.throws(() => parseAndValidateChangeset({ events: [], ...error }), { code: 'INVALID_MODEL_JSON' });
    }
    const summary = '指示灯上写着 safety policy blocked。';
    const normal = { events: [{ summary }], status: 'ok', code: 'ok', message: 'ok', blockReason: '' };
    assert.equal(parseAndValidateChangeset(normal).events[0].summary, summary);
});

test('P0-C 宿主连接配置保留结束原因并在读取正文前拦截结构化拒答', async () => {
    const body = '{"episode_summary":"云甲检修灯室","events":[]}';
    const request = (response) => chatCompletionTurn({
        profile: { stProfileId: 'fictional-profile', model: 'fictional-model' },
        connectionMode: 'st_profile', messages: [],
        stContext: { ConnectionManagerRequestService: { sendRequest: async () => response } }
    });
    for (const response of [
        modelResponse(body, 'content_filter'),
        modelResponse(body, 'stop', { refusal: '模型拒答' }),
        { content: body, status: 'error', code: 'content_policy_violation', events: [] },
        { message: { content: body, refusal: '模型拒答' } }
    ]) await assert.rejects(request(response), { code: 'CONTENT_REFUSAL' });
    const errorEnvelope = { ...modelResponse(body), status: 'error', message: '星港模型暂不可用' };
    await assert.rejects(request(errorEnvelope), { code: 'INVALID_MODEL_JSON' });
    await assert.rejects(chatCompletionTurn({
        connectionMode: 'st_main', messages: [],
        stContext: { generateQuietPrompt: async () => modelResponse(body, 'content_filter') }
    }), { code: 'CONTENT_REFUSAL' });
    await assert.rejects(chatCompletionTurn({
        profile: testProfile, messages: [], fetchImpl: async () => Response.json(errorEnvelope)
    }), { code: 'INVALID_MODEL_JSON' });
    for (const [response, reason] of [
        [modelResponse(body, 'length'), 'length'], [{ content: body, finish_reason: 'length' }, 'length'], [body, 'stop']
    ]) {
        const turn = await request(response);
        assert.equal(turn.finishReason, reason);
        assert.equal(turn.content, body);
    }
});

test('P1-A 残缺旧摘要涉及多主体时保留旧记录，单主体去重后可安全迁移', () => {
    const original = { ...gateLegacyEvent, actors: ['云甲', '云乙'] };
    const index = { events: [structuredClone(original)] };
    assert.equal(findEventLinkByTimelineLine(index, 8, gateLine), null);
    const inserted = upsertEventLink(index, { id: original.id, floor: 8, summary: gateSubject });
    assert.notEqual(inserted.id, original.id);
    assert.deepEqual(index.events[0], original);
    assert.equal(upsertEventLink(index, { floor: 8, summary: gateSubject }).id, inserted.id);

    const deduped = { events: [{ ...structuredClone(gateLegacyEvent), actors: ['云甲', ' 云甲 '] }] };
    const migrated = upsertEventLink(deduped, { floor: 8, summary: gateSubject });
    assert.equal(migrated.id, original.id);
    assert.equal(migrated.targets[0].fingerprint, computeEventFingerprint(gateSubject));

    const onlyTarget = { events: [{ ...structuredClone(gateLegacyEvent), actors: [] }] };
    assert.equal(upsertEventLink(onlyTarget, { floor: 8, summary: gateSubject }).id, original.id);
    const competing = { events: [
        { ...structuredClone(gateLegacyEvent), actors: [] },
        { id: 'evt_other', floor: 8, summary: '[[云乙]]打开星门', fingerprint: computeEventFingerprint('[[云乙]]打开星门') }
    ] };
    assert.notEqual(upsertEventLink(competing, { floor: 8, summary: gateSubject }).id, original.id);
});

test('P1-A 显式 ID 碰撞和三方分歧分别保留两个自洽的事件', () => {
    const alternate = '[[云乙]]打开星门';
    const alternatePath = 'wiki/characters/云乙.md';
    const index = { events: [] };
    const a = upsertEventLink(index, { id: gateLegacyEvent.id, floor: 8, summary: gateSubject, targets: [{ relPath: gatePath }] });
    const b = upsertEventLink(index, { id: a.id, floor: 8, summary: alternate, targets: [{ relPath: alternatePath }] });
    assert.equal(b.id, makeEventId(8, alternate));
    assert.equal(upsertEventLink(index, { id: a.id, floor: 8, summary: alternate }).id, b.id);
    assert.deepEqual(index.events.map((e) => e.summary), [gateSubject, alternate]);
    const base = JSON.stringify({ events: [gateLegacyEvent] });
    const current = JSON.stringify({ events: [a, { ...a, id: b.id, floor: 9 }] });
    const incoming = JSON.stringify({ events: [{ ...b, id: a.id }] });
    const merged = JSON.parse(threeWayMergeFileDetailed(base, current, incoming, EVENT_LINKS_PATH).content);
    const events = merged.events.filter((e) => e.floor === 8);
    assert.equal(merged.events.length, 3);
    assert.equal(events.find((e) => e.summary === gateSubject).id, a.id);
    assert.equal(events.find((e) => e.summary === alternate).id, `${b.id}_2`);
    for (const event of events) {
        assert.equal(event.fingerprint, computeEventFingerprint(event.summary));
        assert.equal(event.targets.length, 1);
        assert.equal(event.targets[0].relPath, event.summary === gateSubject ? gatePath : alternatePath);
        assert.equal(event.targets[0].fingerprint, event.fingerprint);
    }
    const retried = threeWayMergeFileDetailed(base, JSON.stringify(merged), incoming, EVENT_LINKS_PATH);
    assert.deepEqual(JSON.parse(retried.content), merged);

    const multiActor = { ...gateLegacyEvent, actors: ['云甲', '云乙'] };
    const multiActorJson = JSON.stringify({ events: [multiActor] });
    const migratedBranch = JSON.stringify({ events: [a] });
    const combined = threeWayMergeFileDetailed(base, multiActorJson, migratedBranch, EVENT_LINKS_PATH);
    const combinedRecords = JSON.parse(combined.content).events;
    assert.equal(combinedRecords.length, 2);
    assert.deepEqual(combinedRecords.find((e) => e.id === multiActor.id).actors, multiActor.actors);
    assert.equal(combinedRecords.find((e) => e.summary === gateSubject).id, makeEventId(8, gateSubject));
});

test('P1-B 事件 ID 与完整查询正文冲突时取消归档和时间线写入', async () => {
    const fingerprint = computeEventFingerprint(gateLine);
    const index = { events: [{
        ...gateLegacyEvent, summary: gateSubject, fingerprint,
        targets: [{ ...gateLegacyEvent.targets[0], fingerprint }]
    }] };
    const [event] = index.events;
    const files = { [EVENT_LINKS_PATH]: JSON.stringify(index), [gatePath]: characterPage('云甲', '[]', [gateLine]) };
    for (const query of ['[[云甲]]关闭星门', '云乙打开星门', '[[云乙]]打开星门', '云甲没有打开星门']) {
        assert.equal(matchIndexedEventBullet([gateLine], event, { sourceText: query }).status, 'conflict');
        assert.equal(findBestMatchingBulletIndex([gateLine], query, { eventId: event.id, eventIndex: index, relPath: gatePath }), -1);
        const merged = await applyTestChangeset(files, {
            entity_ops: [{ entity: '云甲', op: 'supersede_fact', event_id: event.id, value: query, floor: 9 }]
        }, 9);
        assert.deepEqual(sectionBullets(merged.nextFiles[gatePath]), [gateLine]);
        assert.deepEqual(sectionBullets(merged.nextFiles[gatePath], '过往历程'), []);
        assert.equal(merged.nextFiles[EVENT_LINKS_PATH], files[EVENT_LINKS_PATH]);
        const sync = syncTimelineAnnotationsToCharacters(files, [{
            eventId: event.id, floor: 8, kind: 'flashback', time: '铜灯节', sourceLine: query
        }]);
        assert.equal(sync.skippedConflict, 1);
        assert.deepEqual(sync.updatedFiles, {});
    }
    for (const query of ['云甲打开星门', '打开星门']) {
        assert.equal(matchIndexedEventBullet([gateLine], event, { sourceText: query }).index, 0);
    }
    const detailed = '[F8] [[云甲]]打开星门，随后举起铜灯';
    const detailedEvent = { ...event, summary: normalizeEventBody(detailed), fingerprint: computeEventFingerprint(detailed) };
    assert.equal(matchIndexedEventBullet([detailed], detailedEvent, { sourceText: '打开星门' }).index, 0);
});

test('P1-C 后补别名先刷新存量事实与索引，是否同批重试都沿用原事件 ID', async () => {
    const oldEvent = { floor: 8, actors: ['云甲'], summary: '[[云壹]]打开星门' };
    const initial = (await applyTestChangeset({ [gatePath]: characterPage('云甲', '[]') }, { events: [oldEvent] })).nextFiles;
    assert.match(sectionBullets(initial[gatePath])[0], /\[\[云壹\]\]/);
    const [oldRecord] = JSON.parse(initial[EVENT_LINKS_PATH]).events;
    const check = (files) => {
        assert.deepEqual(sectionBullets(files[gatePath]), [gateLine]);
        const current = JSON.parse(files[EVENT_LINKS_PATH]).events;
        assert.equal(current.length, 1);
        const [event] = current;
        assert.equal(event.id, oldRecord.id);
        assert.equal(event.summary, gateSubject);
        assert.equal(event.fingerprint, computeEventFingerprint(gateLine));
        assert.deepEqual(event.targets, [{ relPath: gatePath, section: '已知事实', fingerprint: event.fingerprint }]);
    };
    for (const events of [[], [oldEvent]]) {
        const changed = await applyTestChangeset(initial, { new_entities: [{
            name: '云甲', category: 'character', aliases: ['云壹']
        }], events });
        check(changed.nextFiles);
        check((await applyTestChangeset(changed.nextFiles, { events: [oldEvent] })).nextFiles);
    }
    const settingsOnly = await mergeChangeset({
        currentFiles: initial, changeset: { events: [] }, floorRange: [8, 8],
        settings: { prompts: { canonicalAliases: [{ alias: '云壹', canonical: '云甲' }] } }
    });
    check(settingsOnly.nextFiles);

    const staleIndex = { ...initial, [gatePath]: initial[gatePath].replaceAll('[[云壹]]', '[[云甲]]') };
    const refreshed = await applyTestChangeset(staleIndex, {
        new_entities: [{ name: '云甲', category: 'character', aliases: ['云壹'] }]
    });
    check(refreshed.nextFiles);
    const splitRetry = await mergeChangeset({
        currentFiles: initial,
        changeset: { new_entities: [{ name: '云甲', category: 'character', aliases: ['云壹'] }], events: [oldEvent] },
        settings: {}, floorRange: [8, 8], rawRelPath: 'raw/chats/f0008-0008.md'
    });
    check(splitRetry.nextFiles);
});

test('P1-D 楼层只来自句首单层标签或行尾有效引文，双链不会冒充楼层', () => {
    const embedded = '[[F8号艇]]驶入星港';
    for (const line of [embedded, '[[F8]]驶入星港', '[置顶] [[F8]][F9] 登船', '云甲 [F8]登船', '云甲 (F8) 登船',
        '星港#F0008', 'cite:raw/test.md#F0008 之后又登船']) assert.equal(extractBulletFloor(line, 0), 0, line);
    const prefixed = `- [置顶] [F0009] ${embedded}`;
    const cited = `${embedded} cite:raw/test.md#F0012`;
    assert.equal(extractBulletFloor(prefixed), 9);
    assert.equal(extractBulletFloor(cited), 12);
    const patch = applyTimelineIndexPatch([embedded, prefixed, cited], [
        { id: 1, time: '清晨' }, { id: 2, time: '清晨' }, { id: 3, time: '清晨' }
    ]);
    assert.deepEqual(patch.annotations.map((a) => a.floor), [9, 12]);
    assert.deepEqual(extractTimelineAnnotationsFromLines([], patch.events).map((a) => a.floor), [9, 12]);
    const event = { floor: 8, summary: embedded, fingerprint: computeEventFingerprint(embedded) };
    assert.notEqual(matchIndexedEventBullet([embedded], event).status, 'matched');
});

test('P2-A 旧索引缺少目标页时，同层无关人物不会阻断唯一匹配', () => {
    const fingerprint = computeEventFingerprint(gateLine);
    const event = { ...gateLegacyEvent, summary: gateSubject, fingerprint, targets: [] };
    const unrelated = 'wiki/characters/云乙.md';
    const files = {
        [EVENT_LINKS_PATH]: JSON.stringify({ events: [event] }),
        [gatePath]: characterPage('云甲', '[]', [gateLine]),
        [unrelated]: characterPage('云乙', '[]', ['[F8] 云乙清点箱子'])
    };
    const result = syncTimelineAnnotationsToCharacters(files, [{
        eventId: event.id, floor: 8, kind: 'flashback', time: '铜灯节', sourceLine: gateLine
    }]);
    assert.equal(result.skippedConflict, 0);
    assert.equal(result.updatedCharacters, 1);
    assert.equal(result.updatedFiles[unrelated], undefined);
    assert.equal(JSON.parse(result.updatedFiles[EVENT_LINKS_PATH]).events[0].targets[0].relPath, gatePath);
});

test('P2-B 外部 JSON 的反斜杠保真，历史高倍转义仍线性清洗', () => {
    const normal = `${slash.repeat(4)}reports`;
    const oldQuote = `${slash.repeat(31)}"`;
    const oldNewline = `${slash.repeat(32)}n`;
    const page = parsePageMarkdown([
        '---', `summary: ${JSON.stringify(normal)}`, `aliases: [${JSON.stringify(normal)}]`,
        `旧记录: "星灯${oldQuote}换页${oldNewline}"`, '---'
    ].join('\n'));
    assert.equal(page.frontmatter.summary, normal);
    assert.deepEqual(page.frontmatter.aliases, [normal]);
    assert.equal(page.frontmatter.extra.旧记录, '星灯"换页\\n');
    assert.deepEqual(parsePageMarkdown(serializePageMarkdown(page)).frontmatter, page.frontmatter);
});

test('P2-C 混合残缺引号按逗号恢复，保留完整引号项及内部逗号', () => {
    for (const [list, expected] of [
        ["['北风, O'Brien, 西风]", ["'北风", "O'Brien", '西风']],
        ['["北风, "南风", 西风]', ['"北风', '南风', '西风']],
        ["['北风, '南风', 西风]", ["'北风", '南风', '西风']],
        ['["北风, 南风"  , 西风]', ['北风, 南风', '西风']],
        ["['北风, O''Brien'  , 西风]", ["北风, O'Brien", '西风']]
    ]) assert.deepEqual(parsePageMarkdown(characterPage('云甲', list)).frontmatter.aliases, expected, list);
});

test('P2-E 29 到 32 字时间标签可反复提取和替换，正文与引文保持完整', () => {
    for (const length of [29, 30, 31, 32]) {
        const time = '星'.repeat(length);
        for (const opts of [{}, { parallel: true }, { kind: 'flashback' }]) {
            const tagged = decorateTimelineBullet(gateLine, { ...opts, time });
            const [annotation] = extractTimelineAnnotationsFromLines([], [tagged]);
            assert.equal(annotation.time, time);
            const retagged = decorateTimelineBullet(tagged, { ...opts, time: '灯'.repeat(32) + '额外文字' });
            assert.ok(!retagged.includes(time));
            assert.ok(!retagged.includes('额外文字'));
            assert.ok(retagged.endsWith(` ${gateSubject} ${gateCite}`));
            assert.equal(extractTimelineAnnotationsFromLines([], [retagged])[0].time, '灯'.repeat(32));
        }
    }
});

test('抽取重试日志舍弃书名号和其他未闭合符号后的诊断片段', async () => {
    for (const char of ['《', '‘', '<']) {
        const logs = [];
        let failed = false;
        await runBatchExtractionPipeline({
            startFloor: 1, endFloor: 4, cleanedFullBatch: '星港虚构样例',
            formatSliceFn: () => '星港虚构样例', settings: { prompts: { stPreset: { enabled: true } } },
            callAndParseFn: async (_raw, batch_id) => {
                if (!failed) {
                    failed = true;
                    throw new Error(`JSON 出错${char}星港`);
                }
                return { batch_id };
            },
            pushLog: (line) => logs.push(line)
        });
        assert.match(logs[0], /（JSON 出错）/);
        assert.doesNotMatch(logs[0], /[《‘<]|星港/);
    }
});

test('P0-2 合并器拒绝对象类型状态值与非法状态字段名覆盖旧状态', async () => {
    const original = characterPage('云甲', '[]', [gateLine]) + '\n## 当前状态\n- 所在地：星港（F1）\n- 状态：安好（F1）';
    const merged = await applyTestChangeset({ [gatePath]: original }, {
        entity_ops: [
            { entity: '云甲', op: 'set_state', field: '所在地', value: { name: '灯塔' } },
            { entity: '云甲', op: 'set_state', field: { name: '所在地' }, value: '灯塔' }
        ]
    }, 2);
    assert.deepEqual(sectionBullets(merged.nextFiles[gatePath], '当前状态'), ['所在地：星港（F1）', '状态：安好（F1）']);
});

test('P1-1 正负数值与同层晨夜事件在指纹、人物页、取代、查找与三方合并全链路一致', async () => {
    assert.notEqual(computeEventFingerprint('云甲的账户余额为-30'), computeEventFingerprint('云甲的账户余额为30'));
    const baseFiles = {
        'wiki/_meta/timeline.md': '---\ntitle: 编年史时间线\ncategory: _meta\n---\n## 事件年表\n',
        [gatePath]: characterPage('云甲', '[]', [])
    };
    const merged = await applyTestChangeset(baseFiles, {
        events: [
            { floor: 2, actors: ['云甲'], summary: '云甲的账户余额为-30' },
            { floor: 2, actors: ['云甲'], summary: '云甲的账户余额为30' },
            { floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '晨' },
            { floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '夜' }
        ]
    }, 2);
    const charFacts = sectionBullets(merged.nextFiles[gatePath]);
    assert.ok(charFacts.some((l) => l.includes('余额为-30')));
    assert.ok(charFacts.some((l) => l.includes('余额为30')));
    assert.equal(charFacts.filter((l) => l.includes('敲钟')).length, 2);
    assert.ok(charFacts.some((l) => l.includes('[晨]') && l.includes('敲钟')));
    assert.ok(charFacts.some((l) => l.includes('[夜]') && l.includes('敲钟')));

    const timeline = sectionBullets(merged.nextFiles['wiki/_meta/timeline.md'], '事件年表');
    assert.equal(timeline.filter((l) => l.includes('余额为')).length, 2);
    assert.ok(timeline.some((l) => l.includes('[晨]') && l.includes('敲钟')));
    assert.ok(timeline.some((l) => l.includes('[夜]') && l.includes('敲钟')));
    const idx = JSON.parse(merged.nextFiles[EVENT_LINKS_PATH]);
    assert.equal(idx.events.length, 4);
    const negEv = idx.events.find((e) => e.summary.includes('-30'));
    const posEv = idx.events.find((e) => e.summary.includes('为30'));
    const morningEv = idx.events.find((e) => e.storyTime === '晨');
    const nightEv = idx.events.find((e) => e.storyTime === '夜');
    assert.ok(negEv && posEv && morningEv && nightEv);
    assert.equal(findEventLinkByTimelineLine(idx, 2, '[F2][晨] [[云甲]]敲钟')?.id, morningEv.id);
    assert.equal(findEventLinkByTimelineLine(idx, 2, '[F2][夜] [[云甲]]敲钟')?.id, nightEv.id);

    // 冲突的取代（用负数 ID 传正数正文）必须拒绝，不能误归档负数事实
    const wrongSup = await applyTestChangeset(merged.nextFiles, {
        entity_ops: [{ entity: '云甲', op: 'supersede_fact', floor: 3, event_id: negEv.id, value: '云甲的账户余额为30' }]
    }, 3);
    assert.equal(sectionBullets(wrongSup.nextFiles[gatePath], '过往历程').length, 0);

    // 正确取代晨间敲钟后，仅归档晨间事实，夜间事实保留在已知事实中
    const morningSup = await applyTestChangeset(merged.nextFiles, {
        entity_ops: [{ entity: '云甲', op: 'supersede_fact', floor: 3, event_id: morningEv.id, value: '[F2][晨] [[云甲]]敲钟' }]
    }, 3);
    assert.equal(sectionBullets(morningSup.nextFiles[gatePath], '过往历程').length, 1);
    assert.ok(sectionBullets(morningSup.nextFiles[gatePath], '过往历程')[0].includes('[晨]'));
    assert.equal(sectionBullets(morningSup.nextFiles[gatePath]).filter((l) => l.includes('敲钟')).length, 1);
    assert.ok(sectionBullets(morningSup.nextFiles[gatePath]).find((l) => l.includes('敲钟')).includes('[夜]'));

    // 三方合并：双分支从空基线分别新增 -30/30、晨/夜、fact/dream，必须全部保留不得吞事件
    const emptyIdx = JSON.stringify({ version: 1, updatedThrough: 0, events: [] });
    const makeIdx = (ev) => JSON.stringify({ version: 1, updatedThrough: 2, events: [ev] });
    for (const [evA, evB] of [
        [
            { id: 'evt_same', floor: 2, reality: 'fact', temporal: 'present', storyTime: '', summary: '云甲的账户余额为-30', fingerprint: computeEventFingerprint('云甲的账户余额为-30'), actors: ['云甲'], witnesses: [], targets: [] },
            { id: 'evt_same', floor: 2, reality: 'fact', temporal: 'present', storyTime: '', summary: '云甲的账户余额为30', fingerprint: computeEventFingerprint('云甲的账户余额为30'), actors: ['云甲'], witnesses: [], targets: [] }
        ],
        [
            { id: 'evt_clock', floor: 2, reality: 'fact', temporal: 'present', storyTime: '晨', summary: '[[云甲]]敲钟', fingerprint: computeEventFingerprint('[[云甲]]敲钟'), actors: ['云甲'], witnesses: [], targets: [] },
            { id: 'evt_clock', floor: 2, reality: 'fact', temporal: 'present', storyTime: '夜', summary: '[[云甲]]敲钟', fingerprint: computeEventFingerprint('[[云甲]]敲钟'), actors: ['云甲'], witnesses: [], targets: [] }
        ],
        [
            { id: 'evt_real', floor: 2, reality: 'fact', temporal: 'present', storyTime: '', summary: '[[云甲]]敲钟', fingerprint: computeEventFingerprint('[[云甲]]敲钟'), actors: ['云甲'], witnesses: [], targets: [] },
            { id: 'evt_real', floor: 2, reality: 'dream', temporal: 'present', storyTime: '', summary: '[[云甲]]敲钟', fingerprint: computeEventFingerprint('[[云甲]]敲钟'), actors: ['云甲'], witnesses: [], targets: [] }
        ]
    ]) {
        const res = JSON.parse(threeWayMergeEventLinksJson(emptyIdx, makeIdx(evA), makeIdx(evB)));
        assert.equal(res.events.length, 2);
    }
});

test('P1-2 区间重编清理仅认首个句首归属楼层与有效行尾引文，连续方括号型号不触发误删', async () => {
    const files = {
        [gatePath]: characterPage('云甲', '[]', [
            '[F2] 云甲登船 cite:raw/chats/f0002-0002.md#F0002',
            '[F3] 云甲在机库看见型号 (F2) 的标牌 cite:raw/chats/f0003-0003.md#F0003',
            '[F3] [F2]号艇出发 cite:raw/chats/f0003-0003.md#F0003',
            '[F9] 云甲 (F8) 登船',
            '[F9] 云甲 [F8]登船',
            '[F9] 星港#F0008',
            '[F9] 云甲乘[[F8号艇]]离开'
        ])
    };
    const afterPurgeF2 = purgeFloorRangeFromFiles(files, 2, 2, { preserveOverwriteSections: true });
    const factsAfterF2 = sectionBullets(afterPurgeF2.files[gatePath]);
    assert.equal(factsAfterF2.some((l) => l.startsWith('[F2]')), false);
    assert.ok(factsAfterF2.some((l) => l.startsWith('[F3]') && l.includes('(F2)')));
    assert.ok(factsAfterF2.some((l) => l.startsWith('[F3]') && l.includes('[F2]号艇出发')));

    const afterPurgeF8 = purgeFloorRangeFromFiles(files, 8, 8, { preserveOverwriteSections: true });
    const factsAfterF8 = sectionBullets(afterPurgeF8.files[gatePath]);
    assert.equal(factsAfterF8.filter((l) => l.startsWith('[F9]')).length, 4);
});

test('P1-1 分批写入与真实并发事务提交晨夜事件，人物页、时间线与事件索引全链路一致', async (t) => {
    const baseFiles = {
        'wiki/_meta/timeline.md': '---\ntitle: 编年史时间线\ncategory: _meta\n---\n## 事件年表\n',
        [gatePath]: characterPage('云甲', '[]', [])
    };
    // 1. 分批先后写入晨、夜事件
    const batch1 = await applyTestChangeset(baseFiles, {
        events: [{ floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '晨' }]
    }, 2);
    const batch2 = await applyTestChangeset(batch1.nextFiles, {
        events: [{ floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '夜' }]
    }, 2);
    // 再次重复写入晨、夜两条，验证幂等不膨胀为 3 条
    const batch3 = await applyTestChangeset(batch2.nextFiles, {
        events: [
            { floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '晨' },
            { floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '夜' }
        ]
    }, 2);
    const factsSeq = sectionBullets(batch3.nextFiles[gatePath]);
    assert.equal(factsSeq.length, 2);
    assert.ok(factsSeq.some((l) => l.includes('[晨]')) && factsSeq.some((l) => l.includes('[夜]')));

    // 兼容历史无时间标签旧事实：旧页有 [F2] [[云甲]]敲钟，索引标为晨，写入夜时自动给旧条补标 [晨]
    const legacyFiles = {
        ...batch1.nextFiles,
        [gatePath]: batch1.nextFiles[gatePath].replace('[F2][晨] ', '[F2] ')
    };
    const upgraded = await applyTestChangeset(legacyFiles, {
        events: [{ floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '夜' }]
    }, 2);
    const factsUp = sectionBullets(upgraded.nextFiles[gatePath]);
    assert.equal(factsUp.length, 2);
    assert.ok(factsUp.some((l) => l.includes('[晨]')) && factsUp.some((l) => l.includes('[夜]')));

    // 2. 真实内存版本库 + commitVaultTransaction 并发提交晨/夜两分支
    const storage = new MemoryStorageAdapter();
    const vm = new VaultManager();
    t.after(() => vm.dispose());
    const vcs = new MiniVCS(storage, vm);
    const init = await vcs.initializeNewVault({ characterName: '云甲', userName: '云乙' });
    const headFiles = {
        ...await vcs.getActiveFiles(),
        [gatePath]: characterPage('云甲', '[]', [])
    };
    const baseCommit = await vcs.createCommit({
        vaultId: init.vaultId, parentId: init.commitId, filesMap: headFiles,
        floorRange: [1, 1], compiledThrough: 1, source: 'manual-edit', summary: '基线', activate: true
    });
    const branchMorning = await applyTestChangeset(headFiles, {
        events: [{ floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '晨' }]
    }, 2);
    const branchNight = await applyTestChangeset(headFiles, {
        events: [{ floor: 2, actors: ['云甲'], summary: '[[云甲]]敲钟', story_time: '夜' }]
    }, 2);

    const tx1 = await commitVaultTransaction({
        vcs, baseHead: baseCommit, baseFiles: headFiles,
        nextFiles: branchMorning.nextFiles,
        commitMeta: { floorRange: [2, 2], compiledThrough: 2, source: 'auto-compile', summary: '晨间分支' }
    });
    assert.equal(tx1.committed, true);
    assert.equal(tx1.conflicted, false);
    const tx2 = await commitVaultTransaction({
        vcs, baseHead: baseCommit, baseFiles: headFiles,
        nextFiles: branchNight.nextFiles,
        commitMeta: { floorRange: [2, 2], compiledThrough: 2, source: 'auto-compile', summary: '夜间分支' }
    });
    assert.equal(tx2.committed, true);
    assert.equal(tx2.conflicted, false);

    const finalFiles = await vcs.getActiveFiles();
    const mergedFacts = sectionBullets(finalFiles[gatePath]);
    const mergedTimeline = sectionBullets(finalFiles['wiki/_meta/timeline.md'], '事件年表');
    const mergedIdx = JSON.parse(finalFiles[EVENT_LINKS_PATH]);
    assert.equal(mergedFacts.filter((l) => l.includes('敲钟')).length, 2);
    assert.equal(mergedTimeline.filter((l) => l.includes('敲钟')).length, 2);
    assert.equal(mergedIdx.events.filter((e) => e.summary.includes('敲钟')).length, 2);

    // 并发合并后按晨间 ID 取代，仅归档晨间事实，夜间事实与索引完整保留
    const mEv = mergedIdx.events.find((e) => e.storyTime === '晨');
    const afterSup = await applyTestChangeset(finalFiles, {
        entity_ops: [{ entity: '云甲', op: 'supersede_fact', floor: 3, event_id: mEv.id, value: '[[云甲]]敲钟' }]
    }, 3);
    assert.equal(sectionBullets(afterSup.nextFiles[gatePath], '过往历程').length, 1);
    assert.ok(sectionBullets(afterSup.nextFiles[gatePath], '过往历程')[0].includes('[晨]'));
    assert.equal(sectionBullets(afterSup.nextFiles[gatePath]).filter((l) => l.includes('敲钟')).length, 1);
    assert.ok(sectionBullets(afterSup.nextFiles[gatePath]).find((l) => l.includes('敲钟')).includes('[夜]'));
});
