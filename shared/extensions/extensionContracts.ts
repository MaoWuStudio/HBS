// SPDX-License-Identifier: MPL-2.0
import type { PluginLocalChangeResolution, PluginManagementResult, PluginPackageSource } from '../contracts/pluginManagement'
import type { RetainedPackageSummary } from '../contracts/skillManagement'
import type { SkillSlotContribution } from '../assets/skillCatalog'
import type { WorkspaceSlotContribution } from '../workspace/workspaceCollections'
import type { HbsPluginModalityKind, HbsPluginPromptModule, HbsPluginSessionProfile } from '@hongbaoshu/frontend-api/plugin'
import type { ContextPolicyResult, ContextPolicySnapshot } from '../chat/conversationContextPolicy'
import type { HbsDocumentsResponse, HbsDocumentsResult } from '@hongbaoshu/frontend-api/experimental'
import type { DocumentsModelSelection } from '../documents/documentsApi'
import type { HbsPluginAgent, HbsPluginCommand, HbsPluginDoc, HbsPluginFallbackLocale, HbsPluginHook, HbsPluginLanguagePack, HbsPluginProviderAdapter, HbsPluginSlashCommand, HbsPluginWidget } from '@hongbaoshu/frontend-api/plugin'
import type { ExtensionSettingContribution, ExtensionSettingValue } from '../settings/settingContribution'
import type { RegexRulePackContribution } from '../regex/regexRuleTypes'
export type { ExtensionSettingContribution, ExtensionSettingValue } from '../settings/settingContribution'
/** Experimental HBS product-extension contract. Bundle files are owned by Host. */
export const EXTENSION_MANIFEST_PATH = '.hbs/extension.json'
export const AGENT_PLUGIN_MANIFEST_PATH = 'plugin.json'
export const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
export const AGENT_PLUGIN_SCHEMA_V1_1 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
export const EXTENSION_MANIFEST_VERSION = 1
export const EXTENSION_RESOURCE_SCHEME = 'hbs-extension'
export const EXTENSION_CHANNELS = {
  list: 'extensions:list',
  clearData: 'extensions:clear-data',
  installFromPicker: 'extensions:install-from-picker',
  installFromDroppedPath: 'extensions:install-dropped',
  installFromSource: 'extensions:install-from-source',
  installCatalogMcp: 'extensions:install-catalog-mcp',
  configureChromeDevtoolsMcp: 'extensions:configure-chrome-devtools-mcp',
  updateFromSource: 'extensions:update-from-source',
  checkRemoteUpdate: 'extensions:check-remote-update',
  setUpdatePreferences: 'extensions:set-update-preferences',
  marketplaceRead: 'extensions:marketplace:read',
  marketplaceRefresh: 'extensions:marketplace:refresh',
  marketplacePreferences: 'extensions:marketplace:preferences',
  marketplaceBind: 'extensions:marketplace:bind',
  marketplaceRepair: 'extensions:marketplace:repair',
  marketplaceChanged: 'extensions:marketplace:changed',
  remoteUpdatesRead: 'extensions:remote-updates:read',
  remoteUpdatesCheckAll: 'extensions:remote-updates:check-all',
  remoteUpdatesChanged: 'extensions:remote-updates:changed',
  updateFromPicker: 'extensions:update-from-picker',
  associateSourceFromPicker: 'extensions:associate-source-from-picker',
  openSourceDirectory: 'extensions:open-source-directory',
  setEnabled: 'extensions:set-enabled',
  uninstall: 'extensions:uninstall',
  readAppDocument: 'extensions:read-app-document',
  closeAppDocument: 'extensions:close-app-document',
  readContextPolicy: 'extensions:read-context-policy',
  updateContextPolicy: 'extensions:update-context-policy',
  documentsRequest: 'extensions:documents-request',
  secretaryEvent: 'extensions:secretary-event',
  secretaryIntent: 'extensions:secretary-intent',
  grantDroppedFileLeases: 'extensions:grant-dropped-file-leases',
  backgroundTasksChanged: 'extensions:background-tasks-changed',
  businessCapabilities: 'extensions:business-capabilities',
  personalAutomation: 'extensions:personal-automation',
  backgroundTasks: 'extensions:background-tasks',
  advancedRequest: 'extensions:advanced-request',
  workbenchRequest: 'extensions:workbench-request',
  workbenchChanged: 'extensions:workbench-changed',
  popoverSafeMode: 'extensions:popover-safe-mode',
  prepareClose: 'extensions:prepare-close',
  finishClose: 'extensions:finish-close',
  notice: 'extensions:notice',
  updateSetting: 'extensions:update-setting',
  setHookTrust: 'extensions:set-hook-trust',
  readAppState: 'extensions:read-app-state',
  writeAppState: 'extensions:write-app-state',
  appStateChanged: 'extensions:app-state-changed',
  readShellCustomization: 'extensions:read-shell-customization',
  updateShellCustomization: 'extensions:update-shell-customization',
  shellCustomizationChanged: 'extensions:shell-customization-changed',
  readLanguagePack: 'extensions:read-language-pack',
  readDoc: 'extensions:read-doc',
  changed: 'extensions:changed',
} as const

