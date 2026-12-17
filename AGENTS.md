# qq-companion 自演进有机体宪章（AGENTS.md）

本项目是运行在专用 Windows 整机上的**自演进数字角色运行时**：保留高壁垒的桌面 NTQQ 原生探针、多模态媒体/卡片引擎与分级注意调度底座，赋予 AI **可插拔多主脑、单回合动态整机权限、跨引擎动态器官生长（`extensions/`）、隔离工作树自改源码与不死守护热发布恢复**的完整闭环自迭代能力。完整架构见 [docs/PLAN.md](docs/PLAN.md)，历史决策档案见 [docs/DECISIONS.md](docs/DECISIONS.md)。

## 一、核心技术架构

- **不死守护脑干（`src/supervisor.ts`）**：`npm start` 默认入口，零业务模块依赖。负责托管 `src/app.ts`、在退出码 `42` 时执行 `git merge --ff-only` 事务热替换、20s `/api/health` 启动验收与 15s 稳定性观察；启动崩溃或闪退时自动保留 `refs/evolution/failed/*`、回退 `last-good-commit`、恢复非 Git 快照（`roles/`、`config.json`）并写入 `state/crash-recovery.json` 唤醒自修；主目录存在未提交人工改动时安全挂起、绝不覆盖。
- **可插拔三主脑（`src/runtime/`）**：统一 `BrainRuntime` 接口与 `BrainManager` 热切代理，支持三大引擎自由混搭（前台主脑 `brain.foreground`、后台自主演进主脑 `brain.evolution`、配额不足备用主脑 `brain.fallback`）：
  1. **`grok`**：`grok agent stdio` ACP（`cwd = ROOT`，动态 `~/.grok/config.toml` 托管块支持 OpenCode/中转供应商与上游全集 `reasoning_effort`）；
  2. **`agy`**：本机 Antigravity CLI（`Claude Opus 5.5` / `Gemini 4 Neon/Carbon` 等，隔离 `state/agy-brain-<slot>/` 角色宿主 + `--add-dir ROOT` + `--dangerously-skip-permissions` + 实时双组 5h/周配额查询）；
  3. **`native`**：零外部 CLI 依赖的 Node 24 内置多步 Tool-Calling 循环（直连 `llmProviders` 任意 OpenAI 兼容渠道 + 宿主机原语 + 进程内 MCP 桥接）。
- **单回合动态信任门闩（`src/runtime/trust-gate.ts`）**：
  - **`trusted` 回合**（控制台 WebUI、纯 `private:<ownerQQ>` 私聊、后台 `EvolutionRunner` 与 `sys_delegate`）：放行整机 PowerShell、全盘文件读写与全部 `system` 工具（仅锁死 `src/supervisor.ts` 与 `state/identity-anchor.json`）。
  - **`external` 回合**（任何群聊、好友/群申请或混批 QQ 唤醒）：`PreToolUse` 钩子与服务端路由双重拦截宿主机终端、核心目录写入及 `sys_deploy` / `sys_rollback` / `sys_delegate`，但开放聊天、记忆、搜索、`trust: "all"` 动态扩展与只增提案箱 `evo_propose`（自动标记 `trustOrigin="external"`）。
- **跨引擎动态器官（`extensions/` + `src/extensions/registry.ts`）**：统一双帧 stdio MCP 底座（`src/mcp/stdio-server.ts` 自动识别 `Content-Length` 与 `NDJSON`）。每个器官 `extensions/<id>/` 可提供零内存占用的 `SKILL.md` 脚本技能和/或 `mcp.ts` 工具服务，支持 `sys_reload(target="extensions")` 0ms 零重启热挂载且三套主脑原生通用。
- **单主线持续自主演进引擎（`src/evolution/`）**：合并旧独处、开发与自优化为唯一跨会话/跨重启持续目标循环（`evolution_goals`、`evolution_runs`、`delegate_tasks` + 自动渲染 `state/EVOLUTION.md`），内置 `agy` 5h/周配额预留水位软熔断、连续推进步数小憩、空转指数退避、以及 `04:00` 夜间爬楼记忆整理协同。
- **全真留底与只读溯源（`src/runtime/eval-store.ts`、`src/qq/channel.ts`）**：全量工具调用先判定 `tool_failed` 再按预算存盘（上限 500 条、失败调用完整保留），每回合打标 `git_commit`、`role_hash`、`brain_engine`、`trust_tier`；后台可通过 `sys_qq_history_readonly` 无痕反查 QQ 前后文与真实反应，不污染前台未读游标。

## 二、不可自改固定边界（Fixed Boundaries）

1. **最小身份锚点（`state/identity-anchor.json`）**：锁定角色名、QQ 账号归属与 `ownerQQ` 关系，仅号主可通过控制台修改；角色卡其余细节、表达习惯与历史产品策略允许通过前置验收实验自主演进。
2. **不死恢复入口（`src/supervisor.ts`）**：禁止 AI 在常规自迭代中改写或绕过 `src/supervisor.ts`。
3. **隐私与凭据底线**：控制台仅绑 `127.0.0.1` + `consoleToken`；全 QQ 通道坚守 `checkKnownSecretLeak`（禁吐 API Key / Token / PEM 私钥）；`config.json`、`state/`、个人 `/roles/*.md` 留在 `.gitignore` 绝不入库。
4. **不可逆外部行为边界**：已配置配额与专机本地资源允许自主使用；新增付费、注册外部新账号或未经预设的公网不可逆发布须经号主授权。

