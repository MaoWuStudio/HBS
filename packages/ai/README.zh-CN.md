# `@hongbaoshu/ai`

[English](README.md) · 简体中文 · [更新记录](CHANGELOG.md)

用同一套 TypeScript 接口发起模型请求、读取流式响应和解析工具调用。零外部运行时依赖，可独立使用。需要自动执行工具和管理会话时，把模型交给 [Harness Core](https://github.com/MaoWuStudio/HBS/tree/main/packages/harness-core)。

## 安装

```sh
npm install @hongbaoshu/ai
```

本包使用 ESM。以下示例使用 [HBS 指定版本的 Node.js](https://github.com/MaoWuStudio/HBS/blob/main/.node-version)，安装后可直接运行。

## 快速开始

将以下代码保存为 `demo.mts` 并运行 `node demo.mts`。这里的 `send` 返回一条本地 Responses 响应，离线运行即可看到 `Hello HBS stop`。

```ts
import { createModel } from '@hongbaoshu/ai'

const model = createModel({
  protocol: 'responses',
  model: 'local-example',
  stream: false,
  send: () => ({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello HBS' }] }],
  }),
})

const answer = await model.complete('Hello')
console.log(answer.text, answer.finishReason) // Hello HBS stop
```

`complete` 接受字符串或含 `messages` 的请求，返回 `ModelTurn`。检查 `finishReason` 再处理 `text`、`reasoning`、`toolCalls` 和可选的 `usage`。每次调用独立发起一次请求，不自动保留上次的对话。

## 从源码使用

克隆或 Fork [HBS](https://github.com/MaoWuStudio/HBS)，在仅用于 SDK 的全新检出目录中，从仓库根目录执行以下命令。已有开发环境请跳过 `npm ci`。

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm --prefix packages/ai run build
node examples/agent/basic-chat.mts
```

也可在仓库根目录[构建 SDK 安装包](https://github.com/MaoWuStudio/HBS#hbs-sdk)，将 AI 包复制到其他项目，用 `npm install ./hongbaoshu-ai-0.1.0.tgz` 安装。请按实际文件名替换版本号。

## 接入服务

使用内置 HTTP 客户端时，传入完整的 `url` 和渠道需要的 `headers`，也可注入 `fetch`。认证信息由宿主提供。以下函数适用于使用 Bearer 认证的 Responses 端点。

```ts
import { createModel } from '@hongbaoshu/ai'

export async function ask(url: string, modelId: string, apiKey: string, signal: AbortSignal) {
  const model = createModel({
    protocol: 'responses',
    model: modelId,
    url,
    headers: { Authorization: 'Bearer ' + apiKey },
  })
  for await (const event of model.stream({ messages: [{ role: 'user', content: 'Hello' }], signal })) {
    if (event.type === 'text_delta') process.stdout.write(event.delta)
    if (event.type === 'done') return event.finishReason
  }
}
```

`stream` 方法逐个返回事件，`complete` 方法汇总结果。配置项 `stream` 控制传输格式，两种方法都默认请求 SSE。设为 `false` 时请求 JSON。传入的 `AbortSignal` 可取消请求，提前退出事件循环会释放内置 SSE 读取器。

| `protocol` | 请求和结束条件 |
| --- | --- |
| `chat_completions` | Chat Completions。收到 `finish_reason` 后仍读取尾随的用量帧。 |
| `responses` | Responses。请求使用 `store: false`。收到 `response.completed` 或 `response.incomplete` 即结算，无需等连接关闭。 |
| `anthropic_messages` | Messages。提供 `maxOutputTokens` 和服务端需要的认证及版本头。流式响应以 `message_stop` 结束。 |
| `google_generate_content` | Gemini 的完整地址需包含模型名。JSON 用 `generateContent`，SSE 用 `streamGenerateContent` 和相应查询参数。工具续接会保留原生 ID 和签名。 |

已有模型客户端时，可用 `send({ protocol, model, body, stream, signal })` 替代 URL 配置，返回已解码的 JSON 对象或异步 JSON 事件流。调用方负责认证、HTTP 错误处理和取消。需要更细的控制时，用 `buildModelRequest(settings, input)` 构造请求体，再为每次响应创建一个 `createDecoder(protocol)`。逐个传入 `accept(payload, streaming)`，读完后调用一次 `finish()`。

## 工具和会话

通用入口支持文本、用户图片、系统指令、上下文、函数工具及文本工具结果。`provider` 用于把原生续接状态绑定到渠道，使用稳定的非敏感标识。原生文件、托管搜索、结构化终稿、专用推理参数及供应商专属的传输和续接仍由 HBS 的专用适配器处理。

- **展示进度**时消费 `text_delta`、`reasoning_delta` 和 `tool_call_delta`。增量可能缺少参数或调用 ID，不能据此执行工具。
- **处理工具调用**时只使用已确认的 `tool_call`。宿主仍需校验参数和权限。若 `arguments` 为 `null`，保留 `argumentsJson` 交给模型纠正。Gemini 分片中途才返回原生 ID 时，已发出的本地调用 ID 保持不变。
- **处理未完成的回答**时检查 `done.nextAction`。因长度或内容过滤中断时返回 `incomplete`，不会交付这一批工具供执行。缺少终帧或参数分片未闭合时，通用解码器报告错误。

`createModel` 的返回值可以直接传给 `createHarnessCore({ model, tools })`。Core 负责会话、执行工具和把结果送回模型。四种协议的工具回传和断流处理见[集成测试](https://github.com/MaoWuStudio/HBS/blob/main/electron/services/providers/protocol/portable-model.integration.test.ts)。

在仓库根目录用 `npm --prefix packages/ai run build` 和 `npm --prefix packages/harness-core run build` 分别构建两个子包，再用仓库指定的 Node.js 运行以下离线示例。示例只依赖两个包的公开入口和 Node.js 内置模块。

| 命令 | 演示内容 |
| --- | --- |
| `node examples/agent/basic-chat.mts` | [单次采样](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/basic-chat.mts) |
| `node examples/agent/streaming.mts` | [注入事件流并在第一段文本后取消](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/streaming.mts) |
| `node examples/agent/tool-calling.mts` | [查询订单，校验工具参数并回传结果](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-calling.mts) |
| `node examples/agent/persistent-agent.mts` | [跨进程恢复](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/persistent-agent.mts)，使用[自定义模型](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/custom-provider.mts)和 [SQLite 存储](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/custom-storage.mts)。子进程写入临时数据库后退出，父进程检查未确认的工具结果并续聊，最后清理数据库。 |

## 协议转换和错误诊断

| 协议 | 工具声明 | 响应处理 |
| --- | --- | --- |
| Chat Completions | `projectOpenAICompatibleTools` | 完整响应可用 `assembleOpenAICompatibleCompletion`。需要增量时用 `ChatCompletionDecoder` 的 `ingestChunk` 或 `ingestCompletion`，再调用 `finalize()`。 |
| Responses | `projectResponsesFunctionTool` | `responsesOutputText` 提取输出项中的正文和拒答，`mapResponsesUsage` 整理用量。 |
| Anthropic Messages | `projectAnthropicMessagesTools` | `AnthropicMessagesStreamBudget.observe` 核算流式预算。完整消息经 `assertFinalMessage` 检查后交给 `normalizeAnthropicMessagesToolTurn`。 |
| Gemini GenerateContent | `projectGoogleFunctionDeclarations` | `GoogleFunctionCallStream` 拼接参数。`GoogleUsageAccumulator.observe` 按字段更新同次请求的累计用量，发送下一次续接请求前调用 `beginContinuation()`，用 `event` 区分初始输入与累计计费用量。 |

内置 HTTP 客户端对非成功状态仅报告 HTTP 状态码。HTTP 成功后仍可能收到上游错误事件。Responses 解码器用 `ResponsesProviderError` 标识这类失败，保留能识别的 `code` 和可用的 `upstreamStatus`，不转发任意错误正文或响应头。格式错误和缺失终帧分别报告，调用方无需从原始响应中提取诊断信息。

## 源码与验证

桌面端使用 [src/index.ts](https://github.com/MaoWuStudio/HBS/blob/main/packages/ai/src/index.ts)，手机端同步 [src/protocol.ts](https://github.com/MaoWuStudio/HBS/blob/main/packages/ai/src/protocol.ts) 及其纯 TypeScript 依赖。两端共用 [Chat Completions 解析器](https://github.com/MaoWuStudio/HBS/tree/main/shared/providers/openai-compatible/)。本地打包生成独立 ESM、类型声明、内嵌源码的映射文件及 `dist/LICENSE`。本包使用 MPL-2.0。检查命令见[贡献指南](https://github.com/MaoWuStudio/HBS/blob/main/CONTRIBUTING.md#验证)。
