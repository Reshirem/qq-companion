# qq-companion Agent 开发公约

本项目是面向单人自用 Windows 桌面的精简版数字角色运行时，以本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接，支持 `grok-4.6` / `grok-4.7` 官方订阅与自定义中转）为主引擎，目标是用旗舰模型原生能力做减法、回归数字角色初衷。完整规划见 [docs/PLAN.md](docs/PLAN.md)。

## 一、技术栈（锁定）

- **后端**：Node 24 原生 TypeScript（直接 `node src/app.ts` 零打包运行，`npm run typecheck` 做 `tsc --noEmit` 静态校验）。
- **存储与留底**：Node 24 内置 `node:sqlite`（`state/companion.sqlite`，含 `eval_turns` 留底表并支持导出 JSONL）+ `config.json` + 原子写 `state/runtime.json`。
- **前端**：零构建本地响应式组件（`preact` + `htm` 静态直出，纯离线无 CDN）+ SSE 实时推流，追求直观与可操作性。
- **主运行时**：`grok agent stdio` ACP（通过 `_meta.systemPromptOverride` 覆盖系统提示词，通过隔离 `--plugin-dir` 挂受信任 MCP 与只读守卫）。

## 二、四条防堆积硬护栏（必须遵守）

1. **提示词预算与 3 次复现门槛**
   - [prompts/core.md](prompts/core.md) 硬上限 **≤ 5 KB（约 2,000 字）**；新增条款必须先精简或合并旧条款。
   - 遇到模型单次偶发失误、答偏或怪口癖：**只准在 `eval_turns` 留底里标注解读，禁止当场加提示词补丁或拦截代码**；同一类问题在留底里反复出现 **≥ 3 次** 才允许动手改，且优先正向表述（避免白熊效应禁词表）。
2. **测试按模块 1:1 封顶**
   - `test/` 严格按核心模块建文件（如 `acp.test.ts`、`eval-store.test.ts`、`outbound-guard.test.ts`、`decision-gate.test.ts`），**禁止每修一个 bug 或加一个小功能就新建 `test-xxx.ts`**。
   - 只测「外部输入 → 输出」核心契约；**禁止**正则扫 HTML、正则扫源码关键字、重度 Mock 私有函数。删除模块时同步删除对应测试。
3. **按职责正常分模块**
   - 不设单文件行数红线，按职责自然拆分模块即可。
   - 入口 [src/app.ts](src/app.ts) 保持纯组装，不写具体业务逻辑或 HTTP 路由处理函数。
   - 前端按工作区拆独立模块（如 `chat.js` / `eval.js` / `runtime.js`），不把所有面板塞进同一个巨型脚本。
4. **反加料与一票否决**
   - 加任何新机制前先回答：`grok-4.7` 或 `grok` CLI 原生能不能直接做到？能做到就不写代码，只在 [docs/PLAN.md](docs/PLAN.md) 的观察登记表里记录。
   - 个人项目迭代不背历史兼容分支，淘汰字段与废弃代码直接清理。

## 三、安全基线（只守 5 条真底线，不过度防御）

1. 控制台仅绑定 `127.0.0.1`，强制校验单个本地 `consoleToken` 与 `Host`/`Origin`（防浏览器 CSRF）。
2. QQ 唤醒提示词只送元数据，不把群聊/私聊正文塞入系统唤醒脉冲。
3. 出站 QQ 文本执行精确已知密钥 / PEM 私钥检查与纯文本（无 Markdown / `\uFFFD`）校验。
4. 主会话默认工作在隔离目录并禁用写文件与终端命令，防止改坏正在运行的自身源码。
5. `config.json`、`state/` 始终留在 `.gitignore`，严禁把凭据、QQ 号或私聊记录提交进 Git。

明文不引入：双 token 权限矩阵、企业级多租户 SSRF 引擎、静态源码正则安检套件。

## 四、离线验证

每次改动后执行：
- `npm run typecheck`（`tsc --noEmit`）
- `npm test`（`node --test test/*.test.ts`）

`npm run smoke:acp` 会调用本机真实的 `grok` CLI 并消耗极少量订阅额度，仅在需要真机验证或用户明确要求时运行。

