// SPDX-License-Identifier: MPL-2.0
import { readGenerationParameters } from '@shared/contracts/generationParameters'
import { workspacePlatform } from '../host/platform-composition'
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import {
  applyOrchestratorSettingsUpdate,
  normalizeOrchestratorSettings,
  type OrchestratorSettings,
} from '@shared/agents/orchestratorSettings'
import type { ModalitySettingsSnapshotDto } from '@shared/contracts/modalityRouting'
import {
  normalizePersistedImageGenerationSettings,
  normalizePersistedVoiceSettings,
  prepareModalitySettingsUpdate,
  toModalitySettingsSnapshotDto,
  type PersistedModalitySettings,
} from './modality-settings'
import { createRuntimeWebSearchProviderRegistry } from '../tools/web-search/runtime-web-search-provider'
import { normalizeHbsExecPolicyHostExecutables, type HbsExecPolicyHostExecutables } from '../tools/permissions/exec-policy-host-executables'
/**
 * 配置持久化 — 读写应用配置到本地 JSON 文件
 *
 * 存储位置：Electron Main 验证后的 userData/.config/settings.json
 * 这是 HongBaoShu 当前的本地 Profile 载体。
 * 包含：API Key、模型选择、Provider 配置、工作区等。
 * 当前没有 Cloud Account 依赖，也不要求登录后才能使用。
 */

import type { AgentHookConfiguration } from '@shared/agents/agentHooks'
import { preserveModelTuningFields } from '@shared/prompts/modelTuning'
import { AsyncLocalStorage } from 'node:async_hooks'
import { defaultAgentProfiles, normalizeAgentProfiles, retainPresetPromptChoices, type AgentProfile } from '@shared/agents/agentProfiles'
import type { PersistedUserProfile } from '@shared/agents/userProfile'
import {
  DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  normalizeInstructionPredictionSettings,
  patchInstructionPredictionSettings,
  type InstructionPredictionSettings,
  type InstructionPredictionSettingsPatch,
} from '@shared/agents/instructionPrediction'
import {
  APPEARANCE_DEFAULTS,
  DEFAULT_LOCAL_PROFILE_NAME,
  isLocalAvatarDataUrl,
  isProfileEmail,
  normalizeAppearanceClampedInt,
  normalizeAppearanceComposerAttachmentLayout,
  normalizeAppearanceDiffMarkers,
  normalizeAppearanceFontFamily,
  normalizeAppearanceFontStyle,
  normalizeAppearanceReducedMotion,
  type AppearanceBootstrap,
  type AppearanceModeThemeProfile,
  type AppearanceModeThemes,
  type ProductAccountBootstrap,
  type ProductBootstrapState,
  type ProductBootstrapUpdate,
  type ResolvedThemePreset,
  type ThemePreset,
  type WindowBehaviorBootstrap,
} from '@shared/app/productBootstrap'
import { normalizeAppearanceColorOverrides } from '@shared/settings/appearanceColorOverrides'
import {
  normalizeHbsShellEnvironmentPolicy,
  type HbsShellEnvironmentPolicy,
} from '@shared/commands/shellEnvironmentPolicy'
import {
  HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE,
  type HbsFullAccessConfirmationGrant,
} from '@shared/permissions/permissionConfirmation'
import type {
  HbsApprovalPolicy,
  HbsPermissionProfileId,
} from '@shared/permissions/permissionProfiles'
import {
  HBS_PERMISSION_MODE_DEFINITIONS,
  normalizeHbsNewSessionPermissionModeId,
  type HbsApprovalReviewer,
  type HbsNewSessionPermissionModeId,
} from '@shared/permissions/permissionProfiles'
import type { HbsPermissionRequestHookGroup } from '@shared/permissions/permissionRequestHooks'
import type {
  ArchiveSettingsDto,
  ArchiveSettingsUpdatePayload,
  TrashSettingsDto,
  TrashSettingsUpdatePayload,
  WebSearchConnectionTestCategory,
  WebSearchConnectionTestDto,
  WebSearchProviderId,
  WebSearchProviderSettingsDto,
  WebSearchProviderStatus,
  WebSearchSettingsDto,
  WebSearchSettingsUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import { isLocalePreference, type LocalePreference } from '@shared/i18n/core'
import {
  normalizeRuntimeContextPolicy,
  type RuntimeContextPolicy,
} from '@shared/runtime/runtimeContextPolicy'
import { mediaCapturePreferences, type MediaCapturePreferences } from '@shared/settings/mediaCapture'
import { BUILTIN_SETTINGS, RETENTION_DAYS, windowClosePreferences } from '@shared/settings/settingsRegistry'
import {
  normalizeWebSearchExecutionPreference,
  resolveWebSearchExecutionPreference,
  WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK,
  type WebSearchExecutionPreference,
} from '@shared/tools/toolExecutionPlan'
import type {
  LocalSpaceConfig,
} from '@shared/workspace/workContext'
import type {
  FileEditorPreferences,
  FileExplorerExpandedPathsMap,
  FileExplorerPinnedPathsMap,
} from '@shared/workspace/workspaceFiles'
import { existsSync, mkdirSync, promises as asyncFs, statSync, type Stats } from 'fs'
import path from 'path'
import { resolveAppStorageBaseDir, resolveAppStorageBaseDirAsync } from '../persistence/app-storage-paths'
import { resolveOwnerOnlySecretStorePath } from '../persistence/owner-only-secret-store'
import {
  runInternalRuntimeWebSearch,
  type RuntimeWebSearchExecutorResult,
} from '../tools/web-search/runtime-web-search-executor'
import type {
  RuntimeWebSearchProviderRegistry,
} from '../tools/web-search/runtime-web-search-provider'
import {
  createDefaultRuntimeWebSearchProviderConfigRegistry,
  evaluateRuntimeWebSearchProviderConfig,
  type RuntimeWebSearchProviderConfig,
  type RuntimeWebSearchKnownProviderId
} from '../tools/web-search/runtime-web-search-provider-config'
import {
  createDefaultRuntimeWebSearchProviderSettings,
  projectRuntimeWebSearchProviderSettings,
  resolveRuntimeWebSearchProviderSettings,
  type RuntimeWebSearchProviderSettings,
} from '../tools/web-search/runtime-web-search-provider-settings'
import {
  parseRuntimeWebSearchSecretRef,
  type RuntimeWebSearchSecretLookupDecision,
} from '../tools/web-search/runtime-web-search-secret-store'
import { resolveProfileAssetRoot } from '../workspace/local-space/local-space'
import {
  ConfigStorePersistenceError,
  configStoreReadError,
  readConfigDocument as readStoredConfigDocument,
  replaceConfigDocumentAtomically,
  writeConfigDocumentAtomically,
  writeConfigDocumentIfUnchanged,
  type ConfigDocumentReadResult,
} from './config-file-persistence'
import { readPermissionConfigStorage, writePermissionConfigStorage } from './permission-config-storage'
import { migratePersonaPromptModules, preserveAgentProfileFutureFields } from './persona-prompt-module-migration'
import { BUILTIN_AGENT_DEFAULTS_VERSION, migrateBuiltinAgentDefaults } from './builtin-agent-defaults-migration'
import { isUnreadableProviderRouteEndpoint, type ProviderRouteEndpoint } from '@shared/providers/providerDefaults'
import type { ApiProviderConfig } from './provider-api-key-config'
import { retainUnrecognizedCacheSettings } from './provider-prompt-cache'
import { loadProviderApiKeySecretStore, type ProviderApiKeySecretStoreSnapshot } from '../providers/auth/provider-auth-store'
import {
  getProviderApiKeyEntries,
  loadAndMigrateProviderApiKeySecrets,
  migrateConfigLegacyProviderOAuth,
  normalizeAndHydrateProviderConfigs,
  prepareProviderApiKeySecretPersistence,
  projectProviderConfigsForPersistence,
  stripProviderApiKeySecretsFromRawDocument,
} from './provider-api-key-config'
import { SCOPED_PERMISSION_DEFAULT_KEYS, type ScopedPermissionDefaults } from './scoped-permission-defaults'
import {
  findConfigWebSearchSecret as findWebSearchSecret,
  loadAndMigrateConfigWebSearchSecrets,
  readConfigWebSearchCredentialPresence,
  prepareConfigWebSearchSecretPersistence,
  stripWebSearchSecretsFromRawDocument,
  configWebSearchApiKeyRef as webSearchApiKeyRef,
  type ConfigWebSearchSecretMutation,
} from './web-search-secret-persistence'

export {
  ConfigStorePersistenceError,
  type ConfigStorePersistenceFailureReason
} from './config-file-persistence'
export {
  getActiveProviderApiKeyEntry,
  getProviderApiKeyEntries,
  providerHasApiKey,
  type ApiKeyRotationMode,
  type ApiProviderConfig,
  type ProviderApiKeyEntry,
  type ResolvedProviderApiKeyEntry
} from './provider-api-key-config'

interface PersistedWebSearchProviderConfig {
  providerId: WebSearchProviderId
  status?: WebSearchProviderStatus
  /** Read projection only. The original row remains in settings. */
  configurationIssue?: string
  endpoint?: string
  region?: string
  maxResults?: number
  audit?: {
    logProviderId?: boolean
    logResultCount?: boolean
    logQueryText?: boolean
  }
}

interface PersistedWebSearchSettings {
  activeProviderId?: WebSearchProviderId
  /** Preserve an unknown stored identity until the user explicitly changes it. */
  preserveUnrecognizedActiveProvider?: true
  providerConfigs?: PersistedWebSearchProviderConfig[]
  /**
   * 联网搜索由谁执行。旧文档没有这个字段时按当时的有效绑定迁移：
   * 已启用自备服务的保留原路由（host），其余用新默认值（auto）。
   * 本版本不认识的值原样保留（可能来自更新的版本或手工编辑），运行时经
   * resolveWebSearchExecutionPreference 按 host 处理，不会被改写成允许托管搜索的值。
   */
  execution?: unknown
}

/**
 * Stable MCP approvals keyed by their resolved user/project config layer plus
 * server identity. Legacy user-level server keys remain readable for migration.
 */
export type HbsMcpToolApprovalStore = Readonly<Record<string, readonly string[]>>

export interface HbsSandboxLocalSettings {
  readonly allowLoginShell?: boolean
  readonly windowsSandbox?: 'elevated' | 'unelevated'
  readonly sandboxPrivateDesktop?: boolean
  readonly shellEnvironmentPolicy?: Readonly<HbsShellEnvironmentPolicy>
}

/** 持久化配置结构（本地 Profile） */
export interface AppConfig extends PersistedModalitySettings {
  /** Retained development data only. Obsolete policies are diagnosed, never executed or silently erased. */
  mcpProtocolPolicies?: unknown
  /** Host-only per-connection tool request timeouts, separate from package definitions. */
  mcpToolTimeoutOverrides?: unknown
  /** Versioned named workspaces; the directory registry remains Main-owned. */
  workspaceCollections?: unknown
  capabilityRules?: unknown
  capabilityScopes?: unknown
  capabilitySurfaceScopes?: unknown
  /** Versioned presentation settings owned by the notification service. */
  workbenchNotifications?: unknown
  terminalDefaultShell?: string
  /** 当前选择的 Provider 模式 */
  activeMode: 'api' | 'cli'

  /** API 配置（可以有多个 Provider） */
  providers: Record<string, ApiProviderConfig>
  /** Host read projection only. Never included in the persisted settings fields. */
  providerApiKeyStoreUnavailable?: true

  /** CLI 配置 */
  cli?: {
    model?: string
    modelAllowlist?: Record<string, string[]>
  }

  /** 工作区列表 */
  workspaces?: Array<{
    id: string
    name: string
    path: string
    branch: string
    kind?: 'main' | 'worktree'
    basePath?: string
    baseWorkspaceId?: string | null
    sessionId?: string | null
  }>

  /** 上次打开的会话 */
  lastSessionId?: string | null

  /** Agent Profile 配置 */
  agentProfiles?: AgentProfile[]
  /** Decoded by the subagent owner; unknown versions remain intact. */
  subagentProfiles?: unknown
  /** Global two-model Orchestrator + Executor defaults. */
  orchestratorSettings?: OrchestratorSettings
  /** One-time stock preset upgrade; unknown future versions are retained. */
  agentDefaultsVersion?: unknown

  /** 语言偏好 */
  localePreference?: LocalePreference

  /** 产品账号/本地 Profile 预埋 */
  account?: ProductAccountBootstrap

  /** 外观与主题偏好 */
  appearance?: AppearanceBootstrap

  /** 窗口与后台驻留行为预埋 */
  windowBehavior?: WindowBehaviorBootstrap

  /** 应用自动更新偏好 */
  pluginDiscovery?: unknown
  pluginSurfaceBindings?: unknown
  pluginRepairPermissions?: unknown
  appUpdates?: {
    allowPrerelease?: boolean
  }

  /** 文件打开偏好 */
  fileEditorPreferences?: FileEditorPreferences

  /** Per canonical project directory; memory text remains in the project file. */
  projectMemoryPreferences?: import('@shared/workspace/projectMemory').ProjectMemoryPreferences

  /** 文件树展开状态 */
  fileExplorerExpandedPaths?: FileExplorerExpandedPathsMap

  /** 文件树置顶文件 */
  fileExplorerPinnedPaths?: FileExplorerPinnedPathsMap

  /** Plan 独立项目路径 */
  planProjectPath?: string | null

  /** Plan 项目路径历史 */
  planProjectPathHistory?: string[]

  /** 全局回收站偏好 */
  trashSettings?: TrashSettingsUpdatePayload

  /** Session archive preferences */
  mediaCapture?: MediaCapturePreferences
  archiveSettings?: ArchiveSettingsUpdatePayload

  /** Local user data and default workspace roots */
  localSpace?: LocalSpaceConfig

  /** Host-owned Web Search provider settings. Raw keys are stored separately. */
  webSearchSettings?: PersistedWebSearchSettings

  /** Host-owned source inclusion, priority, and per-source budget policy. */
  runtimeContextPolicy?: RuntimeContextPolicy

  regexRules?: Record<string, unknown>
  modelTuning?: unknown
  /** User-authored identity and reply preferences, shared by every Persona. */
  userProfile?: PersistedUserProfile
  /** Host-owned instruction prediction & input style profile settings. */
  auxiliaryRouting?: unknown
  commandLayout?: import('@shared/commands/commandLayout').CommandLayout
  instructionPrediction?: InstructionPredictionSettings
  agentHooks?: AgentHookConfiguration
  workspacePermissionDefaults?: Record<string, ScopedPermissionDefaults & Record<string, unknown>>
  /** Versioned HBS operation approval preferences; unknown fields survive config writes. */
  permissionApprovalSettings?: unknown

  /** Legacy UI mode default for newly created sessions; profile/policy/reviewer stay independent. */
  newSessionPermissionMode?: HbsNewSessionPermissionModeId

  /** Stable default PermissionProfile, independent of approval policy/reviewer. */
  newSessionPermissionProfileId?: HbsPermissionProfileId

  /** Stable approval policy default, independent of the selected profile. */
  newSessionApprovalPolicy?: HbsApprovalPolicy

  /** Stable approval reviewer default, independent of profile and approval policy. */
  newSessionApprovalReviewer?: HbsApprovalReviewer

  /**
   * 用户在可信授权窗口里建立的完全访问免确认授权。缺字段表示没有授权：
   * 旧配置读出来就是未授权，不做任何迁移写回。
   */
  fullAccessConfirmationGrant?: HbsFullAccessConfirmationGrant

  /** Preserved retired and future feature values; not an active runtime feature surface. */
  features?: Readonly<Record<string, unknown>>

  /** Local HBS environment/Windows sandbox settings, before managed overrides. */
  sandbox?: Readonly<HbsSandboxLocalSettings>

  /** Stable MCP "allow and don't ask again" decisions, keyed by config layer and server id. */
  mcpToolApprovals?: HbsMcpToolApprovalStore

  /** Stable user-approved exec-policy prefix rules. */
  execPolicyAllowPrefixes?: readonly (readonly string[])[]

  /** Stable host_executable declarations used only for exact absolute-path rule matching. */
  execPolicyHostExecutables?: HbsExecPolicyHostExecutables

  /** Stable ordered exec-policy network rules; the last matching host wins. */
  /** Retired proxy rules, preserved verbatim and never used as execution authority. */
  execPolicyNetworkRules?: unknown

  /** User-configured stable PermissionRequest hooks. */
  permissionRequestHooks?: readonly Readonly<HbsPermissionRequestHookGroup>[]

}

const DEFAULT_ACCOUNT: ProductAccountBootstrap = {
  mode: 'local',
  authStatus: 'anonymous',
  localProfileId: 'local-default',
  localProfileName: DEFAULT_LOCAL_PROFILE_NAME,
  cloudIdentity: null,
  firstRunCompleted: false,
  loginDeferred: true,
}

const DEFAULT_WINDOW_BEHAVIOR: WindowBehaviorBootstrap = {
  ...windowClosePreferences(BUILTIN_SETTINGS['windowBehavior.closeAction'].default),
  floatingDockEnabled: BUILTIN_SETTINGS['windowBehavior.floatingDockEnabled'].default,
  hardwareAccelerationEnabled: BUILTIN_SETTINGS['windowBehavior.hardwareAccelerationEnabled'].default,
  startupSessionBehavior: BUILTIN_SETTINGS['windowBehavior.startupSessionBehavior'].default,
  closeTipShown: false,
}

const DEFAULT_APPEARANCE: AppearanceBootstrap = {
  themePreset: BUILTIN_SETTINGS['appearance.themePreset'].default,
  fontScale: BUILTIN_SETTINGS['appearance.fontScale'].default,
}

type LoadedAppConfig = AppConfig

const DEFAULT_CONFIG: LoadedAppConfig = {
  activeMode: 'cli',
  providers: {},
  agentProfiles: defaultAgentProfiles,
  modelTuning: { rules: [] },
  agentDefaultsVersion: BUILTIN_AGENT_DEFAULTS_VERSION,
  account: DEFAULT_ACCOUNT,
  appearance: DEFAULT_APPEARANCE,
  windowBehavior: DEFAULT_WINDOW_BEHAVIOR,
  localePreference: BUILTIN_SETTINGS.localePreference.default,
  terminalDefaultShell: BUILTIN_SETTINGS.terminalDefaultShell.default,
  fileEditorPreferences: {
    associations: {},
    resourceOverrides: {},
  },
  fileExplorerExpandedPaths: {},
  fileExplorerPinnedPaths: {},
  planProjectPathHistory: [],
  trashSettings: {
    trashRootPath: null,
    autoCleanupDays: null,
    fileRecoveryMaxRecords: 200,
    temporarySessionRetentionDays: 7,
    temporarySessionMaxActive: 50,
  },
  archiveSettings: {
    autoArchiveDays: BUILTIN_SETTINGS['archiveSettings.autoArchiveDays'].default,
  },
  instructionPrediction: {
    ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  },
  localSpace: {
    rootPath: null,
    defaultWorkspacePath: null,
    defaultWorkspaceHidden: false,
    profileAssetRoot: null,
    bootstrapRootPath: null,
  },
  webSearchSettings: {
    activeProviderId: 'disabled',
    providerConfigs: [],
    execution: 'auto',
  },
  runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
  features: Object.freeze({}),
  sandbox: Object.freeze({}),
  mcpToolApprovals: Object.freeze({}),
  execPolicyAllowPrefixes: Object.freeze([]),
  execPolicyHostExecutables: Object.freeze({}),
  execPolicyNetworkRules: Object.freeze([]),
  permissionRequestHooks: Object.freeze([]),
}

const APP_CONFIG_KEYS = [
  'mcpProtocolPolicies',
  'mcpToolTimeoutOverrides',
  'activeMode',
  'providers',
  'cli',
  'workspaces',
  'workspaceCollections',
  'capabilityRules',
  'capabilityScopes',
  'capabilitySurfaceScopes',
  'workbenchNotifications',
  'terminalDefaultShell',
  'lastSessionId',
  'agentProfiles',
  'subagentProfiles',
  'orchestratorSettings',
  'agentDefaultsVersion',
  'localePreference',
  'account',
  'appearance',
  'windowBehavior',
  'pluginDiscovery',
  'pluginSurfaceBindings',
  'pluginRepairPermissions',
  'appUpdates',
  'fileEditorPreferences',
  'projectMemoryPreferences',
  'fileExplorerExpandedPaths',
  'fileExplorerPinnedPaths',
  'planProjectPath',
  'planProjectPathHistory',
  'trashSettings',
  'mediaCapture',
  'archiveSettings',
  'auxiliaryRouting',
  'instructionPrediction',
  'commandLayout',
  'localSpace',
  'webSearchSettings',
  'runtimeContextPolicy',
  'regexRules',
  'modelTuning',
  'userProfile',
  'agentHooks',
  'workspacePermissionDefaults',
  'permissionApprovalSettings',
  'newSessionPermissionMode',
  'newSessionPermissionProfileId',
  'newSessionApprovalPolicy',
  'newSessionApprovalReviewer',
  'fullAccessConfirmationGrant',
  'features',
  'sandbox',
  'mcpToolApprovals',
  'execPolicyAllowPrefixes',
  'execPolicyHostExecutables',
  'execPolicyNetworkRules',
  'permissionRequestHooks',
  'imageGenerationSettings',
  'videoGenerationSettings',
  'model3dGenerationSettings',
  'audioGenerationSettings',
  'voiceSettings',
] as const satisfies readonly (keyof AppConfig)[]

function projectKnownAppConfigFields(raw: unknown): Partial<AppConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const key of APP_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) projected[key] = source[key]
  }
  return projected as Partial<AppConfig>
}

