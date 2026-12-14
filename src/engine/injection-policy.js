// 无状态的可见性规则。诊断只返回固定原因，不记录被隐藏的正文。
const kinds = new Map([
    ['秘密', 'secret'], ['认知边界', 'knowledge'], ['已知事实', 'facts'],
    ['过往历程', 'history'], ['当前状态', 'state'], ['核心设定', 'profile'],
    ['人际关系', 'relations'], ['未兑现约定', 'promises'], ['未回收伏笔', 'loops']
]);

export function sectionKind(heading) {
    const name = String(heading || '').trim();
    if (kinds.has(name)) return kinds.get(name);
    if (/进行中事件|剧情摘要|近期剧情|剧情进度|故事概要/.test(name)) return 'story';
    if (/过往|历程|历史|履历|年表|时间线|归档|往事/.test(name)) return 'history';
    return 'other';
}

export function povReason(kind, secretMode, present = false) {
    if (secretMode !== 'pov') return '';
    if (kind === 'summary') return '严格 POV 跳过未标注视角的页面摘要';
    if (kind === 'secret') return '严格 POV 隐藏秘密';
    if (kind === 'knowledge' && !present) return '严格 POV 隐藏非在场或未知归属的认知边界';
    if (kind === 'evidence' && !present) return '严格 POV 模式下缺乏当前场景可见性证据，已拦截原文穿透并回退 Wiki 事实';
    return '';
}

export function sectionReason(heading, { secretMode, isPresentInScene, category,
    skipHistorySections, skipRedundantPromises }) {
    const kind = sectionKind(heading);
    const blocked = povReason(kind, secretMode, isPresentInScene);
    if (blocked) return blocked;
    if (skipHistorySections && category === 'scene' && kind === 'story') return '共存模式跳过场景剧情摘要';
    if (category !== 'character') return '';
    if (skipHistorySections && ['facts', 'history', 'story'].includes(kind)) return '共存模式跳过人物历史';
    if (skipRedundantPromises && kind === 'promises') return '已有有效账本，跳过人物约定副本';
    return '';
}

export function excludedCategories(stateOnly) {
    return stateOnly ? ['_meta', 'episode', 'arc', 'archive'] : ['_meta'];
}
