// SPDX-License-Identifier: MPL-2.0
import { mediaCapturePreferences, patchMediaCapturePreferences } from '@shared/settings/mediaCapture'
import { LOCAL_RUNTIME_CHANNEL } from '@shared/contracts/localRuntime'
import { controlLocalRuntime } from '../../services/providers/local/runtime-control'
import { REGEX_RULES_CHANNELS } from '@shared/regex'
import { exportRegexRules, getRegexRules, importRegexRules, updateRegexRules, validateRegexRulesImportJson } from '../../services/config/regex-rules-settings'
import { credentialPlatform } from '../../services/host/platform-composition'
import { app, clipboard, ipcMain, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_COMPACTION_INSTRUCTION } from '@hongbaoshu/harness-core'
import { ORCHESTRATOR_SETTINGS_CHANNELS } from '@shared/agents/orchestratorSettings'
import { ensureLocaleMessagesLoaded, isAppLocale, type LocalePreference } from '@shared/i18n/core'
import { APP_BUILD_INFO_CHANNEL } from '@shared/app/appBuildInfo'
import { isLocalAvatarDataUrl, PROFILE_AVATAR_MAX_EDGE, type ProductBootstrapState, type ProductBootstrapUpdate } from '@shared/app/productBootstrap'
import { readImageSharpMetadata } from '../../services/providers/assets/sharp-runtime'
import { isProviderIconDataUrl, PROVIDER_ICON_MAX_EDGE, type ProviderConfigUpdate } from '@shared/contracts/providerConfig'
import type { ProviderOAuthLoginOptions, ProviderOAuthLoginResult } from '@shared/providers/providerOAuth'
import { parseWebSearchConnectionTestRequest } from '@shared/contracts/webSearch'
import { MODALITY_SETTINGS_CHANNELS, type DiscoveredModalityCatalogDto } from '@shared/contracts/modalityRouting'
import type { ConfigAckPayload } from '@shared/chat/workbenchMessageProtocol'
import type { ArchiveSettingsUpdatePayload, WebSearchSettingsUpdatePayload } from '@shared/chat/workbenchProtocol'
import { RUNTIME_CONTEXT_DEFAULTS_CHANNEL } from '@shared/runtime/runtimeContextDefaults'
import { AGENT_CONTEXT_PREVIEW_CHANNEL } from '@shared/agents/agentContextPreview'
import { WORKSPACE_CONTEXT_SUMMARY_CHANNEL } from '@shared/workspace/workspaceContextSummary'
import { DRAFT_PROMPT_PREVIEW_CHANNEL } from '@shared/runtime/runtimeContextLedgerContract'
import { previewDraftPromptContext } from '../../services/harness/prompts/draft-prompt-context'
import { MODEL_TUNING_CHANNELS, validateModelTuningImport } from '@shared/prompts/modelTuning'
import { exportModelTuning, getModelTuning, importModelTuning, updateModelTuning } from '../../services/config/model-tuning-settings'
import { readAgentContextPreview } from '../../services/harness/context/agent-context-preview'
import { readWorkspaceContextSummary } from '../../services/workspace/workspace-context-summary'
import type { RuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { SETTINGS_CHANGED_CHANNEL, type SettingsChangedEvent } from '@shared/settings/settingsOperations'
import { listInstalledSystemFonts } from '../../services/config/system-fonts'
import {
  loadAgentProfiles, loadArchiveSettings, loadConfig, loadLocalePreference, loadModalitySettings, loadOrchestratorSettings, loadPlanProjectPath,
  loadPlanProjectPathHistory, loadProductBootstrap, loadRuntimeContextPolicy, loadWebSearchSettings, withConfigAfterPendingWrites,
  readWebSearchApiKey, removePlanProjectPathHistoryEntry, saveAgentProfiles, saveArchiveSettings,
  saveLocalePreference, saveModalitySettings, saveOrchestratorSettings, savePlanProjectPath, saveRuntimeContextPolicy,
  saveWebSearchSettings, testWebSearchConnection, updateConfig, updateProductBootstrap, saveLastSessionId,
} from '../../services/config/config-store'
import { applyProviderConfiguration, applyProviderOAuthLogin, copyProviderApiKey, normalizeModelAllowlist, projectConfigForRenderer, removeProviderOAuthAccount } from '../../services/config/provider-configuration-store'
import { ProviderManagementService, installProviderManagementService } from '../../services/config/provider-management'
import { PROVIDER_MODEL_CATALOG_CHANNELS } from '@shared/providers/providerModelCatalog'
import { readModelGovernanceRequest } from '@shared/providers/providerModelGovernance'
import { governProviderModel, observeModelPolicyChanges, verifySavedModel } from '../../services/config/model-governance'
import { modalityProviderCandidates } from '../../services/extensions/extension-modality-provider'
import { resolveVideoRoute, videoChannelCandidates } from '../../services/tools/video-generation/runtime-video-generation-service'
import { resolveModel3dRoute } from '../../services/tools/model3d-generation/model3d-routing'
import { discoverModalityCatalog } from '../../services/providers/catalog/modality-model-discovery'
import { previewAutomaticModalityModels } from '../../services/providers/catalog/agent-model-routes'
import { AgentManagementService, installAgentManagementService } from '../../services/config/agent-management'
import { AGENT_MANAGEMENT_CHANGED_CHANNEL, type AgentManagementChanged } from '@shared/contracts/agentManagement'
import { resolveHostAppBuildInfo } from '../../main/app-build-info'
import { readHostAssetInventory, writeHostAssetManifest, deleteHostAssetManifest } from '../../services/assets/host-asset-inventory'
import { loadSubagentProfiles, saveSubagentProfiles } from '../../services/harness/agents/subagent-configuration'
import { getSessionUpdatedAt, getSessionById, getSessionMetadata, patchMainSessionMetadataFields } from '../../services/persistence/database/app-database'
import { resolveAppStorageBaseDir } from '../../services/persistence/app-storage-paths'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY, PROVIDER_RESPONSE_RECORDING_CHANNELS } from '@shared/providers/providerResponseRecording'
import { ProviderResponseRecordingService, installProviderResponseRecordingService } from '../../services/providers/diagnostics/provider-response-recording'
import { patchMainOwnedSessionState } from '../../services/persistence/main-owned-session-state-service'
import { normalizeRendererSafeSessionMetadata } from '../../services/persistence/main-owned-session-service'
import { OPENAI_CODEX_PROVIDER_ID } from '../../services/providers/auth/openai-codex-oauth'
import { isProviderOAuthId, type ProviderOAuthId } from '../../services/providers/auth/provider-oauth'
import { loginProviderOAuth } from '../../services/providers/auth/provider-oauth-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { resolveMainOwnedRegisteredWorkspace, type MainOwnedWorkspaceAuthorityDependencies } from '../../services/workspace/files/workspace-filesystem-authority-composition'
export { projectConfigForRenderer } from '../../services/config/provider-configuration-store'
export type { RendererAppConfig } from '../../services/config/provider-configuration-store'

