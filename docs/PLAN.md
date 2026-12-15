# qq-companion 重构规划与演进路线

> **核心定位**：不在旧仓库背负历史债务做 1:1 复刻，而是以独立精简仓库回归「桌面数字角色」初衷——以本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接，支持 `grok-4.6` / `grok-4.7` 官方订阅与自定义中转）为核心引擎，优先用旗舰模型原生能力做减法，内置评估与反应留底，**一边真机实测一边增量拼接**。

---

## 一、锁定技术栈

| 层级 | 最终选型 | 理由 |
| --- | --- | --- |
| **后端** | **Node.js 24 原生 TypeScript**（直接 `node src/app.ts` 零打包执行，`tsc --noEmit` 静态校验） | 异步 I/O 编排契合；强类型契约防止状态机和 ACP 字段腐烂 |
| **主代理运行时** | **`grok agent stdio`（ACP JSON-RPC 2.0 常驻长连接）** | `_meta.systemPromptOverride`（512 KiB）彻底消除编码底色；`session/set_model` 毫秒热切 `grok-4.7` / `4.6` / `4.5` 与思考档；原生 `session/cancel`；`--plugin-dir` 免信任弹窗挂 MCP；兼容 `grok.com` OAuth 与自定义中转 profile |
| **持久化与留底** | **`node:sqlite`**（`state/companion.sqlite`，含 `eval_turns` 留底表并支持导出 JSONL）+ `config.json` + 原子写 `state/runtime.json` | 零 C++ 编译依赖，支持控制台毫秒级按模型/思考档/标记筛选与对比 |
| **前端工作台** | **零构建本地响应式组件（`preact` + `htm` 离线静态直出）+ SSE 实时推流** | 直观可操作，按工作区拆独立小模块，支持刷新恢复进行中回合（`activeTurn`） |
| **测试** | **`tsc --noEmit` + 核心模块 1:1 `node --test` + 真机冒烟 `scripts/smoke-acp.ts`** | 只测外部输入→输出真契约，拒绝脆弱白盒脚本 |

---

## 二、防堆积硬护栏与安全底线

- **四条防堆积护栏**（详见 [AGENTS.md](../AGENTS.md)）：
  1. `prompts/core.md` 硬上限 **≤ 5 KB**（经 `grok-4.6` 真机消融精简后当前约 **1.6 KB**）；模型单次偶发失误只记录留底，**同类问题复现 ≥ 3 次**才允许改规则/加代码。
  2. `test/` 严格按核心模块 **1 对 1 封顶**（当前 11 个测试文件 / 49 条用例），只测输入→输出契约，禁止扫 HTML/源码关键字与重 Mock。
  3. 按职责正常分模块（不设单文件行数红线），`src/app.ts` 保持纯组装，前端按工作区拆独立模块。
  4. 新能力先过一票否决：**Grok 旗舰模型或 `grok` CLI 原生能不能做到？能做到就不写代码。**
- **五条安全底线（不过度防御）**：
  1. 仅绑 `127.0.0.1` + 单 `consoleToken` + `Host`/`Origin` 校验；
  2. QQ 唤醒只传元数据不塞正文；
  3. QQ 出站精确密钥/PEM 私钥与纯文本检查；
  4. 主会话隔离工作目录 + 禁写/禁终端守卫；
  5. `config.json`、`state/` 与个人 `/roles/*.md` 留在 `.gitignore`。

---

## 三、架构总览

```mermaid
flowchart LR
  User["号主浏览器"] --> Web["离线工作台 (Preact+HTM / SSE / 8 面板)"]
  QQ["桌面 NTQQ (读库 + 探针)"] --> Sched["注意调度器 (P1直通 / P2热群 / P3冷群)"]
  Sched -->|"P2/P3 被动群聊"| Gate["轻量决策守门员 (decision-gate)"]
  Gate -->|"放行 / 故障安全放行"| Runtime["GrokAcpRuntime (grok agent stdio)"]
  Sched -->|"P1 强召唤直通"| Runtime
  Web --> Runtime
  Runtime <-->|"ACP JSON-RPC (systemPromptOverride / set_model / cancel)"| Grok["Grok 4.6 / 4.7 (OAuth 或自定义中转)"]
  Grok <-->|"--plugin-dir (免信任弹窗 + 只读守卫)"| MCP["stdio MCP (qq / memory / web)"]
  MCP --> QQ
  MCP --> Media["媒体规范化 / ffmpeg / 商城表情"]
  MCP --> Mem["本地 Markdown 活页纸记忆 + SQLite FTS5"]
  MCP --> WebSearch["Tavily / DeepSeek / Bing 检索"]
  Runtime --> DB["SQLite (eval_turns)"]
  Gate --> DB
```

