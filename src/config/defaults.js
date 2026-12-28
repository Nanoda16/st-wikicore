// ST-WikiCore 全量默认参数、题材预设库与分阶段 Prompt 模板

// New direct-chat profiles only; never migrate a saved per-profile choice.
export const DEFAULT_CHAT_TIMEOUT_MS = 300_000;
export const DEFAULT_BATCH_SIZE = 10;
export const DEFAULT_BUFFER_SIZE = 4;

export const GENRE_PRESETS = {
    xianxia: {
        id: 'xianxia',
        label: '通用长篇奇幻 / 仙侠',
        customRules: [
            '1. 时间纪年统一保留原文历法与时辰（如“天历三年秋·戌时”），不得擅自改写为现代公历。',
            '2. 角色内心独白、传音入密与梦境幻象严禁写入其他未在场或未听见角色的已知事实。',
            '3. 重点追踪修为境界、灵力/伤势状态、法宝信物归属及宗门阵营立场变动。',
            '4. 仅出现一次且无名字的杂役、路人弟子不建独立词条，只在对应事件或幕摘要中一笔带过。'
        ].join('\n')
    },
    urban: {
        id: 'urban',
        label: '都市日常 / 情感',
        customRules: [
            '1. 时间精确到日期/星期与时段（如“周三晚间”），地点精确到具体场所。',
            '2. 重点记录人物好感度变化、微表情/潜台词背后的关系转折、未说出口的心事归入“秘密”小节。',
            '3. 聊天记录、电话、短信的知情范围仅限收发双方；他人转述记入“认知边界”并注明转述来源。',
            '4. 一次性出现的服务员、司机等路人不建词条。'
        ].join('\n')
    },
    mystery: {
        id: 'mystery',
        label: '悬疑高伏笔 / 推理',
        customRules: [
            '1. 严格区分客观物证（fact）、证人证词（可能是 lie 或 rumor）与主角推理猜想（imagination）。',
            '2. 任何人物撒谎、隐瞒的真实动机必须单独记录到该角色的“秘密”或“非事实记录”区，严禁混入客观已知事实。',
            '3. 所有未解疑点、时间线矛盾、可疑物件必须以 foreshadowing_ops 登记伏笔编号，解决时再关闭。',
            '4. 重点记录每位角色在关键时间点的精确在场位置（不在场证明）。'
        ].join('\n')
    },
    ensemble: {
        id: 'ensemble',
        label: '多阵营群像 / 权谋',
        customRules: [
            '1. 每次政治密谋、情报交换必须严格核对 witnesses（在场见证人），绝不允许敌对阵营或远方角色自动获悉密室谈话。',
            '2. 重点追踪各势力控制范围、结盟/背叛条约、兵力/资源与人质筹码变动。',
            '3. 同名或仅有官职代称的角色必须结合势力后缀消歧（如“李青-青云宗”）。',
            '4. 宫廷流言、假情报统一标为 rumor 或 lie，并记录散播源头。'
        ].join('\n')
    }
};

