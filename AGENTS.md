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
- **开改前先核对观察登记表与决策记录**：先查 [docs/PLAN.md](docs/PLAN.md) 第四节（未决观察）、[docs/DECISIONS.md](docs/DECISIONS.md)（已决历史）与第七节速查、真实留底，再动手，不重复提出已废弃或与现行决定冲突的方案。

## 六、核心模块易错不变量（长会话防忘）

- **Grok ACP 运行时（`src/runtime/grok-acp.ts`、`src/runtime/plugin-bundle.ts`）**
  - 热切换模型**不要**调 `session/set_model`（Grok CLI 1.0.100 重建会话并丢弃 `systemPromptOverride`）；写 `GROK_CONFIG.models.default` + `syncSessionSummaryModel` 同步 `~/.grok/sessions/.../summary.json` 后冷恢复同一 `sessionId`；仅 `reasoning_effort` 走 `session/set_config_option`。
  - 动态接入 `llmProviders`：Grok CLI 1.0.106 只从用户级 `~/.grok/config.toml` 加载 `[model.*]`，不支持 `GROK_CONFIG` 注入模型；`syncManagedGrokModelConfig()` 以围栏注释原子写/移除 `[model."<providerId>--<modelId>"]`（统一 `api_backend = "chat_completions"` 规避 Go 端 `/v1/responses` 缺 `cached_tokens` 报错；OpenCode 预设原生写 `extra_headers."x-opencode-session"`）；失败时 `restoreManagedGrokConfig()` 回滚并恢复旧模型。`reasoning_efforts` 按供应商菜单原样声明——会话只接受菜单内挡位（Ember `minimal`/`max` 声明后透传上线缆，未声明会被清洗）；启动同步无元数据时保留上次声明；原生 Grok 只用其菜单，越界挡位服务端钳制。
  - `compact()` 不走 ACP `/compact <arg>`（CLI 忽略参数并强制英文编程模板）：让热会话无工具输出中文「近期接续摘要」，写入 `pendingCarryover` 后重开新会话。
  - 进程级 `GROK_CONFIG` overlay 关闭依赖官方订阅的内置工具，并关 `compaction.pruning`（防默认硬清空早先的 `qq_get_conversation_history` 结果）。
  - `readOnlyGuard: true` 实为「限写 `state/grok-workspace/` + 禁终端与内置 `scheduler_*`」的 `PreToolUse` hook，并非严格只读；关闭时删整个 `hooks/`。
