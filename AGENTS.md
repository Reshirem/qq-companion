# qq-companion 自演进有机体宪章（AGENTS.md）

本项目是专用 Windows 整机上的**自演进数字角色运行时**：保留桌面 NTQQ 原生探针、多模态媒体/卡片引擎与分级注意调度底座，通过 **不死守护热发布、Pi 多主脑四槽路由、单回合动态整机权限、跨引擎动态器官（`extensions/`）及生活委派/自主成长双轨解耦** 实现闭环自迭代。现行开发口径见 [docs/PLAN.md](docs/PLAN.md)，历史决策档案见 [docs/DECISIONS.md](docs/DECISIONS.md)。

## 一、核心技术架构

- **不死守护脑干（`src/supervisor.ts`）**：`npm start` 零业务依赖入口。托管 `src/app.ts`、退出码 `42` 时执行 `git merge --ff-only` 事务热替换、20s `/api/health` 验收与 15s 稳定性观察；启动崩溃自动留存 `refs/evolution/failed/*`、回退 `last-good-commit`、恢复 `roles/`+`config.json` 非 Git 快照并写 `state/crash-recovery.json` 唤醒自修；主目录有未提交人工改动时安全挂起。
- **可插拔三主脑与四槽路由（`src/runtime/`）**：`BrainManager` + `HotReloadCoordinator` 原子热切，支持四槽独立选型（前台 `brain.foreground`、日常委派 `brain.delegate` [默认随前台]、自演进 `brain.evolution`、备用 `brain.fallback`）：
  1. **`native`（推荐主力）**：`@earendil-works/pi-ai` + `pi-agent-core` 全协议流式引擎（OpenAI Completions/Responses、Anthropic、Google 与 `opencode-go`），原生双帧 MCP 看图（超 2 轮剪旧图）、零 `SearchTool` 折叠，按 `TrustTier` 动态隐藏宿主机工具；
  2. **`agy`（深度自演进主力）**：本机 Antigravity CLI（隔离 `state/agy-brain-<slot>/` + `--add-dir ROOT` + `--dangerously-skip-permissions` + 5h/周配额查询，自动避开内嵌思考档型号 `--effort` 冲突）；
  3. **`grok`（过渡兼容）**：`grok agent stdio` ACP（`~/.grok/config.toml` 托管块；因外部 MCP 折叠与订阅成本逐步退场）。
- **单回合动态信任门闩（`src/runtime/trust-gate.ts`）**：
  - **`trusted`**（控制台 WebUI、纯 `private:<ownerQQ>` 私聊、自主成长、自由独处及受信任来源的预约与委派）：放行整机 PowerShell、全盘读写与核心工具（仅锁死 `src/supervisor.ts` 与 `state/identity-anchor.json`）。
  - **`external`**（任何群聊、社交申请、非号主私聊或混批唤醒）：工具声明层 + 钩子/路由双重拦截宿主机终端、核心写入、`trust: "trusted"` 扩展及自演进写工具；**开放聊天、记忆、联网、`trust: "all"` 扩展、日常后台委派 `self_delegate`（根任务回流来源、外部根任务并发 1、子任务回父级、摘要凭据脱敏）与提案箱 `evo_propose`（标 `trustOrigin="external"`）**。
- **双轨后台引擎彻底解耦**：
  - **生活与记忆（`src/life/runner.ts` + `LifeStore`）**：管理自由独处（`free_solo`，默认 3～6 小时自然醒，`self_next_solo` 主动安排优先）、日常后台委派（`life` MCP `self_delegate`/`self_delegate_list`、`delegate_tasks`）、`solo` 自预约与 `04:00` 记忆整理（`memory_consolidate`），跑在 `brain.delegate ?? brain.foreground`，**绝不占 `agy` 成长配额**，归属「生活与记忆」面板。
  - **纯自演进（`src/evolution/runner.ts` + `EvolutionStore`）**：唯一持续自我迭代循环（`evolution_goals`/`evolution_runs` + `state/EVOLUTION.md`），归属「自主成长」面板；`system` 前台仅 3 工具（`sys_introspect`/`evo_propose`/`evo_list`）、生活和委派增加只读 QQ、成长 12 工具，内置 `agy` 配额软熔断、`evo_propose` 秒唤醒与柔性观察窗。
- **动态器官、MCP 瘦身与全真留底**：`extensions/<id>/`（零内存 `SKILL.md` + 双帧 `mcp.ts`）三脑通用、`sys_reload` 0ms 热挂载；前台 5 组内建 MCP Schema 严格 `< 20 KB`；`eval_turns` 全量判 `tool_failed`（上限 500 条）并打标 `git_commit`、`role_hash`（CRLF 归一化）与 `trust_tier`；后台通过 `sys_qq_history_readonly` 无痕反查 QQ 原文。

**2026-12-19 主会话约定**：前台共用一条时间线，按场合分轮。三脑共用结构化事件。Native 按来源选取近期记录，QQ 原话只放入配对的工具结果，跨页按场合和消息 ID 去重。生活经历由 self_state_get 按需查询，切换场合、压缩、重启不自动附加近况，念头独立交接。普通文本不自动对外发送。外部任务只读查来源 QQ，发送及申请处理归前台。后台再委派时继承来源和权限，子任务默认交还父任务，续做使用 `resumeId`。

## 二、不可自改固定边界（Fixed Boundaries）