function normalizeLocalePreference(raw: unknown): LocalePreference {
  return isLocalePreference(raw) ? raw : BUILTIN_SETTINGS.localePreference.default
}

function readTerminalDefaultShell(raw: unknown): string {
  if (raw === undefined) return BUILTIN_SETTINGS.terminalDefaultShell.default
  if (typeof raw === 'string' && raw.trim() && !/[\0\r\n]/u.test(raw)) return raw
  throw new Error('terminal_default_shell_invalid: 默认 Shell 配置无法识别，原配置已保留。')
}

function projectTerminalPreference<T>(read: (raw: unknown) => T, raw: unknown): T {
  try { return read(raw) } catch { return read(undefined) }
}

function retainUnsupportedTerminalPreference<T>(read: (raw: unknown) => T, stored: unknown, value: T, replace?: boolean): unknown {
  if (replace) return value
  try { read(stored); return value } catch { return stored }
}

function normalizeHbsMcpToolApprovals(raw: unknown): HbsMcpToolApprovalStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.freeze({})
  const normalized: Record<string, readonly string[]> = {}
  for (const [serverId, tools] of Object.entries(raw as Record<string, unknown>)) {
    if (!serverId.trim() || /[\0\r\n]/u.test(serverId) || !Array.isArray(tools)) {
      continue
    }
    const unique = [...new Set(tools.flatMap((tool) => (
      typeof tool === 'string'
      && tool.trim()
      && !/[\0\r\n]/u.test(tool)
        ? [tool.trim()]
        : []
    )))].sort()
    if (unique.length > 0) normalized[serverId] = Object.freeze(unique)
  }
  return Object.freeze(normalized)
}

function normalizeHbsExecPolicyAllowPrefixes(raw: unknown): readonly (readonly string[])[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const output: (readonly string[])[] = []
  const seen = new Set<string>()
  for (const rule of raw) {
    if (!Array.isArray(rule) || rule.length === 0) continue
    if (rule.some((token) => typeof token !== 'string' || !token || /[\0\r\n]/u.test(token))) continue
    const normalized = Object.freeze([...(rule as string[])])
    const key = JSON.stringify(normalized)
    if (!seen.has(key)) {
      seen.add(key)
      output.push(normalized)
    }
  }
  return Object.freeze(output)
}

function normalizeHbsPermissionRequestHooks(raw: unknown): readonly Readonly<HbsPermissionRequestHookGroup>[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  return Object.freeze(raw.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
    const group = candidate as Record<string, unknown>
    if (group.matcher !== undefined && typeof group.matcher !== 'string') return []
    if (!Array.isArray(group.hooks)) return []
    const hooks = group.hooks.flatMap((rawHook) => {
      if (!rawHook || typeof rawHook !== 'object' || Array.isArray(rawHook)) return []
      const hook = rawHook as Record<string, unknown>
      const command = typeof hook.command === 'string' ? hook.command : ''
      if (
        hook.type !== 'command'
        || !command.trim()
        || (hook.commandWindows !== undefined && typeof hook.commandWindows !== 'string')
        || (hook.async !== undefined && typeof hook.async !== 'boolean')
        || (hook.statusMessage !== undefined && typeof hook.statusMessage !== 'string')
      ) return []
      const timeout = hook.timeout === undefined ? undefined : Number(hook.timeout)
      if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 0)) return []
      const commandWindows = typeof hook.commandWindows === 'string' ? hook.commandWindows : undefined
      return [Object.freeze({
        type: 'command' as const,
        command,
        ...(commandWindows !== undefined ? { commandWindows } : {}),
        ...(timeout !== undefined ? { timeout: Math.max(1, timeout) } : {}),
        ...(hook.async === true ? { async: true } : {}),
        ...(typeof hook.statusMessage === 'string' ? { statusMessage: hook.statusMessage } : {}),
      })]
    })
    return hooks.length > 0 ? [Object.freeze({
      ...(typeof group.matcher === 'string' && group.matcher ? { matcher: group.matcher } : {}),
      hooks: Object.freeze(hooks),
    })] : []
  }))
}

/** Preserve retired and future feature data without executing or projecting it as settings. */
function normalizePreservedFeatureSettings(raw: unknown): Readonly<Record<string, unknown>> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? Object.freeze({ ...raw as Record<string, unknown> }) : Object.freeze({})
}

/** Preserve retired and future data when unrelated settings are saved. */
function preserveFeatureFutureFields(raw: unknown, next: Readonly<Record<string, unknown>> | undefined): unknown {
  if (raw === undefined) return next
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  return { ...raw as Record<string, unknown>, ...next }
}

function normalizeOptionalHbsNewSessionPermissionMode(
  raw: unknown,
): HbsNewSessionPermissionModeId | undefined {
  return raw === 'request' || raw === 'approve_for_me' || raw === 'full_access' ? raw : undefined
}

function normalizeHbsApprovalPolicy(raw: unknown): HbsApprovalPolicy | undefined {
  return raw === 'untrusted' || raw === 'on-request' || raw === 'never' ? raw : undefined
}

function normalizeHbsApprovalReviewer(raw: unknown): HbsApprovalReviewer | undefined {
  return raw === 'user' || raw === 'reviewer' ? raw : undefined
}

/**
 * 免确认授权只认完整、可识别的记录：范围标识对不上或没有建立时间的，一律当作没有授权。
 * 缺字段是正常的旧配置状态，不触发迁移写回。
 */
function normalizeHbsFullAccessConfirmationGrant(
  raw: unknown,
): HbsFullAccessConfirmationGrant | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Partial<HbsFullAccessConfirmationGrant>
  if (value.scope !== HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE) return undefined
  if (typeof value.grantedAt !== 'string' || !Number.isFinite(Date.parse(value.grantedAt))) {
    return undefined
  }
  return Object.freeze({
    scope: HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE,
    grantedAt: value.grantedAt,
  })
}

function normalizeHbsDefaultPermissionProfileId(raw: unknown): HbsPermissionProfileId | undefined {
  if (raw === ':workspace' || raw === ':danger-full-access') return raw
  return typeof raw === 'string' && raw && !raw.startsWith(':') && !raw.includes('\0')
    ? raw as HbsPermissionProfileId
    : undefined
}

function normalizeHbsSandboxLocalSettings(raw: unknown): Readonly<HbsSandboxLocalSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.freeze({})
  const record = raw as Record<string, unknown>
  const shellEnvironmentPolicy = record.shellEnvironmentPolicy === undefined
    ? undefined
    : normalizeHbsShellEnvironmentPolicy(record.shellEnvironmentPolicy)
  return Object.freeze({
    ...(typeof record.allowLoginShell === 'boolean'
      ? { allowLoginShell: record.allowLoginShell }
      : {}),
    ...(record.windowsSandbox === 'elevated' || record.windowsSandbox === 'unelevated'
      ? { windowsSandbox: record.windowsSandbox }
      : {}),
    ...(typeof record.sandboxPrivateDesktop === 'boolean'
      ? { sandboxPrivateDesktop: record.sandboxPrivateDesktop }
      : {}),
    ...(shellEnvironmentPolicy?.status === 'normalized'
      ? { shellEnvironmentPolicy: shellEnvironmentPolicy.policy }
      : {}),
  })
}

function normalizeThemePreset(raw: unknown): ThemePreset {
  if (raw === 'system' || raw === 'dark' || raw === 'paper' || raw === 'eink') {
    return raw
  }
  if (raw === 'comfort' || raw === 'sepia' || raw === 'jade' || raw === 'amber') {
    return 'paper'
  }
  if (raw === 'rose') {
    return 'dark'
  }
  return BUILTIN_SETTINGS['appearance.themePreset'].default
}

function normalizeModeThemeProfile(
  raw: unknown,
  fallbackPreset: ResolvedThemePreset,
): AppearanceModeThemeProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const themePreset: ResolvedThemePreset | undefined = (
    value.themePreset === 'light'
    || value.themePreset === 'dark'
    || value.themePreset === 'paper'
    || value.themePreset === 'eink'
  )
    ? value.themePreset
    : undefined
  const extensionTheme = value.extensionTheme === undefined
    ? undefined
    : normalizeExtensionThemeSelection(value.extensionTheme)
  const uiFontFamily = normalizeAppearanceFontFamily(value.uiFontFamily)
  if (themePreset === undefined && extensionTheme === undefined && !uiFontFamily) {
    return undefined
  }
  return {
    ...(themePreset ? { themePreset } : fallbackPreset ? {} : {}),
    ...(extensionTheme !== undefined ? { extensionTheme } : {}),
    ...(uiFontFamily ? { uiFontFamily } : {}),
  }
}

function normalizeAppearanceModeThemes(raw: unknown): AppearanceModeThemes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const light = normalizeModeThemeProfile(value.light, 'light')
  const dark = normalizeModeThemeProfile(value.dark, 'dark')
  if (!light && !dark) return undefined
  return {
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
  }
}

function normalizeAppearance(raw: unknown): AppearanceBootstrap {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {}
  const {
    colors: rawColors,
    uiFontFamily: rawUiFontFamily,
    uiFontSize: rawUiFontSize,
    uiFontStyle: rawUiFontStyle,
    contentFontFamily: rawContentFontFamily,
    contentFontSize: rawContentFontSize,
    contentFontStyle: rawContentFontStyle,
    codeFontFamily: rawCodeFontFamily,
    codeFontSize: rawCodeFontSize,
    codeFontStyle: rawCodeFontStyle,
    reducedMotion: rawReducedMotion,
    separateModeThemes: rawSeparateModeThemes,
    modeThemes: rawModeThemes,
    translucentSidebar: rawTranslucentSidebar,
    contrast: rawContrast,
    smartPunctuation: rawSmartPunctuation,
    fullWidthPage: rawFullWidthPage,
    diffMarkers: rawDiffMarkers,
    composerAttachmentLayout: rawComposerAttachmentLayout,
    pasteLongTextAsAttachment: rawPasteLongTextAsAttachment,
    showTurnEditedFilesSummary: rawShowTurnEditedFilesSummary,
    pointerCursor: rawPointerCursor,
    customizationSafeMode: rawCustomizationSafeMode,
    ...rest
  } = value
  const fontScale = normalizeAppearanceClampedInt(
    value.fontScale,
    DEFAULT_APPEARANCE.fontScale,
    BUILTIN_SETTINGS['appearance.fontScale'].min,
    BUILTIN_SETTINGS['appearance.fontScale'].max,
  )
  const colors = normalizeAppearanceColorOverrides(rawColors)
  const uiFontFamily = normalizeAppearanceFontFamily(rawUiFontFamily)
  const contentFontFamily = normalizeAppearanceFontFamily(rawContentFontFamily)
  const codeFontFamily = normalizeAppearanceFontFamily(rawCodeFontFamily)
  const modeThemes = normalizeAppearanceModeThemes(rawModeThemes)
  return {
    ...rest,
    themePreset: normalizeThemePreset(value.themePreset),
    fontScale,
    ...(uiFontFamily ? { uiFontFamily } : {}),
    ...(rawUiFontSize !== undefined ? {
      uiFontSize: normalizeAppearanceClampedInt(
        rawUiFontSize,
        APPEARANCE_DEFAULTS.uiFontSize,
        BUILTIN_SETTINGS['appearance.uiFontSize'].min,
        BUILTIN_SETTINGS['appearance.uiFontSize'].max,
      ),
    } : {}),
    ...(rawUiFontStyle !== undefined ? { uiFontStyle: normalizeAppearanceFontStyle(rawUiFontStyle) } : {}),
    ...(contentFontFamily ? { contentFontFamily } : {}),
    ...(rawContentFontSize !== undefined ? {
      contentFontSize: normalizeAppearanceClampedInt(
        rawContentFontSize,
        APPEARANCE_DEFAULTS.contentFontSize,
        BUILTIN_SETTINGS['appearance.contentFontSize'].min,
        BUILTIN_SETTINGS['appearance.contentFontSize'].max,
      ),
    } : {}),
    ...(rawContentFontStyle !== undefined ? { contentFontStyle: normalizeAppearanceFontStyle(rawContentFontStyle) } : {}),
    ...(codeFontFamily ? { codeFontFamily } : {}),
    ...(rawCodeFontSize !== undefined ? {
      codeFontSize: normalizeAppearanceClampedInt(
        rawCodeFontSize,
        APPEARANCE_DEFAULTS.codeFontSize,
        BUILTIN_SETTINGS['appearance.codeFontSize'].min,
        BUILTIN_SETTINGS['appearance.codeFontSize'].max,
      ),
    } : {}),
    ...(rawCodeFontStyle !== undefined ? { codeFontStyle: normalizeAppearanceFontStyle(rawCodeFontStyle) } : {}),
    ...(rawReducedMotion !== undefined ? { reducedMotion: normalizeAppearanceReducedMotion(rawReducedMotion) } : {}),
    ...(typeof rawSeparateModeThemes === 'boolean' ? { separateModeThemes: rawSeparateModeThemes } : {}),
    ...(modeThemes ? { modeThemes } : {}),
    ...(typeof rawTranslucentSidebar === 'boolean' ? { translucentSidebar: rawTranslucentSidebar } : {}),
    ...(rawContrast !== undefined ? {
      contrast: normalizeAppearanceClampedInt(
        rawContrast,
        APPEARANCE_DEFAULTS.contrast,
        BUILTIN_SETTINGS['appearance.contrast'].min,
        BUILTIN_SETTINGS['appearance.contrast'].max,
      ),
    } : {}),
    ...(typeof rawSmartPunctuation === 'boolean' ? { smartPunctuation: rawSmartPunctuation } : {}),
    ...(typeof rawFullWidthPage === 'boolean' ? { fullWidthPage: rawFullWidthPage } : {}),
    ...(rawDiffMarkers !== undefined ? { diffMarkers: normalizeAppearanceDiffMarkers(rawDiffMarkers) } : {}),
    ...(rawComposerAttachmentLayout !== undefined ? { composerAttachmentLayout: normalizeAppearanceComposerAttachmentLayout(rawComposerAttachmentLayout) } : {}),
    ...(typeof rawPasteLongTextAsAttachment === 'boolean' ? { pasteLongTextAsAttachment: rawPasteLongTextAsAttachment } : {}),
    ...(typeof rawShowTurnEditedFilesSummary === 'boolean' ? { showTurnEditedFilesSummary: rawShowTurnEditedFilesSummary } : {}),
    ...(typeof rawPointerCursor === 'boolean' ? { pointerCursor: rawPointerCursor } : {}),
    ...(typeof rawCustomizationSafeMode === 'boolean' ? { customizationSafeMode: rawCustomizationSafeMode } : {}),
    ...(value.extensionTheme === undefined ? {} : {
      extensionTheme: normalizeExtensionThemeSelection(value.extensionTheme),
    }),
    ...(colors ? { colors } : {}),
  }
}

