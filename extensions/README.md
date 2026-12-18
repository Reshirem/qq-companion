# `extensions/` 动态生长器官目录

本目录存放角色或号主编写的可热插拔能力器官，**三大主脑（`native` / `agy` / `grok`）全部原生通用**。

## 目录规范

每个子目录 `extensions/<id>/` 包含 `extension.json` 以及以下两种形态之一（或同时包含）：

1. **零常驻开销技能（推荐用于脚本/桌面操作/查询流程）**：放置 `SKILL.md` 与 `scripts/*`，平时仅占一行索引，零常驻内存。
2. **结构化工具服务（用于需要严格参数 Schema 或常驻状态的能力）**：放置 `mcp.ts`（复用 `src/mcp/stdio-server.ts` 的 `startStdioMcpServer`）并在 `extension.json` 中声明 `mcp` 入口。

## `extension.json` 示例

```json
{
  "id": "sys-monitor",
  "name": "本机资源与窗口巡检",
  "description": "查看 Windows CPU/内存占用与前台窗口列表",
  "enabled": true,
  "trust": "trusted",
  "mcp": { "command": "node", "args": ["mcp.ts"] },
  "test": "test.ts"
}
```

- `trust`：`"trusted"`（默认，仅控制台 / 号主纯私聊 / 后台 `EvolutionRunner` 与 `LifeRunner` 可用）或 `"all"`（公群聊 `external` 回合也可安全调用）。
- `test`：可选契约测试脚本，`sys_verify` 验证时会自动扫描执行。
- 新建或修改完成后调用 `sys_verify(runDryBoot=false)` 与 `sys_reload(target="extensions")` 即可 0ms 零重启热挂载生效。
