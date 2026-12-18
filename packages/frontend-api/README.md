# `@hongbaoshu/frontend-api`

The HBS original contracts, schemas and bindings in this package are licensed
under [Apache-2.0](LICENSE); see [NOTICE](NOTICE). This does not change the
MPL-2.0 license of the HBS host application, AI protocol package or Harness Core. Independent
open-source or proprietary plugins may use the public plugin interfaces;
the MPL obligations for any covered HBS source files still apply. This
license does not promote experimental interfaces to a stable API or publish
the private workspace to npm.

This workspace contains the candidate public React contract for the one HBS
frontend selected at build time. HBS ships its default implementation; a fork
may replace the complete React tree without replacing the HBS-owned runtime.

Installable plugin authors use the separate `@hongbaoshu/frontend-api/plugin`
entry (plugin types including the [document-scoped command picker](src/commandPicker.ts), attachment chunk-size constants and the optional runtime preview helper) and the exported
`schemas/hbs-plugin-extension-v1.schema.json`. That entry does not import React;
the React peer is optional and is required only by consumers of the React
frontend entry. In the HBS source checkout, `plugins/README.md` describes
the authoring contract, and `examples/extensions/` contains installable Skill,
MCP and HTML examples. The plugin contracts, including the experimental Documents
and context-policy interfaces, remain candidates.

Use the experimental subpath while the HBS default frontend and a minimal,
independently compiled contract-acceptance fixture validate the contract:

```tsx
import {
  useHbsConversation,
  useHbsConversationActions,
  useHbsSessionActions,
  useHbsSessions,
} from '@hongbaoshu/frontend-api/experimental'
```

New-conversation intent is explicit. `sessions.beginDraft()` only clears the
active selection, while `conversation.send({ target: { kind: 'new' }, text })`
creates and admits a first plain-text turn through the existing HBS-owned
session and message writers. Existing conversations use
`{ kind: 'session', sessionId }`; `null` is never overloaded as mutation
authority.

