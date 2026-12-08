// 内容寻址版本库 Mini-VCS：SHA-256 Blob 去重、Commit 树、50ms 回滚、分支自动隔离与 0 楼自动建库

import { createCharacterTemplate, serializePageMarkdown } from '../engine/markdown-ast.js';
import { computeFloorBoundaryAnchor, mergeIndexRanges, planFloorDriftAlignment, subtractIndexRanges } from '../engine/floors.js';

const MAX_RETAINED_SNAPSHOTS = 12;

// 纯 JS SHA-256（保障在局域网 HTTP 手机浏览器无 crypto.subtle 环境下也能 100% 稳定计算哈希）
const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

export function sha256HexSync(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const len = bytes.length;
    const bitLen = len * 8;
    const totalLen = ((len + 9 + 63) & ~63);
    const padded = new Uint8Array(totalLen);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(totalLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < totalLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
            const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + temp1) >>> 0;
            d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map((n) => n.toString(16).padStart(8, '0'))
        .join('');
}

export function hash8(str) {
    return sha256HexSync(String(str || '')).slice(0, 8);
}

export function generateId(prefix = 'id') {
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function computeTreeHash(tree) {
    const entries = Object.entries(tree || {}).sort(([a], [b]) => a.localeCompare(b));
    return sha256HexSync(entries.map(([k, v]) => `${k}:${v}`).join('\n'));
}

export class MiniVCS {
    constructor(storageAdapter, vaultManager) {
        this.storage = storageAdapter;
        this.vaultManager = vaultManager;
        this.activeVaultId = null;
        this.activeHeadCommitId = null;
        this._listeners = new Set();
        this._writeDepth = 0;   // 写入互斥深度：createCommit 进行中禁止并发执行孤立 Blob GC
        this._bindingDepth = 0; // 切聊绑定深度：bindChatContext 进行中拦截器直接跳过注入防竞态
    }

    isWriting() {
        return this._writeDepth > 0;
    }

    isBinding() {
        return this._bindingDepth > 0;
    }

    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    _emit(event) {
        for (const fn of this._listeners) {
            try {
                fn(event);
            } catch (err) {
                console.error('[ST-WikiCore] VCS listener error:', err);
            }
        }
    }

    async putBlob(text) {
        const content = String(text ?? '');
        const hash = sha256HexSync(content);
        const existing = await this.storage.get('blobs', hash);
        if (existing === undefined) {
            await this.storage.set('blobs', hash, content);
        }
        return hash;
    }

    async getBlob(hash) {
        if (!hash) return '';
        const text = await this.storage.get('blobs', hash);
        return typeof text === 'string' ? text : '';
    }

    async getCommit(commitId) {
        if (!commitId) return null;
        return (await this.storage.get('commits', commitId)) || null;
    }

    async getHeadCommit() {
        return await this.getCommit(this.activeHeadCommitId);
    }

    async readTreeFiles(tree) {
        // 并行读取全部 blob：以前逐个串行 await，全库几百个文件时 Step 2 光读盘就线性变慢
        const entries = Object.entries(tree || {});
        const contents = await Promise.all(entries.map(([, sha]) => this.getBlob(sha)));
        const files = {};
        entries.forEach(([relPath], i) => { files[relPath] = contents[i]; });
        return files;
    }

    // 按需读取指定路径子集的 Blob：前台发消息只读常驻 _meta 与入选 topK 候选页，彻底跳过 raw/chats/* 与未命中词条
    async readTreePaths(tree, relPaths = []) {
        if (!tree || typeof tree !== 'object') return {};
        const wanted = [];
        const seen = new Set();
        for (const rp of relPaths || []) {
            if (!rp || seen.has(rp)) continue;
            const sha = tree[rp];
            if (!sha) continue;
            seen.add(rp);
            wanted.push([rp, sha]);
        }
        if (wanted.length === 0) return {};
        const contents = await Promise.all(wanted.map(([, sha]) => this.getBlob(sha)));
        const files = {};
        wanted.forEach(([relPath], i) => { files[relPath] = contents[i]; });
        return files;
    }

    async getActiveFiles() {
        const head = await this.getHeadCommit();
        if (!head) return {};
        return await this.readTreeFiles(head.tree);
    }

    async getActiveFile(relPath) {
        const head = await this.getHeadCommit();
        if (!head || !head.tree?.[relPath]) return null;
        return await this.getBlob(head.tree[relPath]);
    }

    // 计算某条提交链的完整历史（从当前 HEAD 沿 parentId 追溯，天然隔离其他聊天分支）
    async getHistory(commitId = this.activeHeadCommitId, limit = 100) {
        const chain = [];
        let curId = commitId;
        const seen = new Set();
        while (curId && chain.length < limit && !seen.has(curId)) {
            seen.add(curId);
            const c = await this.getCommit(curId);
            if (!c) break;
            chain.push(c);
            curId = c.parentId;
        }
        return chain;
    }

    // 列出同一 vaultId 下的所有 Commit（含分支点）
    async listVaultCommits(vaultId = this.activeVaultId) {
        const all = await this.storage.getAll('commits');
        return Object.values(all)
            .filter((c) => c && c.vaultId === vaultId)
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    }

    async createCommit({
        vaultId = this.activeVaultId,
        parentId = this.activeHeadCommitId,
        chatId = '',
        filesMap,
        floorRange = [0, 0],
        compiledThrough = 0,
        source = 'auto',
        starTag = '',
        summary = '',
        lockedMap = {},
        changeset = null,
        hiddenByWikicore = [],
        boundaryAnchor = null,
        stagingVault = null,
        activate = true
    }) {
        this._writeDepth += 1;
        try {
            const tree = {};
            const rawHashes = {};
            for (const [relPath, content] of Object.entries(filesMap || {})) {
                if (content === null || content === undefined) continue;
                const normPath = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
                const sha = await this.putBlob(content);
                tree[normPath] = sha;
                if (normPath.startsWith('raw/')) {
                    rawHashes[normPath] = sha;
                }
            }

            const commitId = generateId('cm');
            const commit = {
                commitId,
                vaultId,
                parentId: parentId || null,
                chatId: String(chatId || ''),
                timestamp: Date.now(),
                floorRange,
                compiledThrough,
                source,
                starTag,
                summary,
                tree,
                treeHash: computeTreeHash(tree),
                lockedMap,
                changeset,
                hiddenByWikicore: mergeIndexRanges(hiddenByWikicore),
                boundaryAnchor: boundaryAnchor || null
            };

            await this.storage.set('commits', commitId, commit);

            // 将已验证的 StagingVault 晋升为 MainVault，或直接用 filesMap 重建 MainVault 并落盘二进制快照
            if (activate) {
                this.activeVaultId = vaultId;
                this.activeHeadCommitId = commitId;
                await this.vaultManager.init();
                if (stagingVault) {
                    this.vaultManager.promoteStagingToMain(stagingVault);
                } else {
                    this.vaultManager.loadFilesIntoVault(this.vaultManager.mainVault, filesMap, rawHashes);
                }
                const snapBytes = this.vaultManager.mainVault.exportSnapshot();
                await this.storage.set('snapshots', commitId, snapBytes);
                await this._pruneOldSnapshots(vaultId);
                this._emit({ type: 'commit', commit });
            }

            return commit;
        } finally {
            this._writeDepth = Math.max(0, this._writeDepth - 1);
        }
    }

    // 毫秒级切换或回滚到任意历史 Commit（优先二进制快照 <5ms，否则从 Blob 树即时重建）
    async checkoutCommit(commitId) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const commit = await this.getCommit(commitId);
        if (!commit) {
            throw new Error(`Commit not found: ${commitId}`);
        }
        this.activeVaultId = commit.vaultId;
        this.activeHeadCommitId = commit.commitId;

        const snapBytes = await this.storage.get('snapshots', commit.commitId);
        let loadRes;
        if (snapBytes instanceof Uint8Array && snapBytes.byteLength > 32) {
            loadRes = await this.vaultManager.loadMainFromSnapshotOrFiles(snapBytes, {}, {});
        } else {
            const files = await this.readTreeFiles(commit.tree);
            const rawHashes = {};
            for (const [k, v] of Object.entries(commit.tree)) {
                if (k.startsWith('raw/')) rawHashes[k] = v;
            }
            loadRes = await this.vaultManager.loadMainFromSnapshotOrFiles(null, files, rawHashes);
            // 顺便缓存新活跃 HEAD 的二进制快照
            const freshSnap = this.vaultManager.mainVault.exportSnapshot();
            await this.storage.set('snapshots', commit.commitId, freshSnap);
        }

        const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        this._emit({ type: 'checkout', commit, elapsedMs, loadedFromSnapshot: loadRes.loadedFromSnapshot });
        return { commit, elapsedMs, loadedFromSnapshot: loadRes.loadedFromSnapshot };
    }

    // 检测当前聊天是否因删楼或切平行分支与当前 HEAD 失步，并给出两级对齐计划（有备份回滚祖先 / 无备份按楼摘除）
    async inspectFloorDrift(messages = []) {
        const head = await this.getHeadCommit();
        if (!head || Number(head.compiledThrough || 0) <= 0) {
            return { needed: false, mode: 'none', ancestorCommit: null, safeFloor: 0, head };
        }
        const vaultCommits = await this.listVaultCommits(head.vaultId);
        const plan = planFloorDriftAlignment(messages, head, vaultCommits);
        return { ...plan, head };
    }

    // 执行两级删楼/分支对齐：优先回滚至匹配共同祖先 Commit；若旧备份已全被清空则按楼层精准摘除并退回游标
    async alignToFloorDrift(messages = [], { purgeFn = null, chatId = '' } = {}) {
        const plan = await this.inspectFloorDrift(messages);
        if (!plan.needed || !plan.head) {
            return { ok: true, mode: 'none', commit: plan.head, removed: 0, note: '' };
        }
        const head = plan.head;

        if (plan.mode === 'rollback_ancestor' && plan.ancestorCommit) {
            const res = await this.checkoutCommit(plan.ancestorCommit.commitId);
            return {
                ok: true,
                mode: 'rollback_ancestor',
                commit: res.commit,
                previousCompiledThrough: Number(head.compiledThrough || 0),
                safeFloor: Number(res.commit.compiledThrough || 0),
                removed: 0,
                note: `已原样退回至分叉前快照 F${res.commit.compiledThrough}`
            };
        }

        // 无可用历史备份兜底：精准摘除 safeFloor 之后的全部记忆、幕摘要、待办台账与旧 raw/ 切片
        const safeFloor = Math.max(0, Math.min(messages.length, Number(plan.safeFloor || 0)));
        const oldThrough = Math.max(safeFloor, Number(head.compiledThrough || 0));
        const currentFiles = await this.readTreeFiles(head.tree);
        let nextFiles = { ...currentFiles };
        let removed = 0;

        if (typeof purgeFn === 'function' && oldThrough > safeFloor) {
            const purged = purgeFn(nextFiles, safeFloor + 1, oldThrough);
            nextFiles = purged.files || nextFiles;
            removed += Number(purged.removed || 0);
        }
        // 清理起点或终点超出 safeFloor 的旧 raw/chats/ 切片，防失效原话残留
        for (const relPath of Object.keys(nextFiles)) {
            const m = relPath.match(/^raw\/chats\/f(\d+)-(\d+)\.md$/i);
            if (m && Number(m[2]) > safeFloor) {
                delete nextFiles[relPath];
                removed++;
            }
        }

        const anchor = computeFloorBoundaryAnchor(messages, safeFloor);
        const commit = await this.createCommit({
            vaultId: head.vaultId,
            parentId: head.commitId,
            chatId: chatId || head.chatId || '',
            filesMap: nextFiles,
            floorRange: [0, safeFloor],
            compiledThrough: safeFloor,
            source: 'drift-align',
            summary: `无备份按楼摘除对齐至 F${safeFloor}（清理 ${removed} 项超界记录）`,
            boundaryAnchor: anchor,
            activate: true
        });
        return {
            ok: true,
            mode: 'purge_no_backup',
            commit,
            previousCompiledThrough: oldThrough,
            safeFloor,
            removed,
            note: `因无历史备份，已精准摘除 F${safeFloor + 1}–F${oldThrough} 间 ${removed} 项记录并将进度退回 F${safeFloor}；人物当前状态与关系等覆写槽位建议顺手检查或重编最近一批。`
        };
    }

    async toggleStar(commitId, starTag = '★') {
        const commit = await this.getCommit(commitId);
        if (!commit) return null;
        commit.starTag = commit.starTag ? '' : starTag;
        await this.storage.set('commits', commitId, commit);
        this._emit({ type: 'star', commit });
        return commit;
    }

    _hiddenLedgerKey(vaultId) {
        return `hidden_ledger::${String(vaultId || '')}`;
    }

    // 记录本插件隐藏过的楼层区间：独立持久化到 settings 表（按 vaultId），清理旧备份绝不丢失隐藏账本
    async recordHiddenRanges(commitId, ranges = [], vaultIdOverride = null) {
        if (!Array.isArray(ranges) || ranges.length === 0) return null;
        const commit = commitId ? await this.getCommit(commitId) : null;
        const vaultId = vaultIdOverride || commit?.vaultId || this.activeVaultId;
        if (!vaultId) return null;

        const existing = await this.getVaultHiddenRanges(vaultId);
        const merged = mergeIndexRanges([...existing, ...ranges]);
        await this.storage.set('settings', this._hiddenLedgerKey(vaultId), merged);

        if (commit) {
            commit.hiddenByWikicore = mergeIndexRanges([...(commit.hiddenByWikicore || []), ...ranges]);
            await this.storage.set('commits', commitId, commit);
        }
        return merged;
    }

    // 读取指定记忆库中本插件记录过的已隐藏区间（优先读独立账本，兼容旧版本 commit 字段自动迁入）
    async getVaultHiddenRanges(vaultId = this.activeVaultId) {
        if (!vaultId) return [];
        const saved = await this.storage.get('settings', this._hiddenLedgerKey(vaultId));
        if (Array.isArray(saved)) {
            return mergeIndexRanges(saved);
        }
        const commits = await this.listVaultCommits(vaultId);
        const all = [];
        for (const c of commits) {
            if (Array.isArray(c.hiddenByWikicore) && c.hiddenByWikicore.length) {
                all.push(...c.hiddenByWikicore);
            }
        }
        const merged = mergeIndexRanges(all);
        if (merged.length > 0) {
            await this.storage.set('settings', this._hiddenLedgerKey(vaultId), merged);
        }
        return merged;
    }

    // 从独立隐藏账本中扣减已恢复显示的区间（回滚取消差额隐藏后调用，防止日后误恢复用户手动 /hide 的同段楼层）
    async removeVaultHiddenRanges(vaultId = this.activeVaultId, removedRanges = []) {
        if (!vaultId || !Array.isArray(removedRanges) || removedRanges.length === 0) return [];
        const existing = await this.getVaultHiddenRanges(vaultId);
        const remaining = subtractIndexRanges(existing, removedRanges);
        await this.storage.set('settings', this._hiddenLedgerKey(vaultId), remaining);
        return remaining;
    }

    // 清空本插件在该记忆库上记录的已隐藏区间（一键恢复全部插件隐藏后调用）
    async clearVaultHiddenRanges(vaultId = this.activeVaultId) {
        if (!vaultId) return;
        await this.storage.set('settings', this._hiddenLedgerKey(vaultId), []);
        const commits = await this.listVaultCommits(vaultId);
        for (const c of commits) {
            if (Array.isArray(c.hiddenByWikicore) && c.hiddenByWikicore.length) {
                c.hiddenByWikicore = [];
                await this.storage.set('commits', c.commitId, c);
            }
        }
    }

    // 0 楼新聊天自动初始化 Vault（根据当前角色卡 name/description 与用户名生成初始骨架）
    async initializeNewVault({
        characterName = '角色',
        characterDescription = '',
        userName = '主角',
        worldNotes = ''
    } = {}) {
        const vaultId = generateId('vault');
        const safeChar = String(characterName || '角色').trim() || '角色';
        const safeUser = String(userName || '主角').trim() || '主角';
        const shortDesc = String(characterDescription || '').trim().slice(0, 600);

        const canonMd = serializePageMarkdown({
            frontmatter: {
                title: '世界观与既定铁律',
                category: '_meta',
                summary: `${safeChar} 与 ${safeUser} 的核心设定与不可违背事实`,
                aliases: ['canon', '世界观'],
                tags: ['_meta', 'canon'],
                updated_through: 0
            },
            intro: '',
            sections: [
                {
                    heading: '核心世界观',
                    locked: false,
                    content: worldNotes
                        ? `- ${worldNotes.trim()}`
                        : `- 本局核心角色：[[${safeChar}]] 与 [[${safeUser}]]。`
                },
                {
                    heading: '不可违背铁律',
                    locked: false,
                    content: '- 严禁让未在场角色自动获知私密事件。\n- 梦境、臆想、传言与谎言绝不作为客观事实引用。'
                }
            ]
        });

        const stateMd = serializePageMarkdown({
            frontmatter: {
                title: '当前场景状态快照',
                category: '_meta',
                summary: '当前剧情时间、地点与在场人物',
                aliases: ['state', '当前状态'],
                tags: ['_meta', 'state'],
                updated_through: 0
            },
            intro: '',
            sections: [
                { heading: '当前时间与地点', locked: false, content: '- 剧情时间：序幕开始\n- 当前地点：待定' },
                { heading: '当前在场角色', locked: false, content: `- [[${safeChar}]]\n- [[${safeUser}]]` },
                { heading: '进行中事件', locked: false, content: '- 故事刚刚开启。' }
            ]
        });

        const timelineMd = serializePageMarkdown({
            frontmatter: {
                title: '编年史时间线',
                category: '_meta',
                summary: '按楼层与剧情时间推进的关键事件索引',
                tags: ['_meta', 'timeline'],
                updated_through: 0
            },
            intro: '',
            sections: [{ heading: '事件年表', locked: false, content: '' }]
        });

        const foreshadowMd = serializePageMarkdown({
            frontmatter: {
                title: '伏笔与未解悬念追踪',
                category: '_meta',
                summary: '尚未回收的伏笔与已揭晓线索',
                tags: ['_meta', 'foreshadowing'],
                updated_through: 0
            },
            intro: '',
            sections: [
                { heading: '未回收伏笔', locked: false, content: '' },
                { heading: '已回收伏笔', locked: false, content: '' }
            ]
        });

        const charMd = createCharacterTemplate({
            title: safeChar,
            summary: shortDesc ? shortDesc.split('\n')[0].slice(0, 80) : `${safeChar} 初始角色档案`,
            status: 'alive',
            tier: 'core',
            firstFloor: 0,
            updatedThrough: 0,
            coreSetting: shortDesc || '待随剧情展开补充。'
        });

        const userMd = createCharacterTemplate({
            title: safeUser,
            summary: `${safeUser}（玩家角色）基础档案`,
            status: 'alive',
            tier: 'core',
            firstFloor: 0,
            updatedThrough: 0,
            coreSetting: '玩家操控角色，随剧情推进持续更新。'
        });

        const filesMap = {
            'wiki/_meta/canon.md': canonMd,
            'wiki/_meta/state.md': stateMd,
            'wiki/_meta/timeline.md': timelineMd,
            'wiki/_meta/foreshadowing.md': foreshadowMd,
            [`wiki/characters/${safeChar}.md`]: charMd
        };
        if (safeUser !== safeChar) {
            filesMap[`wiki/characters/${safeUser}.md`] = userMd;
        }

        const commit = await this.createCommit({
            vaultId,
            parentId: null,
            filesMap,
            floorRange: [0, 0],
            compiledThrough: 0,
            source: 'auto',
            summary: `初始化记忆库（${safeChar} / ${safeUser}）`,
            activate: true
        });
        return commit;
    }

    // 生成写入 chat_metadata.wikicore 的轻量指针（严格 <2KB）
    buildMetadataPointer(commit = null) {
        const c = commit;
        return {
            vault_id: c?.vaultId || this.activeVaultId || '',
            head_commit: c?.commitId || this.activeHeadCommitId || '',
            compiled_through: Number(c?.compiledThrough ?? 0)
        };
    }

    // 绑定聊天上下文（自动处理已绑定恢复、分支聊天继承、0 楼自动建库、存量老档提示待建库）
    async bindChatContext({
        chatMetadata = {},
        validFloorCount = 0,
        autoInitThreshold = 20,
        characterName = '角色',
        characterDescription = '',
        userName = '主角',
        persistMetadata = null
    }) {
        this._bindingDepth += 1;
        try {
            const ptr = chatMetadata?.wikicore;
            if (ptr && ptr.head_commit) {
                const existing = await this.getCommit(ptr.head_commit);
                if (existing) {
                    const res = await this.checkoutCommit(existing.commitId);
                    return {
                        status: 'bound',
                        commit: res.commit,
                        loadedFromSnapshot: res.loadedFromSnapshot,
                        elapsedMs: res.elapsedMs
                    };
                }
            }

            // 未绑定记忆库：区分新开局与存量老档
            if (validFloorCount <= autoInitThreshold) {
                const commit = await this.initializeNewVault({
                    characterName,
                    characterDescription,
                    userName
                });
                const nextPtr = this.buildMetadataPointer(commit);
                if (chatMetadata && typeof chatMetadata === 'object') {
                    chatMetadata.wikicore = nextPtr;
                }
                if (typeof persistMetadata === 'function') {
                    await persistMetadata(nextPtr);
                }
                return {
                    status: 'auto-initialized',
                    commit,
                    pointer: nextPtr
                };
            }

            // 存量老档（如 564 楼）：不盲目扣费跑批，切为空待建库状态提示冷启动向导
            this.activeVaultId = null;
            this.activeHeadCommitId = null;
            await this.vaultManager.init();
            this.vaultManager.mainVault.clear();
            this._emit({ type: 'needs-cold-start', validFloorCount });
            return {
                status: 'needs-cold-start',
                validFloorCount
            };
        } finally {
            this._bindingDepth = Math.max(0, this._bindingDepth - 1);
        }
    }

    // 删除指定备份（commit 记录 + 其二进制快照）。当前 HEAD 永不删；
    // 内容寻址的 blob 被多笔提交共享，不在此清理，保证其余版本完好。
    async deleteCommits(commitIds) {
        let deleted = 0;
        for (const id of commitIds || []) {
            if (!id || id === this.activeHeadCommitId) continue;
            const c = await this.getCommit(id);
            if (!c) continue;
            await this.storage.del('commits', id);
            await this.storage.del('snapshots', id);
            deleted++;
        }
        if (deleted > 0) this._emit({ type: 'commits-deleted', deleted });
        return deleted;
    }

    // 标记-清除式孤立 Blob 垃圾回收：
    // 若当前存在进行中的 createCommit 写入或切聊绑定，直接拒绝执行，防止误删尚未写入 commit tree 的新 blob。
    async gcOrphanBlobs({ extraProtectedHashes = [] } = {}) {
        if (this._writeDepth > 0 || this._bindingDepth > 0) {
            throw new Error('记忆库正在写入或切换中，请稍后再执行孤立存储块清理');
        }
        const reachable = new Set(extraProtectedHashes || []);
        const commitKeys = await this.storage.keys('commits');
        for (const cid of commitKeys) {
            const c = await this.storage.get('commits', cid);
            if (c?.tree && typeof c.tree === 'object') {
                for (const h of Object.values(c.tree)) {
                    if (h) reachable.add(String(h));
                }
            }
        }
        const blobKeys = await this.storage.keys('blobs');
        let removedCount = 0;
        let removedBytes = 0;
        for (const bk of blobKeys) {
            if (reachable.has(bk)) continue;
            try {
                const val = await this.storage.get('blobs', bk);
                if (typeof val === 'string') {
                    removedBytes += val.length * 2;
                } else if (val instanceof Uint8Array) {
                    removedBytes += val.byteLength;
                }
            } catch { /* ignore */ }
            await this.storage.del('blobs', bk);
            removedCount += 1;
        }
        return {
            removedCount,
            removedBytes,
            remainingCount: Math.max(0, blobKeys.length - removedCount)
        };
    }

    async _pruneOldSnapshots(vaultId) {
        const commits = await this.listVaultCommits(vaultId);
        const keep = new Set(commits.slice(0, MAX_RETAINED_SNAPSHOTS).map((c) => c.commitId));
        const snapKeys = await this.storage.keys('snapshots');
        for (const key of snapKeys) {
            const c = await this.getCommit(key);
            if (c && c.vaultId === vaultId && !keep.has(key)) {
                await this.storage.del('snapshots', key);
            }
        }
    }
}
