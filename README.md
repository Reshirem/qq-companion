# qq-companion

面向单人自用 Windows 桌面的精简版数字角色运行时，基于 **Node.js 24 原生 TypeScript**（零打包）与本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接），支持官方 `grok.com` OAuth 订阅与 `~/.grok/config.toml` 自定义中转 profile（如 `grok-4.6` / `grok-4.7` / `grok-4.5`）。

设计原则、观察登记表与阶段演进见 [docs/PLAN.md](docs/PLAN.md)，开发防堆积护栏与安全约定见 [AGENTS.md](AGENTS.md)，角色卡编写说明见 [roles/README.md](roles/README.md)。

---

## 核心能力（Phase 0–3 + 联网搜索已落地）

- **常驻 ACP 引擎（`src/runtime/grok-acp.ts`）**
  - 通过 `_meta.systemPromptOverride` 注入纯净角色提示词（`prompts/core.md` + 角色卡，无编码助手底色）；
  - 支持流式输出、原生 `session/cancel` 中止、`session/set_model` 热切模型与思考档（`low` / `medium` / `high` / `xhigh`）、`/compact` 自定义压缩、会话持久化与 `summary.json` 模型同步；
  - 进程级 `GROK_CONFIG` overlay 自动关闭依赖官方订阅或无关的内置功能，兼容官方订阅与自定义中转；
  - 内置 `300s` 静默超时看门狗、进行中回合快照 `activeTurn`（刷新页面可无缝恢复），并通过 `--plugin-dir` 免信任弹窗挂载本地 stdio MCP 与只读工作区守卫。
- **原生 Windows QQ 通道（`src/qq/`、`scripts/ntqq*`）**
  - 桌面端登录的是角色自己的 QQ，不是号主的号，也不共用；`ownerQQ` 只用来认出号主本人的另一个 QQ。号主偶尔看错窗口时，可能从角色号误发一条消息；
  - 基于本地 NTQQ 数据库读取与运行时探针，直接收发私聊与群聊消息，支持 `qq_send_poke` 戳一戳（含灰条禁引用保护）、回复引用、主动 `@`、Ark 卡片解析、合并转发展开与群成员查询；
  - 唤醒提示词**仅传元数据**，严格隔离 QQ 原始 `id:` 与本地 `seq:`；历史拉取支持增量去重裁剪（会话重置/压缩时自动清空缓存）；
  - 出站执行精确已知密钥 / PEM 私钥检查与纯文本（禁 Markdown / `\uFFFD`）校验（`src/runtime/outbound-guard.ts`）。
- **多模态媒体与商城表情（`src/media/`、`src/qq/market-stickers.ts`）**
  - 支持图片嗅探与规范化、动图抽帧网格、局部高清放大裁剪、基于 `ffmpeg` 的视频故事板抽帧；
  - 支持按链接/包 ID 安装、搜索、预览与发送 QQ 商城表情包。
- **分级注意调度与轻量决策守门员（`src/scheduler/`）**
  - **P1** 强召唤（私聊 / `@` / 回复 / 角色名 / 关键词 / 戳一戳）直通；**P2** 热群防抖；**P3** 冷群聚合与冷却；支持手动睡眠开关、每日作息、失败指数退避与超时后未读复核；
  - `DecisionGate` 支持 `opencode-go`、`opencode-console` 与 `custom` OpenAI JSON 端点，内置冷群单表情零成本快路径、多模态看图决策、策略 400 回退、影子模式（`dryRun`）与故障安全放行；
  - 角色唤醒画像采用**手动提炼**机制：检测角色卡或 `prompts/core.md` SHA-256 变更后在控制台提醒，绝不自动调用 LLM 或泄露角色卡原文。
- **长期记忆与人物档案（`src/memory/`、`src/qq/people.ts`）**
  - 集成 `A_Memorix` 本地长期记忆服务（含 `npm run memory` 生命周期托管），支持去重/覆盖写入与同 QQ 源隔离；
  - 人物档案自动观察群名片、解析昵称/别名提及、支持人工锁定、备注编辑与档案合并。
- **独立联网搜索 MCP（`src/web-search/`）**
  - 提供 `web_search`（支持 `tavily-first` / `deepseek-first` → Bing 回退与缓存 TTL）与 `web_fetch`（拦截本机/私网地址并支持 Tavily Extract 回退）。
- **自主生活双环引擎（`src/life/`）**
  - **后台独处短会话（`SoloLifeRunner`）**：按随机间隔（默认 `3~6h`）、手动触发或 `solo` 自预约启动独立一次性 ACP 会话（**不受 `sleepSchedule` 限制**），不挂载 `qq` MCP（实时消息与未读归前台），仅挂 `web`、`memory`、`life` 与共享 `state/grok-workspace/` 读写，独立可控 `autonomy.readOnlyGuard` 终端守卫；网页正文随后台销毁，仅写入笔记/活动单与精简念头卡片；
  - **后台开发协作（`src/dev/` + `agy` CLI）**：前台不挂开发工具，涉及动手写代码统一经 `kind="solo"` 派给后台自主活动；号主/独处权限（`allow_agy=1`）时按需挂载 5 工具 `dev` MCP（`agy_usage` / `agy_run` / `agy_status` / `agy_list` / `agy_cancel`），非号主群友派单自动禁用 `agy`。支持 `agy usage --json` 双组双窗口软提醒阈值、`agy -p --output-format stream-json` 异步执行与 `--conversation` 续跑，完成后按 `targetKey` 自动回流前台或转 `self_thought`；
  - **前台交接与三档唤醒**：`AttentionScheduler` 按 P1 / P2 / P3 分流唤醒语义并透传 `DecisionGate` 简短放行理由与本地时间/当下状态头；清醒且空闲时自动交接到期 `self_intents` 与符合白名单（私聊默认允许、群聊按白名单勾选）、冷却与「无人回应不连发」规则的 `self_thoughts`。
