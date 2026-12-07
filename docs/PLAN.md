# qq-companion 重构规划与演进路线

> **核心定位**：不在旧仓库背负历史债务做 1:1 复刻，而是在全新目录（`C:\DSHQQ\qq-companion`）回归「桌面数字角色」初衷——以本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接 + `grok-4.7`）为核心引擎，优先用旗舰模型原生能力做减法，内置评估与反应留底，**一边真机实测一边增量拼接**。

---

## 一、锁定技术栈

| 层级 | 最终选型 | 理由 |
| --- | --- | --- |
| **后端** | **Node.js 24 原生 TypeScript**（直接 `node src/app.ts` 零打包执行，`tsc --noEmit` 静态校验） | 异步 I/O 编排最契合；天然无缝复用旧项目最值钱的 QQ/媒体/记忆 JS 模块；强类型契约防止状态机和 ACP 字段腐烂 |
| **主代理运行时** | **`grok agent stdio`（ACP JSON-RPC 2.0 常驻长连接）** | `_meta.systemPromptOverride`（512 KiB）彻底消除编码底色；`session/set_model` 毫秒热切 4.7/4.6 与思考档；原生 `session/cancel`；`--plugin-dir` 免信任弹窗挂 MCP；直吃 `grok.com` OAuth 订阅池 |
| **持久化与留底** | **`node:sqlite`**（`state/companion.sqlite`，含 `eval_turns` 留底表并支持导出 JSONL）+ `config.json` + 原子写 `state/runtime.json` | 零 C++ 编译依赖，支持控制台毫秒级按模型/思考档/标记筛选与对比 |
| **前端工作台** | **零构建本地响应式组件（`preact` + `htm` 离线静态直出）+ SSE 实时推流** | 追求直观与可操作性，按工作区拆独立小模块，彻底告别旧项目数千行拼字符串 `console.js` |
| **测试** | **`tsc --noEmit` + 少量核心模块 `node --test` + 真机冒烟 `scripts/smoke-acp.ts`** | 告别 80 个脆弱白盒脚本，测真契约与真机链路 |

---

## 二、防堆积硬护栏与安全底线

- **四条防堆积护栏**（已写入 [AGENTS.md](../AGENTS.md)）：
  1. `prompts/core.md` 硬上限 **≤ 5 KB**；模型单次偶发失误只记录留底，**同类问题复现 ≥ 3 次**才允许改规则/加代码。
  2. `test/` 严格按核心模块 **1 对 1 封顶**，只测输入→输出契约，禁止扫 HTML/源码关键字与重 Mock。
  3. 按职责正常分模块（不设单文件行数红线），`src/app.ts` 保持纯组装，前端按工作区拆独立模块。
  4. 新能力先过一票否决：**`grok-4.7` 或 `grok` CLI 原生能不能做到？能做到就不写代码。**
- **五条安全底线（~100 行，不过度防御）**：
  1. 仅绑 `127.0.0.1` + 单 `consoleToken` + `Host`/`Origin` 校验；
  2. QQ 唤醒只传元数据不塞正文；
  3. QQ 出站精确密钥/PEM 私钥与纯文本检查；
  4. 主会话隔离工作目录 + 禁写/禁终端守卫；
  5. `config.json` 与 `state/` 留在 `.gitignore`。

---

## 三、架构总览

```mermaid
flowchart LR
  User["号主浏览器"] --> Web["极简工作台 (Preact+HTM / SSE)"]
  QQ["桌面 QQ (Phase 1 接入)"] --> Sched["注意调度器 (P1直通 / P2·P3门卫)"]
  Sched -->|"P2/P3 被动群聊"| Gate["轻量决策守门员 (decision-gate)"]
  Gate -->|"放行 / 故障安全放行"| Runtime["GrokAcpRuntime (grok agent stdio)"]
  Sched -->|"P1 强召唤直通"| Runtime
  Web --> Runtime
  Runtime <-->|"ACP JSON-RPC (systemPromptOverride / set_model / cancel)"| Grok["grok-4.7 / 4.6 (grok.com OAuth)"]
  Grok <-->|"--plugin-dir (免信任弹窗)"| MCP["stdio MCP (qq / memory / dev)"]
  MCP --> QQ
  MCP --> Mem["A_Memorix (Phase 3 接入)"]
  Runtime --> DB["SQLite (eval_turns + 账本)"]
  Gate --> DB
```

---

## 四、「暂不做 / 先观察 Grok 4.7 默认表现」登记表