function normalizeExtensionThemeSelection(raw: unknown): AppearanceBootstrap['extensionTheme'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  return typeof value.extensionId === 'string' && value.extensionId.trim()
    && typeof value.themeId === 'string' && value.themeId.trim()
    ? { ...value, extensionId: value.extensionId, themeId: value.themeId }
    : null
}

function normalizeAccount(raw: Partial<ProductAccountBootstrap> | undefined): ProductAccountBootstrap {
  const cloudIdentity = raw?.cloudIdentity && typeof raw.cloudIdentity === 'object'
    ? {
        userId: typeof raw.cloudIdentity.userId === 'string' ? raw.cloudIdentity.userId : '',
        ...(typeof raw.cloudIdentity.email === 'string' ? { email: raw.cloudIdentity.email } : {}),
        ...(typeof raw.cloudIdentity.displayName === 'string' ? { displayName: raw.cloudIdentity.displayName } : {}),
        ...(typeof raw.cloudIdentity.avatarUrl === 'string' ? { avatarUrl: raw.cloudIdentity.avatarUrl } : {}),
        ...(typeof raw.cloudIdentity.serverBaseUrl === 'string' ? { serverBaseUrl: raw.cloudIdentity.serverBaseUrl } : {}),
      }
    : null

  return {
    mode: raw?.mode === 'cloud' ? 'cloud' : DEFAULT_ACCOUNT.mode,
    authStatus: raw?.authStatus === 'pending' || raw?.authStatus === 'signed_in'
      ? raw.authStatus
      : DEFAULT_ACCOUNT.authStatus,
    localProfileId: typeof raw?.localProfileId === 'string' && raw.localProfileId.trim()
      ? raw.localProfileId
      : DEFAULT_ACCOUNT.localProfileId,
    localProfileName: typeof raw?.localProfileName === 'string' && raw.localProfileName.trim()
      ? raw.localProfileName
      : DEFAULT_ACCOUNT.localProfileName,
    ...(typeof raw?.localProfileUsername === 'string'
      ? { localProfileUsername: raw.localProfileUsername.replace(/^[\s@]+/u, '').trimEnd() } : {}),
    ...(typeof raw?.localProfileEmail === 'string' ? { localProfileEmail: raw.localProfileEmail.trim() } : {}),
    ...(isLocalAvatarDataUrl(raw?.localProfileAvatar) ? { localProfileAvatar: raw.localProfileAvatar } : {}),
    cloudIdentity: cloudIdentity?.userId ? cloudIdentity : null,
    firstRunCompleted: typeof raw?.firstRunCompleted === 'boolean'
      ? raw.firstRunCompleted
      : DEFAULT_ACCOUNT.firstRunCompleted,
    loginDeferred: typeof raw?.loginDeferred === 'boolean'
      ? raw.loginDeferred
      : DEFAULT_ACCOUNT.loginDeferred,
  }
}

function normalizeWindowBehavior(raw: Partial<WindowBehaviorBootstrap> | undefined): WindowBehaviorBootstrap {
  return {
    ...raw,
    closeAction: raw?.closeAction === 'quit' || raw?.closeAction === 'hide'
      ? raw.closeAction
      : DEFAULT_WINDOW_BEHAVIOR.closeAction,
    minimizeToTray: typeof raw?.minimizeToTray === 'boolean'
      ? raw.minimizeToTray
      : DEFAULT_WINDOW_BEHAVIOR.minimizeToTray,
    reopenEntryPoint: raw?.reopenEntryPoint === 'system_tray' || raw?.reopenEntryPoint === 'titlebar_menu'
      ? raw.reopenEntryPoint
      : DEFAULT_WINDOW_BEHAVIOR.reopenEntryPoint,
    floatingDockEnabled: typeof raw?.floatingDockEnabled === 'boolean'
      ? raw.floatingDockEnabled
      : DEFAULT_WINDOW_BEHAVIOR.floatingDockEnabled,
    hardwareAccelerationEnabled: typeof raw?.hardwareAccelerationEnabled === 'boolean'
      ? raw.hardwareAccelerationEnabled
      : DEFAULT_WINDOW_BEHAVIOR.hardwareAccelerationEnabled,
    startupSessionBehavior: raw?.startupSessionBehavior === 'new_session' || raw?.startupSessionBehavior === 'restore_last'
      ? raw.startupSessionBehavior
      : DEFAULT_WINDOW_BEHAVIOR.startupSessionBehavior,
    closeTipShown: typeof raw?.closeTipShown === 'boolean'
      ? raw.closeTipShown
      : DEFAULT_WINDOW_BEHAVIOR.closeTipShown,
  }
}

function normalizePlanProjectPath(raw: unknown): string | null {
  const normalized = typeof raw === 'string' ? raw.trim() : ''
  return normalized || null
}

function normalizePlanProjectPathKey(raw: unknown): string {
  const normalized = normalizePlanProjectPath(raw)
  return normalized ? workspacePlatform.absoluteKey(normalized) : ''
}

function normalizeLocalSpacePath(raw: unknown): string | null {
  const normalized = typeof raw === 'string' ? raw.trim() : ''
  return normalized || null
}

function normalizeLocalSpaceConfig(raw: unknown): LocalSpaceConfig {
  const record = raw && typeof raw === 'object'
    ? raw as Partial<LocalSpaceConfig>
    : {}
  return {
    rootPath: normalizeLocalSpacePath(record.rootPath),
    defaultWorkspacePath: normalizeLocalSpacePath(record.defaultWorkspacePath),
    defaultWorkspaceHidden: record.defaultWorkspaceHidden === true,
    profileAssetRoot: normalizeLocalSpacePath(record.profileAssetRoot),
    bootstrapRootPath: normalizeLocalSpacePath(record.bootstrapRootPath),
  }
}

function normalizePlanProjectPathHistory(raw: unknown, currentPath?: string | null): string[] {
  const seen = new Set<string>()
  const values = Array.isArray(raw) ? raw : []
  const normalized: string[] = []

  const pushValue = (value: unknown) => {
    const next = normalizePlanProjectPath(value)
    const key = normalizePlanProjectPathKey(next)
    if (!next || !key || seen.has(key)) {
      return
    }
    seen.add(key)
    normalized.push(next)
  }

  if (currentPath) {
    pushValue(currentPath)
  }

  for (const value of values) {
    pushValue(value)
  }

  return normalized
}

function normalizeTrashRootPath(raw: unknown): string | null {
  const normalized = typeof raw === 'string' ? raw.trim() : ''
  return normalized || null
}

function normalizeRetentionDays(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'never') {
    return null
  }

  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    return null
  }
  return Math.min(RETENTION_DAYS.max, Math.max(RETENTION_DAYS.min, Math.round(value)))
}

function normalizeFileRecoveryMaxRecords(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    return 200
  }
  return Math.min(1000, Math.max(20, Math.round(value)))
}

function normalizeTemporarySessionMaxActive(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'unlimited') {
    return null
  }

  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    return null
  }
  return Math.min(5000, Math.max(1, Math.round(value)))
}

function normalizeTrashSettings(raw: unknown): TrashSettingsUpdatePayload {
  const record = raw && typeof raw === 'object'
    ? raw as Partial<TrashSettingsUpdatePayload>
    : {}
  return {
    ...record,
    trashRootPath: normalizeTrashRootPath(record.trashRootPath),
    autoCleanupDays: normalizeRetentionDays(record.autoCleanupDays),
    fileRecoveryMaxRecords: normalizeFileRecoveryMaxRecords(record.fileRecoveryMaxRecords),
    temporarySessionRetentionDays: Object.prototype.hasOwnProperty.call(record, 'temporarySessionRetentionDays')
      ? normalizeRetentionDays(record.temporarySessionRetentionDays)
      : 7,
    temporarySessionMaxActive: Object.prototype.hasOwnProperty.call(record, 'temporarySessionMaxActive')
      ? normalizeTemporarySessionMaxActive(record.temporarySessionMaxActive)
      : 50,
  }
}

function normalizeArchiveSettings(raw: unknown): ArchiveSettingsUpdatePayload {
  const record = raw && typeof raw === 'object'
    ? raw as Partial<ArchiveSettingsUpdatePayload>
    : {}
  return {
    ...record,
    autoArchiveDays: normalizeRetentionDays(record.autoArchiveDays),
  }
}

const WEB_SEARCH_CONNECTION_TEST_QUERY = 'OpenAI API documentation'
const WEB_SEARCH_PROVIDER_IDS = new Set<WebSearchProviderId>(
  createDefaultRuntimeWebSearchProviderConfigRegistry().map((config) => config.providerId as WebSearchProviderId),
)

function isWebSearchProviderId(value: unknown): value is WebSearchProviderId {
  return typeof value === 'string' && WEB_SEARCH_PROVIDER_IDS.has(value as WebSearchProviderId)
}

function isApiBackedWebSearchProvider(providerId: WebSearchProviderId): providerId is Exclude<WebSearchProviderId, 'disabled'> {
  return providerId !== 'disabled'
}

function toRuntimeWebSearchProviderInput(providerId: WebSearchProviderId, config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const status = config.status
  return {
    providerId,
    status,
    endpoint: config.endpoint,
    region: config.region,
    maxResults: config.maxResults,
    audit: config.audit,
    ...(status === 'enabled' && isApiBackedWebSearchProvider(providerId)
      ? { apiKeyRef: webSearchApiKeyRef(providerId) }
      : {}),
  }
}

function webSearchSettingsRecord(raw: unknown): Readonly<Record<string, unknown>> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
}

function storedWebSearchProviderRows(value: unknown): Map<WebSearchProviderId, Readonly<Record<string, unknown>>[]> {
  const groups = new Map<WebSearchProviderId, Readonly<Record<string, unknown>>[]>()
  if (Array.isArray(value)) for (const raw of value) {
    const row = webSearchSettingsRecord(raw)
    if (!isWebSearchProviderId(row.providerId)) continue
    const group = groups.get(row.providerId)
    if (group) group.push(row)
    else groups.set(row.providerId, [row])
  }
  return groups
}

function toPersistedWebSearchProviderConfig(config: RuntimeWebSearchProviderConfig): PersistedWebSearchProviderConfig {
  return {
    providerId: config.providerId as WebSearchProviderId,
    status: config.status,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    ...(config.region ? { region: config.region } : {}),
    maxResults: config.maxResults,
    audit: { ...config.audit },
  }
}

function normalizeWebSearchSettings(raw: unknown, keepProjectedIssues = false): PersistedWebSearchSettings {
  const record = webSearchSettingsRecord(raw)
  const rows = storedWebSearchProviderRows(record.providerConfigs)
  const providerConfigs: PersistedWebSearchProviderConfig[] = []
  for (const [providerId, group] of rows) {
    if (group.length !== 1) {
      providerConfigs.push({ providerId, status: 'disabled', configurationIssue: 'web_search_provider_config_duplicate' })
      continue
    }
    const row = group[0]!
    const result = evaluateRuntimeWebSearchProviderConfig(toRuntimeWebSearchProviderInput(providerId, row))
    const issue = result.status === 'blocked' ? result.reasonCode
      : keepProjectedIssues && typeof row.configurationIssue === 'string' ? row.configurationIssue : undefined
    if (issue) providerConfigs.push({ providerId, status: 'disabled', configurationIssue: issue })
    else if (result.status === 'allowed') providerConfigs.push(toPersistedWebSearchProviderConfig(result.config))
  }
  const activeProviderId = isWebSearchProviderId(record.activeProviderId) ? record.activeProviderId : 'disabled'
  return {
    activeProviderId,
    providerConfigs,
    ...(record.activeProviderId !== undefined && !isWebSearchProviderId(record.activeProviderId)
      || keepProjectedIssues && record.preserveUnrecognizedActiveProvider === true ? { preserveUnrecognizedActiveProvider: true } : {}),
    execution: normalizeStoredWebSearchExecution(record.execution, activeProviderId, [...rows].flatMap(([providerId, group]) => (
      group.some(row => row.status === 'enabled') ? [{ providerId, status: 'enabled' as const }] : []
    ))),
  }
}

/** 缺字段才迁移；已有的值不论是否认识都原样保留。运行时单独解析。 */
function normalizeStoredWebSearchExecution(
  raw: unknown,
  activeProviderId: WebSearchProviderId,
  providerConfigs: readonly PersistedWebSearchProviderConfig[],
): unknown {
  if (raw === undefined) return legacyWebSearchExecution(activeProviderId, providerConfigs)
  return raw
}

/** 升级前已经启用自备搜索的用户保留原路由；其余走新默认值。 */
function legacyWebSearchExecution(
  activeProviderId: WebSearchProviderId,
  providerConfigs: readonly PersistedWebSearchProviderConfig[],
): WebSearchExecutionPreference {
  const bound = activeProviderId !== 'disabled'
    && providerConfigs.some((config) => config.providerId === activeProviderId && config.status === 'enabled')
  return bound ? 'host' : 'auto'
}

function seedAgentWebSearchDefaults(profiles: AgentProfile[], execution: unknown): AgentProfile[] {
  return profiles.map((profile) => profile.webSearchExecution === undefined
    ? { ...profile, webSearchExecution: execution }
    : profile)
}

/** 只有缺字段才算迁移并回写；无法识别的值保留在文档里，由 reportUnrecognizedWebSearchExecution 报告。 */
function needsWebSearchExecutionMigration(raw: unknown): boolean {
  return Boolean(raw && typeof raw === 'object')
    && (raw as Partial<PersistedWebSearchSettings>).execution === undefined
}

function reportUnrecognizedWebSearchExecution(raw: unknown): void {
  const stored = raw && typeof raw === 'object' ? (raw as Partial<PersistedWebSearchSettings>).execution : undefined
  if (stored === undefined || normalizeWebSearchExecutionPreference(stored) !== undefined) return
  console.warn(
    `[ConfigStore] webSearchSettings.execution 的值无法识别：${JSON.stringify(stored)}；`
    + `本版本按 ${WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK} 处理并保留原值。`,
  )
}

