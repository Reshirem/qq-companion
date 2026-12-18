# qq-companion

面向单人专用 Windows 整机的**自演进数字角色运行时**：基于 **Node.js 24 原生 TypeScript**（零打包直跑），整合原生桌面 NTQQ 通道、多模态媒体/卡片引擎、分级注意调度、活页纸 Markdown 长期记忆，以及 **Pi SDK 多协议主脑、生活委派与自主成长双轨分离、跨引擎动态扩展器官（`extensions/`）与不死守护热发布恢复**能力。

- 架构设计与现行开发口径：[docs/PLAN.md](docs/PLAN.md)
- 自演进宪章与不可改边界：[AGENTS.md](AGENTS.md)
- 历史功能决策档案：[docs/DECISIONS.md](docs/DECISIONS.md)
- 角色卡编写说明：[roles/README.md](roles/README.md)
- 动态扩展器官规范：[extensions/README.md](extensions/README.md)

---

## 核心能力

- **不死守护脑干与隔离自迭代（`src/supervisor.ts`、`src/evolution/`）**
  - `npm start` 默认启动零业务依赖的 `Supervisor` 托管 `src/app.ts`；
  - 源码改动在隔离 `git worktree` 中通过 `tsc --noEmit` + 全量契约单测 + 干跑健康探针（`QQ_COMPANION_DRY_RUN=1`）后，经 `--ff-only` 原子合入并热重启；
  - 20s `/api/health` 启动验收或 15s 稳定性观察失败时自动回滚至上一健康版本、保留 `refs/evolution/failed/*`、恢复 `roles/` 与 `config.json` 非 Git 快照并唤醒自修；主目录有未提交人工改动时安全挂起、绝不覆盖。
