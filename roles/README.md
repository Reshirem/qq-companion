# 角色卡（`roles/`）

每个角色采用**双文件约定**，放在 `roles/` 目录下，文件名（不含后缀）即角色名：

- `<角色名>.md`：**基础卡（SFW，必填）**。描述身份、干净外观、性格底色、兴趣、身边人默认关系、与唤醒相关的中性取向与底线；会注入前台主会话、后台独处/记忆整理，并直接提供给 `DecisionGate` 决策守门员（上限 `3,000` 字，无需额外提炼缓存）。
- `<角色名>.ext.md`：**扩展卡（可选，可留空）**。存放扩展设定、偏好与写作锚点；**仅在前台主会话加载**，绝不进入后台任务或决策守门员，空白或仅含空白字符视作未启用（`hasExtended: false`）。

> **隐私保护**：根目录 `.gitignore` 默认忽略 `/roles/*.md`（含 `*.ext.md`），仅放行本说明与内置示例卡。新建的个人角色卡不会被提交进 Git。

## 加载与备份

- `buildSystemPrompt(rootDir, cfg, { includeExtended })` 拼接 [prompts/core.md](../prompts/core.md)（硬上限 `5 KB`）与角色卡正文，经 ACP `_meta.systemPromptOverride` 注入 `grok` 会话；若 `prompts/core.md` 为空不会插入多余分隔线，若 `activeRole` 置空则仅注入 `prompts/core.md`。
- 控制台「**运行与角色**」页展示当前基础卡 / 扩展卡字节数、切换角色并预览完整 `systemPromptOverride`。
- 启用后台「**提示词自优化**」定时任务时，自动落盘修订前会在 `state/prompt-backups/<角色名>-<YYYYMMDD-HHmmss>/` 保存完整快照（固定包含 `core.md`、活跃基础/扩展角色卡、`gate-hint.txt` 与 `meta.json`）；备份仅存磁盘，不在控制台界面展示。

## 编写建议

- **口吻与性格放角色卡**，通用说话与干活节奏、隐私/跨群红线与运行时协议留在 [prompts/core.md](../prompts/core.md) 与 MCP schema，避免重复堆砌。
- **精炼且优先正向表述**：说清楚「是谁、什么性格、怎么相处、有什么底线」，避免长段禁词表（白熊效应）或机械台词脚本。
- **3 次复现门槛**：单次偶发失误先在「**评估留底**」标注解读；同类问题反复出现 **≥ 3 次** 再做最小化修订。
