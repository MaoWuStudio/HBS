# `@hongbaoshu/frontend-api`

This private workspace exposes two candidate contracts. Choose the entry that matches how the UI runs.

| Consumer | Entry | React |
| --- | --- | --- |
| Installable extension, isolated page or manifest tooling | [`@hongbaoshu/frontend-api/plugin`](#plugin-entry) | None |
| Replacement for the HBS Renderer UI at build time | [`@hongbaoshu/frontend-api/experimental`](#react-frontend) | React 19 peer |

HBS original contracts, schemas and bindings here are licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE). Open-source and proprietary plugins may use the public interfaces. The host, AI protocol package and Harness Core retain their MPL-2.0 terms, including obligations for any covered files. This license does not stabilize experimental interfaces or publish the workspace to npm.

## Plugin entry

Import types and helpers from `@hongbaoshu/frontend-api/plugin`. Validate the HBS extension namespace with [`@hongbaoshu/frontend-api/schemas/hbs-plugin-extension-v1.schema.json`](schemas/hbs-plugin-extension-v1.schema.json). The [plugin author guide](../../plugins/README.md#示例与安装) and installable examples are in the HBS source checkout.

For a page, declare `apps[].requirements` and use the grants returned in `hbs:app-ready`. The [page bridge](../../plugins/README.md#页面桥与可选能力) defines request envelopes, access levels and document lifetime. The [entry source](src/plugin.ts) lists exports, including attachment chunk-size constants and the experimental Documents and context-policy contracts.

### Page interactions

- Use the document-scoped [command picker](src/commandPicker.ts) or [model picker](src/modelPicker.ts). A picker reference grants no inference authority. The [HTML example](../../examples/extensions/model-picker/plugin.json) demonstrates Host selection, a custom directory and rebinding.
- `loadPluginUi(ready.ui, 'calendar', url => import(url))` loads the [public controls](../../plugins/README.md#公共界面控件) once per document. Host interactions require a separate `uiInteractionsV1` grant.
- For [Documents](../../plugins/README.md#documents-消费者需要的规则), resume editing on `hbs:app-close-cancelled` and report current pending changes on retry.
- For [browser companion pages](../../plugins/README.md#主力浏览器伴侣), retain the full `HbsBrowserPageTarget` identity `{engine:'companion', profileId, tabId}` from `HbsBrowserState.companion`.
- [Media preview](src/mediaPreview.ts) covers viewer and image markup requests. Use `registerRuntimePreview` for a [live view](../../plugins/README.md#运行预览). Use `parseHbsChart`, `chartObservation` and `renderRichBlock` for [inline diagrams](../../plugins/README.md#正文图形). The package ships no plotting engine.

### Sessions and services

- [Private agent sessions](src/extensionAgentRuntime.ts) and [memory](src/memory.ts) scope history to the calling extension. The [multi-role example](../../examples/extensions/role-memory/README.md) restores a timeline without model calls. See [session lifecycle](../../plugins/README.md#插件会话与账号连接) for activity and chapter boundaries.
- [Assistant contributions](../../plugins/README.md#跨插件助理贡献) use `HbsAssistantExtensions`. The [assistant hub](src/assistantHub.ts) exposes workbench requests, responses, snapshots and interactive history, including follow-up and discovery operations.
- [Shared capabilities](src/businessCapabilities.ts) delegate a named operation to a Host-resolved provider. [Managed background tasks](src/backgroundTasks.ts) use separate grants and delivery receipts. See the [delivery sequence](../../plugins/README.md#托管后台任务) and [chapter notes sample](../../examples/extensions/chapter-notes/README.md).

## React frontend

A trusted build selects one React tree and stylesheet for the Renderer. HBS owns sessions, messages, workspaces, models, permissions, approvals, persistence and desktop authority. The [client](src/experimental/client.ts) exposes read-only snapshots, hooks and semantic commands. Store internals, preload, IPC, Provider objects, database schema, default components, CSS classes and DOM structure stay private.

```tsx
import {
  useHbsConversation,
  useHbsConversationActions,
  useHbsSessionActions,
  useHbsSessions,
} from '@hongbaoshu/frontend-api/experimental'
```

The required client has `contractVersion: 1`. Check typed `capabilities` before using optional domains. A frontend must start when any of them are absent. Localize a failed command's stable `code` in the context of the resource method. The bounded English `message` is diagnostic text only.

### Conversations and history

- `sessions.beginDraft()` clears the active selection without creating a session or stopping work. Send the first plain-text turn with `conversation.send({ target: { kind: 'new' }, text })`. For an existing session use `{ kind: 'session', sessionId }`. Never use `null` to infer authority. Success confirms admission of the message. A failed new send may leave a reusable empty session.
- `conversationHistoryV1` reports the active session, `hasEarlier` and `loadingEarlier`. Only pass `{ sessionId }` to `loadEarlier`. HBS owns pagination, revisions, ordering, de-duplication and merging. Success follows publication of both settled snapshots and is idempotent after exhaustion. Switching sessions or rewriting history can cancel an in-flight read without changing the new conversation. A read during a rewrite returns retryable `not_ready`.

### Questions and approvals

- `clarificationsV1` collects non-authorizing answers or skips a question. Preserve multiline free text for `customAnswer: true` without imposing a question-specific length cap.
- `approvalsV1` presents the oldest pending permission decision for the active public session. Treat all presentation text, including paths, commands and tool arguments, as untrusted display data. A frontend may restyle the prompt and checklist. Return only the offered `approvalId`, `choiceId` and optional `selectedItemIds`. Success confirms the Host accepted the choice. Tool execution is separate.

### Workspace activation

`workspaceRegistrationV1.pickAndRegister()` uses the Host directory picker and accepts no path. Cancellation succeeds with `{ status: 'cancelled' }`. On `{ status: 'registered', workspace }`, the required `workspaces` snapshot already includes the workspace. Separately call `workspaces.activate({ workspaceId })` to switch the workbench and active chat session together. Browser-only selection is outside this contract.

### Compatibility

The experimental entry may change until both the default frontend and an independently compiled acceptance fixture cover the product flows. A stable `/v1` entry will follow that validation. Optional capabilities are additive. Changes to required DTOs, command meaning or closed unions will require a new `/v2` entry, documented migration and overlap with `/v1`. Internal changes stay behind the Runtime adapter.
