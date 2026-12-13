// 原始聊天楼层切片（raw/chats/fXXXX-YYYY.md）统一索引与解析层：
// 同时服务于读路径原文证据穿透（evidence-loader）、维护助手按楼层核查（wiki-agent）与编辑器原话回溯。

export const RAW_CHAT_SLICE_RE = /^raw\/chats\/f(\d+)-(\d+)\.md$/i;

// 兼容三段标准标题 `## F0303 | 角色 | uid`、两段标题 `## F303 | 角色` 及旧版空格标题 `## F303 角色`
function parseRawFloorHeading(line) {
    if (!line || !line.startsWith('##')) return null;
    const mPipe = line.match(/^##\s+F0*(\d+)\s*\|\s*([^|]*?)(?:\s*\|\s*(.*?))?\s*$/i);
    if (mPipe) {
        return {
            floor: Number(mPipe[1] || 0),
            speaker: String(mPipe[2] || '').trim() || '角色',
            uid: String(mPipe[3] || '').trim()
        };
    }
    const mPlain = line.match(/^##\s+F0*(\d+)(?:\s+(.*?))?\s*$/i);
    if (mPlain) {
        return {
            floor: Number(mPlain[1] || 0),
            speaker: String(mPlain[2] || '').trim() || '角色',
            uid: ''
        };
    }
    return null;
}

/** 零 Blob 读取：仅从 tree 或 files 映射键名定位包含目标楼层号的 raw/chats/fXXXX-YYYY.md 路径。 */
export function findRawPathForFloor(treeOrFiles = {}, floorNum = 0) {
    const fl = Math.floor(Number(floorNum) || 0);
    if (fl <= 0 || !treeOrFiles || typeof treeOrFiles !== 'object') return '';
    for (const relPath of Object.keys(treeOrFiles)) {
        const m = relPath.match(RAW_CHAT_SLICE_RE);
        if (!m) continue;
        const s = Number(m[1]);
        const e = Number(m[2]);
        if (fl >= s && fl <= e) return relPath;
    }
    return '';
}

/** 零 Blob 读取：找出与闭区间 [startFloor, endFloor] 存在交集的全部 raw/chats/*.md 路径（按起始楼层升序）。 */
export function findOverlappingRawPaths(treeOrFiles = {}, startFloor = 1, endFloor = 1) {
    const fromF = Math.max(1, Math.floor(Number(startFloor) || 1));
    const toF = Math.max(fromF, Math.floor(Number(endFloor) || fromF));
    if (!treeOrFiles || typeof treeOrFiles !== 'object') return [];
    const matched = [];
    for (const relPath of Object.keys(treeOrFiles)) {
        const m = relPath.match(RAW_CHAT_SLICE_RE);
        if (!m) continue;
        const s = Number(m[1]);
        const e = Number(m[2]);
        if (e < fromF || s > toF) continue;
        matched.push({ s, e, relPath });
    }
    matched.sort((a, b) => (a.s - b.s) || (a.e - b.e));
    return matched.map((x) => x.relPath);
}

/** 从单个 raw/chats/*.md 切片中解析全部楼层块，返回 Map<floorNum, { floor, speaker, uid, body, relPath }>。 */
export function parseRawSliceFloors(rawMarkdown = '', relPath = '') {
    const out = new Map();
    if (!rawMarkdown) return out;
    const lines = String(rawMarkdown).split(/\r?\n/);
    let curHeader = null;
    let buf = [];

    const flush = () => {
        if (curHeader && curHeader.floor > 0) {
            out.set(curHeader.floor, {
                floor: curHeader.floor,
                speaker: curHeader.speaker,
                uid: curHeader.uid,
                body: buf.join('\n').trim(),
                relPath
            });
        }
        curHeader = null;
        buf = [];
    };

    for (const line of lines) {
        const h = parseRawFloorHeading(line);
        if (h) {
            flush();
            curHeader = h;
            continue;
        }
        if (curHeader) {
            buf.push(line);
        }
    }
    flush();
    return out;
}

/** 从单个 raw/chats/*.md 切片文本中单楼早退解析指定楼层的说话人、消息 UID 与正文。 */
export function parseFloorBlockFromRawMarkdown(rawMarkdown = '', floorNum = 0) {
    const fl = Math.floor(Number(floorNum) || 0);
    if (fl <= 0 || !rawMarkdown) return null;
    const lines = String(rawMarkdown).split(/\r?\n/);
    let matchedHeader = null;
    const bodyLines = [];

    for (const line of lines) {
        const h = parseRawFloorHeading(line);
        if (h) {
            if (matchedHeader) break;
            if (h.floor === fl) {
                matchedHeader = h;
            }
            continue;
        }
        if (matchedHeader) {
            bodyLines.push(line);
        }
    }
    if (!matchedHeader) return null;
    return {
        floor: fl,
        speaker: matchedHeader.speaker,
        uid: matchedHeader.uid,
        body: bodyLines.join('\n').trim()
    };
}

/**
 * 按指定闭区间 [startFloor, endFloor] 精准抽取原始聊天正文：
 * 1. 优先从匹配的 raw/chats/fXXXX-YYYY.md 切片中逐楼截取目标楼层；
 * 2. 某楼在 raw/chats/ 中缺档或尚未编译时，自动逐楼回退当前聊天数组 liveMessages 补齐；
 * 3. 可选通过 sanitizeFn 剥离思考链与冗余标签。
 */
export function extractRawFloorRange({
    files = {},
    liveMessages = [],
    startFloor = 1,
    endFloor = 1,
    sanitizeFn = null,
    stripTags = undefined,
    includeRawTags = false,
    maxCharsPerFloor = 2400
} = {}) {
    const fromF = Math.max(1, Math.floor(Number(startFloor) || 1));
    const toF = Math.max(fromF, Math.floor(Number(endFloor) || fromF));

    const matchedPaths = findOverlappingRawPaths(files, fromF, toF);
    const floorMap = new Map();
    for (const relPath of matchedPaths) {
        const content = files?.[relPath];
        if (!content) continue;
        const parsed = parseRawSliceFloors(content, relPath);
        for (const [fl, entry] of parsed.entries()) {
            if (fl >= fromF && fl <= toF) {
                floorMap.set(fl, entry);
            }
        }
    }

    const msgs = Array.isArray(liveMessages) ? liveMessages : [];
    const blocks = [];
    const missingFloors = [];
    for (let f = fromF; f <= toF; f++) {
        let speaker = '';
        let rawBody = '';
        let sourceTag = '';

        const archived = floorMap.get(f);
        if (archived) {
            speaker = archived.speaker;
            rawBody = archived.body;
            sourceTag = archived.relPath;
        } else {
            const msg = msgs[f - 1];
            if (!msg) {
                missingFloors.push(f);
                continue;
            }
            speaker = String(msg.name || (msg.is_user ? '主角' : '角色')).trim();
            rawBody = String(msg.mes || msg.content || '').trim();
            sourceTag = 'live-chat';
        }

        const displayBody = (!includeRawTags && typeof sanitizeFn === 'function')
            ? sanitizeFn(rawBody, { maxCharsPerFloor, stripTags })
            : rawBody;
        const finalBody = displayBody || (rawBody ? rawBody.slice(0, maxCharsPerFloor) : '（本楼正文为空）');
        blocks.push(`## F${f} | ${speaker}（来源：${sourceTag}）\n${finalBody}`);
    }

    if (!blocks.length) return '';
    const note = missingFloors.length
        ? `\n\n（注：F${missingFloors.join('、F')} 在存档与当前聊天中均未找到记录）`
        : '';
    return `${blocks.join('\n\n')}${note}`;
}