function buildRuntimeWebSearchSettings(
  raw: unknown,
  appConfig?: Readonly<Pick<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'>>,
): RuntimeWebSearchProviderSettings {
  const normalized = normalizeWebSearchSettings(raw, true)
  const defaults = createDefaultRuntimeWebSearchProviderSettings()
  const providerConfigs = new Map(defaults.providerConfigs.map(config => [config.providerId, config]))
  const configuredIds = new Set<string>()
  for (const config of normalized.providerConfigs ?? []) {
    configuredIds.add(config.providerId)
    if (config.configurationIssue) continue
    const row = evaluateRuntimeWebSearchProviderConfig(toRuntimeWebSearchProviderInput(config.providerId, { ...config }))
    if (row.status === 'allowed') providerConfigs.set(row.config.providerId, row.config)
  }
  if (!configuredIds.has('deepseek') && Boolean(resolveOfficialDeepSeekChannelApiKey(appConfig))) {
    const autoRow = evaluateRuntimeWebSearchProviderConfig(
      toRuntimeWebSearchProviderInput('deepseek', { providerId: 'deepseek', status: 'enabled' }),
    )
    if (autoRow.status === 'allowed') {
      providerConfigs.set('deepseek', autoRow.config)
    }
  }
  return { ...defaults, activeProviderId: normalized.activeProviderId ?? 'disabled', providerConfigs: [...providerConfigs.values()] }
}

const PERSISTED_WEB_SEARCH_SETTINGS_KEYS: ReadonlySet<string> = new Set(['activeProviderId', 'providerConfigs', 'execution'])

/**
 * 从已剥离密钥的文档保留未来字段，包含 providerConfigs 与 audit 中的扩展。
 */
function preserveWebSearchSettingsFutureFields(raw: unknown, settings: PersistedWebSearchSettings | undefined): unknown {
  if (!settings) return settings
  const source = webSearchSettingsRecord(raw)
  const retained = Object.fromEntries(
    Object.entries(source).filter(([key]) => !PERSISTED_WEB_SEARCH_SETTINGS_KEYS.has(key)),
  )
  const providerKeys = new Set(['providerId', 'status', 'endpoint', 'region', 'maxResults', 'audit'])
  const rawProviders = source.providerConfigs
  const previous = Array.isArray(rawProviders) ? rawProviders : []
  const { providerConfigs, preserveUnrecognizedActiveProvider, ...active } = settings
  const writable = (providerConfigs ?? []).filter(config => !config.configurationIssue)
  const knownProviders = new Set(writable.map(config => config.providerId))
  return {
    ...retained,
    ...active,
    ...(preserveUnrecognizedActiveProvider ? { activeProviderId: source.activeProviderId } : {}),
    providerConfigs: rawProviders !== undefined && !Array.isArray(rawProviders) ? rawProviders : [
      ...writable.map((config) => {
        const old = previous.find((entry) => entry && typeof entry === 'object' && entry.providerId === config.providerId) as Record<string, unknown> | undefined
        if (!old) return config
        const future = Object.fromEntries(Object.entries(old).filter(([key]) => !providerKeys.has(key)))
        const oldAudit = old.audit && typeof old.audit === 'object' && !Array.isArray(old.audit) ? old.audit : {}
        return { ...future, ...config, ...(config.audit ? { audit: { ...oldAudit, ...config.audit } } : {}) }
      }),
      ...previous.filter((entry) => !entry || typeof entry !== 'object' || !knownProviders.has(entry.providerId)),
    ],
  }
}

function toPersistedWebSearchSettings(
  settings: RuntimeWebSearchProviderSettings,
  execution: unknown,
): PersistedWebSearchSettings {
  return {
    activeProviderId: settings.activeProviderId as WebSearchProviderId,
    execution,
    providerConfigs: settings.providerConfigs
      .filter((config) => config.providerId !== 'disabled')
      .map(toPersistedWebSearchProviderConfig),
  }
}

function isOfficialDeepSeekChannelBaseUrl(baseUrl: ProviderRouteEndpoint | undefined): boolean {
  if (isUnreadableProviderRouteEndpoint(baseUrl)) return false
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/u, '')
    return parsed.protocol === 'https:'
      && !parsed.username && !parsed.password && !parsed.port && !parsed.search && !parsed.hash
      && parsed.hostname.toLowerCase() === 'api.deepseek.com'
      && (pathname === '' || pathname === '/v1')
  } catch {
    return false
  }
}

function resolveOfficialDeepSeekChannelApiKey(
  config: Readonly<Pick<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'>> | undefined,
): string | undefined {
  if (!config || config.providerApiKeyStoreUnavailable) return undefined
  const provider = Object.hasOwn(config.providers, 'deepseek') ? config.providers.deepseek : undefined
  if (!provider || !isOfficialDeepSeekChannelBaseUrl(provider.baseUrl)) return undefined
  for (const entry of getProviderApiKeyEntries(provider)) {
    if (entry.enabled === false) continue
    if (!isOfficialDeepSeekChannelBaseUrl(entry.baseUrl)) continue
    const key = entry.apiKey.trim()
    if (key) return key
  }
  return undefined
}

export function toWebSearchSettingsDto(
  raw: unknown,
  appConfig?: Readonly<Pick<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'>>,
): WebSearchSettingsDto {
  const settings = buildRuntimeWebSearchSettings(raw, appConfig)
  const normalized = normalizeWebSearchSettings(raw, true)
  const issues = new Map(normalized.providerConfigs?.map(config => [config.providerId, config.configurationIssue]))
  const projection = projectRuntimeWebSearchProviderSettings(settings)
  const registry = createRuntimeWebSearchProviderRegistry()
  const credentials = readConfigWebSearchCredentialPresence()
  const deepseekChannelKeyAvailable = Boolean(resolveOfficialDeepSeekChannelApiKey(appConfig))
  return {
    activeProviderId: projection.activeProviderId as WebSearchProviderId,
    execution: resolveWebSearchExecutionPreference(normalized.execution),
    executionCompatibility: normalizeWebSearchExecutionPreference(normalized.execution) === undefined ? 'unrecognized' : 'recognized',
    providers: settings.providerConfigs.map((config): WebSearchProviderSettingsDto => {
      const projected = projection.providers.find((entry) => entry.providerId === config.providerId)
      const providerId = config.providerId as WebSearchProviderId
      const metadata = WEB_SEARCH_SERVICES[providerId]
      const hasDedicatedApiKey = providerId === 'disabled' ? false : credentials?.has(providerId) ?? null
      const reusesChannelApiKey = providerId === 'deepseek'
        && hasDedicatedApiKey === false
        && deepseekChannelKeyAvailable
      const hasApiKey = reusesChannelApiKey ? true : hasDedicatedApiKey
      const configurationIssue = issues.get(providerId)
      return {
        providerId,
        displayName: projected?.displayName ?? config.displayName,
        status: config.status,
        ...(configurationIssue ? { configurationIssue } : {}),
        hasApiKey,
        ...(hasDedicatedApiKey !== hasApiKey ? { hasDedicatedApiKey } : {}),
        ...(reusesChannelApiKey ? { reusesChannelApiKey: true } : {}),
        runtimeAvailable: registry.providers.some(provider => provider.id === providerId && provider.status === 'available'),
        ...('endpoint' in metadata ? { endpoint: metadata.endpoint, endpointHost: new URL(metadata.endpoint).host } : {}),
        ...(projected?.region ? { region: projected.region } : {}),
        maxResults: config.maxResults,
        audit: { ...config.audit },
      }
    }),
  }
}

function applyWebSearchSettingsUpdate(
  raw: unknown,
  updates: WebSearchSettingsUpdatePayload,
): Readonly<{
  settings: PersistedWebSearchSettings
  secretMutations: ConfigWebSearchSecretMutation[]
}> {
  const current = normalizeWebSearchSettings(raw)
  const currentRuntime = buildRuntimeWebSearchSettings(current)
  const blocked = new Map((current.providerConfigs ?? []).filter(config => config.configurationIssue).map(config => [config.providerId, config]))
  const rawProviderConfigs = webSearchSettingsRecord(raw).providerConfigs
  const rawRows = storedWebSearchProviderRows(rawProviderConfigs)
  const providerInputs = new Map<WebSearchProviderId, Record<string, unknown>>()
  const secretMutations: ConfigWebSearchSecretMutation[] = []
  for (const config of currentRuntime.providerConfigs) {
    providerInputs.set(config.providerId as WebSearchProviderId, toRuntimeWebSearchProviderInput(config.providerId as WebSearchProviderId, { ...config }))
  }

  for (const patch of updates.providers ?? []) {
    if (!isWebSearchProviderId(patch.providerId)) throw new Error('web_search_provider_invalid')
    if (patch.clearApiKey && patch.providerId !== 'disabled') {
      secretMutations.push({ providerId: patch.providerId, action: 'clear' })
    }
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim() && patch.providerId !== 'disabled') {
      secretMutations.push({
        providerId: patch.providerId,
        action: 'set',
        apiKey: patch.apiKey,
      })
    }
    if (patch.status === undefined && patch.maxResults === undefined && patch.endpoint === undefined && patch.region === undefined) continue
    if (rawProviderConfigs !== undefined && !Array.isArray(rawProviderConfigs)) throw new Error('web_search_provider_configs_unavailable')
    const original = rawRows.get(patch.providerId)
    if (original && original.length !== 1) throw new Error('web_search_provider_config_duplicate')
    const previous = (blocked.has(patch.providerId) ? original?.[0] : providerInputs.get(patch.providerId)) ?? {}
    const next = toRuntimeWebSearchProviderInput(patch.providerId, {
      ...previous,
      status: patch.status ?? previous.status,
      maxResults: patch.maxResults ?? previous.maxResults,
      endpoint: patch.endpoint === null ? undefined : patch.endpoint ?? previous.endpoint,
      region: patch.region === null ? undefined : patch.region ?? previous.region,
    })
    const checked = evaluateRuntimeWebSearchProviderConfig(next)
    if (checked.status === 'blocked') throw new Error(checked.safeSummary)
    providerInputs.set(patch.providerId, next)
    blocked.delete(patch.providerId)
  }

  if (updates.activeProviderId !== undefined && !isWebSearchProviderId(updates.activeProviderId)) throw new Error('web_search_provider_invalid')
  if (updates.activeProviderId !== undefined && updates.activeProviderId !== 'disabled' && updates.activeProviderId !== currentRuntime.activeProviderId
    && (blocked.has(updates.activeProviderId) || rawProviderConfigs !== undefined && !Array.isArray(rawProviderConfigs))) {
    throw new Error('web_search_provider_configuration_unavailable')
  }
  const activeProviderId = updates.activeProviderId ?? currentRuntime.activeProviderId
  const decision = resolveRuntimeWebSearchProviderSettings({
    activeProviderId,
    providerConfigs: [...providerInputs.values()],
  })
  if (decision.status === 'blocked') {
    throw new Error(decision.safeSummary)
  }
  if (updates.execution !== undefined && normalizeWebSearchExecutionPreference(updates.execution) === undefined) {
    throw new Error('web_search_execution_invalid')
  }
  const execution = normalizeWebSearchExecutionPreference(updates.execution) ?? current.execution!
  const settings = toPersistedWebSearchSettings(decision.settings, execution)
  return Object.freeze({
    settings: {
      ...settings,
      preserveUnrecognizedActiveProvider: updates.activeProviderId === undefined ? current.preserveUnrecognizedActiveProvider : undefined,
      providerConfigs: [...(settings.providerConfigs ?? []).filter(config => !blocked.has(config.providerId)), ...blocked.values()],
    },
    secretMutations,
  })
}

/** 获取配置基础目录 */
function getConfigBaseDir(): string {
  // Main-owned state always lives under Electron userData, including development.
  return path.join(resolveAppStorageBaseDir(), '.config')
}

function resolveDefaultTrashRootPath(): string {
  return path.join(getConfigBaseDir(), 'trash')
}

function toTrashSettingsDto(raw: unknown): TrashSettingsDto {
  const normalized = normalizeTrashSettings(raw)
  return {
    trashRootPath: normalized.trashRootPath ?? null,
    resolvedRootPath: normalized.trashRootPath ?? resolveDefaultTrashRootPath(),
    autoCleanupDays: normalized.autoCleanupDays ?? null,
    fileRecoveryMaxRecords: normalizeFileRecoveryMaxRecords(normalized.fileRecoveryMaxRecords),
    temporarySessionRetentionDays: normalized.temporarySessionRetentionDays ?? null,
    temporarySessionMaxActive: normalized.temporarySessionMaxActive ?? null,
  }
}

function toArchiveSettingsDto(raw: unknown): ArchiveSettingsDto {
  const normalized = normalizeArchiveSettings(raw)
  return {
    autoArchiveDays: normalized.autoArchiveDays ?? null,
  }
}

export function getConfigPath(): string {
  return path.join(getConfigBaseDir(), 'settings.json')
}

function getConfigBackupPath(): string {
  return `${getConfigPath()}.bak`
}

const CONFIG_READ_STABILIZATION_ATTEMPTS = 2

interface ConfigReadCacheEntry {
  readonly configPath: string
  readonly fingerprint: string
  readonly result: ConfigStoreLoadResult
}

let configReadCache: ConfigReadCacheEntry | undefined

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === code
}

function configDependencyFingerprint(stats: Stats): string {
  return [
    stats.isFile() ? 'file' : 'other',
    stats.dev,
    stats.ino,
    stats.mode,
    stats.size,
    stats.birthtimeMs,
    stats.ctimeMs,
    stats.mtimeMs,
  ].join(':')
}

function readConfigDependencyFingerprint(filePath: string): string | undefined {
  try {
    return configDependencyFingerprint(statSync(filePath))
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT')) return 'absent'
    // A permission or I/O failure must go through the authoritative reader so
    // a previously cached value cannot hide the failure.
    return undefined
  }
}

function configReadDependencyPaths(configPath: string): string[] {
  const configDirectory = path.dirname(configPath)
  return [
    configPath,
    `${configPath}.bak`,
    resolveOwnerOnlySecretStorePath(configDirectory),
    path.join(configDirectory, 'web-search-secrets.json'),
  ]
}

function captureConfigReadFingerprint(configPath: string): string | undefined {
  const fingerprints = configReadDependencyPaths(configPath).map((filePath) => {
    const fingerprint = readConfigDependencyFingerprint(filePath)
    return fingerprint === undefined ? undefined : `${JSON.stringify(filePath)}=${fingerprint}`
  })
  if (fingerprints.some((fingerprint) => fingerprint === undefined)) return undefined
  return fingerprints.join('|')
}

function cloneConfigLoadResult(result: ConfigStoreLoadResult): ConfigStoreLoadResult {
  return Object.freeze({
    state: result.state,
    config: structuredClone(result.config),
  })
}

function rememberConfigLoad(
  configPath: string,
  fingerprint: string,
  result: ConfigStoreLoadResult,
): ConfigStoreLoadResult {
  configReadCache = {
    configPath,
    fingerprint,
    result: cloneConfigLoadResult(result),
  }
  return configReadCache.result
}

function invalidateConfigReadCache(): void {
  configReadCache = undefined
}

function readConfigDocument(filePath: string): ConfigDocumentReadResult {
  const document = readStoredConfigDocument(filePath)
  if (document.status !== 'valid') return document
  return { ...document, parsed: readPermissionConfigStorage(document.parsed) }
}

function readCurrentConfigDocument(): Readonly<Record<string, unknown>> {
  const primary = readConfigDocument(getConfigPath())
  if (primary.status === 'valid') return primary.parsed
  if (primary.status === 'absent') return {}
  const backup = readConfigDocument(getConfigBackupPath())
  if (backup.status !== 'valid') throw configStoreReadError(primary)
  return backup.parsed
}

/** Electron needs this setting before app.ready, before any credential or settings migrations. */
export function loadStartupHardwareAcceleration(): boolean {
  try {
    const behavior = readCurrentConfigDocument().windowBehavior
    if (behavior && typeof behavior === 'object' && 'hardwareAccelerationEnabled' in behavior
      && typeof behavior.hardwareAccelerationEnabled === 'boolean') return behavior.hardwareAccelerationEnabled
  } catch (error) {
    console.warn('[ConfigStore] Startup graphics preference unavailable:', error)
  }
  return DEFAULT_WINDOW_BEHAVIOR.hardwareAccelerationEnabled
}

export function loadTerminalDefaultShell(): string {
  return readTerminalDefaultShell(readCurrentConfigDocument().terminalDefaultShell)
}

export type ConfigStoreLoadState = 'defaults' | 'primary' | 'backup_recovery'

export interface ConfigStoreLoadResult {
  readonly config: LoadedAppConfig; readonly state: ConfigStoreLoadState
}

