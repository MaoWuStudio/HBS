# HBS 架构与运行合同

本页维护进程边界、领域归属与跨模块运行合同。开发环境与验证命令见 [CONTRIBUTING.md](CONTRIBUTING.md)，用户操作见 [应用手册](docs/manual/zh-CN/index.md)。

## 进程和模块归属

数据和生命周期各有唯一的权威 owner，缓存与投影可重建。新增进程或协议边界须有明确的权限隔离、故障隔离或独立生命周期需求。

```text
Renderer → typed preload → IPC ─┐
Headless ───────────────────────┼→ Host 聊天运行时
后台任务 ───────────────────────┘   └─ Harness Core
                                      ├─ 模型适配器 → AI 协议包、渠道传输
                                      ├─ 工具 → Host 权限与平台能力
                                      └─ 存储 → Host 会话数据库
```

| 区域 | 职责与依赖 |
| --- | --- |
| [src](src) | Renderer 管理显示、交互和客户端投影，通过 typed preload 提交意图。默认前端页面与模板在 `src/frontends/default/`，公开前端运行时适配在 `src/frontend-runtime/`，各领域状态、控制器与共享领域组件在 `src/features/<domain>/`，`src/components/` 仅放跨特性复用的品牌、状态面、弹层与内容渲染组件。 |
| [electron](electron) | Main 组装生命周期（入口 `electron/main.ts` 及 `electron/main/`），preload 暴露 typed API（聚合入口 `electron/preload.ts` 及按领域拆分的 `electron/preload/api-*.ts`），`electron/ipc/<domain>/` 校验可序列化请求并委托 `electron/services/` Host owner。业务与权限裁决归 Host，Host 持有 Provider 适配、持久化和平台能力。 |
| [shared](shared) | 跨进程可序列化 DTO、schema 和纯逻辑按业务领域（`agents/`、`chat/`、`contracts/`、`permissions/`、`providers/`、`regex/`、`runtime/`、`workspace/` 等）组织并保持进程中立；手机端同步由 [mobile-sync-contracts.mjs](scripts/checks/mobile-sync-contracts.mjs) 校验跨领域子集，带回调或 `AbortSignal` 的内部 port 留在进程内。 |
| [Harness Core](packages/harness-core/README.md) | 模型、工具、事件与存储由 Host 注入；Core 拥有会话循环、原始 transcript、压缩和运行结果，保持零运行时外部依赖。 |
| [AI 协议包](packages/ai/README.md) | 提供 Chat Completions、Responses、Anthropic Messages 和 Gemini GenerateContent 的统一单次采样入口。桌面与手机共享 `packages/ai/src/protocol.ts` 的纯协议依赖，复用 `shared/providers/`。AI 和 Harness Core 互不依赖。宿主保留渠道选择、凭据、代理、专用传输、原生续接、工具权限与重试策略。 |
| [Frontend API](packages/frontend-api/README.md) | 定义可替换前端与隔离插件桥（`src/frontends/minimal/` 为独立验收消费者，仅按公开包导出使用）。 |
| [plugins](plugins/README.md) | 随包工作面插件（`plugins/`）与官方可独立安装扩展复用同一插件清单与隔离能力桥；Host 持有原生浏览器、PTY、Git、Documents 与工作区权限。 |
| [Native](native/runtime-command-broker/README.md) | `runtime-command-broker` 的 broker、runner 与提权 setup 各司其职（Host 提供授权证据、策略与取消，具体隔离保证取决于所选后端）；`computer-use-sidecar` 为 Windows 桌面控制 Rust MCP sidecar（UI Automation、原生 OCR、视觉裁剪与受控输入保护）；`bergamot-sidecar` 为 C++17/CMake 本地离线网页翻译 sidecar（配合随包 Bergamot WASM 与 `en <-> zh-Hans` 模型）；`linux-command-sandbox` 为 Linux Bubblewrap 命名空间启动守卫（`guard.c`）；`linux-desktop` 为 Linux AT-SPI / X11 / Wayland Portal 桌面控制助手。 |

应用、Headless 和应用测试通过源码别名解析各自使用的 `frontend-api`、`ai` 与 `harness-core`，无需预先构建子包。独立包消费者由各包的 build / pack 入口验证。Main 持有 Core 会话循环，通过 `HarnessModel.stream(request)` 注入模型适配器。四套模型适配器在 [协议公共函数](electron/services/providers/protocol/harness-model-primitives.ts) 中复用取消管理、增量事件转换与适用的工具校验，各自处理协议事件、媒体和终止条件。宿主继续管理订阅认证、网络连接与原生续接。QuickJS worker 的工具编排与协议转换使用独立执行模式，后者仅接收去除渠道凭据的协议数据。

Core 为每次采样分配 `requestId`、模型轮次和尝试序号，负责调度重试。Host 的[请求进度](electron/services/providers/protocol/provider-request-lifecycle.ts)在一次采样内按发送顺序区分凭据切换、参数修正与原生续接。成功响应头或协议确认只表示已连接。实际输出和协议终止分别驱动响应与结算。Renderer 通过现有 `bridge:message` 接收 `attempt_progress`，仅更新对应的活动回复。进度不进入会话历史。[错误证据](electron/services/providers/protocol/provider-request-failure.ts)留在 Main，重建错误事件时须保留状态、等待时间和已观察到的远端活动。

### Host 入口

