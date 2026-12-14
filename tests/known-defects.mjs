import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

// 聚合两套测试的全部「写入安全：」性质回归，同时核对关键场景确实执行。
const expected = new Set([
    '写入安全：秘密生命周期仅采用确定匹配并保持严格 POV 隔离',
    '写入安全：跨小节转换遇到任一锁时保留来源和目标',
    '写入安全：基准小节锁抵御删节和删页并允许手动编辑',
    '写入安全：并发新小节锁贯穿三方合并且保留合法变更',
    '写入安全：时间线回写双向唯一且与注解和事实排列无关',
    '写入安全：同名小节按序合并并精确保留排序、重复行和删节',
    '写入安全：人物失踪状态、楼层和并发改写的旧事实共同合入',
    '写入安全：并发改写人物状态时原子回退、自动转待审且审批拒绝',
    '写入安全：单值和自定义元数据独立合并且分歧时整页回退',
    '写入安全：数组元数据合并增删并校验并发楼层推进',
    '写入安全：并发小节锁回退状态变更并允许纯新增与楼层推进',
    '写入安全：秘密曝光并发锁定秘密小节时整页回退且自动转待审',
    '写入安全：秘密曝光并发改写秘密正文时整页回退且自动转待审',
    '写入安全：秘密曝光与同页无关事实改写共同合入',
    '写入安全：纯新增遇到并发新小节锁时跳过锁定小节而不误中止整批',
    '写入安全：人工审批拒绝并发锁定或改写秘密且保留待审批次',
    '写入安全：回忆回写与并发锁定或改写相撞时整笔事务中止',
    '写入安全：待办兑现与并发手改经自动合并和人工审批后保持投影一致',
    '写入安全：时间线仅剥离句首主语并保留句中的人物名称'
]);
const files = ['event-links-and-lifecycle.test.mjs', 'deep-recall-and-tx.test.mjs']
    .map((name) => fileURLToPath(new URL(name, import.meta.url)));
const results = run({ files, concurrency: false, testNamePatterns: /^写入安全：/ });

for await (const { type, data } of results) {
    if (type === 'test:pass' && !data.skip && !data.todo && data.name.startsWith('写入安全：')) {
        expected.delete(data.name);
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