function normalizeCliModelAllowlist(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object') return {}
  const result: Record<string, string[]> = {}
  for (const [backendId, allowlist] of Object.entries(value)) {
    result[backendId] = normalizeModelAllowlist(allowlist)
  }
  return result
}

function readOAuthLoginOptions(value: unknown): ProviderOAuthLoginOptions {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('provider_oauth_login_options_invalid')
  const input = value as Record<string, unknown>
  if (input.method !== undefined && input.method !== 'browser' && input.method !== 'device_code') throw new Error('provider_oauth_login_method_invalid')
  if (input.operationId !== undefined && (typeof input.operationId !== 'string' || !input.operationId.trim())) throw new Error('provider_oauth_operation_id_invalid')
  return { method: input.method, operationId: input.operationId as string | undefined }
}

function safeSendToWindow(
  windowGetter: () => BrowserWindow | null,
  channel: string,
  payload: unknown,
) {
  try {
    const win = windowGetter()
    if (!win || win.isDestroyed?.() === true || win.webContents?.isDestroyed?.() === true) return
    win.webContents?.send(channel, payload)
  } catch {
    // Persisted configuration/OAuth state remains authoritative if the window closes mid-send.
  }
}

function emitConfigAck(
  windowGetter: () => BrowserWindow | null,
  modelCatalogInvalidated: boolean,
) {
  const ack: ConfigAckPayload = {
    success: true,
    message: '配置成功',
    modelCatalogInvalidated,
  }
  safeSendToWindow(windowGetter, 'config:ack', ack)
}