| 原项目能力 | 旧复杂度 | 暂不做理由 | 后续加回的客观触发条件（看留底决定） |
| --- | --- | --- | --- |
| **34 KB 提示词微操补丁**（拆泡/糊图/防说教/清红点等） | 13 模块 / 34 KB | 实测 `grok-4.7` 仅靠极简协议即具备稳定角色定力与篇幅节奏 | 连续 3 天留底出现同一类稳定坏习惯（≥ 3 次）再加 1 句正向原则 |
| **`decision-service` 外围子模块**（记忆粗筛/表情预筛/画像缓存） | 原 2,805 行中约 75% | **保留群聊成本守门员（`decision-gate`）在 Phase 1 精简落地**；其余随对应阶段按需评估 | Phase 3/4 迁入对应模块且成本明显偏高时再挂 |
| **`compaction-drift.mjs` 自动检测钩子** | 516 行 + DSH 插件 | 先观察 4.7 配合原生自动压缩（已于 `~/.grok/config.toml` 设为 `[model."grok-4.7"] context_window=180000 / auto_compact_threshold_percent=83` 约 150k 触发、避开 200k 2× 费率 + `use_concise=true` + `[features] compaction_mode="segments" / compaction_detail="minimal"`；并在 `grok-acp.ts` 进程级关闭依赖订阅与无关内置功能：`image_gen`/`video_gen`/`backend_tools`/`web_fetch`/`memory_v2`/`turn_summary`/`session_recap`/`title_refresh`/`feedback`/`ask_user_question`/`codebase_indexing`，保留工作区写文件与子代理，确保官方订阅与自定义中转无缝切换）与 `/compact <生活回忆指引>` 的自然表现 | 若压后上下文仍常高于 55k 或耗额偏快，下调触发线到 120k（`160000×75%`）或改 `compaction_mode="summary"`；若压后忘近期细节过多，将 `compaction_detail` 调回 `balanced`；若多轮压缩后出现口癖 >70% 再加校准 |
| **热群被动连发退避（`passiveFollowupStreak`）** | 嵌入调度 | 先看 4.7 + 决策门卫能否自然闭嘴收尾 | 留底显示与他 bot 陷入 >4 轮无意义互捧再加简单退避 |
| **冷群 P3 余光 & 二次补提醒（`unreadFollowup`）** | 复杂队列状态机 | 先跑通 P1 + P2 核心体验 | 真实使用中出现明显漏回后再按需补 |
| **独立调研子代理 & 自研 `web-search.js`** | 插件 + 501 行 | `grok` 原生自带后端 Web/X 搜索、`/deep-research` 与子代理 | 中文检索明显不够用时再外挂轻量调研 MCP |
| **Windows 桌面键鼠 & 后台浏览器** | DSH 专属插件 | 本次明确暂不复原 | 需要时以独立 stdio MCP 外挂 |
| **DSH 全家桶**（15 个插件 / `dsh-client` 等） | 3,000+ 行 | 完全由 `GrokAcpRuntime` 替代 | 不再引入 |
| **黑话/表情学习 & 商城表情 & `dev-worker`** | ~3,500 行 | 待核心闭环稳定后再按需平移 | Phase 3–4 视留底与需求逐项拼入 |

---

## 五、分阶段演进路线

### Phase 0（当前）：常驻 ACP + SQLite 留底 + 极简直观直聊台（不连 QQ）
- `src/config.ts`、`src/runtime/plugin-bundle.ts`、`src/runtime/grok-acp.ts`、`src/runtime/eval-store.ts`、`src/runtime/outbound-guard.ts`
- `src/web/server.ts` + `src/web/public/`（三大清晰工作区：**对话**、**评估留底**含一键人工标评与导出 JSONL、**运行与角色**）
- 验收目标：实测常驻 ACP 零冷启流式对话、热切 `grok-4.7`/`grok-4.6` 与 `low/medium/high`、原生 `session/cancel`、`/compact`，并由你亲自输入各类测试样本通过 `eval_turns` 留底观察 4.7 的真实反应与抗拒表现。

### Phase 1：最小 QQ 文本闭环 + 轻量决策成本守门员
- 干净复用旧项目原生 QQ 通道（`native-qq` / `native-reminders` / `qq-message-reference`）；
- 通过 `--plugin-dir` 挂极简 `qq` stdio MCP（列会话、读历史、发纯文本/回复引用、戳一戳）；
- 接入 P1（直通）+ P2（热群防抖）调度 + 精简版 `decision-gate.ts`（复用 `llmProviders` 廉价决策模型挡住高密群无效唤醒、保护旗舰周额度，拦截与放行同样写入 `eval_turns` 留底）。

### Phase 2：多模态看图 / 视频抽帧 / 合并转发 / 卡片 / 表情包
- 复用验证成熟的 `media-normalize`、`media-detail`、`media-video`、`qq-card`、`forward` 与表情库发送。

### Phase 3：长期记忆（A_Memorix）+ 人物画像（`qq-people`）
- 先挂载 `a-memorix-gateway` 与 `mcp-memory-safe` + `qq-people`；观察 `grok-4.7` 主动读写记忆是否已够用，确有遗漏再补直调版每日整理。

### Phase 4：按留底数据按需扩展
- 视真实运行数据按需选择：黑话/表情学习、冷群 P3 / 定时自由活动、`dev-worker`（支持 `opencode` / `grok` / `agy`）、外挂浏览器或桌面 MCP。
