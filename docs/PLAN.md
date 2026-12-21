# qq-companion 自演进架构规划与开发口径（PLAN.md）

> **核心定位**：运行在专用 Windows 整机上的**自演进数字角色运行时**——保留桌面 NTQQ 原生探针、多模态媒体/卡片与分级注意调度底座，通过「不死守护启动器 + Pi 底座可插拔四槽主脑 + 跨引擎动态器官 + 生活委派与自主成长双轨分离」，让角色既能流畅承担日常聊天与异步调研，又能基于真实留底持续改造自己、生长新工具并在生产观测中优胜劣汰。

## 长期生活、场合记忆与成长验收（2026-12-21）

### 私人生活

- 最近一次独处的状态、错误和回合编号单独记录。只有成功且非空的独处才更新 `lastExperience`。旧账本读取时会从最后一次成功的 `lastSummary` 兼容恢复。跨日、取消、重启和安静休息沿用此前经历。
- 角色可以休息、写作、发展私人项目，也可什么都不留下。兴趣不生成日程、念头、委派或成长任务。主动联系仍需由前台通过原有 `checkProactiveEligibility` 与 QQ 通道检查。
- 外部调用 `self_state_update` 产生状态候选。夜间整理可以在 `<<<END>>>` 前给出可选的 `<<<INTEREST>>>` 块，一次整理跨所有会话和个人批次共用三个名额。正文仅保留标题、摘要、缘由和下一步。证据由服务端使用实际来源和批次引用生成摘要指纹。相同种类、标题、场合与证据重复出现时沿用原决定。
- 只有自由独处提供 `self_candidate_list` 和 `self_candidate_decide`。列表可按状态筛选，传入 `id` 才读取详情。可采纳、暂缓、放弃、完成或更新进展。控制台也可查看和决定。状态候选采纳时只更新它涉及的字段。
- 仍在进行的兴趣可以另行使用带 `candidateId` 的 `evo_propose`，沿用最初的来源和信任级别。外部提案和兴趣关联只入队，保持原有暂停状态。

### 关系与记忆

- Markdown 仍为长期记忆真源。人物页的 `## 基本印象` 记录可复用的共同印象。群内经历、私聊细节与未完话题保留在 `## group:群号`、`## private:QQ号` 或相应会话页。旧的无标题正文仍可由受信任回合显式读取。
- `resolveRequestTrust` 使用前台调度来源或后台继承的来源。外部读、搜和索引统一按实际场合投影，只能追加人物当前小节和带真实来源标记的月记。来源不明或请求自我笔记时拒绝。受信任回合保留完整查询能力。
- Native 当前轮预取在 QQ 历史工具结果内附上共同印象和当前场合的人物摘要，遵守原有消息预算。控制台的场合预览只读，清空过滤后可编辑原文。生活与成长的后台 SSE 只传运行状态和计数，正文通过鉴权请求获取。

### 成长验证与裁决

1. 用 `evo_begin_run` 冻结验收标准，按改动选择下表中的观察类型，保留原有 `observationTurns`。角色调整使用轻量热重载，核心修改使用隔离工作树。
2. `sys_verify(runId, runDryBoot=true)` 依次执行边界检查、类型检查、单测、干跑探活、匿名回放和三秒连续健康观察。回放在临时目录分别执行基线提交与当前候选的程序接口，使用虚构记录和模拟模型。回放过程不用真实 QQ、私有角色、在线模型或个人工作区。
3. 带编号的 `sys_reload` 和 `sys_deploy` 会在应用前重新验证。观测从应用时的回合游标开始，按提交、实际提示指纹、来源和触发类型统计。生活专用的三种提示分别计算指纹。旧版本样本和模拟数据不得用来证明线上质量。
4. `evo_review` 遇到回放失败、确认的跨场合泄漏、越权写入、主动联系绕过或连续性退化时回滚。证据可以由回合复核标签或裁决中的 `regression` 指明。缺少完整回放不能固化。回放通过而有效样本不足时顺延，数量达标并经复核无退化时才能保留。最终裁决冻结样本数。

| 观察类型 | 样本 | 场合选择 |
| --- | --- | --- |
| `life` | `free-solo`、`solo-life`、`memory-consolidate` | 自由独处使用 `free_solo`。预约与整理匹配目标 QQ 来源，无指定 QQ 来源时分别使用 `solo` 和 `self` |
| `relationship` | `qq-p1/p2/p3`、`self-intent`、`self-thought` | 限定 QQ 场合，来自具体会话的目标只计该会话 |
| `runtime` | 现有前台回合 | 来自具体 QQ 会话的目标限定该来源，通用目标沿用前台范围 |