- **SQLite 评估与反应留底（`src/runtime/eval-store.ts`）**
  - 使用 Node 24 内置 `node:sqlite`（`state/companion.sqlite`）记录主对话、决策门卫与自主生活回合（`solo-life` / `self-intent` / `self-thought`）、token / 缓存命中 / 费用折算、自动异常标记与密钥脱敏，支持人工标评备注与导出 JSONL。
- **离线响应式 WebUI（`src/web/`）**
  - 零构建 `preact` + `htm` 本地静态直出 + SSE 实时推流，提供 **9 个工作区**：**对话**、**评估留底**、**QQ 通道**、**供应商与决策**、**商城表情**、**人物档案**、**长期记忆**、**自主生活**、**运行与角色**。

---

## 内置 stdio MCP 工具（共 29 个）

| MCP 服务 | 源码 | 工具数 | 主要工具 |
| --- | --- | ---: | --- |
| `qq` | `src/qq/mcp-server.ts` | 15（只读 12） | `qq_status`、`qq_list_conversations`、`qq_get_conversation_history`、`qq_send_message`、`qq_send_poke`、`qq_get_group_members`、`qq_get_message_images`、`qq_get_image_detail`、`qq_get_message_video`、`qq_get_forward_msg`、`qq_list_stickers`、`qq_get_sticker_image`、`qq_send_sticker`、`qq_get_person`、`qq_update_person` |
| `life` | `src/life/mcp-server.ts` | 7 | `self_state_get`、`self_state_update`、`self_schedule_create`、`self_schedule_list`、`self_schedule_cancel`、`self_thought_push`、`self_thought_resolve` |
| `memory` | `src/memory/mcp-server.ts` | 5 | `memory_search`、`memory_save`、`memory_replace`、`memory_read`、`memory_forget` |
| `web` | `src/web-search/mcp-server.ts` | 2 | `web_search`、`web_fetch` |

---

## 快速开始

### 前置条件

**必需：**
1. Windows 桌面环境 + **Node.js `>= 24.0.0`**（原生 TypeScript 执行与内置 `node:sqlite`）
2. 本机 `grok` CLI（`irm https://x.ai/cli/install.ps1 | iex`），完成 `grok login` 或在 `~/.grok/config.toml` 配置自定义模型 profile

**按需可选：**
- **原生 QQ 通道**：Python 3 环境并安装 `pip install -r scripts/ntqq-requirements.txt`（`sqlcipher3`、`protobuf`、`pywin32`），以及桌面端 NTQQ；
- **视频抽帧**：系统 `PATH` 中可用的 `ffmpeg` / `ffprobe`；
- **长期记忆**：本地部署的 `A_Memorix` 服务（可由 `npm run memory` 托管）。

### 安装与启动

```powershell
npm install
Copy-Item config.example.json config.json
npm start
```

首次启动会在终端打印本机控制台地址（默认 `http://127.0.0.1:3200`）并自动生成访问令牌（保存在 `state/console-token`）。

### 常用命令

```powershell
npm start                              # 启动主运行时与 WebUI 控制台
npm run memory -- status               # 管理本地 A_Memorix：start | stop | restart | status
npm run typecheck                      # TypeScript 静态类型检查（tsc --noEmit）
npm test                               # 运行全部核心模块单元测试（node --test test/*.test.ts）
npm run smoke:acp                      # 真机 ACP 冒烟测试（调用本机 grok，消耗少量额度）
```

---

## 目录结构

```text
prompts/core.md          # 通用核心协议（硬上限 ≤ 5 KB，当前约 1.6 KB）
roles/                   # 角色卡目录（.gitignore 默认排除个人 *.md，仅保留示例卡与说明）
config.example.json      # 配置模板（复制为 config.json 后使用，不入 Git）
src/
  app.ts                 # 纯组装入口
  config.ts              # 配置加载、密钥收集、systemPrompt 组装
  runtime/               # Grok ACP 运行时、plugin-bundle 守卫、eval-store、outbound-guard、llm-providers
  qq/                    # 原生 NTQQ 通道、消息引用、增量视图、卡片/转发、商城表情、人物档案、MCP 服务
  media/                 # 图片规范化、局部高清裁剪、ffmpeg 视频故事板
  memory/                # A_Memorix 网关、本地服务托管、MCP 服务
  life/                  # SQLite 自我账本、隔离后台独处探索运行器、life MCP 服务
  scheduler/             # P1/P2/P3 三档注意调度、自主交接与 DecisionGate 决策守门员
  web-search/            # 联网搜索 / 网页抓取服务与 MCP 服务
  web/                   # 本地 HTTP/SSE 服务、路由与零构建 Preact/HTM 前端面板
scripts/                 # NTQQ 读库/探针脚本、A_Memorix 启停脚本、ACP 冒烟脚本
test/                    # 与核心模块 1:1 对应的契约单元测试（11 个文件，49 条用例）
docs/PLAN.md             # 架构设计、观察登记表与阶段路线
```

---

## 安全基线

1. 控制台仅监听 `127.0.0.1`，强制校验 `x-console-token` 与 `Host` / `Origin`；
2. QQ 唤醒提示词仅传递定位元数据，不把群聊/私聊正文塞入唤醒脉冲；
3. 出站 QQ 文本执行精确已知密钥 / PEM 私钥检查与纯文本校验；
4. 主会话默认工作在隔离目录并启用只读守卫（禁写外部文件与禁终端命令）；
5. `config.json`、`state/` 与个人 `/roles/*.md` 始终留在 `.gitignore`，严禁提交凭据、QQ 号或私聊记录。