- **可插拔三主脑与四槽路由（`src/runtime/`）**
  - 统一 `BrainRuntime` 与 `BrainManager` 原子热切（`HotReloadCoordinator` 合并忙时重载），支持四槽独立选型：**前台聊天（`brain.foreground`）**、**日常后台委派（`brain.delegate`，默认跟随前台）**、**后台自主成长（`brain.evolution`）**、**配额不足备用（`brain.fallback`）**；
  - **`native`（推荐主力）**：基于 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`，直连任意 `llmProviders`（OpenAI Chat Completions / Responses / Anthropic / Google 与 `opencode-go`），全协议 SSE 流式、双帧 MCP 客户端原生看图（超过 2 轮自动剥离旧图 base64）、零 `SearchTool` 折叠，并按回合信任级别动态隐藏宿主机终端与文件工具；
  - **`agy`（深度自演进主力）**：接入本机 Antigravity CLI，支持双组 5h/周配额预留水位查询与内嵌思考档型号 `--effort` 自动避让；
  - **`grok`（过渡兼容）**：保留 `grok agent stdio` ACP 与 `~/.grok/config.toml` 动态托管块，便于平滑迁移至 `native`。
- **单回合动态信任分级（`src/runtime/trust-gate.ts`）**
  - **`trusted` 回合**（控制台 WebUI、纯 `private:<ownerQQ>` 私聊、后台 `EvolutionRunner` 与 `LifeRunner`）：放行整机 PowerShell、全盘读写与系统能力（仅锁死 `src/supervisor.ts` 与 `state/identity-anchor.json`）；
  - **`external` 回合**（任何群聊、社交申请、非号主私聊或混批唤醒）：工具声明层 + 钩子/路由双重拦截宿主机终端、核心写入、发布回滚与 `trust: "trusted"` 扩展；开放聊天、记忆、联网、`trust: "all"` 扩展、日常后台委派 `self_delegate`（锁定回流原会话、外部并发上限 1、摘要凭据脱敏）与提案箱 `evo_propose`。
- **生活委派与自主成长双轨彻底解耦（`src/life/` vs `src/evolution/`）**
  - **生活与记忆（`LifeRunner` + `LifeStore`）**：专管日常异步委派（`self_delegate`/`self_delegate_list`）、到期 `solo` 自预约与每日 `04:00` 夜间爬楼记忆整理（`memory_consolidate`，如实落盘 `ok`/`error`/`skipped`/`canceled`），默认走 `brain.delegate ?? brain.foreground`，**绝不触碰或抢占 `agy` 自主成长配额**；
  - **自主成长（`EvolutionRunner` + `EvolutionStore`）**：纯粹的跨会话/跨重启自演进引擎（`evolution_goals`、`evolution_runs` + 自动渲染 `state/EVOLUTION.md`），含前置冻结验收标准、配额水位软熔断、`evo_propose` 入队即秒唤醒与生产观测优胜劣汰。
- **原生 Windows QQ 通道与媒体/卡片引擎（`src/qq/`、`src/media/`、`scripts/ntqq*`）**
  - 桌面端登录角色自己的 QQ（`ownerQQ` 用于识别号主本人另一个 QQ）；直接收发私聊/群聊、戳一戳、回复引用、`@`、全类型 Ark/XML 卡片解析与脱敏模板库（9 模式发卡）、合并转发展开、好友申请与群邀请元数据唤醒处理；
  - 历史拉取采用**局部锚点已读确认（partial anchored read-ack）**、单页上限 40 条与 14 KB 预算，跨页续读持久化 `pendingOlderUnread`；出站坚持已知密钥 / PEM 私钥检查与纯文本（私聊号主除外）校验；
  - 多模态支持图片规范化、动图抽帧网格、局部高清裁剪、基于 `ffmpeg` 的视频故事板与 QQ 商城表情包安装搜索。
- **分级注意调度与滚动摘要门禁（`src/scheduler/`）**
  - **P1** 强召唤直通（含连续引用防互顶轮次提示）；**P2** 热群防抖；**P3** 冷群 5m / 20 条先到先问；支持睡眠作息与指数退避；
  - `DecisionGate` 主路径经对话模型先产 ≤100 字滚动摘要（20m TTL）再判 `wake`/`defer`/`ignore`，失败回落 `System One`（支持冷群单表情零成本快路径），直读 SFW 基础角色卡（≤3000 字）与 `roleWakeHint`。
- **零冗余 Markdown 长期记忆与联网搜索（`src/memory/`、`src/web-search/`）**
  - 长期记忆真源为 `state/memory/` 纯 Markdown 活页纸（`self.md`、`scopes/`、`people/` 含 YAML-lite frontmatter、`diary/`），配合 SQLite FTS5 `trigram` 派生索引，无需额外常驻记忆服务；
  - 独立 `web` MCP 提供 `web_search`（Tavily / DeepSeek → Bing 回退与缓存）与 `web_fetch`（拦截本机/私网地址并支持 Tavily Extract 回退）。
- **跨引擎动态器官（`extensions/`）与离线工作台（`src/web/`）**
  - `extensions/<id>/` 支持零内存 `SKILL.md` 脚本技能与双帧 `mcp.ts` 工具，`sys_reload(target="extensions")` 0ms 热挂载；
  - 零构建 `preact` + `htm` + SSE 离线控制台，提供 **9 个工作区**：**对话**、**评估留底**、**QQ 通道**、**供应商与决策**、**商城表情**、**长期记忆**、**自主成长**、**生活与记忆**、**双脑与角色**。

---

## 内置 stdio MCP 工具（5 组：前台 38 个 / 总计 47 个）

统一基于双帧 `src/mcp/stdio-server.ts`（同时兼容 `Content-Length` 与 `NDJSON`），前台 5 组总线上 Schema 体积控制在 **`< 20 KB`**：

| MCP 服务 | 源码 | 工具数 | 主要工具 |
| --- | --- | ---: | --- |
| `qq` | `src/qq/mcp-server.ts` | 20 | `qq_status`、`qq_list_conversations`、`qq_get_conversation_history`、`qq_send_message`、`qq_send_poke`、`qq_get_group_members`、`qq_get_message_images`、`qq_get_image_detail`、`qq_get_message_video`、`qq_get_forward_msg`、`qq_list_stickers`、`qq_get_sticker_image`、`qq_send_sticker`、`qq_list_friend_requests`、`qq_handle_friend_request`、`qq_list_group_invites`、`qq_handle_group_invite`、`qq_get_card_detail`、`qq_list_card_templates`、`qq_send_card` |
| `life` | `src/life/mcp-server.ts` | 9 | `self_state_get`、`self_state_update`、`self_schedule_create`、`self_schedule_list`、`self_schedule_cancel`、`self_thought_push`、`self_thought_resolve`、`self_delegate`、`self_delegate_list` |
| `memory` | `src/memory/mcp-server.ts` | 4 | `memory_index`、`memory_read`、`memory_search`、`memory_note` |
| `web` | `src/web-search/mcp-server.ts` | 2 | `web_search`、`web_fetch` |
| `system` | `src/system/mcp-server.ts` | 前台 3 / 后台 12 | 前台：`sys_introspect`、`evo_propose`、`evo_list`；后台自演进追加：`sys_eval_query`、`sys_qq_history_readonly`、`evo_begin_run`、`evo_checkpoint`、`evo_review`、`sys_verify`、`sys_reload`、`sys_deploy`、`sys_rollback` |

> 可通过 `extensions/<id>/` 随时热生长自定义 `SKILL.md` / `mcp.ts` 扩展器官。

---

## 快速开始

### 前置条件

**必需：**
1. Windows 桌面环境 + **Node.js `>= 24.0.0`**（原生 TypeScript 执行与内置 `node:sqlite`）
2. 至少配置一套可用主脑：
   - **推荐**：任意 OpenAI / Anthropic / Google / OpenCode Go API 渠道（在控制台「供应商与决策」填写即可启用 `native` Pi 主脑，**零外部 CLI 依赖**）；
   - **按需可选**：本机 `agy` CLI（用于高难深度自演进）；或 `grok` CLI（过渡兼容）。

**按需可选：**
- **原生 QQ 通道**：Python 3 环境并安装 `pip install -r scripts/ntqq-requirements.txt`（`sqlcipher3`、`protobuf`、`pywin32`），以及桌面端 NTQQ；
- **视频抽帧**：系统 `PATH` 中可用的 `ffmpeg` / `ffprobe`。

### 安装与启动

```powershell
npm install
Copy-Item config.example.json config.json
npm start
```

首次启动会在终端打印本机控制台地址（默认 `http://127.0.0.1:3200`）与访问令牌（保存在 `state/console-token`）。