export const LOCKED_EXTRACTION_SCHEMA = `{
  "batch_id": "F0001-F0020",
  "story_time": { "start": "起始剧情时间", "end": "结束剧情时间" },
  "locations": ["地点1"],
  "episode_summary": "300-500字本幕客观剧情摘要",
  "active_cast": ["本批结束时当前场景在场角色"],
  "events": [
    {
      "floor": 12,
      "reality": "fact | dream | imagination | lie | rumor",
      "temporal": "present | flashback | parallel",
      "story_time": "可选：故事内时间坐标（如 第3天·夜 / 三年前·冬），与本批主时间一致可留空",
      "actors": ["直接参与事件的当事人正名，共同行动须列出各方"],
      "witnesses": ["当时真正在场见证该事件的角色正名"],
      "summary": "简明客观的事件描述",
      "importance": 4
    }
  ],
  "entity_ops": [
    { "entity": "实体正名", "category": "character | location | item | faction | lore", "op": "set_state | set_status | set_core | set_relation | add_hearsay | update_hearsay | retire_hearsay | add_secret | evolve_secret | retire_secret | reveal_secret | add_promise | resolve_promise | supersede_fact", "field": "set_state：状态、身体状况、所在地、目标或进度；非人物set_core：简短细节维度，如布局、陈设、外观、用途、规则或限制", "target": "关系对象，或 update_hearsay/retire_hearsay/evolve_secret/retire_secret 待替换核销的旧条目关键词", "from": "仅add_hearsay/update_hearsay用：转述人", "scope": "仅add_promise可选：immediate/arc/long_term", "value": "更新值；非人物带field的set_core与set_state需基于本批floor原文客观凝练提取要点，保留方位、陈设、数量、归属与专名，严禁脑补原文未提及内容；先核实该细节确属entity，省略主语时结合紧邻前文消歧，场景切换后不得混挂，归属不能确定则不写。括号中的用户设定纠偏不是角色动作，应以纠偏后的世界事实为准；文献、出处和专名保持原文，不省为笼统摘要；set_status只填alive/dead/missing/sealed；add_secret填新秘密；evolve_secret填更新后的新秘密；retire_secret填因和解或过时而自行消解的旧秘密关键词；reveal_secret填已曝光或已坦白的旧秘密关键词；add_promise填新约定；resolve_promise填已兑现或作废的旧约定关键词；supersede_fact填已被推翻或痊愈的单条旧事实精准关键词", "floor": 12 }
  ],
  "new_entities": [
    { "name": "唯一正名", "category": "character | location | faction | item | lore", "aliases": ["别名"], "summary": "一句话摘要", "first_floor": 12 }
  ],
  "foreshadowing_ops": [
    { "op": "open | resolve | expire", "id": "fs-001", "scope": "可选：immediate/arc/long_term", "text": "伏笔内容", "floor": 12 }
  ],
  "loop_audit": [
    { "id": "待办或伏笔原id", "status": "keep | progressed | resolved | expired", "note": "可选：最新进展或作废原因", "floor": 12 }
  ],
  "conflicts": [
    { "entity": "实体名", "floor": 12, "detail": "与既定设定或前文矛盾的说明" }
  ]
}`;

// 抽取详略预设：详细程度主要由提示词决定，这里给三档现成参考配置，也支持自定义详略要求。
// 档位只改变「每批选多少条事件、每条写多长、幕摘要写多长」的指令，不改动锁定 JSON Schema 的字段与枚举。
export const EXTRACT_DETAIL_PRESETS = {
    telegraph: {
        id: 'telegraph',
        label: '精简速记（电报体）',
        shortLabel: '精简速记',
        badge: '每批 3–12 条 · 每条 ≤60 字 · 幕摘要 300–500 字',
        desc: '只记「谁做了什么、结果如何」，去掉修饰与对白细节。最省副模型输出、跑批最快。',
        example: '例：[F12] [[林雪]]在藏经阁发现残月玉佩失窃，怀疑内鬼所为，与主角约定三日内暗中彻查。',
        tailInstruction: 'events 精选 3–12 条，每条 60 字以内，只写关键行动与结果。episode_summary 300–500 字。'
    },
    rich: {
        id: 'rich',
        label: '均衡叙事（推荐长线）',
        shortLabel: '均衡叙事',
        badge: '每批 5–16 条 · 每条 ≤120 字 · 幕摘要 500–800 字',
        desc: '记清起因、转折、关键物件与标志性原话，兼顾速度与回忆还原度，适合大多数长线剧情。',
        example: '例：[F12] [[林雪]]检查藏经阁禁室时发现残月玉佩被调包，留下半枚青铜印痕。她低声叮嘱主角“此事绝不可声张”，两人约定三日内查明真凶。',
        tailInstruction: 'events 精选 5–16 条，每条 120 字以内，保留关键动作、物件、地点变化与标志性原话。episode_summary 500–800 字，写清起因、转折与结果。'
    },
    detailed: {
        id: 'detailed',
        label: '完整还原（细节体）',
        shortLabel: '完整还原',
        badge: '每批 6–20 条 · 每条 ≤200 字 · 幕摘要 800–1200 字',
        desc: '尽量保留关键对白原话、神态情绪与人物间小互动，最贴近原文氛围；副模型耗时与字数消耗更高。',
        example: '例：[F12] 戌时藏经阁内，[[林雪]]指尖触到锦盒空槽时脸色微变，确认残月玉佩已被调包为仿品，盒底残留青铜印痕。她拉住主角衣袖压低声音道“此事莫让长老知晓”，两人击掌约定三日内暗查库房值守名录。',
        tailInstruction: 'events 精选 6–20 条，每条不超过 200 字，完整保留因果、重要原话、神态动作与人物间小互动。episode_summary 800–1200 字，按时间顺序叙述细节。'
    },
    custom: {
        id: 'custom',
        label: '自定义详略要求',
        shortLabel: '自定义',
        badge: '由你直接填写篇幅与保留重点',
        desc: '自由规定每批抽取多少条、每条写多长，以及想重点保留的对白、心理或细节规则。',
        example: '例如：events 精选 8–20 条，每条 150 字以内，重点保留主角与关键角色之间的台词原话与承诺。',
        tailInstruction: ''
    }
};