SQLite 使用增量迁移。候选记录保存在 `life_candidates`，目标使用可空的 `candidate_id`，观察类型保存在 `evolution_runs.observation_profile`，匿名对照保存在 `evolution_replays`，运行来源保存在 `eval_turns.source_scope`。迁移不补写历史结果，不恢复暂停的成长，不自动处理未完实验。

## 单一主会话、注意力与 MCP（2026-12-19）

- 群聊门卫的主模型、备用模型、连通测试共用协议选择。Jev 和只提供 System One 端点的供应商直接走 System One。其余按供应商目录识别决策和聊天类型，类型不明时以模型名中的独立 decision 段识别决策模型，默认走 Chat Completions。目录与控制台共用 10 分钟缓存。
- System One 只在忽略置信度达到阈值时拦截，Jev 仅发文本。聊天模型直接采用动作，只有聊天协议成功才更新群聊摘要。主模型失败时尝试不同的备用模型，无可用结果时故障放行。连通测试只测选中模型，避免备用成功掩盖主模型错误。
- QQ 已读确认以实际返回的消息为准。历史库滞后时保留未读，重启后继续检查最新消息。外部委派的列表、详情和取消均核对来源、回报对象和信任级别。

- QQ 与 WebUI 延续同一前台时间线。调度按优先级取一个场合，同场合合并。门卫已有滚动摘要时，主要判断新增消息并保留少量上下文。主会话接收带本地时间、来源、权限的 JSON 事件。WebUI 原文独立放在事件头下一行。QQ 正文留在工具结果，按时间正序，new 表示新增。缺少前文时可带 modelSummary。无正文时标记 history=unavailable。
- Native 依据来源生成本轮历史。外部只带同来源的外部轮次，受信任回合可回顾跨场合经历。`brain.recentHistoryBytes` 默认 12288 字节，最近两个可见交互保留工具材料，即使超出软预算。更早的轮次保留用户原话、带工具来源的 QQ 片段和有成功回执的行动。按场合和消息 ID 去重，沉默不补造发言。该视图不会覆盖保存的原会话。
- Native 的 OpenAI Completions、Responses 与 Anthropic Messages 在普通 QQ 唤醒时预取增量，正文作为 `qq_get_conversation_history` 配对结果。预取及后续翻页共用临时游标，处理成功或已发送后确认，失败时保留未读。自动页沿用 14 KiB 预算。预取失败、其他协议与 CLI 由模型主动查阅。CLI 维护自己的会话历史，无法应用 Native 的历史裁剪。
- 只有 QQ 发送工具能发言。普通 Native QQ 回合单独成功发送到当前场合后可直接结束，仍有后续操作传 `continueTurn=true`。失败可以重试，也允许安静结束。评估记录分别展示请求次数、首末输入、缓存及输入各部分的序列化字节数。

| 会话 | 工具与回报 |
| --- | --- |
| 前台 | QQ、记忆、联网、生活、系统五组 MCP。按当前来源决定整机权限。负责发送、社交申请与根任务回报。 |
| 委派、预约、自由独处 | 记忆、联网、生活、系统。系统在前台三项基础上增加 `sys_qq_history_readonly`。仅自由独处提供 `self_next_solo`。 |
| 成长 | 记忆、联网、生活及完整系统工具。成长与生活可在后续活动中查阅自己派出的任务。 |
| 记忆整理、压缩、门卫 | 专项推理，无通用 MCP。 |

`self_delegate` 可并行拆分独立子任务，`resumeId` 指向同来源、同回报归属且已结束的任务。`self_delegate_list` 按 id 查结果，支持 waitSec、cancel。父任务自动等待未领取的子结果再汇总。子任务继承原始来源与权限，取消父任务会级联中止。外部后台只读查原场合。后台结果不会自行转换成分享念头。

## 自主生活与长期记忆（2026-12-18）

- 社交由前台及日常委派处理，个人兴趣与创作由 LifeRunner 的自由独处承接，核心变更由 EvolutionRunner 验证发布。生活通过 `evo_propose` 发起的成长目标以 `free_solo` 标记来源，完成结果回到私人书桌上下文。
- `autonomy.freeSolo` 默认开启，间隔 180～360 分钟、超时 30 分钟，模型默认为日常委派主脑。独处专用 `self_next_solo` 可传入至少 15 分钟后的 ISO 时间。到期预约和记忆整理优先，前台忙时顺延。睡眠期间只积攒念头，醒后按原联系策略交接。暂停自动独处保留预约及手动入口。
- SQLite 保存下次时间、最近摘要、失败次数和精简时间线。自由独处在 `state/workspace/` 进行，注入约 6 KB 近期线索，支持 `threads.md`、`journal.md` 和个人项目。前台不自动附带生活信息。self_state_get 在受信任回合返回状态、关注点、最近一次有摘要的成功独处，外部回合仅返回定向给该场合且未过期的可分享经历。分享念头由独立事件交接。夜间 self.md 增量整理排除工程和委派流水。
- 控制台「生活」提供手动独处、独立选型、实时输出和书桌。「记忆」提供记忆库、每日整理和历史检查。GET `/api/life/status`、`/api/life/timeline`，POST `/api/life/solo/run`、`/api/life/solo/cancel`。POST `/api/life/memory-review` 预览关键词命中行，提交 revision、lines 与 apply=true 时先备份再移除所选行。

