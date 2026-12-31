# `@hongbaoshu/harness-core`

[English](README.md) · 简体中文 · [更新记录](CHANGELOG.md)

用 `createHarnessCore` 运行完整对话，或在已有 Agent 里用 `createHarnessToolLoop` 单独调度工具。Core 管理模型流、会话历史、上下文预算、压缩和恢复。宿主提供模型、工具、权限、存储和外部上下文。

本包没有外部运行时依赖。使用时无需安装桌面应用、Electron、React、供应商 SDK、SQLite、MCP 或沙箱。原创代码采用 [MPL-2.0](LICENSE)，压缩提示词等保留材料的来源及许可见 [LICENSING.md](LICENSING.md) 和 [NOTICE](NOTICE)。

## 安装

```sh
npm install @hongbaoshu/harness-core
```

本包使用 ESM。以下示例使用 [HBS 指定版本的 Node.js](https://github.com/MaoWuStudio/HBS/blob/main/.node-version)，安装后可直接运行。

## 快速开始

将以下代码保存为 `demo.mts`，执行 `node demo.mts`。示例使用内存模型，无需网络、凭据或桌面应用，预期输出为 `Hello!`。

```ts
import { createHarnessCore, type HarnessModel } from '@hongbaoshu/harness-core'

const model: HarnessModel = {
  async *stream() {
    yield { type: 'text_delta', delta: 'Hello!' } as const
    yield { type: 'done', finishReason: 'stop' } as const
  },
}

const core = createHarnessCore({ model })
for await (const event of core.runTurn({
  sessionId: 'example',
  message: [{ type: 'text', text: 'Hello' }],
})) {
  if (event.type === 'text_delta') console.log(event.delta)
}
```

用 `text_delta` 显示模型逐段返回的正文。收到 `turn_completed` 后，从 `event.session.messages` 读取已保存的会话消息。工具可以通过 `assistant_message` 发送额外消息，普通文本回答可能没有这个事件。

接入服务时可以自行实现 `HarnessModel`，也可以运行 `npm install @hongbaoshu/ai`，将 [AI 包](https://github.com/MaoWuStudio/HBS/tree/main/packages/ai)创建的模型传给 `createHarnessCore`。[订单查询示例](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-calling.mts)组合使用这两个包。[跨进程恢复示例](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/persistent-agent.mts)演示如何接入自定义模型和 SQLite 存储。

## 从源码使用

克隆或 Fork [HBS](https://github.com/MaoWuStudio/HBS)，在仅用于 SDK 的全新检出目录中，从仓库根目录执行以下命令。已有开发环境请跳过 `npm ci`。

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm --prefix packages/harness-core run build
node examples/agent/tool-orchestration.mts
```

也可在仓库根目录[构建 SDK 安装包](https://github.com/MaoWuStudio/HBS#hbs-sdk)，将 Core 包复制到其他项目，用 `npm install ./hongbaoshu-harness-core-0.1.0.tgz` 安装。请按实际文件名替换版本号。

## 在已有 Agent 中调度工具

[独立调度示例](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-orchestration.mts)只使用 Core。先调用 `createHarnessToolLoop({ sessionId, turnId, tools })`。模型每返回一次响应，用 `loop.beginModelTurn()` 取得本次执行凭据 `lease`，再把这一批完整调用交给 `loop.acceptToolCalls(lease, calls)`。检查每项结果后，由宿主送回模型。

示例并行查询两项库存，等两项都完成后再串行写记录。在同一个存活的 `lease` 上重复提交同一批调用会复用原结果，改变调用内容会抛出 `model_turn_payload_changed`。进程重启后仍需宿主核对实际副作用。

## 1. 回合与续接

- **消息标识**。可选的 `turnId`、`inputMessageId` 和 `assistantMessageId` 必须非空且互不冲突，首次写入前校验。无工具回合在完成、失败或取消时都会保存一条终态助手消息。
- **活动边界**。空闲不会自动丢弃当前工作内容或工具图片。宿主可在 `historyBoundary` 中传入加载会话时的 `expectedRevision`，新会话用 `null`。用 `append` 延续活动，用 `restart` 随新输入原子写入空的替代压缩点。原始消息和旧压缩点仍在，所需历史由新输入提供。过期修订会被拒绝，重试和续接不能要求重启活动。
- **继续对话**。传入 `continueFromTurnId` 和最近已结束回合的原始 `message`，包括附件。若提供 `inputMessageId`，必须与原值一致。新宿主事件放在 `context`。Core 不会重复追加用户消息或重放旧工具调用。此时省略 `retryOf` 和 `reuseInputMessage`。
- **中断恢复**。确认前一运行实例已停止后才调用 `recoverSession(sessionId)`。Core 保留已结算结果，将结果未知的副作用标为 `indeterminate`。普通续接要求原回合已完成。用户要求继续失败、取消或未完成的回合时，随原输入提供 `allowInterruptedContinuation: true`。
- **异步采样**。带 `async: true` 的调用可以和下一次模型请求同时运行。工具配置 `asyncSampling: 'named'` 后，只有参数中包含非空白字符串 `task_handle` 的异步调用才可重叠执行。句柄仅在当前回合有效。该模式下，Core 会等未命名的调用结束再请求模型。
- **等待异步工具**。`context.waitForTools()` 等待所有未结束的调用。用 `context.waitForTools(undefined, { until: 'first', timeoutSeconds })` 等待采样时尚未完成的第一项结果。等待与其他调用共用一次模型响应时立即返回。超时或新输入只打断等待，底层调用继续运行。
- **回合内转向**。在完整的模型与工具批次之间及正常结束前轮询 `receiveSteering`。若提供 `subscribeSteering`，原生适配器可在采样中通过 `request.steering` 认领输入。写入 `steeringMessageIds` 后发出 `input_accepted`。完全相同的重投具有幂等性，冲突会被拒绝。历史可按转向边界切分，无需重放旧工具。
- 模型适配器可用 `steering` 的 `boundary` 状态将尚未发送的输入交回 Core，留到当前回合内的下一次批次边界处理。用 `deferred` 停止等待已接收输入的实时确认。Core 继续保留该输入直至持久化确认。
- **元数据**。推理、`finishReason`、模型元数据观测和 `assistantMetadata` 按 `transcript` 配置保存在原始记录中，后续模型请求排除这些字段。写入终态消息之前最多调用一次 `resolveTerminalAssistantMetadata`，即使它抛错也会保存已有结果。
- **结构化输出**。模型须声明 `finalOutputJsonSchema: true`。默认只接收答案，`finalOutput.toolMode: 'available'` 允许先用工具再提交结果。单次响应混合终稿与工具调用时，执行前即失败。校验后的规范 JSON 通过 `final_output` 发出，重载时再次校验。
- **取消与系统中断**。提前退出 `runTurn()` 会取消未完成工作，并保存已显示的文本和未结算工具配对。用 `HarnessTurnInterruptedError(code, message)` 中止时记录为系统失败，和用户取消分开处理。

## 2. 工具注册、校验与编排

直接可见的串行工具可通过 `openCommandStream` 处理独立授权的命令。宿主定义明确的命令结束标记，逐条校验后使用传入的执行入口，不执行残缺字段。未提交的草稿、整批预算或整批审批仍走原调用流程。已有命令提交时，该次模型请求只允许这一项工具调用。宿主逐段记账，冲突时停止，最终返回一份汇总回执。中断时可能已有部分输入生效，恢复前需核对现场。

- `context.reportProgress(json)` 合并并发送临时 `tool_progress` 事件，保留 `parentCallId` 和步骤关系，不改变会话或模型输入。每次请求前可通过 `isAvailable(context)` 判断可用性。即使猜到工具名也不能调用未获准的工具。派生会话可由 `forkToolDeclarations` 复用父会话的可见声明，执行权仍由子会话的解析器与当步许可决定。
- 默认 `modelVisibility: 'direct'`。设为 `'programmatic'` 的工具只供 `availableToolNames` 和 `invokeTool` 使用，模型声明、令牌估算和压缩提示中都不包含它。模型直接调用时得到可纠正的 `tool_requires_orchestration` 结果。
- 普通工具使用迭代式 `ObjectJsonSchema` 子集及可选的 `validate` 校验。只有显式配置 `maxDepth` 或 `maxIssues` 才会限制深度或问题数。外部 schema 可设 `schemaValidation: 'host'` 并提供 `validate`，保留 `$schema`、`$ref`、注解及开放对象语义。ID 和名称完整但参数 JSON 损坏时，保留原始 `argumentsJson`，将 `arguments` 设为 `null`，并返回一次可纠正的失败。
- 相邻 `parallel_safe` 调用并发执行，串行调用隔开前后批次。完整回合中每个结果一经结算就保存并发出，下一次采样只需等待阻塞调用结束。超时或进程中断产生的 `indeterminate` 会回传模型，不自动重试或终止回合。`metadata.handlerStarted` 与宿主的 `executed`、`targetStarted` 分别记录。
- 当剩余操作仅访问私有快照时，`parallel_safe` 读取工具可调用 `context.releaseReadLock?.()` 释放读锁。此后排队的写入可以开始，读取工具仍需返回实际结果。
- `executionKind: 'orchestration'` 提供 `invokeTool`、`availableToolNames` 和同会话的 `readToolResult`。编排器不占叶子执行槽，不附加隐式总期限，取消时等待子调用结束。顶层编排器可调用宿主的程序化编排器，嵌套编排器只能调用叶子工具。叶子共用模型步骤的许可、调度器和预算。嵌套回执归在原调用下，以 `history_only` 和 `harnessNestedToolV1` 保存，模型请求排除这些记录。

## 3. 预算、投影与重试

- 模型步数、单次响应工具数、工具执行数、相同调用次数、工具结果文本和图片、助手文本与推理的上限，以及 `timeout.modelMs` 和 `timeout.toolMs` 默认均为 `null`。`toolLoop.maxTruncatedToolCallRecoveries` 和 `maxContentFilterRecoveries` 默认均为 `0`。可从截断处续写可见文本。连续第二次过滤后，第一次保留的前缀会退出模型历史。工具进展会恢复纠正预算。
- `toolLoop.preserveToolResultTextFor` 让指定工具的文本在实时投影和压缩时免受单条结果截断。`iterateJson` 可按需拉取 JSON 分片，`cloneFrozenJsonValue` 可为可变输入创建快照。
- `retry.maxAttempts` 默认含首次请求共三次。次数有限时，未分类异常默认可重试，可用 `retry.allowUnclassified: false` 关闭。设为 `null` 时，默认只对已分类的暂时性故障重试至取消。支持 `retry.jitterRatio`，上游 `retryAfterMs` 可超过 `maxDelayMs`。安排重试时发出 `retry_scheduled`，替换草稿前发出 `attempt_reset`。已接收转向、原生续接或缺少明确重放保障的远端活动会阻止回滚。可用 `retry.maxUnreachableWindowMs` 单独设置本地网络等待窗口，默认为 `null`。

## 4. 上下文压缩、令牌和存储

### 保留策略

自动压缩的共享保留预算最高为 64,000 个令牌，同时受配置容量和固定提示开销约束。Core 保留最新的不可拆分组，再从新到旧优先保留用户图片和完整用户请求。容纳不下的文本交给摘要，较早的短请求仍可能保留。剩余预算用于最近一次视觉工具交互之前的连续后缀。

压缩点按消息 ID 引用原文，按消息 ID 和片段序号引用图片。摘要投影按记录顺序恢复已纳入的历史材料，排除当前后缀中的消息。后续压缩只考虑上次引用和新增历史。手动压缩及超窗恢复可释放旧引用。原文和像素仍保留在原始记录中，旧压缩点中的工具回执仍可按原投影重放。

### 令牌估算

触发判断使用最近可信的最终请求输入计数，加上新增消息和可见工具交换的估算。已采样前缀发生变化或计量有歧义时，基线失效。Core 用同一估算器比较压缩结果，不为未来调用预留令牌。`compactSession` 汇总全部合格历史，超窗恢复保留最近的不可拆分组，必要时释放旧图片引用。

宿主可用 `lifecycle.projectContext` 从保留消息和当前时间线生成模型上下文。回合内预算与采样共用这份投影。采样检查点保留原回合上下文，供重试恢复历史位置。

```ts
const core = createHarnessCore({
  model,
  inputTokenEstimator: providerInputTokenEstimator,
  planningInputTokenEstimator: UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
})
```

`planningInputTokenEstimator` 控制自动压缩触发、`retainRecentTokens` 后缀和摘要目标。`inputTokenEstimator` 用于保证压缩请求适配模型容量，默认按 UTF-8 每字节一个令牌加图片额外开销估算。无法获得精确计数时，Core 先发出请求，遇到 `context_window_exceeded` 后压缩并重试一次。`automaticTokenCompaction: false` 仅关闭估算触发的自动压缩，`initialInputTokenEstimate` 只影响回合内首次检查。

### 压缩点与存储

- `compactSession` 汇总最近一次上下文重置后的完整消息和工具组，通过会话修订号的比较并交换（CAS）追加压缩点，保留原始回合。没有可压缩的完整组时返回 `unchanged`，不能与活动回合同时进行。
- `save(snapshot, expectedRevision)` 和 `delete(sessionId, expectedRevision)` 使用 CAS。`decodeHarnessSessionSnapshotBoundary` 避免重复克隆 Core 发出的可信快照，`decodeHarnessSessionSnapshot` 返回独立根对象。
- `importSession({ snapshot, expectedSource })` 校验修订号为零的空闲快照，再交给可选存储接口按来源 CAS 原子创建。来源令牌最长 4,096 个字符。不支持或发生冲突时分别抛出 `HarnessStorageImportUnsupportedError` 和 `HarnessSessionImportConflictError`。每个实例拥有独立 `runtimeId`，只有 `recoverSession()` 能接管已确认停止实例的回合。
- `loadForTurn` 可返回绑定不可变存储、前缀已校验的回合视图。Core 根据结构检查标识和工具配对，按需读入内容。句柄弱引用已解码内容，回收后再次按原位置读取。存储接口在整个回合内保证绑定有效，写入时执行相同 CAS。`load` 和 `list` 返回完整快照。

## 5. 开发验证

在本包目录运行以下命令，检查公开契约和运行行为。

```sh
npm run typecheck
npm run lint
npm run test
npm run build
```
