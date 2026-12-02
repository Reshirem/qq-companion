# qq-companion

面向个人 Windows 桌面的精简版数字角色运行时，以本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接 + `grok-4.7`）为核心引擎。

设计原则与各阶段路线见 [docs/PLAN.md](docs/PLAN.md)，开发防堆积与安全约定见 [AGENTS.md](AGENTS.md)。

## 快速开始（Phase 0：常驻 ACP + 评估留底 + 直接对话台）

### 前置条件

1. Node.js `>= 24.0.0`（利用原生 TypeScript 执行与内置 `node:sqlite`）
2. 已安装本机 `grok` CLI（`irm https://x.ai/cli/install.ps1 | iex`）并完成 `grok login`

### 安装与启动

```powershell
cd C:\DSHQQ\qq-companion
npm install
Copy-Item config.example.json config.json
npm start
```

启动后终端会打印本机控制台地址（默认 `http://127.0.0.1:3200`）以及一次性自动生成的本机访问令牌（保存在 `state/console-token`）。

### 常用命令

```powershell
npm run typecheck   # TypeScript 静态类型检查（零打包）
npm test            # 核心纯逻辑单元测试
npm run smoke:acp   # 真机 ACP 冒烟测试（调用本机 grok，测试完自动清理临时会话）
```

## 当前阶段能力（Phase 0）

- **常驻 ACP 引擎（`src/runtime/grok-acp.ts`）**：通过 `_meta.systemPromptOverride` 完整注入纯净提示词（无编码助手底色），支持流式输出、原生 `session/cancel` 即时中止、毫秒级 `session/set_model` 热切 `grok-4.7` / `grok-4.6` 与 `low`/`medium`/`high` 思考档、`/compact` 自定义压缩、会话持久化与自动重连。
- **SQLite 评估与反应留底（`src/runtime/eval-store.ts`）**：自动记录每轮输入摘要、模型/思考档、工具调用、回复正文、耗时、token/缓存命中与费用折算，自动标注可疑异常信号（空回复/报错/取消/疑似抗拒等），支持在界面一键人工标评（正常/有抗拒/出戏/错字 + 备注）与一键导出 JSONL。
- **极简直观工作台（`src/web/`）**：三大清晰工作区——**对话**、**评估留底**、**运行与角色**。
