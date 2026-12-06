# ST-WikiCore

面向 **SillyTavern / 手机端 TauriTavern** 超长线角色扮演（RP）的纯前端 LLM Wiki 长期记忆扩展。

零外部后台服务、零命令行构建、预置单线程 C++20 WebAssembly 检索图谱引擎（`vendor/wikicore.wasm`，约 479 KB），装上配好 OpenAI 兼容 API 即可用。

---

## 核心能力

- **写时编译 + 读写分离**：后台每批增量抽取结构化 `Changeset JSON`，由代码精准覆写对应实体小节，前台发送仅做毫秒级只读检索与注入（千页检索 `<1ms`），绝不卡顿主对话。
- **Prompt Cache 保卫战（阶梯式原文窗口）**：同一批次之间原文窗口起点 `windowStart` 钉死不变，仅裁剪传给模型的临时副本，不修改原始聊天记录。
- **防全知与防幻觉代码契约**：
  - 客观事实（`fact`）仅写入在场见证人（`witnesses`）的「已知事实」小节，不在场角色绝不自动获知；
  - 梦境/臆想/谎言/传言（`dream / imagination / lie / rumor`）物理隔离至「非事实记录」；
  - 支持 `GM 伏笔模式`（注入秘密并强警告禁剧透）与 `严格角色 POV 模式`（物理剥离秘密）；
  - 整页或指定小节可一键加锁（`<!-- locked -->`），后台编译绝不改写。
- **安全与版本时光机**：`StagingVault` 影子库双重体检（C++ `wiki_lint` + JS 死人复活/缩水/楼层越界 `rp_lint`），高风险变更拦截进入红绿 Diff 待审队列；支持 `<50ms` 任意节点回滚与标准 Obsidian Vault `.zip` 双向导出导入（导出物理剥离 API Key）。

---

## 一键安装（手机 TauriTavern / 桌面与网页 SillyTavern）

1. 打开 SillyTavern / TauriTavern 顶栏 **扩展（Extensions）** → **安装扩展（Install Extension）**。
2. 粘贴仓库地址并确认安装：
   `https://github.com/Nanoda16/st-wikicore`
3. 刷新页面后，在输入框上方的 **QR 快捷栏** 点击 **`WikiCore`** 按钮即可打开工作台，也可在右侧 **扩展管理界面** 找到 **ST-WikiCore** 折叠项开关总启用状态或打开工作台（绝不占用顶部导航栏位）。

> **本地离线手动安装**：将本仓库整体复制到 `SillyTavern/public/scripts/extensions/third-party/st-wikicore` 后刷新页面即可。

---

## 3 分钟开箱配置

### 第 1 步：配置副模型 API
1. 点击 QR 快捷栏 **`WikiCore`** 按钮（或扩展管理 → `ST-WikiCore` →「配置副模型 API」）打开工作台，切到 **【API 连接】** 页签。
2. 保持默认的 **「自定义 OpenAI 兼容直连」**（也可切换复用酒馆 Connection Profile 或主 API）：
   - 填入 `API Base URL`（自动补全 `/v1`，兼容 DeepSeek、OpenAI、OpenRouter、SiliconFlow、中转网关等）；
   - 填入 `API Key`（独立存于本地 `secrets` 表，导出任何配置或 `.zip` 时物理剥离）；
   - 点击 **「拉取模型列表」** 选择轻量便宜的抽取模型（如 `deepseek-chat` / `gpt-4o-mini` / `gemini-2.5-flash`）；
   - 点击 **「测试连接」** 确认连通延迟与 JSON 有效性后点击 **「保存当前 Profile」**。
3. 如在手机端直连第三方网关遇到跨域 CORS 报错，勾选 **「经酒馆后端代理转发请求」** 即可。

### 第 2 步：新档自动护航
- 开启新聊天（有效楼层 `<= 20` 楼）时，扩展会自动根据角色卡与用户名建立初始记忆库（`canon.md`、`state.md` 与基础人物档案），之后每累积 `单批楼层跨度 + 缓冲楼数`（默认 `20 + 4` 楼）自动在后台增量编译。
- 可随时在 **【提示词与约束】** 页签选择题材预设（奇幻仙侠 / 都市日常 / 悬疑伏笔 / 多阵营群像）并补充本局专属编译纪律。

### 第 3 步：存量长线老档冷启动（如 564 楼存档）
1. 切到存量长线聊天时，扩展不会盲目扣费跑批，顶栏胶囊会提示 **`WikiCore · 待建库 (564楼)`**。
2. 点击打开 **【概览与调度】** → 点击 **「启动存量存档冷启动向导」**：
   - 自动探测聊天中已有的旧版「小白X」总结卡片（可选归档到只读 `raw/legacy_xiaobaix/` 作为冲突核查线索）；
   - 自动预扫高频说话人与候选实体；
   - 确认楼层范围与每批跨度后点击 **「初始化并启动分批断点续跑」**。
3. 跑批过程支持随时暂停、继续、取消与手机屏幕常亮（WakeLock）；即使手机切后台中断，回到前台也会自动从断点续跑。

---

## 开发者本地自测

```powershell
# 1. 运行单线程 wikicore.wasm 引擎与千页性能单测
node tests/engine-wasm.test.mjs

# 2. 运行存储、Mini-VCS、读写分离与防幻觉全量单测
node tests/pipeline.test.mjs
```

独立浏览器 UI 沙盒：在仓库根目录起任意静态 HTTP 服务后访问 `tests/ui-playground.html`。
