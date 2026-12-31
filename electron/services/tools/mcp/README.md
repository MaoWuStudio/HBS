# HBS MCP 接入规范

本页由 Host MCP owner 维护，适用于独立用户配置、插件内 MCP 组件与普通 Core Chat。插件清单与页面桥协议见 [插件作者指南](../../../../plugins/README.md)。

## 1. 协议范围与 Chat 准入边界

HBS 固定使用 `@modelcontextprotocol/client` `2.6.0`，默认采用 **AUTO 协商：优先 `2026-07-28`，按连接回退 SDK 支持的旧版本**（`2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`、`2024-10-07`；依据[官方版本规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)与 [TS SDK 协商说明](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions)）。支持的传输为 **stdio** 与 **Streamable HTTP**（遵循宿主代理配置），客户端握手宣告 **`io.modelcontextprotocol/ui`（`text/html;profile=mcp-app`，MCP Apps `2026-01-26`）** 扩展能力；已弃用的独立 legacy HTTP+SSE、Roots、Sampling、Logging 不提供支持，Tasks / Skills-over-MCP 等其他可选扩展在未实现真实消费者前不宣告支持。

<a id="mcp-chat-boundary"></a>

### Chat 准入与工具可见性

- 协商到 [2025-11-25 的 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) 且服务声明 `tasks.requests.tools.call` 时，宿主从可调用目录中排除 `execution.taskSupport: "required"` 的工具。按名称直接调用会在发送前返回 `mcp_task_required_unsupported`。同服务其他工具仍可同步调用。新版扩展不沿用这项旧版判定。
- **已挂载服务的工具按需读取**。原生聊天通过工具目录检索已准入的 MCP 工具，按 `name` 或 `names` 在工具结果中读取完整参数，包括原有的 `oneOf` 等组合约束。`access_tool_catalog` 与 `access_mcp_service`（`action: "call"`）均优先接收原生 `arguments` 对象（保留互斥的旧 `arguments_json` 字符串兼容），在参数互斥、JSON 解析或 Schema 校验失败时直接返回带字段路径的纠错提示而不执行目标工具。脚本编排关闭时也可查阅和调用。服务发现入口 `access_mcp_service` 在顶层声明挂载服务的标识与名称，连接状态和登录诊断随查询结果返回。工具源开关、显式工具范围、会话授权与服务身份共同限定可访问的工具；工作区作用域的本地 stdio MCP（`scope: 'workspace'`）仅在本机完全访问（`danger-full-access`）模式下准入与执行。仅标记 `_meta.ui.visibility: ["app"]` 等界面可见性的工具只供同一服务的 MCP App 界面经宿主审批与代理调用（详见[会话工具装配](../../chat/dispatch/chat-dispatch-execution.ts)）。
- **MCP Apps 界面交付与沙箱代理**：声明有效 `_meta.ui.resourceUri`（或兼容 `_meta["ui/resourceUri"]`、`ui://` 前缀）的工具执行成功后，主进程在同一授权连接读取对应 HTML 资源并封存至 `hbs-gen-ui://` 独立沙箱（资源级 CSP 优先，未声明时回退到工具级 CSP；严格校验合法源并禁止通配符或指令注入，不注入宿主私有 UI Kit），通过 `postMessage` JSON-RPC 2.0（`ui/initialize`、`ui/notifications/initialized`、`tools/call`、`resources/read`、`resources/list`、`ui/update-model-context`、`ui/message`、`ui/open-link`、`ui/request-display-mode`）对接单实例保活宿主、`user-turn-tail` 摘要与草稿确认流。非 `ui://` 的 `resources/read`、`resources/list` 及 `ui/open-link` 均经桌面用户审批与速率/私有地址防护，Electron `defaultSession` 对沙箱源采取 fail-closed 权限拒绝。
- **来源绑定与执行重验**：Main 的发现对象携带私有来源证据（stdio 与远程 HTTP 一律绑定），Core 拒绝拼装或拷贝伪造的授权；实际调用前与审批后均通过原权限与 MCP owner 重验来源身份、会话权限与实例代次（停用或更新使旧身份立即失效）。
- **按需发现与本轮选择**　`/mcp` 在本地读取当前会话挂载且已准入的服务，保留管理入口。选定服务后才连接，工具过滤与当前会话共用[准入投影](../../harness/mcp/composer-mcp-request.ts)。本轮请求绑定显式来源与工具修订，排队后仍在派发时核对。它不改长期偏好，不接受从文本恢复的授权，工具执行沿用正常审批。已挂载且声明 `resources` 能力的服务通过工具目录暴露 `resources/list`、`resources/templates/list` 与 `resources/read`。
- **提示模板**　[宿主](../../harness/mcp/composer-mcp.ts)在用户明确获取时按实际协商能力重新核对全部 `prompts/list` 分页与参数声明，才在同一授权连接发出 `prompts/get`。目录变更、交互式补充输入、权限撤回及不能完整表示的二进制消息均终止插入。文本、文本资源和链接按外部资料展示，保留角色标签，不自动访问链接。用户确认插入后仍由用户发送。协议见 [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts) 与 [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/prompts)。

