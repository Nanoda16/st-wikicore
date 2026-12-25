// 兼容三段标准标题 `## F0303 | 角色 | uid`、两段标题 `## F303 | 角色` 及旧版空格标题 `## F303 角色`
export function parseRawFloorHeading(line) {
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

/** 保持有效前缀及原路径的引用；只在新 HEAD 中摘除越界楼层。 */
export function retainRawFloorsThrough(raw = '', safeFloor = 0) {
    const lines = String(raw || '').split(/(?<=\n)/);
    const kept = [];
    let keep = true, retained = 0;
    for (const line of lines) {
        const heading = parseRawFloorHeading(line.replace(/\r?\n$/, ''));
        if (heading) {
            keep = heading.floor > 0 && heading.floor <= safeFloor;
            if (keep) retained++;
        }
        if (keep) kept.push(line);
    }
    return retained ? kept.join('') : null;
}