async function verifyLocalAvatar(value: unknown) {
  if (!isLocalAvatarDataUrl(value)) throw new TypeError('invalid_local_avatar')
  const bytes = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64')
  const { format, width, height } = await readImageSharpMetadata(bytes)
  if (!value.startsWith(`data:image/${format};`) || !width || !height
    || width > PROFILE_AVATAR_MAX_EDGE || height > PROFILE_AVATAR_MAX_EDGE) {
    throw new TypeError('invalid_local_avatar')
  }
}

async function verifyProviderCustomIcon(value: unknown) {
  if (!isProviderIconDataUrl(value)) throw new TypeError('provider_custom_icon_invalid')
  const bytes = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64')
  const { format, width, height } = await readImageSharpMetadata(bytes)
  if (!value.startsWith(`data:image/${format};`) || !width || !height
    || width > PROVIDER_ICON_MAX_EDGE || height > PROVIDER_ICON_MAX_EDGE) {
    throw new TypeError('provider_custom_icon_invalid')
  }
}

export interface ConfigHandlerDependencies {
  readonly hardwareAccelerationAtStartup?: ProductBootstrapState['hardwareAccelerationAtStartup']
  readonly workspaceAuthority?: MainOwnedWorkspaceAuthorityDependencies
  readonly liveIslandWindow?: () => BrowserWindow | null
  readonly onProductBootstrapChanged?: (snapshot: ReturnType<typeof loadProductBootstrap>) => void
  readonly onLocalePreferenceChanged?: (preference: LocalePreference) => void
}