---

## 四、「暂不做 / 先观察与演进登记表」

| 原项目能力 | 旧复杂度 | 当前状态 | 说明 / 后续触发条件（看留底决定） |
| --- | --- | --- | --- |
| **34 KB 提示词微操补丁**（拆泡/糊图/防说教/清红点等） | 13 模块 / 34 KB | **持续不引入** | `prompts/core.md` 已通过 `grok-4.6` 真机消融精简至 **`1.6 KB`**；同类坏习惯在留底复现 ≥ 3 次才加 1 句正向原则 |
| **`decision-service` 外围子模块**（记忆粗筛/表情预筛等） | 原 2,805 行中约 75% | **精简落地** | 保留群聊成本守门员（`decision-gate.ts`），移除手动画像提炼链路，按 `useBaseRoleCard` 直读双文件角色卡中的 SFW 基础卡（`roles/<名>.md`，不含 `.ext.md`，上限 `3,000` 字）+ 可选 `roleWakeHint`；其余粗筛暂不引入 |
| **`compaction-drift.mjs` 自动检测钩子** | 516 行 + DSH 插件 | **暂不做（观察中）** | 依赖 `~/.grok/config.toml` 原生自动压缩（如 `context_window=180000 / auto_compact_threshold_percent=83`、`compaction_mode="segments" / compaction_detail="minimal"`）与 `/compact <生活回忆指引>`；`grok-acp.ts` 通过进程级 `GROK_CONFIG` overlay 关闭 `image_gen`、`video_gen`、`backend_tools`、`web_fetch`、`feedback`、`send_feedback_tool`、`ask_user_question`、`turn_summary`、`session_recap`、`title_refresh`、`codebase_indexing`。若压后上下文常高于 55k 或口癖漂移 >70% 再校准 |
| **热群被动连发退避（`passiveFollowupStreak`）** | 嵌入调度 | **暂不做（观察中）** | 留底显示与其他 bot 陷入 >4 轮无意义互捧再加简单退避 |
| **冷群 P3 聚合** | 复杂队列状态机 | **已精简落地** | `attention.ts` 已支持 P1 直通 / P2 热群防抖 / P3 冷群聚合冷却、睡眠作息、失败指数退避与超时未读复核 |
| **独立联网搜索 `web` MCP** | 插件 + 501 行 | **已精简落地** | 因进程级关闭了依赖官方订阅的 `backend_tools` / `web_fetch` 以兼容中转，补回了轻量 `src/web-search/` MCP（Tavily / DeepSeek → Bing 回退 + `web_fetch`） |
| **商城表情包** | 嵌入旧项目 | **已精简落地** | `src/qq/market-stickers.ts` + 控制台「商城表情」面板 |
| **黑话/表情自动学习 & `dev-worker`** | ~3,500 行 | **暂不做** | 视真实留底与使用需求在 Phase 4 按需评估 |
| **Windows 桌面键鼠 & 后台浏览器** | DSH 专属插件 | **暂不做** | 需要时以独立 stdio MCP 外挂 |
| **DSH 全家桶**（15 个插件 / `dsh-client` 等） | 3,000+ 行 | **永久废弃** | 已完全由 `GrokAcpRuntime` 替代 |

---

## 五、分阶段演进路线

### Phase 0（已完成）：常驻 ACP + SQLite 留底 + 直聊工作台
- `src/config.ts`、`src/runtime/plugin-bundle.ts`、`src/runtime/grok-acp.ts`、`src/runtime/eval-store.ts`、`src/runtime/outbound-guard.ts`
- `src/web/server.ts` + `src/web/public/`（零构建 `preact` + `htm` + SSE 实时推流）
- 后续实测增强：支持自定义中转 profile 与 `summary.json` 模型同步；新增 `300s` 静默超时看门狗；WebUI 刷新通过 `GET /api/status` 的 `activeTurn` 无缝恢复进行中流式回合；`prompts/core.md` 引入极短第一人称内心独白收尾，避免 `grok-4.6` 空回复触发 CLI 15 次 `empty_response` 重试。

