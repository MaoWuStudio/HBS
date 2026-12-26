// SPDX-License-Identifier: MPL-2.0
import { sessionSpeedHint } from '@/features/chat/models/sessionSpeedHint'
import { createRuntimePort } from '@/features/runtime-preview/runtimeRegistry'
import { useExtensionUi } from './useExtensionUi'
import { ExtensionCommandDialog } from './ExtensionCommandDialog'
import { ExtensionModelDialog } from './ExtensionModelDialog'
import { openUsageNotice } from '@/features/agent/agentUsageNavigation'
import {readSecretaryTone} from '@shared/secretary/secretaryCall'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { claimExclusiveVoicePlayback, registerExclusiveVoicePlaybackStopper } from '@/features/voice/liveVoiceRecordingPlayback'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { lazy, Suspense } from 'react'
import type { ActiveWavRecording } from '@/features/voice/wavRecorder'
import { getVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { useHbsFrontendClient, type HbsContextPolicySnapshot } from '@hongbaoshu/frontend-api/experimental'
import type { ExtensionWorkbenchViewState } from '@/app/workbenchStoreTypes'
import { useNavigate, useParams } from 'react-router-dom'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { useWorkbenchStore } from '@/store'
import { requestExtensionAppPopover } from './extensionAppPopoverRequest'
import {
  bindActiveExtensionPageDocumentClose,
  bindExtensionSurfaceDocumentClose,
  openExtensionApp,
  openExtensionWorkbenchView,
} from './extensionWorkbenchViews'
import { resolveDocumentsModelSelection } from '@/frontend-runtime/legacyDocumentsCapability'
import type { HbsDocumentReference, HbsDocumentsMethods } from '@hongbaoshu/frontend-api/experimental'
import { ArrowLeft, RotateCw } from 'lucide-react'
import type { ExtensionAppDocument, ExtensionErrorCode, ExtensionResult } from '@shared/extensions/extensionContracts'
import { extensionAppPath, useInstalledExtensions } from './ExtensionRegistry'
import './extensions.css'
import { useExtensionBrowserViewport } from './useExtensionBrowserViewport'
import { performExtensionWorkbenchAction } from './extensionWorkbenchActions'
import type { HbsBrowserReferences, HbsBrowserReview } from '@hongbaoshu/frontend-api/plugin'
import { applyBrowserComposerReferences } from '@/features/browser/browserComposerReferences'
import { showBrowserPage } from '@/features/browser/browserPresentationState'
import { acceptBrowserPageState, browserPageViews, readBrowserPageState } from '@/features/browser/browserPageState'
import type { BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import { browserPageKey, readBrowserPageTarget } from '@shared/browser/browserPresentation'
import { prepareBrowserContinuation } from '@/features/browser/browserTaskContinuation'
import { useFileIconMode } from '@/features/content/fileIconPreferences'
import { useExtensionGitPopover } from './useExtensionGitPopover'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchCommands, type WorkbenchCommandId } from '@/features/commands/workbenchCommands'
import { observeExtensionUiEnvironment, readExtensionUiEnvironment } from './extensionUiEnvironment'
import { getActiveExtensionPluginMessages } from '@shared/i18n/core'
import { notifyWorkspaceGitChanged } from '@/features/diff/workspaceGitChanges'
import { useWorkspaceCollectionsOptional } from '@/frontends/default/shell/WorkspaceCollections'
import {
  buildWorkspaceSlotsSnapshot, isWorkspaceFileAction,
  performWorkspaceSlotsRequest,
  type WorkspaceSlotsHostBridge,
} from './extensionWorkspaceSlotsBridge'
import {
  buildLegacyAssistantAttachmentPreview,
  handleExtensionMediaPreviewEditImage,
  handleExtensionMediaPreviewOpen,
  type ExtensionMediaPreviewHostContext,
  type HostExtensionMediaPreviewSession,
} from './extensionMediaPreviewBridge'
import type { HostExtensionUiArtifactSession } from './HostGenUiPreviewDialog'
import {
  getStudioProjectState,
  openStudioSurface,
  resolveForegroundStudioSessionId,
  setStudioDockOpen,
  useStudioProjectState,
} from './studioProjectSessionState'
import {
  clearAssistantHubHostState,
  narrowAssistantPendingDecisions,
  setAssistantHubActiveContactSession,
  setAssistantHubComposerViewportBounds,
  setAssistantHubPendingDecisions,
  useAssistantHubHostState,
} from './assistantHubSessionState'

const HostFilePreview = lazy(() => import('@/features/chat/attachments/WorkbenchFilePreviewDialog').then(module => ({ default: module.WorkbenchFilePreviewDialog })))
const HostMediaLightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then(module => ({ default: module.WorkbenchMediaLightbox })))
const HostGenUiPreview = lazy(() => import('./HostGenUiPreviewDialog').then(module => ({ default: module.HostGenUiPreviewDialog })))
const SecretaryDecisions = lazy(() => import('@/frontends/default/chat/PrototypeInterruptions').then(module => ({ default: module.PrototypeInterruptions })))

// UI navigation only. Composer send and approval actions never cross this bridge.
const NAVIGATION_SHORTCUTS = ['search.open', 'quick-open.open', 'conversation.new', 'sidebar.toggle', 'agent.open', 'settings.open',
  'surface.diff', 'surface.session', 'surface.terminal', 'surface.browser', 'surface.ledger', 'surface.tasks', 'surface.images'] as const satisfies readonly WorkbenchCommandId[]

const EXTENSION_ERROR_CODES = new Set<ExtensionErrorCode>([
  'unavailable',
  'invalid_manifest',
  'unsupported_manifest_version',
  'unsupported_contribution',
  'invalid_package_path',
  'already_installed',
  'not_found',
  'disabled',
  'invalid_setting',
  'invalid_app_state',
  'storage_incompatible',
  'storage_invalid',
  'untrusted_sender',
])

function toControlledExtensionError(failure: unknown): Readonly<{ code: ExtensionErrorCode; message: string }> {
  if (failure && typeof failure === 'object') {
    const candidate = failure as { code?: unknown; message?: unknown }
    if (typeof candidate.code === 'string' && EXTENSION_ERROR_CODES.has(candidate.code as ExtensionErrorCode)) {
      const msg = typeof candidate.message === 'string' && candidate.message.trim()
        ? candidate.message.trim()
        : candidate.code
      return { code: candidate.code as ExtensionErrorCode, message: msg }
    }
  }
  const rawMessage = failure instanceof Error && failure.message.trim()
    ? failure.message.trim()
    : typeof failure === 'string' && failure.trim()
      ? failure.trim()
      : 'The app request is unavailable.'
  const code: ExtensionErrorCode = rawMessage.includes('disabled')
    ? 'disabled'
    : rawMessage.includes('not_found')
      ? 'not_found'
      : rawMessage.includes('invalid_setting')
        ? 'invalid_setting'
        : rawMessage.includes('invalid_app_state')
          ? 'invalid_app_state'
          : rawMessage.includes('untrusted_sender')
            ? 'untrusted_sender'
            : 'unavailable'
  return { code, message: rawMessage }
}

