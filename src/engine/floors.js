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

// 计算需要自动隐藏（/hide）的连续 0-based 索引区间：
// - 只隐藏已入库楼层中超出最近 overlap 缓冲的部分（hideThrough = min(compiledThrough, total) - overlap），
// - 自动跳过已经隐藏（is_system === true）的楼层，合并为紧凑连续段避免重复操作。
export function computeAutoHideRanges(messages, { compiledThrough = 0, overlap = 4 } = {}) {
    const msgs = Array.isArray(messages) ? messages : [];
    const safeOverlap = Math.max(0, Number(overlap) || 0);
    const maxCompiled = Math.min(msgs.length, Math.max(0, Number(compiledThrough) || 0));
    const hideThroughFloor = Math.max(0, Math.min(maxCompiled - safeOverlap, msgs.length - safeOverlap));

    const ranges = [];
    let hiddenCount = 0;
    let segStart = -1;

    for (let i = 0; i < hideThroughFloor; i++) {
        const msg = msgs[i];
        const needsHide = Boolean(msg && typeof msg === 'object' && !msg.is_system);
        if (needsHide) {
            if (segStart < 0) segStart = i;
            hiddenCount += 1;
        } else if (segStart >= 0) {
            ranges.push({ startIdx: segStart, endIdx: i - 1, startFloor: segStart + 1, endFloor: i });
            segStart = -1;
        }
    }
    if (segStart >= 0) {
        ranges.push({
            startIdx: segStart,
            endIdx: hideThroughFloor - 1,
            startFloor: segStart + 1,
            endFloor: hideThroughFloor
        });
    }

    return {
        hideThroughFloor,
        hiddenCount,
        ranges
    };
}

export function formatAutoHideRanges(ranges = []) {
    return (ranges || [])
        .map((r) => (r.startIdx === r.endIdx ? `#${r.startIdx}` : `#${r.startIdx}–#${r.endIdx}`))
        .join('、');
}

// 在酒馆宿主中把已总结楼层设为隐藏态（兼容 ST 原生 hideChatMessageRange / /hide 命令 / 直接改 is_system + saveChat）
export async function applyAutoHideInHost(stContext, { compiledThrough = 0, overlap = 4 } = {}) {
    if (!stContext || !Array.isArray(stContext.chat) || stContext.chat.length === 0) {
        return { ok: false, hiddenCount: 0, ranges: [], hideThroughFloor: 0, method: 'no-context' };
    }

    const plan = computeAutoHideRanges(stContext.chat, { compiledThrough, overlap });
    if (plan.hiddenCount === 0) {
        return { ok: true, ...plan, method: 'noop' };
    }

    let method = 'direct';
    let appliedByHostApi = false;

    // 1. 优先调用 SillyTavern 官方 hideChatMessageRange(start, end, unhide=false)
    if (typeof stContext.hideChatMessageRange === 'function') {
        try {
            for (const r of plan.ranges) {
                await stContext.hideChatMessageRange(r.startIdx, r.endIdx, false);
            }
            method = 'hideChatMessageRange';
            appliedByHostApi = true;
        } catch (err) {
            console.warn('[ST-WikiCore] hideChatMessageRange 调用失败，回退降级路径:', err);
        }
    }

    // 2. 其次尝试通过酒馆斜杠命令 /hide start-end 执行（部分版本或 TauriTavern 仅暴露命令入口）
    if (!appliedByHostApi && (typeof stContext.executeSlashCommandsWithOptions === 'function' || typeof stContext.executeSlashCommands === 'function')) {
        try {
            for (const r of plan.ranges) {
                const arg = r.startIdx === r.endIdx ? `${r.startIdx}` : `${r.startIdx}-${r.endIdx}`;
                if (typeof stContext.executeSlashCommandsWithOptions === 'function') {
                    await stContext.executeSlashCommandsWithOptions(`/hide ${arg}`, { showOutput: false });
                } else {
                    await stContext.executeSlashCommands(`/hide ${arg}`);
                }
            }
            // 校验宿主 chat 是否确实已被标记为 is_system
            const allMarked = plan.ranges.every((r) => {
                for (let i = r.startIdx; i <= r.endIdx; i++) {
                    if (!stContext.chat[i]?.is_system) return false;
                }
                return true;
            });
            if (allMarked) {
                method = 'slash-hide';
                appliedByHostApi = true;
            }
        } catch (err) {
            console.warn('[ST-WikiCore] /hide 斜杠命令执行失败，回退直接标记:', err);
        }
    }

    // 3. 最终兜底：直接改 chat[i].is_system = true、同步 DOM 属性并调用 saveChat 落盘
    if (!appliedByHostApi) {
        for (const r of plan.ranges) {
            for (let i = r.startIdx; i <= r.endIdx; i++) {
                const msg = stContext.chat[i];
                if (msg && typeof msg === 'object') {
                    msg.is_system = true;
                }
                if (typeof document !== 'undefined') {
                    const mesEl = document.querySelector(`.mes[mesid="${i}"]`);
                    if (mesEl) mesEl.setAttribute('is_system', 'true');
                }
            }
        }
        try {
            if (typeof stContext.saveChat === 'function') {
                await stContext.saveChat();
            } else if (typeof stContext.saveChatConditional === 'function') {
                await stContext.saveChatConditional();
            }
        } catch (err) {
            console.warn('[ST-WikiCore] 自动隐藏后 saveChat 失败:', err);
        }
        method = 'direct-is-system';
    }

    return {
        ok: true,
        ...plan,
        method
    };
}