export function resolveExtractDetailPreset(settings) {
    const id = settings?.prompts?.detailPreset;
    if (id === 'custom') {
        const customText = String(settings?.prompts?.customDetailInstruction || '').trim();
        return {
            ...EXTRACT_DETAIL_PRESETS.custom,
            tailInstruction: customText || EXTRACT_DETAIL_PRESETS.rich.tailInstruction
        };
    }
    return EXTRACT_DETAIL_PRESETS[id] || EXTRACT_DETAIL_PRESETS.telegraph;
}

/** 统一解析自动隐藏楼层时保留的最近原文层数（优先独立配置 runner.autoHideKeepFloors，老存档兼容回退 injection.overlap）。 */
export function resolveAutoHideKeepFloors(settings) {
    const raw = settings?.runner?.autoHideKeepFloors;
    if (raw !== undefined && raw !== null && raw !== '') {
        const n = Math.floor(Number(raw));
        if (Number.isFinite(n) && n >= 0) return n;
    }
    const fallback = Math.floor(Number(settings?.injection?.overlap ?? 4));
    return Number.isFinite(fallback) && fallback >= 0 ? fallback : 4;
}

/** 归类 API Profile 用途：'embedding' | 'decision' | 'chat'（兼容未显式写 kind 的历史配置）。 */
export function classifyApiProfile(profile, activeProfiles = {}) {
    if (!profile) return 'chat';
    if (profile.kind === 'embedding') return 'embedding';
    if (profile.kind === 'decision' || profile.protocol === 'gemini_decisions') return 'decision';
    if (profile.kind === 'chat') return 'chat';
    if (/(?:^|[\/_-])gemini-decision/i.test(String(profile.model || '')) || /\/decisions$/i.test(String(profile.baseUrl || ''))) {
        return 'decision';
    }
    if (
        activeProfiles?.embedding === profile.id
        && activeProfiles?.extract !== profile.id
        && activeProfiles?.polish !== profile.id
    ) {
        return 'embedding';
    }
    if (/(?:^|[\/_-])(?:embed|embedding|bge-|m3e|jina-embeddings|e5-)/i.test(String(profile.model || ''))) {
        return 'embedding';
    }
    return 'chat';
}

export const DEFAULT_STRIP_TAGS = [
    'think',
    'thinking',
    'thought',
    'think_nya',
    'UpdateVariable',
    'JSONPatch',
    'comment',
    'details',
    'summary',
    'StatusPlaceHolderImpl',
    'status'
];