Browser pages use `HbsBrowserPageTarget`. For a user-authorized Chrome or Edge tab, retain the complete `{engine:'companion', profileId, tabId}` identity. Workbench clients read online profiles, authorized tabs and control phases from `HbsBrowserState.companion`. See [browser companion management](../../plugins/README.md#主力浏览器伴侣) for requests and lifecycle.

The plugin entry exports `HbsAssistantExtensions` for package contributions,
`HbsAssistantHubRequest`, `HbsAssistantHubResponse`, and `HbsAssistantHubSnapshot`
for the workbench-scoped assistant page bridge, plus the follow-up (`HbsFollowUpAction`,
`HbsFollowUpSnapshot`) and discovery (`HbsDiscoveryAction`, `HbsDiscoverySnapshot`)
contracts invoked through the `followUp` and `discovery` hub methods. History exposes
interactive views as `HbsAssistantUiArtifactSummary`. The bundled secretary page can
request `HbsAssistantResolvedUiArtifact` for a specific message and revision. See the
[plugin author guide](../../plugins/README.md#跨插件助理贡献) for slot ownership and navigation.

The plugin entry exports `HbsWorkspaceSessionProfile`, `HbsWorkspaceSlotsAction`,
`HbsExtensionAgentTurnRequest`, `HbsPluginFileLeaseRequest`, `HbsPluginRegexRulePack`,
`HbsConnectionsRequest`, `HbsActionProposalsRequest`, `HbsAutomationsRequest`,
the prediction and modality request/result types, and the `mediaPreviewV1` preview
and standalone image markup contracts (`HbsMediaPreviewOpenRequest`,
`HbsMediaPreviewEditImageRequest`, `HbsMediaPreviewEvent`).
For a live view, use the optional `runtimePreviewV1` contract and `registerRuntimePreview` helper described in the [plugin author guide](../../plugins/README.md#运行预览).
The plugin subpath exports the [model picker contract](src/modelPicker.ts). Use the Host chooser with `modelPickerV1` and request scoped directory access only for custom rendering. The [HTML example](../../examples/extensions/model-picker/plugin.json) shows both modes and local rebinding. A picker reference does not grant inference.
The plugin subpath exports the [shared capability contract](src/businessCapabilities.ts). A consumer requests a named operation on its own document. The Host resolves the provider and verifies grants independently of the plugin's UI. See the [author guide](../../plugins/README.md#共享业务能力).
The plugin subpath exports [private agent sessions and request indexes](src/extensionAgentRuntime.ts) and [subject-scoped memory, Dream and checkpoints](src/memory.ts). Use `history: 'restart'` to rebuild model input within a chapter, or `'new-chapter'` to archive and start another. Only an explicit delete operation removes history. The [multi-role example](../../examples/extensions/role-memory/README.md) demonstrates private memories and restoring a timeline without model calls.

The plugin subpath exports [managed background task contracts](src/backgroundTasks.ts). See the [host grant and delivery sequence](../../plugins/README.md#托管后台任务) and the [chapter notes sample](../../examples/extensions/chapter-notes/README.md). No UI framework is required.

For non-executable diagrams, the plugin subpath exports `parseHbsChart`, `chartObservation` and `renderRichBlock`. See [inline charts and diagrams](../../plugins/README.md#正文图形) for the data contract and transport. The public package does not bundle a plotting engine.
A document reads its grants in `hbs:app-ready`. Bridge request semantics,
capability access levels, `closeHandshake`, session lifecycle, and media URLs
are maintained in the [plugin author guide](../../plugins/README.md#页面桥与可选能力).
The optional `ui` descriptor lists document-local v1 controls and Host interactions separately.
`loadPluginUi(ready.ui, 'calendar', url => import(url))` loads the Host stylesheet and module once per document.
Use the [public control contract](../../plugins/README.md#公共界面控件) for the supported classes,
cleanup, compatibility, and the separate `uiInteractionsV1` grant.
For `documentsV1`, follow the [document close handshake](../../plugins/README.md#documents-消费者需要的规则). Resume editing on `hbs:app-close-cancelled` and report current pending changes on the next close request.

The package exposes read-only UI projections, React hooks, and semantic commands. It does not expose the HBS Store, preload object, IPC channels, Provider objects, persistence schema, default components, CSS classes, or DOM structure.

Failed commands return a stable error `code`; a frontend localizes that code in
the context of the resource method it called. The accompanying English
`message` is a bounded diagnostic fallback, not a localization key and not a
string that consumers should parse.

Only one frontend implementation runs in a packaged app. An independently
modified or replaced frontend implementation is compiled into the HBS Renderer
and may replace the complete React tree and CSS. It is user-trusted build-time
code, not a dynamically loaded or sandboxed third-party plugin. HBS keeps
ownership of sessions, messages, workspaces, models, permissions, approvals,
persistence, and desktop authority.

The required client shape carries `contractVersion: 1`. New optional domains
are added under the typed `capabilities` object instead of becoming new required
root resources. `clarificationsV1`, when present, lets a frontend answer or skip
structured assistant questions without exposing the Store, raw bridge event, or
the separate permission-approval channel. A question with `customAnswer: true`
accepts free text without a question-specific length cap; frontends preserve
multiline answers when submitting. `approvalsV1`, when present, exposes
the oldest pending authority-changing decision for the active public session as
core-owned presentation text, an optional checklist, and opaque choices. A
frontend may completely restyle or rearrange that presentation, but it cannot
submit raw internal decisions or synthesize permissions: it can only return the
approval, choice, and checklist item IDs that the Runtime offered. Missing
optional capabilities must not prevent a frontend from starting.

`conversationHistoryV1`, when present, extends the current materialized
conversation window toward earlier messages. Its snapshot identifies the
active public session and reports only `hasEarlier` and `loadingEarlier`.
`loadEarlier({ sessionId })` accepts no page size, cursor, revision, sequence,
database or IPC input. HBS owns reading, ordering, de-duplication and merging;
a successful promise resolves only after the required `conversation` snapshot
and the history snapshot publish the settled page. Calling it after history is
exhausted is an idempotent success. Switching conversations or rewriting
history may cancel an in-flight read without changing the new conversation;
while a history rewrite owns the session, a new read returns retryable
`not_ready` instead of racing the durable mutation.

`workspaceRegistrationV1`, when present, exposes one narrow
`pickAndRegister()` action. The system directory picker and workspace
registration are owned by HBS/Host; a frontend cannot pass an arbitrary path.
Cancelling the picker is a successful `{ status: 'cancelled' }` outcome. A
`{ status: 'registered', workspace }` outcome means the workspace already
appears in the required `workspaces` snapshot before the promise resolves.
Registration does not activate that workspace, so a frontend that wants to
switch to it must separately call `workspaces.activate({ workspaceId })`.

Workspace activation (`workspaces.activate(...)`) applies the selected workspace
to the current workbench and active chat session; a separate browser-only
workspace selection is not part of the public contract.

Clarifications and approvals intentionally remain separate capabilities.
Clarifications collect non-authorizing information; approvals can change the
authority available to a tool or turn. Approval titles, warnings, commands,
paths, and tool arguments are untrusted display text, not reusable execution
inputs. The contract does not expose internal approval kinds, IPC events,
Provider authority, persistence records, or a generic invoke escape hatch.

The `experimental` contract may still change while vertical product flows are
being validated. A stable `v1` export will be added only after the default
frontend and the independently compiled acceptance fixture cover those flows.
Once stable, DTO meaning and command semantics are versioned as a product API:
breaking changes require a new `/v2` entry, a documented migration, and an
overlap period in which `/v1` remains available. Adding an optional capability
is additive; changing a required DTO, command meaning, or closed union is
breaking. Internal Store, IPC, Provider, and persistence changes remain behind
the Runtime adapter and do not force frontend migrations.