export function registerConfigHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  dependencies: ConfigHandlerDependencies = {},
) {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ) => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      const localeRead = channel === 'config:locale-preference:get' || channel === 'config:system-languages:get'
      const island = localeRead ? dependencies.liveIslandWindow?.() : null
      assertHostPinnedMainFrame(event, island && event.sender === island.webContents ? () => island : windowGetter, hostPinnedAppLocation)
      return listener(event, ...args)
    })
  }

  const responseRecording = new ProviderResponseRecordingService({
    directory: () => path.join(resolveAppStorageBaseDir(), '.config', 'diagnostics', 'provider-responses'),
    readSession: id => {
      const session = getSessionById(id)
      if (!session) throw new Error('session_not_found')
      return session.metadata ?? {}
    },
    writePreference: (id, preference) => { patchMainSessionMetadataFields(id, { set: { [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: preference } }) },
    openDirectory: async directory => { const error = await shell.openPath(directory); if (error) throw new Error(error) },
  })
  const stopResponseRecording = installProviderResponseRecordingService(responseRecording)
  handle(PROVIDER_RESPONSE_RECORDING_CHANNELS.get, (_event, input: unknown) => responseRecording.get(input))
  handle(PROVIDER_RESPONSE_RECORDING_CHANNELS.set, (_event, input: unknown) => responseRecording.set(input))
  handle(PROVIDER_RESPONSE_RECORDING_CHANNELS.open, (_event, input: unknown) => responseRecording.open(input))

  const stopModelPolicies = observeModelPolicyChanges()
  handle(PROVIDER_MODEL_CATALOG_CHANNELS.governance, async (_event, raw: unknown) => {
    const input = readModelGovernanceRequest(raw)
    const snapshot = await governProviderModel(input)
    if (input.action === 'save') emitConfigAck(windowGetter, true)
    return snapshot
  })
  const providerManagement = new ProviderManagementService({
    changed: () => emitConfigAck(windowGetter, true),
    verify: (provider, model, keyId, signal, item) => verifySavedModel({ provider, model, keyId }, signal, item),
    readSelection: sessionId => {
      const metadata = getSessionMetadata(sessionId)
      return { model: metadata?.preferredModelId, provider: metadata?.preferredApiProvider, backend: metadata?.preferredBackendType }
    },
    selectModel: (sessionId, provider, model) => {
      const updatedAt = getSessionUpdatedAt(sessionId)
      if (updatedAt === undefined) throw new Error('provider_selection_session_missing')
      const selectionId = 'api_' + provider + '::' + model
      const result = patchMainOwnedSessionState({ sessionId, returnMetadata: false, touchUpdatedAt: true, patch: { set: {
        preferredBackendType: 'native_agent', preferredApiProvider: provider, preferredModelId: selectionId,
        preferredModelLabel: model, preferredProviderLabel: provider,
      } } }, { now: () => Math.max(Date.now(), updatedAt + 1) })
      const selection = { sessionId, provider, model, selectionId, updatedAt: result.updatedAt }
      const ack: ConfigAckPayload = { success: true, message: '模型选择已保存，下一轮生效', modelCatalogInvalidated: false, modelSelection: selection }
      safeSendToWindow(windowGetter, 'config:ack', ack)
      return selection
    },
  })
  const stopProviderManagement = installProviderManagementService(providerManagement)
  const stopAgentManagement = installAgentManagementService(new AgentManagementService({
    inventory: readHostAssetInventory,
    writeModule: (input, guard) => writeHostAssetManifest(input, windowGetter, guard),
    deleteModule: async (input, guard) => deleteHostAssetManifest(input, guard),
    readSession: sessionId => {
      const session = getSessionById(sessionId)
      if (!session) throw new Error('agent_configuration_session_missing')
      return session.metadata ?? {}
    },
    patchSession: (sessionId, set, remove) => {
      const session = getSessionById(sessionId)
      if (!session) throw new Error('agent_configuration_session_missing')
      const metadata = session.metadata ?? {}
      const before = Object.fromEntries([...Object.keys(set), ...remove].map(key => [key, metadata[key]]))
      const saved = patchMainOwnedSessionState({ sessionId, returnMetadata: false, patch: { set: normalizeRendererSafeSessionMetadata(set) ?? {}, remove }, touchUpdatedAt: true }, { now: () => Math.max(Date.now(), session.updatedAt + 1) })
      return { sessionId, updatedAt: saved.updatedAt, before, set, remove }
    },
    changed: event => {
      if (event.target === 'regex') safeSendToWindow(windowGetter, REGEX_RULES_CHANNELS.changed, getRegexRules())
      safeSendToWindow(windowGetter, AGENT_MANAGEMENT_CHANGED_CHANNEL, event)
    },
  }))

  handle('app:version', () => app.getVersion())
  handle(APP_BUILD_INFO_CHANNEL, () => ({ ...resolveHostAppBuildInfo({ version: app.getVersion() }), packaged: app.isPackaged }))

  handle('config:load', event => withConfigAfterPendingWrites(undefined, config => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return projectConfigForRenderer(config)
  }))

  handle('config:last-session:get', () => loadConfig().lastSessionId ?? null)

  handle('config:last-session:set', (_event, sessionId: unknown) => saveLastSessionId(sessionId, id => getSessionUpdatedAt(id) !== undefined))

  handle('config:agent-profiles:load', () => loadAgentProfiles())
  handle('config:subagent-profiles:load', () => loadSubagentProfiles())
  handle('config:subagent-profiles:save', (_event, input: unknown) => saveSubagentProfiles(input))

  handle('config:agent-profiles:save', (_event, agentProfiles: unknown) => {
    const profiles = saveAgentProfiles(agentProfiles)
    safeSendToWindow(windowGetter, AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'profile' } satisfies AgentManagementChanged)
    return profiles
  })
  handle(ORCHESTRATOR_SETTINGS_CHANNELS.get, () => loadOrchestratorSettings())
  handle(ORCHESTRATOR_SETTINGS_CHANNELS.set, (_event, updates: unknown) => {
    const saved = saveOrchestratorSettings(updates)
    safeSendToWindow(windowGetter, ORCHESTRATOR_SETTINGS_CHANNELS.changed, saved)
    emitConfigAck(windowGetter, false)
    return saved
  })

  const withStartupGraphics = (state: ProductBootstrapState) => dependencies.hardwareAccelerationAtStartup === undefined
    ? state : { ...state, hardwareAccelerationAtStartup: dependencies.hardwareAccelerationAtStartup }
  handle('config:product-bootstrap:get', () => {
    const state = withStartupGraphics(loadProductBootstrap())
    return credentialPlatform.linuxStorage(safeStorage) === 'basic_text'
      ? { ...state, linuxBasicStorage: true }
      : state
  })
  handle('config:system-fonts:list', () => listInstalledSystemFonts())

  handle('config:product-bootstrap:update', (event, input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('invalid_bootstrap_update')
    const updates: ProductBootstrapUpdate = {}
    for (const key of ['account', 'appearance', 'windowBehavior'] as const) {
      const patch = (input as Record<string, unknown>)[key]
      if (patch === undefined) continue
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('invalid_bootstrap_update')
      updates[key] = patch
    }
    const apply = () => {
      const snapshot = withStartupGraphics(updateProductBootstrap(updates))
      dependencies.onProductBootstrapChanged?.(snapshot)
      return snapshot
    }
    const avatar = updates.account?.localProfileAvatar
    if (avatar == null) return apply()
    return verifyLocalAvatar(avatar).then(() => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return apply()
    })
  })

  handle('config:locale-preference:get', () => loadLocalePreference())

  handle('config:system-languages:get', () => {
    const preferred = typeof app.getPreferredSystemLanguages === 'function'
      ? app.getPreferredSystemLanguages()
      : []
    const cleaned = Array.isArray(preferred)
      ? preferred.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : []
    if (cleaned.length > 0) return cleaned
    const fallback = typeof app.getLocale === 'function' ? app.getLocale() : ''
    return typeof fallback === 'string' && fallback.trim().length > 0 ? [fallback.trim()] : []
  })

  handle('config:locale-preference:set', (_event, localePreference: LocalePreference) => {
    const saved = saveLocalePreference(localePreference)
    if (isAppLocale(saved)) {
      void ensureLocaleMessagesLoaded(saved).catch(() => {})
    }
    safeSendToWindow(windowGetter, SETTINGS_CHANGED_CHANNEL, {
      keys: ['localePreference'], values: { localePreference: saved },
    } satisfies SettingsChangedEvent)
    dependencies.onLocalePreferenceChanged?.(saved)
    return saved
  })

  handle('config:plan-project-path:get', () => loadPlanProjectPath())

  handle('config:plan-project-path-history:get', () => loadPlanProjectPathHistory())

  handle('config:plan-project-path-history:remove', (_event, planProjectPath: string | null) => {
    return removePlanProjectPathHistoryEntry(planProjectPath)
  })

  handle('config:plan-project-path:set', (_event, planProjectPath: string | null) => {
    if (planProjectPath === null || (typeof planProjectPath === 'string' && !planProjectPath.trim())) {
      return savePlanProjectPath(null)
    }
    if (!dependencies.workspaceAuthority) {
      throw new Error('plan_project_workspace_registry_unavailable')
    }
    const workspace = resolveMainOwnedRegisteredWorkspace(dependencies.workspaceAuthority, {
      folderPath: planProjectPath,
    })
    return savePlanProjectPath(workspace.path)
  })

  handle('config:media-capture:get', () => mediaCapturePreferences(loadConfig(['mediaCapture']).mediaCapture))
  handle('config:media-capture:set', (event, updates: unknown) => {
    const mediaCapture = patchMediaCapturePreferences(loadConfig(['mediaCapture']).mediaCapture, updates)
    updateConfig({ mediaCapture })
    const values = Object.fromEntries(Object.entries(mediaCapture).map(([key, value]) => ['mediaCapture.' + key, value]))
    event.sender.send('settings:changed', { keys: Object.keys(values), values })
    return mediaCapture
  })
  handle('config:archive-settings:get', () => loadArchiveSettings())

  handle('config:archive-settings:set', (_event, updates: ArchiveSettingsUpdatePayload) => {
    return saveArchiveSettings(updates)
  })

  handle('config:web-search-settings:get', () => loadWebSearchSettings())

  handle('config:web-search-settings:read-api-key', (_event, providerId: unknown) => {
    return readWebSearchApiKey(providerId)
  })

  handle('config:web-search-settings:set', (_event, updates: WebSearchSettingsUpdatePayload) => {
    return saveWebSearchSettings(updates)
  })

  handle('config:web-search-settings:test-connection', (_event, input: unknown) => {
    return testWebSearchConnection(parseWebSearchConnectionTestRequest(input))
  })

  const generatedRoutes = () => {
    const config = loadConfig()
    return { videoRoute: resolveVideoRoute(config), model3dRoute: resolveModel3dRoute(config) }
  }
  handle(MODALITY_SETTINGS_CHANNELS.get, () => ({ ...loadModalitySettings(), ...generatedRoutes() }))
  handle(MODALITY_SETTINGS_CHANNELS.preview, (_event, sessionId: unknown, provider: unknown) => {
    if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim())) throw new TypeError('invalid_session_id')
    if (provider !== undefined && typeof provider !== 'string') throw new TypeError('invalid_provider')
    const metadata = sessionId ? getSessionMetadata(sessionId) : null
    return previewAutomaticModalityModels(loadConfig(), metadata ?? {}, provider)
  })
  handle(MODALITY_SETTINGS_CHANNELS.discover, async (_event, input: unknown) => {
    const force = Boolean(input && typeof input === 'object' && (input as { force?: unknown }).force === true)
    const catalog = await discoverModalityCatalog({ force })
    const providers = new Map((['tts','stt','image','video','model3d'] as const).flatMap(kind => modalityProviderCandidates(kind)).map(({ channelId, provider }) => [channelId, { channelId, provider }]))
    return { ...catalog, videoChannels: videoChannelCandidates(loadConfig()), modalityProviders: [...providers.values()] } satisfies DiscoveredModalityCatalogDto
  })
  handle(MODALITY_SETTINGS_CHANNELS.set, (_event, updates: unknown) => {
    const saved = saveModalitySettings(updates)
    emitConfigAck(windowGetter, false)
    return { ...saved, ...generatedRoutes() }
  })

  handle('config:runtime-context-policy:get', () => loadRuntimeContextPolicy())
  handle(RUNTIME_CONTEXT_DEFAULTS_CHANNEL, () => ({ summaryPrompt: DEFAULT_COMPACTION_INSTRUCTION }))
  handle(DRAFT_PROMPT_PREVIEW_CHANNEL, (_event, input: unknown) => previewDraftPromptContext(input))
  handle(REGEX_RULES_CHANNELS.get, () => getRegexRules())
  handle(REGEX_RULES_CHANNELS.validate, (_event, json: unknown) => validateRegexRulesImportJson(json))
  handle(REGEX_RULES_CHANNELS.export, (_event, ids?: unknown) => exportRegexRules(ids))
  handle(REGEX_RULES_CHANNELS.update, (_event, patch: unknown) => {
    const settings = updateRegexRules(patch)
    safeSendToWindow(windowGetter, REGEX_RULES_CHANNELS.changed, settings)
    emitConfigAck(windowGetter, false)
    return settings
  })
  handle(REGEX_RULES_CHANNELS.import, (_event, json: unknown) => {
    const result = importRegexRules(json)
    if (result.ok) {
      safeSendToWindow(windowGetter, REGEX_RULES_CHANNELS.changed, result.settings)
      emitConfigAck(windowGetter, false)
    }
    return result
  })
  handle(MODEL_TUNING_CHANNELS.get, getModelTuning)
  handle(MODEL_TUNING_CHANNELS.export, exportModelTuning)
  handle(MODEL_TUNING_CHANNELS.validate, (_event, json: unknown) => validateModelTuningImport(json))
  handle(MODEL_TUNING_CHANNELS.update, (_event, patch: unknown) => {
    const settings = updateModelTuning(patch)
    emitConfigAck(windowGetter, false)
    return settings
  })
  handle(MODEL_TUNING_CHANNELS.import, (_event, json: unknown) => {
    const result = importModelTuning(json)
    if (result.ok) emitConfigAck(windowGetter, false)
    return result
  })
  handle(AGENT_CONTEXT_PREVIEW_CHANNEL, (_event, input: unknown) => readAgentContextPreview(input))
  handle(WORKSPACE_CONTEXT_SUMMARY_CHANNEL, (_event, input: unknown) => readWorkspaceContextSummary(input))

  handle('config:runtime-context-policy:set', (_event, policy: RuntimeContextPolicy) => {
    const saved = saveRuntimeContextPolicy(policy)
    emitConfigAck(windowGetter, false)
    return saved
  })

  const oauthLogins = new Map<ProviderOAuthId, { operationId: string; controller: AbortController }>()
  app.once('will-quit', () => {
    stopResponseRecording()
    stopModelPolicies()
    stopProviderManagement()
    stopAgentManagement()
    for (const login of oauthLogins.values()) login.controller.abort(new Error('Application is closing.'))
  })
  handle('oauth:provider:cancel-login', (_event, provider: unknown, operationId: unknown) => {
    if (!isProviderOAuthId(provider)) throw new Error('Unsupported OAuth provider.')
    if (typeof operationId !== 'string' || !operationId.trim()) throw new Error('provider_oauth_operation_id_invalid')
    const active = oauthLogins.get(provider)
    if (active?.operationId === operationId) active.controller.abort(new Error('provider_oauth_cancelled'))
  })
  handle('oauth:provider:login', async (event, provider: unknown, rawOptions: unknown): Promise<ProviderOAuthLoginResult> => {
    let active: { operationId: string; controller: AbortController } | undefined
    const cancel = () => active?.controller.abort(new Error('provider_oauth_cancelled'))
    try {
      if (!isProviderOAuthId(provider)) {
        throw new Error('Unsupported OAuth provider.')
      }
      const options = readOAuthLoginOptions(rawOptions)
      oauthLogins.get(provider)?.controller.abort(new Error('Replaced by a new subscription sign-in.'))
      active = { operationId: options.operationId ?? randomUUID(), controller: new AbortController() }
      oauthLogins.set(provider, active)
      event.sender?.once?.('destroyed', cancel)
      event.sender?.once?.('render-process-gone', cancel)
      const credentials = await loginProviderOAuth(provider, {
        method: options.method,
        signal: active.controller.signal,
        onDeviceCode: (notice) => {
          if (active && !active.controller.signal.aborted && oauthLogins.get(provider) === active) {
            safeSendToWindow(windowGetter, 'oauth:device-code', { ...notice, operationId: active.operationId })
          }
        },
      })
      active.controller.signal.throwIfAborted()
      applyProviderOAuthLogin(provider, credentials)
      emitConfigAck(windowGetter, true)
      const openAICodex = provider === OPENAI_CODEX_PROVIDER_ID
      return {
        success: true,
        provider,
        message: openAICodex ? 'ChatGPT 订阅额度登录成功' : 'Grok 订阅额度登录成功',
        accountId: credentials.accountId,
        credentialId: credentials.credentialId,
        expires: credentials.expires,
      }
    } catch (error) {
      return {
        success: false,
        provider: isProviderOAuthId(provider) ? provider : undefined,
        message: error instanceof Error ? error.message : String(error),
        ...(active?.controller.signal.aborted ? { cancelled: true } : {}),
        ...(error && typeof error === 'object' && 'errorCode' in error && error.errorCode === 'callback_unavailable' ? { errorCode: 'callback_unavailable' as const } : {}),
      }
    } finally {
      event.sender?.removeListener?.('destroyed', cancel)
      event.sender?.removeListener?.('render-process-gone', cancel)
      if (isProviderOAuthId(provider) && oauthLogins.get(provider) === active) oauthLogins.delete(provider)
    }
  })

  handle('oauth:provider:remove-account', (_event, rawProvider: unknown, rawCredentialId: unknown) => {
    if (!isProviderOAuthId(rawProvider)) throw new Error('Unsupported OAuth provider.')
    const result = removeProviderOAuthAccount(rawProvider, rawCredentialId)
    emitConfigAck(windowGetter, true)
    return result
  })

  handle(LOCAL_RUNTIME_CHANNEL, (_event, raw: unknown) => controlLocalRuntime(raw, () => emitConfigAck(windowGetter, true)))

  handle('config:update', (event, config: ProviderConfigUpdate) => {
    const customIcon = config && typeof config === 'object' && !Array.isArray(config)
      ? (config as { customIcon?: unknown }).customIcon
      : undefined
    const apply = () => {
      const result = applyProviderConfiguration(config)
      emitConfigAck(windowGetter, true)
      return result
    }
    if (customIcon == null) return apply()
    return verifyProviderCustomIcon(customIcon).then(() => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return apply()
    })
  })

  handle('config:api-key:copy', (event, input: unknown) => withConfigAfterPendingWrites(['providers'], config => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return copyProviderApiKey(config, input, value => clipboard.writeText(value))
  }))

  handle('config:update-cli', (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
      ? rawConfig as { model?: unknown; modelAllowlist?: unknown }
      : {}
    const currentConfig = loadConfig()
    const cli = {
      ...(currentConfig.cli ?? {}),
      ...(typeof config.model === 'string' ? { model: config.model } : {}),
      modelAllowlist: {
        ...(currentConfig.cli?.modelAllowlist ?? {}),
        ...normalizeCliModelAllowlist(config.modelAllowlist),
      },
    }
    updateConfig({ cli })
    emitConfigAck(windowGetter, true)
  })
}