export const DEFAULT_PROMPTS = {
    extract: [
        '你是长篇虚构剧本手稿的非生成式结构化档案编目引擎。',
        '阅读【已有实体简表】与【本批次聊天原文】，只提取本批次真正发生的新变化，禁止编造原文未出现的内容。',
        '',
        '规则：',
        '- 对敏感冲突或亲密桥段统一使用中性、概括的档案书面语记录关系变化与事件结果，严禁摘抄露骨感官词汇。',
        '- 将原文中的“昨晚、次日、三天后”等相对时间尽量锚定换算为本批次的具体剧情时间刻度。',
        '- reality 管真假：客观发生填 fact，梦境填 dream，心理臆想填 imagination，谎言填 lie，传闻填 rumor。',
        '- temporal 管时间性：当下主线推进填 present；提及真实发生过的过往回忆/前史填 flashback（并尽量在 story_time 填明如“三年前”）；与先前剧情同一时间段同步发生的另一视角填 parallel（并在 story_time 沿用同一时间坐标以便自动聚拢）。',
        '- actors 填直接参与事件的当事人，witnesses 填当时在场且能感知该事件的旁观者。不得把事后听说的角色列为当事人或见证人。',
        '- 只为核心人物、一级主地点、核心势力与重要物品建页；房间、走廊、教室等子区域归入一级主地点，不单独建页。',
        '- 已有实体严格沿用【已有实体简表】中的正名。',
        '- 对照【已有实体简表】中角色的秘密与【当前未回收伏笔与本批待核查约定】：秘密在本批已被揭穿、坦白或公开时必须发 reveal_secret 核销；约定或伏笔在本批推进、兑现或失效时必须在 loop_audit 中按原 id 表态。',
        '- 发现与既有设定矛盾之处，写入 conflicts 数组。',
        '',
        '【用户自定义编译约束】',
        '{{custom_rules}}',
        '',
        '【已有实体简表】',
        '{{entity_index}}',
        '',
        '【本批次聊天原文 {{batch_id}}】',
        '{{raw_batch}}'
    ].join('\n'),

    polish: [
        '你是长篇角色扮演百科的润色助手。',
        '将以下人物早期的【已知事实】归纳为简洁的【过往历程】列表，保留楼层号 [Fxxx]、[[双链]] 与核心因果，压缩至原字数 35% 以内。',
        '不改既定事实，不编造新剧情，仅输出 Markdown 列表行。',
        '',
        '【用户自定义编译约束】',
        '{{custom_rules}}',
        '',
        '【实体】{{entity_name}}',
        '【待折叠条目】',
        '{{facts_to_fold}}'
    ].join('\n'),

    arc: [
        '你是长篇角色扮演编年史整理助手。根据以下多幕摘要，按故事内真实时间顺序提炼一份结构化的【整卷归档摘要】，包含主线推进、关键转折、人物格局变化与遗留伏笔。',
        '若多幕中存在同步进行的平行视角，请按同一剧情时间段整合叙述；若包含过往回忆或前史补完，请单列「过往回忆补完」小节，避免与当下主线混淆。',
        '保留关键 [[实体双链]] 与楼层跨度，字数 500–800 字。',
        '',
        '【用户自定义编译约束】',
        '{{custom_rules}}',
        '',
        '【卷跨度】{{arc_range}}',
        '【各幕摘要】',
        '{{episodes_text}}'
    ].join('\n')
};