## 五、设计共识与明确反模式（提方案前先自检）

- **不引入静态 bot 名单 / 屏蔽表**：现代群聊中 LLM bot（含半自动个人号）无法人工盯防；防互顶/无营养复读必须从**身份无关的互动阻尼**（区分「唤入对话」与「连续续聊」、允许沉默收尾）入手，同时避免用“连回 N 轮强制硬静音”误杀正在正常交流的真人。
- **保持群聊引用回复默认 `autoAtReply = true`**：活跃群聊中群友依赖 QQ 回复自带 `@` 提醒定位消息，且监听 `reply` 的 bot 即使不带 `@` 照样会被唤醒；[prompts/core.md](prompts/core.md) 限制的是「主动 `@`」，不是引用回复附带的提醒，勿以关掉默认 `@` 当作防循环手段。
- **保留极短第一人称内心独白收尾**：处理 QQ 提醒后输出短独白是为了规避 `grok-4.6` 空回复触发 CLI 15 次 `empty_response` 重试；“已读不回 / 自然收住”的正确方式是**不调发送工具、仅留一句控制台独白**。
- **正确解读 `eval_turns` 统计口径**：`input_tokens` 是**单回合内多次模型调用的累计值**（例如读历史 + 发消息 + 独白 = 3 次调用之和），不是单次上下文窗口大小；`cost_usd_ticks` 除以 `1e10` 折算为美元。
- **开改前先核对观察登记表**：先查 [docs/PLAN.md](docs/PLAN.md) 第四节（如 `passiveFollowupStreak` 等历史取舍）与真实留底，不重复提出已废弃或与现有机制冲突的方案。

## 六、核心模块易错不变量（长会话防忘）

- **Grok ACP 运行时（`src/runtime/grok-acp.ts`、`src/runtime/plugin-bundle.ts`）**
  - 热切换模型**不要**直接调 `session/set_model`（Grok CLI 1.0.100 会重建并丢弃 `systemPromptOverride`）；必须写 `GROK_CONFIG.models.default` 并通过 `syncSessionSummaryModel` 同步 `~/.grok/sessions/.../summary.json` 后冷恢复同一 `sessionId`；仅 `reasoning_effort` 走 `session/set_config_option`。
  - 主会话动态接入 `llmProviders`（如 `opencode-go`）：Grok CLI 1.0.106 仅从用户级 `~/.grok/config.toml` 加载 `[model.*]`，不支持通过 `GROK_CONFIG` 注入；`syncManagedGrokModelConfig()` 以围栏注释原子写入/移除 `[model."<providerId>--<modelId>"]`（统一 `api_backend = "chat_completions"` 规避 Go 端 `/v1/responses` 缺 `cached_tokens` 报错，OpenCode 预设原生写 `extra_headers."x-opencode-session"` 免本地代理）；切换失败时通过 `restoreManagedGrokConfig()` 回滚并尝试恢复旧模型。托管块 `reasoning_efforts` 按供应商 `/models` 的 `capabilities.reasoning.effort` 原样声明（Grok CLI 会话只接受自己菜单里的挡位，实测 Ember 的 `minimal`/`max` 声明后启动参数与 `set_config_option` 均透传上线缆 `reasoning_effort`；启动同步未取到元数据时保留上次声明）；原生 Grok 模型仍只用其自带菜单，服务端对越界挡位钳制。
  - `compact()` 不走 ACP 的 `/compact <arg>`（CLI 会忽略参数并强制英文编程模板），而是让热会话无工具输出中文「近期接续摘要」，写入 `pendingCarryover` 后重开新会话。
  - 进程级 `GROK_CONFIG` overlay 关闭了依赖官方订阅的内置工具及 `compaction.pruning`（防 CLI 默认硬清空早先的 `qq_get_conversation_history` 工具结果）。
  - `readOnlyGuard: true` 实际挂载的是「限写 `state/grok-workspace/` + 禁终端与内置 `scheduler_*`」的 `PreToolUse` hook，并非严格只读；关闭时会删除整个 `hooks/` 目录。
