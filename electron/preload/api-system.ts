// SPDX-License-Identifier: MPL-2.0
import type { MediaCapturePreferences } from '@shared/settings/mediaCapture'

import type * as Electron from 'electron'
import type { PreloadBridgeContext } from './preload-ipc-cache'
import { DIAGNOSTIC_CHANNELS, type DiagnosticTarget, type RendererFault, type DiagnosticExportResult } from '@shared/contracts/diagnostics'
import { SETTINGS_CHANGED_CHANNEL, SETTINGS_UNDO_CHANNEL, SETTINGS_CHANGE_GET_CHANNEL, SETTINGS_CHANGE_UPDATED_CHANNEL, SETTINGS_RENDERER_REQUEST_CHANNEL, SETTINGS_RENDERER_RESPONSE_CHANNEL, SETTINGS_RENDERER_READY_CHANNEL, type SettingsChangeUpdatedEvent, type SettingsChangedEvent, type SettingsRendererRequest, type SettingsRendererResponse, type SettingsOperationResult } from '@shared/settings/settingsOperations'
import {
  EXTERNAL_FILE_OPEN_ACK_CHANNEL,
  EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL,
  EXTERNAL_FILE_OPEN_CONSUME_CHANNEL,
  type ExternalFileOpenRequest,
  MANUAL_CATALOG_CHANNEL,
  type ManualCatalog,
  MANUAL_READ_CHANNEL,
  PRODUCT_LINK_ACK_CHANNEL,
  PRODUCT_LINK_AVAILABLE_CHANNEL,
  PRODUCT_LINK_CONSUME_CHANNEL,
  PRODUCT_LINK_OPEN_CHANNEL,
  type ProductLinkRequest,
} from '@shared/links/appResources'
import { PRODUCT_BOOTSTRAP_CHANGED_CHANNEL } from '@shared/app/productBootstrap'
import { APP_BUILD_INFO_CHANNEL, type AppBuildInfoDto } from '@shared/app/appBuildInfo'
import { APP_UPDATE_CHANNELS, type AppUpdateSnapshotDto } from '@shared/app/appUpdates'
import { APP_SHUTDOWN_CHANNELS, type AppShutdownAction, type AppShutdownSnapshot } from '@shared/app/appShutdown'
import { WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL, WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, WORKBENCH_NOTIFICATION_OPEN_CHANNEL, type WorkbenchNotificationSettings, type WorkbenchNotificationPreferencesPatch } from '@shared/contracts/workbenchNotifications'
import type { LocalePreference } from '@shared/i18n/core'
import type { ProductBootstrapState } from '@shared/app/productBootstrap'
import {
  STORAGE_MANAGEMENT_CHANNELS,
  type StorageClearCacheRequestDto,
  type StorageClearCacheResultDto,
  type StorageOpenDirectoryRequestDto,
  type StorageOpenDirectoryResultDto,
  type StorageUsageSnapshotDto,
} from '@shared/contracts/storageManagement'
import type { RendererAppConfig } from '../ipc/system/config-handler'
import type { SessionArchiveBatchRequest, SessionArchiveBatchResult, ArchiveSettingsDto, ArchiveSettingsUpdatePayload, SessionTrashPayload, TrashListPayload, TrashListResultPayload, TrashMutationResultPayload, TrashPermanentDeletePayload, TrashRestorePayload, TrashSettingsDto, TrashSettingsUpdatePayload, TrashTemporarySessionsDeletePayload, TrashTemporarySessionsDeleteResultPayload } from '@shared/chat/workbenchProtocol'