## 一、核心技术栈

| 层级 | 选型 | 职责 |
| --- | --- | --- |
| **启动器脑干** | `src/supervisor.ts`（零业务依赖 Node 24 进程） | 托管 `src/app.ts`、Worktree `--ff-only` 原子合入热重启、20s `/api/health` 验收、崩溃自动回退并留存 `refs/evolution/failed/*` |
| **后端运行时** | Node 24 原生 TypeScript（`npm start` / `tsc --noEmit`） | 零打包直跑，配合隔离工作树干跑（`QQ_COMPANION_DRY_RUN=1`）实现秒级验证与热切换 |
| **可插拔主脑（四槽）** | `BrainManager`（`native` Pi SDK [推荐主力] / `agy` CLI / `grok` ACP [过渡保留]） | `foreground`（前台）、`delegate`（日常后台委派，默认随前台）、`evolution`（自主成长）、`fallback`（配额不足备用）四槽独立选型与 `HotReloadCoordinator` 原子热切 |
| **双轨后台引擎** | `LifeRunner`（`src/life/runner.ts`）+ `EvolutionRunner`（`src/evolution/runner.ts`） | **生活与记忆**（`self_delegate`、`solo` 预约、`04:00` 记忆整理，不碰 `agy` 配额）与**自主成长**（`evolution_goals`/`runs`、worktree 自改源码、配额熔断与观测裁决）彻底隔离 |
| **动态能力层** | 5 组精简内建 MCP（前台总 Schema `< 20 KB`）+ `extensions/<id>/`（`SKILL.md` + 双帧 `mcp.ts`） | 三大主脑原生通用，零重启热挂载（`sys_reload`） |
| **存储与留底** | `node:sqlite`（`state/companion.sqlite`）+ Markdown 活页纸 + Git | 全真 `eval_turns`（`git_commit` / CRLF 归一化 `role_hash` / 全量工具记录）+ `delegate_tasks` / `self_intents` / `self_thoughts` + `evolution_goals` / `evolution_runs` + `state/EVOLUTION.md` |
| **控制台前端** | 离线零构建 `preact` + `htm` + SSE，支持分区直达与浏览器前进后退 | 概览、对话、生活、记忆、成长、记录、设置。生活与成长分别显示运行状态，记忆默认阅读，回合详情按需展开。 |

## 二、固定边界与安全信任模型

- **专用整机内外分级（Per-Turn `TrustTier`）**：
  - `trusted`（控制台 WebUI、纯 `private:<ownerQQ>` 私聊、自主成长、自由独处及受信任来源的预约和委派）：开放整机 PowerShell、全盘读写、自改源码与热部署；
  - `external`（群聊、社交申请、非号主私聊或混批唤醒）：当轮在工具声明层与 `PreToolUse` / HTTP 路由层双重阻断宿主机终端、核心写入、发布/回滚与 `trust: "trusted"` 扩展；开放聊天、记忆、联网、`trust: "all"` 扩展、日常委派 `self_delegate`（带轻量防线：`trustOrigin="external"`、回流锁定原会话 `notifyTargetKey`、外部根任务并发上限 1、摘要走 `checkKnownSecretLeak` 脱敏）与只增提案箱 `evo_propose`。
- **固定不可自改边界**：`src/supervisor.ts` 恢复脑干、`state/identity-anchor.json` 最小身份锚点、QQ 出站密钥防泄检查（`checkKnownSecretLeak`）、以及未经号主授权的新增付费 / 公网不可逆操作。

## 三、演进历程

