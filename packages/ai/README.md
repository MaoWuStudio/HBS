# `@hongbaoshu/ai`

English · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

Send one model request, stream its response and decode tool calls through a common TypeScript interface. This package has zero runtime dependencies. For conversations that run tools and feed their results back to the model, pass your model to [Harness Core](https://github.com/MaoWuStudio/HBS/tree/main/packages/harness-core).

## Installation

```sh
npm install @hongbaoshu/ai
```

Use ESM imports. The following example runs with the [Node.js version used by HBS](https://github.com/MaoWuStudio/HBS/blob/main/.node-version).

## Quick start

Save this as `demo.mts` and run `node demo.mts`. The injected `send` returns a local Responses payload. You should see `Hello HBS stop` without a network request or credentials.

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

`complete` accepts a string or a request with `messages` and returns a `ModelTurn`. Check `finishReason` before consuming `text`, `reasoning`, `toolCalls` and optional `usage`. Each call is independent. Supply any history you want the model to see.

## Use from source

Clone or fork [HBS](https://github.com/MaoWuStudio/HBS). Run these commands at the root of a fresh SDK-only checkout. Skip `npm ci` in an existing development environment.

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm --prefix packages/ai run build
node examples/agent/basic-chat.mts
```

To use AI in another project, [build the SDK tarballs](https://github.com/MaoWuStudio/HBS#hbs-sdk), copy the AI archive there and run `npm install ./hongbaoshu-ai-0.1.0.tgz`. Adjust the filename to match your build.

## Connect a provider

Give the HTTP client a full endpoint URL and the headers required for that provider. You can inject `fetch`. The host supplies credentials. This example uses a Responses endpoint with Bearer authentication.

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

`stream()` yields events. `complete()` collects the result. Both request SSE by default. Set the model option `stream: false` for JSON. Cancel with an `AbortSignal`. Exiting the loop early releases the built-in SSE reader.

| `protocol` | Request and completion behavior |
| --- | --- |
| `chat_completions` | Chat Completions reads trailing usage chunks after `finish_reason`. |
| `responses` | Sends `store: false`. Settles on `response.completed` or `response.incomplete` without waiting for the connection to close. |
| `anthropic_messages` | Supply `maxOutputTokens` and the required authentication and version headers. Streams end at `message_stop`. |
| `google_generate_content` | Include the model in the URL. Use `generateContent` for JSON or `streamGenerateContent` with the required query parameters for SSE. Tool continuations preserve native IDs and signatures. |

To use an existing client, replace the URL configuration with `send({ protocol, model, body, stream, signal })`. Return decoded JSON or an async iterable of JSON events. Handle authentication, HTTP errors and cancellation in your transport.

For lower-level control, call `buildModelRequest(settings, input)` and create a fresh `createDecoder(protocol)` for each response. Call `accept(payload, streaming)` for each payload and `finish()` once at the end.

## Tools and conversations

The common interface supports text, user images, system instructions, context, function tools and text results. Use a stable, non-sensitive `provider` identifier to bind continuation state to a provider. Native files, hosted search, structured final answers, provider-specific reasoning settings and specialized transports or continuations belong to host adapters.

- Render progress from `text_delta`, `reasoning_delta` and `tool_call_delta`. Fragments can lack arguments or IDs.
- Execute only confirmed `tool_call` events after checking permissions and arguments. If `arguments` is `null`, preserve `argumentsJson` for correction. A late native Gemini ID does not change an already emitted local call ID.
- Inspect `done.nextAction` for incomplete answers. Length limits and content filters produce `incomplete` and withhold the batch from execution. Missing terminal events and unfinished argument fragments produce decoder errors.

Pass the result of `createModel` directly to `createHarnessCore({ model, tools })` to run tools and maintain the conversation. See the [four-protocol integration tests](https://github.com/MaoWuStudio/HBS/blob/main/electron/services/providers/protocol/portable-model.integration.test.ts) for tool results and interrupted streams.

Build both packages with `npm --prefix packages/ai run build` and `npm --prefix packages/harness-core run build` at the repository root. All examples run offline.

| Command | What to expect |
| --- | --- |
| `node examples/agent/basic-chat.mts` | [Complete a single request](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/basic-chat.mts) |
| `node examples/agent/streaming.mts` | [Cancel after the first text fragment](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/streaming.mts) |
| `node examples/agent/tool-calling.mts` | [Validate an order lookup and return the result to the model](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-calling.mts) |
| `node examples/agent/persistent-agent.mts` | [Recover after a child process exits](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/persistent-agent.mts) using a [custom model](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/custom-provider.mts) and [SQLite storage](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/custom-storage.mts). Inspect the uncertain result, continue and clean up the temporary database. |

## Protocol helpers and diagnostics

| Protocol | Tool definitions | Response handling |
| --- | --- | --- |
| Chat Completions | `projectOpenAICompatibleTools` | For complete responses use `assembleOpenAICompatibleCompletion`. For incremental decoding call `ChatCompletionDecoder.ingestChunk` or `ingestCompletion`, then `finalize()`. |
| Responses | `projectResponsesFunctionTool` | `responsesOutputText` extracts text and refusals. `mapResponsesUsage` normalizes usage. |
| Anthropic Messages | `projectAnthropicMessagesTools` | Track streaming budgets with `AnthropicMessagesStreamBudget.observe`. Check final messages with `assertFinalMessage` before `normalizeAnthropicMessagesToolTurn`. |
| Gemini GenerateContent | `projectGoogleFunctionDeclarations` | `GoogleFunctionCallStream` assembles arguments. `GoogleUsageAccumulator.observe` updates cumulative usage per field. Call `beginContinuation()` before another request and use `event` to distinguish initial input from cumulative billed usage. |

The built-in HTTP client reports the status code for unsuccessful responses. A successful HTTP status can still carry an upstream error event. For Responses, `ResponsesProviderError` preserves recognized `code` and available `upstreamStatus` without forwarding arbitrary payloads or headers. Malformed events and missing terminal events are reported separately.

## Source and verification

Desktop uses [src/index.ts](https://github.com/MaoWuStudio/HBS/blob/main/packages/ai/src/index.ts). Mobile syncs [src/protocol.ts](https://github.com/MaoWuStudio/HBS/blob/main/packages/ai/src/protocol.ts) and its portable TypeScript dependencies. Both use the [shared Chat Completions parser](https://github.com/MaoWuStudio/HBS/tree/main/shared/providers/openai-compatible/). The tarball includes ESM, types, a source map with embedded sources and the MPL-2.0 license at `dist/LICENSE`. See [verification instructions](https://github.com/MaoWuStudio/HBS/blob/main/CONTRIBUTING.md#验证).