共享能力的适配声明通过[插件贡献](../../../../plugins/README.md#共享业务能力)登记。宿主在用户授权后用相同的来源绑定检查服务和工具，再用托管 MCP 调用执行。对外共享的范围由业务合同和调用方授权确定，原始服务及其他工具继续由原安装持有。可重用的接口证据与进程执行绑定分别检查。

## 2. Host 与 SDK 分工及连接身份

`electron/services/tools/mcp/` 收敛统一的协议适配与连接管理入口（检查器、托管启动、会话调用各自持有独立生命周期连接；Renderer 仅接收可序列化 DTO）：

- **SDK 职责**：JSON-RPC 编解码、协议版本与能力协商、schema 校验及标准传输语义。
- **Host 职责**：stdio 必须通过 Host 进程绑定与 broker 启动和清理进程树（禁止 SDK 默认 `spawn` 旁路 executable/env/cwd/权限；Windows 白名单放行 `ProgramFiles`、`ProgramFiles(x86)`、`ProgramW6432`、`ProgramData` 与非敏感 `NPM_CONFIG_*`）；Streamable HTTP 走 Host 网络与身份校验通道（系统代理开启时走 Electron `net.request`，仅配置 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 环境变量时走 `EnvHttpProxyAgent`，代理 DNS 预检要求全部解析地址非私有且拦截 IPv6 过渡段；禁止原始受保护 `Authorization` header 旁路 Host 凭据引用）。
- **连接隔离**：连接身份绑定来源/安装、server `localId`、配置 revision、执行环境、workspace/session、权限与凭据 revision；浏览器 profile 绝不跨会话合并。
- **超时与帧界**：启动与工具 RPC 默认采用 SDK 的 60 秒（尊重用户配置与调用者显式覆盖；stdio 的 `server/discover` 预探测窗口上限为 3 秒以快速回退静默旧服务，用户取消贯穿全阶段；超出 Node timer 范围明确报错）。stdio 单帧沿用 SDK `STDIO_DEFAULT_MAX_BUFFER_SIZE`（10 MiB）：握手前非超限的非 JSON 启动提示行记入诊断缓冲而不终止进程，握手后非 JSON-RPC 帧按协议错误终止当前进程；初始化期帧超限报协议失败，运行期丢弃超限帧并将对应请求标为结果未知，后续独立请求继续可用。

## 3. 自动协商与传输语义

- **握手流程**：先发送 `server/discover`；收到旧协议证据（如方法不存在、旧版 JSON-RPC/HTTP `400`/`404`/`405`/`406`/`415`/`422` 拒绝或 `id: null` 的 `-32601`/`-32600`）或 stdio 探测静默超时时，由 SDK 进入 `initialize` / `notifications/initialized`（HTTP 探测静默超时仍直接报错）。若 stdio 子进程在回复探测前退出，Host 清理后以同一授权配方重启一次并直接走旧握手（仅限协商阶段，绝不重放已发出的业务调用）。`401`/`403` 与服务端 `5xx` 故障原样保留，不触发旧协议回退；对 JSON-RPC 请求误返回 HTTP `202` 时立即报协议错误而不挂等超时。历史配置中的 `auto`/`legacy`/已知日期值统一走 AUTO，未知配置值明确报错且不改写原文。
- **新版（`2026-07-28`）与旧版差异**：新版 Streamable HTTP 逐请求携带协议版本、能力与 `Mcp-Param-*` 头，取消直接关闭请求流，不发送旧 session ID、`Last-Event-ID`、`notifications/cancelled` 或 `DELETE`。2025 系列旧版 HTTP 由 SDK 维护 `Mcp-Session-Id`、GET 通知流与 `Last-Event-ID` 恢复；当已持有 `Mcp-Session-Id` 的请求收到普通 HTTP `404`（非 JSON-RPC 错误体）时，Host 在复验当前调用权后自动重建会话并重试一次，写工具断流直接返回完成状态未知，不套用新版的新 ID 重发。

## 4. 目录分页、缓存与通知

- **工具声明**随当前连接的 `tools/list` 分页加载。支持结构化输出且声明工具能力的服务（从 `2025-06-18` 起）以及新版 HTTP 服务在首次调用或目录失效时读取声明。每次调用固定当时的路由头和输出约束，收到 `HeaderMismatch` 后按刷新的声明重新计算。资源模板按需读取，`notifications/resources/list_changed` 不清除工具声明。
- **结果校验**使用[共享校验器](mcp-schema-validator.ts)。工具有 [`outputSchema`](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) 时，成功响应必须包含匹配的 `structuredContent`，允许声明支持的 `null`、标量和数组。缺失、类型不匹配或声明无法编译时，当前调用返回 `protocol` 和 `completed`，不重发、不返回不合规的结果。同一连接可继续使用。[`isError: true` 的业务错误](https://modelcontextprotocol.io/specification/draft/changelog)保留服务端错误内容，跳过成功结果校验。
- **分页、保留字段与直连 Schema 清洗**：目录逐页无上限拉取；完整保留 `inputSchema`、`outputSchema`、扩展元数据、资源 URI/MIME、未知普通字段及任意 JSON 类型的 `structuredContent`（数组、标量、`null`、对象）、`content`、resource links、`_meta` 和 `isError`。单项工具 `null` 字段与 schema 异常隔离处理，不影响同服务其余有效工具；分页拉取中途失败保留已读有效项并将检查标为 `capability_failed`（`ok=false`）。直连模型声明投影补全空参数工具的 `properties: {}` 并展平顶层 `anyOf`/`oneOf`/`allOf`/`not` 以兼容 OpenAI/Gemini，同时在 Host 侧保留原始完整 Ajv 校验。
- **缓存与失效**：新版尊重每页最早 `ttlMs`；无 `ttlMs` 的 2024/2025 服务按绑定摘要与认证代次缓存已发现目录，通过新版 `subscriptions/listen`、旧版 stdio / HTTP GET 流的 `list_changed` 通知以及配置/启停变更精准失效（`subscriptions/listen` 远端关闭仅失效服务端实际声明或已缓存的能力目录，不设后台轮询）。
- **参数头编码**：新版 HTTP `tools/call` 复用未过期的工具头声明生成 `Mcp-Param-*`。支持 `string`、`integer` 和 `boolean`，同时兼容 `number` 声明的有限小数。缺失值、`null`、对象、数组和超出安全范围的整数不写头，原始参数留在请求体中。非法 `x-mcp-header` 声明从目录排除。空字符串编码为 `=?base64??=`，中文、换行、首尾空白与 Base64 sentinel 按协议编码。stdio 在消息体携带 metadata。

## 5. 诊断分类与完成状态

`McpDiagnostic` 同时记录错误分类（版本、认证、拒绝、协议、工具、Host、传输、超时、取消、未实现交互）与完成状态，供模型与审计准确区分副作用：

| 完成状态 | 判定条件与下游语义 |
| --- | --- |
| **尚未开始** | 连接建立前失败（DNS 失败、目标策略拒绝、连接被拒、TLS 握手未完成）或 Host 权限校验拦截，证明请求未离开 Host（不含 Electron 代理路径在 `request.end()` 之后发生的超时或中断） |
| **执行前拒绝** | 服务端返回明确的协议版本、参数或认证拒绝（若此前已有重发尝试处于未知状态，整体仍保留「完成未知」） |
| **已返回结果** | 收到最终 JSON-RPC 工具响应（含 `isError: true` 的工具业务失败，不作网络错误重试） |
| **完成未知** | 请求可能已送达服务端（含 Electron 代理路径在 `request.end()` 之后）但断流、超时或 stdio 进程崩溃，提示模型先核查实际状态（`needs_observation`），不盲目重放 |

资源读取经 [mcp-resource-result.ts](mcp-resource-result.ts) 接入统一媒体与历史通道；多轮工具交互响应（`resultType: 'input_required'`）仅将该请求标为未支持交互，不影响同连接其他请求。

## 6. 恢复重发与取消

- **无通用瞬态循环**：连接建立、`discovery`、`tools/list` 及普通 HTTP `503`/`404`/`401`/`403` 直接返回真实诊断（不含 2025 过期会话 `404` 单次重建与 OAuth 单次 `401` 刷新重发），不自动循环重试，也不在已建连后切换协议版本。stdio 异常退出使当前连接与未完成请求失效（报未知），下次获授权调用时按需重启。
- **新版 HTTP 响应中断**。按 [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#calling-tools)，关闭响应流会取消请求，工具此前可能已经生效。`tools/call` 在收到最终 JSON-RPC 响应前断流时，默认返回完成未知并提示核对目标状态。安全重发和目录读取沿用原期限、退避和新请求 ID，每次复验取消与调用权，同连接其他请求独立运行。
- **工具重发依据**。Host 须确认服务来自个人配置（`profile`），且为本地或官方来源的回环端点（`localhost`、`127.0.0.1`、`[::1]`），或为清单与实际地址已通过官方签名验证的 HTTPS 服务。仅手工添加外部地址、工作区清单或自报官方身份不足以信任工具注解。调用时必须有完整目录中唯一的同名声明，明确只读（`readOnlyHint` 且无冲突的破坏性标记）或幂等（`idempotentHint`）。并发刷新可以撤销重发依据，不能追溯授予。
- **参数头纠正**：新版 HTTP `tools/call` 断流重发沿用本次调用的参数头，不受其他调用刷新目录的影响。收到 `-32020`（`HeaderMismatch`）时，在同一请求期限内按退避策略刷新 `tools/list`。只有刷新后仍能找到目标工具，且生成的参数头组合尚未被本次调用拒绝，才使用新 ID 重发。组合不变或回到已被拒绝的组合时，保留协议错误。
- **重发副作用提示**：wire 重发不提供业务去重；重发后收到响应时附带 `reissued` 计数与 `MCP_REISSUED_CALL_MESSAGE` 警告交给模型。SDK 请求 signal 与 Host 退出/取消 signal 合并传递，取消立即关闭对应响应流；discovery 重建客户端时使用 UUID 映射 wire probe ID 避免碰撞。

## 7. 远程 OAuth、服务配置与回归入口

保存配置和选择 [CIMD 客户端标识](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-3) 时检查原始 HTTPS 地址。路径必须存在且不能只有 `/`，不能包含 `.` 或 `..` 路径段（含百分号编码）、用户信息或片段。授权和换取令牌使用原始字符串，保留显式端口、大小写和查询参数。服务器未声明支持 CIMD 时，仍可使用预注册客户端或动态注册。桌面端动态注册时明确发送 `application_type: "native"`。

市场安装独立 HTTP MCP 时，桌面端和 Host 共用[请求装配与保存结果核对](../../../../shared/extensions/pluginMcpAssembly.ts)。个人安装只匹配个人配置中的独立 HTTP 连接，重新启用时保留已有名称和原始地址。聊天安装在审批前记录主服务与伴随服务的目标，写入前复核来源、标识和配置，遇到变化时跳过该连接并提示核对。配置服务在保存回执中返回 `configuredMcpServerId`。仅当回执标识与个人连接清单中的独立 HTTP 服务一致，且符合请求指定的已有服务标识时，才继续关联角色或提示该服务登录。并发新增的连接即使地址相同也不能代替目标。配置已保存但无法核对身份时，保留配置并提示核对，跳过自动绑定。

- **配置、宿主覆盖与存储归属**：界面「插件」页（添加与已装 MCP 详情）、「智能体 → 工具」的 MCP 详情配置弹窗与 `configure_service` 共用 `service-configuration` owner；`mcp-authentication` 持有元数据发现、回调、刷新、状态与认证 generation。OAuth grant、请求头/环境变量凭据引用与只读插件 MCP 的宿主覆盖配置（`HostMcpServerOverride`：单独启停、`mcp-env` 密钥、`plainEnv`、`httpHeaders` 与备用 `url`）统一保存在受 OS `safeStorage` 信封加密保护的 Host owner-only 密钥库（按来源路径、server ID、resource URL、issuer/client 隔离，不写入插件目录；插件以 `keepData: false` 卸载或 `clearData` 时一并清理对应 OAuth grant 与覆盖）；新认证工具在下一轮对话入场。
- **被动挑战识别与 OAuth 客户端协商**：未显式配置请求头凭据的远程 HTTP MCP 自动挂载被动挑战探测，收到 `401`（或 `403 insufficient_scope`，兼容多挑战头）及 `WWW-Authenticate` 时自动推进至 `needs_auth`（或 `insufficient_scope`）。发起登录时先通过 SDK 解析 RFC 9728 protected-resource 与 OAuth/OIDC 元数据（兼容 `2025-03-26` 同源回退并在无 PRM 时省略 RFC 8707 `resource` 参数，兼容 `issuer` / PRM `resource` 尾斜杠），再绑定实时 loopback 回调端口（生产实例附带回调超时兜底），按 **预注册 `client_id` → 真实 HTTPS CIMD → RFC 7591 动态客户端注册（DCR，保留服务端返回的 `token_endpoint_auth_method` 与 `client_secret`）** 协商客户端身份（均不可用时返回 `needs_client_configuration`）；未显式配置或挑战 `scope` 时回退至带长度守卫的 PRM `scopes_supported`，严格校验 `state`、PKCE 与 `issuer` 后单次消费 `code`；允许已配置本地服务或显式本地 issuer 的 loopback HTTP 开发例外。
- **并发刷新与本地退出**：预留提前刷新窗口并按到期时间（忽略非正或非有限 `expires_in`）或单次 `401` 恢复合并并发刷新并自动重试被拒请求一次（区分 `invalid_grant` 与临时网络错误，网络失败保留原凭据）；认证状态变更同步清除检查缓存并关闭旧会话连接；本地退出递增 generation、取消挂起登录/刷新、清除该绑定凭据并关闭旧连接（不调用远端撤销端点）。
- **回归测试入口**：[mcp-protocol-compatibility.test.ts](mcp-protocol-compatibility.test.ts)、[mcp-remote-recovery.test.ts](mcp-remote-recovery.test.ts)、[mcp-authentication.test.ts](mcp-authentication.test.ts)。