- **Phase 0–3（底座奠基）**：完成原生 NTQQ VFS 解密与探针、分级注意调度（P1/P2/P3）、对话模型滚动摘要门禁、多模态媒体与全类型卡片、社交申请元数据唤醒、活页纸长期记忆（Markdown + FTS5）、独立联网搜索与离线工作台。
- **Phase 4（2026-12-16 自演进架构全面重铸）**：
  - 移除无工具 `prompt-optimizer.ts`、随机 `solo-runner.ts`、孤岛 `src/dev/*` 与静态工作区只读锁；
  - 落地 `src/supervisor.ts` + `git worktree` 预检干跑与 `--ff-only` 原子合入回滚 + `roles/`/`config.json` 配对非 Git 快照 + `state/identity-anchor.json`；
  - 落地 `BrainRuntime` 三主脑驱动（`grok` / `agy` / `native`）、单回合 `TrustTier`、跨引擎 `extensions/` 动态器官、统一双帧 `src/mcp/stdio-server.ts` 与持续演进循环 `EvolutionRunner`；
  - 修复 `eval-store.ts` 40 次工具截断漏报，补齐 `git_commit` / `role_hash` 版本戳与后台只读 `sys_qq_history_readonly`。
- **Phase 5（2026-12-17 Pi 主脑升级、运行时加固与生活/成长彻底解耦）**：
  - **自主演进加固（`evo-run #2–#7`）**：沉淀 QQ 历史局部锚点已读确认 + 14 KB 预算 + `pendingOlderUnread` 跨页续读、Windows CRLF 安全的 `roleHash` 归一化、双向 `gitCommit` 前缀匹配、`HotReloadCoordinator` 原子合并忙时重载、主动唤醒按目标严格划分 `TrustTier`、以及 `memory_consolidate` 真实运行态（`ok`/`error`/`skipped`/`canceled`）落盘；
  - **Pi 底座 `native` 主脑**：引入 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` 重铸 `native` 为推荐主力，全协议原生流式 + 双帧 MCP 看图（超 2 轮剪旧图）+ 彻底消除 `grok` CLI 的 `SearchTool` 折叠失忆；
  - **5 组 MCP 瘦身**：重修全部自定义 MCP 描述，前台总线上体积控制在 `< 20 KB`；
  - **生活委派与自主成长彻底分离**：抽出独立 `LifeRunner` + `LifeStore` 接管 `self_delegate`/`self_delegate_list`、`delegate_tasks`、`solo` 预约与 `04:00` 记忆整理，默认跟随 `brain.delegate ?? brain.foreground`（零触碰 `agy` 成长配额）；`EvolutionRunner` 与「自主成长」回归纯自我迭代（`system` 前台仅 3 工具、成长 12 工具，普通受信任提案可唤醒，外部提案与关联兴趣只入队）。

## 四、现行开发口径与暂不做（观察项）

### 当前开发口径
1. **主力引擎路线**：优先打磨并推荐使用 `native`（Pi SDK）作为前台与日常委派主力；`agy` 专注重度自演进；`grok` CLI 仅保留兼容过渡，不再为其特化补丁或新增独占逻辑。
2. **职责严格二分，账本绝不混池**：
   - 日常重活/多步调查/定时预约/记忆整理 → **「生活与记忆」**（`LifeRunner` + `life` MCP `self_delegate` + `brain.delegate`）；
   - 自身源码改造/扩展生长/提示词演进实验 → **「自主成长」**（`EvolutionRunner` + `system` MCP `evo_propose` + `brain.evolution`）。
3. **专用整机“轻量边界、先以不出事不处理”**：不给后台委派子 Agent 或前台强加过度只读牢笼或冗长条框，守住固定不可改边界、原会话回流锁定与凭据脱敏即可，让模型充分发挥。
4. **提示词与 MCP 保持极简高信噪比**：`prompts/core.md` 维持正向精简（≤ 5 KB），不把工具手册写进 `core.md`；前台 5 组 MCP Schema 总量维持 `< 20 KB`（由契约测试强守）。
5. **契约测试与安全卫生**：改动必须同步过 `npm run typecheck`、`npm test` 与必要的隔离干跑验证；测试只验外部输入→输出行为契约，严禁扫描源码关键字；`config.json`、`state/` 与个人 `roles/*.md` 绝不入库。

### 暂不做 / 观察中
- **`grok` CLI 正式退场时机**：待 `native`（Pi SDK）主力长期稳定跑通后，再评估整体移除 `src/runtime/drivers/grok-brain.ts` 与 `grok-acp.ts` 及 `scripts/smoke-acp.ts`。
- **多会话并行外部委派**：当前外部 `self_delegate` 根任务并发上限维持 `1`，允许父任务并行拆分；若实际高活跃多群确实出现排队瓶颈，再按需放宽或按群限流。
- **群聊连续引用第 3 轮退回热群门控**：目前靠 `exchangeStreak ≥ 2` 元数据提示与独白收口已够用；若实测仍复发机器人互顶，再升级触发热群门控。
