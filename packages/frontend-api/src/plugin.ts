// SPDX-License-Identifier: Apache-2.0
/** Candidate HBS plugin author contract. This entry does not load React. */
export * from './pluginUi.js'
export type * from './commandPicker.js'
export type * from './modelPicker.js'
import type { HbsDocumentsChange, HbsDocumentsRequest, HbsDocumentsResponse } from './experimental/documents.js'
import type { HbsContextPolicySnapshot } from './experimental/contextPolicy.js'
import type { HbsTerminalRequest, HbsTerminalMethods, HbsTerminalState, HbsTerminalOutputUpdate } from './terminal.js'
import type { HbsBrowserRequest, HbsBrowserMethods, HbsBrowserEvent } from './browser.js'
import type { HbsGitReviewRequest, HbsGitReviewMethods } from './gitReview.js'

export type * from './experimental/documents.js'
import type { HbsAssistantHubEvent, HbsAssistantExtensions, HbsAssistantHubRequest, HbsAssistantHubResponse } from './assistantHub.js'
import type { HbsPluginServiceEvent, HbsPluginMediaReceipt } from './pluginService.js'
import type { HbsPluginSurfaceSlot, HbsPluginSurfaceView, HbsResolvedSurfaceSlotItem, HbsResolvedSurfaceView } from './surfaceSlots.js'
import type { HbsExtensionAgentTurnRequest, HbsExtensionAgentEvent, HbsExtensionSessionLifecycleRequest, HbsExtensionManagedSessionSummary } from './extensionAgentRuntime.js'
import type { HbsViewportSnapshotRequest, HbsViewportSnapshotResult } from './viewportSnapshot.js'
import type { HbsModalityCapabilitiesSnapshot, HbsModalityVideoRequest, HbsPluginModalityProvider, HbsModalityImageRequest, HbsModalityImageResult, HbsModalityVideoResult, HbsModalityLiveEvent, HbsModalityLiveSession, HbsModalitySttRequest, HbsModalitySttResult, HbsModalityTtsRequest, HbsModalityTtsResult, HbsPluginModalityKind } from './modality.js'
import type { HbsPredictionFeedbackRequest, HbsPredictionSuggestRequest, HbsPredictionSuggestResult } from './prediction.js'
import type { HbsMediaPreviewEditImageRequest, HbsMediaPreviewEditImageResult, HbsMediaPreviewEvent, HbsMediaPreviewOpenRequest, HbsMediaPreviewOpenResult } from './mediaPreview.js'
export type * from './mediaPreview.js'
export type * from './modality.js'
export type * from './prediction.js'
export type * from './pluginService.js'
export type * from './surfaceSlots.js'
export type * from './extensionAgentRuntime.js'
export type * from './viewportSnapshot.js'
export * from './richContent.js'
export type * from './runtimePreview.js'
export { registerRuntimePreview } from './runtimePreview.js'
export type * from './connections.js'
export type * from './automations.js'
export type * from './businessCapabilities.js'
export type * from './backgroundTasks.js'
export type * from './actionProposals.js'
export type * from './assistantHub.js'
export type * from './memory.js'
export type * from './dream.js'
export type * from './assistantFollowUp.js'
export type * from './assistantDiscovery.js'
export type * from './terminal.js'
export type * from './browser.js'
export { HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from './browser.js'
export { HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES, type HbsAnnotationAttachmentDraft } from './annotationAttachments.js'
export type * from './browserUserServices.js'
export type * from './gitReview.js'
export type HbsPluginJson = null | boolean | number | string | readonly HbsPluginJson[] | { readonly [key: string]: HbsPluginJson }
export type HbsPluginResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: { code: string; message: string; retryable?: boolean } }>
export interface HbsPluginState {
  readonly state: Readonly<Record<string, HbsPluginJson>>
  readonly updatedAt: string | null
}
export type HbsPluginSidebarSide = 'left' | 'right'
export type HbsPluginDockSide = 'right' | 'bottom'
export interface HbsPluginStyle {
  readonly id: string
  readonly label?: string
  readonly description?: string
  /** Package-relative .css file path within the installed bundle. */
  readonly path: string
  /** Optional boolean setting id from contributes.settings that gates this stylesheet. */
  readonly enabledBySetting?: string
}
export interface HbsPluginShellLayout {
  readonly sidebarSide?: HbsPluginSidebarSide
  readonly dockSide?: HbsPluginDockSide
}
export interface HbsShellCustomizationState {
  readonly css: string
  readonly sidebarSide: HbsPluginSidebarSide | null
  readonly dockSide: HbsPluginDockSide | null
  readonly strippedImports: number
  readonly updatedAt: string | null
}
export interface HbsShellCustomizationPatch {
  readonly css?: string | null
  readonly sidebarSide?: HbsPluginSidebarSide | null
  readonly dockSide?: HbsPluginDockSide | null
}
export interface HbsPluginRegexScope {
  readonly tier: 'global' | 'scene' | 'workspace' | 'files'
  readonly sceneMatchers?: readonly string[] | undefined
  readonly workspacePaths?: readonly string[] | undefined
  readonly fileGlobs?: readonly string[] | undefined
  readonly modelMatchers?: readonly string[] | undefined
  readonly minDepth?: number | undefined
  readonly maxDepth?: number | undefined
}

