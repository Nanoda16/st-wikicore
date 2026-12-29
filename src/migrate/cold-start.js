// 存量老档冷启动向导：探测小白X 已有总结卡片/锚点、预扫候选实体、生成对照线索与断点续跑批计划

import { sha256HexSync } from '../storage/mini-vcs.js';
import { padFloor } from '../write-path/extractor.js';
import { isCompilableMessage } from '../engine/floors.js';

// 从 SillyTavern chat_metadata 与消息正文中自动探测小白X（或同类总结插件）的历史总结卡片
export function detectLegacyXiaoBaiXData({ chatMetadata = {}, messages = [] } = {}) {
    const cards = [];

    // 1. 检查 chat_metadata 中常见的总结/锚点挂载键
    const candidateKeys = ['xiaobaix', 'xbx', 'summary', 'summaries', 'memory_cards', 'anchors', 'chat_summary'];
    for (const key of candidateKeys) {
        const val = chatMetadata?.[key];
        if (!val) continue;
        if (Array.isArray(val)) {
            val.forEach((item, idx) => {
                const text = typeof item === 'string' ? item : (item?.content || item?.summary || item?.text || JSON.stringify(item));
                if (text && text.trim()) {
                    cards.push({
                        id: `${key}-${idx + 1}`,
                        floor: Number(item?.floor || item?.mesId || 0),
                        source: `chat_metadata.${key}`,
                        text: text.trim()
                    });
                }
            });
        } else if (typeof val === 'object') {
            const list = val.cards || val.summaries || val.anchors || val.items || [];
            if (Array.isArray(list)) {
                list.forEach((item, idx) => {
                    const text = typeof item === 'string' ? item : (item?.content || item?.summary || item?.text || JSON.stringify(item));
                    if (text && text.trim()) {
                        cards.push({
                            id: `${key}-${idx + 1}`,
                            floor: Number(item?.floor || item?.mesId || 0),
                            source: `chat_metadata.${key}`,
                            text: text.trim()
                        });
                    }
                });
            }
        }
    }

    // 2. 扫描消息中的隐藏摘要块（如 <summary>...</summary> 或 <memory_card>...</memory_card>）
    const tagRe = /<(?:summary|memory_card|xbx_summary|story_summary)[^>]*>([\s\S]*?)<\/(?:summary|memory_card|xbx_summary|story_summary)>/gi;
    (messages || []).forEach((msg, idx) => {
        const text = String(msg?.mes || msg?.content || '');
        let m;
        while ((m = tagRe.exec(text)) !== null) {
            const body = m[1].trim();
            if (body) {
                cards.push({
                    id: `inline-f${idx + 1}`,
                    floor: idx + 1,
                    source: `F${padFloor(idx + 1)} 内嵌摘要`,
                    text: body
                });
            }
        }
    });

    return cards;
}

// 只统计正文中的重复称呼，不把宿主发言标签当作人物。
export function prescanCandidateEntities(messages = []) {
    const mentionCount = new Map();

    // 提取引号内称呼或常见中文人名/地名高频片段（轻量启发式，仅作向导预览确认用）
    const bracketRe = /「([^」]{2,8})」|【([^】]{2,8})】|\[\[([^\]]{2,16})\]\]/g;

    for (const msg of messages || []) {
        if (!isCompilableMessage(msg)) continue; // /hide 楼是正常对话，要参与预扫；只跳过空消息与酒馆注释
        const body = String(msg.mes || msg.content || '');
        let m;
        while ((m = bracketRe.exec(body)) !== null) {
            const term = (m[1] || m[2] || m[3] || '').trim();
            if (term.length >= 2 && term.length <= 12) {
                mentionCount.set(term, (mentionCount.get(term) || 0) + 1);
            }
        }
    }

    return [...mentionCount.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([name, hits]) => ({ name, category: 'lore', hits }));
}

export function formatLegacyCardsAsRawMarkdown(cards = []) {
    const lines = [
        '# Legacy XiaoBaiX Summary Cards (Read-Only Reference)',
        '',
        '> 说明：以下内容来自存量聊天中探测到的旧版总结卡片，仅作为只读对照线索归档，不直接覆盖客观原文。',
        ''
    ];
    for (const c of cards) {
        lines.push(`## ${c.id} | F${padFloor(c.floor)} | ${c.source}`);
        lines.push(c.text);
        lines.push('');
    }
    return lines.join('\n');
}

