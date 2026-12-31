# `@hongbaoshu/harness-core`

English · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

A provider-neutral AI harness runtime for TypeScript. Run a conversation with `createHarnessCore` or use `createHarnessToolLoop` to schedule tools inside an existing agent. You supply models, tools, permissions, storage and external context.

The package has **zero runtime dependencies** on HBS, Electron, React, Node-only APIs, provider SDKs, SQLite, MCP, or sandboxing. Original code is licensed under [MPL-2.0](LICENSE) (see [LICENSING.md](LICENSING.md) and [NOTICE](NOTICE) for retained Codex-derived compaction text).

## Installation

```sh
npm install @hongbaoshu/harness-core
```

Use ESM imports. The following example runs with the [Node.js version used by HBS](https://github.com/MaoWuStudio/HBS/blob/main/.node-version).

## Quick start

Save this as `demo.mts` and run `node demo.mts`. The in-memory model prints `Hello!` without network access, credentials or the desktop app.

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

Use `text_delta` for streamed model text. On `turn_completed`, read the saved transcript from `event.session.messages`. Tools can send additional messages through `assistant_message`. A normal text response need not emit that event.

To connect a provider, implement `HarnessModel` or run `npm install @hongbaoshu/ai` and pass a [model from the AI package](https://github.com/MaoWuStudio/HBS/tree/main/packages/ai) to `createHarnessCore`. The [order lookup](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-calling.mts) uses both packages. The [recovery example](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/persistent-agent.mts) uses a custom model and SQLite storage.

## Use from source

Clone or fork [HBS](https://github.com/MaoWuStudio/HBS). Run these commands at the root of a fresh SDK-only checkout. Skip `npm ci` in an existing development environment.

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm --prefix packages/harness-core run build
node examples/agent/tool-orchestration.mts
```

To use Core in another project, [build the SDK tarballs](https://github.com/MaoWuStudio/HBS#hbs-sdk), copy the Core archive there and run `npm install ./hongbaoshu-harness-core-0.1.0.tgz`. Adjust the filename to match your build.

## Schedule tools in an existing agent

The [standalone example](https://github.com/MaoWuStudio/HBS/blob/main/examples/agent/tool-orchestration.mts) uses Core alone. Create a loop with `createHarnessToolLoop({ sessionId, turnId, tools })`. For each model response, obtain a lease with `loop.beginModelTurn()` and submit the complete batch to `loop.acceptToolCalls(lease, calls)`. Inspect each settlement before returning results to your model.

Two stock reads run concurrently, then a serial tool records the check. Submitting the same batch again on the same live lease returns its earlier outcome. Changing that batch raises `model_turn_payload_changed`. The host remains responsible for reconciling side effects across restarts.

## 1. Turn Lifecycle & Continuation

- **Caller-bound IDs & terminal outcome**: Optional `turnId`, `inputMessageId`, and `assistantMessageId` must be non-empty and non-colliding, validated before the first storage write. Every no-tool turn persists one terminal assistant message on completion, failure, or cancellation.
- **Activity boundaries**. Idle time alone leaves the current working set intact, including tool images. A host can pass `historyBoundary` with the loaded session's `expectedRevision` (null for a new session). Use `append` to continue the activity or `restart` with a fresh user input to persist an empty replacement checkpoint atomically with the turn. Transcript messages and prior checkpoints remain available. Supply any selected history with the new input. A stale revision rejects admission. Retries and continuations cannot request a restart.
- **Continuation** reuses the latest settled turn's original user message. Pass `continueFromTurnId` and the same `message` content, including attachments. If supplied, `inputMessageId` must match the original ID. Put new host events in `context`. Core appends no duplicate user message and does not replay previous tool calls. Keep `retryOf` and `reuseInputMessage` out of this request.
- **Interrupted work** requires a separate decision. If the previous runtime died with an active turn, confirm that it has stopped before calling `recoverSession(sessionId)`. Recovery preserves settled tool results and marks unresolved effects as `indeterminate`. To resume a failed, cancelled or incomplete turn at the user's request, pass `allowInterruptedContinuation: true` together with the original input. Ordinary continuation requires a completed turn.
- **Async sampling**. A call with `async: true` can overlap the next model request. Set `asyncSampling: 'named'` on a tool to require a nonblank `task_handle` string in its arguments before allowing overlap. Handles are local to the turn. Core waits for unnamed calls in this mode.
- **Waiting for async tools**. `context.waitForTools()` waits for all pending calls. Use `context.waitForTools(undefined, { until: 'first', timeoutSeconds })` to wait for the first result among calls pending when the model sampled. A wait that shares its response with other calls returns immediately. A timeout or new user input interrupts the wait and leaves the underlying calls active.
- **In-turn steering (`receiveSteering` / `subscribeSteering`)**: Polled between complete model and tool batches (including right before normal completion); when `subscribeSteering` is also supplied, Core exposes an in-process `request.steering` channel to `model.stream(request)` so native-steering adapters can claim pending steering during model sampling. Accepted items emit `input_accepted` once durable in `steeringMessageIds`; exact reoffers are idempotent, colliding changes are rejected, and history operations can slice cleanly at steering boundaries without replaying earlier tools.
- In a model adapter, `steering` status `boundary` hands unsent inputs back to Core for the next batch boundary in the same turn. Use `deferred` for previously accepted inputs that no longer need a live acknowledgement. Core retains the input until durable acceptance.
- **Durable vs. projected metadata**: Reasoning, `finishReason`, model metadata observations, and `assistantMetadata` are persisted in the transcript (bounded by `transcript` config) and excluded from subsequent provider requests. Optional `resolveTerminalAssistantMetadata` runs at most once right before persisting the terminal assistant; if it throws, Core still persists the partial/static outcome.
- **Structured `finalOutput`**: Requires model declaration `finalOutputJsonSchema: true`. Answer-only by default; `finalOutput.toolMode: 'available'` permits tool turns before the final structured response (a single response mixing tool calls and final structured output fails before execution). Validated canonical JSON is emitted via `final_output` and revalidated on reload.
- **Cancellation & system interruption**: Returning early from `runTurn()` cancels outstanding work and persists visible partial text plus unsettled tool pairings before resolving. Aborting with `HarnessTurnInterruptedError(code, message)` records a factual system-failed turn rather than user cancellation.

## 2. Tool Registry, Schemas & Orchestration

A direct serial tool may implement `openCommandStream` for independently authorized commands. Define an explicit commit delimiter, validate each complete unit and use the supplied executor. Never execute partial fields. The normal path handles uncommitted drafts, tools with whole-call limits and calls that require atomic review. A committed stream owns its model step. The host must audit each unit, stop on conflicting input, and return one combined receipt. An interrupted stream can have partial effects. Inspect state before resuming.

- **Progress & dynamic availability**: `context.reportProgress(json)` publishes coalesced ephemeral `tool_progress` events (retaining `parentCallId` and step lineage) without mutating transcript or model input. Optional `isAvailable(context)` is evaluated before each model request; inactive tools are excluded from that step's lease even if guessed by name. A Host may supply `forkToolDeclarations` to replay the parent's model-visible declarations on a fork. The child's resolver and per-step lease still control which tools can execute.
- **Programmatic visibility**: Tools with `modelVisibility: 'programmatic'` (default `'direct'`) stay callable from orchestration (`availableToolNames` / `invokeTool`) while omitted from model tool definitions, token estimates, and compaction prompts; direct model calls receive a correctable `tool_requires_orchestration` result without invoking the handler.
- A top-level orchestration tool can invoke a programmatic Host orchestration tool that in turn calls admitted leaves. Each leaf uses the same model-step lease, scheduler and budgets. Nested receipts are recorded under the original model call for replay. A nested orchestration tool can only invoke leaves.
- **Schema validation**: Ordinary tools validate via Core's iterative `ObjectJsonSchema` subset (no implicit depth/branch ceilings unless `maxDepth`/`maxIssues` are configured) plus optional `validate`. External-schema tools set `schemaValidation: 'host'` and supply `validate`, preserving `$schema`, `$ref`, annotations, and open-object semantics. Malformed tool-call JSON with intact ID/name is recorded as `arguments: null` + raw `argumentsJson` and returned as one correctable failed tool result.
- **Batching, settlement & uncertain effects**: Adjacent `parallel_safe` calls run concurrently; serial calls fence surrounding batches. Core persists and emits each result as it settles. Only blocking calls hold up the next model request. Timeouts or interrupted processes produce `indeterminate` results passed back to the model without automatic replay or turn termination. `metadata.handlerStarted` tracks handler entry separately from Host-reported `executed` and `targetStarted`.
- A `parallel_safe` reader can call `context.releaseReadLock?.()` once all remaining work uses a private snapshot. This lets a queued writer proceed while the read finishes. The reader still returns its result.
- **Orchestration (`executionKind: 'orchestration'`)**: Receives `invokeTool`, `availableToolNames`, and same-session `readToolResult` without consuming a leaf slot or imposing an implicit container deadline (draining children on cancellation). Child calls persist as `history_only` (`harnessNestedToolV1`) and stay out of provider projections.

## 3. Budgets, Projection & Request Retry

- **Unbounded defaults**: Model-turn, per-response tool-call, tool-execution, `maxIdenticalCallsPerTurn`, `maxToolResultCharacters`, `maxToolResultImages`, `maxToolResultImageSourceBytes`, `maxAssistantTextCharacters`, `maxAssistantReasoningCharacters`, `timeout.modelMs`, and `timeout.toolMs` all default to `null` (unlimited unless explicitly configured by the Host); `toolLoop.maxTruncatedToolCallRecoveries` defaults to `0` and bounds consecutive length or malformed tool-call recoveries. `toolLoop.maxContentFilterRecoveries` also defaults to `0`. Visible text can continue at its cutoff. A second consecutive filtered response withdraws the first partial prefix from model history. Tool progress replenishes the recovery budgets. Replaying the exact same model-turn lease still returns its original settlement without re-executing.
- **Selective text preservation & streaming JSON**: `toolLoop.preserveToolResultTextFor` exempts named tools from per-result text truncation in both live projection and compaction. `iterateJson` streams pullable JSON chunks for backpressure-aware transports (`cloneFrozenJsonValue` snapshots mutable inputs).
- **Transient request retry**: `retry.maxAttempts` defaults to `3` including the first attempt. With a finite attempt count, unclassified exceptions are eligible for retry unless the host sets `retry.allowUnclassified: false`. With `maxAttempts: null`, only classified transient failures retry until cancellation unless the host explicitly enables unclassified retries. Supports `retry.jitterRatio`, honors upstream `retryAfterMs` above `maxDelayMs`, emits `retry_scheduled`, and emits `attempt_reset` before replacing a projected draft. Accepted steering, native continuation and remote activity without explicit replay safety prevent rollback. Hosts may opt into a separate local-connectivity wait window with `retry.maxUnreachableWindowMs` (default `null`).

## 4. Compaction, Token Accounting & Storage CAS

### Retention policy

Automatic compaction uses a shared retention budget of up to 64,000 tokens, bounded by the configured capacity and the cost of the static prompt. Core keeps the latest indivisible group, then reserves user images followed by whole user requests, newest first. Text that does not fit stays in the material for the summary. Earlier short requests can still qualify. The remaining budget covers a contiguous suffix of complete groups up to the preceding visual tool exchange.

Checkpoints reference covered user text by message ID and images by message ID and part index. The summary projection labels retained material as historical and restores it in transcript order using the admitted text. It excludes messages still present in the live suffix. Later compactions consider the last checkpoint's references and newly covered history only. Manual compaction and overflow recovery may release references. The transcript keeps the original messages and pixels. Older checkpoints with tool receipts still replay their saved projection.

### Token accounting

The trigger uses the latest reliable final request input count plus an estimate for newly appended content, including visible assistant and tool messages. Changes to the sampled prefix or an ambiguous measurement invalidate the baseline. Core compares compaction results with one local estimator and makes no reservation for future tool calls. Explicit `compactSession` summarizes all eligible history. Provider overflow recovery keeps the latest indivisible group and can release prior image references.

The Host can use `lifecycle.projectContext` to derive model-facing context from retained messages and the current message timeline. In-turn budgeting and sampling use this projection. Sampling checkpoints retain the original turn context so a retry can reconstruct its historical placements.

```ts
const core = createHarnessCore({
  model,
  inputTokenEstimator: providerInputTokenEstimator,
  planningInputTokenEstimator: UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
})
```

- **Dual estimators & capacity recovery**: `planningInputTokenEstimator` drives automatic-compaction triggers, `retainRecentTokens` suffix sizing, and summary targets; `inputTokenEstimator` (default `UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR`, charging 1 token per UTF-8 byte plus per-image allowance) fits compaction requests inside model capacity. When exact provider counts are unknown, Core sends the request and handles authoritative `context_window_exceeded` by compacting and retrying once (`automaticTokenCompaction: false` disables only estimate-triggered auto-compaction; `initialInputTokenEstimate` seeds only the first check in a turn).

### Checkpoints and storage

- **Checkpoints (`compactSession`)**: Summarizes whole message/tool groups since the latest context reset and appends one checkpoint via session revision CAS while leaving raw durable turns untouched (`unchanged` when no whole group can be compacted; mutually exclusive with active turns).
- **Storage CAS, atomic import & recovery**: Storage ports enforce CAS on `save(snapshot, expectedRevision)` and `delete(sessionId, expectedRevision)` (`decodeHarnessSessionSnapshotBoundary` avoids re-cloning trusted Core-issued snapshots; `decodeHarnessSessionSnapshot` returns a detached root). `importSession({ snapshot, expectedSource })` validates a revision-zero idle snapshot and delegates atomic source-CAS creation to the optional storage port (opaque token ≤ 4,096 chars; throws `HarnessStorageImportUnsupportedError` or `HarnessSessionImportConflictError`). Each Core instance owns a unique `runtimeId` and only `recoverSession()` reclaims turns from a known-dead runtime.
- **Deferred turn history**. `loadForTurn` may return a turn view with a previously verified prefix bound to immutable storage. Core checks identities and tool pairing against that prefix's structure and resolves its payloads on access. A handle holds the decoded payload weakly. After collection, reading it again repeats the exact storage lookup. The storage port keeps the bindings valid throughout the turn and enforces the same revision CAS for writes. `load` and `list` return complete snapshots.

## 5. Development

```text
npm run typecheck
npm run lint
npm run test
npm run build
```

Run these commands from the package directory. The tests cover the public contracts and runtime behavior.
