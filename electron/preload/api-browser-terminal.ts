// SPDX-License-Identifier: MPL-2.0

import type * as Electron from 'electron'
import type { PreloadBridgeContext } from './preload-ipc-cache'
import { COMPUTER_USE_CONTROL_CHANNEL, COMPUTER_USE_GET_STATE_CHANNEL, COMPUTER_USE_PREVIEW_CHANNEL, COMPUTER_USE_STATE_CHANGED_CHANNEL, type ComputerUseControlRequest, type ComputerUseControlResult, type ComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import type { HeadlessBrowserApi } from '@shared/browser/headlessBrowser'
import type { TerminalWorkbenchCreateRequest, TerminalWorkbenchExecuteRequest, TerminalWorkbenchOutput, TerminalWorkbenchState, TerminalQuoteRequest, TerminalQuoteEvent } from '@shared/terminal/terminalWorkbench'
import type { BrowserWorkbenchActionRequest, BrowserWorkbenchActionResult, BrowserWorkbenchCreateTabRequest, BrowserWorkbenchOpenDevToolsRequest, BrowserWorkbenchTabRequest, BrowserWorkbenchBoundsRequest, BrowserWorkbenchDownloadListRequest, BrowserWorkbenchDownloadEntry, BrowserWorkbenchDownloadListResult, BrowserWorkbenchObserveRequest, BrowserWorkbenchObserveResult, BrowserWorkbenchOpenRequest, BrowserWorkbenchSearchRequest, BrowserWorkbenchSnapshot, BrowserWorkbenchSnapshotRequest, BrowserWorkbenchState, BrowserWorkbenchZoomRequest } from '@shared/browser/browserWorkbench'
import type { BrowserReviewApi, BrowserReviewState } from '@shared/browser/browserReview'
import type { BrowserUserActionsApi } from '@shared/browser/browserUserActions'
import { applyTerminalOutputUpdate, type TerminalOutputUpdate } from '@shared/terminal/terminalWorkbench'

export function createBrowserTerminalPreloadApi({ ipcRenderer }: PreloadBridgeContext) {
  let latestTerminal: TerminalWorkbenchState | undefined
  let publishedRevision: number | undefined
  let readingTerminal: Promise<TerminalWorkbenchState> | undefined
  const terminalListeners = new Set<(state: TerminalWorkbenchState) => void>()
  const retainTerminal = (state: TerminalWorkbenchState) => {
    if (!terminalListeners.size) return state
    if (!latestTerminal || latestTerminal.revision < state.revision) latestTerminal = state
    return latestTerminal
  }
  const getTerminal = () => readingTerminal ??= (ipcRenderer.invoke('terminal-workbench:get-state') as Promise<TerminalWorkbenchState>)
    .then(retainTerminal).finally(() => { readingTerminal = undefined })
  const publishTerminal = (state: TerminalWorkbenchState) => {
    if (!terminalListeners.size) return
    const snapshot = retainTerminal(state)
    if (publishedRevision !== undefined && snapshot.revision <= publishedRevision) return
    publishedRevision = snapshot.revision
    for (const listener of terminalListeners) listener(snapshot)
  }
  const terminalChanged = (_event: Electron.IpcRendererEvent, state: TerminalWorkbenchState) => publishTerminal(state)
  const terminalOutput = (_event: Electron.IpcRendererEvent, update: TerminalOutputUpdate) => {
    const next = latestTerminal && applyTerminalOutputUpdate(latestTerminal, update)
    if (next) {
      if (next !== latestTerminal) publishTerminal(next)
      return
    }
    void getTerminal().then(state => {
      if (state.revision < update.revision) void getTerminal().then(publishTerminal).catch(() => {})
      else publishTerminal(state)
    }).catch(() => {})
  }
  return {
    browserWorkbenchExtensionCount: (): Promise<number> => ipcRenderer.invoke('browser-workbench:extension-count'),
    browserWorkbenchExtensionCatalog: (refresh = false): Promise<import('@shared/browser/browserExtensionCatalog').BrowserCatalogEntry[]> =>
      ipcRenderer.invoke('browser-workbench:extension-catalog', refresh),
    browserWorkbenchExtensionsRequest: (input: import('@shared/browser/browserExtensions').BrowserExtensionsRequest): Promise<import('@shared/browser/browserExtensions').BrowserExtensionsState> =>
      ipcRenderer.invoke('browser-workbench:extensions', input),
    onBrowserWorkbenchExtensionsChanged: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('browser-workbench:extensions-changed', listener)
      return () => { ipcRenderer.removeListener('browser-workbench:extensions-changed', listener) }
    },
    browserWorkbenchGetState: (): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:get-state'),
    browserUserDataRequest: (request: import('@shared/browser/browserUserData').BrowserUserDataRequest): Promise<import('@shared/browser/browserUserData').BrowserUserDataResponse> => ipcRenderer.invoke('browser-workbench:user-data', request),
    browserAccountWorkflowRequest: (request: import('@shared/browser/browserAccountWorkflow').BrowserAccountWorkflowRequest): Promise<import('@shared/browser/browserAccountWorkflow').BrowserAccountWorkflowResponse> => ipcRenderer.invoke('browser-workbench:account-workflow', request),
    onBrowserAccountWorkflowChanged: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('browser-workbench:account-workflow-changed', listener); return () => { ipcRenderer.removeListener('browser-workbench:account-workflow-changed', listener) } },
    browserTranslationRequest: (request: import('@shared/browser/browserUserData').BrowserTranslationManagementRequest): Promise<import('@shared/browser/browserUserData').BrowserTranslationManagementResponse> => ipcRenderer.invoke('browser-workbench:translations', request),
    onBrowserLanguagePacksChanged: (callback: (state: import('@hongbaoshu/frontend-api/plugin').HbsBrowserLanguagePacksState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: import('@hongbaoshu/frontend-api/plugin').HbsBrowserLanguagePacksState) => callback(state)
      ipcRenderer.on('browser-workbench:language-packs-changed', listener)
      return () => { ipcRenderer.removeListener('browser-workbench:language-packs-changed', listener) }
    },
    browserWorkbenchPresentationResult: (payload: { requestId: string; reason: import('@shared/browser/browserPresentation').BrowserPresentationReceipt['reason'] }): Promise<void> =>
    ipcRenderer.invoke('browser-workbench:presentation-result', payload),
    browserCompanionRequest: (input: import('@hongbaoshu/frontend-api/plugin').HbsBrowserCompanionRequest): Promise<import('@hongbaoshu/frontend-api/plugin').HbsBrowserCompanionState> => ipcRenderer.invoke('browser-workbench:companion', input),
    browserWorkbenchGetPageFrame: (input: { target: import('@shared/browser/browserPresentation').BrowserPageTarget; activityKey?: string }): Promise<import('@shared/browser/browserPresentation').BrowserPageFrame | null> => ipcRenderer.invoke('browser-workbench:page-frame', input),
    browserWorkbenchControlPage: (payload: { target: import('@shared/browser/browserPresentation').BrowserPageTarget; action: 'pause' | 'takeover' | 'resume' | 'finish' | 'close' }): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:control-page', payload),
    getHeadlessBrowserSetup: (): ReturnType<HeadlessBrowserApi['getHeadlessBrowserSetup']> => ipcRenderer.invoke('browser-headless:get-setup'),
    saveHeadlessBrowserSetup: (input: Parameters<HeadlessBrowserApi['saveHeadlessBrowserSetup']>[0]): ReturnType<HeadlessBrowserApi['saveHeadlessBrowserSetup']> => ipcRenderer.invoke('browser-headless:save-setup', input),
    closeHeadlessBrowserSessions: (): Promise<void> => ipcRenderer.invoke('browser-headless:close-sessions'),
    browserWorkbenchGetReview: (payload?: Parameters<BrowserReviewApi['browserWorkbenchGetReview']>[0]): Promise<BrowserReviewState> => ipcRenderer.invoke('browser-workbench:get-review', payload),
    browserWorkbenchGetPreferences: (): ReturnType<BrowserUserActionsApi['browserWorkbenchGetPreferences']> => ipcRenderer.invoke('browser-workbench:get-preferences'),
    browserWorkbenchLibraryRequest: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchLibraryRequest']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchLibraryRequest']> => ipcRenderer.invoke('browser-workbench:library', payload),
    onBrowserWorkbenchLibraryChanged: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('browser-workbench:library-changed', listener); return () => { ipcRenderer.removeListener('browser-workbench:library-changed', listener) } },
    browserWorkbenchSetPreferences: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchSetPreferences']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchSetPreferences']> => ipcRenderer.invoke('browser-workbench:set-preferences', payload),
    browserWorkbenchSetViewport: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchSetViewport']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchSetViewport']> => ipcRenderer.invoke('browser-workbench:set-viewport', payload),
    browserWorkbenchOpenLocalFile: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchOpenLocalFile']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchOpenLocalFile']> => ipcRenderer.invoke('browser-workbench:open-local-file', payload),
    browserWorkbenchSaveScreenshot: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchSaveScreenshot']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchSaveScreenshot']> => ipcRenderer.invoke('browser-workbench:save-screenshot', payload),
    browserWorkbenchSaveLink: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchSaveLink']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchSaveLink']> => ipcRenderer.invoke('browser-workbench:save-link', payload),
    browserWorkbenchClearBrowsingData: (): ReturnType<BrowserUserActionsApi['browserWorkbenchClearBrowsingData']> => ipcRenderer.invoke('browser-workbench:clear-browsing-data'),
    browserWorkbenchOpenExternalLink: (payload: (Parameters<BrowserUserActionsApi['browserWorkbenchOpenExternalLink']>[0] & { tabId?: string; preferAuthReferrer?: boolean }) | { tabId: string; url?: string; preferAuthReferrer?: boolean }): ReturnType<BrowserUserActionsApi['browserWorkbenchOpenExternalLink']> => ipcRenderer.invoke('browser-workbench:open-external-link', payload),
    browserWorkbenchOpenDevTools: (payload?: BrowserWorkbenchOpenDevToolsRequest): Promise<null> => ipcRenderer.invoke('browser-workbench:open-devtools', payload),
    browserWorkbenchListDevServers: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchListDevServers']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchListDevServers']> => ipcRenderer.invoke('browser-workbench:list-dev-servers', payload),
    browserWorkbenchStartDevServer: (payload: Parameters<BrowserUserActionsApi['browserWorkbenchStartDevServer']>[0]): ReturnType<BrowserUserActionsApi['browserWorkbenchStartDevServer']> => ipcRenderer.invoke('browser-workbench:start-dev-server', payload),
    browserWorkbenchSetReviewMode: (payload: Parameters<BrowserReviewApi['browserWorkbenchSetReviewMode']>[0]): Promise<BrowserReviewState> => ipcRenderer.invoke('browser-workbench:set-review-mode', payload),
    browserWorkbenchCaptureReview: (payload: Parameters<BrowserReviewApi['browserWorkbenchCaptureReview']>[0]): Promise<BrowserReviewState> => ipcRenderer.invoke('browser-workbench:capture-review', payload),
    browserWorkbenchMutateAnnotation: (payload: Parameters<BrowserReviewApi['browserWorkbenchMutateAnnotation']>[0]): Promise<BrowserReviewState> => ipcRenderer.invoke('browser-workbench:mutate-annotation', payload),
    browserWorkbenchReadAnnotationAttachment: (payload: Parameters<BrowserReviewApi['browserWorkbenchReadAnnotationAttachment']>[0]): ReturnType<BrowserReviewApi['browserWorkbenchReadAnnotationAttachment']> => ipcRenderer.invoke('browser-workbench:read-annotation-attachment', payload),
    onBrowserWorkbenchReviewChanged: (callback: (state: BrowserReviewState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: BrowserReviewState) => callback(state)
    ipcRenderer.on('browser-workbench:review-changed', handler)
    return () => { ipcRenderer.removeListener('browser-workbench:review-changed', handler) }
  },
    terminalWorkbenchGetState: getTerminal,
    terminalWorkbenchOpenOutputDirectory: (): Promise<void> => ipcRenderer.invoke('terminal-workbench:open-output-directory'),
    terminalWorkbenchCreate: (payload: TerminalWorkbenchCreateRequest): Promise<TerminalWorkbenchState> => ipcRenderer.invoke('terminal-workbench:create', payload),
    terminalWorkbenchExecute: (payload: TerminalWorkbenchExecuteRequest): Promise<TerminalWorkbenchState> => ipcRenderer.invoke('terminal-workbench:execute', payload),
    terminalWorkbenchSelect: (id: string, sessionId?: string | null): Promise<TerminalWorkbenchState> => ipcRenderer.invoke('terminal-workbench:select', { id, sessionId }),
    terminalWorkbenchPromoteDraft: (sessionId: string): Promise<void> => ipcRenderer.invoke('terminal-workbench:promote-draft', { sessionId }),
    terminalWorkbenchQuote: (payload: TerminalQuoteRequest & { sessionId: string | null }): Promise<void> => ipcRenderer.invoke('terminal-workbench:quote', payload),
    onTerminalWorkbenchQuote: (callback: (event: TerminalQuoteEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: TerminalQuoteEvent) => callback(payload)
    ipcRenderer.on('terminal-workbench:quote', handler)
    return () => { ipcRenderer.removeListener('terminal-workbench:quote', handler) }
  },
    terminalWorkbenchInput: (id: string, data: string, executionId?: string): Promise<void> => ipcRenderer.invoke('terminal-workbench:input', { id, data, ...(executionId !== undefined ? { executionId } : {}) }),
    terminalWorkbenchResize: (id: string, columns: number, rows: number): Promise<void> => ipcRenderer.invoke('terminal-workbench:resize', { id, columns, rows }),
    terminalWorkbenchClose: (id: string): Promise<TerminalWorkbenchState> => ipcRenderer.invoke('terminal-workbench:close', { id }),
    terminalWorkbenchRemove: (id: string): Promise<TerminalWorkbenchState> => ipcRenderer.invoke('terminal-workbench:remove', { id }),
    terminalWorkbenchReadOutput: (id: string, offset: number): Promise<TerminalWorkbenchOutput> => ipcRenderer.invoke('terminal-workbench:read-output', { id, offset }),
    terminalWorkbenchExportOutput: (id: string): Promise<string | null> => ipcRenderer.invoke('terminal-workbench:export-output', { id }),
    onTerminalWorkbenchChanged: (callback: (state: TerminalWorkbenchState) => void) => {
    if (!terminalListeners.size) {
      ipcRenderer.on('terminal-workbench:changed', terminalChanged)
      ipcRenderer.on('terminal-workbench:output', terminalOutput)
    }
    terminalListeners.add(callback)
    return () => {
      terminalListeners.delete(callback)
      if (!terminalListeners.size) {
        ipcRenderer.removeListener('terminal-workbench:changed', terminalChanged)
        ipcRenderer.removeListener('terminal-workbench:output', terminalOutput)
        latestTerminal = undefined
        publishedRevision = undefined
      }
    }
  },
    browserWorkbenchCreateTab: (payload?: BrowserWorkbenchCreateTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:create-tab', payload),
    browserWorkbenchSelectTab: (payload: BrowserWorkbenchTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:select-tab', payload),
    browserWorkbenchOpen: (payload: BrowserWorkbenchOpenRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:open', payload),
    browserWorkbenchSearch: (payload: BrowserWorkbenchSearchRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:search', payload),
    browserWorkbenchSetBounds: (payload: BrowserWorkbenchBoundsRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:set-bounds', payload),
    browserWorkbenchSetZoomFactor: (payload: BrowserWorkbenchZoomRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:set-zoom-factor', payload),
    browserWorkbenchGoBack: (payload?: BrowserWorkbenchTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:go-back', payload),
    browserWorkbenchGoForward: (payload?: BrowserWorkbenchTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:go-forward', payload),
    browserWorkbenchReload: (payload?: BrowserWorkbenchTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:reload', payload),
    browserWorkbenchClose: (payload?: BrowserWorkbenchTabRequest): Promise<BrowserWorkbenchState> =>
    ipcRenderer.invoke('browser-workbench:close', payload),
    browserWorkbenchCaptureSnapshot: (payload?: BrowserWorkbenchSnapshotRequest): Promise<BrowserWorkbenchSnapshot> =>
    ipcRenderer.invoke('browser-workbench:capture-snapshot', payload),
    browserWorkbenchObserve: (payload?: BrowserWorkbenchObserveRequest): Promise<BrowserWorkbenchObserveResult> =>
    ipcRenderer.invoke('browser-workbench:observe', payload),
    browserWorkbenchPerformAction: (payload: BrowserWorkbenchActionRequest): Promise<BrowserWorkbenchActionResult> =>
    ipcRenderer.invoke('browser-workbench:perform-action', payload),
    browserWorkbenchStopAutomation: (payload: BrowserWorkbenchTabRequest): Promise<void> =>
    ipcRenderer.invoke('browser-workbench:stop-automation', payload),
    browserWorkbenchListDownloads: (payload?: BrowserWorkbenchDownloadListRequest): Promise<BrowserWorkbenchDownloadListResult> =>
    ipcRenderer.invoke('browser-workbench:list-downloads', payload),
    browserWorkbenchControlDownload: (payload: { id: string; action: 'cancel' | 'pause' | 'resume' }): Promise<BrowserWorkbenchDownloadEntry> =>
    ipcRenderer.invoke('browser-workbench:control-download', payload),
    browserWorkbenchDownload: (payload: { tabId: string; url: string }): Promise<void> =>
    ipcRenderer.invoke('browser-workbench:download', payload),
    onBrowserWorkbenchStateChanged: (callback: (state: BrowserWorkbenchState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: BrowserWorkbenchState) => callback(state)
    ipcRenderer.on('browser-workbench:state-changed', handler)
    return () => ipcRenderer.removeListener('browser-workbench:state-changed', handler)
  },
    terminalWorkbenchShells: (refresh = false): Promise<Omit<import('@shared/terminal/terminalWorkbench').TerminalLaunchOptions, 'directories'>> => ipcRenderer.invoke('terminal-workbench:shells', { refresh }),
    terminalWorkbenchSetDefaultShell: (id: string): Promise<string> => ipcRenderer.invoke('terminal-workbench:set-default-shell', { id }),
    computerUsePreview: (previewId: string): Promise<string | null> =>
    ipcRenderer.invoke(COMPUTER_USE_PREVIEW_CHANNEL, previewId),
    computerUseGetState: (): Promise<ComputerUseStatusSnapshot> =>
    ipcRenderer.invoke(COMPUTER_USE_GET_STATE_CHANNEL),
    computerUseControl: (payload: ComputerUseControlRequest): Promise<ComputerUseControlResult> =>
    ipcRenderer.invoke(COMPUTER_USE_CONTROL_CHANNEL, payload),
    onComputerUseStateChanged: (callback: (snapshot: ComputerUseStatusSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: ComputerUseStatusSnapshot) => callback(snapshot)
    ipcRenderer.on(COMPUTER_USE_STATE_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(COMPUTER_USE_STATE_CHANGED_CHANNEL, handler)
  },
  }
}
