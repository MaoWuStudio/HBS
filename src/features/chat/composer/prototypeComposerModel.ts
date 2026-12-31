// SPDX-License-Identifier: MPL-2.0
import { readChatModelSpeedTier } from '@/features/chat/models/modelSelectorPreferences'
import { useComposerCapabilityRoutes, type Capability } from '../models/useComposerCapabilityRoutes'
import { leadingComposerCommand, parseComposerCommand } from '@shared/commands/composerCommandMatching'
import { createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useWorkbenchStore } from '@/store'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'
import type { LiveVideoRequest } from '@shared/live/liveIslandState'
import { resolveSessionBoundWorkspace } from '@/features/workspace/workspaceDisplayNames'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { matchingSessionRateSample, useSessionRateLimits } from '../context/useSessionRateLimits'
import { useSessionCacheUsage } from '../context/useSessionCacheUsage'
import { usePublishComposerObservation } from '@/features/extensions/extensionTelemetryObservations'
import { providerRequestEndpointKey } from '@shared/providers/providerRequestMode'
import { DEEPSEEK_DEFAULT_BASE_URL, OPENAI_COMPATIBLE_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { useProviderQuotas } from '@/features/agent/useProviderQuotas'
import type { presentProviderQuota } from '@/features/agent/providerQuotaPresentation'
import type { ChatReferenceSource } from '@shared/chat/chatReferenceSource'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { formatCacheHitRate } from '@/lib/formatCacheHitRate'
import type { ModelMenuTemplateValues } from '@/frontends/default/templates/ModelMenuTemplate'
import type { PermissionMenuTemplateValues } from '@/frontends/default/templates/PermissionMenuTemplate'
import type { ContextEstimateTemplateValues } from '@/frontends/default/templates/ContextEstimateTemplate'
import { usePrototypeComposerDraft, type PrototypeComposerDraftOptions } from './prototypeComposerDraft'
import { usePrototypeComposerViewModel } from './prototypeComposerViewModel'
import { HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS } from '@shared/permissions/permissionProfiles'
import { usePrototypeComposerPermission, COMPOSER_PERMISSION_MODES } from './prototypeComposerPermission'
import { usePrototypeComposerCapsules } from './prototypeComposerCapsules'
import { usePrototypeComposerImageEditor } from './prototypeComposerImageEditor'
import type { ImageAnnotationTool } from '../attachments/imageAnnotationOps'
import { usePrototypeComposerCommands, type PrototypeComposerCommand } from './prototypeComposerCommands'
import type { PrototypeComposerChip, PrototypeComposerPlus } from './prototypeComposerTypes'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { modelContextWindowControl, contextWindowCount, modelWindowLimit } from '../models/modelContextWindowPresentation'
import { useSessionPromptCache } from '../models/SessionPromptCache'
import { useI18n } from '@/i18n/I18nProvider'
import { APPEARANCE_DEFAULTS } from '@shared/app/productBootstrap'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { applySmartPunctuationInput } from '@shared/chat/smartPunctuation'
import { readComposerClipboardBundleFromHtml } from './composerAttachmentOperations'
import { shouldInterceptLongTextPaste } from './composerPastedText'
import { useComposerCompactionModel } from './useComposerCompactionModel'
import { useComposerInstructionPrediction } from './useComposerInstructionPrediction'
import { markOnboardingFirstMessageSent } from '@/features/workbench/onboardingCoachmarks'
import { useComposerPromptHistory } from './useComposerPromptHistory'
import { useReasoningMenu } from '../models/useReasoningMenu'
import {
  orderChannelModels, orderModelSources,
  recordChannelModelSelection,
  resolveChannelTargetModel,
  updateModelChannelOrder,
  updateModelSelectorAppearance,
  updateModelSpeedPreference,
  useModelSelectorPreferences,
} from '../models/modelSelectorPreferences'
import {
  cycleModelSpeedTier,
  resolveEffectiveModelSpeedTier,
  resolveModelSpeedCapability,
} from '../models/modelSpeedTier'
import { ModelSpeedButton } from '../models/ModelSpeedButton'
import { ModelOrchestratorGearButton } from '../models/ModelOrchestratorGearButton'
import { resolveEffectiveReasoningTier, resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type { OrchestratorReasoningPreference } from '@shared/agents/orchestratorSettings'
import type { ModelChannelBarProps } from '../models/ModelChannelBar'
import { useComposerDictation } from './useComposerDictation'
import { readScreenReplyPreference } from '@/features/voice/voicePersonalPreferences'
import { usePredictionOrigins } from './usePredictionOrigins'
import {
  getLiveVoiceRuntimeSnapshot,
  hangupGlobalLiveVoiceCall,
  startGlobalLiveVoiceCall,
  type StartGlobalLiveVoiceInput,
} from '@/features/voice/liveVoiceController'
import { useWorkbenchCommand } from '@/features/commands/workbenchCommands'

type Menu = 'perm' | 'model' | 'ctx' | null
const COMPOSER_MENU_WIDTH = 236
const ROUTES_WIDTH = 260
const ROUTE_DETAIL_WIDTH = 300
const ROUTES_GAP = 8
const COMPOSER_MODEL_LIST_WIDTH = 276
const COMPOSER_CONTEXT_WIDTH = 364
const CONTEXT_PANEL_WIDTH = 280
const deepSeekEndpointKeys = new Set(['', '/v1', '/v1/'].map(path => providerRequestEndpointKey('deepseek', DEEPSEEK_DEFAULT_BASE_URL + path)))
const openAIDashboardEndpointKeys = new Set([OPENAI_COMPATIBLE_DEFAULT_BASE_URL, OPENAI_COMPATIBLE_DEFAULT_BASE_URL + '/'].map(url => providerRequestEndpointKey('openai', url)))
const tokens = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/u, '')}k` : String(Math.round(value))

const CONTEXT_CATEGORIES = {
  system: { name: '系统提示', color: 'var(--text-tertiary)' },
  tools: { name: '工具定义', color: 'var(--warning)' },
  conversation: { name: '会话正文', color: 'var(--accent)' },
  results: { name: '工具结果', color: 'var(--success)' },
  summary: { name: '压缩摘要', color: 'var(--text-secondary)' },
  otherMessages: { name: '其他请求消息', color: 'var(--text-secondary)' },
  requestMessages: { name: '请求消息', color: 'var(--accent)' },
  input: { name: '本次上下文输入', color: 'var(--text-tertiary)' },
  additional: { name: '请求后新增', color: 'var(--accent)' },
} as const

export interface PrototypeComposerOptions extends PrototypeComposerDraftOptions {
  placeholder?: string
  blocked?: boolean
  iconMode?: '' | 'color' | 'mono'
  externalDragActive?: boolean
  externalDragAnnotate?: boolean
  onExternalDragReset?: () => void
  onDropReady?: (accept: ((dataTransfer: DataTransfer, options?: { annotateImage?: boolean }) => boolean) | null) => void
  onCommand: (id: PrototypeComposerCommand) => void | Promise<void>
  onOpenExtensionApp?: (extension: InstalledExtension, appId: string, params?:Readonly<Record<string,string>>) => void
  onOpenPermissions: () => void
  onOpenLedger: () => void
  onOpenSource: (source: ChatReferenceSource) => void
  onMic?: () => void
  renderPreview?: (content: string, workspacePath: string | null, sessionId: string | null) => ReactNode
}

/** Application values replace the source shell's sample data; template state names stay intact. */
export function usePrototypeComposerModel(options: PrototypeComposerOptions) {
  const uiText = usePrototypeText()
  const { t, locale } = useI18n()
  const theme = useThemeOptional()
  const onSubmittedRef = useRef<(input: { sessionId: string; content: string }) => void>(() => {})
  const onOpenEditorRef = useRef<(attachmentId: string, tool?: ImageAnnotationTool) => void>(() => {})
  const [openMenu, setMenu] = useState<Menu>(null)
  const draft = usePrototypeComposerDraft({
    ...options,
    onMessageSubmitted: (input) => {
      options.onMessageSubmitted?.(input)
      onSubmittedRef.current(input)
    },
    onAttachmentInsertedOpenEditor: (attachmentId, tool) => {
      onOpenEditorRef.current(attachmentId, tool)
    },
  }, openMenu === 'model')
  const currentWorkspace = useWorkbenchStore((state) => state.currentWorkspace)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const useWorktree = useWorkbenchStore((state) => state.useWorktree)
  const environment = useWorkbenchStore((state) => state.execEnvironment)
  const boundUseWorktree = draft.currentSession?.metadata?.preferredUseWorktree ?? useWorktree
  const boundEnvironment = draft.currentSession?.metadata?.preferredExecEnvironment ?? environment
  const workspace = draft.currentSession ? resolveSessionBoundWorkspace(draft.currentSession, workspaces, boundUseWorktree && boundEnvironment === 'local' ? worktrees : {}) : draft.sessionId ? null : currentWorkspace
  const workspacePath = workspace?.path ?? null
  const permission = usePrototypeComposerPermission(draft, workspace?.id)
  const imageEditor = usePrototypeComposerImageEditor(draft)
  onOpenEditorRef.current = (attachmentId, tool) => {
    imageEditor.open(attachmentId, tool)
  }
  const [plusOpen, setPlusOpen] = useState(false)
  const [plusGroup, setPlusGroup] = useState<string | null>(null)
  const [previewTarget, setPreviewTarget] = useState<
    | { kind: 'attachment'; attachmentId: string }
    | { kind: 'quote'; quoteId: string }
    | null
  >(null)
  const closeMenusOnly = useCallback(() => {
    setMenu(null)
    setPlusOpen(false)
    setPlusGroup(null)
  }, [])
  const caps = usePrototypeComposerCapsules(draft, options.onOpenSource, imageEditor, {
    onPreviewAttachment: (attachmentId) => {
      closeMenusOnly()
      setPreviewTarget({ kind: 'attachment', attachmentId })
    },
    onPreviewQuote: (quoteId) => {
      closeMenusOnly()
      setPreviewTarget({ kind: 'quote', quoteId })
    },
    onWillOpenList: closeMenusOnly,
  })
  useEffect(() => { setPreviewTarget(null) }, [draft.sessionId, draft.visible])
  const menu = draft.visible ? openMenu : null
  const sessionCacheUsage = useSessionCacheUsage({
    sessionId: draft.sessionId,
    enabled: menu === 'ctx',
    messages: draft.accountingMessages,
    hasOlderHistory: Boolean(draft.history?.hasMore),
    hasNewerHistory: false,
    historyRevision: draft.history?.historyRevision,
  })
  const compaction = useComposerCompactionModel(draft.sessionId, menu === 'ctx', draft.prepareContextSession, draft.draftScope === 'main', workspacePath)
  const modelCatalog = useWorkbenchStore((state) => state.availableModels)
  const selectedBackendType = useWorkbenchStore((state) => state.selectedBackendType)
  const referenceModelIds = useMemo(() => new Set(modelCatalog
    .filter(model => model.catalogSource === 'official_reference').map(model => model.id)), [modelCatalog])
  const quotaProvider = draft.currentModel?.channelType === 'api' ? draft.currentModel.providerId : undefined
  const credentialRouting = useMemo(() => {
    if (!quotaProvider) return null
    for (let index = draft.accountingMessages.length - 1; index >= 0; index--) {
      const message = draft.accountingMessages[index]
      if (message.role !== 'assistant') continue
      // Both live and hydrated assistant metadata pass the shared Host normalizer.
      const routing = (message.meta as ProviderMessageMetadata | undefined)?.providerCredentialRouting
      if (routing) return routing.provider === quotaProvider ? { ...routing, requestActive: message.isComplete !== true } : null
    }
    return null
  }, [draft.accountingMessages, quotaProvider])
  const quotaIdentity = useMemo(() => ({ session: draft.sessionId, model: draft.currentModel, catalog: modelCatalog }), [draft.sessionId, draft.currentModel, modelCatalog])
  const quotas = useProviderQuotas(menu === 'ctx' && Boolean(quotaProvider), quotaIdentity, quotaProvider)
  const [formatQuotas, setFormatQuotas] = useState<typeof import('@/features/agent/providerQuotaPoolPresentation')['presentProviderQuotaPools']>()
  const [quotaPresentationFailed, setQuotaPresentationFailed] = useState(false)
  useEffect(() => {
    if (menu !== 'ctx' || formatQuotas) return
    let active = true
    setQuotaPresentationFailed(false)
    void import('@/features/agent/providerQuotaPoolPresentation').then(module => {
      if (active) setFormatQuotas(() => module.presentProviderQuotaPools)
    }).catch(() => { if (active) setQuotaPresentationFailed(true) })
    return () => { active = false }
  }, [menu, formatQuotas])
  const [position, setPosition] = useState({ left: 8, right: 8, bottom: 100, maxHeight: 500, maxWidth: 500 })
  const [modelPage, setModelPage] = useState<
    'channel' | 'model' | 'routes' | 'reasoning' | 'context' | 'preset' | 'orchestrator-reasoning' | null
  >(null)
  const [routeDetail, setRouteDetail] = useState<Capability | null>(null)
  const { orchestrator } = draft
  const selectorPrefs = useModelSelectorPreferences()
  const [optimisticModelId, setOptimisticModelId] = useState<string | null>(null)
  useEffect(() => { setOptimisticModelId(null) }, [draft.models.selectedModelId, draft.sessionId])
  const activeModel = useMemo(
    () => (optimisticModelId ? draft.models.items.find((item) => item.id === optimisticModelId) : undefined) ?? draft.publicModel,
    [draft.models.items, draft.publicModel, optimisticModelId],
  )
  useEffect(() => {
    if (activeModel) recordChannelModelSelection(activeModel.source.id, activeModel.id)
  }, [activeModel?.id, activeModel?.source.id])
  const modelCardRef = useRef<HTMLDivElement>(null)
  const preset = draft.preset
  const windowControl = modelContextWindowControl(draft.currentModel)
  const sessionCache = useSessionPromptCache(menu === 'model', draft.sessionId, draft.currentModel)
  const routesOpen = modelPage === 'routes'
  const lead = orchestrator.enabled ? orchestrator.effectiveOrchestratorSlot : null
  const routes = useComposerCapabilityRoutes(menu === 'model', { sessionId: draft.sessionId, workspacePath, preset,
    preview: routesOpen, provider: lead?.provider ?? draft.currentModel?.providerId, chatModel: lead?.model ?? draft.currentModel?.modelId,
    prepare: options.ensureProvisionalSession ?? draft.prepareContextSession, main: draft.draftScope === 'main' })
  const docked = routesOpen && position.maxWidth >= COMPOSER_MENU_WIDTH + ROUTES_WIDTH + ROUTES_GAP
  const routeWidth = routeDetail ? Math.min(ROUTE_DETAIL_WIDTH, position.maxWidth - (docked ? COMPOSER_MENU_WIDTH + ROUTES_GAP : 0)) : ROUTES_WIDTH
  const settingsPage = modelPage === 'context' || routesOpen
  const contextRow = useRef<HTMLButtonElement>(null)
  const routesRow = useRef<HTMLButtonElement>(null)
  const returnRow = useRef<typeof contextRow | null>(null)
  useLayoutEffect(() => {
    if (menu === 'model' && !modelPage) returnRow.current?.current?.focus()
    returnRow.current = menu === 'model' && settingsPage ? (routesOpen ? routesRow : contextRow) : null
  }, [menu, modelPage, routesOpen, settingsPage])
  const [ctxMore, setCtxMore] = useState(false)
  const projectRateProvider = quotaProvider === 'openai' || quotaProvider === 'google' || quotaProvider === 'google-vertex'
  const rateLimits = useSessionRateLimits(menu === 'ctx' ? draft.sessionId : null, projectRateProvider ? draft.currentModel?.modelId : undefined)
  const menuRoot = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLElement | null>(null)
  const close = useCallback(() => { setMenu(null); setPlusOpen(false); setPlusGroup(null); caps.close() }, [caps.close])
  const place = (element: HTMLElement, width: number) => {
    const rect = element.getBoundingClientRect()
    const column = draft.textareaRef.current?.closest<HTMLElement>('[data-surface="chat"]') ?? values.rootRef.current
    const bounds = column?.getBoundingClientRect()
    const start = bounds?.width ? Math.max(8, bounds.left + 8) : 8
    const end = bounds?.width ? Math.min(window.innerWidth - 8, bounds.right - 8) : window.innerWidth - 8
    const maxWidth = Math.max(1, end - start), menuWidth = Math.min(width, maxWidth)
    const left = Math.max(start, Math.min(rect.left, end - menuWidth))
    const right = window.innerWidth - Math.min(end, Math.max(start + menuWidth, rect.right))
    const next = { left, right, bottom: Math.max(8, window.innerHeight - rect.top + 6), maxHeight: Math.max(100, rect.top - 18), maxWidth }
    setPosition(current => Object.keys(next).every(key => current[key as keyof typeof next] === next[key as keyof typeof next]) ? current : next)
  }
  const onChip = (id: PrototypeComposerChip['id'], event: MouseEvent<HTMLElement>) => {
    if (id !== 'perm' && id !== 'ctx' && id !== 'model') return
    if (id === 'perm' && permission.result?.ok === false) { permission.refresh(); return }
    if (id === 'model' && !draft.models.items.length) {
      window.location.hash = '#/agent?section=exec'
      return
    }
    anchor.current = event.currentTarget
    place(event.currentTarget, id === 'perm' ? 314 : id === 'ctx' ? CONTEXT_PANEL_WIDTH : COMPOSER_MENU_WIDTH)
    caps.close()
    setMenu(menu === id ? null : id); setPlusOpen(false); setPlusGroup(null); setModelPage(null)
  }
  const command = useCallback(async (id: PrototypeComposerCommand) => {
    if (id === 'model') {
      const element = draft.textareaRef.current
      if (element) { anchor.current = element; place(element, COMPOSER_MENU_WIDTH) }
      caps.close()
      setMenu('model'); setModelPage(null)
    } else await options.onCommand(id)
  }, [caps.close, draft.textareaRef, options.onCommand])
  const commands = usePrototypeComposerCommands(draft, workspace, command, options.onOpenExtensionApp)
  useEffect(() => { if (commands.slash.on) caps.close() }, [commands.slash.on, caps.close])
  useEffect(() => { if (imageEditor.session) { caps.close(); closeMenusOnly(); setPreviewTarget(null) } }, [imageEditor.session, caps.close, closeMenusOnly])
  useEffect(() => {
    // The first route edit can create the provisional session underneath the open editor.
    if (routesOpen && routes && draft.visible && draft.sessionId
      && (routes.preparing.current === true || routes.preparing.current === draft.sessionId)) {
      routes.preparing.current = null
      return
    }
    close()
    setModelPage(null)
  }, [close, draft.sessionId, draft.visible])
  useEffect(() => {
    if (!menu) return
    const pointer = (event: globalThis.MouseEvent) => { if (event.target instanceof Element && event.target.closest('[data-configured-model-picker]')) return; if (event.target instanceof Node && !menuRoot.current?.contains(event.target) && !anchor.current?.contains(event.target)) setMenu(null) }
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (menu === 'model' && routesOpen && routeDetail) setRouteDetail(null)
      else if (menu === 'model' && settingsPage) setModelPage(null)
      else setMenu(null)
    }
    const resize = () => {
      const width = menu === 'perm' ? 314 : menu === 'ctx' ? CONTEXT_PANEL_WIDTH
        : routesOpen ? docked ? COMPOSER_MENU_WIDTH + routeWidth + ROUTES_GAP : routeWidth
          : settingsPage ? COMPOSER_CONTEXT_WIDTH : modelPage === 'model' ? COMPOSER_MODEL_LIST_WIDTH : COMPOSER_MENU_WIDTH
      if (anchor.current?.isConnected) place(anchor.current, width)
      else setMenu(null)
    }
    resize()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
    const column = draft.textareaRef.current?.closest<HTMLElement>('[data-surface="chat"]') ?? values.rootRef.current
    if (column) observer?.observe(column)
    document.addEventListener('mousedown', pointer); document.addEventListener('keydown', key); window.addEventListener('resize', resize)
    return () => { observer?.disconnect(); document.removeEventListener('mousedown', pointer); document.removeEventListener('keydown', key); window.removeEventListener('resize', resize) }
  }, [menu, modelPage, settingsPage, routesOpen, routeDetail, routeWidth, docked])

  const extensionSkills = commands.skills.mounted.filter((entry) => typeof entry.asset.metadata?.extensionId === 'string')
  const skillGroups = [...new Map(extensionSkills.map((entry) => [String(entry.asset.metadata!.extensionId), { id: String(entry.asset.metadata!.extensionId), name: typeof entry.asset.metadata!.extensionName === 'string' ? entry.asset.metadata!.extensionName : String(entry.asset.metadata!.extensionId) }])).values()]
  const currentSkills = extensionSkills.filter((entry) => entry.asset.metadata?.extensionId === plusGroup)
  const plus: PrototypeComposerPlus = {
    open: draft.visible && plusOpen, root: !plusGroup, drilled: Boolean(plusGroup), title: skillGroups.find((group) => group.id === plusGroup)?.name ?? '', tag: uiText('技能'), back: () => setPlusGroup(null),
    adds: [
      { id: 'files', label: uiText('文件和文件夹'), p1: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', p2: 'M14 2v6h6', click: () => { close(); if (draft.fileInputRef.current) { draft.fileInputRef.current.accept = ''; draft.fileInputRef.current.click() } } },
      { id: 'folders', label: uiText('选择文件夹'), p1: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', p2: '', click: () => { close(); void draft.appendDirectories() } },
      // §V1：从这里进来的图直接开编辑器（QQ 的习惯）；粘贴 / 拖入的不自动开
      { id: 'images', label: uiText('截图或图片'), p1: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', p2: 'm3 16 5-5 4 4 3-3 6 6M9 9h.01', click: () => { close(); if (draft.fileInputRef.current) { imageEditor.armNext(); draft.fileInputRef.current.accept = 'image/*'; draft.fileInputRef.current.click() } } },
      ...(workspacePath ? [{ id: 'mention', label: uiText('引用工作区文件'), key: '@', p1: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8', p2: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z', click: () => { close(); draft.setValue((current) => current && !/\s$/u.test(current) ? `${current} @` : `${current}@`); requestAnimationFrame(() => { const textarea = draft.textareaRef.current; if (textarea) { textarea.focus(); textarea.setSelectionRange(textarea.value.length, textarea.value.length) } }); commands.resetIndex() } }] : []),
      { id: 'slash', label: uiText('斜杠命令'), key: '/', p1: 'm9 18 6-12', p2: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', click: () => { close(); commands.open(); commands.resetIndex() } },
    ],
    exts: skillGroups.map((group) => ({ ...group, initial: group.name.slice(0, 1), click: () => setPlusGroup(group.id) })),
    items: currentSkills.map((entry) => ({ id: entry.asset.id, t: entry.asset.name, click: () => { commands.insertSkill(entry); close() } })),
  }
  const context = draft.contextBudget
  usePublishComposerObservation({
    sessionId: draft.sessionId, visible: draft.visible, draftScope: draft.draftScope, workspacePath,
    contextRatio: context?.contextWindowStatus === 'known' ? context.ratio : undefined,
    provider: quotaProvider, model: draft.currentModel?.modelId,
    endpointFingerprint: draft.currentModel?.endpointFingerprint, credentialId: credentialRouting?.credentialId,
  })
  const contextUsagePercent = context?.contextWindowStatus === 'known'
    ? Math.max(0, Math.min(100, context.ratio * 100)) : undefined
  const contextRingSegments = (() => {
    if (!contextUsagePercent || !context?.breakdown.length) return undefined
    const breakdownTotal = context.breakdown.reduce((sum, row) => sum + Math.max(0, row.tokens), 0)
    if (breakdownTotal <= 0) return undefined
    const segments: { color: string; percent: number }[] = []
    for (const { category, tokens: count } of context.breakdown) {
      if (count <= 0) continue
      const color = CONTEXT_CATEGORIES[category].color
      const percent = (count / breakdownTotal) * contextUsagePercent
      const prev = segments.at(-1)
      if (prev && prev.color === color) prev.percent += percent
      else segments.push({ color, percent })
    }
    return segments.length ? segments : undefined
  })()
  const fullAccess = permission.selection?.modeId === 'full_access'
    || permission.selection?.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
  const chips: PrototypeComposerChip[] = [
    { id: 'perm', side: 'left', aria: uiText('权限档位'), label: permission.label, expanded: menu === 'perm', color: fullAccess ? 'var(--danger)' : 'var(--text-secondary)', p1: fullAccess ? 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z' : 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1 1 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z', p2: fullAccess ? 'M12 8v4M12 16h.01' : '' },
    { id: 'ctx', side: 'right', aria: context ? uiText('上下文占用：约 {{used}} / {{capacity}} tokens', { used: tokens(context.estimatedProviderPromptTokens), capacity: context.contextWindowStatus === 'known' ? tokens(context.contextWindowTokens) : uiText('未知') }) : uiText('上下文占用：未知'), label: '', expanded: menu === 'ctx', ring: `${(contextUsagePercent ?? 0) * 0.50265} 50.265`, ringSegments: contextRingSegments },
    {
      id: 'model', side: 'right', aria: draft.models.items.length ? uiText('模型与推理设置') : t('prototype.channel.connectModel'),
      label: orchestrator.enabled ? uiText('双模协作') : (activeModel?.name ?? (draft.models.items.length ? uiText('选择模型') : t('prototype.channel.connectModel'))),
      expanded: menu === 'model', needsSelection: draft.visible && !draft.publicModel,
    },
  ]
  const composerBlocked = Boolean(options.blocked || draft.closing || draft.hydrating)
  const origins = usePredictionOrigins(draft)
  const dictation = useComposerDictation(draft, workspacePath, origins, composerBlocked, options.onMic)
  const hasSelectedChatModel = Boolean(activeModel) && !draft.modelUnavailable
  const canLiveCall = hasSelectedChatModel && dictation.liveAllowed && typeof window !== 'undefined' && typeof window.workbench?.startLiveVoiceCall === 'function'
  const ensureLiveSession = useCallback(async (): Promise<string | null> => {
    if (!draft.sessionId && options.ensureProvisionalSession) {
      return await options.ensureProvisionalSession()
    }
    if (draft.sessionId) return draft.sessionId
    const prepare = options.prepareSessionBeforeSend ?? options.ensureSessionBeforeSend
    if (prepare) {
      return await prepare({ content: uiText('实时语音通话'), now: Date.now() })
    }
    return null
  }, [draft.sessionId, options.ensureProvisionalSession, options.ensureSessionBeforeSend, options.prepareSessionBeforeSend, uiText])
  const startCall = useCallback((
    requestedVideo?: LiveVideoRequest,
    callChoice?: StartGlobalLiveVoiceInput['callChoice'],
    initialVideoSource?: StartGlobalLiveVoiceInput['initialVideoSource'],
  ) => {
    const reply = readScreenReplyPreference() ? { screenReplies: true } : {}
    void startGlobalLiveVoiceCall({
      ...(requestedVideo ? { requestedVideo } : {}),
      ...(callChoice ? { callChoice: { ...callChoice, ...reply } } : reply),
      ...(initialVideoSource ? { initialVideoSource } : {}),
      sessionId: draft.sessionId ?? null,
      workspacePath,
      sessionAgentRoute: lead ? { apiProvider: lead.provider, model: lead.model, thinkingTier: draft.thinkingTier } : {
        speedTier: readChatModelSpeedTier(draft.currentModel),
        ...(draft.currentModel?.providerId ? { apiProvider: draft.currentModel.providerId } : {}),
        ...(draft.currentModel?.modelId ? { model: draft.currentModel.modelId } : {}),
        ...(draft.currentModel?.name ? { modelLabel: draft.currentModel.name } : {}),
        ...(draft.currentModel?.channelName || draft.currentModel?.provider
          ? { providerLabel: draft.currentModel.channelName ?? draft.currentModel.provider }
          : {}),
        ...(draft.thinkingTier ? { thinkingTier: draft.thinkingTier } : {}),
      },
      ensureSession: ensureLiveSession,
      uiText,
    })
  }, [draft.currentModel, draft.sessionId, draft.thinkingTier, ensureLiveSession, lead, uiText, workspacePath])
  const handleLiveCall = useCallback(() => startCall(), [startCall])
  const confirm = useContext(WorkbenchUiContext)?.confirm
  const inviteHandler = useRef(startCall)
  useLayoutEffect(() => { inviteHandler.current = startCall }, [startCall])
  useEffect(() => {
    if (!confirm || !draft.visible || !draft.sessionId || !canLiveCall || composerBlocked || typeof window === 'undefined') return
    const controller = new AbortController()
    let pending = false
    const off = window.workbench?.onLiveIslandCommand?.(action => {
      if (action.type !== 'invite-call' || action.sessionId !== draft.sessionId || pending || getLiveVoiceRuntimeSnapshot().active) return
      const video = action.request
      const english = locale.startsWith('en')
      const target = video?.action === 'share_camera' ? (english ? 'camera' : '摄像头')
        : video?.action === 'share_screen' ? (english ? 'screen' : '屏幕') : (english ? 'window or tab' : '窗口或标签页')
      pending = true
      void confirm({
        title: english ? 'Answer the voice call?' : '接听助手的语音通话？',
        body: english ? 'Answering enables the microphone.' + (video ? ' You can choose whether to share your ' + target + ' next.' : '')
          : '接听后将开启麦克风。' + (video ? '随后可选择是否共享' + target + '。' : ''),
        label: english ? 'Answer' : '接听', tone: 'primary', signal: controller.signal,
      }).then(accepted => {
        if (accepted && !controller.signal.aborted && !getLiveVoiceRuntimeSnapshot().active) inviteHandler.current(video)
      }).finally(() => { pending = false })
    })
    return () => { controller.abort(); off?.() }
  }, [draft.visible, draft.sessionId, canLiveCall, composerBlocked, confirm, locale])
  useWorkbenchCommand(
    'voice.live-call',
    () => {
      const liveSnap = getLiveVoiceRuntimeSnapshot()
      if (liveSnap.active && liveSnap.status !== 'ended' && liveSnap.status !== 'error') {
        if (liveSnap.sessionId === (draft.sessionId ?? null)) {
          void hangupGlobalLiveVoiceCall()
          return
        }
        handleLiveCall()
        return
      }
      if (canLiveCall) {
        handleLiveCall()
      }
    },
    draft.draftScope === 'main',
  )
  const prediction = useComposerInstructionPrediction({
    origins,
    manual:()=>commands.dispatch("composer.predict","shortcut"),
    draft,
    workspaceId: workspace?.id ?? null,
    workspacePath,
    slashOn: commands.slash.on,
    menuOpen: Boolean(menu || plusOpen || caps.listOn),
    blocked: composerBlocked || Boolean(draft.leading) || dictation.busy,
  })
  useEffect(() => {
    if (!commands.prediction) return
    const pending=commands.prediction
    commands.clearPrediction()
    if (!draft.visible || draft.value!==pending.text || menu || plusOpen || commands.slash.on) return
    prediction.trigger()
  }, [commands.prediction])
  const promptHistory = useComposerPromptHistory({
    draft,
    slashOn: commands.slash.on,
    menuOpen: Boolean(menu || plusOpen || caps.listOn),
    blocked: composerBlocked || Boolean(draft.leading) || dictation.busy,
  })
  onSubmittedRef.current = (input) => {
    promptHistory.notifyMessageSubmitted(input)
    prediction.notifyMessageSubmitted(input)
    if (draft.draftScope === 'main') {
      markOnboardingFirstMessageSent()
    }
  }
  const imageEditorRef = useRef(imageEditor)
  imageEditorRef.current = imageEditor
  const handleDropDataTransfer = useCallback(
    (dataTransfer: DataTransfer, dropOptions?: { annotateImage?: boolean }) => draft.acceptDroppedDataTransfer(dataTransfer, {
      annotateImage: dropOptions?.annotateImage,
      armImageEditor: () => imageEditorRef.current.armNext(),
    }),
    [draft.acceptDroppedDataTransfer],
  )
  const handleDropDataTransferRef = useRef(handleDropDataTransfer)
  handleDropDataTransferRef.current = handleDropDataTransfer
  const stableColumnDropHandler = useCallback(
    (dataTransfer: DataTransfer, dropOptions?: { annotateImage?: boolean }) => handleDropDataTransferRef.current(dataTransfer, dropOptions),
    [],
  )
  const onDropReadyRef = useRef(options.onDropReady)
  onDropReadyRef.current = options.onDropReady
  useEffect(() => {
    onDropReadyRef.current?.(composerBlocked ? null : stableColumnDropHandler)
    return () => { onDropReadyRef.current?.(null) }
  }, [composerBlocked, stableColumnDropHandler])
  const attachmentLayout = theme?.composerAttachmentLayout ?? APPEARANCE_DEFAULTS.composerAttachmentLayout
  const pasteLongTextEnabled = theme?.pasteLongTextAsAttachment ?? APPEARANCE_DEFAULTS.pasteLongTextAsAttachment
  const handlePasteClipboardBundle = useCallback((html: string): boolean => {
    const bundle = readComposerClipboardBundleFromHtml(html)
    if (!bundle) return false
    return draft.pasteComposerClipboardBundle(bundle)
  }, [draft])
  const handlePasteLongText = useCallback((pastedText: string, selection: { start: number; end: number }): boolean => {
    if (!shouldInterceptLongTextPaste({
      text: pastedText,
      currentValue: draft.value,
      selectionStart: selection.start,
      big: draft.big,
      enabled: pasteLongTextEnabled,
    })) {
      return false
    }
    const offset = draft.value.length - draft.bodyValue.length
    return draft.appendPastedTextAttachment(pastedText, { start: selection.start + offset, end: selection.end + offset })
  }, [draft, pasteLongTextEnabled])
  const leading = draft.leading
  const skillEntry = leading?.id === 'skill' ? commands.skills.entries.find(entry => entry.asset.id === leading.selector && (!leading.scope || leading.scope === entry.scope)) : undefined
  const removeCommand = () => { draft.setValue(draft.bodyValue); draft.textareaRef.current?.focus() }
  const focusCommandInput = () => {
    const textarea = draft.textareaRef.current
    if (textarea) {
      textarea.focus()
      textarea.setSelectionRange(0, 0)
    }
  }
  const editBody = (text: string) => {
    if (draft.editingReplacement) draft.editValue(text)
    else if (leading) draft.editValue(leading.prefix + text)
    else {
      const next = leadingComposerCommand(parseComposerCommand(text, draft.commandCatalog))
      draft.editValue(next ? next.prefix + next.body : text)
    }
  }
  const values = usePrototypeComposerViewModel({ value: draft.bodyValue, canSend: draft.canSend,
    leadingCommandPill: leading ? { id: leading.id, label: skillEntry?.asset.name || leading.selector || t(leading.id === 'compact' ? 'composer.command.compact.label' : 'composer.command.goal.label').toLowerCase(),
      title: leading.prefix.trim(), onClick: focusCommandInput } : undefined,
    placeholder: leading ? t(leading.id === 'compact' ? 'prototype.chat.compactPlaceholder' : leading.id === 'skill' ? 'prototype.chat.skillPlaceholder' : 'prototype.chat.goalPlaceholder') : dictation.overlay || prediction.ghostVisible ? '' : (options.placeholder ?? uiText('描述你的想法…')), blocked: composerBlocked, focused: draft.focused, generating: draft.generating, big: draft.big, preview: draft.preview,
    externalDragActive: options.externalDragActive, externalDragAnnotate: options.externalDragAnnotate, onExternalDragReset: options.onExternalDragReset,
    allowRunningSend: draft.turnControl.available, sending: draft.sending, sendUnavailableReason: draft.sendUnavailableReason,
    sendLabel: draft.goalDraft ? t('prototype.chat.goalCreate') : draft.generating && draft.turnControl.available ? t((draft.leading?.id === 'compact' || draft.turnControl.defaultMode === 'queue') ? 'prototype.chat.queueSubmit' : 'prototype.chat.queueGuide') : uiText('发送'),
    queueSend: !draft.goalDraft && draft.generating && (leading?.id === 'compact' || draft.turnControl.defaultMode === 'queue'),
    showMic: dictation.enabled, micState: dictation.micState, micLevels: dictation.levels, onMic: dictation.toggle, onMicCancel: dictation.dismiss, onMicSend: dictation.send, showLiveCall: canLiveCall, onLiveCall: handleLiveCall, iconMode: options.iconMode, previewBlocks: draft.value ? [draft.value] : [],
    textareaRef: draft.textareaRef, caps, slash: commands.slash, plus, chips,
    onInput: (event) => {
      const target = event.currentTarget
      const rawNext = target.value
      const isComposing = Boolean((event.nativeEvent as InputEvent | undefined)?.isComposing)
      if (theme?.smartPunctuation && !isComposing) {
        const cursor = target.selectionEnd ?? rawNext.length
        const transformed = applySmartPunctuationInput(draft.bodyValue, rawNext, cursor)
        editBody(transformed.text)
        if (transformed.text !== rawNext) {
          requestAnimationFrame(() => {
            if (document.activeElement === target) {
              target.setSelectionRange(transformed.cursor, transformed.cursor)
            }
          })
        }
      } else {
        editBody(rawNext)
      }
      commands.resetIndex()
    }, onFocus: () => draft.setFocused(true), onBlur: () => draft.setFocused(false),
    // W18：正在编辑一条已发消息时，Esc 就是取消编辑；有菜单、胶囊抽屉、斜杠列表或放大态开着时先交给它们
    onKey: (event) => {
      if (leading && event.key === 'Backspace' && !event.nativeEvent.isComposing && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
        event.preventDefault(); removeCommand(); return
      }
      if (!menu && !plusOpen && !caps.listOn && !commands.slash.on && dictation.onKey(event)) return
      if (prediction.ghostVisible) {
        if (prediction.onKey(event)) return
        if (promptHistory.onKey(event)) return
      } else {
        if (promptHistory.onKey(event)) return
        if (prediction.onKey(event)) return
      }
      if (event.key === 'Escape' && draft.editingMessageId && !event.nativeEvent.isComposing && !event.defaultPrevented
          && !menu && !caps.listOn && !commands.slash.on && !draft.big) { event.preventDefault(); draft.cancelMessageEdit(); return }
      commands.onKey(event)
    },
    onSend: () => { if (!commands.submit()) void draft.send() }, onStop: () => { void draft.stop() }, onPlus: () => { caps.close(); setPlusOpen(!plusOpen); setPlusGroup(null); setMenu(null) }, onPlusClose: close, onChip,
    onFiles: ({ files }) => draft.appendFiles(Array.from(files)), onDropDataTransfer: handleDropDataTransfer, onPasteClipboardBundle: handlePasteClipboardBundle, onPasteLongText: handlePasteLongText, ...(draft.draftScope === 'main' ? { onBig: draft.setBig, onPreview: draft.setPreview } : {}),
  })
  useNativeSurfaceOverlay(draft.visible && Boolean(menu || plusOpen || caps.listOn), () => [
    ...Array.from(menuRoot.current?.children ?? []), values.menuRef.current,
    caps.listOn ? values.rootRef.current?.querySelector('[data-screen-label="会话附件区"] > div') : null,
  ])
  const reasoningMenu = useReasoningMenu(draft.reasoning)
  const effectiveOrchestratorOption = useMemo(
    () => orchestrator.effectiveOrchestratorSlot
      ? modelCatalog.find(
          (model) => model.providerId === orchestrator.effectiveOrchestratorSlot?.provider
            && model.modelId === orchestrator.effectiveOrchestratorSlot?.model,
        )
      : undefined,
    [modelCatalog, orchestrator.effectiveOrchestratorSlot],
  )
  const orchestratorReasoningCapability = useMemo(
    () => resolveReasoningCapability({
      backendType: effectiveOrchestratorOption?.backendType ?? 'native_agent',
      provider: effectiveOrchestratorOption?.provider,
      apiProvider: orchestrator.effectiveOrchestratorSlot?.provider ?? effectiveOrchestratorOption?.providerId,
      model: orchestrator.effectiveOrchestratorSlot?.model ?? effectiveOrchestratorOption?.modelId,
      modelCapability: effectiveOrchestratorOption?.reasoningCapability,
      endpointFingerprint: effectiveOrchestratorOption?.endpointFingerprint,
    }),
    [effectiveOrchestratorOption, orchestrator.effectiveOrchestratorSlot],
  )
  const orchestratorReasoningMenu = useReasoningMenu(orchestratorReasoningCapability)
  const currentOrchestratorReasoning: OrchestratorReasoningPreference =
    orchestrator.effectiveOrchestratorSlot?.thinkingTier ?? 'default'
  const orchestratorReasoningLabel = (pref: OrchestratorReasoningPreference) => (
    pref === 'default'
      ? uiText('模型默认')
      : orchestratorReasoningMenu.label(resolveEffectiveReasoningTier(pref, orchestratorReasoningCapability))
  )
  const orderedSources = useMemo(
    () => orderModelSources(
      [...new Map(draft.models.items.map((model) => [model.source.id, model.source])).values()],
      selectorPrefs.channelOrder,
    ),
    [draft.models.items, selectorPrefs.channelOrder],
  )
  const activeChannel = activeModel?.source ?? orderedSources[0] ?? null
  const sourceTag = (kind?: 'api' | 'subscription' | 'local') => (
    kind ? uiText({ api: 'API', subscription: 'OAuth', local: '本地' }[kind]) : ''
  )
  const speedCapability = useMemo(
    () => {
      const option = modelCatalog.find(model => model.id === activeModel?.id)
      return resolveModelSpeedCapability(option?.modelId ?? '', option?.serviceTierRoute)
    },
    [activeModel, modelCatalog],
  )
  const effectiveSpeedTier = resolveEffectiveModelSpeedTier(
    activeModel ? selectorPrefs.speedByModel[activeModel.id] : undefined,
    speedCapability,
  )
  const speedAction = activeModel && speedCapability.supported
    ? createElement(ModelSpeedButton, {
        tier: effectiveSpeedTier,
        capability: speedCapability,
        onCycle: () => updateModelSpeedPreference(activeModel.id, cycleModelSpeedTier(effectiveSpeedTier, speedCapability)),
      })
    : undefined
  const orchestratorGearAction = createElement(ModelOrchestratorGearButton, {
    onNavigate: close,
  })
  const pickModel = (targetId: string) => {
    orchestrator.disable()
    const target = draft.models.items.find((item) => item.id === targetId)
    if (target) {
      setOptimisticModelId(target.id)
      recordChannelModelSelection(target.source.id, target.id)
    }
    void draft.selectModel(targetId).then((ok) => {
      if (!ok) setOptimisticModelId(null)
    })
  }
  const switchChannel = (channelId: string) => {
    const wasOrchestrator = orchestrator.enabled
    const target = resolveChannelTargetModel(draft.models.items, channelId, selectorPrefs.lastModelByChannel)
    if (target && (wasOrchestrator || target.id !== activeModel?.id)) {
      pickModel(target.id)
    } else if (wasOrchestrator) {
      orchestrator.disable()
    }
    setModelPage(null)
  }
  const channelSampleModel = activeChannel
    ? resolveChannelTargetModel(draft.models.items, activeChannel.id, selectorPrefs.lastModelByChannel)
    : undefined
  const getModelMenu = (): ModelMenuTemplateValues => {
    const persistent = draft.astra?.persistent
    const persistenceOptions = () => {
      if (!draft.astraEnabled) return []
      const canRenew = draft.accountingMessages.some(message => message.role === 'assistant' && message.meta?.openaiReasoningDeadline)
      const option = (mode: 'start' | 'renew', name: string, title: string) => ({
        name, title, on: persistent === mode,
        click: () => {
          draft.updateAstra({ persistent: persistent === mode ? undefined : mode })
          close()
        },
      })
      return [
        option('start', uiText('持久'), uiText('仅下一轮生效，最长 24 小时，等待工具也计时。可随时停止。')),
        ...(canRenew ? [option('renew', uiText('续期 24 小时'), uiText('延长当前持久推理任务的时限'))] : []),
      ]
    }
    const channelModels = activeChannel
      ? orderChannelModels(draft.models.items, activeChannel.id, activeModel?.id, selectorPrefs.lastModelByChannel[activeChannel.id])
      : draft.models.items
    const orchestratorIconMid = effectiveOrchestratorOption
      ? `${effectiveOrchestratorOption.providerId ?? ''} ${effectiveOrchestratorOption.channelName ?? effectiveOrchestratorOption.provider ?? ''}`.trim() || undefined
      : orchestrator.effectiveOrchestratorSlot?.provider
        ?? (activeModel ? `${activeModel.source.id} ${activeModel.source.name}` : undefined)
    const orchestratorIconModel = effectiveOrchestratorOption?.modelId
      ?? orchestrator.effectiveOrchestratorSlot?.model
      ?? activeModel?.description
      ?? activeModel?.name

    return {
      cardRef: modelCardRef,
      chipRight: `${position.right}px`,
      chipBottom: `${position.bottom}px`,
      mdRoot: !modelPage || docked,
      mdDrilled: Boolean(modelPage) && !docked,
      width: routesOpen ? docked ? '236px' : routeWidth : settingsPage
        ? `${COMPOSER_CONTEXT_WIDTH}px`
        : modelPage === 'model'
          ? `${COMPOSER_MODEL_LIST_WIDTH}px`
          : '236px',
      maxHeight: `${Math.max(100, position.maxHeight - 42)}px`,
      modelRows: [
        ...(selectorPrefs.channelLayout === 'row' ? [{
          label: uiText('渠道'),
          value: activeChannel?.name ?? uiText('选择渠道'),
          hasIco: true,
          iconKind: 'provider' as const,
          mid: activeChannel ? `${activeChannel.id} ${activeChannel.name}` : undefined,
          model: channelSampleModel?.description ?? channelSampleModel?.name ?? activeModel?.description ?? activeModel?.name,
          fallbackChannelIcon: true,
          click: () => setModelPage('channel'),
        }] : []),
        {
          label: uiText('模型'),
          value: orchestrator.enabled ? uiText('双模协作') : (activeModel?.name ?? uiText('选择模型')),
          hasIco: orchestrator.enabled ? Boolean(orchestratorIconMid || orchestratorIconModel) : Boolean(activeModel),
          iconKind: 'model' as const,
          mid: orchestrator.enabled
            ? orchestratorIconMid
            : (activeModel ? `${activeModel.source.id} ${activeModel.source.name}` : undefined),
          model: orchestrator.enabled
            ? orchestratorIconModel
            : (activeModel?.description ?? activeModel?.name),
          trailingAction: orchestrator.enabled ? orchestratorGearAction : speedAction,
          click: () => setModelPage('model'),
        },
        ...(routes ? [{
          ref: routesRow,
          label: uiText('能力路由'),
          value: routes.summary,
          expanded: routesOpen,
          click: () => { routes.clearError(); setRouteDetail(null); setModelPage(routesOpen ? null : 'routes') },
        }] : []),
        orchestrator.enabled && orchestrator.effectiveOrchestratorSlot
          ? {
              label: uiText('推理强度'),
              value: orchestratorReasoningLabel(currentOrchestratorReasoning),
              click: () => setModelPage('orchestrator-reasoning'),
            }
          : {
              label: uiText('推理强度'),
              value: persistent ? uiText(persistent === 'renew' ? '续期 24 小时' : '持久')
                : draft.effectiveThinkingTier === 'off' && draft.reasoning.offMode === 'unsupported'
                ? t('thinking.effortRequiredLabel')
                : reasoningMenu.label(draft.effectiveThinkingTier),
              click: () => setModelPage('reasoning'),
            },
        ...(preset.available ? [{
          label: uiText('会话预设'),
          value: preset.busy ? uiText('正在加载…') : preset.profile?.name ?? uiText('默认'),
          click: () => setModelPage('preset'),
        }] : []),
        ...(windowControl || sessionCache ? [{
          ref: contextRow,
          label: uiText('上下文'),
          value: windowControl ? contextWindowCount(modelWindowLimit(windowControl)) : t('prototype.channel.sessionCache'),
          click: () => setModelPage('context'),
        }] : []),
      ],
      mdTitle: modelPage === 'channel'
        ? uiText('渠道')
        : modelPage === 'model'
          ? (activeChannel?.name ?? uiText('模型'))
          : modelPage === 'preset'
            ? uiText('会话预设')
            : modelPage === 'reasoning' || modelPage === 'orchestrator-reasoning'
              ? uiText('推理强度')
              : uiText('上下文'),
      mdHeaderAction: modelPage === 'model' && activeChannel
        ? {
            label: uiText('没有出现你想要的模型？'),
            title: uiText('前往「{{channel}}」的模型目录管理显示模型', { channel: activeChannel.name }),
            href: `#/agent?section=exec&provider=${encodeURIComponent(activeChannel.id)}&channelTab=catalog`,
            onClick: close,
          }
        : undefined,
      mdTag: modelPage === 'model' ? sourceTag(activeChannel?.kind) : '',
      mdBack: () => setModelPage(null),
      mdShowVendors: modelPage === 'channel',
      mdVendors: modelPage === 'channel'
        ? orderedSources.map((source) => {
            const sample = resolveChannelTargetModel(draft.models.items, source.id, selectorPrefs.lastModelByChannel)
            return {
              id: source.id,
              hasIco: true,
              mid: `${source.id} ${source.name}`,
              model: sample?.description ?? sample?.name,
              name: source.name,
              tag: sourceTag(source.kind),
              has: !orchestrator.enabled && activeChannel?.id === source.id,
              click: () => switchChannel(source.id),
            }
          })
        : undefined,
      onReorderVendors: updateModelChannelOrder,
      mdShowItems: modelPage === 'model' || modelPage === 'preset' || modelPage === 'reasoning' || modelPage === 'orchestrator-reasoning',
      mdItems: modelPage === 'model'
        ? [
            {
              name: uiText('双模协作'),
              on: orchestrator.enabled,
              trailingAction: orchestratorGearAction,
              dividerAfter: channelModels.length > 0,
              click: () => {
                orchestrator.enable()
                close()
              },
            },
            ...channelModels.map((item) => ({
              name: (item.favorite ? '★ ' : '') + (referenceModelIds.has(item.id) ? `${item.name} · ${t('prototype.channel.referenceModel')}` : item.name),
              on: !orchestrator.enabled && item.id === activeModel?.id,
              click: () => {
                pickModel(item.id)
                close()
              },
            })),
          ]
        : modelPage === 'preset'
          ? preset.profiles.map((profile) => ({
              name: profile.name,
              on: preset.profile?.id === profile.id,
              disabled: preset.busy,
              click: () => { void preset.pick(profile.id) },
            }))
          : modelPage === 'reasoning'
            ? [
                ...reasoningMenu.items.map(({ tier, ...item }, index) => ({
                  ...item,
                  dividerAfter: draft.astraEnabled && index === reasoningMenu.items.length - 1,
                  on: !persistent && tier === draft.effectiveThinkingTier && !item.disabled,
                  click: () => {
                    if (persistent) draft.updateAstra({ persistent: undefined })
                    draft.setThinkingTier(tier)
                    close()
                  },
                })),
                ...persistenceOptions(),
              ]
            : modelPage === 'orchestrator-reasoning'
              ? [
                  {
                    name: uiText('模型默认'),
                    on: currentOrchestratorReasoning === 'default',
                    click: () => {
                      const baseSlot = orchestrator.sessionOverride ?? orchestrator.effectiveOrchestratorSlot
                      if (baseSlot) {
                        orchestrator.setSessionOverride({
                          provider: baseSlot.provider,
                          model: baseSlot.model,
                          thinkingTier: 'default',
                          ...(baseSlot.speedTier !== undefined ? { speedTier: baseSlot.speedTier } : {}),
                        })
                      }
                      close()
                    },
                  },
                  ...orchestratorReasoningMenu.items.map(({ tier, ...item }) => ({
                    ...item,
                    on: currentOrchestratorReasoning === tier && !item.disabled,
                    click: () => {
                      if (item.disabled) return
                      const baseSlot = orchestrator.sessionOverride ?? orchestrator.effectiveOrchestratorSlot
                      if (baseSlot) {
                        orchestrator.setSessionOverride({
                          provider: baseSlot.provider,
                          model: baseSlot.model,
                          thinkingTier: tier,
                          ...(baseSlot.speedTier !== undefined ? { speedTier: baseSlot.speedTier } : {}),
                        })
                      }
                      close()
                    },
                  })),
                ]
              : [],
    }
  }
  const channelBar: ModelChannelBarProps | null = menu === 'model' && (!modelPage || docked) && selectorPrefs.channelLayout === 'bar' && orderedSources.length > 0
    ? {
        items: orderedSources.map((source) => {
          const remembered = resolveChannelTargetModel(draft.models.items, source.id, selectorPrefs.lastModelByChannel)
          return {
            id: source.id,
            name: source.name,
            kind: source.kind,
            active: !orchestrator.enabled && activeChannel?.id === source.id,
            sampleModel: remembered?.description ?? remembered?.name,
          }
        }),
        side: selectorPrefs.channelBarSide,
        cardRef: modelCardRef,
        fallbackAnchor: { right: position.right, bottom: position.bottom, width: COMPOSER_MENU_WIDTH },
        onSelectChannel: switchChannel,
        onChangeSide: (side) => updateModelSelectorAppearance({ channelBarSide: side }),
        onReorderChannels: updateModelChannelOrder,
      }
    : null
  const getPermissionMenu = (): PermissionMenuTemplateValues => ({
    chipLeft: `${position.left}px`,
    chipBottom: `${position.bottom}px`,
    permOptions: COMPOSER_PERMISSION_MODES.map((mode) => ({
      ...mode,
      name: uiText(mode.name),
      desc: uiText(mode.desc),
      color: mode.id === 'full_access' ? 'var(--danger)' : 'var(--text-primary)',
      subColor: mode.id === 'full_access' ? 'var(--danger)' : 'var(--text-tertiary)',
      active: permission.activeModeId === mode.id,
      pick: () => { void permission.pick(mode.id).then((ok) => { if (ok) close() }) },
    })),
  })
  const getContextMenu = (): ContextEstimateTemplateValues => {
    const model = draft.currentModel
    const total = context?.estimatedProviderPromptTokens ?? 0
    const capacity = context?.contextWindowStatus === 'known' ? context.contextWindowTokens : undefined
    const quantity = context ? `${tokens(total)} / ${capacity ? tokens(capacity) : uiText('未知')}` : uiText('未知')
    const pct = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 })
    const lastAssistant = [...draft.accountingMessages].reverse().find(message => message.role === 'assistant')
    const details = draft.astraEnabled ? lastAssistant?.meta as ProviderMessageMetadata | undefined : undefined
    const diagnostics = details?.openaiCacheDiagnostics
    const audioTokens = details?.openaiAudioInputTokens ?? details?.openaiAudioEstimatedTokens
    const totalCachedTokens = sessionCacheUsage?.cachedInputTokens ?? undefined
    const totalInputTokens = sessionCacheUsage?.cacheMeasuredInputTokens ?? undefined
    const latestUsage = sessionCacheUsage?.latest
    const latestInputTokens = latestUsage?.inputTokens
    const latestPairedTokens = latestUsage?.cacheMeasuredInputTokens ?? latestInputTokens
    const latestCachedTokens = latestUsage?.cacheReadInputTokens
    const sample = rateLimits?.chat
    const rateRoute = { provider: quotaProvider, model: model?.modelId, endpointFingerprint: model?.endpointFingerprint, credentialId: credentialRouting?.credentialId }
    // The Host binds this dashboard to the admitted key before a reply arrives;
    // the previous assistant message may still describe a different credential.
    // Vertex can route each key to a different project endpoint. The Host
    // revalidates the actual key's fingerprint on every dashboard read.
    const dashboard = matchingSessionRateSample(rateLimits?.dashboard, { provider: quotaProvider, model: model?.modelId,
      endpointFingerprint: quotaProvider === 'google-vertex' ? undefined : model?.endpointFingerprint })
    const chat = matchingSessionRateSample(sample, dashboard?.provider === 'openai' ? dashboard : rateRoute)
    const localRates = matchingSessionRateSample(rateLimits?.local, dashboard ?? rateRoute)
    const endpoint = chat?.endpointFingerprint ?? model?.endpointFingerprint
    const officialDeepSeek = quotaProvider === 'deepseek' && endpoint !== undefined && deepSeekEndpointKeys.has(endpoint)
    const officialOpenAI = quotaProvider === 'openai' && endpoint !== undefined && openAIDashboardEndpointKeys.has(endpoint)
    const apiRates = Boolean(chat?.buckets.length || chat?.retryAt) || (Boolean(quotaProvider)
      && model?.sourceKind !== 'subscription' && model?.sourceKind !== 'local' && quotaProvider !== 'openai-codex')
    const latest = draft.accountingMessages.at(-1)
    const finish = latest?.role === 'assistant' && latest.isComplete && (!latest.modelId || latest.modelId === model?.modelId || latest.modelId === model?.id)
      ? (latest.meta as ProviderMessageMetadata | undefined)?.providerReasoningDiagnostic?.finishReason : undefined
    const exhausted = chat?.httpStatus === 429 ? chat.buckets.find(bucket => bucket.remaining === 0) : undefined
    let requestNotice: string | undefined
    if (finish === 'length') requestNotice = uiText('本次输出已达到 Token 上限。')
    else if (exhausted) requestNotice = uiText('最近一次请求返回 HTTP 429，{{metric}} 剩余为 0。', { metric: exhausted.metric })
    else if (chat?.httpStatus === 429) requestNotice = uiText('最近一次请求返回 HTTP 429，详情见本轮请求记录。')
    const quotaRows: NonNullable<ContextEstimateTemplateValues['ctxQuota']>[number][] = []
    const quotaNote = (value: string) => createElement('span', { style: { fontSize: '10.5px', color: 'var(--text-tertiary)', overflowWrap: 'anywhere' } }, value)
    const quotaInline = (...children: ReactNode[]) => createElement('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', columnGap: '10px', rowGap: '2px', textAlign: 'left' } }, ...children)
    const quotaBalance = (balance: ReturnType<typeof presentProviderQuota>['balances'][number], includeName: boolean) => {
      const label = includeName ? `${balance.name} ${balance.value}` : balance.value
      return balance.parts.length ? createElement('details', { key: balance.name, style: { fontSize: '11px' } },
        createElement('summary', { 'aria-label': `${balance.name} · ${uiText('额度详情')}`, style: { cursor: 'pointer', whiteSpace: 'nowrap' } }, label),
        quotaNote(balance.parts.map(part => `${part.name} ${part.value}`).join(' · ')),
      ) : createElement('span', { key: balance.name }, label)
    }
    const quotaChannels = quotas.snapshot?.channels.filter(channel => channel.provider === quotaProvider) ?? []
    if (credentialRouting) {
      const { provider, credentialId, reason } = credentialRouting
      const notices: Record<string, string> = { low_quota: '低额度避让', all_low: '全部额度偏低，继续使用', unavailable: '暂无可用身份，等待恢复', failover: '请求失败后接替' }
      if (credentialId) {
        const identities = quotaChannels.filter(channel => channel.id === `${provider}:key:${credentialId}` || channel.id === `${provider}:oauth:${credentialId}`)
        const name = identities.length === 1 ? identities[0].name : credentialId
        quotaRows.push({ name: uiText(reason === 'unavailable' ? '最近尝试身份' : draft.generating && credentialRouting.requestActive ? '当前身份' : '最近使用身份'), v: quotaNote(name), c: 'var(--text-secondary)' })
      }
      if (notices[reason] && (!draft.generating || credentialRouting.requestActive)) quotaRows.push({ v: createElement('span', { role: 'status', 'data-provider-routing-reason': reason, style: { fontSize: '10.5px', color: 'var(--warning-text)', overflowWrap: 'anywhere' } }, uiText(notices[reason])) })
    }
    const pools = formatQuotas?.(quotaChannels, locale, uiText) ?? []
    for (const pool of pools) {
      const presentation = pool.presentation
      for (const window of presentation.windows) quotaRows.push({ name: window.name, usedPercent: window.usedPercent,
        v: createElement('span', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'baseline', flexWrap: 'wrap', columnGap: '7px' } }, window.note ? quotaNote(window.note) : null, createElement('span', { style: { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } }, window.usedLabel)), c: 'var(--text-primary)',
      })
      if (presentation.windows.length) {
        if (presentation.balances.length || presentation.updated) quotaRows.push({ v: quotaInline(
          createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', fontSize: '11px', color: 'var(--text-secondary)' } }, ...presentation.balances.map(balance => quotaBalance(balance, true))),
          presentation.updated ? quotaNote(presentation.updated) : null,
        ) })
      } else {
        quotaRows.push(...presentation.balances.map(balance => ({ name: balance.name, v: quotaBalance(balance, false), c: 'var(--text-primary)' })))
        if (!presentation.balances.length) quotaRows.push({ v: quotaInline(presentation.summary) })
        if (presentation.updated) quotaRows.push({ v: quotaNote(presentation.updated) })
      }
      if (presentation.notice) quotaRows.push({ v: quotaInline(quotaNote(presentation.notice)) })
    }
    if (!quotaChannels.length) {
      quotaRows.push({ v: quotaInline(!quotaProvider ? uiText('此通道的额度查询尚未接入。') : quotas.failed ? uiText('额度暂时刷新失败。') : quotas.snapshot ? uiText('本次响应未提供额度数据。') : uiText('正在读取额度…')), c: 'var(--text-tertiary)' })
    } else if (quotas.failed) quotaRows.push({ v: quotaInline(quotaNote(uiText('额度暂时刷新失败。'))) })
    if (quotaChannels.length && !formatQuotas) quotaRows.push({ v: quotaNote(uiText(quotaPresentationFailed ? '额度暂时无法显示。请重新打开。' : '正在加载…')) })
    const quotaView = pools[0]?.presentation
    const firstWindow = quotaView?.windows[0]
    const firstBalance = quotaView?.balances[0]
    const quotaSummary = firstWindow ? `${firstWindow.name} · ${firstWindow.usedLabel}`
      : firstBalance ? `${firstBalance.name} ${firstBalance.value}` : quotaView?.summary
        ?? uiText(!quotaProvider ? '尚未接入' : quotas.failed ? '暂不可用' : quotas.snapshot ? '额度未知' : '正在读取额度…')
    const quotaIcon = (path: string) => createElement('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, createElement('path', { d: path }))
    const quotaButtonStyle = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', borderRadius: '4px', cursor: 'pointer', color: 'var(--text-tertiary)' }
    const quotaLinks = [...new Map(quotaChannels.filter(channel => channel.billingUrl).map(channel => [channel.billingUrl!, channel])).values()]
    const quotaActions = createElement('span', { style: { display: 'flex', alignItems: 'center', gap: '2px' } },
      quotaProvider ? createElement('a', { href: `#/agent?section=exec&provider=${encodeURIComponent(quotaProvider)}&channelTab=quota`, 'aria-label': uiText('管理渠道'), title: uiText('管理渠道'), className: 'hbs-contextestimate-1', onClick: close, style: quotaButtonStyle }, quotaIcon('M12 3v18M3 12h18M5 5l14 14M5 19L19 5')) : null,
      ...quotaLinks.map(channel => { const label = uiText(channel.source === 'codex_usage' || channel.source === 'claude_oauth' ? '官网用量' : '官网账单'); return createElement('button', { key: channel.billingUrl, type: 'button', 'aria-label': label, title: `${label} · ${uiText('仅在官网查看，不执行登录授权或凭据刷新')}`, className: 'hbs-contextestimate-1', onClick: () => { void window.workbench.browserWorkbenchOpenExternalLink({ url: channel.billingUrl! }) }, style: quotaButtonStyle }, quotaIcon('M14 3h7v7m0-7L10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5')) }),
      quotaProvider ? createElement('button', { type: 'button', disabled: quotas.loading, 'aria-label': uiText('刷新额度'), title: uiText(quotas.loading ? '正在刷新额度…' : '刷新额度'), className: 'hbs-contextestimate-1', onClick: () => { void quotas.refresh() }, style: { ...quotaButtonStyle, opacity: quotas.loading ? .5 : 1, cursor: quotas.loading ? 'default' : 'pointer' } }, quotaIcon('M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1')) : null,
    )
    return {
      gitPopLeft: `${position.left}px`, chipBottom: `${position.bottom}px`, popMaxH: `${position.maxHeight}px`, ctxMoreOn: ctxMore, ctxMoreRot: ctxMore ? 'rotate(90deg)' : 'rotate(0deg)', ctxMoreToggle: () => { setCtxMore(!ctxMore); compaction.setAnchor(null) },
      modelLabel: model?.name, maxWidth: position.maxWidth,
      ctxQuantity: quantity, ctxPercentLabel: capacity ? context?.percentLabel : undefined,
      ctxHead: capacity ? `${quantity} (${context?.percentLabel})` : quantity,
      ctxUsagePercent: contextUsagePercent,
      ctxCache: {
        comparison: diagnostics ? [diagnostics.status, diagnostics.reason].filter(Boolean).join(' · ') : undefined,
        reusable: diagnostics?.comparison_reusable_tokens?.toLocaleString(locale),
        missed: diagnostics?.cache_missed_tokens?.toLocaleString(locale),
        deadline: details?.openaiReasoningDeadline ? new Date(details.openaiReasoningDeadline).toLocaleString(locale) : undefined,
        audio: audioTokens === undefined ? undefined : (details?.openaiAudioInputTokens === undefined ? '≈ ' : '') + audioTokens.toLocaleString(locale),
        rate: totalCachedTokens !== undefined && totalInputTokens !== undefined && totalCachedTokens <= totalInputTokens
          ? formatCacheHitRate(totalCachedTokens, totalInputTokens, locale) : '—',
        readTokens: totalCachedTokens === undefined ? undefined : `${totalCachedTokens.toLocaleString(locale)} tokens`,
        inputTokens: totalInputTokens === undefined ? undefined : `${totalInputTokens.toLocaleString(locale)} tokens`,
        latest: latestUsage
          ? {
              rate: latestCachedTokens !== undefined && latestPairedTokens !== undefined && latestCachedTokens <= latestPairedTokens
                ? formatCacheHitRate(latestCachedTokens, latestPairedTokens, locale) : '—',
              readTokens: latestCachedTokens === undefined ? undefined : `${latestCachedTokens.toLocaleString(locale)} tokens`,
              inputTokens: latestUsage.cacheMeasuredInputTokens !== undefined
                ? `${latestUsage.cacheMeasuredInputTokens.toLocaleString(locale)} / ${latestInputTokens?.toLocaleString(locale) ?? '—'} tokens`
                : latestInputTokens === undefined ? undefined : `${latestInputTokens.toLocaleString(locale)} tokens`,
              contextInput: latestUsage.contextInput === undefined || latestUsage.contextInput === latestInputTokens
                ? undefined : `${latestUsage.contextInput.toLocaleString(locale)} tokens`,
            }
          : undefined,
      },
      ctxRows: (context?.breakdown ?? []).map(({ category, tokens: count }) => ({
        name: uiText(CONTEXT_CATEGORIES[category].name), c: CONTEXT_CATEGORIES[category].color, tok: count.toLocaleString(locale),
        pct: capacity ? `${pct(count / capacity * 100)}%` : uiText('未知'), share: total ? count / total * 100 : 0,
      })),
      ctxNotice: requestNotice,
      ctxRates: apiRates || rateLimits?.image ? { chat: apiRates ? chat : undefined, dashboard, local: localRates, model: model?.modelId, image: rateLimits?.image, imageOnly: !apiRates, officialDeepSeek, officialOpenAI } : undefined,
      ctxQuotaActions: quotaActions, ctxQuota: quotaRows, ctxQuotaSummary: quotaSummary, ctxQuotaReset: firstWindow?.note,
      ctxCmValue: compaction.busy ? uiText('正在加载…') : compaction.summary ? modelCatalog.find(model => model.modelId === compaction.summary?.model && model.providerId === compaction.summary?.apiProvider)?.name ?? compaction.summary.model : uiText('跟随会话模型'),
      ctxCmOpen: false, ctxCmExpanded: Boolean(compaction.anchor), ctxCmDisabled: compaction.busy, ctxCmToggle: event => { if (!compaction.busy) compaction.setAnchor(compaction.anchor ? null : event.currentTarget) }, ctxLedger: () => { close(); options.onOpenLedger() },
    }
  }
  return { draft, commands, plus, values, caps, attachmentLayout, prediction, dictation, startCall, menu, menuRoot, menuMaxWidth: `${position.maxWidth}px`, getModelMenu, channelBar, getPermissionMenu, getContextMenu, compaction, workspacePath, workspaceId: workspace?.id ?? null, close, imageEditor,
    previewTarget: draft.visible ? previewTarget : null, closePreviewTarget: () => setPreviewTarget(null),
    emptyModelCatalog: draft.models.items.length === 0,
    presetSettings: modelPage === 'preset' ? preset : null,
    capabilitySettings: routesOpen && routes ? {
      control: routes, maxHeight: position.maxHeight - 14, detail: routeDetail,
      onSelect: (value: Capability | null) => { routes.clearError(); setRouteDetail(value) },
      onBack: () => setModelPage(null), onClose: close,
      dock: docked ? { width: routeWidth, right: position.right + COMPOSER_MENU_WIDTH + ROUTES_GAP, bottom: position.bottom } : null,
    } : null,
    sessionCache: modelPage === 'context' ? sessionCache : null,
    contextSettings: modelPage === 'context' && draft.currentModel ? {
      model: draft.currentModel, options: windowControl, maxHeight: position.maxHeight, onBack: () => setModelPage(null),
    } : null,
    commandIsolationScope: draft.sessionId ? { sessionId: draft.sessionId } : workspace?.id ? { workspaceId: workspace.id } : {},
    commandIsolationEnabled: Boolean(permission.selection && !fullAccess),
    preview: options.renderPreview?.(draft.value, workspacePath, draft.sessionId) }
}
export type PrototypeComposerModel = ReturnType<typeof usePrototypeComposerModel>