export type HbsPluginRegexAction =
  | Readonly<{
      type: 'replace'
      replacement: string
    }>
  | Readonly<{
      type: 'vault'
      category: string
      remoteOnly?: boolean | undefined
    }>
  | Readonly<{
      type: 'hook'
      effect: 'block' | 'inject_context'
      reason?: string | undefined
      additionalContext?: string | undefined
    }>

export interface HbsPluginRegexRule {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly enabled: boolean
  readonly matchMode: 'regex' | 'dictionary'
  readonly pattern: string
  readonly flags?: string | undefined
  readonly dictionary?: readonly string[] | undefined
  readonly stages: readonly ('user_input' | 'tool_read' | 'prompt_projection' | 'output_persist' | 'display' | 'tts')[]
  readonly action: HbsPluginRegexAction
  readonly skipCodeBlocks: boolean
  readonly scope?: HbsPluginRegexScope | undefined
}

export interface HbsPluginRegexRulePack {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly defaultEnabled?: boolean | undefined
  readonly scope: HbsPluginRegexScope
  readonly rules: readonly HbsPluginRegexRule[]
}

export interface HbsPluginPromptModule {
  readonly id: string
  readonly name: string
  readonly description: string
  /** Package-relative Markdown file. Display text uses promptModules.<id>.name / .description. */
  readonly path: string
  readonly tags?: readonly string[]
  readonly modelMatchers?: readonly string[]
  readonly activationScope?: 'referenced' | 'global'
  readonly sceneMatchers?: readonly string[]
  readonly tagMatchers?: readonly string[]
  readonly samplingParameters?: Readonly<{
    temperature?: number; topP?: number; topK?: number
    frequencyPenalty?: number; presencePenalty?: number; maxOutputTokens?: number
  }>
  readonly disabledPromptBlockIds?: readonly string[]
  readonly defaultEnabled?: boolean
}
export interface HbsSessionCompactionProfile {
  readonly mode?: 'host_summary' | 'sliding_window' | 'plugin_managed'
  /** Package-local instruction module for host summaries. */
  readonly promptModule?: string
  /** Complete recent user-turn groups retained in a managed window. */
  readonly keepRecentTurns?: number
}