export type HbsNewSessionPermissionModePersistenceState =
  | 'present'
  | 'absent'
  | 'unavailable'

/**
 * Distinguish a genuinely absent preference from a settings file that Main
 * could not authenticate as readable JSON. Startup migration may write only
 * in the former case; treating corruption as absence could overwrite unrelated
 * provider or workspace settings.
 */
export function inspectHbsNewSessionPermissionModePersistence(
): HbsNewSessionPermissionModePersistenceState {
  try {
    const document = readConfigDocument(getConfigPath())
    if (document.status === 'absent') return 'absent'
    if (document.status !== 'valid') return 'unavailable'
    // Older profiles can store the reviewer, policy or profile independently.
    return SCOPED_PERMISSION_DEFAULT_KEYS.some((key) => Object.hasOwn(document.parsed, key))
      ? 'present'
      : 'absent'
  } catch {
    return 'unavailable'
  }
}

export function initializeHbsNewSessionPermissionMode(
  readConfirmedMode: (sessionId: string) => 'request' | 'approve_for_me' | undefined,
): void {
  const state = inspectHbsNewSessionPermissionModePersistence()
  if (state === 'present') return
  if (state === 'unavailable') {
    console.warn('[ConfigStore] Settings unavailable; skipped new-session permission-mode migration and kept safe request default.')
    return
  }

  const { account, lastSessionId } = loadConfig(['account', 'lastSessionId'])
  const mode = lastSessionId
    ? readConfirmedMode(lastSessionId) ?? 'request'
    : account?.firstRunCompleted === false ? BUILTIN_SETTINGS.newSessionPermissionMode.default : 'request'
  if (!persistHbsNewSessionPermissionMode(mode, HBS_PERMISSION_MODE_DEFINITIONS[mode]).ok) {
    console.warn('[ConfigStore] New-session permission-mode migration was not persisted; using safe request default.')
  }
}

function sanitizeConfigForPersistence(config: AppConfig): AppConfig {
  const persistable = projectKnownAppConfigFields(config)
  return {
    ...persistable,
    activeMode: config.activeMode,
    providers: projectProviderConfigsForPersistence(config.providers),
    newSessionPermissionMode: normalizeOptionalHbsNewSessionPermissionMode(
      config.newSessionPermissionMode,
    ),
    newSessionPermissionProfileId: normalizeHbsDefaultPermissionProfileId(
      config.newSessionPermissionProfileId,
    ),
    newSessionApprovalPolicy: normalizeHbsApprovalPolicy(
      config.newSessionApprovalPolicy,
    ),
    newSessionApprovalReviewer: normalizeHbsApprovalReviewer(
      config.newSessionApprovalReviewer,
    ),
    fullAccessConfirmationGrant: normalizeHbsFullAccessConfirmationGrant(
      config.fullAccessConfirmationGrant,
    ),
    features: normalizePreservedFeatureSettings(config.features),
    sandbox: normalizeHbsSandboxLocalSettings(config.sandbox),
    mcpToolApprovals: normalizeHbsMcpToolApprovals(config.mcpToolApprovals),
    execPolicyAllowPrefixes: normalizeHbsExecPolicyAllowPrefixes(
      config.execPolicyAllowPrefixes,
    ),
    execPolicyHostExecutables: normalizeHbsExecPolicyHostExecutables(
      config.execPolicyHostExecutables,
    ),
    execPolicyNetworkRules: config.execPolicyNetworkRules,
    permissionRequestHooks: normalizeHbsPermissionRequestHooks(
      config.permissionRequestHooks,
    ),
  }
}

function stripSecretsFromRawConfigDocument(
  document: Readonly<Record<string, unknown>>,
  migration: { apiKeys: boolean; oauth: ReadonlySet<string>; webSearch: boolean },
): Readonly<{ document: Record<string, unknown>; changed: boolean }> {
  const providerSanitized = stripProviderApiKeySecretsFromRawDocument(document, migration.apiKeys, migration.oauth)
  const webSearchSanitized = migration.webSearch
    ? stripWebSearchSecretsFromRawDocument(providerSanitized.document) : providerSanitized
  return Object.freeze({
    document: webSearchSanitized.document,
    changed: providerSanitized.changed || webSearchSanitized.changed,
  })
}

/**
 * Reads the primary settings document or, when that document is corrupt or
 * unreadable, the last durable backup. A missing primary is an intentional
 * first-run/reset state and therefore does not resurrect a stale backup.
 */
