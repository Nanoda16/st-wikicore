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

// 全部楼层数（数组位置口径，当前聊天实有条数）
export function totalFloors(messages) {
    return Array.isArray(messages) ? messages.length : 0;
}

export function normalizeFloorOffset(offset = 0) {
    return Math.max(0, Math.floor(Number(offset) || 0));
}

// 统一坐标系边界：隔离「酒馆当前聊天数组下标（0-based）」与「Wiki 逻辑楼层（1-based，可叠加搬家前史偏移）」。
// 所有领域层只认逻辑楼层 wikiFloor；宿主数组访问统一经本对象转换，杜绝散落加减法。
export function createFloorSpace(floorOffset = 0) {
    const offset = normalizeFloorOffset(floorOffset);
    return Object.freeze({
        offset,
        toWikiFloor(chatIndex) {
            const idx = Math.floor(Number(chatIndex));
            return idx >= 0 ? offset + idx + 1 : 0;
        },
        toChatIndex(wikiFloor) {
            const wf = Math.floor(Number(wikiFloor) || 0);
            if (wf <= offset) return null;
            return wf - offset - 1;
        },
        localFloorToWikiFloor(localFloor) {
            const lf = Math.max(0, Math.floor(Number(localFloor) || 0));
            return offset + lf;
        },
        wikiFloorToLocalFloor(wikiFloor) {
            const wf = Math.max(0, Math.floor(Number(wikiFloor) || 0));
            return Math.max(0, wf - offset);
        },
        getLiveBounds(messages) {
            const liveCount = Array.isArray(messages) ? messages.length : 0;
            return {
                offset,
                liveCount,
                minLiveWikiFloor: liveCount > 0 ? offset + 1 : offset,
                maxLiveWikiFloor: offset + liveCount
            };
        },
        locateLiveMessage(messages, wikiFloor) {
            const wf = Math.floor(Number(wikiFloor) || 0);
            const msgs = Array.isArray(messages) ? messages : [];
            if (wf <= 0) return { kind: 'out_of_range', chatIndex: -1, msg: null };
            if (wf <= offset) return { kind: 'archived', chatIndex: -1, msg: null };
            const idx = wf - offset - 1;
            if (idx < 0 || idx >= msgs.length) return { kind: 'out_of_range', chatIndex: idx, msg: null };
            return { kind: 'live', chatIndex: idx, msg: msgs[idx] || null };
        },
        sliceLiveByWikiRange(messages, startWikiFloor, endWikiFloor) {
            const msgs = Array.isArray(messages) ? messages : [];
            const s = Math.max(offset + 1, Math.floor(Number(startWikiFloor) || 1));
            const e = Math.min(offset + msgs.length, Math.floor(Number(endWikiFloor) || 0));
            const out = [];
            for (let wf = s; wf <= e; wf++) {
                const idx = wf - offset - 1;
                out.push({ wikiFloor: wf, chatIndex: idx, msg: msgs[idx] });
            }
            return out;
        }
    });
}

// 可编译楼层数（仅用于展示/预扫统计，不参与 compiledThrough 计算）
export function countCompilableFloors(messages) {
    if (!Array.isArray(messages)) return 0;
    return messages.filter(isCompilableMessage).length;
}