export function createSystemPreloadApi({ ipcRenderer }: PreloadBridgeContext) {
  return {
    exportDiagnostics: (target: DiagnosticTarget): Promise<DiagnosticExportResult> =>
      ipcRenderer.invoke(DIAGNOSTIC_CHANNELS.export, target),
    reportRendererFault: (fault: RendererFault): Promise<void> =>
      ipcRenderer.invoke(DIAGNOSTIC_CHANNELS.renderer, fault),
    getNotificationSettings: (): Promise<WorkbenchNotificationSettings> => ipcRenderer.invoke(WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL),
    updateNotificationSettings: (patch: WorkbenchNotificationPreferencesPatch): Promise<WorkbenchNotificationSettings> => ipcRenderer.invoke(WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, patch),
    onNotificationOpenSession: (callback: (value: { sessionId: string; pluginId?: string; appId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: { sessionId: string; pluginId?: string; appId?: string }) => callback(value)
    ipcRenderer.on(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, handler)
    return () => ipcRenderer.removeListener(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, handler)
  },
    getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),
    getAppBuildInfo: (): Promise<AppBuildInfoDto> => ipcRenderer.invoke(APP_BUILD_INFO_CHANNEL),
    getAppShutdownState: (): Promise<AppShutdownSnapshot> => ipcRenderer.invoke(APP_SHUTDOWN_CHANNELS.getState),
    appShutdownAction: (action: AppShutdownAction, revision: number): Promise<AppShutdownSnapshot> =>
      ipcRenderer.invoke(APP_SHUTDOWN_CHANNELS.action, action, revision),
    onAppShutdownStateChanged: (callback: (state: AppShutdownSnapshot) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: AppShutdownSnapshot) => callback(state)
      ipcRenderer.on(APP_SHUTDOWN_CHANNELS.changed, listener)
      return () => { ipcRenderer.removeListener(APP_SHUTDOWN_CHANNELS.changed, listener) }
    },
    getAppUpdateState: (): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.getState),
    checkForAppUpdates: (): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.check),
    downloadAppUpdate: (): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.download),
    restartAndInstallAppUpdate: (): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.restartAndInstall),
    notifyAppUpdateNetworkOnline: (): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.notifyOnline),
    setAppUpdateAllowPrerelease: (allowPrerelease: boolean): Promise<AppUpdateSnapshotDto> => ipcRenderer.invoke(APP_UPDATE_CHANNELS.setAllowPrerelease, allowPrerelease),
    onAppUpdateStateChanged: (callback: (snapshot: AppUpdateSnapshotDto) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: AppUpdateSnapshotDto) => callback(snapshot)
      ipcRenderer.on(APP_UPDATE_CHANNELS.stateChanged, listener)
      return () => { ipcRenderer.removeListener(APP_UPDATE_CHANNELS.stateChanged, listener) }
    },
    platform: process.platform,
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    maximize: (): Promise<void> => ipcRenderer.invoke('window:maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    quit: (): Promise<void> => ipcRenderer.invoke('window:quit'),
    hide: (): Promise<void> => ipcRenderer.invoke('window:hide'),
    show: (): Promise<void> => ipcRenderer.invoke('window:show'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
    getWindowCloseBehavior: (): Promise<ProductBootstrapState['windowBehavior']> =>
    ipcRenderer.invoke('window:close-behavior:get'),
    setWindowCloseBehavior: (updates: Partial<ProductBootstrapState['windowBehavior']>): Promise<ProductBootstrapState['windowBehavior']> =>
    ipcRenderer.invoke('window:close-behavior:set', updates),
    runEditCommand: (command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'): Promise<boolean> =>
    ipcRenderer.invoke('window:edit-command', command),
    listManualCatalog: (locale?: string): Promise<ManualCatalog> => ipcRenderer.invoke(MANUAL_CATALOG_CHANNEL, locale),
    readManual: (address: string, locale?: string): Promise<{ path: string; title: string; content: string }> => ipcRenderer.invoke(MANUAL_READ_CHANNEL, address, locale),
    openProductAddress: (address: string): Promise<boolean> => ipcRenderer.invoke(PRODUCT_LINK_OPEN_CHANNEL, address),
    consumeProductLinks: (): Promise<ProductLinkRequest[]> => ipcRenderer.invoke(PRODUCT_LINK_CONSUME_CHANNEL),
    acknowledgeProductLink: (id: string): Promise<void> => ipcRenderer.invoke(PRODUCT_LINK_ACK_CHANNEL, id),
    onProductLinkAvailable: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(PRODUCT_LINK_AVAILABLE_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(PRODUCT_LINK_AVAILABLE_CHANNEL, listener) }
  },
    consumeExternalFileOpens: (): Promise<ExternalFileOpenRequest[]> => ipcRenderer.invoke(EXTERNAL_FILE_OPEN_CONSUME_CHANNEL),
    acknowledgeExternalFileOpen: (id: string): Promise<void> => ipcRenderer.invoke(EXTERNAL_FILE_OPEN_ACK_CHANNEL, id),
    onExternalFileOpenAvailable: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL, listener) }
  },
    onMaximizedChange: (callback: (maximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => callback(maximized)
    ipcRenderer.on('window-maximized-changed', handler)
    return () => ipcRenderer.removeListener('window-maximized-changed', handler)
  },
    loadConfig: (): Promise<RendererAppConfig> =>
    ipcRenderer.invoke('config:load'),
    getProductBootstrap: (): Promise<ProductBootstrapState> =>
    ipcRenderer.invoke('config:product-bootstrap:get'),
    listSystemFonts: (): Promise<string[]> =>
    ipcRenderer.invoke('config:system-fonts:list'),
    onSettingsChanged: (callback: (event: SettingsChangedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: SettingsChangedEvent) => callback(value)
    ipcRenderer.on(SETTINGS_CHANGED_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_CHANGED_CHANNEL, listener) }
  },
    onSettingsRendererRequest: (callback: (request: SettingsRendererRequest) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: SettingsRendererRequest) => callback(value)
    ipcRenderer.on(SETTINGS_RENDERER_REQUEST_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_RENDERER_REQUEST_CHANNEL, listener) }
  },
    setSettingsRendererReady: (ready: boolean): void => ipcRenderer.send(SETTINGS_RENDERER_READY_CHANNEL, ready),
    respondSettingsRenderer: (response: SettingsRendererResponse): Promise<boolean> => ipcRenderer.invoke(SETTINGS_RENDERER_RESPONSE_CHANNEL, response),
    undoSettingsChange: (input: { changeId: string; sessionId: string }): Promise<SettingsOperationResult> => ipcRenderer.invoke(SETTINGS_UNDO_CHANNEL, input),
    getSettingsChange: (input: { changeId: string; sessionId: string }): Promise<SettingsOperationResult> => ipcRenderer.invoke(SETTINGS_CHANGE_GET_CHANNEL, input),
    onSettingsChangeUpdated: (callback: (event: SettingsChangeUpdatedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: SettingsChangeUpdatedEvent) => callback(value)
    ipcRenderer.on(SETTINGS_CHANGE_UPDATED_CHANNEL, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_CHANGE_UPDATED_CHANNEL, listener) }
  },
    onProductBootstrapChanged: (callback: (snapshot: ProductBootstrapState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: ProductBootstrapState) => callback(snapshot)
    ipcRenderer.on(PRODUCT_BOOTSTRAP_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(PRODUCT_BOOTSTRAP_CHANGED_CHANNEL, listener)
  },
    updateProductBootstrap: (updates: {
    account?: Partial<ProductBootstrapState['account']>
    appearance?: Partial<ProductBootstrapState['appearance']>
    windowBehavior?: Partial<ProductBootstrapState['windowBehavior']>
  }): Promise<ProductBootstrapState> =>
    ipcRenderer.invoke('config:product-bootstrap:update', updates),
    getLocalePreference: (): Promise<LocalePreference> =>
    ipcRenderer.invoke('config:locale-preference:get'),
    getSystemLanguages: (): Promise<string[]> =>
    ipcRenderer.invoke('config:system-languages:get'),
    setLocalePreference: (localePreference: LocalePreference): Promise<LocalePreference> =>
    ipcRenderer.invoke('config:locale-preference:set', localePreference),
    getMediaCaptureSettings: (): Promise<MediaCapturePreferences> => ipcRenderer.invoke('config:media-capture:get'),
    setMediaCaptureSettings: (updates: Partial<MediaCapturePreferences>): Promise<MediaCapturePreferences> =>
      ipcRenderer.invoke('config:media-capture:set', updates),
    getArchiveSettings: (): Promise<ArchiveSettingsDto> =>
    ipcRenderer.invoke('config:archive-settings:get'),
    setArchiveSettings: (payload: ArchiveSettingsUpdatePayload): Promise<ArchiveSettingsDto> =>
    ipcRenderer.invoke('config:archive-settings:set', payload),
    trashList: (payload?: TrashListPayload): Promise<TrashListResultPayload> =>
    ipcRenderer.invoke('trash:list', payload ?? {}),
    trashSession: (payload: SessionTrashPayload): Promise<TrashMutationResultPayload> =>
    ipcRenderer.invoke('trash:session', payload),
    getTrashSettings: (): Promise<TrashSettingsDto> =>
    ipcRenderer.invoke('trash:settings:get'),
    setTrashSettings: (payload: TrashSettingsUpdatePayload): Promise<TrashSettingsDto> =>
    ipcRenderer.invoke('trash:settings:set', payload),
    changeSessionArchives: (request: SessionArchiveBatchRequest): Promise<SessionArchiveBatchResult> =>
      ipcRenderer.invoke('session:change-archives', request),
    trashRestore: (payload: TrashRestorePayload): Promise<TrashMutationResultPayload> =>
    ipcRenderer.invoke('trash:restore', payload),
    trashDeletePermanent: (payload: TrashPermanentDeletePayload): Promise<TrashMutationResultPayload> =>
    ipcRenderer.invoke('trash:delete-permanent', payload),
    trashDeleteTemporarySessions: (payload?: TrashTemporarySessionsDeletePayload): Promise<TrashTemporarySessionsDeleteResultPayload> =>
    ipcRenderer.invoke('trash:sessions:delete-temporary', payload ?? {}),
    inspectStorageUsage: (): Promise<StorageUsageSnapshotDto> =>
      ipcRenderer.invoke(STORAGE_MANAGEMENT_CHANNELS.inspect),
    clearStorageCache: (payload: StorageClearCacheRequestDto): Promise<StorageClearCacheResultDto> =>
      ipcRenderer.invoke(STORAGE_MANAGEMENT_CHANNELS.clearCache, payload),
    openStorageDirectory: (payload: StorageOpenDirectoryRequestDto): Promise<StorageOpenDirectoryResultDto> =>
      ipcRenderer.invoke(STORAGE_MANAGEMENT_CHANNELS.openDirectory, payload),
  }
}