### Phase 1（已完成）：原生 QQ 文本闭环 + 分级调度 + 轻量决策守门员
- 原生 NTQQ 通道（`src/qq/` + `scripts/ntqq*`）与 `qq` stdio MCP（元数据唤醒、`id:` / `seq:` 隔离、增量历史裁剪、戳一戳灰条防引用、`isOwner` 与群主区分）。桌面端登录号只属于角色，`ownerQQ` 是号主自己的另一个 QQ，不是共用账号；偶发 `isSelf` 误发是号主看错窗口。
- 注意调度器（`src/scheduler/attention.ts`：P1/P2/P3、睡眠作息、失败指数退避、超时未读复核）；
- 轻量决策守门员（`src/scheduler/decision-gate.ts` + `src/runtime/llm-providers.ts`：支持 `opencode-go` / `opencode-console` / `custom`、冷群单表情快路径、策略 400 回退、影子模式、手动角色画像提炼与过期提醒）。

### Phase 2（已完成）：多模态看图 / 视频抽帧 / 合并转发 / 卡片 / 商城表情
- `src/media/`（`normalize.ts`、`detail.ts`、`video.ts`、`ffmpeg.ts`）；
- `src/qq/`（`card.ts`、`forward.ts`、`media-refs.ts`、`media-service.ts`、`native-media.ts`、`market-stickers.ts`）；
- 决策门卫同步支持拉取未读图片/表情做多模态判断。

### Phase 3（已完成）：本地活页纸长期记忆 + 独立联网搜索
- `src/memory/`（`store.ts`：以 `state/memory/` 纯 Markdown 为真源、SQLite FTS5 `trigram` + `LIKE` 回退派生索引、`mcp-server.ts` 4 个无 UUID 工具；`people/<userId>.md` 支持可选 frontmatter 身份字段并在读历史时轻量附带熟人提示，已合并移除原独立 `PeopleStore` / `qq-people.json` 与 `A_Memorix` 双进程，聊天原文直接只读复用 `nt_msg.db`）；
- `src/web-search/`（Tavily / DeepSeek / Bing 检索与安全 `web_fetch`，2 个 MCP 工具）；
- WebUI 提供独立面板：**对话**、**评估留底**、**QQ 通道**、**供应商与决策**、**商城表情**、**长期记忆**（活页纸检索与在线编辑）、**后台任务**、**运行与角色**。

### Phase 4（进行中）：后台任务闭环与按需演进
- **已落地（后台任务 + 固定定时维护 + `agy` 开发协作）**：`src/life/`（SQLite `self_intents` / `self_thoughts` / `self_state` / `proactive_log` / `life_routine_state` / `memory_scope_cursors` / `prompt_proposals`、独立一次性后台 ACP 运行器 `SoloLifeRunner`、7 工具 `life` MCP，独处不挂 `qq` 且仅加载基础角色卡）、两个独立于随机独处开关的每日固定无工具任务（`memory_consolidate.ts` 夜间只读增量爬楼整理活页纸、`prompt-optimizer.ts` 基于留底与反白熊守卫的自动局部修订与一键回滚，各自支持独立渠道/模型选择，覆写前落盘备份且不暴露于 WebUI）、`src/dev/`（SQLite `agy_jobs`、`AgyDevRunner`、5 工具 `dev` MCP **仅在号主/独处权限的后台 `solo` 轮次挂载**）、WebUI 侧栏更名为「**后台任务**」（含「定时与独处 / 开发协作 (agy)」子切页）。
- **后续预留扩展位**：基于精简后的 5 行 `prompts/core.md` 与 `eval_turns` 持续观察（遵守 3 次复现门槛）；按需接入黑话学习（`friend` / `group_invite` 扩圈审批已于 2026-12-15 接通，见 `DECISIONS.md`）。