export type ExtensionJsonValue = null | boolean | number | string
  | readonly ExtensionJsonValue[]
  | { readonly [key: string]: ExtensionJsonValue }

export type ExtensionCommand = HbsPluginCommand

export type ExtensionSlashCommandContribution = HbsPluginSlashCommand
export type ExtensionAgentContribution = HbsPluginAgent
export type ExtensionProviderAdapterContribution = HbsPluginProviderAdapter
export type ExtensionHookContribution = HbsPluginHook

export interface ExtensionActionContribution {
  readonly quickActions?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginQuickAction[]
  readonly iconMode?: 'mask'
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly placement: 'context-bar' | 'composer-menu' | 'composer-bar' | 'activity-bar'
  readonly allowedPlacements?: readonly ('bar' | 'menu' | 'more' | 'hidden')[]
  readonly command: ExtensionCommand
}

export type ExtensionWidgetContribution = HbsPluginWidget
export type ExtensionWidgetTone = NonNullable<HbsPluginWidget['tone']>

export interface ExtensionAppContribution {
  readonly id: string
  readonly title: string
  readonly description?: string
  /** Relative bundle path for isolated iframe apps, resolved only by Host; omitted when `hostSurface === 'chat'`. */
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
  /** Additional public static directories, relative to the bundle; Host capability files remain private. */
  readonly resourceRoots?: readonly string[]
  readonly chrome?: 'default' | 'frameless'
  readonly scope?: 'workspace' | 'workbench'
  readonly placement?: 'page' | 'surface' | 'workspace'
  readonly closeHandshake?: boolean
  readonly requirements?: readonly Exclude<ExtensionCapabilityRequirement, { capability: 'fileLeasesV1' | HostServiceCapability }>[]
  readonly serviceRequirements?: readonly Extract<ExtensionCapabilityRequirement, { capability: HostServiceCapability }>[]
  readonly fileLeaseRequirement?: Extract<ExtensionCapabilityRequirement, { capability: 'fileLeasesV1' }>
  /** Declared access; Host grants domain capabilities only with their actual target bindings. */
  readonly capabilities?: ExtensionAppCapabilities
}

type HostServiceCapability = 'connectionsV1' | 'actionProposalsV1' | 'automationsV1'
export type ExtensionCapabilityRequirement = Readonly<({ capability: 'documentsV1' | 'contextPolicyV1' | 'gitReviewV1' | 'shellCustomizationV1' | 'mediaPreviewV1'; access: 'read' | 'read-write' }
  | { capability: 'fileLeasesV1'; access: 'read' | 'read-write' }
  | { capability: 'pluginServiceV1'; access: 'read' | 'read-write'; server?: string; readOnlyTools?: readonly string[] }
  | { capability: 'surfaceSlotsV1'; access: 'read' | 'read-write' }
  | { capability: 'commandPickerV1'; access: 'request' | 'read' }
  | { capability: 'modelPickerV1'; access: 'request' | 'read'; purposes?: readonly import('@hongbaoshu/frontend-api/plugin').HbsModelPurpose[] }
  | { capability: 'predictionV1'; access: 'read' | 'read-write' }
  | { capability: 'modalityV1'; access: 'read-write'; modalities: readonly HbsPluginModalityKind[] }
  | { capability: 'agentRuntimeV1'; access: 'read-write'; scope: 'extension' }
  | { capability: 'runtimePreviewV1'; access: 'read-write' }
  | { capability: 'viewportSnapshotV1'; access: 'read-write' }
  | { capability: 'connectionsV1'; access: 'read' | 'read-write'; providers?: readonly import('@hongbaoshu/frontend-api/plugin').HbsConnectionProvider[] }
  | { capability: 'actionProposalsV1'; access: 'read-write' }
  | { capability: 'businessCapabilitiesV1'; access: 'read' | 'read-write' }
  | { capability: 'backgroundTasksV1'; access: 'read' | 'read-write' }
  | { capability: 'automationsV1'; access: 'read' | 'read-write' }
  | { capability: 'assistantHubV1'; access: 'read' | 'read-write'; scope: 'workbench' }
  | { capability: 'browserV1' | 'terminalV1'; access: 'read' | 'read-write'; scope?: 'workspace' | 'workbench' }
  | { capability: 'workspaceSlotsV1'; access: 'read' | 'read-write'; scope?: 'workbench' }
  | { capability: 'conversationDraftsV1'; access: 'attach-references'; scope?: 'workbench' }
  | { capability: 'uiEnvironmentV1'; access: 'read' }
  | { capability: 'uiInteractionsV1'; access: 'request' }
  | { capability: 'workbenchV1'; access: 'self' }) & { optional?: boolean }>
