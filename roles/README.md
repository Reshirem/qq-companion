# 角色卡（`roles/`）

每个角色采用**双文件约定**，放在 `roles/` 目录下，文件名（不含后缀）即角色名：

- `<角色名>.md`：**基础卡（SFW，必填）**。描述身份、干净外观、性格底色、兴趣、身边人默认关系、与唤醒相关的中性取向与底线；会注入前台主会话、后台委派/独处/记忆整理，并直接提供给 `DecisionGate` 决策守门员（上限 `3,000` 字，无需额外提炼缓存）。
- `<角色名>.ext.md`：**扩展卡（可选，可留空）**。存放扩展设定、偏好、高尺度互动约定与写作锚点；**仅在前台主会话加载**，绝不进入后台任务或决策守门员，空白或仅含空白字符视作未启用（`hasExtended: false`）。

> **隐私保护**：根目录 `.gitignore` 默认忽略 `/roles/*.md`（含 `*.ext.md`），仅放行本说明与内置示例卡。新建的个人角色卡不会被提交进 Git。

## 加载、热重载与快照回滚

- `buildSystemPrompt(rootDir, cfg, { includeExtended, extraAppendix })` 统一拼接 [prompts/core.md](../prompts/core.md)（硬上限 `5 KB`）、角色卡正文与动态扩展技能索引，原生注入全部三套主脑（`native` Pi SDK / `agy` CLI / `grok` ACP）；若 `prompts/core.md` 为空不会插入多余分隔线，若 `activeRole` 置空则仅注入 `prompts/core.md`。
- 控制台「**双脑与角色**」页展示当前基础卡 / 扩展卡字节数、支持在线编辑、切换角色、查看完整系统提示词预览，并通过 `HotReloadCoordinator` 零重启热重载。
- 最小身份锚点（`state/identity-anchor.json`）锁定角色名与 `ownerQQ`，仅号主可通过控制台修改；通过「**自主成长**」引擎发起 `hot_reload` 提示词/角色卡演进实验时，`evo_begin_run` 会自动在 `state/evolution-snapshots/` 拍摄 `roles/`、`prompts/core.md` 与 `config.json` 的非 Git 快照，观测期达标固化，劣化则经 `evo_review(revert)` / `sys_rollback` 原子回滚。

## 编写建议

- **口吻与性格放角色卡**，通用说话与干活节奏、隐私/跨群红线与运行时协议留在 [prompts/core.md](../prompts/core.md) 与精简 MCP Schema，避免重复堆砌。
- **精炼且优先正向表述**：说清楚「是谁、什么性格、怎么相处、有什么底线」，避免长段禁词表（白熊效应）或机械台词脚本；不把模型偶发拒答或单次失误硬编码成性格条款。
- **3 次复现门槛**：单次偶发失误先在「**评估留底**」标注解读；同类问题反复出现 **≥ 3 次** 再通过实验或手动做最小化修订。
