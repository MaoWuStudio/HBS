// SPDX-License-Identifier: MPL-2.0
import { readWatchPacket } from './live-watch-media'
import { LIVE_ISLAND_IPC, type LiveWatchPacket, type LiveWatchMedia, type LiveIslandSnapshot, type LiveIslandControlAction, type LiveIslandBounds,
  type LiveIslandPreviewFrame, type LiveCallLevels, type LiveVideoFrameTap } from '@shared/live/liveIslandState'
import { LOCAL_RUNTIME_CHANNEL, type LocalRuntimeRequest, type LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'

import type * as Electron from 'electron'
import type {
  DictationFinishResult,
  LiveMediaRequest,
  LiveMediaResponse,
  LiveVideoSource,
  VoiceMediaPermissionsRequestDto,
  VoiceMediaPermissionsStatusDto,
} from '@shared/contracts/voiceRouting'
import type { DictationReviewRequest, DictationReviewResult } from '@shared/contracts/dictationReview'
import type { PreloadBridgeContext } from './preload-ipc-cache'
import { PROVIDER_RESPONSE_RECORDING_CHANNELS, type ProviderResponseRecordingRequest, type SetProviderResponseRecordingRequest, type ProviderResponseRecordingState } from '@shared/providers/providerResponseRecording'
import { PROVIDER_MODEL_CATALOG_CHANNELS, type ProviderModelCatalogApi, type ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { SERVICE_CONNECTION_CHANNELS, type ServiceConfigurationRequest, type ServiceConfigurationResult, type ServiceCredentialPrompt, type ServiceCredentialReplyInput } from '@shared/contracts/serviceConnections'
import type { WebSearchConnectionTestRequest } from '@shared/contracts/webSearch'
import {
  MODALITY_SETTINGS_CHANNELS,
  type AutomaticModalityModels,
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
  type LiveVideoSegmentSaveRequest,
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
    previewAutomaticModalityModels: (sessionId: string | null, provider?: string): Promise<AutomaticModalityModels> =>
      ipcRenderer.invoke(MODALITY_SETTINGS_CHANNELS.preview, sessionId, provider),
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
    liveVoiceMedia: (payload: LiveMediaRequest): Promise<LiveMediaResponse> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveMedia, payload),
    liveVideoSources: (payload: { callId?: string; preview?: boolean; source?: LiveVideoSource | null; voiceToken?: string; desktopFallback?: boolean }): Promise<LiveVideoSource[]> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveSources, payload),
    voiceMediaPermissions: (payload: VoiceMediaPermissionsRequestDto): Promise<VoiceMediaPermissionsStatusDto> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.mediaPermissions, payload),
    onLiveWatchPacket: (callback: (packet: LiveWatchPacket) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const packet = readWatchPacket(raw)
        if (packet) callback(packet)
      }
      ipcRenderer.on(LIVE_ISLAND_IPC.watchPacket, handler)
      return () => { ipcRenderer.removeListener(LIVE_ISLAND_IPC.watchPacket, handler) }
    },
    sendLiveWatchMedia: async (payload: LiveWatchMedia): Promise<LiveMediaResponse> => {
      const result: unknown = await ipcRenderer.invoke(LIVE_ISLAND_IPC.watchMedia, payload)
      if (payload.type === 'rtc' && result && typeof result === 'object' && 'command' in result && result.command) {
        const command = result.command
        if (typeof command !== 'object' || !('type' in command) || command.type !== 'session.thinking.append'
          || !('content' in command) || typeof command.content !== 'string'
          || !('event_id' in command) || typeof command.event_id !== 'string'
          || !('delegation_id' in command) || !(command.delegation_id === null || typeof command.delegation_id === 'string')) {
          throw new Error('live_watch_command_invalid')
        }
        return { command: { type: command.type, event_id: command.event_id, delegation_id: command.delegation_id, content: command.content } }
      }
      if (payload.type !== 'offer') return {}
      if (!result || typeof result !== 'object' || !('sdp' in result) || typeof result.sdp !== 'string') {
        throw new Error('live_watch_answer_invalid')
      }
      return { sdp: result.sdp }
    },
    getLiveIslandState: (): Promise<LiveIslandSnapshot> => ipcRenderer.invoke(LIVE_ISLAND_IPC.get),
    getLiveIslandPreview: (): Promise<LiveIslandPreviewFrame | null> => ipcRenderer.invoke(LIVE_ISLAND_IPC.preview),
    onLiveIslandStateChanged: (callback: (state: LiveIslandSnapshot) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: LiveIslandSnapshot) => callback(state)
      ipcRenderer.on(LIVE_ISLAND_IPC.changed, handler)
      return () => ipcRenderer.removeListener(LIVE_ISLAND_IPC.changed, handler)
    },
    onLiveIslandCommand: (callback: (action: LiveIslandControlAction) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        if (!raw || typeof raw !== 'object' || !('type' in raw)) return
        const type = raw.type
        if (type === 'open-route' && 'route' in raw && typeof raw.route === 'string') return callback({ type, route: raw.route })
        if (type === 'continue-desktop-session' && 'sessionId' in raw && typeof raw.sessionId === 'string') {
          return callback({ type, sessionId: raw.sessionId })
        }
        if (type === 'invite-call' && 'sessionId' in raw && typeof raw.sessionId === 'string' && raw.sessionId) {
          if (!('request' in raw)) return callback({ type, sessionId: raw.sessionId })
          const request = raw.request
          if (!request || typeof request !== 'object' || !('action' in request)) return
          const action = request.action
          if (action !== 'share_camera' && action !== 'share_screen' && action !== 'share_window') return
          const query = 'query' in request ? request.query : undefined
          if (query !== undefined && typeof query !== 'string') return
          return callback({ type, sessionId: raw.sessionId, request: { action, ...(query ? { query } : {}) } })
        }
        if (!('callId' in raw) || typeof raw.callId !== 'string' || !raw.callId) return
        const callId = raw.callId
        if (type === 'request-video' && 'request' in raw) {
          const request = raw.request
          if (!request || typeof request !== 'object' || !('action' in request)) return
          const action = request.action
          if (action !== 'share_screen' && action !== 'share_camera' && action !== 'share_window') return
          const query = 'query' in request ? request.query : undefined
          const voiceToken = 'voiceToken' in raw ? raw.voiceToken : undefined
          if (query !== undefined && typeof query !== 'string' || voiceToken !== undefined && typeof voiceToken !== 'string') return
          callback({ type, callId, request: { action, ...(query ? { query } : {}) }, ...(voiceToken ? { voiceToken } : {}) })
        } else if (type === 'toggle-mic' || type === 'toggle-speaker' || type === 'toggle-screen-replies' || type === 'hangup'
          || type === 'open-video-picker' || type === 'stop-video') callback({ type, callId })
      }
      ipcRenderer.on(LIVE_ISLAND_IPC.command, handler)
      return () => ipcRenderer.removeListener(LIVE_ISLAND_IPC.command, handler)
    },
    controlLiveIsland: (action: LiveIslandControlAction): Promise<boolean> => ipcRenderer.invoke(LIVE_ISLAND_IPC.control, action),
    reportLiveIslandBounds: (bounds: LiveIslandBounds): Promise<void> => ipcRenderer.invoke(LIVE_ISLAND_IPC.bounds, bounds),
    reportLiveCallLevels: (levels: LiveCallLevels & { callId: string }) => ipcRenderer.send(LIVE_ISLAND_IPC.levels, levels),
    pushLiveVideoFrameTap: (tap: LiveVideoFrameTap) => ipcRenderer.send(LIVE_ISLAND_IPC.frame, tap),
    startLiveVoiceCall: (payload?: LiveVoiceStartRequestDto): Promise<LiveVoiceStartResultDto> =>
    ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveStart, payload ?? {}),
    openLiveVoicePlayback: (callId: string) => {
      // MessagePorts cannot cross contextBridge. Only transfer to this frame.
      const { port1, port2 } = new MessageChannel()
      ipcRenderer.postMessage(VOICE_IPC_CHANNELS.livePlayback, callId, [port1])
      window.postMessage({ type: VOICE_IPC_CHANNELS.livePlayback, callId }, '*', [port2])
    },
    closeLiveVoicePlayback: (callId: string) => ipcRenderer.send(VOICE_IPC_CHANNELS.livePlayback, callId),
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
    saveLiveVideoSegment: (payload: LiveVideoSegmentSaveRequest): Promise<LiveVoiceRecordingSaveResultDto> =>
      ipcRenderer.invoke(VOICE_IPC_CHANNELS.liveRecordingVideo, payload),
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
    respondServiceCredential: (input: ServiceCredentialReplyInput): Promise<boolean> =>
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