export interface ExtensionAppCapabilities {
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
  readonly contextPolicyV1?: 'read' | 'read-write'
  readonly documentsV1?: 'read' | 'read-write'
  readonly fileLeasesV1?: 'read' | 'read-write'
  readonly mediaPreviewV1?: 'read' | 'read-write'
  readonly shellCustomizationV1?: 'read' | 'read-write'
  readonly workspaceSlotsV1?: 'read' | 'read-write'
  readonly conversationDraftsV1?: 'attach-references'
  readonly uiEnvironmentV1?: 'read'
  readonly uiInteractionsV1?: 'request'
  readonly workbenchV1?: 'self'
}

export type ExtensionWorkbenchCapability = 'assistantHubV1' | 'browserV1' | 'terminalV1' | 'gitReviewV1'
/** Target selected by the trusted workbench and resolved by Main, never by package messages. */
export interface ExtensionWorkbenchContext {
  readonly sessionId: string | null
  readonly workspaceId: string | null
  readonly workspacePath: string | null
}

export interface ExtensionControlContribution {
  readonly id: string
  readonly label: string
  readonly placement: 'composer-model-controls'
  readonly capability: 'contextPolicyV1'
}

import type { ControlOverlayThemeSpec } from '../computer-use/controlOverlayTheme'

export type ExtensionControlOverlayContribution = ControlOverlayThemeSpec
export type ExtensionDocContribution = HbsPluginDoc
export type ExtensionLanguagePackContribution = HbsPluginLanguagePack
export type ExtensionLanguagePackFallbackLocale = HbsPluginFallbackLocale