export function createDefaultSettings() {
    return {
        version: 1,
        enabled: true,
        showQrButton: true,
        showSendStatusBar: true,
        theme: 'auto', // 'auto' | 'light' | 'dark'

        // 1. 调度与运行模式
        runner: {
            mode: 'auto', // 'auto' | 'manual' | 'frozen'
            batchSize: DEFAULT_BATCH_SIZE,
            bufferSize: DEFAULT_BUFFER_SIZE,
            arcRemindEpisodes: 8,
            autoHideCompiledFloors: true,
            autoHideKeepFloors: 4,
            autoArcCompile: false,
            autoProfileSynthesis: false,
            profileSynth: {
                concurrency: 1,
                requestIntervalSec: 2,
                rateLimitCooldownSec: 60,
                maxManualBatch: 15,
                autoEnabled: false,
                autoMaxPerDrain: 2,
                minFacts: 4,
                commitEvery: 5
            },
            wakeLock: false
        },

        // 3. API 连接与多 Profile（注意：apiKey 绝不存此处，独立存 secrets 表）
        api: {
            connectionMode: 'direct', // 'direct' | 'st_profile' | 'st_main'
            stProfileId: '',
            useStProxy: false,
            activeProfiles: {
                extract: 'default-openai',
                polish: 'default-openai',
                decision: '',
                embedding: ''
            },
            profiles: [
                {
                    id: 'default-openai',
                    kind: 'chat',
                    name: '默认 OpenAI 兼容接口',
                    baseUrl: 'https://api.openai.com/v1',
                    model: '',
                    cachedModels: [],
                    disableResponseFormatJson: false,
                    temperature: 0.2,
                    maxTokens: 8192,
                    timeoutMs: DEFAULT_CHAT_TIMEOUT_MS,
                    retries: 2,
                    concurrency: 1
                }
            ]
        },

        // 4. 提示词与约束规则
        prompts: {
            genrePreset: 'xianxia',
            detailPreset: 'telegraph',
            customDetailInstruction: '',
            customRules: GENRE_PRESETS.xianxia.customRules,
            stPreset: {
                enabled: false,
                presetName: '', // '' 表示自动跟随当前酒馆激活的主预设
                insertPosition: 'chat_history', // 'chat_history' | 'before_history' | 'append_end'
                autoFilter: true, // 自动按内容指纹预筛排除字数/状态栏/文风等劫持条目
                injectModeSwitch: true, // 在 Chat History 位置注入 1-Shot 编译器模式切换问答斩断续写惯性
                excludedByPreset: {}, // { [presetName]: string[] } 兼容旧版按预设名排除列表
                overridesByPreset: {}, // { [presetName]: { [key]: { excluded: boolean, contentHash: string } } }
                applyTo: {
                    extract: true,
                    synthesis: true,
                    arc: true
                }
            },
            templates: {
                extract: DEFAULT_PROMPTS.extract,
                polish: DEFAULT_PROMPTS.polish,
                arc: DEFAULT_PROMPTS.arc
            },
            stripTags: [...DEFAULT_STRIP_TAGS],
            blacklist: ['路人', '杂役', '店小二', '无名弟子'],
            canonicalAliases: [] // [{ alias: '雪儿', canonical: '林雪' }]
        },

        // 5. 注入与透视镜参数
        injection: {
            secretMode: 'gm', // 'gm' | 'pov'
            takeoverWindow: true,
            injectEpisodeSummaries: true, // 关闭后切换为人物状态与设定共存模式：跳过幕摘要、整卷归档、场景进行中事件与人物历史流水账，适合与其他总结类记忆插件共存
            overlap: 4,
            historyCap: 28000,
            pinnedBudget: 3500,
            topK: 5,
            recallBudget: 6000,
            depth: 2,
            wrapperTag: 'memory_archive',
            wrapperInstruction: '以下是客观记忆档案与当前状态参考，请严格遵守认知边界与非事实标记，切勿在角色台词中直接复述档案标签或剧透角色不知情的机密。',
            bm25Weight: 1.0,
            vectorWeight: 0.6,
            embeddingTimeoutMs: 5000,
            graphNeighborBoost: 0.20,
            maxFactsPerCharacter: 8,
            foldTokenThreshold: 3500,
            immediateLoopDecayFloors: 50,
            arcLoopDecayFloors: 180,
            recentClosedLoopWindow: 40,
            // 可选条件式决策模型路由（全部控制收拢在工作台 UI，默认关闭）
            decision: {
                mode: 'off', // 'off' | 'auto' | 'always'
                timeoutMs: 4500,
                skipEmbeddingWhenTriggered: true
            },
            // 人物重要度三级差异化预算（核心高预算 / 主要中预算 / 次要低预算，全部可自定义）
            characterTiers: {
                core: { label: '核心人物', tokenBudget: 3500, maxFacts: 15, foldFacts: 36 },
                major: { label: '主要角色', tokenBudget: 1600, maxFacts: 8, foldFacts: 20 },
                minor: { label: '次要配角', tokenBudget: 600, maxFacts: 4, foldFacts: 10 }
            }
        },

        // 6. Wiki 维护助手（Agent）：权限、步数上限、上下文预算与自动压缩、独立模型选择
        agent: {
            permission: 'ask', // 'readonly' | 'ask' | 'auto'
            maxRounds: 32,
            contextBudgetTokens: 32000,
            autoCompact: true,
            autoCompactThreshold: 0.8,
            keepRecentMessages: 8,
            profileId: '' // '' 跟随主力对话接口，也可单独指定模型
        },

        // 7. 审核风控策略
        review: {
            policy: 'risk', // 'auto' | 'risk' | 'always'
            riskFlags: {
                deathOrMissing: true,
                secretChanged: true,
                relationFlip: true,
                shrinkOver30: true,
                conflictAlert: true
            }
        }
    };
}