// 计算需要自动隐藏（/hide）的连续 0-based 索引区间：
// - 只隐藏当前聊天已入库楼层中超出最近 overlap 缓冲的部分，搬家前史区间自动排除，
// - 自动跳过已经隐藏（is_system === true）的楼层，合并为紧凑连续段避免重复操作。
export function computeAutoHideRanges(messages, { compiledThrough = 0, overlap = 4, floorOffset = 0 } = {}) {
    const msgs = Array.isArray(messages) ? messages : [];
    const safeOverlap = Math.max(0, Number(overlap) || 0);
    const fs = createFloorSpace(floorOffset);
    const localCompiled = fs.wikiFloorToLocalFloor(compiledThrough);
    const maxCompiled = Math.min(msgs.length, localCompiled);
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

// 合并重叠或首尾相连的 0-based 区间 [{ startIdx, endIdx }]
export function mergeIndexRanges(ranges = []) {
    const normalized = (ranges || [])
        .map((r) => {
            const s = Math.max(0, Math.floor(Number(r?.startIdx ?? r?.[0] ?? -1)));
            const e = Math.max(s, Math.floor(Number(r?.endIdx ?? r?.[1] ?? s)));
            return s >= 0 ? { startIdx: s, endIdx: e, startFloor: s + 1, endFloor: e + 1 } : null;
        })
        .filter(Boolean)
        .sort((a, b) => (a.startIdx - b.startIdx) || (a.endIdx - b.endIdx));

    const out = [];
    for (const cur of normalized) {
        const last = out[out.length - 1];
        if (!last || cur.startIdx > last.endIdx + 1) {
            out.push({ ...cur });
        } else if (cur.endIdx > last.endIdx) {
            last.endIdx = cur.endIdx;
            last.endFloor = last.endIdx + 1;
        }
    }
    return out;
}

// 提取 >= keepHiddenBeforeIdx 的差额区间（回滚到更早版本时，只恢复多隐藏的那段，不碰新版本之前仍已编译的楼层，更不碰用户手动 /hide 的楼）
export function extractRangesFrom(ranges = [], keepHiddenBeforeIdx = 0) {
    const minIdx = Math.max(0, Math.floor(Number(keepHiddenBeforeIdx) || 0));
    const merged = mergeIndexRanges(ranges);
    const out = [];
    for (const r of merged) {
        if (r.endIdx < minIdx) continue;
        const s = Math.max(r.startIdx, minIdx);
        out.push({ startIdx: s, endIdx: r.endIdx, startFloor: s + 1, endFloor: r.endIdx + 1 });
    }
    return out;
}

// 精确区间减法：从 sourceRanges 中扣掉 removeRanges（用于回滚恢复部分楼层后扣减隐藏账本，避免日后误恢复用户手动 /hide 的同段楼层）
export function subtractIndexRanges(sourceRanges = [], removeRanges = []) {
    const src = mergeIndexRanges(sourceRanges);
    const rem = mergeIndexRanges(removeRanges);
    if (!src.length || !rem.length) return src;
    const out = [];
    for (const s of src) {
        let curStart = s.startIdx;
        const curEnd = s.endIdx;
        for (const r of rem) {
            if (r.endIdx < curStart) continue;
            if (r.startIdx > curEnd) break;
            if (r.startIdx > curStart) {
                const leftEnd = r.startIdx - 1;
                out.push({ startIdx: curStart, endIdx: leftEnd, startFloor: curStart + 1, endFloor: leftEnd + 1 });
            }
            curStart = Math.max(curStart, r.endIdx + 1);
            if (curStart > curEnd) break;
        }
        if (curStart <= curEnd) {
            out.push({ startIdx: curStart, endIdx: curEnd, startFloor: curStart + 1, endFloor: curEnd + 1 });
        }
    }
    return mergeIndexRanges(out);
}

// 边界楼层锚点指纹：对 messages[compiledThrough - 1] 生成稳定轻量签名（不依赖宿主事件参数，可精准检出删除中间旧楼造成的下标整体偏移）
function fnv1aHex(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

function computeFloorSigAt(messages, chatIndex) {
    const m = Array.isArray(messages) ? messages[chatIndex] : null;
    if (!m || typeof m !== 'object') return '';
    const name = String(m.name || '').trim();
    const sendDate = String(m.send_date ?? '').trim();
    const headText = String(m.mes ?? m.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return fnv1aHex(`${name}|${sendDate}|${headText}`);
}

export function computeFloorBoundaryAnchor(messages, compiledThrough = 0, floorOffset = 0) {
    const fs = createFloorSpace(floorOffset);
    const localThrough = fs.wikiFloorToLocalFloor(compiledThrough);
    if (!Array.isArray(messages) || localThrough <= 0 || localThrough > messages.length) return null;
    const msg = messages[localThrough - 1];
    if (!msg || typeof msg !== 'object') return null;

    const floor = fs.localFloorToWikiFloor(localThrough);
    const sig = computeFloorSigAt(messages, localThrough - 1);
    // 额外采样稀疏检查点指纹（每 20 楼采样一次，上限 24 个），用于精准判断删楼/分支的真实分叉楼层
    const step = Math.max(20, Math.ceil(localThrough / 24));
    const checkpoints = [];
    for (let lf = step; lf < localThrough; lf += step) {
        const cs = computeFloorSigAt(messages, lf - 1);
        if (cs) checkpoints.push({ floor: fs.localFloorToWikiFloor(lf), sig: cs });
    }
    checkpoints.push({ floor, sig });
    return { floor, offset: fs.offset, sig, checkpoints };
}

export function detectFloorShift(messages, boundaryAnchor, compiledThrough = 0, floorOffset = 0) {
    const msgs = Array.isArray(messages) ? messages : [];
    const fs = createFloorSpace(floorOffset);
    const expectedFloor = Math.max(
        Math.floor(Number(boundaryAnchor?.floor) || 0),
        Math.floor(Number(compiledThrough) || 0)
    );
    const expectedLocalFloor = fs.wikiFloorToLocalFloor(expectedFloor);
    const liveTotalWikiFloor = fs.localFloorToWikiFloor(msgs.length);

    if (expectedLocalFloor <= 0) {
        return { shifted: false, expectedFloor, currentTotal: liveTotalWikiFloor, safeFloor: expectedFloor, reason: '' };
    }
    const checkpoints = Array.isArray(boundaryAnchor?.checkpoints) && boundaryAnchor.checkpoints.length
        ? boundaryAnchor.checkpoints
        : (boundaryAnchor?.floor > 0 && boundaryAnchor?.sig ? [{ floor: boundaryAnchor.floor, sig: boundaryAnchor.sig }] : []);

    // 计算当前聊天仍完全吻合的最高检查点安全水位线（区分「末尾删楼超出长度」与「现存楼层内容指纹真正失配」）
    let lastMatchedLocal = 0;
    let firstContentMismatchFloor = 0;
    for (const cp of checkpoints) {
        const cpLocal = fs.wikiFloorToLocalFloor(cp.floor);
        if (cpLocal <= 0) continue;
        if (cpLocal > msgs.length) {
            break;
        }
        if (computeFloorSigAt(msgs, cpLocal - 1) === cp.sig) {
            lastMatchedLocal = cpLocal;
        } else {
            if (!firstContentMismatchFloor) firstContentMismatchFloor = cp.floor;
            break;
        }
    }

    if (msgs.length < expectedLocalFloor) {
        // 仅当现存楼层里确实出现内容指纹失配时才退回 lastMatchedLocal（含 0，不 falsy 短路）；纯粹末尾删楼安全水位即为 msgs.length
        const safeLocal = firstContentMismatchFloor > 0 ? Math.min(msgs.length, lastMatchedLocal) : msgs.length;
        return {
            shifted: true,
            expectedFloor,
            currentTotal: liveTotalWikiFloor,
            safeFloor: fs.localFloorToWikiFloor(safeLocal),
            reason: fs.offset > 0
                ? `当前聊天仅剩 ${msgs.length} 楼（累计 F${liveTotalWikiFloor}），小于已编译进度 F${expectedFloor}`
                : `当前仅剩 ${msgs.length} 楼，小于已编译进度 F${expectedFloor}`
        };
    }
    if (firstContentMismatchFloor > 0) {
        return {
            shifted: true,
            expectedFloor,
            currentTotal: liveTotalWikiFloor,
            safeFloor: fs.localFloorToWikiFloor(lastMatchedLocal),
            reason: `第 F${firstContentMismatchFloor} 楼内容指纹已变化（可能删除了中间旧楼或切换至平行分支）`
        };
    }
    return { shifted: false, expectedFloor, currentTotal: liveTotalWikiFloor, safeFloor: expectedFloor, reason: '' };
}

/** 根据当前聊天消息与当前 Vault 全部历史 Commit，给出两级对齐计划：有匹配祖先快照走回滚，无备份走按楼精准摘除。 */
export function planFloorDriftAlignment(messages, headCommit, vaultCommits = []) {
    const msgs = Array.isArray(messages) ? messages : [];
    const floorOffset = normalizeFloorOffset(headCommit?.floorOffset || 0);
    const fs = createFloorSpace(floorOffset);
    const compiledThrough = Number(headCommit?.compiledThrough ?? 0);
    const maxLiveWikiFloor = fs.getLiveBounds(msgs).maxLiveWikiFloor;
    const shift = detectFloorShift(msgs, headCommit?.boundaryAnchor, compiledThrough, floorOffset);
    if (!shift.shifted) {
        return { needed: false, shift, mode: 'none', ancestorCommit: null, safeFloor: compiledThrough };
    }

    // 优先在同 Vault、同坐标系的历史 Commit 中寻找与当前聊天完全吻合的最高进度祖先快照
    const candidates = (vaultCommits || [])
        .filter((c) => (
            c
            && c.commitId !== headCommit?.commitId
            && normalizeFloorOffset(c.floorOffset || 0) === floorOffset
            && Number(c.compiledThrough ?? 0) <= maxLiveWikiFloor
        ))
        .sort((a, b) => (Number(b.compiledThrough || 0) - Number(a.compiledThrough || 0)) || ((b.timestamp || 0) - (a.timestamp || 0)));

    for (const cand of candidates) {
        const cFloor = Number(cand.compiledThrough ?? 0);
        if (fs.wikiFloorToLocalFloor(cFloor) === 0) {
            return { needed: true, shift, mode: 'rollback_ancestor', ancestorCommit: cand, safeFloor: cFloor };
        }
        const check = detectFloorShift(msgs, cand.boundaryAnchor, cFloor, floorOffset);
        if (!check.shifted) {
            return { needed: true, shift, mode: 'rollback_ancestor', ancestorCommit: cand, safeFloor: cFloor };
        }
    }

    // 所有旧备份均已清空或不匹配：切到按楼层精准摘除兜底方案（不越界触碰搬家前史）
    return {
        needed: true,
        shift,
        mode: 'purge_no_backup',
        ancestorCommit: null,
        safeFloor: Math.max(floorOffset, Math.min(maxLiveWikiFloor, shift.safeFloor))
    };
}

// 在酒馆宿主中取消隐藏指定区间（只针对当前仍处于 is_system === true 的楼层，绝不误伤未隐藏楼）
export async function applyUnhideRangesInHost(stContext, rawRanges = []) {
    if (!stContext || !Array.isArray(stContext.chat) || stContext.chat.length === 0) {
        return { ok: false, unhiddenCount: 0, ranges: [], method: 'no-context' };
    }

    const merged = mergeIndexRanges(rawRanges);
    const actualRanges = [];
    let unhiddenCount = 0;

    for (const r of merged) {
        const maxEnd = Math.min(stContext.chat.length - 1, r.endIdx);
        let segStart = -1;
        for (let i = r.startIdx; i <= maxEnd; i++) {
            const msg = stContext.chat[i];
            if (msg && typeof msg === 'object' && msg.is_system) {
                if (segStart < 0) segStart = i;
                unhiddenCount += 1;
            } else if (segStart >= 0) {
                actualRanges.push({ startIdx: segStart, endIdx: i - 1, startFloor: segStart + 1, endFloor: i });
                segStart = -1;
            }
        }
        if (segStart >= 0) {
            actualRanges.push({ startIdx: segStart, endIdx: maxEnd, startFloor: segStart + 1, endFloor: maxEnd + 1 });
        }
    }

    if (unhiddenCount === 0) {
        return { ok: true, unhiddenCount: 0, ranges: [], method: 'noop' };
    }

    let method = 'direct-is-system';
    let appliedByHostApi = false;

    if (typeof stContext.hideChatMessageRange === 'function') {
        try {
            for (const r of actualRanges) {
                await stContext.hideChatMessageRange(r.startIdx, r.endIdx, true);
            }
            method = 'hideChatMessageRange';
            appliedByHostApi = true;
        } catch (err) {
            console.warn('[ST-WikiCore] hideChatMessageRange(unhide) 失败，回退降级路径:', err);
        }
    }

    if (!appliedByHostApi && (typeof stContext.executeSlashCommandsWithOptions === 'function' || typeof stContext.executeSlashCommands === 'function')) {
        try {
            for (const r of actualRanges) {
                const arg = r.startIdx === r.endIdx ? `${r.startIdx}` : `${r.startIdx}-${r.endIdx}`;
                if (typeof stContext.executeSlashCommandsWithOptions === 'function') {
                    await stContext.executeSlashCommandsWithOptions(`/unhide ${arg}`, { showOutput: false });
                } else {
                    await stContext.executeSlashCommands(`/unhide ${arg}`);
                }
            }
            const allCleared = actualRanges.every((r) => {
                for (let i = r.startIdx; i <= r.endIdx; i++) {
                    if (stContext.chat[i]?.is_system) return false;
                }
                return true;
            });
            if (allCleared) {
                method = 'slash-unhide';
                appliedByHostApi = true;
            }
        } catch (err) {
            console.warn('[ST-WikiCore] /unhide 命令执行失败，回退直接恢复:', err);
        }
    }

    if (!appliedByHostApi) {
        for (const r of actualRanges) {
            for (let i = r.startIdx; i <= r.endIdx; i++) {
                const msg = stContext.chat[i];
                if (msg && typeof msg === 'object') {
                    msg.is_system = false;
                }
                if (typeof document !== 'undefined') {
                    const mesEl = document.querySelector(`.mes[mesid="${i}"]`);
                    if (mesEl) mesEl.setAttribute('is_system', 'false');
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
            console.warn('[ST-WikiCore] 取消隐藏后 saveChat 失败:', err);
        }
    }

    return {
        ok: true,
        unhiddenCount,
        ranges: actualRanges,
        method
    };
}

// 在酒馆宿主中把已总结楼层设为隐藏态（兼容 ST 原生 hideChatMessageRange / /hide 命令 / 直接改 is_system + saveChat）
export async function applyAutoHideInHost(stContext, { compiledThrough = 0, overlap = 4, floorOffset = 0 } = {}) {
    if (!stContext || !Array.isArray(stContext.chat) || stContext.chat.length === 0) {
        return { ok: false, hiddenCount: 0, ranges: [], hideThroughFloor: 0, method: 'no-context' };
    }

    const plan = computeAutoHideRanges(stContext.chat, { compiledThrough, overlap, floorOffset });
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