export interface ExtensionLoadedLanguagePack {
  readonly extensionId: string
  readonly packageId: string
  readonly packId: string
  readonly label: string
  readonly fallbackLocale: ExtensionLanguagePackFallbackLocale
  readonly messages: Readonly<Record<string, string>>
  readonly sourceOverrides: Readonly<Record<string, string>>
  readonly pluginMessages: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export interface ExtensionThemeContribution {
  readonly id: string
  readonly label: string
  readonly baseTheme?: 'light' | 'dark' | 'paper' | 'eink'
  /** CSS custom-property values; consumers set individual properties, never CSS text. */
  readonly tokens: Readonly<Record<string, string>>
}

export type ExtensionSidebarSide = 'left' | 'right'
export type ExtensionDockSide = 'right' | 'bottom'

export interface ExtensionStyleContribution {
  readonly id: string
  readonly label?: string
  readonly description?: string
  /** Package-relative .css file path within the installed bundle. */
  readonly path: string
  /** Optional boolean setting id from contributes.settings that gates this stylesheet. */
  readonly enabledBySetting?: string
}

export interface ExtensionShellLayoutContribution {
  readonly sidebarSide?: ExtensionSidebarSide
  readonly dockSide?: ExtensionDockSide
}

export interface ExtensionShellCustomizationState {
  readonly css: string
  readonly sidebarSide: ExtensionSidebarSide | null
  readonly dockSide: ExtensionDockSide | null
  readonly strippedImports: number
  readonly updatedAt: string | null
}

export interface ExtensionShellCustomizationPatch {
  readonly css?: string | null
  readonly sidebarSide?: ExtensionSidebarSide | null
  readonly dockSide?: ExtensionDockSide | null
}

export interface ExtensionContributions {
  readonly surfaceSlots?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginSurfaceSlot[]
  readonly surfaceViews?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginSurfaceView[]
  readonly settingsPage?: 'assistantHubV1'
  readonly capabilityProviders?: readonly import('@hongbaoshu/frontend-api/plugin').HbsCapabilityProvider[]
  readonly consumesCapabilities?: readonly import('@hongbaoshu/frontend-api/plugin').HbsCapabilityRequirement[]
  readonly backgroundTasks?: readonly import('@hongbaoshu/frontend-api/plugin').HbsBackgroundTask[]
  readonly inferenceEngines?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginInferenceEngine[]
  readonly modalityProviders?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginModalityProvider[]
  readonly assistantExtensions?: import('@hongbaoshu/frontend-api/plugin').HbsAssistantExtensions
  /** Declarative tools backed by public Host domain capabilities; never executable Main modules. */
  readonly tools?: readonly ExtensionToolContribution[]
  /** Retained legacy metadata only. New installation and Main execution are unsupported. */
  readonly hostRuntime?: {
    readonly api: 'hbs.browser-control.v1'
    readonly entry: string
    readonly tool: string
    readonly mcp: string
  }
  readonly actions: readonly ExtensionActionContribution[]
  readonly slashCommands?: readonly ExtensionSlashCommandContribution[]
  readonly agents?: readonly ExtensionAgentContribution[]
  readonly providerAdapters?: readonly ExtensionProviderAdapterContribution[]
  readonly hooks?: readonly ExtensionHookContribution[]
  readonly regexRulePacks?: readonly RegexRulePackContribution[]
  readonly widgets?: readonly ExtensionWidgetContribution[]
  readonly settings: readonly ExtensionSettingContribution[]
  readonly apps: readonly ExtensionAppContribution[]
  readonly themes: readonly ExtensionThemeContribution[]
  readonly styles?: readonly ExtensionStyleContribution[]
  readonly shellLayout?: ExtensionShellLayoutContribution
  readonly skillSlots?: readonly SkillSlotContribution[]
  readonly agentSurfaces?: readonly import('@hongbaoshu/frontend-api/plugin').HbsAgentSurface[]
  readonly capabilityManagement?: readonly import('@hongbaoshu/frontend-api/plugin').HbsCapabilityManagement[]
  readonly workspaceSlots?: readonly WorkspaceSlotContribution[]
  readonly sessionProfiles?: readonly HbsPluginSessionProfile[]
  readonly promptModules?: readonly HbsPluginPromptModule[]
  readonly docs?: readonly ExtensionDocContribution[]
  readonly skills?: readonly ExtensionSkillContribution[]
  readonly controls?: readonly ExtensionControlContribution[]
  /** Declarative control-surface animation & shield themes for desktop/browser automation. */
  readonly controlOverlays?: readonly ExtensionControlOverlayContribution[]
  /** Declarative UI language packs contributed by the plugin. */
  readonly languagePacks?: readonly ExtensionLanguagePackContribution[]
}

export interface ExtensionToolContribution {
  readonly id: string
  readonly capability: 'browserAutomationV1' | 'browserPresentationV1' | 'desktopAutomationV1'
  readonly definition: string
  /** Local component id declared by the same package's mcp.json. */
  readonly mcpServer?: string
}

export interface ExtensionSkillContribution {
  readonly id: string
  readonly entry: string
  readonly slots?: readonly string[]
  readonly tags?: readonly string[]
  readonly displayName?: string
  readonly defaultEnabled?: boolean
}

export type ExtensionLocaleMessages = Readonly<Record<string, string>>
export type ExtensionI18nCatalog = Readonly<Record<string, ExtensionLocaleMessages>>

export type ExtensionUpdatePolicy = 'manual' | 'auto-compatible' | 'pinned'
export type ExtensionLocalChangeResolution = PluginLocalChangeResolution

export interface ExtensionRemoteUpdateCheckResult {
  readonly extensionId: string
  readonly status: 'up-to-date' | 'update-available' | 'pinned'
  readonly currentVersion: string
  readonly latestVersion: string
  readonly currentDigest?: string
  readonly latestDigest?: string
  readonly resolvedRevision?: string
  readonly localModified: boolean
  readonly breaking: boolean
  readonly permissionChanged: boolean
  readonly hostIncompatible: boolean
  readonly requiredHostVersion?: string
  readonly currentHostVersion?: string
  readonly autoApplied?: boolean
}

export interface ExtensionAutoUpdatedNotice {
  readonly extensionId: string
  readonly name: string
  readonly previousVersion: string
  readonly version: string
  readonly updatedAt: number
}

export type ExtensionRemoteUpdatePhase = 'checking' | 'preparing' | 'installing'

export interface ExtensionRemoteUpdatesSnapshot {
  readonly activeUpdates?: readonly { readonly extensionId: string; readonly phase: ExtensionRemoteUpdatePhase }[]
  readonly checking: boolean
  readonly lastCheckedAt: number | null
  readonly updates: readonly ExtensionRemoteUpdateCheckResult[]
  readonly recentAutoUpdates: readonly ExtensionAutoUpdatedNotice[]
}

/** Normalized, supported projection. Host retains the original manifest separately. */
export interface ExtensionManifestV1 {
  readonly schemaVersion: 1
  readonly id: string
  readonly name: string
  readonly version: string
  readonly minHostVersion?: string
  readonly breaking?: boolean
  readonly description?: string
  readonly icon?: string
  readonly iconDark?: string
  readonly i18n?: ExtensionI18nCatalog
  readonly contributes: ExtensionContributions
}

export interface InstalledExtension {
  /** Opaque, Host-issued installation identity; never a filesystem path. */
  readonly id: string
  readonly packageId: string
  readonly name: string
  readonly version: string
  readonly description?: string
  /** Host-issued static image URL when the package declares a valid public icon. */
  readonly iconUrl?: string
  /** Host-issued static dark-theme image URL when the package declares a valid dark icon. */
  readonly iconDarkUrl?: string
  /** Optional declarative locale catalog from `locales/<locale>.json` and/or `com.hongbaoshu.i18n`. */
  readonly i18n?: ExtensionI18nCatalog
  readonly enabled: boolean
  readonly installedAt: string
  readonly source: 'local' | 'github' | 'https'
  readonly skillOrigin?: import('../contracts/skillManagement').SkillPackageOrigin
  readonly pluginOrigin?: import('../contracts/pluginManagement').PluginPackageOrigin
  readonly sourceStatus?: 'bound' | 'unbound'
  readonly sourceDirectory?: string
  readonly managedAuthoringSource?: boolean
  readonly bundledPackage?: boolean
  readonly devAutoReload?: boolean
  readonly updatePolicy?: ExtensionUpdatePolicy
  readonly minHostVersion?: string
  readonly contributes: ExtensionContributions
  readonly settings: Readonly<Record<string, ExtensionSettingValue>>
  /** Derived from the Host installation and its user's grants. Keys are package-local command hook IDs. */
  readonly hookTrust?: Readonly<Record<string, Readonly<{ commandDigest: string; trusted: boolean }>>>
  /** Sanitized CSS content keyed by style contribution id from contributes.styles. */
  readonly resolvedStyles?: Readonly<Record<string, string>>
  /** Runtime customization persisted by this plugin via shellCustomizationV1. */
  readonly shellCustomization?: ExtensionShellCustomizationState
  /** Whether Host-owned settings or app/MCP files actually exist. */
  readonly hasData?: boolean
  /** Discovery only. Installation and UI activation do not grant tool execution. */
  readonly bundledCapabilities: Readonly<{ skills: boolean; mcp: boolean; commands?: boolean; agents?: boolean }>
  readonly manifestFormat?: 'agent-plugin' | 'hbs-v1'
  readonly contentDigest?: string
  readonly generation?: number
  readonly diagnostics?: readonly ExtensionDiagnostic[]
}

export interface ExtensionDiagnostic {
  readonly component: string
  readonly severity: 'warning' | 'error'
  readonly code: string
  readonly message: string
}

export interface ExtensionsSnapshot {
  readonly extensions: readonly InstalledExtension[]
  readonly retained?: readonly RetainedExtension[]
  /** Stored rows withheld because their installation authority could not be established. */
  readonly unavailableInstallations?: number
}

/** Retained data is not an installed package and contributes no capabilities. */
export type RetainedExtension = RetainedPackageSummary

export type ExtensionErrorCode =
  | 'not_configured'
  | 'unavailable'
  | 'invalid_manifest'
  | 'unsupported_manifest_version'
  | 'unsupported_contribution'
  | 'invalid_package_path'
  | 'already_installed'
  | 'not_found'
  | 'disabled'
  | 'invalid_setting'
  | 'invalid_app_state'
  | 'storage_incompatible'
  | 'storage_invalid'
  | 'untrusted_sender'

export type ExtensionResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: ExtensionErrorCode; message: string }> }>

