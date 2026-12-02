# qq-companion Agent 开发公约

本项目是面向单人自用 Windows 桌面的精简版数字角色运行时，以本机 `grok` CLI（`grok agent stdio` ACP 常驻长连接 + `grok-4.7`）为主引擎，目标是用旗舰模型原生能力做减法、回归数字角色初衷。完整规划见 [docs/PLAN.md](docs/PLAN.md)。

## 一、技术栈（锁定）

- **后端**：Node 24 原生 TypeScript（直接 `node src/app.ts` 零打包运行，`npm run typecheck` 做 `tsc --noEmit` 静态校验）。
- **存储与留底**：Node 24 内置 `node:sqlite`（`state/companion.sqlite`，含 `eval_turns` 留底表并支持导出 JSONL）+ `config.json` + 原子写 `state/runtime.json`。
- **前端**：零构建本地响应式组件（`preact` + `htm` 静态直出，纯离线无 CDN）+ SSE 实时推流，追求直观与可操作性。
- **主运行时**：`grok agent stdio` ACP（通过 `_meta.systemPromptOverride` 覆盖系统提示词，通过隔离 `--plugin-dir` 挂受信任 MCP 与只读守卫）。

## 二、四条防堆积硬护栏（必须遵守）

1. **提示词预算与 3 次复现门槛**
   - [prompts/core.md](prompts/core.md) 硬上限 **≤ 5 KB（约 2,000 字）**；新增条款必须先精简或合并旧条款。
   - 遇到模型单次偶发失误、答偏或怪口癖：**只准在 `eval_turns` 留底里标注解读，禁止当场加提示词补丁或拦截代码**；同一类问题在留底里反复出现 **≥ 3 次** 才允许动手改，且优先正向表述（避免白熊效应禁词表）。
2. **测试按模块 1:1 封顶**
   - `test/` 严格按核心模块建文件（如 `acp.test.ts`、`eval-store.test.ts`、`outbound-guard.test.ts`、`decision-gate.test.ts`），**禁止每修一个 bug 或加一个小功能就新建 `test-xxx.ts`**。
   - 只测「外部输入 → 输出」核心契约；**禁止**正则扫 HTML、正则扫源码关键字、重度 Mock 私有函数。删除模块时同步删除对应测试。
3. **单文件体积红线**
   - 单个源码文件目标 **≤ 400 行、绝对红线 600 行**（超线必须先拆分再继续加功能）。
   - 入口 [src/app.ts](src/app.ts) 永远保持 **< 150 行纯组装**，不写具体业务逻辑或 HTTP 路由处理函数。
   - 前端按工作区拆独立小模块（`chat.js` / `eval.js` / `runtime.js`），禁止把所有面板塞进同一个巨型脚本。
4. **反加料与一票否决**
   - 加任何新机制前先回答：`grok-4.7` 或 `grok` CLI 原生能不能直接做到？能做到就不写代码，只在 [docs/PLAN.md](docs/PLAN.md) 的观察登记表里记录。
   - 个人项目迭代不背历史兼容分支，淘汰字段与废弃代码直接清理。

## 三、安全基线（只守 5 条真底线，不过度防御）

1. 控制台仅绑定 `127.0.0.1`，强制校验单个本地 `consoleToken` 与 `Host`/`Origin`（防浏览器 CSRF）。
2. QQ 唤醒提示词只送元数据，不把群聊/私聊正文塞入系统唤醒脉冲。
3. 出站 QQ 文本执行精确已知密钥 / PEM 私钥检查与纯文本（无 Markdown / `\uFFFD`）校验。
4. 主会话默认工作在隔离目录并禁用写文件与终端命令，防止改坏正在运行的自身源码。
5. `config.json`、`state/` 始终留在 `.gitignore`，严禁把凭据、QQ 号或私聊记录提交进 Git。

明文不引入：双 token 权限矩阵、企业级多租户 SSRF 引擎、静态源码正则安检套件。

## 四、离线验证

每次改动后执行：
- `npm run typecheck`（`tsc --noEmit`）
- `npm test`（`node --test test/*.test.ts`）

`npm run smoke:acp` 会调用本机真实的 `grok` CLI 并消耗极少量订阅额度，仅在需要真机验证或用户明确要求时运行。