1. **最小身份锚点（`state/identity-anchor.json`）**：锁定角色名、QQ 归属与 `ownerQQ`，仅号主可在控制台改；其余设定允许前置验收演进。
2. **不死恢复入口（`src/supervisor.ts`）**：禁止 AI 在常规自迭代中改写或绕过。
3. **隐私与凭据底线**：控制台仅绑 `127.0.0.1` + `consoleToken`；全 QQ 通道坚守 `checkKnownSecretLeak`；`config.json`、`state/`、个人 `/roles/*.md` 留在 `.gitignore` 绝不入库。
4. **不可逆外部行为**：已配额度与本机资源允许自主使用；新增付费、注册新账号或未预设公网不可逆发布须经号主授权。

**2026-12-18 自主生活约定**：恢复自由独处，复用 LifeRunner，保留独立成长通道。私人书桌位于 `state/workspace/`。允许休息或延续兴趣，不要求交付、分享或立项。仅受信任的自主独处使用整机权限，外部委派和预约传递原始信任级别。自我整理只采纳直聊、预约、自由独处，工程和委派结果由角色选择性提炼。

## 三、开发口径与自演进作业流（SOP）

1. **职责二分**：日常重活/调研/跑腿走 `self_delegate`（生活与记忆），绝不混入成长账本；自身改进走 `evo_propose` → `evo_begin_run` 冻结 `acceptanceCriteria` 与非 Git 快照。
2. **双通道落地**：
   - **`mode="hot_reload"`**：`extensions/<id>/` 新建 `SKILL.md`/`mcp.ts` + `test.ts`，或精调 `prompts/core.md`（≤ 5 KB，正向精简，不堆工具手册）/ `roles/*.md`；过 `sys_verify(runDryBoot=false)` 后 `sys_reload` 0ms 生效入观测期。
   - **`mode="worktree"`**：仅在隔离 `state/worktrees/evo-<id>` 改 `src/` 并补契约测试；过 `sys_verify(runId)`（`tsc` + 全测 + 干跑探活）后调 `sys_deploy` 由 `Supervisor` `--ff-only` 合入重启。
3. **观测裁决**：对照 `eval_turns` 与 `sys_qq_history_readonly` 调 `evo_review`：达标 `kept`、劣化 `revert`（同步恢复 Git 与非 Git 快照）、样本不足 `extend_window`。
4. **工程纪律**：专用整机下**不加多余人工牢笼**（轻量边界、先以不出事不处理）；每次改码必过 `npm run typecheck` 与 `npm test`，测试**只测外部输入→输出真契约**，不扫源码关键字。

## 四、现行核心约定速查（完整理由见 `docs/DECISIONS.md`）

| 日期 | 主题 | 现行结论 |
| --- | --- | --- |
| 2026-12-10 | 群聊连续引用防互顶 | 透传 `replyTargetIsSelf` 与 `exchangeStreak ≥ 2`，引用型 P1 可保持沉默；不设 bot 黑名单、不关 `autoAtReply`。 |
| 2026-12-10 | 双文件角色卡与门卫直读 | 基础卡 `roles/<名>.md`（SFW 共用）+ 扩展卡 `.ext.md`（仅前台）；门卫直读基础卡（≤3000 字）+ `roleWakeHint`。 |
| 2026-12-10 | 零冗余 Markdown 长期记忆 | `state/memory/` 纯 Markdown 真源 + SQLite FTS5 + 4 无 UUID MCP 工具；原文直查 `nt_msg.db` 与 `eval_turns`。 |
| 2026-12-14 | 夜间爬楼协议与昵称补齐 | sentinel 纯文本分块协议 + `<<<END>>>` 校验；剥离 19 位 `(id:...)`；15 分钟纯内存 TTL 补昵称。 |
| 2026-12-19 | 群聊门禁协议与冷热切换 | 主备和连通测试按模型选协议。Jev 与决策模型走 System One，忽略受置信度控制。聊天模型走 Chat Completions，成功才更新 100 字滚动摘要（20 分钟有效）。冷群 5 分钟或 20 条先到先问。 |
| 2026-12-15 | 全类型卡片与社交申请处理 | 递归兼容全类型 Ark/XML 卡片与脱敏模板库；好友申请/群邀请仅元数据唤醒，经 list/handle 四工具校验处理。 |
| 2026-12-16 | 自演进架构全面重铸 | 废除 `prompt-optimizer`/`solo-runner`/`src/dev` 与只读锁；落地 `Supervisor` + worktree 热发布回滚 + 三主脑 + `TrustTier` + `extensions/` + 持续演进与全真留底。 |
| 2026-12-17 | 运行时加固与锚点分页契约 | QQ 历史实行局部锚点确认、14 KB 预算与 `pendingOlderUnread` 跨页续读；`roleHash` 归一化换行符；`HotReloadCoordinator` 原子合并重载；`memory_consolidate` 如实落盘运行态；主动唤醒严格区分 `TrustTier`。 |
| 2026-12-17 | Pi 底座 Native 主脑、MCP 瘦身与生活/成长分离 | `native` 换装 Pi SDK 成推荐主力（全协议流式 + 原生 MCP 看图 + 零 `SearchTool` 折叠 + `external` 藏宿主机工具），`grok` 仅过渡；5 组前台 MCP `< 20 KB`；日常委派（`self_delegate`）、`solo` 与 `04:00` 整理独立为 `LifeRunner` + `brain.delegate`（不碰 `agy` 配额），与纯自演进 `EvolutionRunner`（`system` 前台 3 / 成长 12）及 `evo_propose` 秒唤醒彻底隔离。 |
| 2026-12-19 | 单一前台与多级委派 | 同场合合并、不同场合分轮。Native 近期历史默认 12 KiB 软预算，QQ 自动页 14 KiB。预取后按回合确认，后台回报按发起者归属。 |