export type ExtensionInstallResult = ExtensionResult<
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'installed'; extension: InstalledExtension }>
>

export type ExtensionUpdateResult = ExtensionResult<
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'updated'; extension: InstalledExtension }>
>

export type ExtensionSourceAssociationResult = ExtensionResult<
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'associated'; snapshot: ExtensionsSnapshot }>
>

export interface ExtensionAppDocument {
  readonly uiModules?: readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginUiModule[]
  readonly closeHandshake?: boolean
  readonly bundledSecretary?: boolean
  readonly extensionId: string
  readonly packageId?: string
  readonly appId: string
  readonly title: string
  /** Host-issued URL; sandbox allows scripts/local form events, without same-origin. Host CSP blocks form navigation. */
  readonly url: string
  /** Prepared source for diagnostics; use url so Host can bind frame navigations. */
  readonly srcDoc: string
  readonly capabilities?: ExtensionAppCapabilities
  readonly contextSessionId?: string
  readonly workspaceId?: string
  readonly workspaceName?: string
  readonly workbenchContext?: ExtensionWorkbenchContext
  readonly workbenchResourceScopes?: Readonly<Partial<Record<ExtensionWorkbenchCapability, 'workspace' | 'workbench'>>>
}

export interface ExtensionAppState {
  readonly state: Readonly<Record<string, ExtensionJsonValue>>
  readonly updatedAt: string | null
}