function loadConfigWithStateUncached(configPath: string): ConfigStoreLoadResult & { migrationPending?: boolean } {
  // Prepare on a real load/write, rather than probing the same directory on
  // every warm lookup. The authority root is still validated by getConfigPath.
  mkdirSync(path.dirname(configPath), { recursive: true })
  const backupPath = `${configPath}.bak`
  const primary = readConfigDocument(configPath)
  const backup = readConfigDocument(backupPath)
  const providerDocuments = [backup, primary].flatMap(document => document.status === 'valid' ? [document.parsed.providers] : [])
  let providerSecrets: ProviderApiKeySecretStoreSnapshot = {}
  let apiKeys = false, webSearch = false, providerApiKeyStoreUnavailable = false
  try { providerSecrets = loadAndMigrateProviderApiKeySecrets(...providerDocuments); apiKeys = true }
  catch { try { providerSecrets = loadProviderApiKeySecretStore() } catch { providerApiKeyStoreUnavailable = true } }
  const credentialReadStatus = providerApiKeyStoreUnavailable ? { providerApiKeyStoreUnavailable: true as const } : {}
  try {
    loadAndMigrateConfigWebSearchSecrets(...[backup, primary].flatMap(document => document.status === 'valid' ? [document.parsed.webSearchSettings] : []))
    webSearch = true
  } catch { /* An unavailable search credential owner cannot block ordinary settings. */ }
  const oauth = migrateConfigLegacyProviderOAuth(...[...providerDocuments].reverse())
  const migration = { apiKeys, webSearch, oauth: oauth.migrated }
  let migrationPending = !apiKeys || !webSearch || oauth.pending
  const sanitizedPrimary = primary.status === 'valid' ? stripSecretsFromRawConfigDocument(primary.parsed, migration) : undefined
  const sanitizedBackup = backup.status === 'valid' ? stripSecretsFromRawConfigDocument(backup.parsed, migration) : undefined
  if (primary.status === 'absent') {
    if (sanitizedBackup?.changed) {
      try {
        replaceConfigDocumentAtomically(
          backupPath,
          JSON.stringify(writePermissionConfigStorage(sanitizedBackup.document), null, 2),
        )
      } catch { migrationPending = true }
    }
    const persona = migratePersonaPromptModules(normalizeAgentProfiles(DEFAULT_CONFIG.agentProfiles), resolveProfileAssetRoot({ config: DEFAULT_CONFIG.localSpace }), true)
    return Object.freeze({
      state: 'defaults',
      migrationPending: migrationPending || persona.pending,
      config: {
        ...DEFAULT_CONFIG,
        ...credentialReadStatus,
        agentProfiles: seedAgentWebSearchDefaults(persona.profiles, DEFAULT_CONFIG.webSearchSettings?.execution),
      },
    })
  }
  let source: Extract<ConfigDocumentReadResult, { status: 'valid' }>
  let state: ConfigStoreLoadState
  if (primary.status === 'valid') {
    source = primary
    state = 'primary'
  } else {
    if (backup.status !== 'valid') throw configStoreReadError(primary)
    source = backup
    state = 'backup_recovery'
  }
  if (state === 'backup_recovery') {
    console.warn('[ConfigStore] 主配置不可用，已从最近的有效备份加载。')
  }
  const parsed = source.parsed as Partial<AppConfig> & {
    providers?: Record<string, ApiProviderConfig & { oauth?: unknown }>
  }
  const parsedConfig = projectKnownAppConfigFields(parsed)
  const normalizedProviders = normalizeAndHydrateProviderConfigs(
    parsed.providers,
    providerSecrets,
  )
  const profileRoot = resolveProfileAssetRoot({ config: normalizeLocalSpaceConfig(parsed.localSpace) })
  const previousProfiles = normalizeAgentProfiles(parsed.agentProfiles)
  const previousDefaults = { version: parsed.agentDefaultsVersion, profiles: previousProfiles, subagentProfiles: parsed.subagentProfiles, changed: false }
  let defaultsMigration: ReturnType<typeof migrateBuiltinAgentDefaults> = previousDefaults
  let personaMigration: ReturnType<typeof migratePersonaPromptModules> = { profiles: previousProfiles, changed: false, pending: false }
  try {
    defaultsMigration = migrateBuiltinAgentDefaults({ ...previousDefaults, rawProfiles: parsed.agentProfiles, profileRoot })
    personaMigration = migratePersonaPromptModules(defaultsMigration.profiles, profileRoot, true)
    migrationPending ||= personaMigration.pending
  } catch { migrationPending = true }
  const normalized = {
    ...DEFAULT_CONFIG,
    ...parsedConfig,
    ...credentialReadStatus,
    providers: normalizedProviders.providers,
    agentProfiles: seedAgentWebSearchDefaults(personaMigration.profiles, normalizeWebSearchSettings(parsed.webSearchSettings).execution),
    subagentProfiles: defaultsMigration.subagentProfiles,
    agentDefaultsVersion: defaultsMigration.version,
    account: normalizeAccount(parsed.account),
    appearance: normalizeAppearance(parsed.appearance),
    windowBehavior: normalizeWindowBehavior(parsed.windowBehavior),
    appUpdates: normalizeAppUpdatePreferences(parsed.appUpdates),
    localePreference: normalizeLocalePreference(parsed.localePreference),
    terminalDefaultShell: projectTerminalPreference(readTerminalDefaultShell, parsed.terminalDefaultShell),
    fileEditorPreferences: {
      ...parsed.fileEditorPreferences,
      associations: parsed.fileEditorPreferences?.associations ?? {},
      resourceOverrides: parsed.fileEditorPreferences?.resourceOverrides ?? {},
    },
    planProjectPath: normalizePlanProjectPath(parsed.planProjectPath),
    planProjectPathHistory: normalizePlanProjectPathHistory(
      parsed.planProjectPathHistory,
      normalizePlanProjectPath(parsed.planProjectPath),
    ),
    trashSettings: normalizeTrashSettings(parsed.trashSettings),
    mediaCapture: mediaCapturePreferences(parsed.mediaCapture),
    archiveSettings: normalizeArchiveSettings(parsed.archiveSettings),
    commandLayout: parsed.commandLayout,
    instructionPrediction: normalizeInstructionPredictionSettings(parsed.instructionPrediction),
    localSpace: normalizeLocalSpaceConfig(parsed.localSpace),
    webSearchSettings: normalizeWebSearchSettings(parsed.webSearchSettings),
    ...(parsed.videoGenerationSettings && typeof parsed.videoGenerationSettings === 'object' && !Array.isArray(parsed.videoGenerationSettings)
      ? { videoGenerationSettings: { ...parsed.videoGenerationSettings } } : {}),
    ...(parsed.model3dGenerationSettings && typeof parsed.model3dGenerationSettings === 'object' && !Array.isArray(parsed.model3dGenerationSettings)
      ? { model3dGenerationSettings: { ...parsed.model3dGenerationSettings } } : {}),
    ...(parsed.audioGenerationSettings && typeof parsed.audioGenerationSettings === 'object' && !Array.isArray(parsed.audioGenerationSettings)
      ? { audioGenerationSettings: { ...parsed.audioGenerationSettings } } : {}),
    ...(parsed.imageGenerationSettings !== undefined
      ? { imageGenerationSettings: normalizePersistedImageGenerationSettings(parsed.imageGenerationSettings) }
      : {}),
    ...(parsed.voiceSettings !== undefined
      ? { voiceSettings: normalizePersistedVoiceSettings(parsed.voiceSettings) }
      : {}),
    runtimeContextPolicy: normalizeRuntimeContextPolicy(parsed.runtimeContextPolicy),
    newSessionPermissionMode: normalizeOptionalHbsNewSessionPermissionMode(
      parsed.newSessionPermissionMode,
    ),
    newSessionPermissionProfileId: normalizeHbsDefaultPermissionProfileId(
      parsed.newSessionPermissionProfileId,
    ),
    newSessionApprovalPolicy: normalizeHbsApprovalPolicy(
      parsed.newSessionApprovalPolicy,
    ),
    newSessionApprovalReviewer: normalizeHbsApprovalReviewer(
      parsed.newSessionApprovalReviewer,
    ),
    fullAccessConfirmationGrant: normalizeHbsFullAccessConfirmationGrant(
      parsed.fullAccessConfirmationGrant,
    ),
    features: normalizePreservedFeatureSettings(parsed.features),
    sandbox: normalizeHbsSandboxLocalSettings(parsed.sandbox),
    mcpToolApprovals: normalizeHbsMcpToolApprovals(parsed.mcpToolApprovals),
    execPolicyAllowPrefixes: normalizeHbsExecPolicyAllowPrefixes(
      parsed.execPolicyAllowPrefixes,
    ),
    execPolicyHostExecutables: normalizeHbsExecPolicyHostExecutables(
      parsed.execPolicyHostExecutables,
    ),
    execPolicyNetworkRules: parsed.execPolicyNetworkRules,
    permissionRequestHooks: normalizeHbsPermissionRequestHooks(
      parsed.permissionRequestHooks,
    ),
    fileExplorerExpandedPaths: Object.fromEntries(
      Object.entries(parsed.fileExplorerExpandedPaths ?? {})
        .filter(([workspacePath]) => typeof workspacePath === 'string' && workspacePath.trim().length > 0)
        .map(([workspacePath, expandedPaths]) => [
          workspacePath,
          Array.isArray(expandedPaths)
            ? expandedPaths
              .filter((expandedPath): expandedPath is string => typeof expandedPath === 'string')
              .map((expandedPath) => expandedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
              .filter(Boolean)
            : [],
        ]),
    ),
    fileExplorerPinnedPaths: Object.fromEntries(
      Object.entries(parsed.fileExplorerPinnedPaths ?? {})
        .filter(([workspacePath]) => typeof workspacePath === 'string' && workspacePath.trim().length > 0)
        .map(([workspacePath, pinnedPaths]) => [
          workspacePath,
          Array.isArray(pinnedPaths)
            ? pinnedPaths
              .filter((pinnedPath): pinnedPath is string => typeof pinnedPath === 'string')
              .map((pinnedPath) => pinnedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
              .filter(Boolean)
            : [],
        ]),
    ),
  }
  reportUnrecognizedWebSearchExecution(parsed.webSearchSettings)
  if (
    defaultsMigration.changed
    || (personaMigration.changed && Array.isArray(parsed.agentProfiles))
    || (Array.isArray(parsed.agentProfiles) && personaMigration.profiles.some((profile) => profile.webSearchExecution === undefined))
    || needsWebSearchExecutionMigration(parsed.webSearchSettings)
    || sanitizedPrimary?.changed
    || sanitizedBackup?.changed
  ) {
    const safeBackupDocument = sanitizedBackup?.document
      ?? sanitizedPrimary?.document
      ?? sanitizeConfigForPersistence(normalized)
    try {
      writeConfigToDisk(normalized, JSON.stringify(writePermissionConfigStorage(safeBackupDocument), null, 2), {
        migratedSource: (state === 'primary' ? sanitizedPrimary : sanitizedBackup)?.document,
      })
    } catch {
      migrationPending = true
      return Object.freeze({ state, migrationPending, config: {
        ...normalized,
        agentProfiles: seedAgentWebSearchDefaults(previousProfiles, normalized.webSearchSettings?.execution),
        subagentProfiles: parsed.subagentProfiles,
        agentDefaultsVersion: parsed.agentDefaultsVersion,
      } })
    }
  }
  return Object.freeze({ config: normalized, state, migrationPending })
}

/** Private snapshots never escape without a full or selected-field clone. */
function readConfigWithState(configPath: string): ConfigStoreLoadResult {
  const currentFingerprint = captureConfigReadFingerprint(configPath)
  if (
    currentFingerprint !== undefined
    && configReadCache?.configPath === configPath
    && configReadCache.fingerprint === currentFingerprint
  ) {
    return configReadCache.result
  }

  let result: ReturnType<typeof loadConfigWithStateUncached> | undefined
  let before = currentFingerprint
  for (let attempt = 0; attempt < CONFIG_READ_STABILIZATION_ATTEMPTS; attempt += 1) {
    result = loadConfigWithStateUncached(configPath)
    const after = captureConfigReadFingerprint(configPath)
    if (result.migrationPending || before === undefined || after === undefined) return result
    if (before === after) return rememberConfigLoad(configPath, after, result)
    before = after
  }

  // A concurrently changing document is returned from the authoritative read,
  // but deliberately not cached. The next call will retry against fresh state.
  return result!
}

export function loadConfigWithState(): ConfigStoreLoadResult {
  return cloneConfigLoadResult(readConfigWithState(getConfigPath()))
}

const previewConfig = new AsyncLocalStorage<AppConfig>()

/** Declaration reads share one settings revision and never start first-run or credential migrations. */
export function withPromptPreviewConfig<T>(read: () => T): T {
  const configPath = getConfigPath()
  if (configReadCache?.configPath === configPath && configReadCache.fingerprint === captureConfigReadFingerprint(configPath)) {
    return previewConfig.run(configReadCache.result.config, read)
  }
  const fields = projectKnownAppConfigFields(readCurrentConfigDocument())
  return previewConfig.run({ ...DEFAULT_CONFIG, ...fields, agentProfiles: normalizeAgentProfiles(fields.agentProfiles ?? DEFAULT_CONFIG.agentProfiles) }, read)
}

/** 读取配置；损坏且无有效备份时抛出明确的持久化错误。 */
export function loadConfig(): LoadedAppConfig
export function loadConfig<K extends keyof LoadedAppConfig>(fields: readonly K[]): Pick<LoadedAppConfig, K>
export function loadConfig(fields?: readonly (keyof LoadedAppConfig)[]): LoadedAppConfig | Partial<LoadedAppConfig> {
  const snapshot = previewConfig.getStore()
  if (!fields) return snapshot ? structuredClone(snapshot) : loadConfigWithState().config
  // Cold and warm reads share one authoritative path/fingerprint check. Select
  // before cloning so a cold permission view does not also clone all credentials.
  const config = snapshot ?? readConfigWithState(getConfigPath()).config
  const selected: Record<string, unknown> = {}
  let hasStructuredValue = false
  for (const key of fields) {
    const value = config[key]
    selected[key] = value
    if (value !== null && typeof value === 'object') {
      hasStructuredValue = true
    }
  }
  return (hasStructuredValue ? structuredClone(selected) : selected) as Partial<LoadedAppConfig>
}

export interface RuntimeConfigurationChange { readonly providers?: readonly string[] }
const runtimeConfigurationListeners = new Set<(change: RuntimeConfigurationChange) => void>()
const predictionPolicyListeners = new Set<() => void>()
export function onPredictionPolicyChanged(listener: () => void): () => void {
  predictionPolicyListeners.add(listener)
  return () => { predictionPolicyListeners.delete(listener) }
}

const workspaceMountListeners = new Set<(config: Pick<AppConfig, 'workspaceCollections' | 'workspaces'>) => void>()
export function onWorkspaceMountsChanged(listener: (config: Pick<AppConfig, 'workspaceCollections' | 'workspaces'>) => void) {
  workspaceMountListeners.add(listener)
  return () => { workspaceMountListeners.delete(listener) }
}

const customizationSafeModeListeners = new Set<() => void>()

export function onCustomizationSafeModeChanged(listener: () => void): () => void {
  customizationSafeModeListeners.add(listener)
  return () => { customizationSafeModeListeners.delete(listener) }
}

/** Runtime owners invalidate captured configuration after a successful relevant write. */
export function registerRuntimeConfigurationListener(listener: (change: RuntimeConfigurationChange) => void): () => void {
  runtimeConfigurationListeners.add(listener)
  return () => { runtimeConfigurationListeners.delete(listener) }
}

function runtimeConfigurationSignature(value: AppConfig | Readonly<Record<string, unknown>>): string {
  const webSearchExecution = normalizeWebSearchSettings(value.webSearchSettings as AppConfig['webSearchSettings']).execution
  return JSON.stringify([
    value.permissionApprovalSettings,
    value.workspacePermissionDefaults,
    normalizeHbsSandboxLocalSettings(value.sandbox as AppConfig['sandbox']),
    normalizePreservedFeatureSettings(value.features as AppConfig['features']),
    seedAgentWebSearchDefaults(
      normalizeAgentProfiles(value.agentProfiles as AppConfig['agentProfiles']),
      webSearchExecution,
    ),
    value.videoGenerationSettings,
    value.model3dGenerationSettings,
    value.audioGenerationSettings,
    value.imageGenerationSettings !== undefined
      ? normalizePersistedImageGenerationSettings(value.imageGenerationSettings)
      : undefined,
    value.voiceSettings !== undefined
      ? normalizePersistedVoiceSettings(value.voiceSettings)
      : undefined,
  ])
}

function providerRuntimeSignature(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value)
  // Refresh updates these display fields, not the selected credential owner.
  const { oauthExpires: _expires, oauthAccountId: _account, apiKeys, ...runtime } = value as Record<string, unknown>
  if (apiKeys !== undefined && !(Array.isArray(apiKeys) && apiKeys.length === 0)) runtime.apiKeys = apiKeys
  return JSON.stringify(Object.fromEntries(Object.entries(runtime).sort(([left], [right]) => left.localeCompare(right))))
}

function retainProviderRequestModeStorage(raw: Readonly<Record<string, unknown>>, next: ApiProviderConfig): Record<string, unknown> {
  const stored = raw.requestModesByEndpoint
  const recovery = raw.requestModesByEndpointRecovery
  if (stored === undefined || stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return {
      ...(stored === undefined ? {} : { requestModesByEndpoint: { ...stored, ...next.requestModesByEndpoint } }),
      ...(recovery === undefined ? {} : { requestModesByEndpointRecovery: recovery }),
    }
  }
  if (!Object.keys(next.requestModesByEndpoint ?? {}).length) return {
    requestModesByEndpoint: stored,
    ...(recovery === undefined ? {} : { requestModesByEndpointRecovery: recovery }),
  }
  // An explicit per-endpoint repair creates a usable map. Keep the old opaque
  // value and leave every other endpoint unknown until configured.
  const previous = Array.isArray(recovery) ? recovery : recovery === undefined ? [] : [recovery]
  return { requestModesByEndpointRecovery: [...previous, stored] }
}

function writeConfigToDisk(config: AppConfig, backupContents?: string, options: {
  migratedSource?: Readonly<Record<string, unknown>>
  updateProviders?: Readonly<Record<string, ApiProviderConfig>>
  persistProviderApiKeys?: boolean
  updateWebSearchSettings?: boolean
  updateTerminalDefaultShell?: boolean
} = {}): void {
  const configPath = getConfigPath()
  mkdirSync(path.dirname(configPath), { recursive: true })
  const current = readConfigDocument(configPath)
  const source = current.status === 'invalid'
    ? readConfigDocument(getConfigBackupPath())
    : current
  const sourceDocument = options.migratedSource ?? (source.status === 'valid' ? source.parsed : undefined)
  const terminalDefaultShell = readTerminalDefaultShell(config.terminalDefaultShell)
  const changedProviderIds = new Set(Object.keys(options.updateProviders ?? {}))
  const secretPersistence = changedProviderIds.size && options.persistProviderApiKeys !== false
    ? prepareProviderApiKeySecretPersistence(options.updateProviders!) : undefined
  // Unknown future root fields remain in the document, outside the live AppConfig
  // projection. Removed storage-root overrides must never be restored.
  const knownKeys: ReadonlySet<string> = new Set(APP_CONFIG_KEYS)
  const retainedFields = source.status === 'valid'
    ? Object.fromEntries(Object.entries(source.parsed).filter(([key]) => (
      !knownKeys.has(key) && key !== 'appStorageRoot' && key !== 'securityRoot'
    )))
    : {}
  const persistableConfig = sanitizeConfigForPersistence(config)
  const rawProviders = sourceDocument?.providers
  const rawProviderRows = rawProviders && typeof rawProviders === 'object' && !Array.isArray(rawProviders) ? Object.entries(rawProviders) : []
  const providers = rawProviders === undefined ? persistableConfig.providers
    : changedProviderIds.size === 0 ? rawProviders
    : {
      ...Object.fromEntries(rawProviderRows.filter(([id]) => !changedProviderIds.has(id.trim()))),
      ...Object.fromEntries([...changedProviderIds].map(id => {
        const next = persistableConfig.providers[id]
        const raw = rawProviderRows.find(([key]) => key.trim() === id)?.[1]
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [id, next]
        const providerRecord = raw as Record<string, unknown>
        const { oauth, apiKey, apiKeys, modelAllowlist, modelAllowlistMode, baseUrl } = providerRecord
        const inMemoryKeysById = new Map((config.providers[id]?.apiKeys ?? []).map(entry => [entry.id, entry]))
        const rawKeysById = Array.isArray(apiKeys)
          ? new Map(apiKeys.flatMap(item => item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).id === 'string'
            ? [[((item as Record<string, unknown>).id as string).trim(), item as Record<string, unknown>] as const] : []))
          : new Map<string, Record<string, unknown>>()
        const persistedApiKeys = Array.isArray(next?.apiKeys)
          ? next.apiKeys.map(entry => {
              const inMemory = inMemoryKeysById.get(entry.id)
              const rawEntry = rawKeysById.get(entry.id)
              return isUnreadableProviderRouteEndpoint(inMemory?.baseUrl) && rawEntry && Object.hasOwn(rawEntry, 'baseUrl')
                ? { ...entry, baseUrl: rawEntry.baseUrl as ProviderRouteEndpoint }
                : entry
            })
          : next?.apiKeys
        return [id, {
          ...next,
          ...(persistedApiKeys === undefined ? {} : { apiKeys: persistedApiKeys }),
          ...retainProviderRequestModeStorage(providerRecord, next),
          ...retainUnrecognizedCacheSettings(providerRecord, next),
          ...(isUnreadableProviderRouteEndpoint(config.providers[id]?.baseUrl) ? { baseUrl } : {}),
          ...(config.providers[id]?.modelPolicyUnavailable ? { modelPolicy: providerRecord.modelPolicy } : {}),
          ...(config.providers[id]?.localRuntimeUnavailable ? { localRuntime: providerRecord.localRuntime } : {}),
          ...(Object.hasOwn(providerRecord, 'compatibility') ? { compatibility: providerRecord.compatibility } : {}),
          ...(config.providers[id]?.modelAllowlistUnavailable ? { modelAllowlist, modelAllowlistMode } : {}),
          ...(oauth === undefined ? {} : { oauth }),
          ...(options.persistProviderApiKeys === false ? {
            ...(apiKey === undefined ? {} : { apiKey }),
            ...(apiKeys === undefined ? {} : { apiKeys }),
          } : {}),
        }]
      })),
    }
  const rawSearch = sourceDocument?.webSearchSettings
  const webSearchSettings = options.updateWebSearchSettings
    ? preserveWebSearchSettingsFutureFields(rawSearch, persistableConfig.webSearchSettings)
    : rawSearch && typeof rawSearch === 'object' && !Array.isArray(rawSearch)
      ? { execution: persistableConfig.webSearchSettings?.execution, ...rawSearch }
      : rawSearch ?? persistableConfig.webSearchSettings
  try {
    writeConfigDocumentAtomically({
      configPath,
      backupPath: getConfigBackupPath(),
      contents: JSON.stringify(writePermissionConfigStorage({
        ...retainedFields,
        ...persistableConfig,
        providers,
        terminalDefaultShell: retainUnsupportedTerminalPreference(readTerminalDefaultShell, sourceDocument?.terminalDefaultShell, terminalDefaultShell, options.updateTerminalDefaultShell),
        features: preserveFeatureFutureFields(source.status === 'valid' ? source.parsed.features : undefined, persistableConfig.features),
        modelTuning: preserveModelTuningFields(sourceDocument?.modelTuning, persistableConfig.modelTuning),
        agentProfiles: preserveAgentProfileFutureFields(source.status === 'valid' ? source.parsed.agentProfiles : undefined, persistableConfig.agentProfiles),
        webSearchSettings,
      }), null, 2),
      ...(backupContents === undefined ? {} : { backupContents }),
    })
  } catch (error) {
    try {
      secretPersistence?.rollback()
    } catch (rollbackError) {
      throw new ConfigStorePersistenceError(
        'config_store_write_failed',
        new AggregateError([error, rollbackError], 'Provider secret rollback failed.'),
      )
    }
    throw error
  }
  invalidateConfigReadCache()
  if (predictionPolicyListeners.size && JSON.stringify(sourceDocument?.instructionPrediction) !== JSON.stringify(persistableConfig.instructionPrediction)) {
    for (const listener of predictionPolicyListeners) {
      try { listener() } catch { console.warn('[ConfigStore] Prediction policy observer failed.') }
    }
  }
  if (workspaceMountListeners.size && (JSON.stringify(sourceDocument?.workspaceCollections) !== JSON.stringify(persistableConfig.workspaceCollections)
    || JSON.stringify(sourceDocument?.workspaces) !== JSON.stringify(persistableConfig.workspaces))) {
    for (const listener of workspaceMountListeners) {
      try { listener(persistableConfig) } catch (error) { console.warn('[ConfigStore] Workspace mount observer failed.', error) }
    }
  }
  if (customizationSafeModeListeners.size) {
    const previousSafeMode = source.status === 'valid' && normalizeAppearance(source.parsed.appearance).customizationSafeMode === true
    if (previousSafeMode !== (persistableConfig.appearance?.customizationSafeMode === true)) {
      for (const listener of customizationSafeModeListeners) {
        try { listener() } catch (error) { console.warn('[ConfigStore] Safe mode observer failed.', error) }
      }
    }
  }
  const previousProviders = source.status === 'valid' && source.parsed.providers && typeof source.parsed.providers === 'object'
    ? projectProviderConfigsForPersistence(source.parsed.providers as AppConfig['providers']) as Record<string, unknown> : {}
  const persistedProviders = providers && typeof providers === 'object' && !Array.isArray(providers)
    ? projectProviderConfigsForPersistence(providers as AppConfig['providers']) as Record<string, unknown> : {}
  const changedProviders = changedProviderIds.size === 0 && rawProviders !== undefined
    ? []
    : [...new Set([...Object.keys(previousProviders), ...Object.keys(persistedProviders)])]
      .filter(provider => providerRuntimeSignature(previousProviders[provider]) !== providerRuntimeSignature(persistedProviders[provider]))
  const globalRuntimeChanged = runtimeConfigurationSignature(source.status === 'valid' ? source.parsed : {}) !== runtimeConfigurationSignature(persistableConfig)
  if (globalRuntimeChanged || changedProviders.length > 0) {
    for (const listener of runtimeConfigurationListeners) {
      try { listener(globalRuntimeChanged ? {} : { providers: changedProviders }) } catch { console.warn('[ConfigStore] Runtime configuration observer failed.') }
    }
  }
  console.log('[ConfigStore] 配置已保存:', configPath)
}

/** Persistence failures are part of this API contract and always propagate. */
export function saveConfig(config: AppConfig): void {
  writeConfigToDisk(config, undefined, { updateProviders: config.providers, updateWebSearchSettings: true })
}

/** Strict persistence boundary for callers that must not acknowledge a failed write. */
export function saveConfigOrThrow(config: AppConfig, provider?: { id: string; persistApiKeys: boolean }): void {
  if (!provider) { saveConfig(config); return }
  writeConfigToDisk(config, undefined, {
    updateProviders: { [provider.id]: config.providers[provider.id] },
    persistProviderApiKeys: provider.persistApiKeys,
  })
}

const lastSessionWrites = new Map<string, Promise<void>>()

/** Readers yield while navigation flushes, then validate the current configuration. */
export async function loadConfigAfterPendingWrites<K extends keyof LoadedAppConfig = keyof LoadedAppConfig>(fields?: readonly K[]): Promise<Pick<LoadedAppConfig, K>> {
  const configPath = getConfigPath()
  let pending: Promise<void> | undefined
  while ((pending = lastSessionWrites.get(configPath))) {
    // The writer reports its own failure. A read still observes the durable
    // document through the normal recovery/error contract, without replaying it.
    await pending.catch(() => {})
  }
  return fields ? loadConfig(fields) : loadConfig()
}

/** Keep ordinary observations synchronous; yield only when a navigation flush owns the file. */
export function withConfigAfterPendingWrites<K extends keyof LoadedAppConfig, T>(fields: readonly K[] | undefined, observe: (config: Pick<LoadedAppConfig, K>) => T): T | Promise<T> {
  return lastSessionWrites.has(getConfigPath())
    ? loadConfigAfterPendingWrites(fields).then(observe)
    : observe(fields ? loadConfig(fields) : loadConfig())
}

/** Validate a selected snapshot off Main while navigation writes are in flight. */
export async function loadConfigAsync<K extends keyof LoadedAppConfig>(fields: readonly K[]): Promise<Pick<LoadedAppConfig, K>> {
  const configPath = getConfigPath()
  if (!lastSessionWrites.has(configPath)) return loadConfig(fields)
  return readSelectedConfigAsync(configPath, fields, getConfigPath)
}

