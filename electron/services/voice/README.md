# 语音渠道与协议接入

## 追踪一次地爬通话

[渲染进程](../../../src/features/voice/liveVoiceController.ts)从 `startGlobalLiveVoiceCall` 发起拨号。[`voice-handler`](../../ipc/runtime/voice-handler.ts)校验主窗口页面，交给 [LiveVoiceSessionManager](live-voice-session-service.ts) 协调通话准入、连接和关闭。`sessionId` 标识聊天会话，`callId` 标识一次通话。同一会话重拨时，旧通话的事件和录音仍归原 `callId`。

1. [路由](live-session-route.ts)用 `prepareLiveSessionRoute` 复核用户选择和会话配置，`resolveLiveCandidate` 检查候选渠道与型号。排查选错模型或拨号被拒时从这里开始。
2. [通话装配](live-session-bindings.ts)绑定上下文、工具、回复模式和转写写回。管理器逐个尝试候选连接，接通后按 [ActiveLiveSession](live-session-contracts.ts) 管理实例。[任务更新](live-session-updates.ts)复核当前实例与回执归属，旧连接不能向新通话播报结果。
3. 排查握手、打断或续接时，按协议进入 [Google Bidi](google-live-session.ts) 或 [Realtime 与 GPT-Live](realtime-voice-session.ts)。Gemini Duplex 单独走 [Live Interactions](gemini-live-duplex.ts)。千问 Omni、xAI 复用 [Realtime 消息适配](realtime-wire.ts)，[千问 Audio 4 Live](qwen-audio-live.ts)、[豆包](doubao-live-voice.ts)和 [Meta Muse](meta-live-voice.ts)各自处理协议事件。本地服务先看[本地实时能力发现](#本地实时能力发现)。

### 对照本地诊断

在 `voice_delegation` 中按匿名 `session`、`call`、`attempt` 对照同一次工具请求及结果。委派受理后，`input_bound` 用 `request` 关联任务回执，用 `steerInput` 关联 `turn_started` 或并入当前轮次的 `steering`。直达桌面操作用 `desktop_bound` 的 `session` 和 `turn` 查 `desktop_timing`。桌面记录的 `call` 标识工具调用，语音记录的 `call` 标识通话。绑定成功只代表建立了关联，实际交付需查操作回执。

每次实际等待画面刷新产生一条 `voiceStage=frame_refresh`，`durationMs` 只计等待。按 `frameRefresh` 统计新帧回执 `updated`、未变回执 `unchanged`、超时 `timeout`、取消或换源 `cancelled` 和请求派送失败 `delivery_failed`。没有等待的请求不计入分母。超时可能仍返回当前授权下的最近帧，不代表模型收到了新画面。

## 判断新型号能否直接使用

先查[内建渠道](../../../shared/providers/providerDefaults.ts)、[语音渠道映射](../../../shared/contracts/voiceRouting.ts)和[能力矩阵测试](voice-provider-capabilities.test.ts)。下表只描述 HBS 已接入的路径。转写指独立语音识别，朗读指独立语音合成，通话内的字幕和语音回复不算独立接口。

| 渠道 | 转写 | 朗读 | 实时通话 | 同协议新型号 |
| --- | --- | --- | --- | --- |
| OpenAI | 含流式 | 有 | Realtime、GPT-Live | 兼容的 `gpt-realtime-*` 可手选，需有可用的配套转写模型。GPT-Live 另走 WebRTC。 |
| Gemini | 含流式 | 有 | Bidi、Duplex | 普通 Bidi 可手选兼容新 ID。自动选择固定为 `gemini-live-1`。Duplex 按确切型号进入 Interactions。 |
| Google Vertex AI | 含流式 | 有 | Bidi | Bidi 可按目录选择，检查项目、区域与模型可用性。Developer API 专用型号另有约束。 |
| DeepSeek | 批量 | 有 | — | 使用固定的 ASR 和 TTS 工具端点，请求不传可切换的模型 ID。 |
| 小米 MiMo | 批量 | 有 | — | 转写、朗读各固定一款。增加第二款时还需支持保存型号，核对 ASR 端点与运行时分流。 |
| MiniMax | — | 有 | — | 在专用语音服务表中登记型号并核对音色和端点。 |
| 千问 | — | — | Omni、Audio | 复用工作空间 Omni、公共 Omni 或 Audio 协议配置。核对域名、音色所在字段和图像能力。 |
| 豆包 / 火山方舟 | — | — | Seeduplex、Seed Realtime | 使用独立 `doubao_voice` 凭据和项目权限。登记协议配置及 `sessionModel` 版本。 |
| xAI | — | — | Grok Voice | 按专用协议配置登记。增加第二款时核对固定型号选择和默认值。 |
| Meta Muse | — | — | Muse Realtime | 绑定 `META_LIVE`，区分客户端委派和服务端 Responses。 |
| Anthropic、Kimi、智谱、腾讯混元 | — | — | — | 当前无内建语音路由。新增聊天模型不会启用语音。 |

手选型号也受[模型准入](../providers/catalog/model-admission.ts)、端点及凭据约束。目录发现、手选可用和自动优先级要分别验证。可参考[手选与自动路由测试](../providers/catalog/model-directory-and-auxiliary-routing.test.ts)。OpenAI 朗读按 `openAiSpeechProfile` 分流，已有 Speech API 型号走 HTTP，默认仍走 Realtime。

本地回环服务单独按[本地协议配置](../../../shared/contracts/localLiveVoice.ts)选择协议。原有 `duplex`、`realtime` 和 `server_vad` 沿用 Realtime 风格消息，支持转写桥接或原生工具。无工具桥接只对当前麦克风的最终转写做指令分流。任务结果通过通话状态返回，不向桥接伪造工具回执。

## 实时画面上行

[通话菜单和拨号校验](../../../shared/contracts/sessionVoiceRoutes.ts)共用[可用模型快照](../config/modality-settings.ts)。同一个模型可以同时提供「语音操控」和「实时画面」。前者按需截图，后者在用户选择或授权共享来源后持续送帧。标注回复与两种模式独立。独立视频模型沿用已配置的选择，本地和单模型实时协议始终使用当前模型。

桌面控制可以独立于通话运行。通话中，Realtime 和 Live 都可以在会话智能体操作桌面时继续对话。[连接装配](live-voice-session-service.ts)按当前模型、手动设置和本地协商结果决定可用画面工具和指令。OpenAI Realtime 可使用单张截图，需要连续画面时交接给 GPT-Live，切回后恢复按需观察。手动关闭画面输入仍保留桌面委派和回复方式选择。连续双工协议无需注入新话轮即可在本机展示标注回复中的任务结果。

[LiveVideoSession](../../../src/features/voice/liveVideoSession.ts) 按通话持有 RTC 连接和采样时钟。[帧采集与标注](../../../src/features/voice/liveSourceFrames.ts)随共享源更换。换源前先撤销旧画面、断开[伴音混合](../../../src/features/voice/liveVideoAudioInput.ts)，清除待发 JPEG。切换期间保留当前模型，若新来源获取失败，则按停止共享处理。独立高清帧供宿主观察和标注，原始录制不叠加通话标注。

本地「画面输入」默认自动，参考已登记的输入模态、服务目录和通话握手。没有能力声明时先显示单入口，可通过「检测能力」刷新。服务明确拒绝视频、用户选择「仅音频」或协议只能传音频时不提供实时画面。MAP 需明确启用画面输入，选择「语音操控」只为本次连接使用音频模式。

在「模型与渠道」展开实时模型的「地爬接入」。[每个渠道和型号](../config/live-model-profiles.ts)分别保存协议、画面输入、工具模式、新画面帧率和长边上限。能力路由决定当前使用哪个模型。官方渠道沿用对应协议的可用范围。自定义云端服务需明确登记并配置 HTTPS 地址和凭据，连接时使用同一目标的 WSS 实时端点，不自动探测远程目录。通用聊天接口本身不能接收实时音视频。

自定义双工服务可在会话握手的 `capabilities` 声明 `supports_video_input`、`supports_tools`、`supports_input_audio_transcription`、`max_video_fps`、`max_video_long_edge` 和 `chunk_period_ms`。帧率上限不改变音频时钟，手动参数不会覆盖服务明确否定的能力。每次检测都区分目录、协议、握手与真实工具调用。不要用模型名称推测吞吐。

诊断日志中 `kind=voice_video` 按会话记录 `sample` 和 `final`。WebSocket 统计成功写入，WebRTC 统计浏览器已报告的发送计数。主图 `framesSent` 包含复用，另列 `freshFramesSent`、`framesReused`、`changeSheetsSent` 和 `videoMeasuredFps`。没有足够样本时不估算速率。以上数据不能证明服务端解码或理解了画面。

[视频能力配置](../../../shared/providers/capabilities/liveVideo.ts)定义上行帧率、最长边、运动档位和 JPEG 压缩策略。[通话模型表](../../../shared/providers/capabilities/realtimeVoice.ts)将型号映射到配置。新增同协议视频型号时复用对应的 `frames` 配置，保留独立的视频权限与握手检查。

- WebRTC 通过编码器设置屏幕共享上限。OpenAI 随画面变化在 1、3、5、8 FPS 间切换，摄像头保留原协商参数。Gemini Duplex 的 WebRTC 模式限制为 1 FPS。
- 独立 JPEG 帧在采集和 WebSocket 写入前分别使用[同一调度规则](../../../shared/live/liveFrameScheduler.ts)。豆包 Seed Realtime 最高 2 FPS，Gemini、千问 Omni、本地默认最高 1 FPS。过早的帧返回 `frameRetryMs`，采集端到时重读当前画面。重连只保留最新一帧，停止共享清除待发图像。
- [本地双工协议](local-realtime-wire.ts)按音频单元携带画面。普通 duplex 默认每秒一个音频单元，明确声明 `capabilities.chunk_period_ms` 后按该周期对齐。每个单元最多附一张待发的最新 JPEG，音频持续、画面不变时也可能不带图。适配器按各自协议组包。服务支持视频只表示可接收，不能由此推断帧率。后台独立观察保持每秒一次。本地高清取帧与原始录制独立于上行压缩。
- [MiniCPM-o 4.5 和 5.5](../providers/local/minicpm-realtime.ts) 在 `duplex` 和 `map.realtime` 下，已授权的动态画面每秒最多更新 5 次本机候选图。宿主只保留最新一张，切换或停止共享时清空。普通双工每秒音频最多发送一张图，[官方 MAP 工具模式](https://huggingface.co/openbmb/MiniCPM-o-5_5#realtime-server)的 omni 输入每秒音频必须带一张图，静态时复用同一张。[vLLM-Omni 的 4.5 高刷新示例](https://github.com/vllm-project/vllm-omni/blob/main/examples/online_serving/minicpmo/README.md)另需主图加拼图，单图桥接不发送此格式。

### 本地双工可选的变化图

仅当本次普通 `duplex` 握手明确允许视频、声明 `capabilities.video_frame_layout = "latest_with_changes"` 和 `capabilities.chunk_period_ms = 1000` 时启用。该布局是本地服务扩展，不能从模型 ID、目录缓存或仅支持视频推断。单图桥接、MAP 和云端协议保持原有发送方式。

- 屏幕、窗口和标签页在授权期间按变化最多每秒采样 10 次。[渲染端](../../../src/features/voice/liveFrameChanges.ts)在 JPEG 压缩前比较最近一秒的像素，局部变化可附历史裁图。大范围改版、尺寸或来源变化及标注变更会清除不再适用的历史。摄像头不生成变化图。
- [双工组包](local-realtime-wire.ts)每个音频单元取最新的一组图。第一张为当前主图，第二张可选，仅供理解历史变化。静态期间复用仍在共享的主图，第二张只随对应的更新交付。停止共享或撤销视频时丢弃两者。变化图不进入高清取帧、委派附件或操作坐标绑定。
- 用配对测试核验 `video_frames` 顺序、实际视觉编码数量和服务端回复。单图服务不能仅靠增加握手声明升级。服务必须实际实现双图解码和输入，否则会丢失历史画面。

## Windows 共享窗口与直接点击

在 Windows 上，共享窗口持续提供最新画面。首次麦克风活动可以预热已有的模型连接。用户明确说出要点击的按钮名时，可以提前读取窗口几何信息和图片尺寸，不能凭画面内容发起输入。需要理解画面、选择目标或规划操作的任务交给会话模型。

GPT-Live 的客户端委派只触发处理。[RTC 事件处理](realtime-voice-session.ts)按同一麦克风轮次、委派时间和静默状态核对完整转写。豆包视频通道和支持视频的本地服务使用当前轮已确认的转写核对请求。[指令路由](live-command-router.ts)区分快捷操作和常规委派。工具早于转写到达时仍可走常规委派。部分转写只用于提前准备或叫停。混合音频、排队指令和不完整的转写不能启动直接点击。

- [共享画面校验](../computer-use/desktop-live-evidence.ts)仅允许普通左键点位在远处小区域重绘后申请复核。比较原图和新图，并将每个落点附近的内容与当前原生截图核对。窗口、授权、布局、焦点和单次凭证检查继续生效。拖动、按键等操作不能沿用已变化的画面。
- 同一获准语音委派执行动作时，如果原生结果只有控件树，且原有窗口共享恰好更新，可随回执附上 `live_preview`。该预览可能早于动作完成，只作辅助证据，不签发坐标锚点。已指定局部回执、等待条件、关闭观察、要求显式读审批或已有图片时不追加。
- [窗口按钮](live-window-controls.ts)支持明确说出按钮名称或依次点击一组不同名称的按钮。每一步只使用当前快照内唯一且可用的原生按钮引用。换页后重新匹配，不保存点击坐标。
- 仅有转写、没有原生工具的本地服务只转发明确的操作或委派指令。复杂任务可以用“交给后台”明确发起委派。系统不会从画面图案、计数或上一次任务推导下一条指令。
- [桌面动作](live-desktop-actions.ts)使用原有权限事务、审批和审计。窗口身份、布局、前台状态和控制权仍需核对。快捷操作不适用且尚未执行时可转交会话模型。审批被拒、已有部分进度或结果未知时保留[交付回执](../computer-use/desktop-delivery.ts)，不能把整组动作当成尚未执行的任务重新提交。

### 独立命令与回执

Windows 的 `act` 支持在窗口、画面引用和可选标题之后写入 `lines`，用于同一稳定布局中相互独立的单击和拖动。完整授权窗口的 `live_frame` 调用可由[命令队列](../harness/tool-bindings/desktop-command-stream.ts)提前派发。仅当会话已有对应窗口的批准或本轮已具备完全访问权限时才进入此路径。快照调用和需单独确认的窗口等待完整请求。需要整组预检、混合操作或等待条件时使用 `batch`，不要与 `lines` 混用。

数组内一条完整指令后的逗号标记该指令可以提交。末条等待完整调用确认。执行器逐段复核窗口、控制权与快照，沿用权限事务、审计和中断机制，停止后不重放整批。新页面、焦点或前一步结果会改变操作含义时，先核对新的反馈。回执保留已送达的步数和末次观察，送达不等于界面已经接受操作。

## 本地实时能力发现

通话指令默认选「自动识别」。设置中手动指定的原生工具、转写分流及仅音频保持原选择。音频和视频权限仍由宿主控制。自动识别只对当前选定的本机通话服务生效。

- [发现流程](local-live-discovery.ts)使用绑定的回环端点和凭据，读取 `/models` 中精确匹配的唯一 ID。登记的服务地址包含 `/v1` 时读取 `/v1/models`。目录缺失时不要求安装额外服务。JSON 兼容端点可用 `realtime_protocol` 声明 `duplex`、`server_vad` 或 `realtime`。MAP、Moshi 和 PersonaPlex 使用不同握手，仍需在设置中明确选择。
- 目录行或握手中的 `capabilities` 可声明 `supports_tools`、`supports_function_calling`、`supports_video_input`、`supports_video_frames`、`supports_input_audio_transcription` 和 `supports_audio_output`。只采信布尔值。同条消息的冲突声明以否认为准，未返回字段保持未知。普通转写桥接只在收到当前麦克风的最终转写后分流。明确不提供转写和原生工具时保留对话与字幕。
- 缓存只存于主进程内存，按渠道、端点、凭据、型号、协议及服务配置区分。握手否认会覆盖目录声明，服务声明的 `revision` 变化时清除旧证据。声明支持、收到有效原生调用、实际执行成功分别记录。已启用的本地协议仍逐次协商，未向云端模型发送探测请求。
- 「检测能力」可在本机服务已启动且空闲时刷新。[隔离握手](local-live-probe.ts)只提供一个没有执行器的测试工具，不采集麦克风、不发送参考音频、画面或会话，不发起推理。服务可能为新会话加载权重。它只能确认服务声明。核对实际调用须用[合成语音和隔离执行器](local-duplex-native.integration.test.ts)，设 `HBS_DUPLEX_ADAPTIVE=1` 可复测同时声明视频和工具的服务。

## MiniCPM 与 MAP 直连

已运行 [minicpmo-serve](https://huggingface.co/openbmb/MiniCPM-o-5_5-GPTQ#realtime-server) 时，用本地回环服务地址和 `/v1/info` 公布的型号登记实时模型。在语音设置中选“MAP · MiniCPM”和“原生工具”。已有转写桥接继续用“双工 16k”，两者不能互换。使用同一协议和能力的其他型号只需登记其 ID，不按品牌名称自动推断。

- [MiniCPM 的 Provider 配置](../providers/local/minicpm-realtime.ts)给出时钟、模式、系统指令和嵌套工具声明。[MAP 适配器](map-realtime.ts)负责 `map.realtime` 子协议、等待 `session.queue_done`、初始化、媒体单元、事件和结果映射。只在握手确认型号、原生工具和输出能力后接受输入。密钥沿用请求头，工具执行、权限和会话记录仍由宿主管理。
- 默认音频输入。选择画面模式后，一秒音频须带一张正在共享的图像。开始共享前不发送音频，停止共享会清除缓存画面与未送完的音频。界面没有变化时沿用当前共享帧。要在不共享画面时继续说话，选择仅音频重新拨号。
- 不提供参考音频时，先开启标注回复，连接只生成文字。需要语音时，设置当前工作区内有权使用的 16 kHz 单声道 WAV 绝对路径。每次通话重新校验工作区权限并向该本地服务发送 WAV 数据。配置了参考音频的通话仍可临时静音和恢复播放。
- 仅解析完整的 `response.tool_call.done`，一次交付对应的 `input.tool_result`。音频单元结束不表示话轮结束。原生 FC 服务未提供独立用户转写，依赖原话确认的控制仍需使用界面。打断播报不会撤销已受理的后台工作。

[协议测试](map-realtime.test.ts)覆盖音视频分帧、语音与文字输出、打断、回执和错误握手。实测使用 `minicpmo-utils` 2.0.6 自带的 Python 服务端和模拟推理后端，两个输入单元之间正确收到一条工具回执。尚未对官方 Python 服务加载真实权重做效果测试。

## Moshi 与 PersonaPlex

在「本地模型 → 添加本地服务」选择「本地生成 → 实时通话」，填写本机服务根地址，例如 `http://127.0.0.1:8998`。手动登记服务中正在运行的模型，再在「语音 → 实时协议」选择 Moshi 或 PersonaPlex。一个端点由服务端决定加载哪套权重。模型 ID 用于 HBS 路由，不能通过通话切换服务端权重。

- [本机 Provider](../providers/local/moshi.ts)把本地地址映射到 `/api/chat`。Moshi 不带查询参数。PersonaPlex 的 `voice_prompt` 使用服务端音色文件名，默认 `NATF2.pt`。可选的 `text_prompt` 默认留空。两项都可能被服务端记录，不要填写隐私和密钥。HBS 不把会话、工作区、系统指令或 MAP 参考音频填进这些参数。
- [会话](moshi-realtime.ts)收到 `0x00` 并且[编解码器](moshi-opus.ts)就绪后才接受音频。双向 `0x01` 传输连续 Ogg Opus，应用侧为 24 kHz 单声道 PCM16。`0x02` 只作为助手字幕。使用通话按钮切换标注回复时，宿主停止播放并显示字幕，仍接收音频以保持解码连续。
- [通话回环](local-opus-call.integration.test.ts)和[上游格式样本](moshi-realtime.test.ts)覆盖重拨、打断、分片与错误握手。这两种服务不提供画面输入、用户转写和桌面委派。打断会清空本地播放，远端连续流没有逐句取消确认。

## 共用逻辑与会话边界

### 区分共享、观察和执行

[桌面绑定](../../main/live-desktop-bindings.ts)把通话、灵动岛和桌面服务接在一起。[感知协调器](live-perception-coordinator.ts)管理前台通话归属和语音接管，业务逻辑通过 `activeCall`、`activeWatch` 和按通话绑定的回调读取状态。[灵动岛投影](live-island-projection.ts)只用于展示。

[LiveShareState](live-share-state.ts) 保存获准的共享目标、最新帧与单次输入凭证。[live_watch](live-watch.ts) 在共享范围覆盖目标时默认复用通话，否则独立连接。显式指定 `observer=routed` 时，只有目标完全相同且不带声音才能复用通话画面。窗口观察不能返回整屏像素。[观察状态](live-watch-state.ts)按所属会话和 `watch_id` 关联报告。收到报告时的最近帧只供复核，无法证明模型看到哪一帧或桌面操作是否成功。

[会话桥](live-session-context-bridge.ts)准备聊天上下文并订阅结果。[委派](live-delegation.ts)处理去重、提交和撤回。撤回补充请求时按通话和宿主请求 ID 校验来源，已并入回合的输入不能单独撤回。打断播报、暂停桌面与停止会话任务分别处理。

### 页面更换、挂断与退出

[主窗口页面](../../ipc/runtime/live-video-grant.ts)按顶层文档持有媒体授权。跨文档导航、渲染进程退出或窗口销毁会撤销旧授权，取消该页拨号并结束该页已接通的通话。同页导航保留通话。依赖旧页面 RTC 的观察随页面失效。插件通话由[插件文档](../extensions/extension-modality-bridge.ts)单独管理，不能使用聊天工具或写入聊天转写。

正常挂断释放共享、关联观察和持续滚动，保留聊天中独立获准的普通窗口操作与录制。[录音结算](../../../src/features/voice/liveCallPersistence.ts)按 `callId` 等待录音收尾和宿主终态，合并刷新历史。空草稿还需匹配原 `ownerToken` 才能撤销。[应用退出](../../main.ts)先发起独立观察关闭，聊天清理后再等待观察、插件通话、桌面和主通话回收。`shutdownAll` 等待管理器仍在拨号、关闭和[写回转写](live-turn-persistence.ts)的工作。

### 协议间复用

- [本地配置](../../../shared/contracts/localLiveVoice.ts)从协议名解析消息格式、音频时钟、轮次和播放截断能力。[本地编解码](local-realtime-wire.ts)逐连接复核采样率、视频和工具能力。用户关掉的能力不会因握手自动打开。Realtime 兼容服务明确拒绝原生工具时，通话界面提示转写分流，已开始的发言不会改道重做。原生 MAP 不提供这种转写路径，能力不符时直接说明原因。
- [实时工具](live-tool-batch.ts)在等待前认领整批 ID。Realtime 单次调用和豆包批次共用最终参数解析，Bidi 单独处理恢复、取消和带对象的参数。工具受理记录与[宿主请求回执](live-delegation-receipts.ts)分开。只按同一通话的宿主请求 ID 关联最终结果，客户端委派先关联原生 ID 再送结果，回执到达顺序不影响最终状态。
- 通话中的“标注回复”只切换本通呈现，保留扬声器原有静音选择和麦克风、共享状态。会话控件适用于音频和画面两种入口。[完整语音口令](live-reply-mode.ts)要求有可绑定的当前麦克风输入。共享音频混入、旧轮次、无可靠语音边界时使用按钮。此切换不保证服务端停止合成音频。
- 独立朗读与转写复用 [HTTP 请求与解码](speech-http-wire.ts)。兼容接口保留旧默认值。仅在回环服务的 `capabilityOverridesByEndpoint[端点指纹][模型 ID].speechProtocol` 显式为 `audio.cpp` 时使用对应的参考音频参数和采样点时间戳。音效、音乐仍走独立的音频生成接口。

## 新增实时语音协议或型号

1. 确认可复用的线协议。对已有专用协议，在 [realtimeModels](../../../shared/providers/capabilities/realtimeVoice.ts) 添加型号并引用相符配置。独立 ASR 和 TTS 见 [speechServices](../../../shared/providers/capabilities/speech.ts)。新渠道还需要注册渠道 ID、端点与凭据解析、目录能力和可选路由。
2. 新协议按[通话契约](live-session-contracts.ts)实现独立适配器，由[管理器](live-voice-session-service.ts)选择并注入传输和宿主回调。保留协议的握手、采样率、工具结果格式、取消、用量与续接语义。回复模式等可在通话中切换的值需在使用时读取，不能在拨号时固定。普通委派不用等待转写。标注使用 `ScreenGuideInput` 绑定麦克风条目或轮次，确认、换轮、失效均由适配器提供明确信号。批量工具用 `reserveLiveToolBatch` 在第一次等待前去重并保留回复位置。
3. 在 [WebSocket 夹具](live-voice-provider-contract.test.ts) 注册事件和能力。专用表中的型号由夹具遍历，同协议新增行自动进入共用场景。对 WebRTC 使用 [RTC 夹具](live-voice-rtc-contract.test.ts)。按供应商实际包结构增加独立断言，尤其注意不同端点、同一条目的乱序事件和不可用能力。新渠道同步更新矩阵。
4. 在仓库根目录执行下方定向验证。增加模型时再核对[贡献指南](../../../CONTRIBUTING.md#验证)中对应的类型和 lint 检查。

```sh
npm run test:app -- electron/services/voice/ electron/services/providers/catalog/model-directory-and-auxiliary-routing.test.ts
```

## 验证边界

离线套件使用真实会话管理器、模拟 HTTP、WebSocket、RTC 信令和隔离的工具执行器。屏幕标注沿用 Windows 平台条件。Gemini Bidi 按服务端轮次边界隔离音频，Duplex 为连续流，不提供逐响应取消。RTC 音视频轨由渲染进程持有。

实际可用性要另行记录具体型号、端点、项目授权与实测范围。在获准真实调用后，可用合成口令和单色测试图检查首包、最终转写、声音、识图和委派次数。把脱敏的事件顺序回放到对应夹具。隔离执行器收到委派只证明任务已送达，真实桌面上的执行结果仍需单独验证。

[本机原生委派联调](local-duplex-native.integration.test.ts)仅在提供 `HBS_DUPLEX_PORT`、`HBS_DUPLEX_MODEL` 和 `HBS_DUPLEX_WAV` 后运行。连接本机已启动的免密双工桥接，使用 16 kHz 单声道 PCM16 WAV 合成口令“按顺序点击 1 到 20”。桥接需要支持声明工具及回传结果。测试使用独立配置、标注回复和模拟执行器，不读真实麦克风。
