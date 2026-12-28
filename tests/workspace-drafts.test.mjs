import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeManualEdit } from '../src/ui/tab-wiki-editor.js';
import { recordTurnFailure } from '../src/ui/tab-agent.js';
import { modelsAtUrl } from '../src/ui/tab-api.js';
import { createDrafts } from '../src/ui/drafts.js';
import { guardVaultTab } from '../src/ui/chat-load-gate.js';

test('同一库重绘保留原容器至异步完成，换库立即隔离', async () => {
    const panel = {
        replaceChildren(child) {
            this.child = child;
            child.parentNode = this;
            this.childElementCount = 1;
        }
    };
    const old = globalThis.document;
    globalThis.document = { createElement: () => ({ style: {} }) };
    try {
        const app = { vcs: { activeVaultId: 'A' } };
        const render = guardVaultTab(app, async (mount, text) => {
            await Promise.resolve();
            mount.textContent = text;
        });
        await render(panel, '初始');
        const refresh = render(panel, '完成');
        assert.equal(panel.child.textContent, '初始');
        await refresh;
        assert.equal(panel.child.textContent, '完成');
        app.vcs.activeVaultId = 'B';
        const switched = render(panel, '其他库');
        assert.equal(panel.child.textContent, undefined);
        await switched;
        assert.equal(panel.child.textContent, '其他库');
    } finally {
        globalThis.document = old;
    }
});

test('草稿按对象隔离，保留取消勾选与空文本，显式保存后释放', () => {
    const drafts = createDrafts();
    for (const [type, prop, original, next] of [['textarea', 'value', '原文', ''], ['checkbox', 'checked', true, false]]) {
        const field = () => Object.assign(new EventTarget(), { type, [prop]: original });
        const input = field();
        drafts.bind(input, 'A');
        input[prop] = next;
        input.dispatchEvent(new Event('input'));
        assert.equal(drafts.bind(field(), 'B').restored, false);
        const restored = field();
        const state = drafts.bind(restored, 'A');
        assert.equal(restored[prop], next);
        state.clear();
        assert.equal(drafts.has('A'), false);
    }
});

test('手工编辑仅合入本次增删改，保留并发写入和删除', () => {
    const base = { a: '旧', b: '旧', c: '删除', d: '原文' };
    const latest = { a: '旧', b: '新', c: '删除', e: '新增' };
    const edited = { ...base, a: '锁定', f: '' };
    delete edited.c;
    assert.deepEqual(mergeManualEdit(base, edited, latest), { a: '锁定', b: '新', e: '新增', f: '' });
    for (const conflict of [{ a: '并发' }, { c: '并发' }, { f: '并发' }]) {
        assert.throws(() => mergeManualEdit(base, edited, { ...latest, ...conflict }), /已有更新/);
    }
    assert.equal(latest.a, '旧');
});

test('助手仅在工具执行前允许重试，已执行或结果未知时保留本轮', () => {
    const user = { role: 'user', content: '修改' };
    const session = { messages: [user] };
    recordTurnFailure(session, '修改', Error('500'), false);
    assert.equal(session.failure.retryText, '修改');
    assert.equal(session.messages.length, 0);
    session.messages.push(user);
    recordTurnFailure(session, '修改', Error('500'), true);
    assert.equal(session.failure.retryText, '');
    session.messages.push({ role: 'tool', content: '已写入' });
    recordTurnFailure(session, '修改', Error('500'), true);
    assert.equal(session.failure.retryText, '');
    assert.equal(session.messages.length, 2);
});

test('接口列表按草稿地址恢复，换地址不复用旧模型', () => {
    const saved = { baseUrl: 'A', cachedModels: ['a'] };
    const fetched = { url: 'B', list: ['b'] };
    assert.deepEqual(modelsAtUrl(saved, fetched, 'B'), ['b']);
    assert.deepEqual(modelsAtUrl(saved, fetched, 'A'), ['a']);
    assert.deepEqual(modelsAtUrl(saved, fetched, 'C'), []);
});