async function readSelectedConfigAsync<K extends keyof LoadedAppConfig>(
  configPath: string, fields: readonly K[], currentPath: () => string | Promise<string>,
): Promise<Pick<LoadedAppConfig, K>> {
  const fingerprints = await Promise.all(configReadDependencyPaths(configPath).map(async filePath => {
    try {
      return `${JSON.stringify(filePath)}=${configDependencyFingerprint(await asyncFs.stat(filePath))}`
    } catch (error) {
      return isNodeErrorCode(error, 'ENOENT') ? `${JSON.stringify(filePath)}=absent` : undefined
    }
  }))
  // A publication, credential/settings edit or storage-root change cannot reuse
  // the old snapshot. Recover/migrate through the normal loader after the flush.
  const current = await currentPath()
  const cached = configReadCache
  if (current === configPath && cached?.configPath === configPath
    && !fingerprints.includes(undefined) && cached.fingerprint === fingerprints.join('|')) {
    return structuredClone(Object.fromEntries(fields.map(key => [key, cached.result.config[key]]))) as Pick<LoadedAppConfig, K>
  }
  return loadConfigAfterPendingWrites(fields)
}

/** Navigation changes only this pointer; durable confirmation must not block Main on fsync. */
export function saveLastSessionId(input: unknown, sessionExists: (id: string) => boolean): Promise<void> {
  if (input !== null && typeof input !== 'string') return Promise.reject(new TypeError('last_session_id_invalid'))
  const configPath = getConfigPath()
  const previousWrite = lastSessionWrites.get(configPath)
  const write = (previousWrite?.catch(() => {}) ?? Promise.resolve()).then(async () => {
    const initial = loadConfig(['lastSessionId']).lastSessionId ?? null
    let observedPrimary = false
    while (true) {
      if (input !== null && !sessionExists(input)) return
      // Keep existing migration, secret removal and unsupported-format handling.
      const current = loadConfig()
      if ((current.lastSessionId ?? null) === input || (current.lastSessionId ?? null) !== initial) return
      const source = readStoredConfigDocument(configPath)
      if (source.status === 'absent' && observedPrimary) return
      observedPrimary ||= source.status === 'valid'
      if (source.status === 'invalid') {
        // Existing backup recovery remains a rare synchronous repair path.
        updateConfig({ lastSessionId: input })
        return
      }
      const document = source.status === 'valid' ? source.parsed : writePermissionConfigStorage(sanitizeConfigForPersistence(current))
      if (source.status === 'absent') mkdirSync(path.dirname(configPath), { recursive: true })
      const cached = source.status === 'valid' ? configReadCache : undefined
      let reusable: ConfigReadCacheEntry | undefined
      const saved = await writeConfigDocumentIfUnchanged({
        configPath, backupPath: `${configPath}.bak`,
        expectedRaw: source.status === 'valid' ? source.raw : null,
        contents: JSON.stringify({ ...document, lastSessionId: input }, null, 2),
        canPublish: () => {
          if (input !== null && !sessionExists(input)) return false
          // CAS has checked the exact source bytes. Also require the same cached
          // primary and secret/backup fingerprints after asynchronous staging.
          reusable = cached?.configPath === configPath && cached.result.state === 'primary'
            && configReadCache === cached && captureConfigReadFingerprint(configPath) === cached.fingerprint
            ? cached : undefined
          return true
        },
        onPublished: () => {
          invalidateConfigReadCache()
          if (!reusable) return
          // Publication and this refresh are synchronous. A later settings write
          // or secret change must invalidate it, including during directory sync.
          try {
            const fingerprint = captureConfigReadFingerprint(configPath)
            if (fingerprint !== undefined) configReadCache = {
              configPath, fingerprint,
              result: Object.freeze({ state: 'primary', config: { ...reusable.result.config, lastSessionId: input } }),
            }
          } catch { /* The next read uses the authoritative recovery path. */ }
        },
      })
      if (saved) return
      invalidateConfigReadCache()
      // Rebase unrelated settings. A newer pointer/reset wins over this older request.
    }
  })
  lastSessionWrites.set(configPath, write)
  const settled = () => { if (lastSessionWrites.get(configPath) === write) lastSessionWrites.delete(configPath) }
  void write.then(settled, settled)
  return write
}

export async function flushLastSessionWrites(): Promise<void> {
  const failures: unknown[] = []
  while (lastSessionWrites.size) {
    for (const result of await Promise.allSettled([...lastSessionWrites.values()])) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'last_session_save_failed')
}

/**
 * Clears only session pointers whose owners were removed by a committed
 * workbench database reset. The settings file is validated before a
 * strict write so corrupt configuration is never mistaken for empty defaults.
 */
export function clearResetSessionHistoryConfigPointers(
  clearedSessionIds: readonly string[],
): AppConfig {
  const cleared = new Set(clearedSessionIds.filter((sessionId) => (
    typeof sessionId === 'string' && sessionId.length > 0
  )))
  const configPath = getConfigPath()
  if (cleared.size === 0 || !existsSync(configPath)) return loadConfig()

  const storedDocument = readStoredConfigDocument(configPath)
  if (storedDocument.status === 'invalid') {
    throw new Error('session_history_config_pointer_cleanup_unavailable')
  }

  const current = loadConfig()
  const clearLastSession = typeof current.lastSessionId === 'string'
    && cleared.has(current.lastSessionId)
  let workspacePointerCleared = false
  const workspaces = current.workspaces?.map((workspace) => {
    if (typeof workspace.sessionId !== 'string' || !cleared.has(workspace.sessionId)) {
      return workspace
    }
    workspacePointerCleared = true
    return { ...workspace, sessionId: null }
  })
  if (!clearLastSession && !workspacePointerCleared) return current

  const next = {
    ...current,
    ...(clearLastSession ? { lastSessionId: null } : {}),
    ...(workspacePointerCleared ? { workspaces } : {}),
  }
  writeConfigToDisk(next)
  return next
}

export type PersistHbsNewSessionPermissionModeResult =
  | Readonly<{
      ok: true
      modeId: HbsNewSessionPermissionModeId
    }>
  | Readonly<{
      ok: false
      modeId: HbsNewSessionPermissionModeId
      reasonCode: 'hbs_new_session_permission_mode_persistence_failed'
    }>

/**
 * Observable persistence path for the Main-owned safe new-session default.
 * Unlike the legacy generic save API, this never reports success after a
 * failed write and never overwrites an unreadable/corrupt settings file.
 */
export function persistHbsNewSessionPermissionMode(
  value: unknown,
  defaults?: Readonly<{
    profileId: HbsPermissionProfileId
    approvalPolicy: HbsApprovalPolicy
  }>,
): PersistHbsNewSessionPermissionModeResult {
  const modeId = normalizeHbsNewSessionPermissionModeId(value)
  if (inspectHbsNewSessionPermissionModePersistence() === 'unavailable') {
    return Object.freeze({
      ok: false,
      modeId,
      reasonCode: 'hbs_new_session_permission_mode_persistence_failed',
    })
  }
  try {
    writeConfigToDisk({
      ...loadConfig(),
      newSessionPermissionMode: modeId,
      newSessionApprovalReviewer: modeId === 'approve_for_me' ? 'reviewer' : 'user',
      ...(defaults
        ? {
            newSessionPermissionProfileId: normalizeHbsDefaultPermissionProfileId(
              defaults.profileId,
            ),
            newSessionApprovalPolicy: normalizeHbsApprovalPolicy(
              defaults.approvalPolicy,
            ),
          }
        : {}),
    })
    return Object.freeze({ ok: true, modeId })
  } catch (err) {
    console.error('[ConfigStore] 保存新会话权限模式失败:', err)
    return Object.freeze({
      ok: false,
      modeId,
      reasonCode: 'hbs_new_session_permission_mode_persistence_failed',
    })
  }
}

/**
 * Merge one settings-document commit. Main may synchronously prepare a batch
 * against the same current snapshot; preparation must not write or emit effects.
 * A thrown validation error commits nothing. This does not make other stores,
 * including credential files or Renderer preferences, part of the transaction.
 */
export function updateConfig(
  input: Partial<AppConfig> | ((current: Readonly<AppConfig>) => Partial<AppConfig>),
): AppConfig {
  const current = loadConfig()
  const updates = typeof input === 'function' ? input(current) : input
  const merged = { ...current, ...updates }
  merged.terminalDefaultShell = readTerminalDefaultShell(merged.terminalDefaultShell)
  merged.newSessionPermissionMode = normalizeOptionalHbsNewSessionPermissionMode(
    merged.newSessionPermissionMode,
  )
  merged.newSessionPermissionProfileId = normalizeHbsDefaultPermissionProfileId(
    merged.newSessionPermissionProfileId,
  )
  merged.newSessionApprovalPolicy = normalizeHbsApprovalPolicy(
    merged.newSessionApprovalPolicy,
  )
  merged.newSessionApprovalReviewer = normalizeHbsApprovalReviewer(
    merged.newSessionApprovalReviewer,
  )
  merged.fullAccessConfirmationGrant = normalizeHbsFullAccessConfirmationGrant(
    merged.fullAccessConfirmationGrant,
  )
  merged.features = normalizePreservedFeatureSettings(merged.features)
  merged.sandbox = normalizeHbsSandboxLocalSettings(merged.sandbox)
  merged.mcpToolApprovals = normalizeHbsMcpToolApprovals(
    merged.mcpToolApprovals,
  )
  merged.execPolicyAllowPrefixes = normalizeHbsExecPolicyAllowPrefixes(
    merged.execPolicyAllowPrefixes,
  )
  merged.execPolicyHostExecutables = normalizeHbsExecPolicyHostExecutables(
    merged.execPolicyHostExecutables,
  )
  merged.permissionRequestHooks = normalizeHbsPermissionRequestHooks(
    merged.permissionRequestHooks,
  )
  // 深合并 providers
  if (updates.providers) {
    merged.providers = { ...current.providers, ...updates.providers }
  }
  if (updates.agentProfiles) {
    merged.agentProfiles = migratePersonaPromptModules(normalizeAgentProfiles(updates.agentProfiles), resolveProfileAssetRoot({ config: merged.localSpace })).profiles.map((next) => {
      const prior = current.agentProfiles?.find(entry => entry.id === next.id)
      for (const kind of ['image', 'video'] as const) {
        const key = kind === 'image' ? 'imageGenerationParameters' : 'videoGenerationParameters'
        if (next[key] !== undefined && JSON.stringify(next[key]) !== JSON.stringify(prior?.[key])) {
          readGenerationParameters(kind, next[key], true)
        }
      }
      const profile = retainPresetPromptChoices(next, prior)
      if (profile.webSearchExecution !== undefined) return profile
      const previous = prior?.webSearchExecution
      return { ...profile, webSearchExecution: previous === undefined ? current.webSearchSettings?.execution : previous }
    })
  }
  if (updates.fileEditorPreferences) {
    merged.fileEditorPreferences = {
      ...current.fileEditorPreferences,
      ...updates.fileEditorPreferences,
      associations: { ...(updates.fileEditorPreferences.associations ?? {}) },
      resourceOverrides: { ...(updates.fileEditorPreferences.resourceOverrides ?? {}) },
    }
  }
  if (updates.trashSettings) {
    merged.trashSettings = normalizeTrashSettings({
      ...(current.trashSettings ?? {}),
      ...updates.trashSettings,
    })
  }
  if (updates.archiveSettings) {
    merged.archiveSettings = normalizeArchiveSettings({
      ...(current.archiveSettings ?? {}),
      ...updates.archiveSettings,
    })
  }
  if (updates.instructionPrediction) {
    merged.instructionPrediction = normalizeInstructionPredictionSettings({
      ...(current.instructionPrediction ?? {}),
      ...updates.instructionPrediction,
    })
  }
  if (updates.localSpace) {
    merged.localSpace = normalizeLocalSpaceConfig({
      ...(current.localSpace ?? {}),
      ...updates.localSpace,
    })
  }
  if (updates.webSearchSettings) {
    merged.webSearchSettings = normalizeWebSearchSettings({
      ...(current.webSearchSettings ?? {}),
      ...updates.webSearchSettings,
    }, true)
  }
  if (updates.runtimeContextPolicy) {
    merged.runtimeContextPolicy = normalizeRuntimeContextPolicy({
      ...(current.runtimeContextPolicy ?? {}),
      ...updates.runtimeContextPolicy,
    })
  }
  if (updates.fileExplorerExpandedPaths) {
    merged.fileExplorerExpandedPaths = {
      ...(current.fileExplorerExpandedPaths ?? {}),
      ...updates.fileExplorerExpandedPaths,
    }
  }
  if (updates.fileExplorerPinnedPaths) {
    merged.fileExplorerPinnedPaths = {
      ...(current.fileExplorerPinnedPaths ?? {}),
      ...updates.fileExplorerPinnedPaths,
    }
  }
  if (merged.orchestratorSettings !== undefined) {
    merged.orchestratorSettings = normalizeOrchestratorSettings(merged.orchestratorSettings)
  }
  writeConfigToDisk(merged, undefined, {
    updateProviders: updates.providers,
    updateWebSearchSettings: updates.webSearchSettings !== undefined,
    updateTerminalDefaultShell: Object.hasOwn(updates, 'terminalDefaultShell'),
  })
  return merged
}

export function loadRuntimeContextPolicy(): RuntimeContextPolicy {
  return normalizeRuntimeContextPolicy(loadConfig().runtimeContextPolicy)
}

export function saveRuntimeContextPolicy(policy: unknown): RuntimeContextPolicy {
  const normalized = normalizeRuntimeContextPolicy(policy)
  return updateConfig({ runtimeContextPolicy: { ...normalized, compaction: normalized.compaction } }).runtimeContextPolicy ?? normalized
}

export function loadAgentProfiles(): AgentProfile[] {
  return normalizeAgentProfiles(loadConfig().agentProfiles)
}

export function saveAgentProfiles(agentProfiles: unknown): AgentProfile[] {
  return updateConfig({
    agentProfiles: normalizeAgentProfiles(agentProfiles),
  }).agentProfiles ?? normalizeAgentProfiles(agentProfiles)
}

export function loadOrchestratorSettings(): OrchestratorSettings {
  return normalizeOrchestratorSettings(loadConfig().orchestratorSettings)
}

export function saveOrchestratorSettings(patch: unknown): OrchestratorSettings {
  const current = loadOrchestratorSettings()
  const next = applyOrchestratorSettingsUpdate(current, patch)
  return updateConfig({ orchestratorSettings: next }).orchestratorSettings ?? next
}

export function loadProductBootstrap(): ProductBootstrapState {
  const config = loadConfig()
  return {
    account: normalizeAccount(config.account),
    appearance: normalizeAppearance(config.appearance),
    windowBehavior: normalizeWindowBehavior(config.windowBehavior),
  }
}

/** Presentation defaults are ephemeral when the authoritative settings cannot be read. */
export function loadMainWindowPreferences(): Pick<ProductBootstrapState, 'appearance' | 'windowBehavior'> {
  try {
    const config = loadConfig(['appearance', 'windowBehavior'])
    return {
      appearance: normalizeAppearance(config.appearance),
      windowBehavior: normalizeWindowBehavior(config.windowBehavior),
    }
  } catch (error) {
    console.warn('[ConfigStore] Window preferences unavailable:', error)
    return {
      appearance: normalizeAppearance(undefined),
      windowBehavior: normalizeWindowBehavior(undefined),
    }
  }
}

export function loadLocalePreference(): LocalePreference {
  return normalizeLocalePreference(loadConfig().localePreference)
}

export function saveLocalePreference(localePreference: LocalePreference): LocalePreference {
  const next = updateConfig({
    localePreference: normalizeLocalePreference(localePreference),
  })
  return normalizeLocalePreference(next.localePreference)
}

export function loadPlanProjectPath(): string | null {
  return normalizePlanProjectPath(loadConfig().planProjectPath)
}

export function loadPlanProjectPathHistory(): string[] {
  const config = loadConfig()
  return normalizePlanProjectPathHistory(config.planProjectPathHistory, config.planProjectPath)
}

export function removePlanProjectPathHistoryEntry(planProjectPath: string | null | undefined): string[] {
  const targetPathKey = normalizePlanProjectPathKey(planProjectPath)
  if (!targetPathKey) {
    return loadPlanProjectPathHistory()
  }

  const config = loadConfig()
  const currentPath = normalizePlanProjectPath(config.planProjectPath)
  const nextHistory = normalizePlanProjectPathHistory(config.planProjectPathHistory, config.planProjectPath)
    .filter((pathEntry) => normalizePlanProjectPathKey(pathEntry) !== targetPathKey)
  const nextCurrentPath = normalizePlanProjectPathKey(currentPath) === targetPathKey ? null : currentPath
  updateConfig({
    planProjectPath: nextCurrentPath,
    planProjectPathHistory: nextHistory,
  })
  return loadPlanProjectPathHistory()
}

