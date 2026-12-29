// 页签：使用教程（从浅到深、纯大白话交互式新手指南，含实时状态自检与一键直达对应配置页）

import { resolveDecisionProtocol } from '../config/profile-protocol.js';
import { esc } from './dom-utils.js';

export function createGuideTab(app) {
    let openStage2 = false;
    let openStage3 = false;
    let openStage4 = false;
    let openFaq = false;

    return async function renderGuide(container) {
        const settings = app.settingsStore.get();
        const hasApi = await app.settingsStore.hasConfiguredApi().catch(() => false);
        const head = await app.vcs.getHeadCommit().catch(() => null);
        const compiledThrough = Number(head?.compiledThrough || 0);
        const embEnabled = Boolean(app.embeddingIndex?.isEnabled?.());
        const decMode = settings?.injection?.decision?.mode || 'off';
        const decProfileId = settings?.api?.activeProfiles?.decision || '';
        const decProfile = decProfileId
            ? ((settings.api.profiles || []).find((p) => p.id === decProfileId) || null)
            : null;
        const decProto = decProfile ? resolveDecisionProtocol(decProfile) : '';

        container.innerHTML = '';

        // ==================== 0. 顶部实时进度自检卡 ====================
        const statusSec = document.createElement('section');
        statusSec.className = 'wc-section';
        statusSec.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">当前配置状态速查</h3>
                <span class="wc-tag ${hasApi ? 'wc-tag-ok' : 'wc-tag-warn'}">${hasApi ? '基础已就绪，可直接聊天' : '还差一步：先配好主力接口'}</span>
            </div>
            <div class="wc-guide-status-grid">
                <div class="wc-guide-status-item">
                    <span class="wc-muted" style="font-size:12px;">1. 主力副模型</span>
                    <strong>${hasApi ? '已配置' : '待填写'}</strong>
                    <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="api">${hasApi ? '去查看' : '去配置'}</button>
                </div>
                <div class="wc-guide-status-item">
                    <span class="wc-muted" style="font-size:12px;">2. 记忆库进度</span>
                    <strong>${head ? `已整理到 F${compiledThrough}` : '等待建库'}</strong>
                    <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="runner">去调度页</button>
                </div>
                <div class="wc-guide-status-item">
                    <span class="wc-muted" style="font-size:12px;">3. 外接向量</span>
                    <strong>${embEnabled ? '已启用' : '未启用'}</strong>
                    <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="api">去设置</button>
                </div>
                <div class="wc-guide-status-item">
                    <span class="wc-muted" style="font-size:12px;">4. 决策路由</span>
                    <strong>${decMode === 'off' ? '已关闭' : (decProfile ? `${decProto === 'gemini_decisions' ? 'Decisions' : 'LLM'} · ${decMode === 'auto' ? '按需' : '常开'}` : '未绑模型')}</strong>
                    <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="injection">去切换</button>
                </div>
            </div>
        `;
        container.appendChild(statusSec);

        // ==================== 1. 第一关：三分钟跑起来（默认展开） ====================
        const s1 = document.createElement('section');
        s1.className = 'wc-section';
        s1.innerHTML = `
            <div class="wc-section-head">
                <h3 class="wc-section-title">第一关：三分钟跑起来，零基础必看</h3>
                <span class="wc-tag wc-tag-ok">新手起步</span>
            </div>
            <p class="wc-guide-lead">
                ST-WikiCore 干的事情很简单：你跟主 AI 聊天时，它在后台悄悄把聊过的剧情整理成一本「人物与事件百科」。下次你发消息，它只挑相关的几页递给主 AI，不用把几百楼旧聊天全塞回去，既省钱又不容易玩到后面失忆。
            </p>
            <ol class="wc-guide-steps">
                <li>
                    <strong>第一步，填一个副模型接口。</strong>
                    点顶栏「接口连接」，在最上面的「主力副模型接口」里填好接口地址、API Key 和模型 ID。日常整理记忆不需要最贵的旗舰模型，选便宜、速度快、听话的对话模型就很合适，比如 DeepSeek、Gemini Flash 或其他 OpenAI 兼容快模型。填完点「测试直连」，成功后选择「保存并用于抽取和画像归档」。只想备用时点「仅保存」。使用其他题材时，可在「提示约束」先选择适合的记录规矩。
                </li>
                <li>
                    <strong>第二步，直接回去正常聊天。</strong>
                    刚开的全新聊天只要楼层数在自动建库阈值内，默认 20 楼以内，插件会自动帮你无感建好空白记忆库，默认新增 14 楼时自动整理前 10 楼，保留最近 4 楼作为缓冲。如果是已经超过阈值的存量老存档，插件不会擅自跑批扣费，打开顶栏「概览调度」，按提示走冷启动向导分批补录就行。
                </li>
                <li>
                    <strong>第三步，确认记忆已经开始工作。</strong>
                    发消息时看输入框上方，会出现一个小进度条告诉你检索花了多少毫秒。平时点进「百科词条」就能看到自动长出来的人物卡、地点和剧情摘要；想知道下一句话会给主 AI 喂什么记忆，点「注入透视」随便输一句台词点「模拟检索」就能一眼看清。
                </li>
            </ol>
            <div class="wc-row">
                <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" data-goto-tab="api">去「接口连接」填主力接口</button>
                <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="runner">去「概览调度」看进度</button>
                <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="wiki">去「百科词条」翻档案</button>
            </div>
        `;
        container.appendChild(s1);

        // ==================== 2. 第二关：日常怎么维护记忆最顺手 ====================
        const s2 = document.createElement('section');
        s2.className = 'wc-section';
        s2.innerHTML = `
            <details class="wc-disclosure" id="wc-guide-s2" ${openStage2 ? 'open' : ''}>
                <summary>
                    <span>第二关：日常养档与排雷，怎么管词条不翻车</span>
                    <span class="wc-tag" style="margin-left:auto;">日常使用</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-guide-cards">
                        <div class="wc-guide-card">
                            <strong>AI 写错了设定或关系，改完怕被覆盖</strong>
                            <p>在「百科词条」里点开对应人物直接修改。改完如果不希望以后后台总结动它，点一下该小节右上角的「锁定小节」，或者锁定整页。只要上了锁，任何自动合并都会绕开它。</p>
                        </div>
                        <div class="wc-guide-card">
                            <strong>同一个角色前期叫化名，裂成了两页</strong>
                            <p>比如前期叫「黑衣神秘人」，后期知道真名叫「沈青」。点开「黑衣神秘人」那一页，拉到底部点「合并至其他词条」填上「沈青」，两页的事实、归档和别名会自动合二为一，全库双链也会一起修好。</p>
                        </div>
                        <div class="wc-guide-card">
                            <strong>办完或翻篇的旧约定，AI 老爱翻旧账</strong>
                            <p>新版本已经给约定建了统一台账，后台每批会自动复核，长期没人提的日常小约定超过 50 楼也会自动退出每轮主动提醒。如果你发现老档里有残留，去「百科词条」点开那条约定，点「标记已兑现」或「标为已作废」立刻清净；特别重要的主线伏笔可以点「置顶」让它永不休眠。</p>
                        </div>
                        <div class="wc-guide-card">
                            <strong>后悔剧情删楼重演，或者开了酒馆分支</strong>
                            <p>插件每次总结都会记住楼层指纹。你删掉已总结的旧楼或切到平行分支时，会弹窗问你要不要对齐：有旧备份就几毫秒原样退回分叉前，就算旧备份全删光了，也能按楼层号把删掉的剧情精准摘除，防止平行世界串味。</p>
                        </div>
                        <div class="wc-guide-card">
                            <strong>玩了几百楼想做一次大扫除</strong>
                            <p>去「待审回滚」点「全库体检」，能找出断链、关系冲突或过时状态，勾选后点「交给维护助手核查」，维护助手会分页核查全部所选问题。明确核实无需修改的项目会在下次体检单列（相关依据变化时恢复待核查），未完成可接着继续；在「维护助手」顶部可以看到当前上下文占比、一键压缩上下文，也能点「助手设置」把单轮工具步数调大到 32/64/100 步或单独换更聪明的模型。每满 8 幕可以在「概览调度」点一次「结卷归档」，顺便把翻篇的旧待办一起扫干净。</p>
                        </div>
                    </div>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="wiki">去「百科词条」</button>
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="review">去「待审回滚」与体检</button>
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="agent">去「维护助手」</button>
                    </div>
                </div>
            </details>
        `;
        s2.querySelector('#wc-guide-s2').addEventListener('toggle', (e) => { openStage2 = e.target.open; });
        container.appendChild(s2);

        // ==================== 3. 第三关：按自己的风格逐步自定义 ====================
        const s3 = document.createElement('section');
        s3.className = 'wc-section';
        s3.innerHTML = `
            <details class="wc-disclosure" id="wc-guide-s3" ${openStage3 ? 'open' : ''}>
                <summary>
                    <span>第三关：按喜好自定义，详略、防拒答、预算与视角</span>
                    <span class="wc-tag" style="margin-left:auto;">个性调教</span>
                </summary>
                <div class="wc-disclosure-body">
                    <ol class="wc-guide-steps">
                        <li>
                            <strong>控制记忆写多细。</strong>
                            在「提示约束」首屏直接选档位：想最省钱选「精简速记」，大多数长线推荐「均衡叙事」，特别在意台词原话和细腻互动选「完整还原」，也可以点「自定义」自己写字数和重点。下面选好对应的题材预设点「一键填充」，副模型就知道该重点盯修为、好感还是不在场证明。
                        </li>
                        <li>
                            <strong>副模型老拒答怎么办。</strong>
                            展开「提示约束」里的「酒馆主预设适配」并勾选开启，就能借用你酒馆主预设里的破限基调。插件默认会自动帮你把主预设里的字数下限、状态栏、五感文风这些捣乱条目屏蔽掉，并插入防续写切换指令，不用再自己一条条摸黑取消勾选。
                        </li>
                        <li>
                            <strong>回忆太长被截断，或者想省 token。</strong>
                            去「注入透视」首屏点一键档位即可：预算紧选「省 token」，500 楼以上长线选「长线细节」，不在乎额度直接点「高预算拉满」。想单独改某项数字或修改旧约定自动休眠的楼数，展开下方「高级：上下文预算、人物分级与待办休眠跨度」就能随便填，没有硬上限锁。
                        </li>
                        <li>
                            <strong>不想让角色偷看上帝视角秘密。</strong>
                            在「注入透视」里把视角切到「严格 POV 模式」。开启后，其他角色的「秘密」小节、非在场私人认知以及没有公开对白的旧楼内心戏都会被物理拦截，连外接向量也不会把秘密发出去，彻底防止穿帮剧透。
                        </li>
                        <li>
                            <strong>精准考据几百楼前的原话。</strong>
                            你直接在聊天里问「第 312 楼她原话怎么说的」，或者追问某个暗号、口令、金额，插件会自动去本地原文存档里只捞那一楼的 200 字核心对白，剥掉状态栏并套上「严禁模仿旧文风」的提示递给主 AI。去「注入透视」还能看到具体捞了哪一楼。
                        </li>
                    </ol>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="prompts">去「提示约束」</button>
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="injection">去「注入透视」</button>
                    </div>
                </div>
            </details>
        `;
        s3.querySelector('#wc-guide-s3').addEventListener('toggle', (e) => { openStage3 = e.target.open; });
        container.appendChild(s3);

        // ==================== 4. 第四关：进阶增强效果（外接向量与决策路由） ====================
        const s4 = document.createElement('section');
        s4.className = 'wc-section';
        s4.innerHTML = `
            <details class="wc-disclosure" id="wc-guide-s4" ${openStage4 ? 'open' : ''}>
                <summary>
                    <span>第四关：进阶增强，外接向量与决策模型怎么配最值</span>
                    <span class="wc-tag" style="margin-left:auto;">效果拉满</span>
                </summary>
                <div class="wc-disclosure-body">
                    <p class="wc-guide-lead">
                        平时只用自带的本地引擎就已经很快很稳，它能在不到 1 毫秒内按人名、别名和关键词找到词条。如果你想连「换了个说法」和「打哑谜不点名」也能精准捞回来，可以按需打开下面两样增强，都可以随时开关，断网超时会自动退回本地绝不卡发送。
                    </p>
                    <div class="wc-guide-cards">
                        <div class="wc-guide-card">
                            <strong>增强 1：外接向量模型，专治「换了说法、字面没重上」</strong>
                            <p>比如词条写的是「玄冰窟寒风刺骨」，你聊天时说「当年那个冻死人的山洞」，本地关键词容易漏，外接向量能靠语义意思捞回来。单轮只多约 0.1~0.2 秒等待，性价比最高。</p>
                            <p><strong>零成本白嫖攻略（硅基流动免费层）：</strong>打开硅基流动官网 <span class="wc-mono">https://cloud.siliconflow.cn</span> 注册登录，在左侧「API 密钥」新建一个 Key，<strong>账号 0 余额也能免费用且不会欠费</strong>。回来进「接口连接」展开「外接向量模型」点「新建向量接口」，直接照抄：</p>
                            <p>· 接口地址：<span class="wc-mono">https://api.siliconflow.cn/v1</span><br />· 免费首选模型：<span class="wc-mono">BAAI/bge-m3</span>，支持 8192 长上下文、1024 维，几百楼长档 3~4 秒全库建完，不挑词条长短。<br />· 避坑提示：别选 <span class="wc-mono">BAAI/bge-large-zh-v1.5</span>，它只有 512 token 窗口，长词条容易超长报错。</p>
                            <p>填好 Key 保存并点「测试连接」，通过后点一次「同步向量索引」把已有词条算完即可。词条没改过永远不重算，以后每发一句只算你那一句提问。</p>
                        </div>
                        <div class="wc-guide-card">
                            <strong>增强 2：前台决策路由模型，专治「上次你答应我的那个东西」</strong>
                            <p>当你不点名、只用代词和暗喻翻旧账时，向量模型也猜不出「那个」是谁，这时就轮到决策模型结合最近两楼上下文来推理。现在支持两种玩法：</p>
                            <p><strong>玩法 A · 普通轻量对话 LLM：</strong>在「接口连接」展开「前台决策路由模型」，选「普通对话 LLM」，推荐绑定速度快、理解稳的轻量模型，例如 <span class="wc-mono">gemini-3.5-flash-lite</span> 或 <span class="wc-mono">deepseek-chat</span>。它会直接锁定词条并把暗喻改写成关键词回喂本地引擎再搜一遍。避坑提示：别选 7B/9B 极小模型，也别选默认带长思考链的 <span class="wc-mono">gemini-3.5-flash</span>。</p>
                            <p><strong>玩法 B · 专化决策接口（支持 OpenRouter 免费模型与 Google）：</strong>切到「专化决策接口」，推荐直接点「OpenRouter 免费决策」预设，填入你的 OpenRouter Key 后点「拉取决策模型」，就能抓出免费专化模型：追求极限准确首选 <span class="wc-mono">perplexity/pplx-decider-v1.3:free</span>，实测极隐晦回忆也能稳中，约 2~3 秒；追求极速选 <span class="wc-mono">perplexity/pplx-decider-flash-v1.3:free</span>，120 实体并行约 0.6 秒；也同样支持 Google AI Studio 的 <span class="wc-mono">gemini-decision-1</span> 与自建 OpenJev 端点。0 输出 token、绝不报 JSON 格式错。</p>
                            <p><strong>怎么开启最省心：</strong>绑好模型后去「注入透视」把决策路由切到「智能按需」。日常绝大多数正常聊天都会零延迟跳过，只有出现隐晦回忆追问时才请它出马；同一句话连刷重抽直接复用缓存，不重复等也不多花钱。</p>
                        </div>
                    </div>
                    <div class="wc-row">
                        <button type="button" class="wc-btn wc-btn-primary wc-btn-sm" data-goto-tab="api">去「接口连接」配向量或决策模型</button>
                        <button type="button" class="wc-btn wc-btn-sm" data-goto-tab="injection">去「注入透视」开智能按需</button>
                    </div>
                </div>
            </details>
        `;
        s4.querySelector('#wc-guide-s4').addEventListener('toggle', (e) => { openStage4 = e.target.open; });
        container.appendChild(s4);

        // ==================== 5. 常见问题速查 ====================
        const faqSec = document.createElement('section');
        faqSec.className = 'wc-section';
        faqSec.innerHTML = `
            <details class="wc-disclosure" id="wc-guide-faq" ${openFaq ? 'open' : ''}>
                <summary>
                    <span>常见问题速查</span>
                    <span class="wc-tag" style="margin-left:auto;">9 条排障</span>
                </summary>
                <div class="wc-disclosure-body">
                    <div class="wc-guide-faq-list">
                        <div><strong>1. 手机上测试接口老报跨域或连接失败怎么办？</strong><br /><span class="wc-muted">去「接口连接」展开底部「全局连接方式、任务分工与配置备份」，勾上「经酒馆后端 /proxy 转发请求」再试；如果用的是自定义兼容接口，确认地址填到 /v1 即可。</span></div>
                        <div><strong>2. 自动隐藏旧楼层会不会把我的聊天记录删掉？</strong><br /><span class="wc-muted">完全不会。它只是调用酒馆自带的 /hide 折叠已整理的旧楼层，减少主模型上下文压力。去「概览调度」点一键恢复，或者在时光机回滚时，被本插件隐藏的楼层都会自动重新显示。</span></div>
                        <div><strong>3. 副模型老报错或者提示 JSON 截断怎么办？</strong><br /><span class="wc-muted">先把「概览调度」里的单批跨度调小到 5–10 楼，并确认接口高级设置里 Max Tokens 至少在 4096 以上。新版本遇拒答或截断也会自动回退纯净框架、并把一批对半拆成两小批重试，绝不跳楼漏编。</span></div>
                        <div><strong>4. 同时开外接向量和决策模型，会不会卡发送或触发接口 429 限流？</strong><br /><span class="wc-muted">不会。外接向量默认 5 秒、决策模型默认 4.5 秒没回就会自动取消并放行本地结果；而且默认勾选了「本轮触发决策时跳过前台向量请求」，避免一秒内连打两次接口撞上限流。</span></div>
                        <div><strong>5. 怎么防止清浏览器缓存把几百楼攒出来的记忆弄丢？</strong><br /><span class="wc-muted">在「待审回滚」的备份与恢复区随时可以一键导出完整备份压缩包，连原文和词条一起打包带走。若工作台顶栏出现「临时内存」警告，或长档重开进入加载保护，请先导出备份，不要直接清站点数据或新建空库覆盖。</span></div>
                        <div><strong>6. 双马尾、小猫等扩展调用计数为 0，或网关报不认识 response_format 怎么办？</strong><br /><span class="wc-muted">先打开「概览调度」确认是否真的到了编译阈值、任务是否已经发出，以及它绑定的是哪一个对话接口。第三方统计属于另一层，计数为 0 不能直接证明 WikiCore 没有发请求。若某网关不认强制 JSON 参数，去「接口连接」选中实际干活的那个接口，在主卡直接勾选「关闭强制 response_format: json_object」并点击「保存」。关闭只是不再发送该字段，插件仍通过提示词与 <code>&lt;wikicore_json&gt;</code> 约定让模型返回 JSON。若第三方扩展启用了来源白名单，也请在该扩展内检查允许范围。排查时展开「接口连接 → 最近请求诊断」，点「一键复制脱敏诊断」，里面只有最近 5 次调用的状态码、耗时、预设条目数和 finish_reason，不含 API Key 和聊天正文。</span></div>
                        <div><strong>7. 换设备使用 TauriTavern 时，怎么把 Wiki 记忆完整搬过去？</strong><br /><span class="wc-muted">TT 同步聊天记录不等于同步该设备上的 Wiki 记忆库。请先在原设备进入「待审回滚 → 版本时光机与备份互通」，点击「导出完整备份 (.zip)」并私下传到新设备。这个包里包含原始楼层记录，不要公开分享。到新设备后，先备份目标聊天已有的 Wiki，再在同页点击「导入百科 / 备份 (.zip)」，仔细核对变更预览和编译进度后再确认。「仅导出 Wiki」和「导出脱敏配置」都不是完整迁移。</span></div>
                        <div><strong>8. 从 GitHub 安装超时，以及桌面版 TT 便携版该放哪个目录？</strong><br /><span class="wc-muted">安装链接请填仓库根地址 <span class="wc-mono">https://github.com/Nanoda16/st-wikicore</span>。若报错里出现 <span class="wc-mono">/info/refs</span> 超时，意思是运行酒馆安装器的一端没有及时连上 GitHub，先检查那一端的网络、代理设置，再看看安装其他扩展是不是同样超时，不要凭一条超时就断定仓库坏了。原版桌面 TT 2.5.1 便携版加载扩展的目录是 <span class="wc-mono">app/data/default-user/extensions/st-wikicore/</span>，手动拷贝时不要再多套一层 <span class="wc-mono">third-party</span>。</span></div>
                        <div><strong>9. 隐藏楼层、原文窗口、Wiki 召回预算各管什么，感觉 AI “失忆”怎么排查？</strong><br /><span class="wc-muted">自动隐藏只负责折叠酒馆历史界面里的旧楼层，不会删除 Wiki；原文窗口决定这一轮真正发给主模型的聊天正文保留多少楼；Wiki 召回预算是另一项独立额度，只限制能塞进多少百科词条。觉得 AI 忘记剧情时，不要同时把原文窗口和 Wiki 预算都压到最低。先打开「注入透视」点一次「模拟检索」或查看最近一次注入明细，确认原文窗口是不是太窄、目标词条有没有命中或被截断，再分别放宽对应额度。</span></div>
                    </div>
                </div>
            </details>
        `;
        faqSec.querySelector('#wc-guide-faq').addEventListener('toggle', (e) => { openFaq = e.target.open; });
        container.appendChild(faqSec);

        // 统一绑定页签直达按钮
        container.querySelectorAll('[data-goto-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.gotoTab;
                if (target && typeof app.workspace?.selectTab === 'function') {
                    app.workspace.selectTab(target, { focus: false });
                }
            });
        });
    };
}
