import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

const expected = new Set([
    '写入安全：秘密生命周期仅采用确定匹配并保持严格 POV 隔离',
    '写入安全：跨小节转换遇到任一锁时保留来源和目标',
    '写入安全：基准小节锁抵御删节和删页并允许手动编辑',
    '写入安全：并发新小节锁贯穿三方合并且保留合法变更',
    '写入安全：时间线回写双向唯一且与注解和事实排列无关'
]);
const files = ['event-links-and-lifecycle.test.mjs', 'deep-recall-and-tx.test.mjs']
    .map((name) => fileURLToPath(new URL(name, import.meta.url)));
const results = run({ files, concurrency: false, testNamePatterns: /^写入安全：/ });

for await (const { type, data } of results) {
    if (type === 'test:pass' && !data.skip && !data.todo && expected.delete(data.name)) {
        console.log(`通过 ${data.name}`);
    } else if (type === 'test:fail') {
        console.error(`失败 ${data.name}`, data.details.error);
        process.exitCode = 1;
    }
}

if (expected.size) {
    console.error(`以下回归断言未通过或未执行\n${[...expected].join('\n')}`);
    process.exitCode = 1;
}
if (!process.exitCode) console.log('核心写入安全回归全部通过');