## 三、自演进标准作业流（SOP）

1. **立项与冻结标准**：通过 `evo_propose` 登记目标，动手修改前必调 `evo_begin_run` 冻结不可篡改的 `acceptanceCriteria`（并自动拍摄 `roles/` + `config.json` 非 Git 快照）。
2. **双通道落地**：
   - **轻量能力与提示词（`mode="hot_reload"`）**：优先在 `extensions/<id>/` 新建 `SKILL.md` / `mcp.ts` + `test.ts`，或精调 `prompts/core.md` / `roles/*.md`；跑通 `sys_verify(runDryBoot=false)` 后调 `sys_reload(target="extensions"|"prompt", runId=...)` 0ms 生效进入观测期。
   - **核心源码改造（`mode="worktree"`）**：仅在 `evo_begin_run` 返回的隔离 `state/worktrees/evo-<id>` 中改写 `src/` 并补契约测试；调 `sys_verify(runId=...)` 跑通 `tsc --noEmit` + 全套测试 + 隔离干跑启动（`QQ_COMPANION_DRY_RUN=1`）；最后调 `sys_deploy(runId, commitMessage)` 交由 `Supervisor` `--ff-only` 原子合入并秒级热重启。
3. **生产观测与优胜劣汰**：进入 `observing` 后，对照 `eval_turns`（按 `gitCommit` / `roleHash`）与 `sys_qq_history_readonly` 真实反应做 `evo_review`：达标固化 `kept`；劣化或报错立刻 `revert` 回滚（同步恢复 Git 与非 Git 快照）；无负面但触发场景不足则 `extend_window` 柔性顺延观察。
4. **验证纪律**：每次代码变更必须通过 `npm run typecheck` 与 `npm test`（`node --test test/*.test.ts` + 扩展测试）；测试坚持只测外部输入→输出真契约，不扫源码关键字。

## 四、现行核心约定速查（完整理由见 `docs/DECISIONS.md`）

| 日期 | 主题 | 现行结论 |
| --- | --- | --- |
| 2026-12-10 | 群聊连续引用防互顶 | 透传 `replyTargetIsSelf` 与 `exchangeStreak ≥ 2` 轮次提示，引用型 P1 允许仅留独白收住；不设静态 bot 黑名单、不关 `autoAtReply`。 |
| 2026-12-10 | 双文件角色卡与门卫直读 | 基础卡 `roles/<名>.md`（SFW 共用）+ 扩展卡 `.ext.md`（仅前台）；门卫直读基础卡（≤3000 字）+ `roleWakeHint`。 |
| 2026-12-10 | 零冗余 Markdown 长期记忆 | `state/memory/` 纯 Markdown 真源 + SQLite FTS5 索引 + 4 个无 UUID MCP 工具；原文直查 `nt_msg.db` 与 `eval_turns`。 |
| 2026-12-14 | 夜间爬楼协议与昵称补齐 | sentinel 纯文本分块协议 + `<<<END>>>` 校验；移除 19 位 `(id:...)` 锚点；15 分钟纯内存 TTL 补昵称。 |
| 2026-12-15 | 群聊门禁滚动摘要与冷热切换 | P2/P3 主路径经对话模型先产 100 字滚动摘要（20m TTL）再判动作，失败回落 System One；冷群 5m/20 条先到先问。 |
| 2026-12-15 | 全类型卡片与社交申请处理 | 递归兼容全类型 Ark/XML 卡片与脱敏模板库；好友申请与群邀请仅元数据唤醒，经 list/handle 四工具实时校验处理。 |
| 2026-12-16 | 自演进架构全面重铸 | 废除 `prompt-optimizer.ts` / `solo-runner.ts` / `src/dev/*` 与静态沙箱；引入 `Supervisor` + `git worktree` 发布回滚 + `grok`/`agy`/`native` 可插拔双脑 + 单回合 `TrustTier` + `extensions/` 通用器官 + 单一持续演进循环与全真留底（修 40 次截断并加版本戳）。 |
| 2026-12-17 | Pi 底座 Native 主脑、MCP 瘦身与生活委派/成长彻底分离 | `native` 主脑换装 `@earendil-works/pi-ai` + `pi-agent-core`（全协议流式 + 原生 MCP 看图 + 零 `SearchTool` 折叠 + `external` 动态隐藏宿主机工具）；5 组 MCP 瘦身；日常后台委派（`life` MCP `self_delegate`/`self_delegate_list`）、`solo` 预约与 `04:00` 爬楼整理彻底独立为 `LifeRunner` + `brain.delegate`（默认随前台，不占 `agy` 成长配额，归属「生活与记忆」面板），与纯自演进 `EvolutionRunner`（`system` 前台 3 工具 / 后台 12 工具）及 `evo_propose` 秒唤醒完全隔离。 |
