// SPDX-License-Identifier: MPL-2.0
import { LOCAL_RUNTIME_CHANNEL, type LocalRuntimeRequest, type LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'

import type * as Electron from 'electron'
import type { DictationFinishResult } from '@shared/contracts/voiceRouting'
import type { DictationReviewRequest, DictationReviewResult } from '@shared/contracts/dictationReview'
import type { PreloadBridgeContext } from './preload-ipc-cache'
import { PROVIDER_RESPONSE_RECORDING_CHANNELS, type ProviderResponseRecordingRequest, type SetProviderResponseRecordingRequest, type ProviderResponseRecordingState } from '@shared/providers/providerResponseRecording'
import { PROVIDER_MODEL_CATALOG_CHANNELS, type ProviderModelCatalogApi, type ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { SERVICE_CONNECTION_CHANNELS, type ServiceConfigurationRequest, type ServiceConfigurationResult, type ServiceCredentialPrompt } from '@shared/contracts/serviceConnections'
import type { WebSearchConnectionTestRequest } from '@shared/contracts/webSearch'
import {
  MODALITY_SETTINGS_CHANNELS,
  VOICE_IPC_CHANNELS,
  type DictationRecordingDeleteRequestDto,
  type DictationRecordingDeleteResultDto,
  type DictationRecordingListResultDto,
  type DictationRecordingLoadRequestDto,
  type DictationRecordingLoadResultDto,
  type DictationRecordingRetranscribeRequestDto,
  type DictationRecordingRetranscribeResultDto,
  type DictationRecordingSaveRequestDto,
  type DictationRecordingSaveResultDto,
  type DiscoveredModalityCatalogDto,
  type LiveVoiceAudioChunkDto,
  type LiveVoiceControlDto,
  type LiveVoiceEventDto,
  type LiveVoiceRecordingDeleteRequestDto,
  type LiveVoiceRecordingLoadRequestDto,
  type LiveVoiceRecordingLoadResultDto,
  type LiveVoiceRecordingSaveRequestDto,
  type LiveVoiceRecordingSaveResultDto,
  type LiveVoiceStartRequestDto,
  type LiveVoiceStartResultDto,
  type ModalitySettingsSnapshotDto,
  type ModalitySettingsUpdatePayload,
  type VoiceSynthesizeRequestDto,
  type VoiceSynthesizeResultDto,
  type VoiceTranscribeRequestDto,
  type VoiceTranscribeResultDto,
} from '@shared/contracts/modalityRouting'
import { PROVIDER_RATE_LIMIT_CHANNELS, type SessionRateLimits } from '@shared/providers/providerRateLimits'
import { PROVIDER_QUOTA_CHANGED_CHANNEL, PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL, PROVIDER_QUOTA_READ_CHANNEL, type ProviderQuotaReadInput, type ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { GOOGLE_BILLING_CHANNEL, type GoogleBillingRequest, type GoogleBillingState } from '@shared/providers/googleBilling'
import { OPENAI_BILLING_CHANNEL, type OpenAIBillingRequest, type OpenAIBillingSettings } from '@shared/providers/openaiBilling'
import { OPENAI_BILLING_WEB_CHANNEL, type OpenAIWebBalanceRequest, type OpenAIWebBalanceState } from '@shared/providers/openaiBillingWeb'
import type { ProviderConfigUpdate, ProviderApiKeyCopyRequest, RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import type { ProviderOAuthDeviceCodeNotice, ProviderOAuthLoginOptions, ProviderOAuthLoginResult } from '@shared/providers/providerOAuth'
import type { WebSearchConnectionTestDto, WebSearchProviderId, WebSearchSettingsDto, WebSearchSettingsUpdatePayload } from '@shared/chat/workbenchProtocol'

export function createProvidersPreloadApi({ ipcRenderer, clearCachedInvokes }: PreloadBridgeContext) {
  return {
    googleBilling: (input: GoogleBillingRequest): Promise<GoogleBillingState> => ipcRenderer.invoke(GOOGLE_BILLING_CHANNEL, input),
    openaiBilling: (input: OpenAIBillingRequest): Promise<OpenAIBillingSettings> => ipcRenderer.invoke(OPENAI_BILLING_CHANNEL, input),
    openaiBillingWeb: (input: OpenAIWebBalanceRequest): Promise<OpenAIWebBalanceState> => ipcRenderer.invoke(OPENAI_BILLING_WEB_CHANNEL, input),
    readSessionRateLimits: (sessionId: string, model?: string): Promise<SessionRateLimits> => model === undefined
      ? ipcRenderer.invoke(PROVIDER_RATE_LIMIT_CHANNELS.read, sessionId) : ipcRenderer.invoke(PROVIDER_RATE_LIMIT_CHANNELS.read, sessionId, model),
    onSessionRateLimitsChanged: (listener: (sessionId: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, sessionId: string) => listener(sessionId)
      ipcRenderer.on(PROVIDER_RATE_LIMIT_CHANNELS.changed, handler)
      return () => { ipcRenderer.removeListener(PROVIDER_RATE_LIMIT_CHANNELS.changed, handler) }
    },
    readProviderQuotas: (input?: ProviderQuotaReadInput): Promise<ProviderQuotaSnapshot> =>
    ipcRenderer.invoke(PROVIDER_QUOTA_READ_CHANNEL, input),
    onProviderQuotasChanged: (callback: (provider: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, provider: string) => callback(provider)
    ipcRenderer.on(PROVIDER_QUOTA_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(PROVIDER_QUOTA_CHANGED_CHANNEL, handler) }
  },
    refreshClaudeQuotaCredentials: (): Promise<ProviderQuotaSnapshot> =>
    ipcRenderer.invoke(PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL),
    getWebSearchSettings: (): Promise<WebSearchSettingsDto> =>
    ipcRenderer.invoke('config:web-search-settings:get'),
    readWebSearchApiKey: (providerId: Exclude<WebSearchProviderId, 'disabled'>): Promise<string | null> =>
    ipcRenderer.invoke('config:web-search-settings:read-api-key', providerId),
    setWebSearchSettings: (payload: WebSearchSettingsUpdatePayload): Promise<WebSearchSettingsDto> =>
    ipcRenderer.invoke('config:web-search-settings:set', payload),
    testWebSearchConnection: (request?: WebSearchConnectionTestRequest): Promise<WebSearchConnectionTestDto> =>
    ipcRenderer.invoke('config:web-search-settings:test-connection', request),
    getModalitySettings: (): Promise<ModalitySettingsSnapshotDto> =>
    ipcRenderer.invoke(MODALITY_SETTINGS_CHANNELS.get),
    discoverModalityCatalog: (input?: { force?: boolean }): Promise<DiscoveredModalityCatalogDto> =>
    ipcRenderer.invoke(MODALITY_SETTINGS_CHANNELS.discover, input ?? {}),
    setModalitySettings: (payload: ModalitySettingsUpdatePayload): Promise<ModalitySettingsSnapshotDto> =>
    ipcRenderer.invoke(MODALITY_SETTINGS_CHANNELS.set, payload),
    transcribeSpeech: (payload: VoiceTranscribeRequestDto): Promise<VoiceTranscribeResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.transcribe, payload),
    cancelTranscription: (id: string): void => ipcRenderer.send(VOICE_IPC_CHANNELS.cancelTranscription, id),
    finishDictation: (payload: LiveVoiceControlDto): Promise<DictationFinishResult> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.finishDictation, payload),
    reviewDictation: (payload: DictationReviewRequest): Promise<DictationReviewResult> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.reviewDictation, payload),
    cancelDictationReview: (id: string): void => ipcRenderer.send(VOICE_IPC_CHANNELS.cancelDictationReview, id),
    synthesizeSpeech: (payload: VoiceSynthesizeRequestDto): Promise<VoiceSynthesizeResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.synthesize, payload),
    startLiveVoiceCall: (payload?: LiveVoiceStartRequestDto): Promise<LiveVoiceStartResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveStart, payload ?? {}),
    sendLiveVoiceAudio: (payload: LiveVoiceAudioChunkDto): void => {
    ipcRenderer.send(VOICE_IPC_CHANNELS.liveAudioIn, payload)
  },
    endLiveVoiceAudioTurn: (payload: LiveVoiceControlDto): void => {
    ipcRenderer.send(VOICE_IPC_CHANNELS.liveAudioEnd, payload)
  },
    interruptLiveVoiceCall: (payload: LiveVoiceControlDto): Promise<boolean> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveInterrupt, payload),
    stopLiveVoiceCall: (payload: LiveVoiceControlDto): Promise<boolean> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveStop, payload),
    saveLiveVoiceRecording: (
    payload: LiveVoiceRecordingSaveRequestDto,
  ): Promise<LiveVoiceRecordingSaveResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveRecordingSave, payload),
    loadLiveVoiceRecording: (
    payload: LiveVoiceRecordingLoadRequestDto,
  ): Promise<LiveVoiceRecordingLoadResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveRecordingLoad, payload),
    deleteLiveVoiceRecording: (payload: LiveVoiceRecordingDeleteRequestDto): Promise<boolean> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveRecordingDelete, payload),
    saveDictationRecording: (
    payload: DictationRecordingSaveRequestDto,
  ): Promise<DictationRecordingSaveResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.dictationRecordingSave, payload),
    listDictationRecordings: (): Promise<DictationRecordingListResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.dictationRecordingList),
    loadDictationRecording: (
    payload: DictationRecordingLoadRequestDto,
  ): Promise<DictationRecordingLoadResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.dictationRecordingLoad, payload),
    retranscribeDictationRecording: (
    payload: DictationRecordingRetranscribeRequestDto,
  ): Promise<DictationRecordingRetranscribeResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.dictationRecordingRetranscribe, payload),
    deleteDictationRecording: (
    payload: DictationRecordingDeleteRequestDto,
  ): Promise<DictationRecordingDeleteResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.dictationRecordingDelete, payload),
    onLiveVoiceEvent: (callback: (event: LiveVoiceEventDto) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LiveVoiceEventDto) => callback(payload)
    ipcRenderer.on(VOICE_IPC_CHANNELS.liveEvent, handler)
    return () => ipcRenderer.removeListener(VOICE_IPC_CHANNELS.liveEvent, handler)
  },
    configureService: (request: ServiceConfigurationRequest, context?: { sessionId?: string; workspacePath?: string | null }): Promise<ServiceConfigurationResult> =>
    ipcRenderer.invoke(SERVICE_CONNECTION_CHANNELS.execute, { request, ...context }),
    onServiceConnectionsChanged: (listener: () => void) => {
    const handler = () => { clearCachedInvokes('assets:list-manifests'); listener() }
    ipcRenderer.on(SERVICE_CONNECTION_CHANNELS.changed, handler)
    return () => { ipcRenderer.removeListener(SERVICE_CONNECTION_CHANNELS.changed, handler) }
  },
    onServiceCredentialPrompt: (listener: (prompt: ServiceCredentialPrompt) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, prompt: ServiceCredentialPrompt) => listener(prompt)
    ipcRenderer.on(SERVICE_CONNECTION_CHANNELS.credentialPrompt, handler)
    return () => { ipcRenderer.removeListener(SERVICE_CONNECTION_CHANNELS.credentialPrompt, handler) }
  },
    onServiceCredentialClosed: (listener: (requestId: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, requestId: string) => listener(requestId)
    ipcRenderer.on(SERVICE_CONNECTION_CHANNELS.credentialClosed, handler)
    return () => { ipcRenderer.removeListener(SERVICE_CONNECTION_CHANNELS.credentialClosed, handler) }
  },
    respondServiceCredential: (input: { requestId: string; value?: string; cancelled?: boolean }): Promise<boolean> =>
    ipcRenderer.invoke(SERVICE_CONNECTION_CHANNELS.credentialReply, input),
    setServiceCredentialReady: (ready: boolean): void => ipcRenderer.send(SERVICE_CONNECTION_CHANNELS.credentialReady, ready),
    localRuntime: (request: LocalRuntimeRequest): Promise<LocalRuntimeSnapshot> =>
      ipcRenderer.invoke(LOCAL_RUNTIME_CHANNEL, request),
    updateConfig: (config: ProviderConfigUpdate): Promise<RendererApiProviderConfig> =>
    ipcRenderer.invoke('config:update', config),
    copyProviderApiKey: (input: ProviderApiKeyCopyRequest): Promise<void> =>
    ipcRenderer.invoke('config:api-key:copy', input),
    loginProviderOAuth: (provider: 'openai-codex' | 'xai', options?: ProviderOAuthLoginOptions): Promise<ProviderOAuthLoginResult> =>
    ipcRenderer.invoke('oauth:provider:login', provider, options),
    cancelProviderOAuthLogin: (provider: 'openai-codex' | 'xai', operationId: string): Promise<void> =>
    ipcRenderer.invoke('oauth:provider:cancel-login', provider, operationId),
    removeProviderOAuthAccount: (provider: 'openai-codex' | 'xai', credentialId: string): Promise<RendererApiProviderConfig> =>
    ipcRenderer.invoke('oauth:provider:remove-account', provider, credentialId),
    onProviderOAuthDeviceCode: (callback: (notice: ProviderOAuthDeviceCodeNotice) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, notice: ProviderOAuthDeviceCodeNotice) => callback(notice)
    ipcRenderer.on('oauth:device-code', handler)
    return () => ipcRenderer.removeListener('oauth:device-code', handler)
  },
    updateCliConfig: (config: {
    model?: string
    modelAllowlist?: Record<string, string[]>
  }): Promise<void> =>
    ipcRenderer.invoke('config:update-cli', config),
    readProviderModelCatalog: ((input) => ipcRenderer.invoke(PROVIDER_MODEL_CATALOG_CHANNELS.read, input)) as ProviderModelCatalogApi['readProviderModelCatalog'],
    governProviderModel: ((input) => ipcRenderer.invoke(PROVIDER_MODEL_CATALOG_CHANNELS.governance, input)) as ProviderModelCatalogApi['governProviderModel'],
    testProviderConnection: ((input) => ipcRenderer.invoke(PROVIDER_MODEL_CATALOG_CHANNELS.test, input)) as ProviderModelCatalogApi['testProviderConnection'],
    onProviderModelCatalogChanged: ((listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot)
    ipcRenderer.on(PROVIDER_MODEL_CATALOG_CHANNELS.changed, handler)
    return () => { ipcRenderer.removeListener(PROVIDER_MODEL_CATALOG_CHANNELS.changed, handler) }
  }) as ProviderModelCatalogApi['onProviderModelCatalogChanged'],
    onModelCatalogUpdated: ((listener) => {
    const handler = () => listener()
    ipcRenderer.on(PROVIDER_MODEL_CATALOG_CHANNELS.updated, handler)
    return () => { ipcRenderer.removeListener(PROVIDER_MODEL_CATALOG_CHANNELS.updated, handler) }
  }) as ProviderModelCatalogApi['onModelCatalogUpdated'],
    fetchAllModels: (options?: { force?: boolean }): Promise<Record<string, ProviderCatalogModel[]>> =>
    ipcRenderer.invoke('models:fetch-all', options),
    detectCliStatus: (): Promise<any[]> =>
    ipcRenderer.invoke('cli:detect'),
    detectSingleCli: (cliId: string): Promise<any> =>
    ipcRenderer.invoke('cli:detect-one', cliId),
    loginCli: (cliId: string): Promise<{ success: boolean; message: string }> =>
    ipcRenderer.invoke('cli:login', cliId),
    getProviderResponseRecording: (request: ProviderResponseRecordingRequest): Promise<ProviderResponseRecordingState> =>
    ipcRenderer.invoke(PROVIDER_RESPONSE_RECORDING_CHANNELS.get, request),
    setProviderResponseRecording: (request: SetProviderResponseRecordingRequest): Promise<ProviderResponseRecordingState> =>
    ipcRenderer.invoke(PROVIDER_RESPONSE_RECORDING_CHANNELS.set, request),
    openProviderResponseRecordings: (request: ProviderResponseRecordingRequest): Promise<void> =>
    ipcRenderer.invoke(PROVIDER_RESPONSE_RECORDING_CHANNELS.open, request),
    onCliStatusUpdate: (callback: (results: any[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, results: any) => callback(results)
    ipcRenderer.on('cli:status-update', handler)
    return () => ipcRenderer.removeListener('cli:status-update', handler)
  },
  }
}
