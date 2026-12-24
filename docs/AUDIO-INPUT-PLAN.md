# QQ 语音直传当前模型

2026-12-23，基线 `8dc21dc`，接续 [Issue #4 正文 5](ISSUE-PLAN.md#本机语音接入)。操作步骤见 [README](../README.md#qq-语音)。默认保留本机转写，不会在升级时上传聊天录音。

## 开发实测

联网样本使用合成音或 PocketSphinx 公开测试录音。QQ 侧使用临时账号目录、模拟历史和发送替身，真实模型使用项目已配置的额度。未上传私人语音。每个样本独立开启会话。

| 供应商和模型 | 实际覆盖 | 结果 |
| --- | --- | --- |
| agy ACP · `gemini-4-carbon-low` | 同轮追加 ACP 音频块 | 2026-12-24，公开 JFK 录音通过临时 QQ 缓存、内建 MCP 和真实 agy ACP 前台，正确复述开头。一次取音，零次发送。切到 Native 再切回可恢复会话。仅验证这一条录音。 |
| DogeAPI · `gpt-6.3-astra` | Responses，工具结果后的独立用户附件 | 2026-12-24，公开录音 `goforward.raw` 转 SILK，在临时 QQ 缓存中通过 Native 前台与内建 MCP 读取一次。模型正确复述英语原文，未调用转写。单条录音不代表完整听辨测试通过。 |
| Wegoo · `gpt-6.3-astra` | Chat Completions 和 Responses，文字、工具、音频 | 文字和随机工具回执正常，音频均返回 HTTP 400 `input_type_unsupported`。没有切换其他计费分组。 |
| OpenCode Go · `mimo-v2.6-pro` | Chat Completions，合成中文语音 | 听对一次四位校验码。未做完整验收。 |
| OpenCode Go · `mimo-v2.6-flash` | Chat Completions，流式响应和函数调用 | 首次完整盲测 33 次请求均返回 200，9 次听音后均能提交正确答案并消费随机回执，3 次文字对照均未猜测。后续复测出现听辨、文字对照和回执不符，分项记录。 |

最后一次从本机控制台接口发起的 Flash 完整测试通过，耗时 131 秒。重新读取临时状态后仍为通过，语音模式仍为本机转写。未将开发验证结果写进生产配置。模型支持、解码器就绪和语音模式是三个独立状态。

### QQ 取音联调

2026-12-24，用含三处公开测试语句的 120 秒 SILK 复查前台多步听音。旧版本在取音和作答之间调用 `sys_introspect` 后，最后一次请求只剩文字，DogeAPI 返回 `UNKNOWN`。改为同轮保留后，用当前前台的 `gpt-6.3-astra` 和实际 QQ、system 两个 MCP 服务连接模拟端。模型依次调用 `qq_get_message_audio`、`sys_introspect` 并正确复述英语原文。缓存读取一次，后两次请求各附一份 3,840,044 字节 WAV，未转写。会话、事件和评估记录未保存原声。

同日，用短版公开录音要求前台听后补查。DogeAPI 首次请求只见原有工具参数，取音后按提示再次调用同一个工具，拿到原声和本机 Paraformer 转写，返回 `BOTH_OK`。另一次在测试转发层移除音频块，保留文字提示，只问语音说了什么。模型主动补查并在回答中注明转写来源。两次各读一次缓存，未向 QQ 发送消息。这项检查验证传输和工具调用，不衡量转写准确率。

本机中文合成音 → SILK 编码 → 临时 QQ 缓存 → 正式媒体路由和 QQ stdio MCP → Native 当前模型 → `qq_send_message` 发送替身。两轮各 9 条，均使用 `mimo-v2.6-flash`。每条只发起一次带音频的模型请求，模拟端各收到一条回复。

| 样本 | 首轮 | 加入接近数字静音的峰值说明后 |
| --- | --- | --- |
| 三组相同台词，提示音前后互换，校验码和顺序同时正确 | 6/6 | 6/6 |
| 静音、两声、三声，计数正确 | 2/3 | 2/3，静音正确，两声被答成三声 |
| 总计 | 8/9 | 8/9 |
| 整轮耗时中位数 | 11.4 秒 | 9.8 秒 |

第二轮从提示到首个输出事件的中位数为 2.1 秒，含音频模型请求中位数为 6.4 秒，整轮范围为 6.9 至 21.2 秒。计时含网络与推理，不代表线上延迟承诺。首轮出现发送字段写成 `message` 的错误，参数校验在发送前拦截，模型随后自行修正。工具说明已明确 `messages`，参数约束和发送权限保持原样。

另做原始 WAV 与解码 SILK 对照。两种容器的两声、三声都答对，静音分别被答成一声、四声。波形核对显示，100 毫秒至 28 秒的数字静音经当前 SILK 编解码后，PCM16 峰值为 2 或 3。因此正式请求只在整段峰值不超过 3/32768 时附实际峰值和近静音说明，不裁剪、不归一化、不替代模型听音。开发盲测不附这项说明。模型对纯声音的计数仍有波动。

## 功能与边界

- 三种模式共用 `qq_get_message_audio(key, messageId)`。翻历史只见占位，角色自己决定是否听、重听、接话或沉默。只接收 QQ 语音，不接受任意文件路径、视频音轨或通话。
- [媒体服务](../src/qq/media-service.ts) 先解析当前会话的 `id:` 或 `seq:`。精确匹配 `voice` 和 `record`，核对账号、场合和缓存摘要。缓存缺失时向 QQ 请求同一消息的 `local_voice`。读取、解码和上行前检查连接、权限、消息引用和撤回。外部回合仅能听来源会话。
- [解码器](../src/media/voice-audio.ts) 独立于 Paraformer。按文件头识别容器，兼容扩展名为 .amr 的 SILK。原声使用单声道 16 kHz PCM16 WAV，保留停顿和环境音。SILK 与需要 ffmpeg 的格式通过可取消的子进程解码。源文件和单段 WAV 各限 8 MiB，整批请求含上下文、工具和图片限 50,000,000 字节。超限不截断。
- [语音交接](../src/runtime/audio-turn.ts) 通过内建 QQ 服务和日常委派的内建 system 服务传递一次性编号。绑定回合、任务、工具调用、账号、信任级别、来源会话和消息。新取音与当批工具回执配对，已成功直传的录音在同轮内存中保留，每次使用前重新验证来源和权限。同一会话、同一消息的多次引用共用一份附件。回合结束释放原声，之后可按原消息的 `id:` 重听。委派结束即失效。
- [Native 请求](../src/runtime/drivers/native-brain.ts) 每次推理在整批工具结果之后追加一条临时用户消息，包含当轮仍有效的各条录音，多步推理可能多次计费。自定义 Responses 使用 `input_audio` 的 `audio_url`，MiMo V2.6 Flash 和 Pro 的 Chat Completions 使用 `input_audio.data` 和 `format: wav`。两者都传完整 WAV Data URI。Pi 历史、工具正文、事件与评估不保存音频或交接编号。转写文字按普通工具结果保存。
- [能力记录](../src/runtime/audio-input.ts) 绑定供应商、实际接口、协议、型号、凭据和适配版本。`state/audio-input.json` 只保存前台验证指纹、结果和时间。`local` 仅转写。`direct` 只允许通过完整验证的前台听原声，不回退。`auto` 允许未测试的适配接口尝试，前台和委派使用各自实际模型。明确的 `input_type_unsupported` 只影响对应接口，临时故障不会被记为不支持。测试不会修改模式。
- 自动模式只在附带尚未补查的原声时向模型展示同一工具的可选参数 `transcribe`。如果没有听到或没听清，角色可以用原 `key` 和 `messageId` 加 `transcribe=true` 补查文字。只转写当轮已直传的指定录音，复用核验过的文件和已有转写，保留原声供对照。补查提示随附件提供，不进入历史。
- 自动模式下，解码失败、接口未适配或已明确拒收时直接转写。首次或后续原声请求失败时，使用已核对的源文件逐条本机转写，替换对应的全部语音工具回执，仅补一次不附录音的请求。已回退的录音不再随之后的推理自动上传。回退不重跑整轮、不重放已执行的工具。取消、撤回、账号或来源变化时停止。已交给上游的录音无法追溯撤销。
- 2026-12-24，使用同一条公开录音转成的 SILK，通过 Native 委派、内建 system MCP 和当前 Wegoo 分组实测。首次请求返回 200，原声请求返回 400 `input_type_unsupported`，本机 Paraformer 转写后仅补一次文字请求，返回 200。模型确认收到非空转写，缓存只读一次，未向 QQ 发送消息。这个检查不衡量转写准确率。

## 复验方法

`npm run typecheck` 与 `npm test` 离线运行。以下两个开发命令会使用已配额度，要求 Windows 中文语音合成。第二条还需要安装 SILK 解码器。两个命令均不切换生产前台或为线上写入通过状态。

```powershell
node scripts/probe-audio.ts --live opencode-go mimo-v2.6-flash chat
node scripts/smoke-audio.ts --live opencode-go mimo-v2.6-flash
```

第一条与控制台的完整测试均检查文字工具回执、单条录音、三组提示音前后互换、文字对照、两声、三声和静音。上限 33 次请求，任何一项不符即失败。第一条执行无峰值说明的盲测。控制台复用正式附件封装，只有近静音样本会附带实测峰值。控制台只允许号主从本机手动发起，合成样本由程序生成，不能传路径或上传任意音频。

第二条先用一组配对录音、后续工具和随机回执检查传输，再从独立缓存读取 9 条合成 SILK。临时验证只用于本次联调。即使传输全部成功，只要答案不符，脚本仍以非零状态退出。「仅当前模型听原声」需在控制台手动通过完整测试。

## 常用模型与原声输入

以下结论限所列官方模型和接口。模型支持音频、网关透传音频、带工具的前台可用分别验收。这里的直传允许本机解码和变换容器，模型拿到声音波形，仍可只输出文本或工具调用。

| 模型和官方依据 | 录音直入 | 接入要点 |
| --- | --- | --- |
| OpenAI [`gpt-6.3-astra`](https://developers.openai.com/api/docs/guides/audio-understanding) · [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) | 官方支持，当前 Wegoo 分组拒绝 | Responses 的用户消息、函数和自定义工具结果都能包含 `input_audio`。内联使用 `audio_url` 放完整音频 Data URL，也支持文件 ID。首版仅内联 WAV。单段上限 20 分钟，内联 50 MiB，每请求解码后合计 64 MiB。Chat 上的 Astra 单独验证。 |
| OpenAI [`gpt-6.2-sol`](https://developers.openai.com/api/docs/models/gpt-6.2-sol) | 不支持 | 官方输入为文字和图片。不启用原声。 |
| OpenAI [`gpt-audio-1.5`](https://developers.openai.com/api/docs/models/gpt-audio-1.5) · [Chat 示例](https://developers.openai.com/api/docs/guides/audio-chat-completions) | 支持 | Chat Completions 支持音频输入、流式输出和函数调用。用户音频使用 `input_audio.data` 加 `format`。只请求文字输出。该型号缺少图片输入，替换主脑会影响看图。[`gpt-audio-mini`](https://developers.openai.com/api/docs/models/gpt-audio-mini) 已标为弃用。 |
| Google [`gemini-helium`](https://ai.google.dev/gemini-api/docs/models/gemini-helium)、[`gemini-3.8-flash`](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash)、[`gemini-3.6-flash`](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash) | 支持 | 可理解[语音和环境音](https://ai.google.dev/gemini-api/docs/audio)，支持函数调用。官方 [Interactions 工具结果](https://ai.google.dev/gemini-api/docs/function-calling#multimodal)有音频块。项目当前使用 `google-generative-ai` 的 `generateContentStream`，需要单测该接口的输入、工具结果和签名保留。 |
| 阿里云 [`qwen3.8-omni-flash`、`qwen3.5-omni-plus`、`qwen3.5-omni-flash`、`qwen3-omni-flash`](https://help.aliyun.com/zh/model-studio/qwen-omni) | 支持 | 优先 3.8 Flash，支持工具和纯文字输出。Chat 本地 WAV 的 `input_audio.data` 使用完整 Data URI。3.8 Responses 的本地录音放在用户消息的 `input_audio` 项，字段为 `data` 和 `format`。编码后须小于 10 MB。3.5 在文字输出下支持[函数调用](https://help.aliyun.com/zh/model-studio/omni)。3 系列另测多模态混用和工具能力。 |
| 火山方舟 [`doubao-seed-2-2-turbo-261215`](https://docs.volcengine.com/docs/ark/audio-understanding?lang=zh)、[`doubao-seed-evolving`](https://docs.volcengine.com/docs/ark/latest-model?lang=zh) | 支持 | 方舟示例覆盖 Chat 与 Responses。Chat 使用裸 Base64 加格式，Responses 使用 `audio_url` Data URL。单独验证工具后续传入。 |
| 小米 [`mimo-v2.6-flash`、`mimo-v2.6-pro`、`mimo-v2.6-pro-ultraspeed`](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/audio-understanding) | 支持 | Chat 的 `input_audio.data` 使用含 MIME 前缀的 Data URI，编码后不超过 50 MB。支持 WAV。OpenCode Go 的 Flash 已实测原声和连续调用。Pro 仅验证单条听音。 |
| 阶跃星辰 [`stepaudio-3-chat`](https://platform.stepfun.com/docs/zh/guides/models/stepaudio-3-realtime) | 支持 | 通过 [Chat Completions](https://platform.stepfun.com/docs/zh/api-reference/chat/chat-completion-create) 按轮输入语音，输出文本，支持工具调用。选 Chat 正式版即可。 |
| Mistral [`voxtral-small-latest`](https://docs.mistral.ai/studio/audio/audio-in-chat) | 支持 | Chat 的 `input_audio` 可用裸 Base64 字符串，也接受 OpenAI 风格的对象。官方有从录音提取工具参数的示例。 |
| [百度千帆多模理解](https://cloud.baidu.com/doc/qianfan-api/s/ymwbl48ky) | 接口支持，按模型核对 | `input_audio.data` 可用裸 Base64 或 Data URI。页面没有为每个在售模型逐一确认音频能力，暂不按文心系列统一启用。 |
| [Claude Messages](https://platform.claude.com/docs/en/models/overview)、[DeepSeek Chat](https://api-docs.deepseek.com/api/create-chat-completion)、[Kimi](https://platform.kimi.ai/docs/models)、[MiniMax M4 / M3](https://platform.minimax.cn/docs/guides/text-models-matrix) | 所查通用聊天接口未列独立音频输入 | 暂不启用原声。具备视频理解、语音合成或另有语音产品时，仍需核对该聊天接口的数据类型。 |
| [Grok Voice](https://docs.grok.com/developers/model-capabilities/audio/voice)、[GLM-Realtime](https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-realtime) | 有实时音频接口 | 专用音频会话需要独立接入。首版无需引入通话、播放和实时流等依赖。 |

千问 [3.8 Omni Flash 模型卡](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash) 和[工具调用指南](https://help.aliyun.com/zh/model-studio/qwen-function-calling) 均列出流式输出支持。若后续接入，先验证所选地域和接口下的音频、流式输出与工具是否可同时使用。开启思考时还要验证多轮思考内容回传。

Wegoo 只读目录检查返回 HTTP 200。三个条目中，Astra、Sol 均列出 `openai` 和 `openai-response`，均未返回输入模态。另一个是审核用途条目。当前目录未列出上表其他音频模型。此处只记录对开发选型有用的结论，省去实例地址、配置标识、凭据和聊天内容。