export function savePlanProjectPath(planProjectPath: string | null | undefined): string | null {
  const normalizedPath = normalizePlanProjectPath(planProjectPath)
  const current = loadConfig(['planProjectPath', 'planProjectPathHistory'])
  const currentPath = normalizePlanProjectPath(current.planProjectPath)
  const currentHistory = normalizePlanProjectPathHistory(current.planProjectPathHistory, currentPath)
  const nextHistory = normalizedPath
    ? normalizePlanProjectPathHistory(currentHistory, normalizedPath)
    : currentHistory
  if (
    currentPath === normalizedPath
    && nextHistory.length === currentHistory.length
    && nextHistory.every((entry, index) => entry === currentHistory[index])
  ) {
    return currentPath
  }
  const next = updateConfig({
    planProjectPath: normalizedPath,
    planProjectPathHistory: nextHistory,
  })
  return normalizePlanProjectPath(next.planProjectPath)
}

export function loadTrashSettings(): TrashSettingsDto {
  return toTrashSettingsDto(loadConfig().trashSettings)
}

export function saveTrashSettings(updates: TrashSettingsUpdatePayload): TrashSettingsDto {
  const current = loadConfig().trashSettings ?? DEFAULT_CONFIG.trashSettings
  const next = updateConfig({
    trashSettings: normalizeTrashSettings({
      ...(current ?? {}),
      ...updates,
    }),
  })
  return toTrashSettingsDto(next.trashSettings)
}

export function loadArchiveSettings(): ArchiveSettingsDto {
  return toArchiveSettingsDto(loadConfig().archiveSettings)
}

export function saveArchiveSettings(updates: ArchiveSettingsUpdatePayload): ArchiveSettingsDto {
  const current = loadConfig().archiveSettings ?? DEFAULT_CONFIG.archiveSettings
  const next = updateConfig({
    archiveSettings: normalizeArchiveSettings({
      ...(current ?? {}),
      ...updates,
    }),
  })
  return toArchiveSettingsDto(next.archiveSettings)
}

export function loadInstructionPredictionSettings(): InstructionPredictionSettings {
  return normalizeInstructionPredictionSettings(loadConfig(['instructionPrediction']).instructionPrediction)
}

export async function loadInstructionPredictionSettingsAsync(): Promise<InstructionPredictionSettings> {
  const currentPath = async () => path.join(await resolveAppStorageBaseDirAsync(), '.config', 'settings.json')
  const config = await readSelectedConfigAsync(await currentPath(), ['instructionPrediction'], currentPath)
  return normalizeInstructionPredictionSettings(config.instructionPrediction)
}

export function saveInstructionPredictionSettings(
  updates: InstructionPredictionSettingsPatch,
): InstructionPredictionSettings {
  const next = updateConfig((current) => ({
    instructionPrediction: patchInstructionPredictionSettings(current.instructionPrediction, updates),
  }))
  return normalizeInstructionPredictionSettings(next.instructionPrediction)
}

export function loadWebSearchSettings(): WebSearchSettingsDto {
  const config = loadConfig()
  return toWebSearchSettingsDto(config.webSearchSettings, config)
}

export function loadModalitySettings(): ModalitySettingsSnapshotDto {
  return toModalitySettingsSnapshotDto(loadConfig())
}

export function saveModalitySettings(rawUpdates: unknown): ModalitySettingsSnapshotDto {
  if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
    throw new TypeError('modality_settings_update_invalid')
  }
  const updates = rawUpdates as Record<string, unknown>
  if (Object.keys(updates).some((key) => key !== 'videoGeneration' && key !== 'audioGeneration' && key !== 'model3dGeneration' && key !== 'imageGeneration' && key !== 'voice')) {
    throw new TypeError('modality_settings_update_invalid')
  }
  const current = loadConfig()
  const patch = prepareModalitySettingsUpdate(updates, current, readCurrentConfigDocument())
  const next = Object.keys(patch).length > 0 ? updateConfig(patch) : current
  return toModalitySettingsSnapshotDto(next)
}

/** Explicit settings action; ordinary settings projections never include secrets. */
export function readWebSearchApiKey(providerId: unknown): string | null {
  if (!isWebSearchProviderId(providerId) || providerId === 'disabled') {
    throw new Error('web_search_provider_invalid')
  }
  loadConfig()
  return findWebSearchSecret(providerId)?.apiKey ?? null
}

export function saveWebSearchSettings(updates: WebSearchSettingsUpdatePayload): WebSearchSettingsDto {
  // Complete any available credential migration before examining the durable
  // rows. A blocked row's safe display projection cannot authorize a repair.
  const current = loadConfig().webSearchSettings
  const plan = applyWebSearchSettingsUpdate(readCurrentConfigDocument().webSearchSettings ?? current, updates)
  const secretPersistence = prepareConfigWebSearchSecretPersistence(plan.secretMutations)
  let next: AppConfig
  try {
    next = updateConfig({ webSearchSettings: plan.settings })
  } catch (error) {
    try {
      secretPersistence.rollback()
    } catch (rollbackError) {
      throw new ConfigStorePersistenceError(
        'config_store_write_failed',
        new AggregateError([error, rollbackError], 'Web Search secret rollback failed.'),
      )
    }
    throw error
  }
  return toWebSearchSettingsDto(next.webSearchSettings, next)
}

/** Non-secret settings route uses the same preparation as the dedicated search settings owner. */
export function preparePublicWebSearchSettings(current: Readonly<AppConfig>, values: Readonly<Record<string, unknown>>): Partial<AppConfig> {
  const updates: WebSearchSettingsUpdatePayload = {}
  const provider = values['webSearchSettings.activeProviderId']
  if (provider !== undefined) {
    if (!isWebSearchProviderId(provider)) throw new Error('web_search_provider_invalid')
    updates.activeProviderId = provider
  }
  const execution = values['webSearchSettings.execution']
  if (execution !== undefined) {
    const normalized = normalizeWebSearchExecutionPreference(execution)
    if (!normalized) throw new Error('web_search_execution_invalid')
    updates.execution = normalized
  }
  const providers = values['webSearchSettings.providers']
  if (providers !== undefined) {
    if (!Array.isArray(providers)) throw new Error('web_search_providers_invalid')
    const currentRows = buildRuntimeWebSearchSettings(current.webSearchSettings).providerConfigs
    updates.providers = providers.flatMap((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('web_search_provider_invalid')
      const row = raw as Record<string, unknown>
      // Effective endpoint is read-only projection data, like endpointHost. Preserve round-trips for approval/undo without applying it as an override.
      if (Object.keys(row).some(key => !['providerId', 'status', 'maxResults', 'region', 'displayName', 'hasApiKey', 'hasDedicatedApiKey', 'reusesChannelApiKey', 'runtimeAvailable', 'configurationIssue', 'endpoint', 'endpointHost', 'audit'].includes(key))) throw new Error('web_search_public_configuration_only')
      if (!isWebSearchProviderId(row.providerId) || row.status !== undefined && row.status !== 'enabled' && row.status !== 'disabled'
        || row.maxResults !== undefined && (typeof row.maxResults !== 'number' || !Number.isInteger(row.maxResults) || row.maxResults < 1)
        || row.region !== undefined && typeof row.region !== 'string') throw new Error('web_search_provider_invalid')
      const previous = currentRows.find(config => config.providerId === row.providerId)
      if (previous && (row.status === undefined || row.status === previous.status)
        && (row.maxResults === undefined || row.maxResults === previous.maxResults)
        && (row.region === undefined || row.region === previous.region)) return []
      return [{ providerId: row.providerId, ...(row.status === undefined ? {} : { status: row.status }),
        ...(typeof row.maxResults === 'number' ? { maxResults: row.maxResults } : {}), ...(typeof row.region === 'string' ? { region: row.region } : {}) }]
    })
  }
  return { webSearchSettings: applyWebSearchSettingsUpdate(readCurrentConfigDocument().webSearchSettings ?? current.webSearchSettings, updates).settings }
}

export async function testWebSearchConnection(options: {
  providerId?: WebSearchProviderId
  providerRegistry?: RuntimeWebSearchProviderRegistry
  signal?: AbortSignal
} = {}): Promise<WebSearchConnectionTestDto> {
  const startedAt = Date.now()
  const testedAt = new Date().toISOString()
  const currentConfig = loadConfig()
  const stored = currentConfig.webSearchSettings
  const settings = buildRuntimeWebSearchSettings(stored, currentConfig)
  const selectedProviderId = (options.providerId ?? settings.activeProviderId) as WebSearchProviderId
  const configurationIssue = stored?.providerConfigs?.find(config => config.providerId === selectedProviderId)?.configurationIssue
  if (configurationIssue) return {
    status: 'blocked', category: 'blocked', reasonCode: configurationIssue, providerId: selectedProviderId,
    safeSummary: 'The selected Web Search service has invalid saved settings.',
    durationMs: Math.max(0, Date.now() - startedAt), testedAt,
  }
  const result = await runInternalRuntimeWebSearch({
    signal: options.signal,
    query: WEB_SEARCH_CONNECTION_TEST_QUERY,
    maxResults: 1,
    providerSettings: options.providerId === undefined ? settings : { ...settings, activeProviderId: options.providerId },
    ...(options.providerRegistry ? { providerRegistry: options.providerRegistry } : {}),
    secretResolver: ({ providerId, apiKeyRef }) => lookupRuntimeWebSearchSecretFromConfig({
      providerId,
      apiKeyRef,
    }),
  })
  return toWebSearchConnectionTestDto(result, {
    durationMs: Math.max(0, Date.now() - startedAt),
    testedAt,
  })
}

export function loadRuntimeWebSearchProviderSettingsFromConfig(): RuntimeWebSearchProviderSettings {
  const currentConfig = loadConfig()
  return buildRuntimeWebSearchSettings(currentConfig.webSearchSettings, currentConfig)
}

export function lookupRuntimeWebSearchSecretFromConfig(input: {
  providerId: RuntimeWebSearchKnownProviderId
  apiKeyRef?: string
}): RuntimeWebSearchSecretLookupDecision {
  if (!input.apiKeyRef) {
    return {
      status: 'blocked',
      reasonCode: 'web_search_secret_ref_required',
      safeSummary: 'Enabled Web Search providers must resolve a host-owned apiKeyRef before execution.',
      nextAllowedActions: [
        'Configure Web Search from Settings.',
        'Store API keys through the host secret store only.',
      ],
    }
  }
  const parsed = parseRuntimeWebSearchSecretRef(input.apiKeyRef, input.providerId)
  if (!parsed) {
    return {
      status: 'blocked',
      reasonCode: parseRuntimeWebSearchSecretRef(input.apiKeyRef)
        ? 'web_search_secret_ref_mismatch'
        : 'web_search_secret_ref_blocked',
      safeSummary: 'Web search secret refs must use the provider-scoped secret:web-search:<provider>:<id> shape.',
      nextAllowedActions: [
        'Configure Web Search from Settings.',
        'Store API keys through the host secret store only.',
      ],
    }
  }
  let stored: ReturnType<typeof findWebSearchSecret>
  try { stored = findWebSearchSecret(parsed.providerId, parsed.secretId) }
  catch {
    return {
      status: 'blocked', reasonCode: 'web_search_secret_store_unavailable',
      safeSummary: 'The host could not read the Web Search credential store.',
      nextAllowedActions: ['Restore access to the credential store and retry.'],
    }
  }
  if (!stored) {
    if (parsed.providerId === 'deepseek') {
      const channelKey = resolveOfficialDeepSeekChannelApiKey(loadConfig())
      if (channelKey) {
        return {
          status: 'resolved',
          providerId: parsed.providerId,
          apiKey: channelKey,
        }
      }
    }
    return {
      status: 'blocked',
      reasonCode: 'web_search_secret_not_found',
      safeSummary: 'The configured Web Search API key is not available in the host secret store.',
      nextAllowedActions: [
        'Open Settings and save a Web Search API key for the selected provider.',
      ],
    }
  }
  return {
    status: 'resolved',
    providerId: parsed.providerId,
    apiKey: stored.apiKey,
  }
}

function toWebSearchConnectionTestDto(
  result: RuntimeWebSearchExecutorResult,
  timing: { durationMs: number; testedAt: string },
): WebSearchConnectionTestDto {
  const providerId = result.provider && isWebSearchProviderId(result.provider.providerId)
    ? result.provider.providerId
    : undefined
  const safeSummary = result.status === 'completed'
    ? 'Web Search provider connection test completed.'
    : result.safeSummary
  return {
    status: result.status,
    category: classifyWebSearchConnectionTest(result),
    reasonCode: result.reasonCode,
    safeSummary,
    ...(providerId ? { providerId } : {}),
    ...(result.provider?.displayName ? { providerDisplayName: result.provider.displayName } : {}),
    ...(result.status === 'completed' ? { resultCount: result.resultCount } : {}),
    durationMs: Math.max(0, Math.trunc(timing.durationMs)),
    testedAt: timing.testedAt,
  }
}

function classifyWebSearchConnectionTest(
  result: RuntimeWebSearchExecutorResult,
): WebSearchConnectionTestCategory {
  if (result.status === 'completed') return 'ok'
  if (result.status === 'disabled') return 'disabled'
  switch (result.reasonCode) {
    case 'web_search_secret_not_found':
    case 'web_search_secret_ref_required':
    case 'web_search_provider_config_key_ref_required':
      return 'missing_key'
    case 'web_search_provider_auth_failed':
      return 'auth'
    case 'web_search_provider_quota_exceeded':
      return 'quota'
    case 'web_search_provider_rate_limited':
      return 'rate_limited'
    case 'web_search_provider_network_failed':
      return 'network'
    case 'web_search_provider_unavailable':
    case 'web_search_secret_store_unavailable':
      return 'unavailable'
    case 'web_search_provider_malformed_response':
      return 'malformed'
    default:
      return result.status === 'blocked' ? 'blocked' : 'failed'
  }
}

export interface AppUpdatePreferences {
  readonly allowPrerelease: boolean
}

function normalizeAppUpdatePreferences(value: unknown): AppUpdatePreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { allowPrerelease: false }
  }
  const raw = value as Record<string, unknown>
  return {
    allowPrerelease: raw.allowPrerelease === true,
  }
}

export function loadAppUpdatePreferences(): AppUpdatePreferences {
  try {
    const config = loadConfig(['appUpdates'])
    return normalizeAppUpdatePreferences(config.appUpdates)
  } catch {
    return { allowPrerelease: false }
  }
}

export function updateAppUpdatePreferences(
  updates: Partial<AppUpdatePreferences>,
): AppUpdatePreferences {
  const next = updateConfig((current) => ({
    appUpdates: normalizeAppUpdatePreferences({
      ...normalizeAppUpdatePreferences(current.appUpdates),
      ...(typeof updates.allowPrerelease === 'boolean' ? { allowPrerelease: updates.allowPrerelease } : {}),
    }),
  }))
  return normalizeAppUpdatePreferences(next.appUpdates)
}

export function updateProductBootstrap(updates: ProductBootstrapUpdate): ProductBootstrapState {
  if (updates.windowBehavior && Object.hasOwn(updates.windowBehavior, 'hardwareAccelerationEnabled')
    && typeof updates.windowBehavior.hardwareAccelerationEnabled !== 'boolean') throw new TypeError('invalid_hardware_acceleration')
  if (updates.windowBehavior && Object.hasOwn(updates.windowBehavior, 'startupSessionBehavior')
    && updates.windowBehavior.startupSessionBehavior !== 'new_session'
    && updates.windowBehavior.startupSessionBehavior !== 'restore_last') throw new TypeError('invalid_startup_session_behavior')
  const account = updates.account
  if (account?.localProfileAvatar != null && !isLocalAvatarDataUrl(account.localProfileAvatar)) throw new TypeError('invalid_local_avatar')
  if (account?.localProfileUsername !== undefined && typeof account.localProfileUsername !== 'string') throw new TypeError('invalid_local_username')
  if (account?.localProfileEmail !== undefined) {
    const email = account.localProfileEmail
    if (typeof email !== 'string' || (email.trim() && !isProfileEmail(email.trim()))) throw new TypeError('invalid_profile_email')
  }
  const next = updateConfig((current) => ({
    account: normalizeAccount({
      ...current.account,
      ...(updates.account ?? {}),
    }),
    appearance: normalizeAppearance({
      ...current.appearance,
      ...(updates.appearance ?? {}),
    }),
    windowBehavior: normalizeWindowBehavior({
      ...current.windowBehavior,
      ...(updates.windowBehavior ?? {}),
    }),
  }))

  return {
    account: normalizeAccount(next.account),
    appearance: normalizeAppearance(next.appearance),
    windowBehavior: normalizeWindowBehavior(next.windowBehavior),
  }
}