- **QQ 通道与消息契约（`src/qq/`）**
  - 本机登录 QQ 只属于角色本人，`ownerQQ` 是号主的另一个 QQ；`isSelf=true` 且非角色发出属于号主看错窗口误发。
  - 引用严格隔离 `id:` / `seq:`；`messageId` 保持字符串（可为负数有符号 64 位），`@<bufferId>` 后缀仅对 `seq:` 合法。
  - `classifyIncomingWake` 中 `atMention` 优先于 `reply`：引用回复带 QQ 默认 `@` 时 `directWakeReason` 为 `atMention`。
  - `qq_get_conversation_history` 未传锚点且 `count < 20`：15 分钟内按 `seenInContextIds`（上限 120）增量裁剪（留 1 条重叠 + 未读）；`people` 字典 30 分钟内按 `announcedPeopleDigests` 去重；`runtime` 发 `context_reset` 时清空两者。
  - 提醒状态存 `state/ntqq-reminders-<account>.sqlite`（禁落正文/附件）；多气泡发送前全量校验：引用、单泡 `@` ≤ 3 且禁 `@all`、`outbound-guard`（精确密钥 `len ≥ 12` / PEM / `\uFFFD` / `` ``` `` / `[text](url)` / `**bold**`）。
  - 好友申请与群邀请（`request:friend` / `request:group_invite`）只以元数据唤醒主会话（flag 去重，不带昵称/留言）；主会话经 `qq_list/handle_friend_request`、`qq_list/handle_group_invite` 处理，处理时目标必须在实时列表内，`remark`/`reason` 过长度与出站密钥检查；群邀请列表合并系统通知与私聊邀群卡片并过滤已加入群。
- **注意调度与决策门控（`src/scheduler/`、`src/runtime/llm-providers.ts`）**
  - `P1`（私聊 / `@` / `reply` / 角色名 / 关键词 / 戳一戳）直通主模型，完全绕过防抖与门控；`P2` 热群防抖（`hotWindowMs`，同段内隔 `hotRearmMs` 再问）；`P3` 按 `coldQuietMs` 或 `coldMessageThreshold` 先到先问，问完清零，热窗口内不计数。
  - `DecisionGate` 主路径经 `chat-gate.ts` 调 OpenAI 兼容补全（默认 `muse-ember-1.1`，`reasoning_effort: "minimal"`、`max_tokens: 1024`、不送图），先产 `summary`（≤100 字，20 分钟 TTL 带新鲜度入下轮，留底原样记 `promptPreview` 与 `thinkingText`）再判 `action`（支持 JSON 与键值行解析），动作直接生效不看 `ignoreConfidence`；仅失败回落 `callSystemOneDecision`（默认 `jev-1.14`，消费 `answers.action.{choice,confidence}`，`ignore` 仅 `confidence >= ignoreConfidence` 拦截，图只送备用且 `jev-` 不送图）。
  - 门控输入匿名化为 `群友1..N`，默认截最近 `contextMessages`（10）条、总长 ≤ `2200` 字符；双文件卡：`roles/<名>.md`（SFW 基础卡，前台/后台/门卫共用）+ 可选 `.ext.md`（**仅前台加载**，空即 `hasExtended: false`）；门卫按 `useBaseRoleCard`（默认 `true`）直读基础卡（≤ `3000` 字，含于 `testConnectivity()`）+ `roleWakeHint`（≤ `600` 字），不维护提炼缓存。
- **后台任务（原「自主生活」）、`agy` 开发与 MCP 边界（`src/life/`、`src/dev/`、`src/*/mcp-server.ts`）**
  - 「后台任务」仅展示文案（子页「定时与独处」/「开发协作 (agy)」），内部目录/路由/配置与 `self_schedule_*` 不变。
  - 5 个 stdio MCP 均为无状态 HTTP 代理（`127.0.0.1:<port>/api/*`）；仅 `src/dev/mcp-server.ts` 支持 `Content-Length` / NDJSON 自动识别与 `QQ_COMPANION_TOKEN`，其余 4 个仅 NDJSON。
  - 前台固定挂 `qq` / `memory` / `web` / `life(foreground)`，绝不直挂 `dev`；开发经 `self_schedule_create(kind="solo", inMinutes=0)` 委派 `SoloLifeRunner`（`autonomy.enabled = false` 时 60s 轮询仍拉起到期 `solo` 与已勾选每日固定任务）。
  - `SoloLifeRunner` 常规独处用独立 `state/grok-solo-plugin`、永不挂 `qq`、仅基础卡（`includeExtended: false`）；`allowAgy` 由 `POST /api/life/intents` 按当前回合号主授权在服务端写死，非号主派单不挂 `dev` 且强制只读。
  - 每日固定任务 `memory_consolidate`（默认 `04:00`）与 `prompt_optimize`（默认 `05:00`，均默认关）共享 `SoloLifeRunner` 串行互斥与 `cancel()`，各自独立渠道/模型：`providerId=""` 走 Grok ACP 并强制 `guardMode: 'no_tools'` + 空 `mcpServers`（忽略 `readOnlyGuard: false` 与 `dev.enabled`）；非空走已配置 OpenAI 兼容 `llmProviders` 并写 `eval_turns`。
  - `memory_consolidate` 只读 `nt_msg.db` 的 `range` 与 `eval_turns`（零正文表、无已读表），`useGroupWhitelist` 默认 `false`，备份至 `state/memory-backups/<YYYYMMDD-HHmmss>/`；`prompt_optimize` 自动应用 + 一键回滚，`snapshotPromptBundle()` 至 `state/prompt-backups/<角色名>-<YYYYMMDD-HHmmss>/`（必含 `core.md`）；两类备份**仅存磁盘，严禁在 WebUI 暴露 `backupPath` / 目录列表**。
  - `POST /api/dev/jobs` 命中软配额提醒时**刻意返回 HTTP `200`**（`started: false, belowThreshold: true`）供 MCP 读结构化 JSON，不要改 4xx。
- **存储与控制台接口（`src/web/server.ts`、`src/memory/`）**
  - `GET /api/status` 仅脱敏 `providers` / `webSearch`，其余配置段原样下发（`memory` 仅 `{ enabled }`）；新增明文凭据必须同步过滤。
  - `EvalStore` / `LifeStore` / `DevJobStore` / `MemoryStore`（派生 `memory_docs` + FTS5 `trigram`，1~2 字回退转义 `LIKE`）共享 `state/companion.sqlite`（WAL；`EvalStore` 与 `ntqq-reminders` 未设 `busy_timeout`）。记忆真源为 `state/memory/` 纯 Markdown（`self.md`、`scopes/{group,private}-<id>.md`、`people/<userId>.md`〔可选 frontmatter：`name` / `aliases` / `relation` / `userIds`〕、`diary/YYYY-MM.md`），MCP 4 工具（`memory_index` / `memory_read` / `memory_search` / `memory_note`，无 UUID）按作用域隔离；`QQChannel.getHistory()` 在 30 分钟 TTL 内附元数据 `memoryHint` 与基于 `memory/people/*.md` 的轻量 `people` 字典（`context_reset` 清空）。

## 七、功能变更决策记录（防失忆、防擅改）

### 维护与冲突红线（必须遵守）

1. **禁止静默推翻已有决定**：提方案或改代码前，凡与第五节「设计共识」、下方速查或 `docs/DECISIONS.md` 存在冲突（包括删掉、绕开、回退或改写某个刻意保留的行为），**必须先向用户明示**：引用对应记录的日期/主题、简述当初这样定的原因、说明新改动的取舍，**等用户明确同意后再动手**。
2. **有取舍的改动同步记账**：因用户想法、真实留底问题、体验权衡或明确否决某替代方案而**新增/调整/刻意不做**功能时，改完后在 `docs/DECISIONS.md` 追加完整一行，并在下方速查增/改一行（纯 typo、无行为变化的内部整理、无取舍的一次性 bugfix 不记）。
3. **改旧决定时原地更新**：经用户同意推翻或演进旧决定后，**原地更新或替换** `DECISIONS.md` 对应条目并注明替代原因，速查同步替换，不同时保留两条打架的现行结论。
4. **隐私与体积上限**：本文件与 `DECISIONS.md` 提交进 Git，**严禁**出现 QQ 号、群号、昵称、私聊正文或凭据。AGY 单文件常驻规则硬上限 **24 KB**，本文件软上限 **≤ 18 KB**；超限先压缩速查措辞、把详细背景归到 `DECISIONS.md`，不删现行约束本身。

### 现行决定速查（只留结论，完整理由见 `docs/DECISIONS.md`）

| 日期 | 主题 | 现行结论 |
| --- | --- | --- |
| 2026-12-10 | 群聊连续引用防互顶 | 透传 `replyTargetIsSelf`，热窗口内按 `(groupKey, userId)` 统计 `exchangeStreak ≥ 2` 附轮次提示；引用型 `P1` 可独白收住。刻意不做：静态 bot 名单、关 `autoAtReply`、硬静音、降级门控。 |
| 2026-12-10 | 过期冷群门控丢弃 | `cold` 评估前复核 `lastAiReplyAt` 已落入 `hotWindowMs` 则直接返回。 |
| 2026-12-10 | 双文件角色卡与门卫直读 | 基础卡（SFW，共用）+ `.ext.md`（仅前台）；门卫直读基础卡（≤3000 字）+ `roleWakeHint`，无提炼链路。 |
| 2026-12-10 | 零冗余 Markdown 长期记忆 | `state/memory/` 纯 Markdown 真源 + FTS5 派生索引 + 4 个无 UUID MCP 工具；原文只读直查 `nt_msg.db` 与 `eval_turns`，不建正文表/已读表。 |
| 2026-12-10 | 极简 `core.md` 基线与后台固定任务 | `core.md` 5 行正向基线（保留短独白收尾）；「后台任务」两固定任务强制无工具、独立渠道/模型，备份仅落盘不展示。 |
| 2026-12-11 | `core.md` 首句不写折词 | 首句只留「像熟人在 QQ 上打字、自然松弛的纯文本…」；不写「口语」也不加「说全」类对症句。 |
| 2026-12-11 | 热群不再因接梗叫醒 | `wake` 去掉接梗/附和（记 `ignore`）；四档尾注只报发生了什么让他先看历史，不替他决定接不接。 |
| 2026-12-11 | 移除独立人物档案 | 删除 `PeopleStore` 等，合并入 `memory/people/*.md` frontmatter；不迁移旧档案、不为路人落盘群名片。 |
| 2026-12-14 | 夜间爬楼协议与外部输出预算 | sentinel 纯文本分块协议 + `<<<END>>>` 校验（兼容 JSON）；`max_tokens` 默认 32768 自动降档、剥离不兼容 `reasoning_effort`、拦 `length` 截断并留痕。 |
| 2026-12-14 | 去消息 ID 锚点与昵称补齐 | 移除并剥离 19 位 `(id:...)` 锚点（净字节防骤降误判）；15 分钟纯内存 TTL 补昵称，建档缺 `name` 单行初始化。 |
| 2026-12-15 | 被动群聊门禁主路径 | P2/P3 经对话模型（默认 `muse-ember-1.1`，`minimal` / 1024 / 不送图）先产 `summary` 再判 `action`（直效不看置信度）；失败回落 System One（`jev-1.14`），全败放行；System One 刻意保留。 |
| 2026-12-15 | 成人向只进扩展卡 | 基础卡只管说教、参与与接梗分开；成人向仅 `.ext.md`，当前对话递到身上且尺度已开才同尺度接；优化器不把拒答/收回写成性格。 |
| 2026-12-15 | 冷热切换与滚动摘要 | 冷群 5 分钟或 20 条先到先问、问后清零（冷群 `defer` 不再直醒）；发过言进热群；门禁返回 100 字 `summary`（20 分钟 TTL 带新鲜度传入下轮并原样记留底，快路径/备用不清空）。 |
| 2026-12-15 | 通用全类型卡片与自由发卡 | Ark/XML 等全类型递归兼容；`card_templates` 只存脱敏骨架旁路采集；`qq_send_card` 等 9 模式过密钥检查。 |
| 2026-12-15 | 外部供应商挡位透传 | `ReasoningEffort` 放宽为 `none..max` 全集，供应商菜单原样透传并声明进托管块；原生 Grok 路径钳制到自带菜单。 |
| 2026-12-15 | 好友申请与群邀请自动处理 | 新申请只以元数据唤醒主会话，经 list/handle 四工具处理（目标实时校验、文本过出站检查）；好友默认倾向同意，群邀请看熟识与风险提示；邀群卡片合并并过滤已加入群。 |
| 2026-12-16 | 自优化可见性与模型切换条 | `inputPreview` 放宽至 1200 字；`prompt_optimize` 剔除 `decision-gate`、解析 QQ 实发 `sent:`（区分独白 `note:`）并标注 `model(effort)` 及本批分布（不反查 `nt_msg.db`）；对话页按相邻回合与当前 `runtime` 零落库渲染切换分隔条。 |
