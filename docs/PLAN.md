# qq-companion 自演进架构规划（PLAN.md）

> **核心定位**：运行在专用 Windows 整机上的**自演进数字角色运行时**——保留桌面 NTQQ 原生探针、多模态媒体卡片与分级注意调度底座，通过「不死守护启动器 + 可插拔多主脑 + 跨引擎动态器官 + 单一持续自主演进引擎」，让角色能基于真实聊天经历与好奇心持续改造自己、生长新工具并在生产观测中优胜劣汰。

## 一、核心技术栈

| 层级 | 选型 | 职责 |
| --- | --- | --- |
| **启动器脑干** | `src/supervisor.ts`（零业务依赖 Node 24 进程） | 托管 Worker、Worktree `--ff-only` 原子合入热重启、20s `/api/health` 验收、崩溃自动回退并留存 `refs/evolution/failed/*` |
| **后端运行时** | Node 24 原生 TypeScript（`node src/supervisor.ts` / `tsc --noEmit`） | 零打包直跑，配合隔离工作树干跑（`QQ_COMPANION_DRY_RUN=1`）实现秒级验证与热切换 |
| **可插拔主脑** | `BrainManager`（`grok` ACP / `agy` CLI / `native` API） | 前台与后台演进大脑独立选型、跨引擎接力热切、配额不足自动切换备用大脑 |
| **动态能力层** | `extensions/<id>/`（通用 `SKILL.md` + 双帧 `mcp.ts`） | 三大主脑原生通用，零重启热挂载（`sys_reload`） |
| **存储与留底** | `node:sqlite`（`state/companion.sqlite`）+ Markdown 活页纸 + Git | 全真 `eval_turns`（含 `git_commit` / `role_hash` / 全量工具记录）+ `evolution_goals` / `evolution_runs` + `state/EVOLUTION.md` |
| **控制台前端** | 离线零构建 `preact` + `htm` + SSE | 对话、评估留底、QQ 通道、供应商与决策、商城表情、长期记忆、**自主成长**、生活与记忆、**双脑与角色** |

## 二、固定边界与安全信任模型

- **专用整机内外分级（Per-Turn `TrustTier`）**：
  - `trusted`（控制台、纯 `private:<ownerQQ>` 私聊、后台演进与异步委派）：整机 PowerShell、全盘读写、自改源码、热部署；
  - `external`（群聊、社交申请、非号主私聊或混批唤醒）：当轮物理阻断宿主机终端、核心写入与发布工具，仅开放聊天、记忆、联网、`trust: "all"` 扩展与 `evo_propose` 提案采集。
- **固定不可自改边界**：`src/supervisor.ts` 恢复脑干、`state/identity-anchor.json` 最小身份锚点、QQ 出站密钥防泄检查（`checkKnownSecretLeak`）、以及未经授权的付费/公网不可逆操作。

## 三、演进历程

- **Phase 0–3（底座奠基）**：完成原生 NTQQ VFS 解密与探针、分级注意调度（P1/P2/P3）、对话模型滚动摘要门禁、多模态媒体与全类型卡片、活页纸长期记忆（Markdown + FTS5）、独立联网搜索与离线工作台。
- **Phase 4（2026-12-16 自演进架构全面重铸）**：
  - 整块移除旧枷锁（无工具 `prompt-optimizer.ts`、随机 `solo-runner.ts`、孤岛 `src/dev/*` 与静态工作区只读锁）；
  - 落地 `src/supervisor.ts` + `src/evolution/worktree.ts` + `src/evolution/identity-anchor.ts`（Git + 非 Git 配对快照原子回滚）；
  - 落地 `BrainRuntime` 三主脑驱动（`grok` / `agy` / `native`）、`src/runtime/trust-gate.ts` 与统一双帧 `src/mcp/stdio-server.ts`；
  - 落地 `extensions/` 动态器官库、`src/system/mcp-server.ts` 与单主线持续自主循环 `src/evolution/runner.ts`（含配额水位保护阀、冻结验收条件与柔性观察窗）；
  - 修复 `eval-store.ts` 40 次工具截断漏报缺陷，补齐 `git_commit` / `role_hash` 版本戳与后台无痕只读 QQ 历史反查。
