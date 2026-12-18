# qq-companion 自演进架构规划与开发口径（PLAN.md）

> **核心定位**：运行在专用 Windows 整机上的**自演进数字角色运行时**——保留桌面 NTQQ 原生探针、多模态媒体/卡片与分级注意调度底座，通过「不死守护启动器 + Pi 底座可插拔四槽主脑 + 跨引擎动态器官 + 生活委派与自主成长双轨分离」，让角色既能流畅承担日常聊天与异步调研，又能基于真实留底持续改造自己、生长新工具并在生产观测中优胜劣汰。

## 自主生活与长期记忆（2026-12-18）

- 社交由前台及日常委派处理，个人兴趣与创作由 LifeRunner 的自由独处承接，核心变更由 EvolutionRunner 验证发布。生活通过 `evo_propose` 发起的成长目标以 `free_solo` 标记来源，完成结果回到私人书桌上下文。
- `autonomy.freeSolo` 默认开启，间隔 180～360 分钟、超时 30 分钟，模型默认为日常委派主脑。独处专用 `self_next_solo` 可传入至少 15 分钟后的 ISO 时间。到期预约和记忆整理优先，前台忙时顺延。睡眠期间只积攒念头，醒后按原联系策略交接。暂停自动独处保留预约及手动入口。
- SQLite 保存下次时间、最近摘要、失败次数和精简时间线。自由独处在 `state/workspace/` 进行，注入约 6 KB 近期线索，支持 `threads.md`、`journal.md` 和个人项目。对话仅附近期状态、关注点和目标匹配的分享卡片。夜间 self.md 增量整理排除工程和委派流水。
- 控制台在「生活与记忆」提供手动独处、独立选型、实时输出、书桌与历史检查。GET `/api/life/status`、`/api/life/timeline`，POST `/api/life/solo/run`、`/api/life/solo/cancel`。POST `/api/life/memory-review` 预览关键词命中行，提交 revision、lines 与 apply=true 时先备份再移除所选行。

## 一、核心技术栈

| 层级 | 选型 | 职责 |
| --- | --- | --- |
| **启动器脑干** | `src/supervisor.ts`（零业务依赖 Node 24 进程） | 托管 `src/app.ts`、Worktree `--ff-only` 原子合入热重启、20s `/api/health` 验收、崩溃自动回退并留存 `refs/evolution/failed/*` |
| **后端运行时** | Node 24 原生 TypeScript（`npm start` / `tsc --noEmit`） | 零打包直跑，配合隔离工作树干跑（`QQ_COMPANION_DRY_RUN=1`）实现秒级验证与热切换 |
| **可插拔主脑（四槽）** | `BrainManager`（`native` Pi SDK [推荐主力] / `agy` CLI / `grok` ACP [过渡保留]） | `foreground`（前台）、`delegate`（日常后台委派，默认随前台）、`evolution`（自主成长）、`fallback`（配额不足备用）四槽独立选型与 `HotReloadCoordinator` 原子热切 |
| **双轨后台引擎** | `LifeRunner`（`src/life/runner.ts`）+ `EvolutionRunner`（`src/evolution/runner.ts`） | **生活与记忆**（`self_delegate`、`solo` 预约、`04:00` 记忆整理，不碰 `agy` 配额）与**自主成长**（`evolution_goals`/`runs`、worktree 自改源码、配额熔断与观测裁决）彻底隔离 |
| **动态能力层** | 5 组精简内建 MCP（前台总 Schema `< 20 KB`）+ `extensions/<id>/`（`SKILL.md` + 双帧 `mcp.ts`） | 三大主脑原生通用，零重启热挂载（`sys_reload`） |
| **存储与留底** | `node:sqlite`（`state/companion.sqlite`）+ Markdown 活页纸 + Git | 全真 `eval_turns`（`git_commit` / CRLF 归一化 `role_hash` / 全量工具记录）+ `delegate_tasks` / `self_intents` / `self_thoughts` + `evolution_goals` / `evolution_runs` + `state/EVOLUTION.md` |
| **控制台前端** | 离线零构建 `preact` + `htm` + SSE（9 个工作区） | 对话、评估留底、QQ 通道、供应商与决策、商城表情、长期记忆、**自主成长**、**生活与记忆**、**双脑与角色** |

## 二、固定边界与安全信任模型

- **专用整机内外分级（Per-Turn `TrustTier`）**：
  - `trusted`（控制台 WebUI、纯 `private:<ownerQQ>` 私聊、后台 `EvolutionRunner` 与 `LifeRunner` 委派/独处）：开放整机 PowerShell、全盘读写、自改源码与热部署；
  - `external`（群聊、社交申请、非号主私聊或混批唤醒）：当轮在工具声明层与 `PreToolUse` / HTTP 路由层双重阻断宿主机终端、核心写入、发布/回滚与 `trust: "trusted"` 扩展；开放聊天、记忆、联网、`trust: "all"` 扩展、日常委派 `self_delegate`（带轻量防线：`trustOrigin="external"`、回流锁定原会话 `notifyTargetKey`、外部并发上限 1、摘要走 `checkKnownSecretLeak` 脱敏）与只增提案箱 `evo_propose`。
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
  - **生活委派与自主成长彻底分离**：抽出独立 `LifeRunner` + `LifeStore` 接管 `self_delegate`/`self_delegate_list`、`delegate_tasks`、`solo` 预约与 `04:00` 记忆整理，默认跟随 `brain.delegate ?? brain.foreground`（零触碰 `agy` 成长配额）；`EvolutionRunner` 与「自主成长」回归纯自我迭代（`system` 前台仅 3 工具、后台 12 工具，`evo_propose` 入队即秒唤醒）。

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
- **多会话并行外部委派**：当前外部群聊 `self_delegate` 并发上限维持 `1`；若实际高活跃多群确实出现排队瓶颈，再按需放宽或按群限流。
- **群聊连续引用第 3 轮退回热群门控**：目前靠 `exchangeStreak ≥ 2` 元数据提示与独白收口已够用；若实测仍复发机器人互顶，再升级触发热群门控。