### 常用命令

```powershell
npm start                # 通过不死守护 Supervisor 启动主运行时与 WebUI 控制台（推荐）
npm run start:worker     # 直接启动 Worker（不经 Supervisor，仅本地调试用）
npm run typecheck        # TypeScript 静态类型检查（tsc --noEmit）
npm test                 # 运行全部契约单元测试（node --test test/*.test.ts）
npm run smoke:acp        # 可选：真机 Grok ACP 冒烟测试
```

---

## 目录结构

```text
AGENTS.md                # 自演进有机体宪章、不可改边界与现行约定速查
prompts/core.md          # 通用核心协议（精简正向，硬上限 ≤ 5 KB）
roles/                   # 双文件角色卡目录（.gitignore 排除个人 *.md，仅留示例与说明）
extensions/              # 跨引擎动态生长器官目录（SKILL.md + 双帧 mcp.ts）
config.example.json      # 配置模板（复制为 config.json 后使用，不入 Git）
src/
  supervisor.ts          # 零业务依赖不死守护启动器（热发布 / 探活 / 崩溃回滚）
  app.ts                 # Worker 纯组装入口
  config.ts              # 配置加载、四槽多脑规范、密钥收集与 systemPrompt 组装
  runtime/               # BrainManager、Pi Native / Agy / Grok 驱动、MCP 客户端、TrustTier、EvalStore、出站守卫
  evolution/             # EvolutionRunner、EvolutionStore、Git Worktree 预检与身份锚点/快照
  life/                  # LifeRunner、LifeStore（委派/预约/念头）、04:00 夜间爬楼记忆整理与 life MCP
  extensions/            # ExtensionRegistry 动态器官扫描与热重载
  mcp/                   # 统一双帧 stdio MCP 底座（Content-Length + NDJSON）
  system/                # 自省、自演进与只读溯源 system MCP 服务
  qq/                    # 原生 NTQQ 通道、锚点分页、卡片/模板库、转发、社交申请、商城表情与 qq MCP
  media/                 # 图片规范化、局部高清裁剪、ffmpeg 视频故事板
  memory/                # Markdown 活页纸长期记忆、SQLite FTS5 索引与 memory MCP
  scheduler/             # P1/P2/P3 三档注意调度、滚动摘要门禁（chat-gate / DecisionGate）
  web-search/            # 联网搜索 / 网页抓取服务与 web MCP
  web/                   # 本地 HTTP/SSE 服务、分域路由与 9 页零构建 Preact/HTM 控制台
scripts/                 # NTQQ 读库/探针/VFS 脚本与可选冒烟脚本
test/                    # 14 个核心模块契约测试文件（88 条用例）
docs/
  PLAN.md                # 架构演进规划、现行开发口径与暂不做观察项
  DECISIONS.md           # 完整历史功能决策档案
```

---

## 安全基线

1. 控制台仅监听 `127.0.0.1`，强制校验 `x-console-token` 与 `Host` / `Origin`；
2. 严格执行单回合 `TrustTier` 分级：仅控制台、纯 `private:<ownerQQ>` 私聊与后台运行器享 `trusted` 整机权限，任何群聊或混批唤醒降为 `external`；
3. 不可改固定边界：`src/supervisor.ts` 与 `state/identity-anchor.json` 禁止 AI 常规改写；
4. QQ 唤醒提示词仅传递定位元数据，出站执行精确已知密钥 / PEM 私钥检查（`checkKnownSecretLeak`）；外部群聊 `self_delegate` 强制锁定原会话回流、并发上限 1 并脱敏摘要；
5. `config.json`、`state/` 与个人 `/roles/*.md` 始终留在 `.gitignore`，严禁提交凭据、QQ 号或私聊记录。