桌面 IPC 校验来源、解析请求并投递给 [Host 聊天运行时](electron/services/chat/dispatch/chat-runtime.ts)。Headless 与后台任务复用会话接纳、派发、权限和结果结算。桌面端与 Headless 分别装配 [Host 工具服务](electron/services/host/)，Headless 不注册桌面 IPC 通道。

1. **接纳**。用户回合与引用复用[输入校验](electron/services/chat/composer/chat-admission-data.ts)，先核对字段结构、数组、文本编码与字节长度，再由各自的入口验证会话与引用来源。
2. **装配**。原生请求使用 Core 模型租约。[工作区工具绑定](electron/services/chat/dispatch/chat-dispatch-harness-core-tool-binding.ts)在解析授权前固定本轮工具、工作区和媒体能力。即时授权与延迟授权共用执行记录。[搜索路由](electron/services/chat/providers/chat-search-plan.ts)在工具列表编译后确定。[外部智能体派发](electron/services/ai/provider-manager-external-dispatch.ts)只接收已绑定工作区的外部路由。
3. **投影与结算**。[流式投影](electron/services/chat/dispatch/chat-stream-projection.ts)将模型增量同步到本轮记录和界面。派发入口协调取消和结果结算。

Linux Headless 入口复用同一 Electron Host。运行 `node scripts/headless/build-headless.mjs <输出目录>` 后，构建目录中的 `manifest.json` 声明版本、入口、worker、手册及完整相对路径清单，并记录源码提交和工作树状态。启动时可用 `--run-config` 提供渠道、模型、工具、权限或双模型配置；显式 CLI 参数优先，凭据由所选 Headless state 中的渠道配置解析。

用 `--output-dir` 指定运行产物目录。`native-events.jsonl` 每行是一条带 `schemaVersion` 的原生观测；`run-result.json` 包含会话快照、工作区前后证据、按请求去重的 usage 及生命周期回执。缺失的 token 计数为 `null`。保留 Host 时可先读取 `turn_completed` 回执，关闭后再读取最终结果。单独的完成回执记录结果文件的 SHA-256。状态、产物和控制文件均位于任务工作区之外。

| `electron/services/` 下的 owner | 职责 |
| --- | --- |
| `host/` | 平台启动装配、桌面与 Headless 工具服务组装及控制工具可用性检查 |
| `ai/`、`providers/` | 应用侧路由与能力协调、渠道认证与目录、显式绑定的协议适配器以及统一走宿主代理的协议传输 |
| `chat/`、`harness/`、`session-operations/` | 会话接纳、运行编排、子智能体、上下文、通用正则管线与会话隐私保险箱（`harness/regex/`）、会话生命周期 |
| `tools/`、`tools/permissions/`、`sandbox/` | 工具注册与治理、授权和审批、策略及真实隔离证据 |
| [tools/mcp](electron/services/tools/mcp/README.md) | MCP 发现、协议协商、调用、认证和连接回收 |
| `config/`、`persistence/`、`runtime-events/` | 配置、正则规则、[多模态渠道与语音偏好](electron/services/config/modality-settings.ts)、密钥、SQLite 数据、耐久事件与启动恢复 |
| `extensions/`、`assets/`、`app-resources/`、`gen-ui/` | 插件安装/市场同步/后台自动更新与能力、命令 Hook 的用户信任记录、资产发现、应用帮助、只读会话资源地址与会话内离线交互界面（CAS 封存与按历史位点隔离状态） |
| `connections/`、`secretary/` | 第三方应用连接中心（Google/Microsoft/GitHub OAuth、CLI 连接器、IMAP/SMTP 与作用域脱敏）、个人秘书宿主运行时、主动研究、可编辑待确认提案、后台自动化与来电协调 |
| `workspace/`、`trash/` | 工作区登记、文件与文档、检索、文件恢复和回收站 |
| `browser/`、`terminal/`、`computer-use/` | 浏览器环境和页面身份、用户 PTY 资源与控制、桌面窗口控制租约与平台适配 |
| `voice/`、`prediction/`、`notifications/` | 实时语音/听写与转写、指令预测与本地风格画像、工作台与系统通知 |

### 桌面平台边界

[Host 启动装配](electron/services/host/platform-composition.ts)只保存系统、架构、运行入口和显示会话类型。各模块在自己的选择器内决定所用实现，启动装配不加载原生依赖、不读取密钥、不发放权限。[桌面入口](electron/main/application-platform.ts)分别在应用就绪前后应用显卡与系统验证设置。Headless 构建固定使用无界面入口，即使继承了显示环境变量也不装配桌面控制。

