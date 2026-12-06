// 楼层定义（全插件统一，禁止再用 !is_system 计数）：
// 楼层号 = 消息在酒馆 chat 数组中的位置（1-based，与酒馆 mesid + 1 一致）。
//
// 为什么不能用 is_system 过滤：
// 酒馆 /hide 的实现（chats.js hideChatMessageRange）只是把目标消息的
// is_system 置为 true，消息本体（name / is_user / mes）仍完整保留在
// chat 数组与聊天文件里。被隐藏的是「正常对话」，不是系统消息。
// 用 !is_system 计数会把隐藏楼全部丢掉，且 compiledThrough（计数单位）
// 与切片下标（数组位置单位）错位，批次越跑越偏。
//
// 真正要排除的只有：
// - 空消息（mes/content 为空）
// - 酒馆注释消息（/comment，extra.type === 'comment'，不属于剧情）
// 旁白（/sys，extra.type === 'narrator'）是剧情内容，保留编译。

export function isCompilableMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const body = String(msg.mes ?? msg.content ?? '').trim();
    if (!body) return false;
    if (msg.extra && msg.extra.type === 'comment') return false;
    return true;
}

// 全部楼层数（数组位置口径，compiledThrough 与批次区间都用这个口径）
export function totalFloors(messages) {
    return Array.isArray(messages) ? messages.length : 0;
}

// 可编译楼层数（仅用于展示/预扫统计，不参与 compiledThrough 计算）
export function countCompilableFloors(messages) {
    if (!Array.isArray(messages)) return 0;
    return messages.filter(isCompilableMessage).length;
}