/** Only the pinned application frame may change trust for the exact command and installation revision shown. */
export interface ExtensionHookTrustRequest {
  readonly extensionId: string
  readonly generation: number
  readonly hookId: string
  readonly commandDigest: string
  readonly trusted: boolean
}

export type ChromeDevtoolsMcpMode = 'autoConnect' | 'isolated' | 'browserUrl'
export type ChromeDevtoolsMcpConnectionState =
  | 'disabled'
  | 'target_missing'
  | 'target_ready'
  | 'connected'
  | 'error'
export interface ChromeDevtoolsMcpConnectionInfo {
  readonly state: ChromeDevtoolsMcpConnectionState
  readonly verified: boolean
  readonly summary: string
  readonly detail?: string
  readonly checkedAt?: string
  readonly targetPort?: number
  readonly browserVersion?: string
  readonly pageCount?: number
}
export type ChromeDevtoolsMcpRequest =
  | Readonly<{ action: 'status' }>
  | Readonly<{ action: 'configure'; mode: ChromeDevtoolsMcpMode; browserUrl?: string; enabled?: boolean }>
  | Readonly<{ action: 'test' }>
export interface ChromeDevtoolsMcpStatus {
  readonly installed: boolean
  readonly enabled: boolean
  readonly installationId?: string
  readonly serverId?: string
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly connection?: ChromeDevtoolsMcpConnectionInfo
}

export type SecretarySettingsSnapshot = Pick<import('@hongbaoshu/frontend-api/plugin').HbsAssistantHubSnapshot,
  'profile' | 'models' | 'defaultModel' | 'voices' | 'browser' | 'desktop' | 'tray' | 'toolGroups' | 'chiefTools' | 'workspaces' | 'resolvedDefaultWorkspacePath'>
  & Partial<Pick<import('@hongbaoshu/frontend-api/plugin').HbsAssistantHubSnapshot, 'autostart' | 'dreamPrompt' | 'defaultDreamPrompt'>>
  & { tones?: Record<import('../secretary/secretaryCall').SecretaryToneSlot,import('../secretary/secretaryCall').SecretaryTone> }