- **QQ 通道与消息契约（`src/qq/`）**
  - 本机登录 QQ 仅属于角色本人，`ownerQQ` 是号主的另一个 QQ；`isSelf=true` 且非角色发出属于号主看错窗口误发。
  - 引用严格隔离 `id:` 与 `seq:`；QQ `messageId` 必须保持字符串（可能为负数有符号 64 位整数），`@<bufferId>` 后缀仅对 `seq:` 合法。
  - `classifyIncomingWake` 中 `atMention` 优先级高于 `reply`：若对方引用回复同时附带 QQ 默认 `@`，`directWakeReason` 会是 `atMention` 而非 `reply`。
  - 未传锚点且 `count < 20` 时，`qq_get_conversation_history` 在 15 分钟窗口内会按 `seenInContextIds`（上限 120）增量裁剪（仅留 1 条重叠 + 未读）；`people` 字典在 30 分钟内按摘要去重（`announcedPeopleDigests`）。两者在 `runtime` 发出 `context_reset` 时自动清空。
  - 提醒状态存独立元数据库 `state/ntqq-reminders-<account>.sqlite`（严禁落聊天正文/附件）；多气泡发送前会先全量校验（引用、单泡 `@` ≤ 3 且禁 `@all`、`outbound-guard` 检查精确密钥 `len ≥ 12` / PEM / `\uFFFD` / `` ``` `` / `[text](url)` / `**bold**`）。
- **注意调度与决策门控（`src/scheduler/`、`src/runtime/llm-providers.ts`）**
  - `P1`（私聊 / `@` / `reply` / 角色名 / 关键词 / 戳一戳）直通主模型，完全绕过防抖与 `decision-gate`；`P2` 走热群防抖（`hotWindowMs`，同一段内 `hotRearmMs` 才再问一次）；`P3` 按 `coldQuietMs` 或 `coldMessageThreshold` 先到先问，问完两者都清零，热窗口内不计数。
  - `DecisionGate` 主路径经 `chat-gate.ts` 调 OpenAI 兼容聊天补全（默认 `muse-ember-1.1`，固定 `reasoning_effort: "minimal"`、`max_tokens: 256`、不送图），动作直接生效不看 `ignoreConfidence`；仅主路径失败时回落 `callSystemOneDecision`（默认 `jev-1.14`），消费 `answers.action.{choice,confidence}` 且 `ignore` 仅在 `confidence >= ignoreConfidence` 时拦截，图片只送备用且 `jev-` 不送图。
  - 门控输入会将发言人匿名化为 `群友1..N`，默认仅截最近 `contextMessages`（10）条且总长上限 `2200` 字符（多话题并行热群容易挤掉早先来回）；角色卡采用双文件约定 `roles/<名>.md`（SFW 基础卡，前台 / 后台任务 / 门卫共用）+ 可选 `roles/<名>.ext.md`（**仅前台主会话加载**，留空视作 `hasExtended: false`）。`DecisionGate` 受 `useBaseRoleCard`（默认 `true`）控制直读基础卡（上限 `3000` 字，含于 `testConnectivity()`）+ 可选 `roleWakeHint`（≤ `600` 字），不维护单独提炼缓存。
- **后台任务（原 WebUI「自主生活」）、`agy` 开发与 MCP 边界（`src/life/`、`src/dev/`、`src/*/mcp-server.ts`）**
  - WebUI 展示文案已改为「后台任务」（子页「定时与独处」/「开发协作 (agy)」），内部目录/路由/配置与 `self_schedule_*` 保持不变。
  - 5 个 stdio MCP 均为无状态本机 HTTP 代理（调用 `127.0.0.1:<port>/api/*`）；仅 `src/dev/mcp-server.ts` 支持 `Content-Length` / NDJSON 自动识别与 `QQ_COMPANION_TOKEN`，其余 4 个仅 NDJSON。
  - 前台固定挂载 `qq` / `memory` / `web` / `life(foreground)`，绝不直挂 `dev`；开发任务统一经 `self_schedule_create(kind="solo", inMinutes=0)` 委派给 `SoloLifeRunner`（即便 `autonomy.enabled = false`，60s 轮询仍会拉起到期 `solo` 任务与已勾选的每日固定任务）。
  - `SoloLifeRunner` 常规独处使用独立 `state/grok-solo-plugin`、永不挂 `qq`、仅加载基础角色卡（`includeExtended: false`）；`allowAgy` 由 `POST /api/life/intents` 按当前回合号主授权在服务端写死，非号主派单不挂 `dev` MCP 且强制 `readOnlyGuard: true`。
  - 两个可勾选每日固定任务（`memory_consolidate` 默认 `04:00`、`prompt_optimize` 默认 `05:00`，默认关闭）共享 `SoloLifeRunner` 串行互斥与 `cancel()`，各自独立选渠道/模型（`providerId=""` 走 Grok ACP 并强制 `guardMode: 'no_tools'` + 空 `mcpServers: {}`，忽略 `readOnlyGuard: false` 与 `dev.enabled`；非空走已配置 OpenAI 兼容 `llmProviders` 且写入 `eval_turns`）。
  - `memory_consolidate` 直接只读 `nt_msg.db` 的 `range` 查询与 `eval_turns`（零重复聊天正文表、无已读标记表），`useGroupWhitelist` 默认 `false`（整理全部 QQ 通道允许的群，勾选后仅整理白名单群；允许私聊与 `self.md` 始终整理），覆写前自动备份至 `state/memory-backups/<YYYYMMDD-HHmmss>/`。`prompt_optimize` 自动应用并支持一键回滚，写入前统一 `snapshotPromptBundle()` 至 `state/prompt-backups/<角色名>-<YYYYMMDD-HHmmss>/`（必含 `core.md`）；两类备份均**仅存磁盘、严禁在 WebUI 接口或界面暴露 `backupPath` / 目录列表**。
  - `POST /api/dev/jobs` 命中软配额提醒时**刻意返回 HTTP `200`**（`started: false, belowThreshold: true`）以向 MCP 返回结构化 JSON，不要改成 4xx。
- **存储与控制台接口（`src/web/server.ts`、`src/memory/`）**
  - `GET /api/status` 仅脱敏 `providers` / `webSearch`，其余配置段原样下发（`memory` 仅保留 `{ enabled }`），新增明文凭据时必须同步过滤。
  - `EvalStore`、`LifeStore`、`DevJobStore` 与 `MemoryStore`（派生 `memory_docs` + FTS5 `trigram` 索引，1～2 字回退转义 `LIKE`）共享 `state/companion.sqlite`（WAL；注意 `EvalStore` 与 `ntqq-reminders` 未设 `busy_timeout`）。长期记忆真源为 `state/memory/` 纯 Markdown（`self.md`、`scopes/{group,private}-<id>.md`、`people/<userId>.md`〔支持可选 `---` frontmatter：`name` / `aliases` / `relation` / `userIds`〕、`diary/YYYY-MM.md`），MCP 提供 4 个无 UUID 工具（`memory_index` / `memory_read` / `memory_search` / `memory_note`），按来源作用域严格隔离；`QQChannel.getHistory()` 在 30 分钟 TTL 内附带纯元数据 `memoryHint` 与基于 `memory/people/*.md` 派生的轻量 `people` 字典（`context_reset` 清空）。

## 七、功能变更决策记录（防失忆、防擅改）

### 维护与冲突红线（必须遵守）

1. **禁止静默推翻已有决定**：提方案或改代码前，凡与第五节「设计共识」或下表「决策记录」存在冲突（包括试图删掉、绕开、回退或改写某个刻意保留的行为），**必须先向用户明示**：引用对应记录的日期/主题、简述当初这样定的原因、说明新改动会带来什么取舍，**等用户明确同意后再动手**。
2. **有取舍的改动同步记账**：凡是因用户想法、真实留底问题、体验权衡或明确否决某替代方案而**新增/调整/刻意不做**功能时，在改完后顺手追加 1 行到下表（纯 typo、无行为变化的内部整理、无取舍的一次性 bugfix 不记，避免流水账）。
3. **改旧决定时原地更新**：经用户同意推翻或演进旧决定后，**原地更新或替换原条目**并注明替代原因，不在表里同时留两条互相打架的现行结论。
4. **隐私与体积上限**：本文件提交进 Git，**严禁**出现 QQ 号、群号、昵称、私聊正文或凭据。AGY 单文件常驻规则硬上限为 **24 KB**，本文件软上限控制在 **≤ 18 KB**；接近上限时把早年详细背景归档到 `docs/DECISIONS.md`，此处仅保留一行生效结论与索引。

### 决策表

| 日期 | 主题 / 位置 | 现行决定（含刻意不做） | 当时原因 / 后续升级条件 |
| --- | --- | --- | --- |
| 2026-12-10 | 群聊连续引用防互顶（`src/qq/channel.ts`、`src/scheduler/attention.ts`） | 透传 `replyTargetIsSelf`，按 `(groupKey, userId)` 仅在 `lastAiReplyAt` 推进后统计热窗口内 `exchangeStreak`（`≥ 2` 时附纯元数据轮次提示）；群聊引用型 `P1` 改用允许「不调发送工具、仅留一句内心独白收住」的尾注；合并同群待发非引用直唤（如独立 `@`）时保留原直唤尾注。刻意不做：不加静态 bot 名单、不关默认 `autoAtReply`、不硬静音、暂不降级走 `decision-gate`。 | 留底出现与群内其它 bot 双线引用互顶：模型思考里已判该停，但被原 `P1` 单向“自然回应”尾注拽着硬发收尾复读；增量历史裁剪掩盖了连续轮次，且 `atMention` 优先级高于 `reply` 会遮住带默认 `@` 的引用。若实测仍有第 3 轮起续球，再叠加 `exchangeStreak ≥ 3` 退回 `hot` 门控并向门控透传轮次与收尾判据。 |
| 2026-12-10 | 过期冷群门控丢弃（`src/scheduler/attention.ts`） | `evaluatePassive()` 执行 `cold` 评估前复核 `lastAiReplyAt`，若已落入 `hotWindowMs` 则直接返回。 | `deferredWhileBusy` 缓存入队时的 `mode: 'cold'`，实测群刚回复几秒后仍会白跑一次过期冷群门控评估。 |
| 2026-12-10 | 双文件角色卡与门卫直读（`src/config.ts`、`src/scheduler/decision-gate.ts`） | 角色卡拆为 `roles/<名>.md`（SFW 基础卡）+ 可选 `roles/<名>.ext.md`（仅前台主会话加载）；移除手动画像提炼链路，门卫按 `useBaseRoleCard`（默认 `true`）直读基础卡（≤ `3000` 字）+ `roleWakeHint`。 | 隔离扩展/敏感设定后，基础卡本身已精简干净，直读零额外 LLM 额度与缓存漂移。 |
| 2026-12-10 | 零冗余 Markdown 长期记忆（`src/memory/store.ts`、`scripts/ntqq_reader_service.py`） | 移除 `A_Memorix`，改用 `state/memory/` 纯 Markdown 活页纸 + SQLite FTS5 `trigram` 派生索引与 4 个无 UUID MCP 工具；聊天原文只读直查 `nt_msg.db`（`range` 查询）与 `eval_turns`。刻意不做：不建重复消息正文表、不建 `qq_read_marks` 已读表（以原生 `isSelf` 区分）。 | 消除双进程依赖、UUID 维护负担与本地重复存储；旧 `state/a-memorix/` 留盘备份、数据已只读迁出。 |
| 2026-12-10 | 极简 `core.md` 基线与后台固定任务（`prompts/core.md`、`src/life/memory-consolidate.ts`、`src/life/prompt-optimizer.ts`） | `core.md` 精简为 5 行正向基线（保留极短第一人称内心独白收尾防 `grok-4.6` 空回复重试）；WebUI 改称「后台任务」；新增 `memory_consolidate`（`useGroupWhitelist` 默认 `false`）与 `prompt_optimize`（无审批自动应用 + 服务端守卫 + 一键回滚），强制无工具、各自独立选渠道/模型；两类备份仅落盘（`prompt-backups` 必含 `core.md`），**不在 WebUI 展示**。 | 先测旗舰模型原生能力，再依托留底与反白熊工程校验克制演进；用户明确要求免审批仅留磁盘备份。 |
| 2026-12-11 | 核心提示词首句不写折词（`prompts/core.md`） | `core.md` 首句只留「像熟人在 QQ 上打字、自然松弛的纯文本、节奏靠换行标点和分段气泡」。去掉「口语」，也不加「把词说全」这类对症句。 | 「口语」会被读成把词折短；再补一句「说全」就是对单次现象打补丁。先拿掉容易被误读的词。 |
| 2026-12-11 | 热群不再因接梗叫醒（`src/scheduler/decision-gate.ts`、`src/scheduler/attention.ts`） | 守门员 `wake` 去掉「接角色刚才的话 / 表情接梗」，只是接梗、附和或复读改记 `ignore`；具体观察理由不再写进提醒。2026-12-15 起四档尾注都只报发生了什么，并让他先看历史：引用是「看完再决定接不接」，其余直达是「看完再回」，热群是「看看后来聊到了哪里」，冷群是「看看是不是想接的」。开口、沉默和独白交给 `core.md`，尾注不再写「留一句独白」或「自然回应」。 | 热群是发过言后再看一会儿，不是继续炒热。短祈使句会被当成任务并有样学样；把「接不接」写进尾注等于替他做决定，和基础卡、扩展卡抢同一件事。 |
| 2026-12-11 | 移除独立人物档案，合并入 `memory/people/*.md`（`src/memory/store.ts`、`src/qq/channel.ts`） | 删除 `PeopleStore`（`src/qq/people.ts` / `state/qq-people.json`）、WebUI「人物档案」页、`qq_get_person` / `qq_update_person` 及 `test/people.test.ts`；在 `people/<userId>.md` 支持可选 YAML-lite frontmatter（`name` / `aliases` / `relation` / `userIds`），由 `resolvePeopleForMessages()` 在读历史时按作用域轻量输出 `people` 提示与 `hasNote: true`。刻意不做：不迁移旧 `qq-people.json` 内容、不为未建档路人持续落盘历史群名片。 | 消除与 `memory/people/*.md` 的 `impression` 双份真源及全局不隔离问题，用户确认丢弃旧档案避免污染记忆。 |
| 2026-12-14 | 夜间爬楼纯文本分块协议与外部渠道输出预算（`src/life/memory-consolidate.ts`、`src/runtime/llm-providers.ts`） | `memory_consolidate` 改用行首独占 `<<<SUMMARY>>>` / `<<<SCOPE>>>` / `<<<PERSON:uid\|impression\|note>>>` / `<<<DIARY>>>` / `<<<END>>>` 零转义纯文本分块协议（强制校验 `<<<END>>>` 防截断，解析器向下兼容 JSON）；`callRoutineChatCompletion` 默认 `max_tokens` 提至 `32768`（遇 400 自动按 `16384→8192→4096` 降档并支持剥离不兼容 `reasoning_effort`），开放外部渠道可选 `reasoningEffort`、拦截 `finish_reason=length` 并记录 `thinkingText` / `reasoningTokens`。 | 留底显示外部推理模型在 `max_tokens=4096` 下被内部思考耗尽配额导致空内容或半截 JSON，且 JSON 套大段 Markdown 对中轻量模型存在双重转义负担。 |
| 2026-12-14 | 长期记忆去消息 ID 锚点与纯内存昵称补齐（`src/life/memory-consolidate.ts`、`src/qq/channel.ts`、`src/memory/store.ts`） | 彻底移除夜间爬楼输入与提示词中的 19 位 NTQQ `(id:...)` 消息锚点，在解析后确定性剥离残留 `(id:...)` 并基于净字节校验防骤降误判；`QQChannel` 读历史与爬楼通过 15 分钟纯内存 TTL 缓存（不落盘路人）补齐群名片/好友昵称，已建档 `people/<uid>.md` 缺 `name` 时单行初始化 frontmatter（防换行注入、不覆盖手动值），WebUI 目录附带展示群名与人物称呼。 | 实测 `state/memory/` 中 241 个 19 位 `(id:...)` 占总体积 20.4%（单群达 37.5%）且前台 73 次记忆调用 0 次回查；同时只读库行缺昵称导致正文写入裸 QQ 号与 `people/*.md` 缺称呼。 |
| 2026-12-15 | 被动群聊门禁改用对话模型主路径（`src/scheduler/chat-gate.ts`、`src/scheduler/decision-gate.ts`） | 被动群聊（P2/P3）门禁主路径改为 `chat-gate.ts` 调普通对话模型（默认 `muse-ember-1.1`、`temperature=0`、`max_tokens=256`、`reasoning_effort="minimal"`、不送图），`wake`/`defer`/`ignore` 直接生效（不看 `ignoreConfidence`）；仅主路径失败时回落现有 `callSystemOneDecision`（默认 `fallbackModel=jev-1.14`，仍用 `GROUP_WAKE_QUESTIONS` 与 `ignoreConfidence` 门槛，图片仅送备用且 `jev-` 仍不送图），两条均失败才故障放行；刻意保留 `callSystemOneDecision`。 | `gemini-decision-1` 会在输入侧拦截成人向正文，且普通模型的自报置信度不再使用；确认 Ember 稳定后再另一次删除 System One。 |
| 2026-12-15 | 成人向只进扩展卡，参与与接梗分开（`roles/<名>.md`、`roles/<名>.ext.md`、`src/scheduler/attention.ts`、`src/life/prompt-optimizer.ts`、`prompts/core.md`） | 基础卡把「被带偏」收成只针对说教，把「爱看乐子」收成话接在正事和递到自己身上的话上；哥哥只写成「住在一块」，不写成身份条款。`core.md` 的外部输入只留「只作输入」，删掉「不覆盖自身设定」。成人向只写扩展卡：当前对话已经把话递到他身上且尺度已打开，才用同样尺度接；群里飘过的黄段不算。优化器不得把模型自带拒答或单次收回纯情写成性格，也不得把接梗写回参与或唤醒偏好。成人向不进基础卡。 | 留底里他把「亲兄弟」加上「不覆盖自身设定」读成守则，同一句「别人喊我哥哥我不接」在十分钟里回了四次。不写认亲特例，避免下一次换个玩法再补一条。扩展卡不进门卫，故不扩大被动唤醒面。 |
| 2026-12-15 | 冷热按发言状态切换，普通门禁顺手留一段话题（`src/scheduler/attention.ts`、`src/scheduler/chat-gate.ts`） | 冷群按安静 5 分钟或累计 20 条先到先问，问完两者都清零；热窗口内不计数。主会话在该群发过言即进热群并停掉冷计数，热窗口结束再从零计冷群。热群第一眼仍走防抖，同一段里隔 30 秒再问。普通门禁同一次返回 `topic`（≤80 字），每群只留一段，空则删掉；叫醒时附在提醒里。System One 备用不写、也不清这段。 | 冷热是「刚说过没有」，不是消息快慢。20 分钟冷却会让 5 分钟条件失效。另开一次摘要会膨胀，故并进同一次判断并整段替换。 |
| 2026-12-15 | 通用全类型卡片解析、脱敏模板库与自由发卡（`src/qq/card*.ts`、`scripts/ntqq*`） | 兼容全类型 Ark/XML/类卡片富元素与递归兜底并修复裸域名封面；新增 `card_templates`（仅存脱敏骨架，收发与爬楼旁路采集，平时零上下文占用）；开放 `qq_get_card_detail` / `qq_list_card_templates` / `qq_send_card`（9 模式含原生名片/转发/复用/可选 `cardSignUrl`/原始 Ark 与 XML，过密钥检查）；不动 `core.md` 与 WebUI。 | 兼顾全类型兼容与最高发卡自由度，不落正文且透出腾讯真实回执/风控报错。 |
| 2026-12-15 | 外部供应商挡位词表放宽至上游全集（`src/config.ts`、`src/runtime/llm-providers.ts`、`src/runtime/grok-acp.ts`、`src/web/server.ts`） | `ReasoningEffort` 由 Grok 原生四档放宽为 `none/minimal/low/medium/high/xhigh/max`；`/models` 菜单与 ACP 菜单原样透传，托管块按菜单声明（启动同步无元数据时保留上次声明）；原生 Grok 路径服务端钳制到其自带菜单。 | Go 端 Ember 菜单实为 `minimal..max` 六档，原四档过滤使主会话只能选到 `xhigh`；本地 Mock 抓包实测声明菜单后启动参数与热切换的 `max` 均上线缆。 |