- [工作区路径](electron/services/workspace/workspace-platform.ts)统一 Git 信任目录、工作树与会话标识的路径规则。POSIX 文件名保留大小写和反斜杠。词法比较不授予文件访问权限。
- [凭据](electron/services/persistence/credential-platform.ts)复用异步系统存储接口，按需检查 Linux 密钥环。[浏览器身份验证](electron/services/browser/browser-native-consent.ts)按平台选择 Windows Hello 或 Touch ID。已保存的用户偏好优先于平台默认值。
- [文档运行环境](electron/services/workspace/files/document-runtime-backends.ts)在 Windows 校验托管 Python 与 Collabora Office 转换组件，在 Linux 和 macOS 校验随包 Python 与系统 LibreOffice。组件准备只复用进行中的任务，后续请求重新检查磁盘状态。
- [用户终端](electron/services/terminal/user-terminal-process.ts)在 Windows 走 ConPTY broker，在 Linux 和 macOS 走 POSIX PTY。日志、会话复用、输入和取消由同一个工作台服务管理。模型命令独立经过 Host 授权和任务记录。[命令后端](electron/services/tools/runtime-command/command-backend.ts)将启动器和终端类型配对，按本轮策略检查隔离能力。
- [Linux 命令后端](electron/services/tools/runtime-command/linux-command-sandbox.ts)使用系统 Bubblewrap，将可表达的受管权限档映射为只读根和授权写入挂载。限制网络的命令使用独立网络命名空间。授权的 `/tmp` 是命令私有的临时空间，已登记的工作区按原路径挂载。[启动检查](native/linux-command-sandbox/guard.c)在命名空间内重新核对路径身份、挂载权限、工作目录和授权时效。无法表达的策略（含拒绝 glob）、缺失组件和隔离失败均不启动目标程序。macOS 尚无受限命令后端。只有本轮已明确获得完全访问权限的命令才能使用直接执行路径。
- [桌面控制后端](electron/services/computer-use/desktop-backend.ts)同时决定插件暴露的工具参数、启动方式与取消方式。平台支持、插件安装与启用、各次操作审批独立判断。[可用性检查](electron/services/host/control-tool-availability.ts)用于工具声明、秘书工具和 Headless 能力报告，不改写会话保存的工具选择。Host 持有桌面控制授权、暂停和目标窗口的生命周期。Windows 连接原生 sidecar。
- [Host 接线](electron/main/live-desktop-bindings.ts)连接地爬、桌面控制和观察传输，灵动岛只处理界面与受信命令。通话和桌面任务可以独立存在。页面、共享和观察的释放范围见[通话生命周期](electron/services/voice/README.md#页面更换挂断与退出)。
- [执行器](electron/services/harness/runtime-control/runtime-computer-use-tool-executor.ts)核对身份、权限与目标。[桌面服务](electron/services/computer-use/computer-use-service.ts)在同一处变更预留、持有、暂停与释放。根会话用于排队，结束回合按实际会话与轮次匹配。恢复后仍要复核计划和目标。符合条件的[窗口录制](electron/services/computer-use/desktop-recording.ts)可以随目标跨轮，输入控制权按轮释放。
- [观察登记](electron/services/computer-use/desktop-observation-store.ts)保存窗口、原始元素和坐标锚点。[模型文本](electron/services/computer-use/desktop-observation-text.ts)和[原生参数](electron/services/computer-use/desktop-arguments.ts)分别转换。内部采样不能替代已交给模型的快照。输入与后续观察分别判定，[交付回执](electron/services/computer-use/desktop-delivery.ts)保留部分进度和不确定性，后读失败不能触发输入重放。
- [Linux 桌面控制](native/linux-desktop/desktop.py)复用 AT-SPI 控件识别、快照、裁剪坐标和手势协议。[X11](native/linux-desktop/x11.py)通过 X-Resource 校验窗口进程，Composite 仅读取目标窗口，前台输入经 XTEST 检查焦点和遮挡。[Wayland](native/linux-desktop/wayland.py)通过辅助功能总线识别同一用户的应用窗口。图像和设备输入使用独立的 [XDG Desktop Portal 会话](native/linux-desktop/portal.py)，按实际授权返回共享源和设备。共享源沿用宿主窗口保护，不继承应用窗口授权。暂停、停止、轮次结束或进程退出释放共享，不保存恢复令牌。

仓库自管的 `.hongbaoshu/tool-presets/` 只存 JSON 工具预设；工作区内生成的本地运行副产物子目录（`file-recovery/`、`recent-work/`、`file-annotations/`、`cache/` 等）在创建时自动写入子目录 `.gitignore` 自忽略，运行状态、凭据、模型记录与构建产物（`dist/`、`dist-electron/`、`build/`、`release/`、Rust `target/`）位于 Git 忽略范围，新增自管路径时同步检查 `.gitignore` 和 `.ignore`。工作区常驻工程约定由根目录 `AGENTS.md` 提供（`/init` 与配置入口统一指向 `AGENTS.md`；仅当 `AGENTS.md` 不存在时只读兼容回退读取 `CLAUDE.md`）。同一稳定 ID 的已启用工作区资产覆盖当前工作区的 profile 资产，schema 版本与内容 revision 分别处理。

## 前端、工作面与文档

- Renderer 启动器装配单一前端根与 Frontend Runtime。工作区解析使用[纯选择器](src/features/sessions/sessionWorkspaceSelectors.ts)，确认、提示与通知通过[共享界面上下文](src/components/ui/workbenchUi.ts)交给前端展示。设置页与 Host 从[设置注册表](shared/settings/settingsRegistry.ts)读取默认值、归档天数范围和窗口关闭行为。
- 聊天正文、思考区和文件预览共用 [MarkdownContent](src/components/content/MarkdownContent.tsx)（保留源位置，图表按需渲染，失败时源码仍可读）。配置文档的阅读与按范围编辑由 [ConfigurationMarkdownDocument](src/features/configuration/ConfigurationMarkdownDocument.tsx) 与 [asset-document-resources.ts](electron/services/assets/asset-document-resources.ts) 按精确资产、安装实例或工作区 lease 解析。
- Markdown 的 `chart` 数据合同由 [Frontend API](packages/frontend-api/src/richContent.ts) 解析。[图表渲染器](src/features/content/chartRenderer.ts) 按需加载离线 SVG 引擎，依据已校验的数据构造显示选项。默认前端持有交互实例，插件可请求同一引擎生成的[静态预览](plugins/README.md#正文图形)。正文展示与 `publish_ui` 沙箱的执行策略独立。
- 消息编辑使用会话历史回退（接受新消息后结束撤销，文件状态独立），分叉有独立入口。主/侧会话各持草稿，插入引用、批注或技能先进入目标草稿，由用户发送。
- [安装注册表](electron/services/extensions/extension-installation-store.ts)保存安装身份、来源和卸载选择，供插件管理与运行时查询。随包插件首次启动自动安装，后续同步代码时保留数据与停用、卸载选择。页面关闭时的编辑结算归当前文档，故障与重试规则见[插件作者指南](plugins/README.md#documents-消费者需要的规则)。
- [音视频播放器](src/frontends/default/content/DeliveryPlayer.tsx)在播放和引用前核对交付文件身份。时间点和区间按文件修订、来源和时间码写入草稿，截帧则写入 PNG 附件。位置引用不携带预览 URL 或原媒体字节。
- Files 的引用和批注绑定工作区、实际路径与引用快照。Documents 的 Markdown 正文、工作副本、批注、修订和编辑回执由 Host 持有，BlockNote 页面消费公开接口，冲突时保留待处理输入；详见 [Documents 消费者规则](plugins/README.md#documents-消费者需要的规则)。

- **活动实例与复测**。[运行预览协议](shared/gen-ui/runtimePreview.ts)区分状态、画面和控制动作。[宿主登记表](src/features/runtime-preview/runtimeRegistry.ts)按文档签发临时标识，关闭后撤销。插件通过[运行预览](plugins/README.md#运行预览)发布用户可控的活动。模型经[会话运行工具](electron/services/harness/tool-bindings/runtime-preview-tool.ts)访问同会话已挂载的 GenUI 沙箱，沿用交互视图策略和单工具偏好。操作由实例声明，页面自行保存检查点。冻结画面不会暂停任务。桌面预览仅在对应控制会话内复用已有观察帧。
- **画面批注**。[选区批注](src/features/chat/attachments/FrameReview.tsx)按原画面比例记录选区，把用户意见和带标记的 PNG 一起交给对应草稿。文件引用保留来源版本及时间或场景位置。灯箱按需列出当前消息窗口内的媒体交付物。

[插件托管任务](electron/services/extensions/background-runtime.ts)由桌面 Host 按安装代次、任务声明和单独授权管理。手动、定时与同包事件共用资料版本和持久化运行记录，复用工作台调度器。模型选择和纯推理通过[能力服务](electron/services/extensions/background-capabilities.ts)接入，专业模态复用各自执行器。服务型任务通过同包 MCP 操作与交付回执恢复。用户可选择让秘书接收完成通知，调度与结果读取独立于秘书和页面生命周期。接口见[托管后台任务](plugins/README.md#托管后台任务)。

[共享业务能力](electron/services/extensions/public-capabilities.ts)以调用方声明、安装身份、用户选择和本机验证记录解析实际提供方。[插件合同](plugins/README.md#共享业务能力)可接入受管推理和经适配的 MCP 操作。适配声明随插件安装或在本地维护，授权、执行回执与验证状态由 Host 管理。公开入口不转授提供方的原始页面桥或服务目录。

[输入器命令目录](shared/commands/commandDirectory.ts)按当前工作面投影可用动作。动作标识、[分层布局](shared/commands/commandLayout.ts)和执行权限各自独立，交互绑定文档和草稿修订。插件的[命令选择器](plugins/README.md#宿主命令选择和本页快捷目录)只返回当前文档的可选项及经确认的结果。

[个人命令](shared/commands/personalCommands.ts)是作用域内的声明资产。方法与流程、声明编辑和智能体管理使用[同一资产服务](electron/services/assets/personal-command-store.ts)。[执行绑定](electron/services/extensions/personal-automation.ts)将个人命令作为独立消费者，复用公共能力、已有巡检、托管任务和调度器。定时和事件仅接收确认的持续输入，事件不携带会话正文。已有巡检和后台任务继续由原服务持有时钟、回执与取消权。工作流引用按实际父会话、父回合和修订执行。

## Provider、工具与模型预算

- **工作面与工作区规则**。[能力规则](shared/workspace/capabilityPolicy.ts)按资源类型和稳定标识读取生效工作区，再合并工作面规则与工作区局部设置。[会话装配](electron/services/harness/agents/workspace-session-profile.ts)优先匹配工作区集合 ID。未指定 ID 时只有唯一匹配的目录可确定归属。无范围记录时沿用全部工作区，已限制的资源在归属不明或不匹配时停用。[宿主目录](electron/services/workspace/capability-catalog.ts)读取已注册工作面及默认人格基线，实际回合再按会话、场景与工具权限装配。全局工作面名单与工作区范围取交集，未声明名单的资源保留旧规则。独立智能体工作面按包与应用标识读取规则，秘书与其他隔离会话分开处理。插件内资源仅对来源包已注册的工作面开放，管理位置与快捷入口见[插件协议](plugins/README.md#独立工作面与快捷入口)。工作区可以收窄范围或单独修改披露时机。恢复时机保留独立开关，显示位置和快捷入口不授予执行权限。

- [资产清单](electron/services/harness/agents/runtime-asset-inventory.ts) 负责扫描和刷新，插件安装变更直接使[缓存](electron/services/harness/agents/runtime-asset-cache.ts)失效。当轮的[模型与工具能力](electron/services/chat/dispatch/chat-turn-capabilities.ts)根据所选路由、工作区和渠道配置确定。管理工具的提示词名称和执行绑定共用[同一次选择结果](electron/services/harness/tool-bindings/settings-tools.ts)。
- **音视频读取**。[渠道判定与参数](shared/tools/mediaRead.ts)由工具页与派发共用。普通创作的 `media_read` 从工作区或会话取得版本化来源。Google 可上传整份文件再限定分析区间，OpenAI Responses 按本轮视频引用回填客户端读取结果或发送已解码的音频。手动复核独立绑定用户选择，停用渠道实现同时阻止主动与手动读取。
- **工具披露**。原生聊天按权限和配置准入工具。[披露策略](electron/services/harness/tool-bindings/programmatic-catalog.ts)默认直接声明基础操作、内置浏览器 `browser`、子任务派发与结果读取。浏览器和桌面操作默认由当前会话执行，桌面工具按需发现。工作面和工作区可以调整工具提供时机。技能上下文关闭或目录过长延迟加载时直接提供 `skills_list`。其余能力通过 `access_tool_catalog` 以名称和中文短标签发现，按 `name` 或 `names` 读取的完整描述与参数进入工具结果。创建目标、启动子任务、查询目录和完成工作都沿用相同的顶层工具声明。工具配置、权限和模型路由决定可用范围。
- **双模型编排器（Orchestrator）**：启用后由 Host 按会话调度只读规划与审查阶段（`orchestratorModel`，纯问答直接回复，需变更操作时经 `exit_plan_mode` 移交自包含计划）与遵循会话权限的执行阶段（`executorModel`，遇计划外分歧或触发重规划条件时经 `request_orchestrator_review` 交回审查），两侧独立维护推理档位与服务速度档位（[orchestratorSettings.ts](shared/agents/orchestratorSettings.ts)）。同一角色的规则位于稳定前缀。Host 将阶段记录定位到原始消息边界，已验收且仍可见的工具调用承载计划和报告，压缩移除该调用时从当前交接状态补齐正文。
- **模型目录与派发**。[宿主目录](electron/services/providers/catalog/provider-model-catalog.ts)按端点、协议、凭据和安装身份保存最近成功的发现结果。[模型投影](electron/services/providers/catalog/model-directory.ts)按实际凭据范围组合聊天和媒体能力，供辅助路由、秘书及[插件选择](plugins/README.md#模型选择与用途路由)使用。模型名称和家族只用于展示。读取选择器不触发远程发现或分配凭据。[选用策略](shared/providers/modelDirectory.ts)区分停用、可调用名单、隐藏和只允许手选，执行前由宿主复核。普通输出上限沿用正整数语义，任务或人格显式值优先于模型覆盖和渠道默认。
- **渠道、协议分流、凭据与代理一致性**：[渠道管理](shared/contracts/providerManagement.ts) UI 与 `configure_provider` 共用 Host 配置与凭据 owner；密钥保存在 Host 密钥库，审批、日志与工具结果只用公开信息与绑定引用。Main 进程发起的外部供应商 HTTP/WebSocket、token 预估与模型目录请求统一走对齐宿主代理配置的传输层。协议层支持多协议网关路由（`chat_completions`、`responses`、`anthropic_messages`、`google_generate_content`、`auto`、`by_model` 及逐模型 `modelProtocols` 覆盖）、官方预设（含 MiniMax 原生 Messages、豆包/火山方舟 `volcengine` 等）、Google 官方渠道可在自动分流、`Interactions API` 和 `generateContent` 之间选择、Anthropic 官方与第三方中转版本/认证回退、OpenAI（`30m`/`12h_prefix`/`12h`）与 Anthropic（`5m`/`1h`）提示缓存对齐，以及统一模型标识归一化（[modelIdentity.ts](shared/providers/modelIdentity.ts)）与模型感知的 `apply_patch` 路由。
- **本地模型**。[桌面控制](electron/services/providers/local/runtime-control.ts)按保存的回环端点核验服务和模型，托管进程仅凭持有的子进程句柄停止。智能体的 [Ollama 管理工具](electron/services/providers/local/ollama-management.ts)仍沿用原会话的命令授权。显式选择 Ollama 时通过原生目录和 [聊天协议](electron/services/providers/local/ollama-chat.ts) 读取模型和派发请求。云端别名仅可手选，限制本机推理的请求在发送前复核实际模型来源。
- **本地生成服务**。[服务登记](shared/contracts/localRuntime.ts)以回环服务及模型 ID 记录用途和参数。模型目录与执行器读取同一份登记。生成服务不进入聊天候选，选择启动程序归桌面用户。智能体可通过 `configure_provider` 的 `register_generation` 登记模型，通过 `configure_agent` 的 `routing` 调整[生成模型与作用范围](shared/contracts/generationScopes.ts)。新建桌面会话由主进程保留初始选择。单次工具调用独立于已保存的默认值。脚本与 MCP 的文件使用原有工作区授权和交付通道。
- 同一服务可按型号选择[生成操作](shared/contracts/localMedia.ts)。vLLM-Omni 的同步与异步视频共享[表单转换](electron/services/tools/video-generation/video-transport.ts)。[ComfyUI](electron/services/tools/comfy-workflow.ts) 支持同一服务登记图片、视频、音频和 3D 工作流。宿主授权后上传素材，按用户登记的版本、标量、文件槽和输出节点执行，单次调用不能替换图。恢复时核对原服务、凭据、型号和模板。停止等待不会删除产物或中断其他任务。图片沿用暂存交付，视频、音频和 3D 可按原任务 ID 回查。
- **HBS 3D 本机接口**。[请求实现](electron/services/tools/video-generation/video-transport.ts)向服务根路径下的 `/models/3d/generations` 提交 multipart 表单，传 `model` 和 `prompt` 或 `sourceImage` 文件，可选 `mode`、`faceCount`、`pbr` 和 `textureResolution`。同步响应为 `model/gltf-binary` 或二进制流。异步响应为含 `id` 的 JSON，使用 GET 查询同一路径下的 `/{id}`，当 `status` 为 `completed` 时从 `/{id}/content` 读取文件。桌面按任务 ID 与原服务和凭据身份恢复，交付前校验独立 GLB。此接口需要服务端适配。
- **通用正则管线与双向隐私保险箱**：[shared/regex](shared/regex) 与 `electron/services/harness/regex/` 提供 6 阶段正则管线（`user_input`、`tool_read`、`prompt_projection`、`output_persist`、`display`、`tts`）与会话级双向隐私保险箱，敏感实体在送往远端模型或外部 MCP 前替换为会话内占位符（`⟦类别#N⟧`）并在本地展示/执行边界流式还原，规则增改弱化防护时触发单向审批棘轮。
- **能力探测与窗口冻结**：模型目录缺失或容量估算不足不代表请求不受支持——协议允许时保留尝试路径，未知保持未知，失败保留实际原因。普通聊天不设隐藏调用次数、步骤或总时长上限；适配器不把本地预算或模型可纠正的参数错误当作协议损坏。会话预算在新轮次接纳时由 Host 冻结（已知容量下取较小有效值），压缩策略按全局、人格、会话覆盖解析。Gemini 原始响应诊断由 `providers/diagnostics/` 按会话管理（默认关闭，存储失败不影响响应交付）。
- **工具准入、错误交回与中止**：工具声明通常由当轮准入集合派生。同路由、同目录且沿用父人格和委托角色的原生前缀分叉可复用已核验的父采样 Host 工具声明；查询与执行仍受子会话当步的工具集合和权限约束。供应商托管搜索按子会话权限与路由单独装配。已挂载 MCP 按 [MCP 准入合同](electron/services/tools/mcp/README.md#chat-准入与工具可见性) 提供，编排入口复用叶子工具权限。成功、工具业务失败、未执行与副作用未知是独立事实：工具失败、超时或结果未知优先作为真实工具结果交回模型，通用工具循环绝不自动重放副作用未知的操作（MCP 新版断流重发保留重复执行警告），后续观察与独立工作仍可继续。整轮中止须有明确的用户取消、生命周期或运行完整性依据，系统错误不伪装成模型结论或用户停止。长结果通过分页、游标或句柄续读，适配与投影层不对分页结果做静默二次截断。

### 辅助上下文预算

HBS 自动生成的辅助上下文以**单片段 10K tokens** 为设计预算。超出时优先精简、建索引或改按需读取并保留原文读取路径，避免机械拆片全量注入，绝不静默截断权限或用户指令。估算仅用于规划，不据此拒绝请求或新增运行时裁剪；用户正文、完整会话、总上下文、模型输出和一般工具结果均不受此设计预算约束。

### 历史、压缩与展示

- Core transcript 保留原始事实；上下文 checkpoint 按完整消息和工具交换为单位压缩，保留未完成工作，稳定指令、权限、工具声明与工作区状态按 owner 重新装配。
- 轮前 Hook 生成的上下文放在当轮用户消息之后。工具回执或模型采样触发的 Hook 上下文按首次投影的消息位置追加，同轮后续请求沿用该位置；协议适配器保持工具调用与结果配对。
- 桌面端对会话执行编辑、截断与分叉时，[历史命令](electron/services/persistence/session-history-commands.ts) 持有该会话的变更锁，按实际记录归属选择写入方式。未认领的草稿不能改写历史，划词 AI 记录受专用写入规则保护。
- [消息读取](electron/services/persistence/database/session-message-reader.ts) 先解析分叉继承关系，再按读取模式还原正文与图片。图片存储只处理资源字节及其引用。[会话索引投影](electron/services/persistence/session-index-projection.ts) 只使用调用方传入的行，分叉和回退在当前事务的数据库连接上处理用户消息投影。
- [会话分页与检索](electron/services/persistence/session-discovery.ts)在只读线程执行。`session_activity` 与消息和会话写入同事务更新，按最后消息时间（空会话用更新时间）及会话 ID 降序翻页。启动时按 ID 补取上次打开的会话和父会话，索引完整后再做缓存清理与自动归档。快速打开器按页检索可见会话中的用户与助手展示正文，跳转沿用消息定位入口。
- [历史读取线程](electron/services/persistence/renderer-history-read-model.ts)按会话和请求位置复用已完成的消息页，只在同一个只读连接上使用。SQLite `data_version` 改变即作废缓存，覆盖不改变历史修订号的投影更新和回退操作。
- 会话数据库的[结构迁移](electron/services/persistence/database/workbench-schema.ts)独立于应用发布。新库和已有库按相同顺序应用迁移，`workbench_migrations` 保存序号、名称、SQL 的 SHA-256 与执行时间。已发布脚本保持不变，后续变更追加脚本。迁移、记录、格式标记与结构验证在同一事务内完成。消息信封、历史快照、分叉链和压缩点分别由各自的解码器校验版本。兼容性测试使用[冻结的合成旧库](electron/services/persistence/database/test-support/session-ledger-v0.sql)。
- Core 消息中的内联图片按原始字节的 SHA-256 共享，消息展示行和历史快照分别持有引用，最后一份引用释放时回收。
- [历史图片预览](electron/services/persistence/session-image-preview-read-model.ts)在后台只读连接上复用图片描述与原图 SHA-256 校验结果。每次仍检查当前消息、附件归属和字节长度。只读连接的 `data_version` 改变后，只有确认变化仅来自预览线程自身的缩略图写入，才沿用原校验结果。首次打开、其他连接提交后再次打开及读取原图时均核对完整字节。
- Renderer 通过 `session:patch-state` 提交会话字段变更。Main 校验请求后交给[会话状态写入线程](electron/services/persistence/session-state-writer.ts)按接收顺序处理。线程在写事务中校验最新记录的归属并合并字段，提交成功后才返回回执。会话索引读取以及重命名、草稿确认、分叉等会话操作异步等待先前的变更处理完毕，单个会话的元数据读取只等待该会话的变更。关闭数据库前完成已接收的写入。
- 会话数据库采用 WAL 模式，主进程、会话状态写入线程和后台压缩线程使用 `synchronous=FULL`，提交时同步写入日志。提交后，[WAL 维护服务](electron/services/persistence/database/wal-checkpoint-maintenance.ts)按连接原有的自动检查点阈值合并唤醒请求。后台线程用 `PASSIVE` 检查点回写日志，遇到读事务占用时留待后续处理，定时检查也覆盖其他写入。保存无需等待后台回写，关闭会话数据库时等待线程退出。
- 会话数据库同样按 UTF-8 原始字节的 SHA-256 在 `session_text_blobs` 中共享消息展示行（`content`、`thinking`、`segments`、`tool_calls`、Core 信封）与不可变历史快照中的重复长正文（256 字节起，保留需要 SQL 扫描的 `bundleDigest` 与工具内联图片数据），由 `message_text_refs` 与 `history_text_refs` 引用计数并在最后一份引用释放时回收。[后台压缩任务](electron/services/persistence/database/cold-text-compression.ts) 在打开会话数据库时及运行期间定期检查冷会话的可压缩文本块（1024 字节起），对 zstd 压缩结果做往返核验，写入时复查活跃状态和运行中的轮次。分页读取仅按需解压当页所需块。
- 大型工具结果（命令输出、文件读取、代码搜索、目录枚举、网页抓取、纯文本 MCP 及通用大文本结果）在写入正文共享槽时预生成紧凑摘要与版本指纹；历史页开启延迟展示时直接投影摘要而不读取大文本块，卡片展开并请求完整输出时再按单条调用的引用分页回读原文。
- 分叉以不可变历史引用共享继承消息正文，包括纯文本、工具、推理、图片和跨历史段落的消息。子会话保留用于索引、定位和外键的消息身份。分页按读取范围解析正文，挂接独立会话资源或权限证据的投影保留本地行。
- 普通续聊和启动中断恢复优先读取已验证压缩点之后的正文。持久化索引记录前缀身份及完整性，续聊按需解析原始消息，启动恢复原子提交当前轮次。Core 派生的追加式快照修订通过不可伪造的过渡记录让 `HbsHarnessStorage` 在 O(1) 内跳过已核验前缀的逐条重验，任何历史修改或不可信快照仍完整校验并拒绝。终轮保存的快照缓存失效时，仍可依据有效索引核验前缀并写入新增消息和变化的轮次。旧正文可被回收，随后从冻结的历史位点回读并校验摘要。旧数据缺少索引、压缩点不适用或索引失效时，沿用完整快照校验。模型请求由 Core 投影压缩摘要和后续消息。
- 会话数据库可用前缀长度和有序消息 ID 的摘要保存采样记录。读取时以当前快照的顺序校验该前缀，重试和完整导出可取得精确的消息 ID。同一库内直接存放消息 ID 的采样记录仍可读取。
- 默认前端保留实时消息尾部和阅读位置附近的历史页。离开阅读窗口的正文可回收，双向分页和跳转使用持久化消息 ID 定位，并在替换页面时保持可见消息的滚动位置。
- 手动压缩覆盖当时可安全压缩的全部历史。自动压缩保留最新完整消息组，在默认 64,000 Token 的共享预算内依次保留用户图片、用户原文、近期连续消息组。旧截图操作按组参与摘要，不阻断向前查找用户要求。压缩点按消息 ID 引用用户文字，按消息 ID 和内容位置引用图片。重建时按原顺序标记为历史内容，已在近期消息中的内容只出现一次。原始附件与工具结果仍归会话历史所有。主会话可用 `access_tool_catalog` 的 `@images` 查询当前分支的历史图片，按权限通过 `view_image` 回读。超窗时按完整组缩批，失败、取消或版本冲突时保留原 checkpoint。实时与重启读取按 checkpoint ID 去重，界面展示完整摘要正文。
- 工具展示从同一 Core 结果的 `metadata.hbsToolCallDisplay` 与结果内容经 [toolCallDisplay.ts](shared/runtime/readback/toolCallDisplay.ts) 统一投影（图片留在 Core 内容），贯通验证见 [harness-core-tool-presentation-integration.test.ts](electron/services/chat/providers/harness-core-tool-presentation-integration.test.ts)。

### 项目记忆与子任务

- 项目记忆默认保存在应用私有数据目录 `project-memory/` 下按项目根路径隔离的独立文件中（若工作区内存在历史遗留的 `.hongbaoshu/memory/MEMORY.md` 则仅作为只读历史种子读取，不在仓库目录新建记忆文件；参见 [记忆手册](docs/manual/zh-CN/使用帮助/记忆.md)），主目录与工作树分别保存，关闭开关保留文件。[project-memory-context.ts](electron/services/harness/memory/project-memory-context.ts) 与工作区指令一起，在同一工作区和连续历史段内沿用首个采样轮的前缀。普通新用户轮仍读取当前内容，变化随当轮模型侧用户消息交付；重启可从原采样记录恢复基线。清空上下文或新增压缩点后，下一轮采用当前文件作为新基线。关闭项目记忆立即移除其前缀，稳定[使用规则](shared/prompts/projectMemoryPolicy.ts)由 Host 独立装配；主动更新走普通文件工具读写与并发校验。
- 原生子智能体及插件贡献的只读派遣角色（`plugin:<packageId>:<agentId>`）统一由 [subagent-configuration.ts](electron/services/harness/agents/subagent-configuration.ts) 管理，派遣时冻结模型、推理、预算、工具与完整已完成回合的历史交接（保留继承前缀结构，多级分叉的任务身份各自位于对应的消息边界；隔离工作树路径做符号化投影，使并行子任务首轮即可共享提示缓存前缀），权限与 MCP 受父会话约束。
- [子任务存储](electron/services/persistence/database/agent-task-store.ts) 在创建任务的事务内初始化采样状态。采样按任务、执行和请求 ID 独立存放，用量汇总可从原始采样重建。
- 人格、提示词、Hooks 与设置各归 Host owner；PromptEnvelope 装配遵循 [PromptEnvelope 合同](shared/prompts/README.md)。

## 权限、文件与恢复

- [审查环境绑定](electron/services/tools/permissions/bind-approval-reviewer-environment.ts) 由 Host 关联父回合与只读命令能力。需要等待用户消息落盘时，[延迟授权](electron/services/chat/permissions/durable-reviewer-authority.ts) 先核对本轮已提交的用户消息、附件与会话归属，再签发工作区执行上下文。签发失败时撤销本次审查证据。
- Host 在执行前及审批后按真实目标、当前权限、进程/标签/插件代次与文件版本重验身份；Renderer 仅展示状态。无显式工作区的本机会话使用 [session-execution-directory.ts](electron/services/tools/permissions/session-execution-directory.ts) 分配的持久执行目录；跨目录单次写入批准只覆盖确切目标及必要父目录。编辑按目标当前内容匹配，不匹配时重读再改。
- 输入上限见 [各种上限](docs/manual/zh-CN/参考/各种上限.md)，工具分页与 Windows grep 暂存回收边界见 [工具一览](docs/manual/zh-CN/参考/工具一览.md)。文件历史与恢复基于身份与哈希 CAS，自动保留默认 200 条（设置区间 20–1000）。
- [会话数据库初始化](electron/services/persistence/database/app-database.ts)在切换日志模式前检查格式兼容性。已有库需要迁移时先生成包含已提交 WAL 数据的独立快照，通过 SQLite 检查后再升级。Core 外键异常按子表记录的会话 ID 隔离，保留原始记录，其他会话仍可读写和恢复。表结构异常及无法归属的外键错误仍阻止相应存储操作。
- [桌面启动恢复](electron/main/main-database-recovery.ts)仅对已识别且无法直接迁移的会话数据库自动归档。归档成功后重新初始化，保留独立设置与凭据，只清除已失效的会话选择。旧消息不回填到新库。未知格式、较新格式和其他初始化错误进入故障处理。存在可归档文件时可选择备份重建，Windows 安装版有独立资料目录时还可试用。备份位置和排查方法见[常见问题](docs/manual/zh-CN/使用帮助/常见问题.md)，离线检查和恢复见[贡献指南](CONTRIBUTING.md#会话数据库维护)。
- 主进程将脱敏后的启动阶段与运行日志写入 `<userData>/logs/main.log`（2 MiB 轮转，附 15 秒启动看门狗）。重试先查持久状态，临时草稿归档随会话绑定迁移或随会话删除。

## 结构与验证边界

`npm run check:structure` 校验跨运行时导入边界、公开包消费者隔离、`bridge:message` 唯一发送方、源码 UTF-8 与 `AGENTS.md` 命名。AI 包源码只能引用包内源码和 `shared/`，详见[边界检查](scripts/checks/check-repository-structure.mjs)与[目录策略](scripts/checks/repository-policy.mjs)。Native 隔离前提见 [Native README](native/runtime-command-broker/README.md)。

手机端以 [protocol.ts](packages/ai/src/protocol.ts) 和 [shared 入口](scripts/checks/mobile-sync-contracts.mjs) 为起点同步纯 TypeScript 依赖。修改依赖时同步更新[文件清单](scripts/checks/mobile-sync-files.json)。`npm run check:mobile-sync` 核对闭包并在不引入 DOM 和 Node 类型的环境中编译。HTTP 客户端和 SSE 字节读取器留在手机同步范围之外。