export type SecretarySettingsIntent = { action: 'settings'; request?: Extract<import('@hongbaoshu/frontend-api/plugin').HbsAssistantHubRequest, { method: 'updateProfile' | 'setDevice' }> | { method:'uploadTone';input:{slot:import('../secretary/secretaryCall').SecretaryToneSlot} } }
export type SecretaryHostEvent = {type:'desktop-action';id:string;action:import('../secretary/secretaryDesktopCall').SecretaryDesktopAction} | {type:'busy-tone'} | { type: 'settings' } | { type: 'call'; call: import('../secretary/secretaryCall').SecretaryCall } | { type: 'report'; sessionId: string }
export interface SecretarySharePreview {
  name:string
  items:string[]
  fingerprint:string
  matters:{id:string;version:number;title:string;next:string}[]
}
export interface ExtensionsApi {
  secretaryIntent(input:{action:'share';sessionId:string;messageId:string;mode:'preview'|'create'|'associate'|'remind';fingerprint?:string;requestId?:string;body?:string;title?:string;id?:string;version?:number;at?:string}):Promise<ExtensionResult<SecretarySharePreview>>
  onSecretaryEvent(listener: (event: SecretaryHostEvent) => void): () => void
  secretaryIntent(input: SecretarySettingsIntent): Promise<ExtensionResult<SecretarySettingsSnapshot>>
  secretaryIntent(input: {action:'desktop-call';id:string; patch:Partial<import('../secretary/secretaryDesktopCall').SecretaryDesktopCall> | null}): Promise<ExtensionResult<unknown>>
  secretaryIntent(input: { action: 'activate' | 'accept' | 'decline' | 'release' | 'current-call'; id?: string }): Promise<ExtensionResult<unknown>>
  onBackgroundTasksChanged?(listener: () => void): () => void
  extensionsBusinessCapabilities?(input: Record<string, unknown>): Promise<ExtensionResult<import('./businessCapabilities').CapabilityView>>
  extensionsPersonalAutomation?(input: import('../commands/personalAutomation').PersonalAutomationCommand): Promise<ExtensionResult<import('../commands/personalAutomation').PersonalAutomationInfo>>
  extensionsBackgroundTasks?(input: import('./backgroundTasks').BackgroundCommand): Promise<ExtensionResult<import('./backgroundTasks').BackgroundTaskInfo[]>>
  extensionsList(): Promise<ExtensionResult<ExtensionsSnapshot>>
  extensionsInstallFromPicker(): Promise<ExtensionInstallResult>
  extensionsInstallFromDroppedFile?(file: File): Promise<ExtensionInstallResult>
  extensionsInstallFromSource(
    source: Exclude<PluginPackageSource, { kind: 'local' }>,
    options?: Readonly<{ plugin?: string; catalogId?: string }>,
  ): Promise<ExtensionResult<PluginManagementResult>>
  extensionsInstallCatalogMcp?(catalogId: string): Promise<ExtensionResult<PluginManagementResult>>
  extensionsConfigureChromeDevtoolsMcp?(input: ChromeDevtoolsMcpRequest): Promise<ExtensionResult<ChromeDevtoolsMcpStatus>>
  extensionsUpdateFromSource?(input: Readonly<{ extensionId: string; ref?: string; localChanges?: ExtensionLocalChangeResolution }>): Promise<ExtensionResult<PluginManagementResult>>
  extensionsCheckRemoteUpdate?(input: Readonly<{ extensionId: string; ref?: string; allowAutoApply?: boolean }>): Promise<ExtensionResult<ExtensionRemoteUpdateCheckResult>>
  extensionsSetUpdatePreferences?(input: Readonly<{ extensionId: string; updatePolicy?: ExtensionUpdatePolicy; devAutoReload?: boolean }>): Promise<ExtensionResult<InstalledExtension>>
  extensionsMarketplaceRead?(): Promise<ExtensionResult<import('./pluginMarketplaceCatalogSchema').PluginMarketplaceCatalogSnapshot>>
  extensionsMarketplacePreferences?(input?: import('./pluginDiscovery').PluginDiscoveryPreferences): Promise<ExtensionResult<import('./pluginDiscovery').PluginDiscoveryPreferences>>
  extensionsMarketplaceBind?(input: { scope: import('./pluginInstallScope').PluginInstallScope; serverIds: readonly string[]; remove?: boolean }): Promise<ExtensionResult<void>>
  extensionsMarketplaceRepair?(input: import('./marketplaceRepairs').MarketplaceRepairRequest): Promise<ExtensionResult<import('./marketplaceRepairs').MarketplaceRepairResult>>
  extensionsMarketplaceRefresh?(): Promise<ExtensionResult<import('./pluginMarketplaceCatalogSchema').PluginMarketplaceCatalogSnapshot>>
  onExtensionsMarketplaceChanged?(listener: (snapshot: import('./pluginMarketplaceCatalogSchema').PluginMarketplaceCatalogSnapshot) => void): () => void
  extensionsRemoteUpdatesRead?(): Promise<ExtensionResult<ExtensionRemoteUpdatesSnapshot>>
  extensionsRemoteUpdatesCheckAll?(): Promise<ExtensionResult<ExtensionRemoteUpdatesSnapshot>>
  onExtensionsRemoteUpdatesChanged?(listener: (snapshot: ExtensionRemoteUpdatesSnapshot) => void): () => void
  extensionsUpdateFromPicker(input: Readonly<{ extensionId: string }>): Promise<ExtensionUpdateResult>
  extensionsAssociateSourceFromPicker(input: Readonly<{ extensionId: string }>): Promise<ExtensionSourceAssociationResult>
  extensionsOpenSourceDirectory(input: Readonly<{ extensionId: string }>): Promise<ExtensionResult<Readonly<{ path: string }>>>
  extensionsSetEnabled(input: Readonly<{ extensionId: string; enabled: boolean }>): Promise<ExtensionResult<InstalledExtension>>
  extensionsUninstall(input: Readonly<{ extensionId: string; keepData?: boolean }>): Promise<ExtensionResult<ExtensionsSnapshot>>
  extensionsClearData(input: Readonly<{ extensionId: string }>): Promise<ExtensionResult<ExtensionsSnapshot>>
  extensionsReadAppDocument(input: Readonly<{ extensionId: string; appId: string; instanceId?: string; popoverSafeModeShortcut?: string; contextBindingId?: string; documentsBindingId?: string; workbenchTarget?: { sessionId?: string | null; workspaceId?: string | null } }>): Promise<ExtensionResult<ExtensionAppDocument>>
  onExtensionsPopoverSafeMode?(listener: (documentUrl: string) => void): () => void
  extensionsGrantDroppedFileLeases?(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; files: readonly File[] }>): Promise<ExtensionResult<readonly import('@hongbaoshu/frontend-api/plugin').HbsPluginFileLease[]>>
  extensionsAdvancedRequest(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; request: unknown; environment?: unknown }>): Promise<ExtensionResult<unknown>>
  extensionsWorkbenchRequest(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; capability: ExtensionWorkbenchCapability; request: unknown }>): Promise<ExtensionResult<unknown>>
  onExtensionsWorkbenchChanged(listener: (event: { documentUrl: string; capability: ExtensionWorkbenchCapability | 'actionProposalsV1' | 'pluginServiceV1' | 'agentRuntimeV1' | 'modalityV1' | 'predictionV1'; value: unknown }) => void): () => void
  extensionsDocumentsRequest(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; request: unknown; selection?: DocumentsModelSelection }>): Promise<HbsDocumentsResult<HbsDocumentsResponse>>
  onExtensionsPrepareClose(listener: (event: { requestId: string; documentUrl: string; cancelled?: boolean }) => void): () => void
  onExtensionsNotice(listener: (event: { message: string; type: 'info' | 'error' }) => void): () => void
  extensionsFinishClose(input: { requestId: string; pending?: unknown; settled?: boolean }): Promise<void>
  extensionsCloseAppDocument(input: Readonly<{ extensionId: string; appId: string; documentUrl: string }>): Promise<void>
  extensionsReadContextPolicy(input: Readonly<{ extensionId: string; appId: string; documentUrl: string }>): Promise<ContextPolicyResult<ContextPolicySnapshot>>
  /** Host narrows the untrusted frame change; the document determines its only target. */
  extensionsUpdateContextPolicy(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; change: unknown }>): Promise<ContextPolicyResult<ContextPolicySnapshot>>
  extensionsUpdateSetting(input: Readonly<{ extensionId: string; settingId: string; value: ExtensionSettingValue }>): Promise<ExtensionResult<InstalledExtension>>
  extensionsSetHookTrust(input: ExtensionHookTrustRequest): Promise<ExtensionResult<InstalledExtension>>
  extensionsReadDoc?(input: Readonly<{ extensionId: string; docId?: string; locale?: string }>): Promise<ExtensionResult<{ title: string; content: string; path: string } | null>>
  extensionsReadAppState(input: Readonly<{ extensionId: string; appId: string; documentUrl?: string }>): Promise<ExtensionResult<ExtensionAppState>>
  /** Replaces only this app's own state; Host validates the unknown IPC value as JSON. */
  extensionsWriteAppState(input: Readonly<{ extensionId: string; appId: string; state: unknown; documentUrl?: string }>): Promise<ExtensionResult<ExtensionAppState>>
  onExtensionsAppStateChanged?(listener: (event: { extensionId: string; appId: string; state: ExtensionAppState }) => void): () => void
  extensionsReadShellCustomization?(input: Readonly<{ extensionId: string; appId: string; documentUrl: string }>): Promise<ExtensionResult<ExtensionShellCustomizationState>>
  extensionsUpdateShellCustomization?(input: Readonly<{ extensionId: string; appId: string; documentUrl: string; patch: unknown }>): Promise<ExtensionResult<ExtensionShellCustomizationState>>
  onExtensionsShellCustomizationChanged?(listener: (event: { extensionId: string; state: ExtensionShellCustomizationState }) => void): () => void
  extensionsReadLanguagePack?(input: Readonly<{ extensionId: string; packId: string }>): Promise<ExtensionResult<ExtensionLoadedLanguagePack>>
  onExtensionsChanged(listener: (snapshot: ExtensionsSnapshot) => void): () => void
}