export interface HbsPluginSessionProfile extends HbsWorkspaceSessionProfile {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export type HbsSessionEnvelopeMode = 'collab' | 'autonomous' | 'bare'
/** Restricts the Host-admitted builtin tool surface. */
export interface HbsSessionBuiltinToolsPolicy {
  readonly mode: 'inherit' | 'none' | 'allowlist' | 'denylist'
  readonly tools?: readonly string[]
}

export interface HbsWorkspaceSessionProfile {
  readonly envelopeMode?: HbsSessionEnvelopeMode
  readonly builtinTools?: HbsSessionBuiltinToolsPolicy
  readonly inheritUserPreset?: 'full' | 'sampling-only' | 'none'
  readonly skills?: readonly string[]
  readonly allowedMcpTools?: readonly string[]
  readonly compaction?: HbsSessionCompactionProfile
  readonly defaultTags?: readonly string[]
  readonly promptModules?: readonly string[]
  readonly excludeBuiltinPromptModules?: readonly string[]
  readonly mcpServers?: readonly string[]
}
export interface HbsPluginWorkspaceSlot {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly sessionProfile?: HbsWorkspaceSessionProfile | string
}
export interface HbsPluginDoc {
  readonly id: string
  readonly title: string
  /** Package-relative Markdown (.md) file used as default/fallback documentation. */
  readonly path: string
  /** Optional per-locale Markdown (.md) files keyed by BCP-47 locale tag (e.g. 'zh-CN', 'en-US'). */
  readonly locales?: Readonly<Record<string, string>>
}
export interface HbsWorkspaceSlotProjectItem {
  readonly id: string
  readonly name: string
  readonly rootCount: number
  readonly primaryPathLabel: string
  readonly pathSummary: string
  readonly available: boolean
  readonly pinned: boolean
}
export interface HbsWorkspaceSlotsSnapshot {
  readonly slotId: string
  readonly activeProjectId: string | null
  readonly panelOpen: boolean
  readonly items: readonly HbsWorkspaceSlotProjectItem[]
}
export interface HbsPluginFileLease {
  readonly leaseId: string
  readonly name: string
  readonly size: number
  readonly mtimeMs: number
  readonly mimeType: string
  readonly streamUrl: string
}

export interface HbsPluginSlotFileTarget {
  readonly id: string
  readonly relativePath: string
  readonly rootIndex?: number
  readonly slotId?: string
  readonly createParents?: boolean
}

export type HbsPluginFileLeaseRequest =
  | { type: 'file-leases:pick'; filters?: { name: string; extensions: string[] }[]; multiSelections?: boolean }
  | { type: 'file-leases:list' }
  | { type: 'file-leases:revoke'; leaseId: string }
  | { type: 'file-leases:save-stream-begin'; name?: string; target?: HbsPluginSlotFileTarget }
  | { type: 'file-leases:save-stream-chunk'; streamId: string; offset: number; bytes: Uint8Array | ArrayBuffer }
  | { type: 'file-leases:save-stream-finish' | 'file-leases:save-stream-abort'; streamId: string }

export type HbsWorkspaceSlotsAction =
  | Readonly<{ type: 'import-file-lease'; leaseId: string } & HbsPluginSlotFileTarget>
  | Readonly<{ type: 'list'; slotId?: string }>
  | Readonly<{ type: 'create'; slotId?: string }>
  | Readonly<{ type: 'edit'; id: string; slotId?: string }>
  | Readonly<{ type: 'open-attach-picker'; slotId?: string }>
  | Readonly<{ type: 'detach'; id: string; slotId?: string }>
  | Readonly<{ type: 'enter'; id: string; slotId?: string }>
  | Readonly<{ type: 'close'; slotId?: string }>
  | Readonly<{ type: 'reveal-in-system'; id: string; slotId?: string }>
  | Readonly<{ type: 'toggle-panel'; slotId?: string }>
  | Readonly<{ type: 'list-dir'; id: string; rootIndex?: number; relativePath?: string; slotId?: string }>
  | Readonly<{ type: 'stat'; id: string; rootIndex?: number; relativePath: string; slotId?: string }>
  | Readonly<{ type: 'read-text'; id: string; rootIndex?: number; relativePath: string; slotId?: string }>
  | Readonly<{ type: 'mkdir'; id: string; rootIndex?: number; relativePath: string; slotId?: string }>
  | Readonly<{ type: 'resolve-asset-url'; id: string; rootIndex?: number; relativePath: string; slotId?: string }>
  | Readonly<{ type: 'write-text'; id: string; rootIndex?: number; relativePath: string; content: string; createParents?: boolean; slotId?: string }>
  | Readonly<{ type: 'delete-path'; id: string; rootIndex?: number; relativePath: string; recursive?: boolean; slotId?: string }>
export type HbsPluginRequirement = Readonly<(
  | { capability: 'pluginServiceV1'; access: 'read' | 'read-write'; server?: string; readOnlyTools?: readonly string[] }
  | { capability: 'surfaceSlotsV1'; access: 'read' | 'read-write' }
  | { capability: 'commandPickerV1'; access: 'request' | 'read' }
  | { capability: 'modelPickerV1'; access: 'request' | 'read'; purposes?: readonly import('./modelPicker.js').HbsModelPurpose[] }
  | { capability: 'predictionV1'; access: 'read' | 'read-write' }
  | { capability: 'modalityV1'; access: 'read-write'; modalities: readonly HbsPluginModalityKind[] }
  | { capability: 'agentRuntimeV1'; access: 'read-write'; scope: 'extension' }
  | { capability: 'runtimePreviewV1'; access: 'read-write' }
  | { capability: 'viewportSnapshotV1'; access: 'read-write' }
  | { capability: 'connectionsV1'; access: 'read' | 'read-write'; providers?: readonly import('./connections.js').HbsConnectionProvider[] }
  | { capability: 'actionProposalsV1'; access: 'read-write' }
  | { capability: 'businessCapabilitiesV1'; access: 'read' | 'read-write' }
  | { capability: 'backgroundTasksV1'; access: 'read' | 'read-write' }
  | { capability: 'automationsV1'; access: 'read' | 'read-write' }
  | { capability: 'assistantHubV1'; access: 'read' | 'read-write'; scope: 'workbench' }
  | { capability: 'browserV1' | 'terminalV1'; access: 'read' | 'read-write'; scope?: 'workspace' | 'workbench' }
  | { capability: 'gitReviewV1'; access: 'read' | 'read-write' }
  | { capability: 'documentsV1'; access: 'read' | 'read-write' }
  | { capability: 'fileLeasesV1'; access: 'read' | 'read-write' }
  | { capability: 'mediaPreviewV1'; access: 'read' | 'read-write' }
  | { capability: 'shellCustomizationV1'; access: 'read' | 'read-write' }
  | { capability: 'workspaceSlotsV1'; access: 'read' | 'read-write'; scope?: 'workbench' }
  | { capability: 'conversationDraftsV1'; access: 'attach-references'; scope?: 'workbench' }
  | { capability: 'uiEnvironmentV1'; access: 'read' }
  | { capability: 'uiInteractionsV1'; access: 'request' }
  | { capability: 'workbenchV1'; access: 'self' }
  /** U1 experiment only; excluded from the v0.1 product commitment. */
  | { capability: 'contextPolicyV1'; access: 'read' | 'read-write' }
) & { optional?: boolean }> | Readonly<{ capability: string; access?: unknown; optional: true }>
export interface HbsPluginGrantedCapabilities {
  readonly pluginServiceV1?: 'read' | 'read-write'
  readonly surfaceSlotsV1?: 'read' | 'read-write'
  readonly commandPickerV1?: 'request' | 'read'
  readonly modelPickerV1?: 'request' | 'read'
  readonly predictionV1?: 'read' | 'read-write'
  readonly modalityV1?: readonly HbsPluginModalityKind[]
  readonly agentRuntimeV1?: 'read-write'
  readonly runtimePreviewV1?: 'read-write'
  readonly viewportSnapshotV1?: 'read-write'
  readonly connectionsV1?: 'read' | 'read-write'
  readonly actionProposalsV1?: 'read-write'
  readonly businessCapabilitiesV1?: 'read' | 'read-write'
  readonly backgroundTasksV1?: 'read' | 'read-write'
  readonly automationsV1?: 'read' | 'read-write'
  readonly assistantHubV1?: 'read' | 'read-write'
  readonly browserV1?: 'read' | 'read-write'
  readonly terminalV1?: 'read' | 'read-write'
  readonly gitReviewV1?: 'read' | 'read-write'
  readonly documentsV1?: 'read' | 'read-write'
  readonly fileLeasesV1?: 'read' | 'read-write'
  readonly mediaPreviewV1?: 'read' | 'read-write'
  readonly shellCustomizationV1?: 'read' | 'read-write'
  readonly workspaceSlotsV1?: 'read' | 'read-write'
  readonly conversationDraftsV1?: 'attach-references'
  readonly uiEnvironmentV1?: 'read'
  readonly uiInteractionsV1?: 'request'
  readonly workbenchV1?: 'self'
  /** U1 experiment; do not depend on it for Documents or other product work. */
  readonly contextPolicyV1?: 'read' | 'read-write'
}
export interface HbsPluginApp {
  readonly id: string
  readonly title: string
  readonly description?: string
  /** Relative bundle HTML path for isolated iframe apps; omitted when `hostSurface === 'chat'`. */
  readonly entry?: string
  /** Mounts the Host's native conversation and workbench UI directly instead of an iframe entry. */
  readonly hostSurface?: 'chat'
  /** Local `sessionProfiles[].id` applied to conversations created in a `hostSurface: 'chat'` assistant app. */
  readonly sessionProfile?: string
  /** Optional local `workspaceSlots[].id` filtering workspaces available in a `hostSurface: 'chat'` assistant app. */
  readonly workspaceSlot?: string
  /** Optional starter prompt chips presented on the empty screen of a `hostSurface: 'chat'` assistant app. */
  readonly starterPrompts?: readonly string[]
  /** Synchronizes Host sidebar width, collapse/peek state, and resize grip with a frameless workspace app. */
  readonly sidebarSync?: boolean
  readonly resourceRoots?: readonly string[]
  readonly chrome?: 'default' | 'frameless'
  readonly scope?: 'workspace' | 'workbench'
  readonly placement?: 'page' | 'surface' | 'workspace'
  /** Wait for this app to acknowledge its exit checkpoint. Documents bindings already participate. */
  readonly closeHandshake?: boolean
  readonly requirements?: readonly HbsPluginRequirement[]
}
export type HbsPluginCommand =
  | Readonly<{ type: 'open-app'; appId: string; params?: Readonly<Record<string, string>> }>
  | Readonly<{ type: 'open-popover'; appId: string; width?: number; height?: number }>
  | Readonly<{ type: 'insert-draft'; text: string }>

export interface HbsPluginQuickAction {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly badge?: string
  readonly tone?: 'neutral' | 'accent' | 'success' | 'warning'
  readonly command: HbsPluginCommand
}
export interface HbsPluginAction {
  readonly quickActions?: readonly HbsPluginQuickAction[]
  readonly iconMode?: 'mask'
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly placement: 'context-bar' | 'composer-menu' | 'composer-bar' | 'activity-bar'
  readonly allowedPlacements?: readonly ('bar' | 'menu' | 'more' | 'hidden')[]
  readonly command: HbsPluginCommand
}
export interface HbsPluginSlashCommand {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly argumentHint?: string
  readonly aliases?: readonly string[]
  readonly action:
    | Readonly<{ type: 'prompt-template'; template: string; submit?: boolean }>
    | Readonly<{ type: 'open-app'; appId: string; presentation?: 'workspace' | 'popover' }>
    | Readonly<{ type: 'host-action'; target: 'session.compact' | 'session.clear' | 'workbench.toggle-dock' | 'workbench.open-settings' }>
}
export interface HbsPluginAgent {
  readonly id: string
  readonly name: string
  readonly description: string
  /** Package-relative Markdown file containing additional role instructions. */
  readonly entry: string
  readonly thinkingTier?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  readonly inputBudgetTokens?: number
  readonly contextTurns?: number
}
export type HbsPluginProviderAdapterProtocol = 'openai-compatible' | 'anthropic-messages'
export type HbsAdapterOperation =
  | 'chat' | 'vision' | 'image' | 'image-edit' | 'video' | 'model3d' | 'tts' | 'stt' | 'stt-stream'
  | 'live' | 'tools' | 'structured' | 'reasoning' | 'stream'

/** Host GET under the saved channel base URL. Paths in JSON use dot-separated own keys. */
export interface HbsProviderAdapterCatalog {
  readonly path: string
  readonly items: string
  readonly fields: Readonly<{
    id: string
    name?: string
    version?: string
    aliases?: string
    capabilities?: string
    inputModalities?: string
    outputModalities?: string
    contextWindow?: string
    maxOutputTokens?: string
    reasoningTiers?: string
  }>
  /** Declared operations and vendor labels are metadata, never execution or verification grants. */
  readonly operations?: readonly HbsAdapterOperation[]
  readonly capabilityMap?: Readonly<Record<string, HbsAdapterOperation>>
  readonly pagination?: Readonly<{ query: string; next: string }>
  /** Offline fixtures exercise the declarative mapper. They are never sent to the provider. */
  readonly examples?: readonly Readonly<{
    payload: Readonly<Record<string, HbsPluginJson>>
    expected: readonly Readonly<{ id: string; capabilities?: readonly HbsAdapterOperation[] }>[]
  }>[]
}
export interface HbsPluginProviderAdapter {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly baseProtocol: HbsPluginProviderAdapterProtocol
  readonly catalog?: HbsProviderAdapterCatalog
  readonly declarative?: Readonly<{
    extraBody?: Readonly<Record<string, HbsPluginJson>>
    omitParameters?: readonly string[]
    outputLimitField?: string
    reasoningFieldMap?: Readonly<{ requestField?: string; responseDeltaField?: string; responseMessageField?: string }>
    toolSchemaPolicy?: Readonly<{ stripStrict?: boolean; stripDollarSchema?: boolean; stripAdditionalProperties?: boolean }>
  }>
  /** Package-relative JavaScript source interpreted only in the isolated adapter runtime. */
  readonly script?: string
}
export type HbsPluginHook = Readonly<{
  id: string
  name: string
  event: 'SessionStart' | 'SessionEnd' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PreCompact' | 'PostCompact'
    | 'SubagentStart' | 'SubagentStop' | 'Stop' | 'Interrupt' | 'PreModelRequest' | 'PostModelRequest' | 'TurnEnd' | 'BeforeCommit'
  matcher?: string
} & (
  | { type: 'prompt'; prompt: string; defaultEnabled?: boolean }
  | { type: 'command'; command: string; commandWindows?: string; timeoutSeconds?: number }
)>
export interface HbsPluginWidget {
  readonly quickActions?: readonly HbsPluginQuickAction[]
  readonly iconMode?: 'mask'
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly placement: 'context-bar' | 'activity-bar' | 'composer-bar'
  /** Omit to use the original pill presentation. */
  readonly variant?: 'pill' | 'ring' | 'meter' | 'dot'
  readonly value?: string
  /** Bind to public Host telemetry or fields of the same package's app state. */
  readonly hostBinding?: 'session.context-usage' | 'session.rate-limit' | 'workspace.git-status' | 'mcp.connected-count'
  readonly stateBinding?: Readonly<{ appId: string; stateKey: string; progressKey?: string; toneKey?: string; quickActionsKey?: string }>
  readonly tone?: 'neutral' | 'accent' | 'success' | 'warning'
  readonly command?: HbsPluginCommand
}
export type HbsPluginSetting = Readonly<{ id: string; label: string; description?: string } & (
  | { type: 'boolean'; default: boolean } | { type: 'string'; default: string } | { type: 'number'; default: number }
  | { type: 'choice'; default: string; options: readonly Readonly<{ value: string; label: string }>[] }
)>
/** Declarative schema backed by a Host-owned device service; never a Main module entry. */
export interface HbsPluginTool {
  readonly id: string
  readonly capability: 'browserAutomationV1' | 'browserPresentationV1' | 'desktopAutomationV1'
  readonly definition: string
  /** Optional local MCP id using the browser profile adapter's CLI contract. */
  readonly mcpServer?: string
}
/** Independent agent app. Shortcuts are projections of this package's admitted skills. */
export interface HbsAgentSurface {
  readonly id: string
  readonly skillSlots?: readonly string[]
}
export interface HbsCapabilityManagement {
  readonly kind: 'skill' | 'mcp' | 'tool'
  /** Package-local resource ID. */
  readonly id: string
  readonly availability?: 'public' | 'plugin'
  readonly management?: 'host' | 'plugin'
  readonly presentation?: 'full' | 'summary' | 'plugin'
  readonly settingsApp?: string
}
/** Declarative control-surface animation & shield preset contributed by a plugin. */
export interface HbsPluginControlOverlay {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly primaryColor?: string
  readonly activeColor?: string
  readonly glowRadiusPx?: number
  readonly breathingPeriodMs?: number
  readonly shimmerPeriodMs?: number
  readonly shimmerIntensity?: number
  readonly veilColor?: string
  readonly veilOpacity?: number
  readonly cursorColor?: string
}
export type HbsPluginFallbackLocale = 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR' | 'fr-FR' | 'de-DE' | 'es-ES' | 'ru-RU' | 'pt-BR' | 'it-IT'
/** Declarative UI language pack contributed by a plugin. */
export interface HbsPluginLanguagePack {
  /** BCP-47 language tag (e.g. 'ru-RU', 'pt-BR', 'yue-HK'). */
  readonly id: string
  /** User-facing display name (e.g. 'Русский', 'Português (Brasil)'). */
  readonly label: string
  readonly description?: string
  readonly fallbackLocale?: HbsPluginFallbackLocale
  /** Package-relative JSON file mapping TranslationKey -> translated string. */
  readonly messages: string
  /** Optional package-relative JSON file mapping Chinese UI source literal -> translated string. */
  readonly sourceOverrides?: string
  /** Optional package-relative JSON files keyed by bundled plugin slug or packageId (e.g. 'browser', 'terminal'). */
  readonly pluginMessages?: Readonly<Record<string, string>>
}
export type HbsPluginI18nCatalog = Readonly<Record<string, Readonly<Record<string, string>>>>
export interface HbsPluginNamespaceV1 {
  readonly [metadata: string]: unknown
  readonly schemaVersion: 1
  readonly displayName?: string
  /** Optional minimum HBS host SemVer required by this plugin (e.g. '0.1.0'). */
  readonly minHostVersion?: string
  /** Optional author notice that this release contains breaking changes; Host never auto-applies breaking updates silently. */
  readonly breaking?: boolean
  /** Optional package-relative image file (.svg, .png, .webp, .jpg, .jpeg, .avif, .gif, .ico). */
  readonly icon?: string
  /** Optional dark-theme variant of `icon` (same allowed image formats). */
  readonly iconDark?: string
  /** Optional per-locale display string overrides keyed by BCP-47 locale tag (e.g. 'en-US', 'zh-CN'). */
  readonly i18n?: HbsPluginI18nCatalog
  readonly contributes?: Readonly<{
    readonly [metadata: string]: unknown
    surfaceSlots?: readonly HbsPluginSurfaceSlot[]
    surfaceViews?: readonly HbsPluginSurfaceView[]
    capabilityProviders?: readonly import('./businessCapabilities.js').HbsCapabilityProvider[]
    consumesCapabilities?: readonly import('./businessCapabilities.js').HbsCapabilityRequirement[]
    backgroundTasks?: readonly import('./backgroundTasks.js').HbsBackgroundTask[]
    /** Host-managed engines. References are relative to this package, never launch commands. */
    inferenceEngines?: readonly HbsPluginInferenceEngine[]
    modalityProviders?: readonly HbsPluginModalityProvider[]
    assistantExtensions?: HbsAssistantExtensions
    actions?: readonly HbsPluginAction[]
    slashCommands?: readonly HbsPluginSlashCommand[]
    agents?: readonly HbsPluginAgent[]
    providerAdapters?: readonly HbsPluginProviderAdapter[]
    hooks?: readonly HbsPluginHook[]
    widgets?: readonly HbsPluginWidget[]
    apps?: readonly HbsPluginApp[]
    tools?: readonly HbsPluginTool[]
    agentSurfaces?: readonly HbsAgentSurface[]
    capabilityManagement?: readonly HbsCapabilityManagement[]
    settingsPage?: 'assistantHubV1'
    settings?: readonly HbsPluginSetting[]
    themes?: readonly Readonly<{ id: string; label: string; baseTheme?: 'light' | 'dark' | 'paper' | 'eink'; tokens: Readonly<Record<string, string>> }>[]
    styles?: readonly HbsPluginStyle[]
    shellLayout?: HbsPluginShellLayout
    /** Declarative breathing/shimmer border & veil themes for desktop/browser control surfaces. */
    controlOverlays?: readonly HbsPluginControlOverlay[]
    /** Declarative UI language packs contributed by the plugin. */
    languagePacks?: readonly HbsPluginLanguagePack[]
    /** Describes a slot; a real Host consumer is still required to make it available. */
    skillSlots?: readonly Readonly<{ id: string; name: string; kind: 'ui' | 'agent'; description?: string }>[]
    /** Declares workspace display channels owned by this plugin for Workspace Settings and workspaceSlotsV1. */
    workspaceSlots?: readonly HbsPluginWorkspaceSlot[]
    sessionProfiles?: readonly HbsPluginSessionProfile[]
    regexRulePacks?: readonly HbsPluginRegexRulePack[]
    promptModules?: readonly HbsPluginPromptModule[]
    /** Optional structured Markdown help chapters mounted under the Host manual's Extension guides section. */
    docs?: readonly HbsPluginDoc[]
    skillPresentation?: Readonly<Record<string, Readonly<{ displayName?: string; defaultEnabled?: boolean; tags?: readonly string[]; slots?: readonly string[] }>>>
    /** U1 experiment only: the sole current control depends on contextPolicyV1. */
    controls?: readonly Readonly<{ id: string; label: string; placement: 'composer-model-controls'; capability: 'contextPolicyV1' }>[]
  }>
}

/** Parent-window messages bind authority from the frame, never from caller-supplied IDs. */
export type HbsPluginRequest = Readonly<{ channel: 'hbs:app'; requestId: string } & (
  | import('./pluginUi.js').HbsPluginUiRequest
  | import('./connections.js').HbsConnectionsRequest
  | import('./businessCapabilities.js').HbsCapabilityRequest
  | import('./backgroundTasks.js').HbsBackgroundRequest
  | import('./automations.js').HbsAutomationsRequest
  | import('./actionProposals.js').HbsActionProposalsRequest
  | { type: 'assistant-hub:sidebar'; action: 'hold' | 'release' }
  | { type: 'assistant-hub:navigate'; target: 'coding'; sessionId: string }
  /** Open the Host's global auxiliary model settings from the bundled assistant. */
  | { type: 'assistant-hub:navigate'; target: 'auxiliary-routing' }
  | { type: 'assistant-hub:dictate'; action: 'start' | 'stop' }
  | { type: 'assistant-hub:layout'; bounds: { left: number; width: number; bottom: number } }
  | { type: 'assistant-hub:ui-artifact'; sessionId: string; historyOf?: string; messageId: string; artifactId: string; revision: number }
  | { type: 'assistant-hub:attachment'; sessionId: string; historyOf?: string; messageId: string; index: number; name: string; mimeType?: string }
  | { type: 'assistant-hub:link'; url: string }
  | { type: 'assistant-hub:navigate'; target: 'manage' | 'card' | 'browser' | 'call' | 'contribution' | 'author-extension'; installationId?: string; cardId?: string }
  | { type: 'assistant-hub:request'; request: HbsAssistantHubRequest }
  | { type: 'conversation-drafts:attach-lease'; leaseId: string; destination: 'main' | 'side' }
  /** Snapshot a same-document managed or mounted audio/video export into a draft. No automatic send. */
  | { type: 'conversation-drafts:attach-media'; url: string; name: string; byteLength: number; revision: string; destination: 'main' | 'side' }
  | { type: 'conversation-drafts:insert-text'; text: string; destination: 'main' | 'side' }
  | { type: 'terminal:request'; request: HbsTerminalRequest }
  | { type: 'browser:request'; request: HbsBrowserRequest }
  | { type: 'git-review:request'; request: HbsGitReviewRequest }
  | { type: 'browser:attach-reference'; input: HbsBrowserMethods['resolveReferences']['input']; destination: 'main' | 'side' }
  | { type: 'workbench:action'; action: HbsPluginWorkbenchAction }
  | { type: 'workbench:shortcut'; command: HbsPluginNavigationCommand }
  | { type: 'plugin-service:call'; server?: string; tool: string; args?: Readonly<Record<string, HbsPluginJson>> }
  | HbsPluginFileLeaseRequest
  | { type: 'plugin-service:store-media'; name: string; mimeType: string; base64: string }
  | { type: 'surface-slots:list'; slotId?: string; contract?: string }
  | { type: 'surface-slots:resolve'; viewRef: string; instanceKey?: string; initialContext?: Readonly<Record<string, HbsPluginJson>> }
  | { type: 'agent-runtime:instance'; request: import('./memory.js').HbsAgentInstanceRequest }
  | { type: 'agent-runtime:context'; request: import('./extensionAgentRuntime.js').HbsExtensionAgentContextQuery }
  | { type: 'agent-runtime:memory'; request: import('./memory.js').HbsAgentMemoryRequest }
  | { type: 'agent-runtime:list-shortcuts'; slotId: string; sessionProfileId?: string }
  | { type: 'agent-runtime:run-turn'; request: HbsExtensionAgentTurnRequest }
  | { type: 'agent-runtime:abort-turn'; sessionKey?: string; turnId?: string }
  | HbsExtensionSessionLifecycleRequest
  | { type: 'prediction:suggest'; request: HbsPredictionSuggestRequest }
  | { type: 'prediction:environment'; scene: import('./prediction.js').HbsPredictionScene; fields: readonly ('clock' | 'simulation')[] }
  | { type: 'prediction:dictation'; scene: import('./prediction.js').HbsPredictionScene; predictionRequestId: string; text: string }
  | { type: 'prediction:dictation-check'; scene: import('./prediction.js').HbsPredictionScene }
  | { type: 'prediction:history'; scene: import('./prediction.js').HbsPredictionScene; query?: { before?: number; limit?: number }; change?: import('./prediction.js').HbsPredictionHistoryChange }
  | { type: 'prediction:cancel'; predictionRequestId: string }
  | { type: 'prediction:record-feedback'; request: HbsPredictionFeedbackRequest }
  | { type: 'prediction:reset-profile'; profileScopeKey: string; scene?: import('./prediction.js').HbsPredictionScene }
  | { type: 'prediction:observe'; receiptId: string; event: import('./prediction.js').HbsPredictionEvent }
  | { type: 'modality:get-capabilities' }
  | { type: 'modality:tts-synthesize'; request: HbsModalityTtsRequest }
  | { type: 'modality:stt-transcribe'; request: HbsModalitySttRequest }
  | { type: 'modality:model3d-generate'; request: import('./modality.js').HbsModalityModel3dRequest }
  | { type: 'modality:video-generate'; request: HbsModalityVideoRequest }
  | { type: 'modality:image-generate'; request: HbsModalityImageRequest }
  | { type: 'modality:live-voice-open'; operationId?: string; modelBinding?: import('./modelPicker.js').HbsModelBinding }
  | { type: 'modality:live-voice-audio'; operationId: string; base64Audio: string; sampleRate: number }
  | { type: 'modality:live-voice-end-input' | 'modality:cancel'; operationId: string }
  | import('./richContent.js').HbsRichBlockRequest
  | import('./runtimePreview.js').HbsRuntimePreviewRequest
  | { type: 'viewport-snapshot:capture'; request: HbsViewportSnapshotRequest }
  | { type: 'media-preview:open'; request: HbsMediaPreviewOpenRequest }
  | { type: 'media-preview:edit-image'; request: HbsMediaPreviewEditImageRequest }
  | { type: 'state:get' }
  | { type: 'state:set'; state: Readonly<Record<string, HbsPluginJson>> }
  | { type: 'shell-customization:get' }
  | { type: 'shell-customization:update'; patch: HbsShellCustomizationPatch }
  | { type: 'workspace-slots:request'; action: HbsWorkspaceSlotsAction }
  | { type: 'documents:request'; request: HbsDocumentsRequest }
  | { type: 'conversation-drafts:attach-reference'; referenceId: string; destination: 'main' | 'side' }
  | { type: 'workbench:open-instance' }
  | { type: 'workbench:sidebar-hover'; action: 'hold' | 'release' }
  /** U1 experiments, not a supported product dependency. */
  | { type: 'context-policy:get' }
  | { type: 'context-policy:update'; expectedRevision: string; inputBudgetTokens: number | null }
)>
export type HbsPluginNavigationCommand = 'search.open' | 'quick-open.open' | 'conversation.new' | 'sidebar.toggle' | 'agent.open' | 'settings.open'
  | 'surface.diff' | 'surface.session' | 'surface.terminal' | 'surface.browser' | 'surface.ledger' | 'surface.tasks' | 'surface.images'
export type HbsPluginWorkbenchAction =
  | Readonly<{ type: 'open-browser-import' }>
  | Readonly<{ type: 'open-terminal-settings' }>
  | Readonly<{ type: 'open-browser-settings'; section: 'autofill' | 'translation' | 'language-packs' | 'general' | 'downloads' | 'history'; target?: import('./browser.js').HbsBrowserPageTarget }>
  | Readonly<{ type: 'open-file' | 'focus-file'; path: string; startLine?: number }>
  | Readonly<{ type: 'focus-source'; messageId: string }>
  | Readonly<{ type: 'set-code-wrap'; value: boolean }>
  | Readonly<{ type: 'sidebar-hold' | 'sidebar-release' | 'branch-changed' }>
  | Readonly<{ type: 'open-git'; anchor?: { left: number; top: number; width: number; height: number } }>
  | Readonly<{ type: 'notify'; message: string; level: 'info' | 'warning' | 'error' | 'success' }>
export interface HbsPluginWorkbenchContext {
  readonly sessionId: string | null
  readonly workspaceId: string | null
  readonly workspacePath: string | null
}
export interface HbsPluginDraftReferenceReceipt {
  readonly scope: 'main' | 'side'
  readonly sessionId: string | null
  readonly status: 'delivered' | 'queued'
}
export interface HbsPluginCloseResult {
  readonly channel: 'hbs:app-close-result'
  readonly requestId: string
  readonly settled?: boolean
  readonly pending?: readonly Readonly<{ documentId: string; baseRevision: string; markdown: string }>[]
}
export type HbsPluginHostMessage<TerminalOutputEvents extends 'state' | 'offsets' = 'state'> =
  | Readonly<{ channel: 'hbs:app-ready'; capabilities: HbsPluginGrantedCapabilities; ui?: import('./pluginUi.js').HbsPluginUi; workspaceId?: string; workspaceName?: string; workbenchContext?: HbsPluginWorkbenchContext; workbenchResourceScopes?: Readonly<Partial<Record<'assistantHubV1' | 'browserV1' | 'terminalV1' | 'gitReviewV1', 'workspace' | 'workbench'>>> }>
  | Readonly<{ channel: 'hbs:app-result'; requestId: string; result: HbsPluginResult<HbsPluginJson | import('./memory.js').HbsAgentInstance | import('./extensionAgentRuntime.js').HbsExtensionAgentContextReport | import('./extensionAgentRuntime.js').HbsExtensionAgentChapterReport | import('./memory.js').HbsAgentMemoryResult | import('./backgroundTasks.js').HbsBackgroundInspection | import('./backgroundTasks.js').HbsBackgroundListing | { items: import('./backgroundTasks.js').HbsBackgroundListing[] } | import('./actionProposals.js').HbsActionProposalsResponse | import('./connections.js').HbsConnectionsResponse | import('./automations.js').HbsAutomationsResponse | { items: HbsExtensionManagedSessionSummary[] } | readonly HbsPluginFileLease[] | HbsModalityCapabilitiesSnapshot | HbsModalityTtsResult | HbsModalitySttResult | HbsModalityImageResult | HbsModalityVideoResult | import('./modality.js').HbsModalityModel3dResult | HbsModalityLiveSession | HbsPredictionSuggestResult | HbsPluginMediaReceipt | readonly HbsResolvedSurfaceSlotItem[] | HbsResolvedSurfaceView | import('./runtimePreview.js').HbsRuntimePreviewReceipt | HbsViewportSnapshotResult | import('./richContent.js').HbsRichBlockImage | HbsMediaPreviewOpenResult | HbsMediaPreviewEditImageResult | HbsAssistantHubResponse | HbsPluginState | HbsShellCustomizationState | HbsWorkspaceSlotsSnapshot | HbsWorkspaceSlotProjectItem | HbsDocumentsResponse | HbsPluginDraftReferenceReceipt | HbsContextPolicySnapshot | HbsTerminalMethods[keyof HbsTerminalMethods]['output'] | HbsBrowserMethods[keyof HbsBrowserMethods]['output'] | HbsGitReviewMethods[keyof HbsGitReviewMethods]['output'] | string | null> }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'actionProposalsV1'; value: import('./assistantHub.js').HbsAssistantExtensionDecision }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'runtimePreviewV1'; value: import('./runtimePreview.js').HbsRuntimeCommand }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'mediaPreviewV1'; value: HbsMediaPreviewEvent }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'pluginServiceV1'; value: HbsPluginServiceEvent }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'modalityV1'; value: HbsModalityLiveEvent }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'predictionV1'; value: { type: 'expired'; receiptId: string } }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'agentRuntimeV1'; value: HbsExtensionAgentEvent }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'workspaceSlotsV1'; value: HbsWorkspaceSlotsSnapshot }>
  | Readonly<{ channel: 'hbs:shell-customization-changed'; value: HbsShellCustomizationState }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'assistantHubV1'; value: HbsAssistantHubEvent }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'terminalV1'; value: HbsTerminalState | (TerminalOutputEvents extends 'offsets' ? HbsTerminalOutputUpdate : never) }>
  | Readonly<{ channel: 'hbs:workbench-changed'; capability: 'browserV1'; value: HbsBrowserEvent }>
  | Readonly<{ channel: 'hbs:ui-environment'; tokens: Readonly<Record<string, string>>; theme: string; language: string; languageMessages?: Readonly<Record<string, string>>; fileIconMode?: 'color' | 'mono'; shortcuts?: readonly { command: HbsPluginNavigationCommand; binding: string }[] }>
  | Readonly<{ channel: 'hbs:app-context'; context: unknown }>
  | Readonly<{ channel: 'hbs:documents-changed'; event: HbsDocumentsChange }>
  | Readonly<{ channel: 'hbs:app-closing'; requestId: string }>
  | Readonly<{ channel: 'hbs:app-close-cancelled' }>
  | Readonly<{ channel: 'hbs:context-policy-changed' }>

/** Immutable engine manifest. SHA-256 covers the exact UTF-8 JSON file. */
export interface HbsPluginInferenceEngine {
  readonly id: string
  readonly manifest: string
  readonly sha256: string
}