/** The source Window, never a package ID sent by the page, binds requests to an app. */
export function ExtensionAppFrame({ document, context, popover = false, navigate }: { navigate?: (path: string) => void; document: ExtensionAppDocument; context?: unknown; popover?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const generation = useRef(0)
  const runtime = useRef<ReturnType<typeof createRuntimePort> | null>(null)
  const loaded = useRef(false)
  const [imSession, setImSession] = useState<string | null>(null)
  const assistantHubHost = useAssistantHubHostState()
  const [decisionBounds, setDecisionBounds] = useState({ left: 0, width: 0, bottom: 0 })
  const [previewSession, setPreviewSession] = useState<HostExtensionMediaPreviewSession | null>(null)
  const [uiArtifactSession, setUiArtifactSession] = useState<HostExtensionUiArtifactSession | null>(null)
  const cancelPendingPreviewEditsRef = useRef<Set<() => void>>(new Set())
  const readSequence = useRef(0)
  const sceneIdRef = useRef<string | null>(null)
  const recorder = useRef<{ sessionId: string | null; spaceId: string | null; id: string; acquisition: AbortController; audio?: ActiveWavRecording } | null>(null)
  const inactive = useRef(false)
  inactive.current = !!context && typeof context === 'object' && 'active' in context && context.active === false
  const cancelDictation = useCallback(() => {
    const current = recorder.current
    recorder.current = null
    current?.acquisition.abort()
    current?.audio?.cancel()
  }, [])
  const imSessionRef = useRef<string | null>(null)
  const dismissHostPreview = useCallback(() => {
    const pending = [...cancelPendingPreviewEditsRef.current]
    cancelPendingPreviewEditsRef.current.clear()
    for (const cancel of pending) cancel()
    setPreviewSession(null)
    setUiArtifactSession(null)
  }, [])
  const openCodingSessionFromUiArtifact = useCallback((sourceSessionId: string, targetCodingSessionId: string) => {
    if (!navigate) return
    const epoch = generation.current
    const target = { extensionId: document.extensionId, appId: document.appId, documentUrl: document.url }
    void (async () => {
      try {
        const response = await window.workbench.extensionsWorkbenchRequest({
          ...target,
          capability: 'assistantHubV1',
          request: { method: 'resolveHandoff', input: { sessionId: sourceSessionId, target: targetCodingSessionId } },
        })
        if (!response.ok) throw new Error(response.error.message)
        if (epoch !== generation.current || !frame.current) return
        const state = useWorkbenchStore.getState()
        await state.hydrateSessionIndex({ preserveActiveView: true })
        if (epoch !== generation.current || !frame.current) return
        const switched = await state.switchSession(targetCodingSessionId, { preserveActiveView: true })
        if (switched !== 'activated') throw new Error('未能打开工程会话。')
        if (epoch !== generation.current || !frame.current) return
        setUiArtifactSession(null)
        navigate('/')
      } catch (failure) {
        useWorkbenchStore.getState().addToast({
          type: 'error',
          message: failure instanceof Error && failure.message.trim() ? failure.message : '未能打开工程会话。',
        })
      }
    })()
  }, [document.appId, document.extensionId, document.url, navigate])
  useEffect(() => {
    if (!document.bundledSecretary) return
    setAssistantHubActiveContactSession(imSession)
  }, [document.bundledSecretary, imSession])
  useEffect(() => {
    if (!document.bundledSecretary) return
    const sync = () => {
      const rect = frame.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0 || decisionBounds.width <= 0) {
        setAssistantHubComposerViewportBounds(null)
        return
      }
      setAssistantHubComposerViewportBounds({
        left: Math.round(rect.left + decisionBounds.left),
        width: Math.round(decisionBounds.width),
        bottom: Math.max(12, Math.round(window.innerHeight - rect.bottom + decisionBounds.bottom)),
      })
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [document.bundledSecretary, decisionBounds])
  useEffect(() => () => {
    cancelDictation()
    dismissHostPreview()
    if (document.bundledSecretary) clearAssistantHubHostState()
  }, [cancelDictation, dismissHostPreview, document.bundledSecretary, document.url])
  useEffect(() => {
    if (inactive.current) cancelDictation()
  }, [cancelDictation, context])
  const installedRegistry = useInstalledExtensions()
  const installedRegistryRef = useRef(installedRegistry)
  installedRegistryRef.current = installedRegistry
  const ui = useExtensionUi(document, !installedRegistry.subscribed || installedRegistry.loading
    || installedRegistry.extensions.some(item => item.id === document.extensionId && item.enabled
      && item.contributes.apps.some(app => app.id === document.appId)))
  const uiRef = useRef(ui)
  uiRef.current = ui
  const workspaceCollections = useWorkspaceCollectionsOptional()
  const studioProjectState = useStudioProjectState()
  const workspaceSlotsHostRef = useRef<WorkspaceSlotsHostBridge | null>(null)
  workspaceSlotsHostRef.current = workspaceCollections
    ? {
        entries: workspaceCollections.entries,
        openEditor: workspaceCollections.open,
        openSlotAttach: workspaceCollections.openSlotAttach,
        detachSlot: workspaceCollections.detachSlot,
      }
    : null
  const lastWorkspaceSlotsSentRef = useRef<Map<string, string>>(new Map())
  const [terminalDropTarget, setTerminalDropTarget] = useState<{ sessionId: string; shellId: string | null } | null>(null)
  const clearTerminalDropTarget = useCallback(() => {
    setTerminalDropTarget((previous) => {
      if (previous) {
        frame.current?.contentWindow?.postMessage({ channel: 'hbs:terminal-drop-end' }, '*')
      }
      return null
    })
  }, [])
  useGlobalDragReset(Boolean(terminalDropTarget), clearTerminalDropTarget)
  const [fileLeaseDropActive, setFileLeaseDropActive] = useState(false)
  const clearFileLeaseDropTarget = useCallback(() => {
    setFileLeaseDropActive((previous) => {
      if (previous) {
        frame.current?.contentWindow?.postMessage({ channel: 'hbs:file-leases-drop-end' }, '*')
      }
      return false
    })
  }, [])
  useGlobalDragReset(fileLeaseDropActive, clearFileLeaseDropTarget)
  const gitPopup = useExtensionGitPopover(document, () => frame.current ? generation.current : null)
  const uiText = usePrototypeText()
  const gitPopupRef = useRef(gitPopup)
  gitPopupRef.current = gitPopup
  const fileIconMode = useFileIconMode()
  const commands = useWorkbenchCommands(), commandsRef = useRef(commands)
  commandsRef.current = commands
  useEffect(() => {
    if (!popover) return
    return window.workbench.onExtensionsPopoverSafeMode?.(url => {
      if (url === document.url) commandsRef.current.execute('appearance.css-safe-mode')
    })
  }, [popover, document.url])
  const shortcutRevision = NAVIGATION_SHORTCUTS.map(command => commands.binding(command)).join('\0')
  const viewport = useExtensionBrowserViewport(document, frame)
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport
  const contextRef = useRef(context)
  contextRef.current = context
  const lastPostedContextRef = useRef<string | null>(null)
  const sendEnvironment = () => {
    if (!document.capabilities?.uiEnvironmentV1) return
    const languageMessages = getActiveExtensionPluginMessages(document.packageId)
    frame.current?.contentWindow?.postMessage({ channel: 'hbs:ui-environment', ...readExtensionUiEnvironment(popover), ...(languageMessages ? { languageMessages } : {}), fileIconMode,
      shortcuts: document.capabilities.workbenchV1 ? NAVIGATION_SHORTCUTS.map(command => ({ command, binding: commandsRef.current.binding(command) })) : [] }, '*')
  }
  const postWorkspaceSlotsSnapshots = useCallback((force = false) => {
    if (!loaded.current || !document.capabilities?.workspaceSlotsV1 || !workspaceCollections) return
    const extension = installedRegistryRef.current.extensions.find((item) => item.id === document.extensionId)
    const declared = extension?.contributes.workspaceSlots ?? []
    for (const slot of declared) {
      const snapshot = buildWorkspaceSlotsSnapshot(document.extensionId, slot.id, workspaceCollections.entries)
      const serialized = JSON.stringify(snapshot)
      if (!force && lastWorkspaceSlotsSentRef.current.get(slot.id) === serialized) continue
      lastWorkspaceSlotsSentRef.current.set(slot.id, serialized)
      frame.current?.contentWindow?.postMessage(
        { channel: 'hbs:workbench-changed', capability: 'workspaceSlotsV1', value: snapshot },
        '*',
      )
    }
  }, [document.capabilities?.workspaceSlotsV1, document.extensionId, workspaceCollections])
  useEffect(() => {
    lastPostedContextRef.current = null
    lastWorkspaceSlotsSentRef.current.clear()
    setFileLeaseDropActive(false)
  }, [document.url])
  useEffect(() => {
    postWorkspaceSlotsSnapshots(false)
  }, [postWorkspaceSlotsSnapshots, studioProjectState.activeProject, studioProjectState.dockOpen, installedRegistry.extensions])
  useEffect(() => {
    if (!document.capabilities?.uiEnvironmentV1) return
    const release = observeExtensionUiEnvironment(sendEnvironment)
    sendEnvironment()
    return release
  }, [document.url, fileIconMode, shortcutRevision, popover])
  const presentationContext = !popover && document.capabilities?.browserV1 ? { ...(context && typeof context === 'object' ? context : {}), nativeVisible: viewport.visible } : context
  const postPresentationContext = (force = false) => {
    if (!loaded.current || presentationContext === undefined) return
    let serialized: string | null = null
    try { serialized = JSON.stringify(presentationContext) } catch { serialized = null }
    if (!force && serialized !== null && lastPostedContextRef.current === serialized) return
    lastPostedContextRef.current = serialized
    frame.current?.contentWindow?.postMessage({ channel: 'hbs:app-context', context: presentationContext }, '*')
  }
  useEffect(() => { postPresentationContext(false) }, [context, viewport.visible, document.url, popover])
  useEffect(() => {
    let active = true
    const closing = new Set<string>()
    const annotationProjections = new Map<string, { attach: { scope: 'main'; sessionId: string | null }[] }>()
    const stopPlayback = () => frame.current?.contentWindow?.postMessage({channel:'hbs:stop-playback'},'*')
    const offPlayback = document.bundledSecretary ? registerExclusiveVoicePlaybackStopper(stopPlayback) : undefined
    const onMessage = async (event: MessageEvent<unknown>) => {
      const source = frame.current?.contentWindow
      if (!source || event.source !== source || event.origin !== 'null' || !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return
      const epoch = generation.current
      const input = event.data as Record<string, unknown>
      if (input.type === 'browser:overlay' && document.capabilities?.browserV1 && typeof input.active === 'boolean') {
        viewportRef.current.setOverlay(input.active, {
          focusFrame: input.focus === true,
          restoreFocus: input.restoreFocus === true,
        })
        return
      }
      if (input.type === 'terminal:file-drop-target' && document.capabilities?.terminalV1 === 'read-write') {
        if (input.active === true && typeof input.sessionId === 'string' && input.sessionId.trim()) {
          setTerminalDropTarget({ sessionId: input.sessionId, shellId: typeof input.shellId === 'string' ? input.shellId : null })
        } else {
          setTerminalDropTarget(null)
        }
        return
      }
      if (input.type === 'file-leases:drop-target' && document.capabilities?.fileLeasesV1) {
        setFileLeaseDropActive(input.active === true)
        return
      }
      if (input.channel === 'hbs:app-close-result' && typeof input.requestId === 'string' && closing.has(input.requestId)) {
        closing.delete(input.requestId)
        try {
          await window.workbench.extensionsFinishClose({ requestId: input.requestId, pending: input.pending, ...(input.settled === true && { settled: true }) })
        } catch (failure) {
          useWorkbenchStore.getState().addToast({
            type: 'error',
            message: failure instanceof Error && failure.message.trim() ? failure.message : String(failure),
          })
        }
        return
      }
      if (input.channel !== 'hbs:app' || typeof input.requestId !== 'string') return
      const host = window.workbench
      const target = { extensionId: document.extensionId, appId: document.appId, documentUrl: document.url }
      const admitFromSnapshot = (): ExtensionResult<null> | null => {
        const snap = installedRegistryRef.current
        if (!snap.subscribed || snap.loading) return null
        const matched = snap.extensions.find(item => item.id === document.extensionId)
        if (!matched) return { ok: false, error: { code: 'not_found', message: 'Extension is not installed.' } }
        if (!matched.enabled || !matched.contributes.apps.some(app => app.id === document.appId)) {
          return { ok: false, error: { code: 'disabled', message: 'Extension app is disabled.' } }
        }
        return { ok: true, value: null }
      }
      const admitFrontendAction = async (): Promise<ExtensionResult<unknown>> => {
        const fromSnapshot = admitFromSnapshot()
        if (fromSnapshot) return fromSnapshot
        return host.extensionsReadAppState(target)
      }
      const buildMediaPreviewContext = (): ExtensionMediaPreviewHostContext => ({
        document,
        host,
        target,
        activeImSession: () => imSessionRef.current,
        activeSceneId: () => sceneIdRef.current,
        isCurrent: () => active && epoch === generation.current && frame.current?.contentWindow === source,
        emitEvent: (value) => {
          if (active && epoch === generation.current && frame.current?.contentWindow === source) {
            source.postMessage({ channel: 'hbs:workbench-changed', capability: 'mediaPreviewV1', value }, '*')
          }
        },
        setSession: setPreviewSession,
        addToast: (toast) => useWorkbenchStore.getState().addToast(toast),
      })
      try {
        let result: unknown
        if (typeof input.type === 'string' && (input.type.startsWith('model-picker:')||input.type.startsWith('command-picker:'))) {
          const current = () => {
            const context = contextRef.current
            const hidden = context && typeof context === 'object' && 'active' in context && context.active === false
            return active && !closing.size && epoch === generation.current && frame.current?.contentWindow === source
              && admitFromSnapshot()?.ok !== false && (!hidden || input.type !== 'model-picker:open' && input.type !== 'command-picker:open')
          }
          if ((input.type === 'model-picker:open'||input.type==='command-picker:open') && (window.document.activeElement !== frame.current || !current())) {
            throw new Error('Open the picker from the active application.')
          }
          result = input.type.startsWith('command-picker:')?await uiRef.current.requestCommand(input,current):await uiRef.current.requestModel(input, current)
        } else if (input.type === 'ui:confirm' || input.type === 'ui:notify') {
          result = await uiRef.current.request(input, admitFrontendAction, () =>
            active && !closing.size && epoch === generation.current && frame.current?.contentWindow === source && admitFromSnapshot()?.ok !== false)
        } else if (input.type === 'rich-content:render') {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if (!admitted.ok) result = admitted
          else {
            const { renderExtensionBlock } = await import('./extensionRichContent')
            result = { ok: true, value: await renderExtensionBlock(input.language, input.source) }
          }
        } else if (typeof input.type === 'string' && input.type.startsWith('runtime-preview:')) {
          if (document.capabilities?.runtimePreviewV1 !== 'read-write') throw new Error('runtimePreviewV1 is unavailable')
          const scope = input.destination === 'side' ? 'side' : 'main'
          const state = useWorkbenchStore.getState()
          const sessionId = scope === 'side' ? state.workbenchPanel.sessionId : state.currentSessionId
          const current = () => active && epoch === generation.current && frame.current?.contentWindow === source
          const admitted = await admitFrontendAction()
          if (!current()) return
          if (!admitted.ok) {
            runtime.current?.close()
            runtime.current = null
            result = admitted
          } else {
            if (input.type === 'runtime-preview:update' && !runtime.current) {
              if (!sessionId) throw new Error('runtime_session_unavailable')
              runtime.current = createRuntimePort({
                owner: 'plugin', key: document.extensionId + '/' + document.appId,
                label: document.title, sessionId, scope, allowDraft: !!document.capabilities.conversationDraftsV1,
              }, value => {
                if (!current() || admitFromSnapshot()?.ok === false) throw new Error('runtime_retired')
                source.postMessage({ channel: 'hbs:workbench-changed', capability: 'runtimePreviewV1', value }, '*')
              }, current)
            }
            if (!runtime.current?.receive(input)) throw new Error('runtime_message_invalid')
            if (input.type === 'runtime-preview:close') runtime.current = null
            result = { ok: true, value: { published: !!runtime.current } }
          }
        } else if (typeof input.type === 'string' && /^(?:plugin-service|surface-slots|agent-runtime|viewport-snapshot|modality|prediction|file-leases|connections|action-proposals|automations|background|capability):/u.test(input.type)
          || input.type === 'workspace-slots:request' && isWorkspaceFileAction(input.action)) {
          result = await host.extensionsAdvancedRequest({ ...target, request: input, ...(input.type === 'viewport-snapshot:capture' || input.type.startsWith('surface-slots:') ? { environment: readExtensionUiEnvironment(popover) } : {}) })
        } else if (input.type === 'media-preview:open') {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if (!admitted.ok) {
            result = admitted
          } else {
            dismissHostPreview()
            result = await handleExtensionMediaPreviewOpen(input, buildMediaPreviewContext())
          }
        } else if (input.type === 'media-preview:edit-image') {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if (!admitted.ok) {
            result = admitted
          } else {
            dismissHostPreview()
            result = await handleExtensionMediaPreviewEditImage(input, buildMediaPreviewContext(), (cancel) => {
              cancelPendingPreviewEditsRef.current.add(cancel)
              return () => { cancelPendingPreviewEditsRef.current.delete(cancel) }
            })
          }
        } else if (input.type === 'workbench:shortcut' && document.capabilities?.workbenchV1 && typeof input.command === 'string' && (NAVIGATION_SHORTCUTS as readonly string[]).includes(input.command)) {
          result = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if ((result as { ok?: boolean })?.ok) { commandsRef.current.execute(input.command as typeof NAVIGATION_SHORTCUTS[number]); result = { ok: true, value: null } }
        } else if (input.type === 'workbench:action' && input.action && typeof input.action === 'object' && 'type' in input.action && input.action.type === 'open-browser-settings' && document.capabilities?.browserV1 && document.capabilities.workbenchV1) {
          const action = input.action as Record<string, unknown>
          if (!['autofill', 'translation', 'language-packs', 'general', 'downloads', 'history'].includes(String(action.section))) throw new Error('browser_settings_section_invalid')
          const page = action.target === undefined ? null : readBrowserPageTarget(action.target)
          const admitted = page ? await host.extensionsReadAppState(target) : await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          result = admitted
          if (admitted.ok) {
            if (page) { const owned = await host.extensionsWorkbenchRequest({ ...target, capability: 'browserV1', request: { method: 'getSiteInfo', input: { target: page } } }); if (!owned.ok) throw new Error(owned.error.message) }
            if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
            window.dispatchEvent(new CustomEvent('hbs:browser-settings-open', { detail: { section: action.section === 'autofill' ? 'passwords' : 'browser', view: action.section, target: page } }))
            result = { ok: true, value: null }
          }
        } else if (input.type === 'workbench:action' && input.action && typeof input.action === 'object' && 'type' in input.action && input.action.type === 'open-terminal-settings' && document.capabilities?.terminalV1 && document.capabilities.workbenchV1) {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          result = admitted
          if (admitted.ok) { window.dispatchEvent(new Event('hbs:terminal-settings-open')); result = { ok: true, value: null } }
        } else if (input.type === 'workbench:action' && input.action && typeof input.action === 'object' && 'type' in input.action && input.action.type === 'open-browser-import' && (document.capabilities?.browserV1 || document.capabilities?.assistantHubV1) && document.capabilities.workbenchV1) {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          result = admitted
          if (admitted.ok) { window.dispatchEvent(new Event('hbs:browser-import-open')); result = { ok: true, value: null } }
        } else if (input.type === 'workbench:action' && input.action && typeof input.action === 'object' && 'type' in input.action && input.action.type === 'open-browser-companion' && (document.capabilities?.browserV1 || document.capabilities?.assistantHubV1) && document.capabilities.workbenchV1) {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          result = admitted
          if (admitted.ok) { window.dispatchEvent(new Event('hbs:browser-companion-open')); result = { ok: true, value: null } }
        } else if (input.type === 'workspace-slots:request' && document.capabilities?.workspaceSlotsV1) {
          const admitted = await admitFrontendAction()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if (!admitted.ok) {
            result = admitted
          } else {
            const matchedExtension = installedRegistryRef.current.extensions.find((item) => item.id === document.extensionId)
            result = await performWorkspaceSlotsRequest(
              document,
              matchedExtension,
              input.action,
              workspaceSlotsHostRef.current,
              () => {
                if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) {
                  throw new Error('extension_app_instance_retired')
                }
              },
            )
          }
        } else if (input.type === 'workbench:action') result = await performExtensionWorkbenchAction(document, input.action, contextRef.current, frame.current, () => {
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) throw new Error('extension_app_instance_retired')
        }, anchor => gitPopupRef.current.open(anchor ? {
          getBoundingClientRect: () => new DOMRect(anchor.left, anchor.top, anchor.width, anchor.height),
          contains: node => node === frame.current,
        } : undefined), admitFromSnapshot)
        else if (input.type === 'browser:attach-reference' && document.capabilities?.browserV1 && document.capabilities?.conversationDraftsV1 && (input.destination === 'main' || input.destination === 'side')) {
          const selected = useWorkbenchStore.getState()
          const destination = { scope: input.destination, sessionId: input.destination === 'side' ? selected.workbenchPanel.sessionId ?? selected.currentSessionId : selected.currentSessionId } as const
          const resolved = await host.extensionsWorkbenchRequest({ ...target, capability: 'browserV1', request: { method: 'resolveReferences', input: input.input } })
          if (!resolved.ok) result = resolved
          else {
            if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
            const value = resolved.value as HbsBrowserReferences
            applyBrowserComposerReferences(value, destination)
            if (value.attachmentIssues?.length) useWorkbenchStore.getState().addToast({ type: 'warning', message: value.attachmentIssues.join('\n') })
            if (input.destination === 'side') useWorkbenchStore.getState().openWorkbenchSurface('session', { placement: 'docked' })
            result = { ok: true, value: destination }
          }
        } else if (input.type === 'terminal:request' || input.type === 'browser:request' || input.type === 'git-review:request') {
          const capability = input.type === 'terminal:request' ? 'terminalV1' : input.type === 'browser:request' ? 'browserV1' : 'gitReviewV1'
          const destination = { scope: 'main' as const, sessionId: useWorkbenchStore.getState().currentSessionId }
          const request = input.request && typeof input.request === 'object' ? input.request as Record<string, unknown> : null
          const body = request?.input && typeof request.input === 'object' ? request.input as Record<string, unknown> : null
          const resumeTarget = capability === 'browserV1' && request?.method === 'controlPage' && body?.action === 'resume' ? readBrowserPageTarget(body.target) : null
          const owner = resumeTarget ? browserPageViews(readBrowserPageState()).find(page => browserPageKey(page.target) === browserPageKey(resumeTarget))?.control?.owner : undefined
          if (resumeTarget) { const finished = await host.extensionsWorkbenchRequest({ ...target, capability: 'browserV1', request: { method: 'finishPrivatePage', input: { target: resumeTarget } } }); if (!finished.ok) throw new Error(finished.error.message) }
          const continuation = resumeTarget ? await prepareBrowserContinuation(owner, resumeTarget) : null
          const resolved = await host.extensionsWorkbenchRequest({ ...target, capability, request: capability === 'browserV1' ? viewportRef.current.translateRequest(input.request) : input.request })
          result = capability === 'browserV1' && (request?.method === 'getPageFrame' || request?.method === 'extensions') && resolved.ok ? { ...resolved, value: viewportRef.current.translateResponse(resolved.value) } : resolved
          if (capability === 'gitReviewV1' && resolved.ok && document.workbenchContext?.workspacePath
            && ['mutate', 'commit', 'push', 'sync', 'switchBranch', 'createBranch'].includes(String(request?.method))) {
            notifyWorkspaceGitChanged(document.workbenchContext.workspacePath)
          }
          if (resolved.ok && continuation && active && epoch === generation.current && frame.current?.contentWindow === source) await continuation(resolved.value as BrowserWorkbenchState)
          // Bind the destination before the async mutation; a later session switch must not retarget the draft.
          if (capability === 'browserV1' && resolved.ok && ['createTab', 'selectTab'].includes(String(request?.method))) {
            if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
            const state = resolved.value as BrowserWorkbenchState
            acceptBrowserPageState(state)
            if (state.activeTabId) await showBrowserPage({ engine: 'embedded', tabId: state.activeTabId })
          }
          if (capability === 'browserV1' && resolved.ok && request?.method === 'mutateAnnotation') {
            if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
            const mutation = body?.mutation && typeof body.mutation === 'object' ? body.mutation as Record<string, unknown> : null
            const review = resolved.value as HbsBrowserReview
            if (mutation?.action === 'delete' && typeof mutation.annotationId === 'string') annotationProjections.delete(mutation.annotationId)
            if (review.selectedAnnotationId && ['create', 'update', 'reply'].includes(String(mutation?.action))) {
              const id = review.selectedAnnotationId
              const projection = { attach: [...annotationProjections.get(id)?.attach ?? [], ...(mutation?.action === 'create' ? [destination] : [])] }
              annotationProjections.set(id, projection)
              const updateDraft = async () => {
                const references = await host.extensionsWorkbenchRequest({ ...target, capability: 'browserV1', request: { method: 'resolveReferences', input: { tabId: review.tabId, annotationIds: [id] } } })
                if (!active || epoch !== generation.current || frame.current?.contentWindow !== source || annotationProjections.get(id) !== projection) return
                if (!references.ok) throw new Error(references.error.message)
                const value = references.value as HbsBrowserReferences
                if (mutation?.action !== 'create') applyBrowserComposerReferences(value, destination, 'update')
                for (const destination of projection.attach) applyBrowserComposerReferences(value, destination)
                if (value.attachmentIssues?.length) useWorkbenchStore.getState().addToast({ type: 'warning', message: value.attachmentIssues.join('\n') })
              }
              void updateDraft().catch(error => {
                if (active && epoch === generation.current && frame.current?.contentWindow === source && annotationProjections.get(id) === projection) useWorkbenchStore.getState().addToast({ type: 'warning', message: `批注已保存，会话草稿未更新：${String(error)}` })
              }).finally(() => { if (annotationProjections.get(id) === projection) annotationProjections.delete(id) })
            }
          }
        } else if (input.type === 'documents:request') result = await host.extensionsDocumentsRequest({ ...target, request: input.request,
          ...(input.request && typeof input.request === 'object' && 'method' in input.request && input.request.method === 'editing.propose' ? { selection: resolveDocumentsModelSelection() } : {}) })
        else if (input.type === 'assistant-hub:attachment' && document.bundledSecretary && typeof input.spaceId==='string' && input.spaceId===sceneIdRef.current) {
          const {spaceId,sessionId,messageId,index}=input
          const response=await host.extensionsWorkbenchRequest({...target,capability:'assistantHubV1',request:{method:'spaceMedia',input:{spaceId,channelId:sessionId,asAccountId:input.asAccountId,messageId,index,preview:true}}})
          if(!response.ok)throw new Error(response.error.message)
          if(!active || epoch!==generation.current || spaceId!==sceneIdRef.current)return
          const raw:unknown=response.value
          if(!raw || typeof raw!=='object' || !('url' in raw) || typeof raw.url!=='string' || !('name' in raw) || typeof raw.name!=='string' || !('mimeType' in raw) || typeof raw.mimeType!=='string')throw new Error('附件预览不可用。')
          const {url,name,mimeType}=raw,content='content' in raw && typeof raw.content==='string'?raw.content:undefined
          dismissHostPreview()
          setPreviewSession(buildLegacyAssistantAttachmentPreview({
            id: `${String(messageId)}:${String(index)}`,
            name,
            mimeType,
            url,
            content,
            ctx: buildMediaPreviewContext(),
          }))
          result={ok:true,value:null}
        } else if (input.type === 'assistant-hub:attachment' && document.bundledSecretary && imSessionRef.current && (input.sessionId === imSessionRef.current || input.historyOf === imSessionRef.current)) {
          const selectedSession = imSessionRef.current
          if (typeof input.sessionId !== 'string' || typeof input.messageId !== 'string' || typeof input.index !== 'number' || !Number.isSafeInteger(input.index) || input.index < 0 || typeof input.name !== 'string') throw new Error('无效的附件。')
          const lookup=await host.extensionsWorkbenchRequest({...target,capability:'assistantHubV1',request:{method:'media',input:{sessionId:input.sessionId,historyOf:selectedSession,id:input.messageId,index:input.index}}})
          if (!lookup.ok) throw new Error(lookup.error.message)
          if (!active || epoch!==generation.current || imSessionRef.current!==selectedSession) return
          const file:unknown=lookup.value
          if (!file || typeof file!=='object') throw new Error('附件预览不可用。')
          if ('external' in file && typeof file.external==='string') {
            await host.browserWorkbenchOpenExternalLink({url:file.external})
          } else {
            const storedFile = readChatStoredFile('storedFile' in file && file.storedFile)
            const url = 'url' in file && typeof file.url === 'string' ? file.url : ''
            const isMediaScheme = Boolean(url) && parseWorkbenchMediaUrl(url) !== null
            if ((!storedFile && !isMediaScheme) || !('name' in file) || typeof file.name !== 'string' || !('mimeType' in file) || typeof file.mimeType !== 'string'
              || !url) throw new Error('附件预览不可用。')
            const posterUrl = 'posterUrl' in file && typeof file.posterUrl === 'string' && parseWorkbenchMediaUrl(file.posterUrl) !== null
              ? file.posterUrl
              : undefined
            dismissHostPreview()
            setPreviewSession(buildLegacyAssistantAttachmentPreview({
              id: `${input.messageId}:${input.index}`,
              name: file.name,
              mimeType: file.mimeType,
              url,
              ...(posterUrl ? { posterUrl } : {}),
              ...(storedFile ? { storedFile, byteLength: storedFile.byteLength } : {}),
              ctx: buildMediaPreviewContext(),
            }))
          }
          result = { ok:true,value:null }
        } else if (input.type === 'assistant-hub:ui-artifact' && document.bundledSecretary && !sceneIdRef.current && imSessionRef.current && (input.sessionId === imSessionRef.current || input.historyOf === imSessionRef.current)) {
          const selectedSession = imSessionRef.current
          if (
            typeof input.sessionId !== 'string' || !input.sessionId.trim()
            || typeof input.messageId !== 'string' || !input.messageId.trim()
            || typeof input.artifactId !== 'string' || !input.artifactId.trim()
            || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 1
          ) {
            throw new Error('无效的交互视图请求。')
          }
          const lookup = await host.extensionsWorkbenchRequest({
            ...target,
            capability: 'assistantHubV1',
            request: {
              method: 'resolveUiArtifact',
              input: {
                sessionId: input.sessionId,
                historyOf: selectedSession,
                messageId: input.messageId,
                artifactId: input.artifactId,
                revision: input.revision,
              },
            },
          })
          if (!lookup.ok) throw new Error(lookup.error.message)
          if (!active || epoch !== generation.current || imSessionRef.current !== selectedSession || frame.current?.contentWindow !== source) return
          const { narrowResolvedSecretaryUiArtifact } = await import('./HostGenUiPreviewDialog')
          if (!active || epoch !== generation.current || imSessionRef.current !== selectedSession || frame.current?.contentWindow !== source) return
          const resolved = narrowResolvedSecretaryUiArtifact(lookup.value, {
            secretaryThreadSessionId: selectedSession,
            messageSessionId: input.sessionId,
            secretaryMessageId: input.messageId,
          })
          dismissHostPreview()
          setUiArtifactSession(resolved)
          result = {
            ok: true,
            value: {
              ownerSessionId: resolved.ownerSessionId,
              artifactId: resolved.artifact.artifactId,
              revision: resolved.artifact.revision,
            },
          }
        } else if (input.type === 'assistant-hub:copy' && document.bundledSecretary && typeof input.text === 'string') {
          await navigator.clipboard.writeText(input.text)
          result = {ok:true,value:null}
        } else if (input.type === 'assistant-hub:playback' && document.bundledSecretary) {
          claimExclusiveVoicePlayback(stopPlayback)
          result={ok:true,value:null}
        } else if (((input.type === 'assistant-hub:sidebar' && document.bundledSecretary)
          || (input.type === 'workbench:sidebar-hover' && document.capabilities?.workbenchV1 === 'self'
            && Boolean(installedRegistryRef.current.extensions.find(item => item.id === document.extensionId)?.contributes.apps.find(app => app.id === document.appId)?.sidebarSync)))
          && frame.current?.getClientRects().length
          && (input.action === 'hold' || input.action === 'release')) {
          window.dispatchEvent(new CustomEvent('hbs:workspace-sidebar-hover', { detail: input.action }))
          result = { ok: true, value: null }
        } else if (input.type === 'assistant-hub:layout' && document.bundledSecretary) {
          const bounds = input.bounds as Record<string, unknown> | undefined
          if (bounds && typeof bounds.left === 'number' && typeof bounds.width === 'number' && typeof bounds.bottom === 'number') {
            const left = bounds.left
            const width = bounds.width
            const bottom = bounds.bottom
            setDecisionBounds(previous => (
              previous && previous.left === left && previous.width === width && previous.bottom === bottom
                ? previous
                : { left, width, bottom }
            ))
          }
          result = { ok: true, value: null }
        } else if (input.type === 'assistant-hub:dictate' && document.bundledSecretary && document.capabilities?.assistantHubV1) {
          const id = input.recordingId
          const sessionId = imSessionRef.current
          const spaceId = sceneIdRef.current
          const matchesTarget = sessionId
            ? input.sessionId === sessionId && (input.spaceId === undefined || input.spaceId === spaceId)
            : !!spaceId && input.spaceId === spaceId && input.sessionId == null
          if (typeof id !== 'string' || !id) throw new Error('录音标识无效。')
          const valid = () => active && !inactive.current && !closing.size && epoch === generation.current && frame.current?.contentWindow === source &&
            frame.current.getClientRects().length > 0 && spaceId === sceneIdRef.current && sessionId === imSessionRef.current &&
            admitFromSnapshot()?.ok !== false
          if (input.action === 'cancel') {
            if (id === recorder.current?.id) cancelDictation()
            result = { ok: true, value: null }
          } else if (!matchesTarget || !valid()) {
            throw new Error('当前会话已变化。')
          } else if (input.action === 'start') {
            cancelDictation()
            const capture = { id, sessionId, spaceId, acquisition: new AbortController() }
            recorder.current = capture
            try {
              const { startWavRecording } = await import('@/features/voice/wavRecorder')
              if (recorder.current !== capture || !valid()) throw new Error('已取消录音。')
              const audio = await startWavRecording({ signal: capture.acquisition.signal, deviceId: getVoicePersonalPreferences().microphoneDeviceId })
              if (recorder.current !== capture || !valid()) { audio.cancel(); throw new Error('已取消录音。') }
              recorder.current.audio = audio
              result = { ok: true, value: null }
            } catch (error) {
              if (recorder.current === capture) cancelDictation()
              throw error
            }
          } else if (input.action === 'stop' && recorder.current?.audio && recorder.current.id === id &&
            recorder.current.sessionId === sessionId && recorder.current.spaceId === spaceId) {
            const capture = recorder.current
            const audio = recorder.current.audio
            delete capture.audio
            try {
              const { wavBase64 } = await audio.stop()
              if (recorder.current !== capture || !valid()) throw new Error('已取消录音。')
              const transcriptionId = crypto.randomUUID()
              const abort = () => host.cancelTranscription?.(transcriptionId)
              capture.acquisition.signal.addEventListener('abort', abort, { once: true })
              const response = await host.transcribeSpeech({
                transcriptionId, sessionId, secretaryDictation: true, audioBase64: wavBase64, mimeType: 'audio/wav',
              }).finally(() => capture.acquisition.signal.removeEventListener('abort', abort))
              if (recorder.current !== capture || !valid()) throw new Error('已取消录音。')
              if (!response.ok) throw new Error(response.error || '语音识别失败。')
              result = { ok: true, value: response.text }
            } finally {
              if (recorder.current === capture) cancelDictation()
            }
          } else throw new Error('录音尚未开始。')
        } else if (input.type === 'assistant-hub:link' && document.bundledSecretary && typeof input.url === 'string' && /^https?:\/\//iu.test(input.url)) {
          await host.browserWorkbenchOpenExternalLink({ url: input.url })
          result = { ok: true, value: null }
        } else if (input.type === 'assistant-hub:request' && document.capabilities?.assistantHubV1) {
          const reading = document.bundledSecretary && input.request && typeof input.request === 'object' && 'method' in input.request && input.request.method === 'readMessages'
          const seq = reading ? ++readSequence.current : 0
          let request = input.request
          if (request && typeof request === 'object' && 'method' in request && request.method === 'sendMessage'
            && 'input' in request && request.input && typeof request.input === 'object') {
            const args = request.input
            const hint = document.bundledSecretary && 'sessionId' in args && typeof args.sessionId === 'string'
              ? sessionSpeedHint(args.sessionId) : undefined
            const clean: Record<string, unknown> = { ...args }
            delete clean.speedSelection
            request = { ...request, input: hint ? { ...clean, speedSelection: hint } : clean }
          }
          const response = await host.extensionsWorkbenchRequest({ ...target, capability: 'assistantHubV1', request })
          if (document.bundledSecretary && active && epoch===generation.current && response.ok && navigate && input.request &&
            typeof input.request==='object' && 'method' in input.request && (input.request.method==='followUp' || input.request.method==='discovery') &&
            response.value && typeof response.value==='object' && 'opened' in response.value && frame.current?.getClientRects().length) {
            const opened=response.value.opened
            if(opened && typeof opened==='object' && 'usageId' in opened && typeof opened.usageId==='string') {
              openUsageNotice(opened.usageId)
              navigate('/agent')
            } else if(opened && typeof opened==='object' && 'sessionId' in opened && typeof opened.sessionId==='string') {
              const state=useWorkbenchStore.getState()
              await state.hydrateSessionIndex({preserveActiveView:true})
              if(!active || epoch!==generation.current || !frame.current?.getClientRects().length) return
              const switched=await state.switchSession(opened.sessionId,{preserveActiveView:true})
              if(switched!=='activated') throw new Error('会话已不可用。')
              if(!active || epoch!==generation.current) return
              if('messageId' in opened && typeof opened.messageId==='string') state.setChatMessageFocus({messageId:opened.messageId})
              navigate('/')
            }
          }
          if(document.bundledSecretary && response.ok && input.request && typeof input.request==='object' && 'method' in input.request && input.request.method==='listSpaces' && response.value && typeof response.value==='object' && 'current' in response.value && typeof response.value.current==='string'){
            const scene=response.value.current==='default'?null:response.value.current
            if(scene!==sceneIdRef.current){
              ++readSequence.current;sceneIdRef.current=scene;imSessionRef.current=null;setImSession(null);dismissHostPreview();cancelDictation()
            }
          }
          if (document.bundledSecretary && active && epoch === generation.current && response.ok && input.request && typeof input.request === 'object' && 'method' in input.request && input.request.method === 'snapshot' && response.value && typeof response.value === 'object' && 'pendingDecisions' in response.value) {
            setAssistantHubPendingDecisions(narrowAssistantPendingDecisions(response.value.pendingDecisions))
          }
          if (seq && seq === readSequence.current && active && epoch === generation.current && response.ok && response.value && typeof response.value === 'object' && 'sessionId' in response.value && typeof response.value.sessionId === 'string') {
            if (imSessionRef.current !== response.value.sessionId) cancelDictation()
            imSessionRef.current = response.value.sessionId
            setImSession(response.value.sessionId)
            const selectedId = response.value.sessionId
            const state = useWorkbenchStore.getState()
            if (!state.sessions.some(item => item.id === selectedId)) void state.hydrateSessionIndex({ preserveActiveView: true })
          }
          result = response
        } else if (input.type === 'assistant-hub:navigate' && document.capabilities?.assistantHubV1 === 'read-write' && navigate) {
          const admitted = await host.extensionsReadAppState(target)
          if (!active || epoch !== generation.current) return
          if (!admitted.ok) throw new Error(admitted.error.message)
          const extensions = installedRegistryRef.current.extensions.filter(item => item.enabled)
          if (input.target === 'call') {
            const scene=sceneIdRef.current
            if(scene && (!document.bundledSecretary || input.spaceId!==scene || typeof input.channelId!=='string'))throw new Error('请选择当前空间的好友。')
            if(!scene && input.spaceId!==undefined)throw new Error('档案空间已切换。')
            const route=scene?{spaceId:scene,channelId:input.channelId,asAccountId:input.asAccountId}:{sessionId:imSessionRef.current ?? undefined}
            const response = await host.extensionsWorkbenchRequest({ ...target, capability: 'assistantHubV1', request: { method:'callContact',input:route } })
            if (!response.ok) throw new Error(response.error.message)
            if (!active || epoch !== generation.current) return
            const contact:unknown=response.value
            if(!contact || typeof contact!=='object' || !('sessionId' in contact) || typeof contact.sessionId!=='string' ||
              !('name' in contact) || typeof contact.name!=='string' || !('avatar' in contact) || typeof contact.avatar!=='string' ||
              !('voice' in contact) || typeof contact.voice!=='string')throw new Error('无效的通话联系人。')
            const ringback=readSecretaryTone('ringback' in contact && contact.ringback)
            const {sessionId,voice}=contact
            const sessionAgentRoute = document.bundledSecretary ? sessionSpeedHint(sessionId) : undefined
            const { startGlobalLiveVoiceCall } = await import('@/features/voice/liveVoiceController')
            await startGlobalLiveVoiceCall({
              sessionId,
              voice,
              ...(sessionAgentRoute ? { sessionAgentRoute } : {}),
              secretary: { name: contact.name, avatar: contact.avatar, ...(ringback ? { ringback } : {}) },
            })
          } else if (input.target === 'auxiliary-routing' && document.bundledSecretary) {
            if (frame.current?.getClientRects().length) navigate('/agent?section=route&tab=auxiliary')
          } else if (['card','manage','browser','author-extension'].includes(String(input.target))) {
            const hubOwner = extensions.find(item => item.id === document.extensionId)
            if (!hubOwner) throw new Error('秘书插件未启用。')
            navigate(extensionAppPath(hubOwner.id, document.appId) + '?' + new URLSearchParams({ panel: String(input.target), intent: crypto.randomUUID() }))
          } else if (input.target === 'coding' && document.bundledSecretary && imSessionRef.current && typeof input.sessionId === 'string') {
            const response = await host.extensionsWorkbenchRequest({ ...target, capability: 'assistantHubV1',
              request: { method: 'resolveHandoff', input: { sessionId: imSessionRef.current, target: input.sessionId } } })
            if (!response.ok) throw new Error(response.error.message)
            if (!active || epoch !== generation.current) return
            const state = useWorkbenchStore.getState()
            await state.hydrateSessionIndex({ preserveActiveView: true })
            if (!active || epoch !== generation.current || !frame.current?.getClientRects().length) return
            const switched = await state.switchSession(input.sessionId, { preserveActiveView: true })
            if (switched !== 'activated') throw new Error('未能打开工程会话。')
            if (active && epoch === generation.current && frame.current?.getClientRects().length) navigate('/')
          } else if (input.target === 'contribution') {
            const owner = extensions.find(item => item.id === input.installationId)
            const action = owner?.contributes.assistantExtensions?.cards?.find(card => card.id === input.cardId)?.action
            if (!owner || !action) throw new Error('扩展卡片已移除。')
            if (action.type === 'open-app') openExtensionApp(owner, action.appId, navigate)
            else requestExtensionAppPopover({ extensionId: owner.id, ...action, anchor: frame.current })
          } else throw new Error('Unknown assistant destination')
          result = { ok: true, value: null }
        } else if (document.capabilities?.conversationDraftsV1 && (
          (input.type === 'conversation-drafts:insert-text' && typeof input.text === 'string')
          || (input.type === 'conversation-drafts:attach-media' && document.capabilities.mediaPreviewV1)
          || (input.type === 'conversation-drafts:attach-lease' && document.capabilities.fileLeasesV1 && typeof input.leaseId === 'string'))
          && (input.destination === 'main' || input.destination === 'side')) {
          const selected = useWorkbenchStore.getState()
          const studio = getStudioProjectState()
          const routeToStudio = input.destination === 'side'
            && Boolean(studio.activeProject && studio.activeProject.extensionId === document.extensionId && studio.foregroundRouteActive)
          const targetSessionId = routeToStudio
            ? resolveForegroundStudioSessionId(selected.sessions, studio)
            : (input.destination === 'side' ? selected.workbenchPanel.sessionId ?? selected.currentSessionId : selected.currentSessionId)
          const destination = { scope: input.destination, sessionId: targetSessionId } as const
          const attach = input.type === 'conversation-drafts:attach-lease' || input.type === 'conversation-drafts:attach-media'
          const admitted = attach ? await host.extensionsAdvancedRequest({ ...target, request: input }) : await host.extensionsReadAppState(target)
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          if (input.type === 'conversation-drafts:attach-media') {
            const now = useWorkbenchStore.getState()
            const project = getStudioProjectState()
            const activeStudio = input.destination === 'side' && project.foregroundRouteActive && project.activeProject?.extensionId === document.extensionId
            const destinationNow = activeStudio ? resolveForegroundStudioSessionId(now.sessions, project)
              : input.destination === 'side' ? now.workbenchPanel.sessionId ?? now.currentSessionId : now.currentSessionId
            if (destinationNow !== targetSessionId || routeToStudio !== activeStudio
              || (routeToStudio && studio.activeProject?.collectionId !== project.activeProject?.collectionId)) {
              throw new Error('目标会话已切换，请重新投递。')
            }
          }
          if (admitted.ok && routeToStudio && studio.activeProject) {
            setStudioDockOpen(true)
            openStudioSurface(studio.activeProject.collectionId, 'session', { primarySessionId: targetSessionId })
          }
          if (!admitted.ok) result = admitted
          else if (attach) {
            const file = admitted.value
            if (!file || typeof file !== 'object' || !('storedFile' in file) || !('name' in file) || typeof file.name !== 'string'
              || !('mimeType' in file) || typeof file.mimeType !== 'string') throw new Error('无效的文件租约。')
            const storedFile = readChatStoredFile(file.storedFile)
            if (!storedFile) throw new Error('文件副本不可用。')
            if (input.type === 'conversation-drafts:attach-media' && (!storedFile.mediaDelivery || storedFile.sha256 !== input.revision
              || storedFile.byteLength !== input.byteLength || !file.mimeType.startsWith(storedFile.mediaDelivery + '/'))) {
              throw new Error('媒体版本已更改，请重新投递。')
            }
            const status = insertComposerReference({ kind: 'attachment',
              attachment: { type: 'file', name: file.name, mimeType: file.mimeType, content: '', storedFile } }, destination)
            result = { ok: true, value: { ...destination, status } }
          } else if (typeof input.text === 'string') {
            result = { ok: true, value: { ...destination, status: insertComposerReference({ kind: 'text', text: input.text }, destination) } }
          }
        } else if (input.type === 'conversation-drafts:attach-reference' && document.capabilities?.documentsV1 && document.capabilities.conversationDraftsV1 && typeof input.referenceId === 'string'
          && (input.destination === 'main' || input.destination === 'side')) {
          const selected = useWorkbenchStore.getState()
          const studio = getStudioProjectState()
          const routeToStudio = input.destination === 'side'
            && Boolean(studio.activeProject && studio.activeProject.extensionId === document.extensionId && studio.foregroundRouteActive)
          const targetSessionId = routeToStudio
            ? resolveForegroundStudioSessionId(selected.sessions, studio)
            : (input.destination === 'side' ? selected.workbenchPanel.sessionId ?? selected.currentSessionId : selected.currentSessionId)
          const destination = { scope: input.destination, sessionId: targetSessionId } as const
          const resolved = await host.extensionsDocumentsRequest({ ...target, request: { method: 'references.read', input: { referenceId: input.referenceId } } })
          if (!resolved.ok) result = resolved
          else {
            if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
            const reference = resolved.value as HbsDocumentReference
            const state = useWorkbenchStore.getState()
            const status = insertComposerReference({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: reference.quote,
              sourceLabel: reference.title, source: reference.source, ...(reference.annotation ? { annotation: { id: reference.annotation.id,
                note: [reference.annotation.note, ...reference.annotation.replies.map((reply, index) => `回复 ${index + 1}：${reply.note}`)].join('\n\n') } } : {}) } }, destination)
            if (routeToStudio && studio.activeProject) {
              setStudioDockOpen(true)
              openStudioSurface(studio.activeProject.collectionId, 'session', { primarySessionId: targetSessionId })
            } else if (input.destination === 'side' && (state.workbenchPanel.sessionId ?? state.currentSessionId) === destination.sessionId) {
              state.openWorkbenchSurface('session', { placement: 'docked' })
            }
            if (status === 'queued') state.addToast({ type: 'info', message: '引用已加入目标草稿，切回对应会话后可查看。' })
            result = { ok: true, value: { ...destination, status } }
            if (reference.annotation?.attachments.length || reference.annotation?.replies.some(reply => reply.attachments?.length)) {
              try {
                const files = await host.extensionsDocumentsRequest({ ...target, request: { method: 'references.attachments', input: { referenceId: input.referenceId } } })
                if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
                if (!files.ok) throw new Error(files.error.message)
                const { attachments, issues } = files.value as HbsDocumentsMethods['references.attachments']['output']
                for (const attachment of attachments) insertComposerReference({ kind: 'attachment', attachment: { ...attachment, annotationIds: [reference.annotation!.id] } }, destination)
                if (issues.length) state.addToast({ type: 'warning', message: issues.join('\n') })
              } catch (error) {
                if (active && epoch === generation.current && frame.current?.contentWindow === source) state.addToast({ type: 'warning', message: `引用已加入会话，附件未能加入：${String(error)}` })
              }
            }
          }
        } else if (input.type === 'workbench:open-instance' && document.capabilities?.workbenchV1) {
          const snapshot = await host.extensionsList()
          if (!active || epoch !== generation.current || frame.current?.contentWindow !== source) return
          const extension = snapshot.ok ? snapshot.value.extensions.find(item => item.id === document.extensionId) : undefined
          const app = extension?.contributes.apps.find(item => item.id === document.appId)
          result = extension && app ? { ok: true, value: openExtensionWorkbenchView(extension, app, document.workspaceId) } : { ok: false, error: { code: 'unavailable', message: '应用不可用。' } }
        } else result = input.type === 'context-policy:get'
          ? await host.extensionsReadContextPolicy(target)
          : input.type === 'context-policy:update'
            ? await host.extensionsUpdateContextPolicy({ ...target,
              change: { expectedRevision: input.expectedRevision, inputBudgetTokens: input.inputBudgetTokens } })
          : input.type === 'state:get'
          ? await host.extensionsReadAppState(target)
          : input.type === 'state:set'
            ? await host.extensionsWriteAppState({ ...target, state: input.state })
            : input.type === 'shell-customization:get'
              ? (host.extensionsReadShellCustomization
                  ? await host.extensionsReadShellCustomization(target)
                  : { ok: false, error: { code: 'unavailable', message: 'The requested app capability is not available.' } })
              : input.type === 'shell-customization:update'
                ? (host.extensionsUpdateShellCustomization
                    ? await host.extensionsUpdateShellCustomization({ ...target, patch: input.patch })
                    : { ok: false, error: { code: 'unavailable', message: 'The requested app capability is not available.' } })
                : { ok: false, error: { code: 'unavailable', message: 'The requested app capability is not available.' } }
        if (result && active && epoch === generation.current && frame.current?.contentWindow === source) {
          source.postMessage({ channel: 'hbs:app-result', requestId: input.requestId, result }, '*')
        }
      } catch (failure) {
        if (active && epoch === generation.current && frame.current?.contentWindow === source) source.postMessage({
          channel: 'hbs:app-result', requestId: input.requestId,
          result: { ok: false, error: toControlledExtensionError(failure) },
        }, '*')
      }
    }
    window.addEventListener('message', onMessage)
    const releaseClosing = document.capabilities?.documentsV1 || document.closeHandshake ? window.workbench.onExtensionsPrepareClose?.(event => {
      if (!active || event.documentUrl !== document.url) return
      if (event.cancelled) {
        closing.delete(event.requestId)
        frame.current?.contentWindow?.postMessage({ channel: 'hbs:app-close-cancelled' }, '*')
        return
      }
      closing.add(event.requestId)
      uiRef.current.cancel()
      frame.current?.contentWindow?.postMessage({ channel: 'hbs:app-closing', requestId: event.requestId }, '*')
    }) : undefined
    const releaseDocuments = document.workspaceId ? window.workbench.onDocumentsChanged?.(event => {
      if (active && event.workspaceId === document.workspaceId) frame.current?.contentWindow?.postMessage({ channel: 'hbs:documents-changed', event }, '*')
    }) : undefined
    const releaseVoice = document.bundledSecretary ? window.workbench.onLiveVoiceEvent?.(event => {
      if (active && event.type === 'turn_persisted' && (event.sessionId === imSessionRef.current || useWorkbenchStore.getState().sessions.some(item => item.id === event.sessionId && item.sessionKind === 'secretary'))) frame.current?.contentWindow?.postMessage({ channel: 'hbs:workbench-changed', capability: 'assistantHubV1', value: { type: 'history', sessionId: event.sessionId } }, '*')
    }) : undefined
    const releaseWorkbench = document.workbenchContext || document.capabilities?.pluginServiceV1 || document.capabilities?.agentRuntimeV1 || document.capabilities?.modalityV1 || document.capabilities?.predictionV1 || document.capabilities?.fileLeasesV1 || document.capabilities?.actionProposalsV1 ? window.workbench.onExtensionsWorkbenchChanged?.(event => {
      if (active && event.documentUrl === document.url && document.capabilities?.[event.capability]) frame.current?.contentWindow?.postMessage({ channel: 'hbs:workbench-changed', capability: event.capability, value: event.value }, '*')
    }) : undefined
    const unsubscribe = document.capabilities?.contextPolicyV1 ? window.workbench.onConversationContextPolicyChanged?.((event) => {
      if (active && event.sessionId === document.contextSessionId) frame.current?.contentWindow?.postMessage({ channel: 'hbs:context-policy-changed' }, '*')
    }) : undefined
    const releaseCustomization = document.capabilities?.shellCustomizationV1 ? window.workbench.onExtensionsShellCustomizationChanged?.((event) => {
      if (active && event.extensionId === document.extensionId) {
        frame.current?.contentWindow?.postMessage({ channel: 'hbs:shell-customization-changed', value: event.state }, '*')
      }
    }) : undefined
    return () => { runtime.current?.close(); runtime.current = null; offPlayback?.(); active = false; generation.current += 1; dismissHostPreview(); gitPopupRef.current.close(); window.removeEventListener('message', onMessage); unsubscribe?.(); releaseCustomization?.(); releaseClosing?.(); releaseDocuments?.(); releaseVoice?.(); releaseWorkbench?.() }
  }, [cancelDictation, dismissHostPreview, document.appId, document.extensionId, document.url])
  return <div style={{ position: 'relative', width: '100%', height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', flex: 1 }}><iframe ref={frame} title={document.title} className="extension-app__frame"
    onLoad={() => {
      // Scripts can request their initial snapshot before iframe load fires.
      // Only a subsequent navigation invalidates requests from an older document.
      if (loaded.current) { cancelDictation(); uiRef.current.cancel(); runtime.current?.close(); runtime.current = null; generation.current += 1; dismissHostPreview(); gitPopupRef.current.close() }
      loaded.current = true
      frame.current?.contentWindow?.postMessage({ channel: 'hbs:app-ready', capabilities: document.capabilities ?? {},
        ...(ui.descriptor && { ui: ui.descriptor }),
        ...(!popover ? { workspaceId: document.workspaceId, workspaceName: document.workspaceName, workbenchContext: document.workbenchContext } : {}),
        workbenchResourceScopes: document.workbenchResourceScopes }, '*')
      sendEnvironment()
      postPresentationContext(true)
      postWorkspaceSlotsSnapshots(true)
    }}
    allowFullScreen={Boolean(document.bundledSecretary || document.capabilities?.mediaPreviewV1 || document.capabilities?.workbenchV1)} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={document.url} />
    {ui.commandDialog&&<ExtensionCommandDialog key={ui.commandDialog.menu.token} {...ui.commandDialog}/>}
    {ui.dialog && <ExtensionModelDialog key={ui.dialog.menu.token} {...ui.dialog} />}
    {terminalDropTarget && document.capabilities?.terminalV1 === 'read-write' && (
      <div
        data-hbs-host-terminal-drop-overlay="1"
        onDragOver={(event) => {
          if (!hasDroppedFiles(event.dataTransfer)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            clearTerminalDropTarget()
          }
        }}
        onDrop={(event) => {
          const currentTarget = terminalDropTarget
          clearTerminalDropTarget()
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (!files.length) return
          event.preventDefault()
          event.stopPropagation()
          let formatted: string | null | undefined
          try {
            formatted = window.workbench?.formatDroppedTerminalPaths?.(files, currentTarget.shellId)
          } catch (failure) {
            useWorkbenchStore.getState().addToast({
              type: 'error',
              message: failure instanceof Error && failure.message.trim() ? failure.message : String(failure),
            })
            return
          }
          if (!formatted) return
          void window.workbench.extensionsWorkbenchRequest({
            extensionId: document.extensionId,
            appId: document.appId,
            documentUrl: document.url,
            capability: 'terminalV1',
            request: { method: 'input', input: { id: currentTarget.sessionId, data: formatted } },
          }).then((res) => {
            if (!res.ok) {
              useWorkbenchStore.getState().addToast({ type: 'error', message: res.error.message })
              return
            }
            frame.current?.focus()
          }).catch((failure) => {
            useWorkbenchStore.getState().addToast({
              type: 'error',
              message: failure instanceof Error && failure.message.trim() ? failure.message : String(failure),
            })
          })
        }}
        style={{
          position: 'absolute',
          inset: '6px',
          zIndex: 20,
          borderRadius: '10px',
          border: '1.5px dashed var(--accent)',
          background: 'color-mix(in srgb, var(--surface-1) 88%, var(--accent) 12%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent)',
          fontSize: '12.5px',
          fontWeight: 500,
        }}
      >
        {uiText('松开插入终端路径')}
      </div>
    )}
    {fileLeaseDropActive && Boolean(document.capabilities?.fileLeasesV1) && (
      <div
        data-hbs-host-file-lease-drop-overlay="1"
        onDragOver={(event) => {
          if (!hasDroppedFiles(event.dataTransfer)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            clearFileLeaseDropTarget()
          }
        }}
        onDrop={(event) => {
          clearFileLeaseDropTarget()
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (!files.length) return
          event.preventDefault()
          event.stopPropagation()
          if (typeof window.workbench?.extensionsGrantDroppedFileLeases !== 'function') {
            useWorkbenchStore.getState().addToast({ type: 'error', message: uiText('当前宿主暂不支持受控文件租约拖放。') })
            return
          }
          void window.workbench.extensionsGrantDroppedFileLeases({
            extensionId: document.extensionId,
            appId: document.appId,
            documentUrl: document.url,
            files,
          }).then((res) => {
            if (!res.ok) {
              useWorkbenchStore.getState().addToast({ type: 'error', message: res.error.message })
              return
            }
            frame.current?.contentWindow?.postMessage(
              { channel: 'hbs:workbench-changed', capability: 'fileLeasesV1', value: { type: 'dropped', leases: res.value } },
              '*',
            )
            frame.current?.focus()
          }).catch((failure) => {
            useWorkbenchStore.getState().addToast({
              type: 'error',
              message: failure instanceof Error && failure.message.trim() ? failure.message : String(failure),
            })
          })
        }}
        style={{
          position: 'absolute',
          inset: '6px',
          zIndex: 20,
          borderRadius: '10px',
          border: '1.5px dashed var(--accent)',
          background: 'color-mix(in srgb, var(--surface-1) 88%, var(--accent) 12%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent)',
          fontSize: '12.5px',
          fontWeight: 500,
        }}
      >
        {uiText('松开授权本地文件给当前扩展')}
      </div>
    )}
    {previewSession?.kind === 'lightbox' && (
      <Suspense fallback={null}>
        <HostMediaLightbox
          key={previewSession.sessionId}
          items={previewSession.items}
          initialIndex={previewSession.initialIndex}
          screenLabel={previewSession.title}
          editorBridge={previewSession.editorBridge}
          autoEnterEdit={previewSession.autoEnterEdit}
          initialEditTool={previewSession.initialEditTool}
          closeOnSave={previewSession.closeOnSave}
          onClose={previewSession.onClosed}
        />
      </Suspense>
    )}
    {previewSession?.kind === 'file-dialog' && (
      <Suspense fallback={null}>
        <HostFilePreview
          key={previewSession.sessionId}
          items={previewSession.items}
          initialIndex={previewSession.initialIndex}
          screenLabel={previewSession.title}
          onClose={previewSession.onClosed}
        />
      </Suspense>
    )}
    {uiArtifactSession && (
      <Suspense fallback={null}>
        <HostGenUiPreview
          key={uiArtifactSession.key}
          session={uiArtifactSession}
          onDraftAction={(action) => {
            const activeSession = uiArtifactSession
            frame.current?.contentWindow?.postMessage(
              {
                channel: 'hbs:workbench-changed',
                capability: 'assistantHubV1',
                value: {
                  type: 'ui-artifact-draft',
                  sessionId: activeSession.secretaryThreadSessionId,
                  ...(activeSession.messageInActiveThread ? { messageId: activeSession.secretaryMessageId } : {}),
                  artifactId: activeSession.artifact.artifactId,
                  revision: activeSession.artifact.revision,
                  title: activeSession.artifact.title,
                  mode: action.mode,
                  ...(action.summaryText ? { summaryText: action.summaryText } : {}),
                  ...(action.promptText ? { promptText: action.promptText } : {}),
                  ...(action.label ? { label: action.label } : {}),
                },
              },
              '*',
            )
            setUiArtifactSession(null)
            frame.current?.focus()
          }}
          onOpenCodingSession={
            navigate
              ? (targetCodingSessionId) => openCodingSessionFromUiArtifact(uiArtifactSession.secretaryThreadSessionId, targetCodingSessionId)
              : undefined
          }
          onClose={() => {
            setUiArtifactSession(null)
            frame.current?.focus()
          }}
        />
      </Suspense>
    )}
    {(() => {
      if (!document.bundledSecretary) return null
      const pending = assistantHubHost.pendingDecisions
      const activeDecision = pending.find((item) => item.sessionId === imSession)
        ?? pending.find((item) => item.contactSessionId === imSession)
        ?? pending[0]
        ?? null
      const effectiveDecisionSessionId = activeDecision?.sessionId ?? imSession
      if (!effectiveDecisionSessionId) return null
      const crossContact = activeDecision && imSession && activeDecision.contactSessionId !== imSession ? activeDecision : null
      return (
        <div style={{ position: 'absolute', ...decisionBounds, pointerEvents: 'none' }} className="secretary-decisions">
          {crossContact && (
            <div className="secretary-decisions__source" data-cross-contact-session={crossContact.contactSessionId}>
              <span>{uiText('来自：{{name}}', { name: crossContact.contactName })}</span>
              <button
                type="button"
                onClick={() => {
                  frame.current?.contentWindow?.postMessage(
                    {
                      channel: 'hbs:app-context',
                      context: {
                        ...(presentationContext && typeof presentationContext === 'object' ? presentationContext : {}),
                        thread: crossContact.contactSessionId,
                        jumpId: crypto.randomUUID(),
                      },
                    },
                    '*',
                  )
                }}
              >
                {uiText('跳转查看对话')}
              </button>
            </div>
          )}
          <Suspense fallback={null}><SecretaryDecisions sessionId={effectiveDecisionSessionId} /></Suspense>
        </div>
      )
    })()}{gitPopup.popup}</div>
}

export function InstalledExtensionApp({ extensionId, appId, instanceId, sessionId, modelId, workspaceId, openDocumentId, sourceNavigation, embedded = false, appContext, chrome = true, popover = false, onDocumentCloseReady }: {
  extensionId?: string; appId?: string; instanceId?: string; sessionId?: string | null; modelId?: string; workspaceId?: string | null; openDocumentId?: string; sourceNavigation?: { referenceId: string; requestId: string }; embedded?: boolean; appContext?: unknown; chrome?: boolean; popover?: boolean
  onDocumentCloseReady?: (close?: () => Promise<void>) => void
}) {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.contextPolicyV1
  const documentsCapability = client.capabilities.documentsV1
  const { extensions, loading } = useInstalledExtensions()
  const extension = extensions.find((item) => item.id === extensionId)
  const app = extension?.contributes.apps.find((item) => item.id === appId)
  const [instance] = useState(() => instanceId ?? crypto.randomUUID())
  const boundSession = useRef(sessionId === undefined ? client.sessions.getSnapshot().activeSessionId : sessionId)
  const boundModel = useRef(modelId ?? client.models.getSnapshot().selectedModelId ?? undefined)
  const boundWorkspace = useRef(workspaceId === undefined ? client.workspaces.getSnapshot().activeWorkspaceId : workspaceId)
  const [scope, setScope] = useState<HbsContextPolicySnapshot | null>(null)
  const [document, setDocument] = useState<ExtensionAppDocument | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const closeDocumentRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const navigate = useNavigate()
  const appEntry = app?.entry
  const contextAccess = app?.capabilities?.contextPolicyV1
  const documentsAccess = app?.capabilities?.documentsV1
  const commands = useWorkbenchCommands()
  const safeModeShortcut = popover ? commands.binding('appearance.css-safe-mode') : undefined
  useEffect(() => {
    let active = true
    let issued: ExtensionAppDocument | undefined
    setDocument(null); setError(null)
    if (!extensionId || !appId || !extension?.enabled || !appEntry) return
    let closing: Promise<void> | undefined
    const closeDocument = (value: ExtensionAppDocument) => {
      closing ??= Promise.resolve(window.workbench.extensionsCloseAppDocument?.({
        extensionId: value.extensionId, appId: value.appId, documentUrl: value.url,
      })).catch(error => { closing = undefined; throw error })
      return closing
    }
    void (async () => {
      let bindingId: string | null = null
      let documentsBindingId: string | null = null
      try {
        if (contextAccess) {
          if (!capability) throw new Error('当前前端未提供会话上下文能力。')
          const prepared = await capability.prepare({ target: boundSession.current ? { kind: 'session', sessionId: boundSession.current } : { kind: 'draft' }, modelId: boundModel.current })
          if (!prepared.ok) throw new Error(prepared.error.message)
          bindingId = prepared.value.bindingId
          if (!active) return
          boundSession.current = prepared.value.sessionId
          setScope(prepared.value)
        }
        if (documentsAccess) {
          if (!documentsCapability || !boundWorkspace.current) {
            if (!app.requirements?.some(item => item.capability === 'documentsV1' && item.optional)) throw new Error('请先在工作台选择一个已注册的工作区。')
          } else {
            const prepared = await documentsCapability.prepare({ workspaceId: boundWorkspace.current, access: documentsAccess, modelId: boundModel.current })
            if (!prepared.ok) throw new Error(prepared.error.message)
            documentsBindingId = prepared.value.bindingId
            if (!active) return
          }
        }
        const workbenchCapability = app?.capabilities?.browserV1 || app?.capabilities?.terminalV1 || app?.capabilities?.gitReviewV1 || app?.capabilities?.assistantHubV1 || app?.capabilities?.conversationDraftsV1
        const result = await window.workbench.extensionsReadAppDocument({ extensionId, appId, instanceId: instance, ...(popover ? { popoverSafeModeShortcut: safeModeShortcut } : {}),
          ...(bindingId ? { contextBindingId: bindingId } : {}), ...(documentsBindingId ? { documentsBindingId } : {}),
          ...(workbenchCapability ? { workbenchTarget: { sessionId: boundSession.current, workspaceId: boundWorkspace.current ?? null } } : {}) })
        if (result.ok) {
          if (!active) { await closeDocument(result.value); return }
          issued = result.value
          if (result.value.capabilities?.documentsV1 || result.value.closeHandshake) {
            const settle = () => closeDocument(result.value)
            closeDocumentRef.current = settle
            onDocumentCloseReady?.(settle)
          } else {
            closeDocumentRef.current = undefined
          }
          setDocument(result.value)
        } else if (active) setError(result.error.message)
      } catch (failure) { if (active) setError(failure instanceof Error ? failure.message : '应用加载失败，请重试。') }
      finally {
        if (bindingId) await capability?.release({ bindingId }).catch(() => undefined)
        if (documentsBindingId) await documentsCapability?.release(documentsBindingId).catch(() => undefined)
      }
    })()
    return () => { active = false; closeDocumentRef.current = undefined; onDocumentCloseReady?.(); if (issued) void closeDocument(issued).catch(() => undefined) }
  }, [appEntry, appId, contextAccess, capability, documentsAccess, documentsCapability, extension?.enabled, extension?.installedAt, extension?.version, extension?.generation, extensionId, instance, reload, onDocumentCloseReady, popover, safeModeShortcut])
  const activeDocument = document && document.extensionId === extensionId && document.appId === appId ? document : null
  const initialContext = useMemo(() => openDocumentId ? { documentId: openDocumentId, ...(sourceNavigation ? { sourceNavigation } : {}) } : appContext, [openDocumentId, sourceNavigation, appContext])
  const handleBackToChat = useCallback(() => {
    if (closeDocumentRef.current) {
      void closeDocumentRef.current().then(
        () => navigate('/'),
        failure => useWorkbenchStore.getState().addToast({ type: 'error', message: failure instanceof Error ? failure.message : String(failure) }),
      )
      return
    }
    navigate('/')
  }, [navigate])
  return <section className="extension-app" data-screen-label="扩展应用" data-extension-instance={instance}>
    {chrome && <header>{!embedded && <button type="button" aria-label="返回 Chat" onClick={handleBackToChat}><ArrowLeft size={15} /></button>}
      <strong>{app?.title ?? '应用'}</strong><span>{scope ? scope.scope === 'draft' ? '新对话草稿' : scope.sessionTitle ?? '会话' : extension?.name}</span>
      <button type="button" aria-label="重新加载应用" onClick={async () => {
        if (document) {
          try {
            await window.workbench.extensionsCloseAppDocument({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url })
          } catch {
            // Proceed with reload even if closing the previous document handle fails.
          }
        }
        setReload(value => value + 1)
      }}><RotateCw size={14} /></button>
    </header>}
    {loading ? <p className="extension-empty" role="status">正在读取扩展…</p>
      : !extension?.enabled || !app ? <div className="extension-empty"><p>此应用未安装或已停用。</p><button onClick={() => navigate('/plugins?tab=installed')}>管理扩展</button></div>
        : error ? <p className="extension-empty" role="alert">{error}</p>
          : activeDocument ? <ExtensionAppFrame key={activeDocument.url} document={activeDocument} navigate={navigate} context={initialContext} popover={popover} />
            : <p className="extension-empty" role="status">正在打开应用…</p>}
  </section>
}

export function ExtensionAppView() {
  const { extensionId, appId } = useParams<{ extensionId: string; appId: string }>()
  return <InstalledExtensionApp key={extensionId + ':' + appId} extensionId={extensionId} appId={appId} onDocumentCloseReady={bindActiveExtensionPageDocumentClose} />
}

export function ExtensionWorkbenchView({ instance }: { instance: ExtensionWorkbenchViewState }) {
  const onDocumentCloseReady = useCallback(
    (close?: () => Promise<void>) => bindExtensionSurfaceDocumentClose(`extension:${instance.instanceId}`, close),
    [instance.instanceId],
  )
  return <InstalledExtensionApp {...instance} embedded onDocumentCloseReady={onDocumentCloseReady} />
}