// 生成《小白X 卡片 vs 原文冲突核查单》
export function buildLegacyConflictChecklist(legacyCards = [], vaultFiles = {}) {
    if (!legacyCards.length) return [];
    const checklist = [];
    const fullWikiText = Object.entries(vaultFiles)
        .filter(([k]) => k.startsWith('wiki/'))
        .map(([, v]) => v)
        .join('\n');

    for (const card of legacyCards) {
        const hasDeathKeyword = /死亡|身亡|陨落|去世|战死/.test(card.text);
        const hasDreamKeyword = /梦境|噩梦|幻觉|误以为|传闻|谎称/.test(card.text);
        if (hasDeathKeyword || hasDreamKeyword) {
            checklist.push({
                severity: 'INFO',
                code: 'LEGACY_CARD_CHECK',
                page_id: 'state',
                line_number: card.floor || 0,
                source_hash: sha256HexSync(card.text),
                detail: `[小白X 对照线索 ${card.id}] 含${hasDeathKeyword ? '死亡/陨落' : ''}${hasDeathKeyword && hasDreamKeyword ? '与' : ''}${hasDreamKeyword ? '梦境/传闻' : ''}描述，请核对是否与原文事实一致：“${card.text.slice(0, 80)}”`
            });
        } else if (fullWikiText && card.text.length > 20 && !fullWikiText.includes(card.text.slice(0, 12))) {
            checklist.push({
                severity: 'INFO',
                code: 'LEGACY_CARD_UNMATCHED',
                page_id: 'timeline',
                line_number: card.floor || 0,
                source_hash: sha256HexSync(card.text),
                detail: `[小白X 对照线索 ${card.id}] 卡片描述尚未在当前 Wiki 中直接命中，建议核查：“${card.text.slice(0, 70)}”`
            });
        }
    }
    return checklist;
}

// 启动存量存档冷启动建库：初始化骨架 -> 可选归档小白X 线索 -> 生成分批断点续跑队列
export async function startColdStartWizard({
    vcs,
    jobQueue,
    messages = [],
    chatMetadata = {},
    importLegacyCards = true,
    startFloor = 1,
    endFloor = null,
    batchSize = 20,
    persistMetadata = null,
    canInitialize = null
}) {
    const checkScope = () => {
        if (typeof canInitialize === 'function' && !canInitialize()) {
            throw new Error('当前聊天已切换或已有 Wiki 指针，未覆盖。请重新读取当前聊天。');
        }
    };
    checkScope();
    const validFloors = messages.length;
    const targetEnd = Math.min(validFloors, Number(endFloor) || validFloors);
    const legacyCards = importLegacyCards ? detectLegacyXiaoBaiXData({ chatMetadata, messages }) : [];

    // 1. 初始化冷启动基础库
    let commit = await vcs.initializeNewVault();

    // 2. 若选择导入旧总结卡片作为对照线索，写入只读 raw/legacy_xiaobaix/cards.md
    checkScope();
    if (legacyCards.length > 0) {
        const files = await vcs.readTreeFiles(commit.tree);
        files['raw/legacy_xiaobaix/cards.md'] = formatLegacyCardsAsRawMarkdown(legacyCards);
        commit = await vcs.createCommit({
            vaultId: commit.vaultId,
            parentId: commit.commitId,
            filesMap: files,
            floorRange: [0, 0],
            compiledThrough: 0,
            source: 'cold-start',
            summary: `冷启动初始化并归档 ${legacyCards.length} 条小白X 对照卡片`,
            activate: true
        });
    }

    const ptr = vcs.buildMetadataPointer(commit);
    checkScope();
    if (typeof persistMetadata === 'function') {
        await persistMetadata(ptr);
    } else if (chatMetadata && typeof chatMetadata === 'object') {
        chatMetadata.wikicore = ptr;
    }

    // 3. 入队分批编译任务（支持断点续跑、暂停与恢复）
    const jobs = targetEnd >= startFloor
        ? await jobQueue.enqueueRange({
            startFloor,
            endFloor: targetEnd,
            batchSize,
            source: 'cold-start',
            autoStart: true
        })
        : [];

    return {
        commit,
        legacyCards,
        jobs
    };
}
