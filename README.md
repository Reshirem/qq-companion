# qq-companion

让一个数字角色在专用 Windows 电脑上长期生活。她能在桌面 QQ 聊天、记住不同场合的经历、独处时继续自己的兴趣，也能把调查交给后台，或为自身缺陷提出改进。

## 首次启动

准备 Windows 桌面和 Node.js 24 或以上版本。在项目目录用 PowerShell 运行以下命令。已有的 `config.json` 会保留。

```powershell
npm install
if (-not (Test-Path -LiteralPath config.json)) {
    Copy-Item -LiteralPath config.example.json -Destination config.json
}
npm start
```

打开终端打印的本机控制台链接。默认地址为 `http://127.0.0.1:3200`，链接包含访问令牌，请勿转发。没有单独指定令牌时，运行时用 `state/console-token` 保存它。

1. 在「设置 → 供应商」配置模型服务，再到「角色与主脑」选择角色和前台模型。`native` 直接使用 API。选用 `agy` 或 `grok` 时需在本机准备对应的 CLI。可以先在「对话」试聊。
2. 接入 QQ 前按下文准备两个 Python 环境。在「设置 → QQ 通道」核对账号、号主和允许的会话范围，再启用通道。需要视频抽帧时将 `ffmpeg`、`ffprobe` 加入 PATH。
3. 在「生活 → 生活设置」选择委派模型和联系策略。日常委派默认沿用前台模型。「成长 → 演进设置」单独管理自身改进。

### 可选的本机语音识别

在 Windows 项目目录执行 `./scripts/setup-voice.ps1`。脚本下载并校验中文 Paraformer 模型，将模型和 SILK 解码依赖安装在忽略目录 `state/voice`。已有同版压缩包可传 `-Archive`。安装后在「QQ 通道」查看文件就绪状态。缺件时普通聊天仍然可用。

翻历史仅显示占位。角色主动调用 `qq_get_message_audio` 后，先用会话和消息编号查询当前账号缓存，再尝试 QQ 原消息路径。内置转写器识别实际为 SILK 的语音（常见扩展名为 .amr），优先按停顿分段。语音不上传，转写文本随聊天上下文进入所选模型。识别可能出错，特别是音乐、方言和重叠人声。受信任的自定义 `QQ_VOICE_COMMAND` 优先，参数格式见[接入说明](docs/ISSUE-PLAN.md)。

### 接入桌面 QQ

在专用 Windows x64 桌面上准备 Python 3 x64 和已登录本人授权账号的 NTQQ。首次接入前在项目目录运行以下命令。消息事件和历史读取使用各自的虚拟环境，安装到系统 Python 的包不会自动生效。

```powershell
python -m venv state/ntqq-probe/venv
./state/ntqq-probe/venv/Scripts/python.exe -m pip install frida
python -m venv state/ntqq-reader/venv
./state/ntqq-reader/venv/Scripts/python.exe -m pip install -r scripts/ntqq-requirements.txt ziglang
./state/ntqq-reader/venv/Scripts/python.exe scripts/build_ntqq_vfs.py
```

构建脚本需要联网下载并校验 SQLite 头文件，成功后生成 `state/ntqq-reader/ntqq_vfs.dll`。通道优先使用本项目 `state` 下各自的解释器，缺少时才到「QQ 通道」中配置的备用状态目录查找。使用备用读库环境时，DLL 也须在该目录的 `ntqq-reader` 下。

启用后分别检查「QQ 通道」的连接及读库状态。已连接但读库未就绪时，查看页面上的读库错误，并确认已完成该账号的本机验证。读库进程退出会依次在 2、5、15、30 秒后重试，之后每 30 秒一次。连续就绪一分钟后重置等待时间。请勿分享账号验证材料、令牌或状态目录。

## 使用时看哪里

| 想确认的事 | 控制台入口 |
| --- | --- |
| 她有没有接下调查、查到了什么 | 「生活 → 后台委派」查看根任务和子任务。QQ 里的调查回到原会话，后台不会自行发言。 |
| 她最近在做什么 | 「生活」查看独处经历、候选和私人书桌。一次安静或失败的独处会保留上次有内容的经历。 |
| 同一个人为何在群里和私聊中有不同记录 | 「记忆 → 记忆库」切换场合，查看共同印象和相应小节。她可以主动查别处原文。 |
| 工具失败后有没有继续处理 | 「记录」查看工具调用和回执。「成长 → 进展与目标」区分待核实的建议和已经排队的改进。 |
| 改动有没有通过验收 | 「成长 → 发布记录」查看回放、对应样本和裁决。排队不代表修复或发布。 |

查看本地图片与发送图片是独立动作。她可以先检查生成的图片，再决定是否用路径发出。转发 QQ 图片时，原图不可用要区分原图与预览。

### 主动联系

在「生活 → 生活设置 → 主动联系」选择策略后点击「保存联系设置」。两种策略都遵守 QQ 通道范围。

- **自主联系**由角色决定何时联系谁。新配置默认采用此模式。
- **按规则联系**使用私聊开关、群白名单、冷却、每日上限和等待回应设置。旧配置只要存过其中一项，就沿用原规则。切到自主联系后仍保留这些值。

### 本机与隐私

聊天可以经由后台读写本机文件、运行 PowerShell。后台以运行程序的系统账号操作，工具级检查无法提供操作系统隔离。请使用专用电脑，按实际需要设置 QQ 通道范围。自动检查只能识别已知凭据，分享前仍需判断内容是否适合当前场合。

## 维护

| 命令 | 用途 |
| --- | --- |
| `npm start` | 通过守护进程启动，支持发布失败恢复 |
| `npm run start:worker` | 单独启动工作进程，仅供本地调试 |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm test` | 契约测试 |
| `npm run smoke:acp` | 可选的真实 Grok CLI 连通测试，可能使用已配额度 |

[角色卡](roles/README.md) · [扩展](extensions/README.md) · [开发约定与固定边界](AGENTS.md) · [开发方向](docs/PLAN.md) · [决策记录](docs/DECISIONS.md)
