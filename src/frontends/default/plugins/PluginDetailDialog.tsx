// SPDX-License-Identifier: MPL-2.0

import { pluginReportLinks } from '@/features/extensions/pluginReport'
import { PluginUpdateProgress } from './PluginUpdateProgress'
import { ExtensionAppearance } from './ExtensionAppearance'
import { PluginTaskRoutes } from '@/features/agent/AuxiliaryRouting'
import { SharedCapabilityPanel } from '@/features/extensions/SharedCapabilityPanel'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { Suspense, lazy, memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { manualRoute } from '../content/manualNavigation'
import {
  HEADLESS_BROWSER_CHANNELS,
  type HeadlessBrowserSettings,
  type HeadlessBrowserSetup,
} from '@shared/browser/headlessBrowser'
import type { ServiceConfigurationRequest, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'
import type {
  ExtensionHookTrustRequest,
  ExtensionLocalChangeResolution,
  ExtensionRemoteUpdateCheckResult,
  ExtensionRemoteUpdatePhase,
  ExtensionSettingValue,
  ExtensionUpdatePolicy,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import { PluginHooksPanel } from './PluginHooksPanel'
import { MCP_PROTOCOL_VERSION } from '@shared/extensions/mcp'
import {
  PLUGIN_MARKETPLACE_SHELVES,
  catalogEntryHasMcp,
  findCompanionConnectionsForCatalogEntry,
  findConnectionForCatalogEntry,
  findInstalledForCatalogEntry,
  type PluginMarketplaceCatalogEntry,
} from '@shared/extensions/pluginMarketplaceCatalog'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { requestMethodSkillFocus } from '@/features/agent/methodSkillFocusBridge'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { insertIntoComposer } from '@/features/chat/composer/composerInsertion'
import { BackgroundTasks } from '@/features/extensions/BackgroundTaskPanel'
import { extensionAppPath } from '@/features/extensions/ExtensionRegistry'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import { focusOnPointerDownWithoutScroll, revealElementWithinScroller } from '@/lib/localScrollAlignment'
import { PluginGlyphIcon, resolveExtensionCategoryGlyph } from './PluginGlyphIcon'

const AUTH_STATE_LABELS: Readonly<Record<ServiceConnectionSummary['authentication']['state'], string>> = {
  none: '无需认证',
  configured: '已配置',
  needs_auth: '需要登录',
  needs_client_configuration: '需要客户端配置',
  authorizing: '正在浏览器登录…',
  authenticated: '已连接',
  insufficient_scope: '需要补充权限',
  failed: '认证未完成',
  cancelled: '已取消登录',
}

const BROWSER_NAMES: Readonly<Record<(typeof HEADLESS_BROWSER_CHANNELS)[number], string>> = {
  msedge: 'Microsoft Edge',
  chrome: 'Google Chrome',
  firefox: 'Firefox',
  webkit: 'WebKit',
}

const LazyPluginDocMarkdown = lazy(() =>
  import('@/components/content/MarkdownContent').then(module => ({
    default: module.MarkdownContent,
  })),
)

export type DetailTabId = 'overview' | 'docs' | 'accounts' | 'skills' | 'mcp' | 'settings' | 'hooks' | 'permissions'

export type PluginDetailTarget =
  | { readonly kind: 'catalog'; readonly entry: PluginMarketplaceCatalogEntry; readonly initialTab?: DetailTabId }
  | { readonly kind: 'extension'; readonly extensionId: string; readonly catalogEntry?: PluginMarketplaceCatalogEntry; readonly initialTab?: DetailTabId }
  | { readonly kind: 'standalone-mcp'; readonly serverId: string; readonly catalogEntry?: PluginMarketplaceCatalogEntry; readonly initialTab?: DetailTabId }

export interface ProjectedMcpConnection extends ServiceConnectionSummary {
  readonly configurationId: string
  readonly sourceIds: readonly string[]
}

type ServiceTools = NonNullable<ServiceConnectionSummary['tools']>

const McpToolPills = memo(function McpToolPills({ tools }: { tools: ServiceTools }) {
  return <div className="hbs-plugin-mcp-tools-inner">
    {tools.map(tool => <code key={tool.key} className="hbs-plugin-mcp-tool-pill" title={tool.description || undefined}>{tool.name}</code>)}
  </div>
})

const McpToolDocs = memo(function McpToolDocs({ tools }: { tools: ServiceTools }) {
  return tools.map(tool => (
    <div key={tool.key} className="hbs-plugin-tool-doc">
      <div className="hbs-plugin-tool-name">{tool.name}</div>
      {tool.description && <p className="hbs-plugin-doc-p">{tool.description}</p>}
    </div>
  ))
})

export function isConnectionPendingAuth(
  conn: Pick<ServiceConnectionSummary, 'authentication' | 'availability'>,
): boolean {
  const state = conn.authentication.state
  return (
    state === 'needs_auth'
    || state === 'insufficient_scope'
    || state === 'needs_client_configuration'
    || state === 'failed'
    || state === 'cancelled'
    || conn.availability?.state === 'needs_auth'
  )
}

export function isConnectionAuthInProgress(
  conn: Pick<ServiceConnectionSummary, 'authentication'>,
): boolean {
  return conn.authentication.state === 'authorizing'
}

export function pendingAuthPillLabelKey(
  conn: Pick<ServiceConnectionSummary, 'authentication' | 'configuration'>,
  catalogEntry?: Pick<PluginMarketplaceCatalogEntry, 'authMode'>,
): string {
  if (conn.authentication.state === 'authorizing') return '登录中…'
  if (conn.configuration.type === 'header' || catalogEntry?.authMode === 'api-key') return '需要密钥'
  return '需要登录'
}

function formatAccountServiceName(connName: string): string {
  const parts = connName.split(' · ').map(part => part.trim()).filter(Boolean)
  if (parts.length >= 2) return parts[parts.length - 1]!
  return connName.trim()
}

function extractConnectionDomain(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    if (!parsed.hostname) return null
    return parsed.port ? parsed.host : parsed.hostname
  } catch {
    return null
  }
}

function isRedundantPendingAuthCode(
  message: string | undefined,
  authState: ServiceConnectionSummary['authentication']['state'],
): boolean {
  if (!message) return false
  const trimmed = message.trim()
  if (!trimmed) return true
  return (
    trimmed === 'mcp_authentication_required'
    && (authState === 'needs_auth'
      || authState === 'insufficient_scope'
      || authState === 'needs_client_configuration'
      || authState === 'authorizing')
  )
}

function normalizeVersionText(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : undefined
}

function formatVersionBadge(version: string): string {
  if (/^v\d/iu.test(version)) return `v${version.slice(1)}`
  if (/^\d/u.test(version)) return `v${version}`
  return version
}

function formatVersionValue(version: string): string {
  return /^v\d/iu.test(version) ? version.slice(1) : version
}

function formatShortRevision(revision: string | undefined): string | undefined {
  const trimmed = revision?.trim()
  if (!trimmed) return undefined
  if (/^[a-f0-9]{40}$/iu.test(trimmed)) return trimmed.slice(0, 7)
  if (/^sha256:[a-f0-9]{12,}$/iu.test(trimmed)) return trimmed.slice(0, 15)
  return trimmed.length > 16 ? `${trimmed.slice(0, 16)}…` : trimmed
}

function DisclosurePanel({
  id,
  open,
  onBeforeMatch,
  className,
  children,
}: {
  id: string
  open: boolean
  onBeforeMatch: () => void
  className?: string
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const onMatchRef = useRef(onBeforeMatch)
  onMatchRef.current = onBeforeMatch

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (open) {
      el.removeAttribute('hidden')
    } else {
      el.setAttribute('hidden', 'until-found')
    }
  }, [open])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const handleBeforeMatch = () => {
      onMatchRef.current()
    }
    el.addEventListener('beforematch', handleBeforeMatch)
    return () => el.removeEventListener('beforematch', handleBeforeMatch)
  }, [])

  return (
    <div ref={ref} id={id} hidden={!open} className={className}>
      {children}
    </div>
  )
}

function DetailTabPanel({
  id,
  labelledBy,
  active,
  onBeforeMatch,
  children,
}: {
  id: string
  labelledBy: string
  active: boolean
  onBeforeMatch: () => void
  children: React.ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const onMatchRef = useRef(onBeforeMatch)
  onMatchRef.current = onBeforeMatch

  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    if (active) {
      el.removeAttribute('hidden')
    } else {
      el.setAttribute('hidden', 'until-found')
    }
  }, [active])

  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    const handleBeforeMatch = () => {
      onMatchRef.current()
    }
    el.addEventListener('beforematch', handleBeforeMatch)
    return () => el.removeEventListener('beforematch', handleBeforeMatch)
  }, [])

  return (
    <div
      ref={panelRef}
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      tabIndex={active ? 0 : undefined}
      hidden={!active}
      className="hbs-plugin-tabpanel"
    >
      <div className="hbs-plugin-tabpanel-inner">{children}</div>
    </div>
  )
}

export function PluginDetailDialog({
  target,
  installedExtensions,
  connections,
  connectionErrors,
  isServerBusy,
  installingCatalogId,
  onClose,
  onInstallCatalog,
  favorites,
  installScopeControl,
  onToggleExtension,
  onUpdateSetting,
  onSetHookTrust,
  onCheckRemoteUpdate,
  onApplyRemoteUpdate,
  onSetUpdatePreferences,
  remoteUpdateCheck,
  onUnlockAndUpdate,
  updatePhase,
  updateError,
  onDismissRemoteUpdateCheck,
  onUpdateLocalFromPicker,
  onAssociateSource,
  onOpenSourceDirectory,
  onUninstallExtension,
  onRunServiceAction,
  onConfigureMcp,
}: {
  target: PluginDetailTarget
  favorites?: { ids: Set<string>; toggle: (entry: PluginMarketplaceCatalogEntry) => void }
  installedExtensions: readonly InstalledExtension[]
  connections: readonly ProjectedMcpConnection[]
  connectionErrors: Readonly<Record<string, { kind?: string; message: string }>>
  isServerBusy: (serverId: string) => boolean
  installingCatalogId: string | null
  onClose: () => void
  onInstallCatalog: (entry: PluginMarketplaceCatalogEntry) => void | Promise<void>
  installScopeControl?: React.ReactNode
  onToggleExtension: (extension: InstalledExtension) => void | Promise<void>
  onUpdateSetting: (extensionId: string, settingId: string, value: ExtensionSettingValue) => void | Promise<void>
  onSetHookTrust: (input: ExtensionHookTrustRequest) => Promise<void>
  onCheckRemoteUpdate: (extension: InstalledExtension) => void | Promise<void>
  onApplyRemoteUpdate?: (extension: InstalledExtension, localChanges?: ExtensionLocalChangeResolution) => void | Promise<void>
  onSetUpdatePreferences?: (
    extensionId: string,
    prefs: Readonly<{ updatePolicy?: ExtensionUpdatePolicy; devAutoReload?: boolean }>,
  ) => void | Promise<void>
  remoteUpdateCheck?: ExtensionRemoteUpdateCheckResult | null
  onUnlockAndUpdate: (extension: InstalledExtension, recheck: boolean) => void | Promise<void>
  updatePhase?: ExtensionRemoteUpdatePhase
  updateError?: { message: string; conflict: boolean }
  onDismissRemoteUpdateCheck?: () => void
  onUpdateLocalFromPicker: (extensionId: string) => void | Promise<void>
  onAssociateSource: (extensionId: string) => void | Promise<void>
  onOpenSourceDirectory: (extensionId: string) => void | Promise<void>
  onUninstallExtension: (extension: InstalledExtension, keepData?: boolean) => Promise<boolean>
  onRunServiceAction: (request: ServiceConfigurationRequest) => Promise<unknown>
  onConfigureMcp: (serverId: string) => void
}) {
  const uiText = useAgentToolsText()
  const { t, locale } = useI18n()
  const navigate = useNavigate()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const tabIdPrefix = useId()
  const tabListRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Partial<Record<DetailTabId, HTMLButtonElement | null>>>({})
  useNativeSurfaceOverlay(true)

  const [activeTab, setActiveTab] = useState<DetailTabId>(() => target.initialTab ?? 'overview')
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false)
  const [copyResult, setCopyResult] = useState<'copied' | 'failed' | null>(null)
  const [openMcpMenu, setOpenMcpMenu] = useState<{ id: string; focusFirst: boolean } | null>(null)
  const [collapsedMcpIds, setCollapsedMcpIds] = useState<ReadonlySet<string>>(() => new Set())
  const [inlineDrafts, setInlineDrafts] = useState<Record<string, string>>({})
  const [confirmUninstall, setConfirmUninstall] = useState<{ hasData: boolean } | null>(null)
  const [uninstalling, setUninstalling] = useState(false)
  const [checkingUninstall, setCheckingUninstall] = useState(false)
  const [headlessSetup, setHeadlessSetup] = useState<HeadlessBrowserSetup | null>(null)
  const [headlessDraft, setHeadlessDraft] = useState<HeadlessBrowserSettings>({
    schemaVersion: 1,
    browser: 'msedge',
    retainSession: true,
  })
  const [headlessEnabled, setHeadlessEnabled] = useState(true)
  const [headlessSaving, setHeadlessSaving] = useState(false)
  const [headlessMessage, setHeadlessMessage] = useState<string | null>(null)

  const catalogEntry =
    target.kind === 'catalog'
      ? target.entry
      : target.catalogEntry

  const extension =
    target.kind === 'extension'
      ? installedExtensions.find(item => item.id === target.extensionId)
      : target.kind === 'catalog'
        ? findInstalledForCatalogEntry(target.entry, installedExtensions)
        : undefined

  const standaloneMcp =
    target.kind === 'standalone-mcp'
      ? connections.find(item => item.configurationId === target.serverId || item.serverId === target.serverId)
      : target.kind === 'catalog' && target.entry.source.kind === 'mcp-http'
        ? findConnectionForCatalogEntry(target.entry, connections)
        : undefined

  const visibleSkills = useMemo(() => extension?.contributes.skills?.filter(skill =>
    !extension.contributes.capabilityManagement?.some(rule => rule.kind === 'skill' && rule.id === skill.id && rule.presentation === 'plugin')), [extension])
  const ownedConnections = useMemo(() => {
    const direct = extension ? connections.filter(item => item.installationId === extension.id).map(conn => {
      const rule = extension.contributes.capabilityManagement?.find(r => r.kind === 'mcp' && r.id === conn.extensionServerId)
      return rule && (rule.presentation === 'plugin' || rule.presentation === 'summary') ? { ...conn, tools: [] } : conn
    }) : []
    const companions = findCompanionConnectionsForCatalogEntry(catalogEntry, connections)
    if (companions.length === 0) return direct
    const seen = new Set(direct.map(item => item.configurationId))
    return [...direct, ...companions.filter(item => !seen.has(item.configurationId))]
  }, [catalogEntry, connections, extension])

  const liveConnections = useMemo(
    () => (standaloneMcp ? [standaloneMcp] : ownedConnections),
    [ownedConnections, standaloneMcp],
  )

  const catalogRequiresAuth = catalogEntry?.authMode === 'oauth' || catalogEntry?.authMode === 'api-key'

  const accountConnections = useMemo(
    () =>
      liveConnections.filter(conn => {
        if (conn.transport === 'stdio') return false
        return (
          conn.configuration.type === 'oauth'
          || conn.configuration.type === 'header'
          || conn.authentication.state !== 'none'
          || conn.availability?.state === 'needs_auth'
          || catalogRequiresAuth
        )
      }),
    [catalogRequiresAuth, liveConnections],
  )

  const pendingAuthConnection = useMemo(
    () => liveConnections.find(conn => isConnectionPendingAuth(conn) || isConnectionAuthInProgress(conn)),
    [liveConnections],
  )

  const settings = extension?.contributes.settings ?? []
  const hasAccounts = Boolean(accountConnections.length > 0 || catalogRequiresAuth)
  const hasSkills = Boolean(
    (extension?.contributes.skills?.length ? visibleSkills?.length : extension?.bundledCapabilities.skills)
      || extension?.contributes.skillSlots?.length
      || catalogEntry?.capabilities.includes('Skill'),
  )
  const hasMcp = Boolean(
    standaloneMcp
      || ownedConnections.length > 0
      || extension?.bundledCapabilities.mcp
      || catalogEntry?.capabilities.includes('MCP'),
  )
  const hasSettings = Boolean(extension && (settings.length > 0 || headlessSetup))
  const hasHooks = Boolean(extension?.contributes.hooks?.length)
  const declaredDocs = extension?.contributes.docs ?? []
  const [readmeDoc, setReadmeDoc] = useState<{ title: string; content: string; path: string } | null>(null)

  useEffect(() => {
    setReadmeDoc(null)
    if (!extension || typeof window.workbench?.extensionsReadDoc !== 'function') return
    let cancelled = false
    void window.workbench.extensionsReadDoc({ extensionId: extension.id, locale }).then(result => {
      if (!cancelled && result.ok) {
        setReadmeDoc(result.value)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [extension?.id, extension?.generation, locale])

  const hasDocs = Boolean(readmeDoc || declaredDocs.length > 0)

  const availableTabs = useMemo((): readonly { id: DetailTabId; label: string }[] => {
    if (standaloneMcp && !catalogEntry) {
      const list: { id: DetailTabId; label: string }[] = [{ id: 'overview', label: uiText('概览') }]
      if (hasAccounts) list.push({ id: 'accounts', label: uiText('账号') })
      list.push({ id: 'mcp', label: 'MCP' })
      return list
    }
    const list: { id: DetailTabId; label: string }[] = [{ id: 'overview', label: uiText('概览') }]
    if (hasDocs) list.push({ id: 'docs', label: uiText('说明文档') })
    if (hasAccounts) list.push({ id: 'accounts', label: uiText('账号') })
    if (hasSkills) list.push({ id: 'skills', label: uiText('技能') })
    if (hasMcp) list.push({ id: 'mcp', label: 'MCP' })
    if (hasSettings) list.push({ id: 'settings', label: uiText('设置') })
    if (hasHooks) list.push({ id: 'hooks', label: t('prototype.extensionHooks.hooks') })
    list.push({ id: 'permissions', label: uiText('权限与来源') })
    return list
  }, [catalogEntry, hasAccounts, hasDocs, hasMcp, hasSettings, hasSkills, hasHooks, standaloneMcp, uiText, t])

  const targetKey =
    target.kind === 'catalog'
      ? `catalog:${target.entry.id}`
      : target.kind === 'extension'
        ? `extension:${target.extensionId}`
        : `standalone-mcp:${target.serverId}`
  const requestedInitialTab = target.initialTab
  useEffect(() => {
    setActiveTab(requestedInitialTab ?? 'overview')
    setActionsMenuOpen(false)
    setOpenMcpMenu(null)
    setCollapsedMcpIds(new Set())
    setInlineDrafts({})
    setConfirmUninstall(null)
    setHeadlessMessage(null)
  }, [targetKey])

  useEffect(() => {
    if (requestedInitialTab) {
      setActiveTab(requestedInitialTab)
    }
  }, [requestedInitialTab])

  useEffect(() => {
    if (!availableTabs.some(tab => tab.id === activeTab)) {
      setActiveTab('overview')
    }
  }, [activeTab, availableTabs])

  useNativeDialog(dialogRef, { onDismiss: onClose })

  useEffect(() => {
    if (!extension || typeof window.workbench?.getHeadlessBrowserSetup !== 'function') {
      setHeadlessSetup(null)
      return
    }
    let disposed = false
    void window.workbench
      .getHeadlessBrowserSetup()
      .then(setup => {
        if (disposed) return
        if (setup?.pluginId === extension.id) {
          setHeadlessSetup(setup)
          setHeadlessDraft(setup.settings ?? { schemaVersion: 1, browser: 'msedge', retainSession: true })
          const configured = setup.configured ?? setup.installed ?? false
          setHeadlessEnabled(configured ? setup.configuredEnabled ?? setup.enabled ?? false : true)
        } else {
          setHeadlessSetup(null)
        }
      })
      .catch(() => {
        if (!disposed) setHeadlessSetup(null)
      })
    return () => {
      disposed = true
    }
  }, [extension])

  const inspectedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const inspectTargets = standaloneMcp ? [standaloneMcp] : ownedConnections
    for (const conn of inspectTargets) {
      if (
        conn.enabled
        && conn.transport === 'http'
        && conn.tools === undefined
        && !isConnectionPendingAuth(conn)
        && !isConnectionAuthInProgress(conn)
        && !isServerBusy(conn.serverId)
        && !inspectedRef.current.has(conn.configurationId)
      ) {
        inspectedRef.current.add(conn.configurationId)
        void onRunServiceAction({ action: 'inspect', serverId: conn.serverId })
      }
    }
  }, [isServerBusy, onRunServiceAction, ownedConnections, standaloneMcp])

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current
    if (dialog?.open && typeof dialog.close === 'function') {
      try {
        dialog.close()
        return
      } catch {
        dialog.removeAttribute('open')
      }
    }
    onClose()
  }, [onClose])

  const selectTab = useCallback((nextId: DetailTabId, focus = false) => {
    setActiveTab(nextId)
    const button = tabRefs.current[nextId]
    if (button && focus) {
      button.focus({ preventScroll: true })
      revealElementWithinScroller(tabListRef.current, button, 'x')
    }
  }, [])

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const total = availableTabs.length
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? total - 1
          : (currentIndex + (event.key === 'ArrowLeft' ? -1 : 1) + total) % total
    const nextTab = availableTabs[nextIndex]
    if (nextTab) selectTab(nextTab.id, true)
  }

  useEffect(() => { if (!actionsMenuOpen) setCopyResult(null) }, [actionsMenuOpen, catalogEntry?.id])
  const reportLinks = catalogEntry && pluginReportLinks(catalogEntry, extension?.version, extension?.pluginOrigin?.resolvedRevision)
  const reportOptions = reportLinks && (
    <>
      {catalogEntry && favorites && (
        <button type="button" role="menuitem" className="hbs-plugins-menu-item"
          onClick={() => { favorites.toggle(catalogEntry); setActionsMenuOpen(false) }}>
          {uiText(favorites.ids.has(catalogEntry.id) ? '取消收藏' : '收藏')}
        </button>
      )}
      {catalogEntry?.repositoryUrl && (
        <a role="menuitem" className="hbs-plugins-menu-item" target="_blank" rel="noopener noreferrer"
          href={catalogEntry.repositoryUrl} onClick={() => setActionsMenuOpen(false)}>{uiText('仓库')}</a>
      )}
      {reportLinks.feedback && (
        <a role="menuitem" className="hbs-plugins-menu-item" target="_blank" rel="noopener noreferrer"
          href={reportLinks.feedback} onClick={() => setActionsMenuOpen(false)}>{uiText('反馈使用问题')}</a>
      )}
      <button type="button" role="menuitem" className="hbs-plugins-menu-item" onClick={async () => {
        try {
          await navigator.clipboard.writeText(reportLinks.link)
          setCopyResult('copied')
        } catch { setCopyResult('failed') }
      }}>
        <span aria-live="polite">{uiText(copyResult === 'copied' ? '已复制插件链接' : copyResult === 'failed' ? '复制失败，请重试' : '复制插件链接')}</span>
      </button>
      <a role="menuitem" className="hbs-plugins-menu-item" target="_blank" rel="noopener noreferrer"
        href={reportLinks.report} onClick={() => setActionsMenuOpen(false)}>{uiText('举报插件（公开）')}</a>
      <a role="menuitem" className="hbs-plugins-menu-item" target="_blank" rel="noopener noreferrer"
        href={reportLinks.security} onClick={() => setActionsMenuOpen(false)}>{uiText('私密报告安全问题')}</a>
    </>
  )
  const displayName = standaloneMcp?.name ?? extension?.name ?? catalogEntry?.name ?? uiText('插件详情')
  const breadcrumbSlug = catalogEntry?.id ?? standaloneMcp?.name ?? extension?.packageId ?? displayName
  const leadSummary =
    catalogEntry?.summary
    ?? (standaloneMcp
      ? standaloneMcp.transport === 'stdio'
        ? t('tools.localMcp')
        : standaloneMcp.url
      : extension?.description ?? '')
  const fullDescription = extension?.description || catalogEntry?.description || catalogEntry?.summary || ''
  const directMcpSource =
    catalogEntry && (catalogEntry.source.kind === 'mcp-http' || catalogEntry.source.kind === 'mcp-stdio')
      ? catalogEntry.source
      : undefined
  const packageSource = extension
    ? (extension.pluginOrigin ?? extension.skillOrigin)?.source
    : !directMcpSource
      ? catalogEntry?.source
      : undefined
  const remoteSource =
    packageSource && (packageSource.kind === 'github' || packageSource.kind === 'https')
      ? packageSource
      : undefined
  const hasLocalSourceDir = Boolean(
    extension
    && !directMcpSource
    && !extension.bundledPackage
    && !remoteSource
    && (extension.pluginOrigin?.source.kind === 'local'
      ? Boolean(extension.pluginOrigin.source.path)
      : extension.source === 'local' && Boolean(extension.sourceDirectory)),
  )
  const checkingRemoteUpdate = !!updatePhase
  const checkLabel = updatePhase === 'checking' ? uiText('正在检查…') : uiText('检查更新')
  const activeRemoteUpdateCheck =
    extension && remoteUpdateCheck && remoteUpdateCheck.extensionId === extension.id
      && remoteUpdateCheck.currentVersion === extension.version
      && (!remoteUpdateCheck.currentDigest || !extension.contentDigest || remoteUpdateCheck.currentDigest === extension.contentDigest)
      ? remoteUpdateCheck
      : null
  const isInstallingThis = Boolean(catalogEntry && installingCatalogId === catalogEntry.id)
  const categoryShelf = catalogEntry
    ? PLUGIN_MARKETPLACE_SHELVES.find(shelf => shelf.id === catalogEntry.category)
    : undefined
  const mcpServerVersion = useMemo(() => {
    for (const conn of liveConnections) {
      const version = normalizeVersionText(conn.serverInfo?.version)
      if (version) return version
    }
    return undefined
  }, [liveConnections])
  const isLegacyCatalogStdioWrapperVersion = Boolean(
    directMcpSource?.kind === 'mcp-stdio'
    && extension?.source === 'local'
    && normalizeVersionText(extension.version) === '1.0.0',
  )
  const packageVersion = isLegacyCatalogStdioWrapperVersion
    ? undefined
    : normalizeVersionText(extension?.version)
  const displayVersion = directMcpSource
    ? (mcpServerVersion ?? packageVersion)
    : (packageVersion ?? mcpServerVersion)
  const resolvedRevision = extension
    ? (extension.pluginOrigin ?? extension.skillOrigin)?.resolvedRevision
    : undefined
  const shortRevision = formatShortRevision(resolvedRevision)

  const discoveredTools = useMemo(() => liveConnections.flatMap(conn => conn.tools ?? []), [liveConnections])

  const includedRows = useMemo((): readonly {
    label: string
    detail: string
    actionLabel?: string
    onAction?: () => void
  }[] => {
    const rows: { label: string; detail: string; actionLabel?: string; onAction?: () => void }[] = []
    if (extension) {
      const management = new Set(extension.contributes.capabilityManagement?.map(rule => rule.settingsApp).filter(Boolean))
      for (const target of extension.contributes.apps.filter(app => management.has(app.id))) {
        rows.push({ label: uiText('功能设置'), detail: target.title, ...(extension.enabled && {
          actionLabel: uiText('在插件中管理'), onAction: () => { requestClose(); navigate(extensionAppPath(extension.id, target.id)) },
        }) })
      }
      if (extension.contributes.apps.length > 0 && !management.has(extension.contributes.apps[0]?.id)) {
        rows.push({
          label: t('tools.extensionKind.app'),
          detail: extension.contributes.apps.map(app => app.title).join(' · '),
          actionLabel: uiText('打开 ›'),
          onAction: () => {
            const firstApp = extension.contributes.apps[0]!
            requestClose()
            navigate(extensionAppPath(extension.id, firstApp.id))
          },
        })
      }
      if (extension.bundledCapabilities.mcp || ownedConnections.length > 0) {
        rows.push({
          label: uiText('MCP 服务'),
          detail:
            ownedConnections.length > 0
              ? ownedConnections.map(conn => conn.name).join(' · ')
              : uiText('包内托管 MCP 服务'),
        })
      }
      if (visibleSkills?.length || !extension.contributes.skills?.length && extension.bundledCapabilities.skills) {
        rows.push({
          label: uiText('技能'),
          detail: visibleSkills?.map(item => item.displayName ?? item.id).join(' · ') || uiText('包内自动挂载的技能集'),
        })
      }
      if (extension.contributes.tools?.length) {
        rows.push({
          label: uiText('工具'),
          detail: extension.contributes.tools
            .filter(tool => !extension.contributes.capabilityManagement?.some(r => r.kind === 'tool' && r.id === tool.id && r.presentation === 'plugin'))
            .map(tool =>
              tool.capability === 'browserPresentationV1'
                ? 'present_browser'
                : tool.capability === 'browserAutomationV1'
                  ? 'browser'
                  : tool.id,
            )
            .join(' · '),
        })
      }
      if (extension.contributes.actions.length > 0) {
        rows.push({
          label: uiText('界面入口'),
          detail: extension.contributes.actions.map(item => item.label).join(' · '),
        })
      }
      const { slashCommands, agents, widgets, providerAdapters, hooks } = extension.contributes
      if (slashCommands?.length) rows.push({ label: t('prototype.ui.slashCommands'), detail: slashCommands.map(item => `/${extension.packageId}:${item.id}`).join(' · ') })
      if (agents?.length) rows.push({ label: t('prototype.ui.subagents'), detail: agents.map(item => item.name).join(' · ') })
      if (widgets?.length) rows.push({ label: t('prototype.extensionHooks.widgets'), detail: widgets.map(item => item.label).join(' · ') })
      if (providerAdapters?.length) rows.push({ label: t('prototype.extensionHooks.adapters'), detail: providerAdapters.map(item => item.label).join(' · ') })
      if (hooks?.length) rows.push({ label: t('prototype.extensionHooks.hooks'), detail: hooks.map(hook => hook.name).join(' · '),
        actionLabel: t('prototype.extensionHooks.viewHooks'), onAction: () => selectTab('hooks') })
      if (extension.contributes.themes.length > 0) {
        rows.push({
          label: uiText('主题'),
          detail: extension.contributes.themes.map(item => item.label).join(' · '),
        })
      }
      if (extension.contributes.languagePacks?.length) {
        rows.push({
          label: uiText('语言包'),
          detail: extension.contributes.languagePacks.map(item => `${item.label} (${item.id})`).join(' · '),
        })
      }
      if (extension.contributes.styles?.length) {
        rows.push({
          label: uiText('样式表'),
          detail: extension.contributes.styles.map(item => item.label ?? item.id).join(' · '),
        })
      }
      if (extension.contributes.skillSlots?.length) {
        rows.push({
          label: uiText('快捷入口'),
          detail: extension.contributes.skillSlots.map(item => item.name).join(' · '),
          actionLabel: uiText('管理快捷入口'),
          onAction: () => {
            requestMethodSkillFocus('manage', undefined, {
              slotIds: extension.contributes.skillSlots!.map(slot => slot.id),
            })
            requestClose()
            navigate('/agent?section=method')
          },
        })
      }
    }
    if (rows.length === 0 && catalogEntry?.includedItems?.length) {
      return catalogEntry.includedItems.map(item => ({
        label: uiText(item.label),
        detail: uiText(item.detail),
      }))
    }
    if (rows.length === 0 && catalogEntry) {
      return catalogEntry.capabilities.map(cap => ({
        label: uiText(cap),
        detail: uiText('安装后按所选范围挂载 MCP 服务'),
      }))
    }
    return rows
  }, [catalogEntry, extension, navigate, ownedConnections, requestClose, selectTab, t, uiText, visibleSkills])

  const appPerms = useMemo(
    () =>
      extension
        ? extension.contributes.apps.flatMap(app =>
            [...(app.requirements ?? []), ...(app.serviceRequirements ?? []), ...(app.fileLeaseRequirement ? [app.fileLeaseRequirement] : [])].map(requirement => {
              const capabilityName = uiText(
                {
                  browserV1: '浏览器与预览服务',
                  terminalV1: requirement.access === 'read-write' ? '终端操作（可运行本机命令）' : '终端输出',
                  commandPickerV1: requirement.access === 'read' ? '宿主命令选择器与受限快捷目录' : '宿主命令选择器',
                  modelPickerV1: requirement.access === 'read' ? '受限模型目录与宿主选择器' : '宿主模型选择与局部偏好',
                  predictionV1: '插件输入预测',
                  modalityV1: '插件语音与图像',
                  pluginServiceV1: '插件服务与私有媒体',
                  surfaceSlotsV1: '可组合视图',
                  agentRuntimeV1: '隔离的后台智能体',
                  runtimePreviewV1: '运行预览与交互',
                  viewportSnapshotV1: '视口截图',
                  assistantHubV1: '个人助理',
                  gitReviewV1: 'Git 变更',
                  documentsV1: '文档',
                  mediaPreviewV1: '多媒体预览与图片标注',
                  shellCustomizationV1: '界面样式与外壳方位',
                  conversationDraftsV1: '引用到会话',
                  uiEnvironmentV1: '界面环境',
                  uiInteractionsV1: '确认与通知',
                  workbenchV1: '自身工作面',
                  workspaceSlotsV1: '工作区显示通道',
                  contextPolicyV1: '会话上下文（实验）',
                  fileLeasesV1: '受控本地文件租约',
                  connectionsV1: '应用与账号连接',
                  actionProposalsV1: '待确认动作提案',
                  businessCapabilitiesV1: '共享能力',
                  backgroundTasksV1: '托管后台任务',
                  automationsV1: '后台自动化与巡检',
                }[requirement.capability],
              )
              const accessName = uiText(
                requirement.access === 'read'
                  ? '只读'
                  : requirement.access === 'read-write'
                    ? '读写'
                    : requirement.access === 'self'
                      ? '自身视图'
                      : requirement.access === 'request' ? '请求' : '添加引用',
              )
              const scopeSuffix =
                'scope' in requirement && requirement.scope === 'workbench'
                  ? ` · ${uiText(requirement.capability === 'browserV1' ? '全部用户标签页' : '全部用户终端')}`
                  : requirement.capability === 'connectionsV1' && 'providers' in requirement && Array.isArray(requirement.providers) && requirement.providers.length > 0
                    ? ` · ${requirement.providers.join(', ')}`
                    : ''
              return {
                title: extension.contributes.apps.length > 1 ? `${app.title} · ${capabilityName}` : capabilityName,
                value: `${accessName}${scopeSuffix}`,
              }
            }),
          )
        : [],
    [extension, uiText],
  )

  const beginUninstallPrompt = async () => {
    if (!extension || checkingUninstall || uninstalling || checkingRemoteUpdate) return
    setActionsMenuOpen(false)
    setCheckingUninstall(true)
    try {
      const snapshot = await window.workbench.extensionsList()
      const latest = snapshot.ok ? snapshot.value.extensions.find(entry => entry.id === extension.id) : extension
      setConfirmUninstall({ hasData: Boolean(latest?.hasData) })
    } catch {
      setConfirmUninstall({ hasData: Boolean(extension.hasData) })
    } finally {
      setCheckingUninstall(false)
    }
  }

  const confirmRemove = async (keepData?: boolean) => {
    if (!extension || uninstalling) return
    setUninstalling(true)
    try {
      const removed = await onUninstallExtension(extension, keepData)
      if (removed) {
        setConfirmUninstall(null)
        requestClose()
      }
    } finally {
      setUninstalling(false)
    }
  }

  const handleTryPrompt = (promptText: string) => {
    insertIntoComposer(promptText)
    requestClose()
    navigate('/')
  }

  const renderAccountCard = (conn: ProjectedMcpConnection, totalCount: number) => {
    const serviceName = formatAccountServiceName(conn.name)
    const domain = extractConnectionDomain(conn.url)
    const authState = conn.authentication.state
    const isHeaderAuth =
      conn.configuration.type === 'header'
      || (conn.configuration.type === 'none' && catalogEntry?.authMode === 'api-key')
    const kindLabel = isHeaderAuth ? 'API KEY' : 'OAUTH'
    const isAuthorizing = authState === 'authorizing'
    const isAuthenticated = authState === 'authenticated'
    const isConfigured = authState === 'configured'
    const busy = isServerBusy(conn.serverId)
    const failure = conn.sourceIds.map(id => connectionErrors[id]).find(Boolean)
    const rawIssueText = failure?.message ?? conn.authentication.error
    const issueText = isRedundantPendingAuthCode(rawIssueText, authState) ? undefined : rawIssueText

    const statusBadge: { label: string; className: string } =
      isAuthenticated
        ? { label: uiText('已连接'), className: 'hbs-plugin-account-status hbs-plugin-account-status-ok' }
        : isConfigured
          ? { label: uiText('已配置'), className: 'hbs-plugin-account-status hbs-plugin-account-status-ok' }
          : isAuthorizing
            ? { label: uiText('正在浏览器登录…'), className: 'hbs-plugin-account-status hbs-plugin-account-status-accent' }
            : authState === 'insufficient_scope'
              ? { label: uiText('需要补充权限'), className: 'hbs-plugin-account-status hbs-plugin-account-status-warn' }
              : authState === 'needs_client_configuration'
                ? { label: uiText('需要客户端配置'), className: 'hbs-plugin-account-status hbs-plugin-account-status-warn' }
                : authState === 'failed'
                  ? { label: uiText('认证未完成'), className: 'hbs-plugin-account-status hbs-plugin-account-status-warn' }
                  : authState === 'cancelled'
                    ? { label: uiText('已取消登录'), className: 'hbs-plugin-account-status' }
                    : {
                        label: uiText(isHeaderAuth ? '需要密钥' : '需要登录'),
                        className: 'hbs-plugin-account-status hbs-plugin-account-status-warn',
                      }

    const actionAria = (label: string) => (totalCount > 1 ? `${label} ${serviceName}` : undefined)

    return (
      <li key={conn.configurationId} className="hbs-plugin-account-card">
        <div className="hbs-plugin-account-row">
          <div className="hbs-plugin-account-info">
            <div className="hbs-plugin-account-head">
              <span className="hbs-plugin-account-name">{serviceName}</span>
              <span className="hbs-plugin-account-kind">{kindLabel}</span>
              <span className={statusBadge.className}>{statusBadge.label}</span>
              {!conn.enabled && <span className="hbs-plugin-account-status">{uiText('已停用')}</span>}
            </div>
            <p className="hbs-plugin-account-meta">
              {uiText('用于：{{target}}', { target: `${serviceName} (MCP)` })}
            </p>
            {domain && (
              <p className="hbs-plugin-account-meta">
                {uiText('域名：{{domains}}', { domains: domain })}
              </p>
            )}
          </div>

          <div className="hbs-plugin-account-actions">
            {!conn.enabled ? (
              <>
                <button
                  type="button"
                  className="hbs-plugin-btn hbs-plugin-btn-primary hbs-plugin-account-btn"
                  disabled={busy}
                  aria-label={actionAria(uiText('启用服务'))}
                  onClick={() => {
                    void onRunServiceAction({
                      action: 'mcp',
                      serverId: conn.serverId,
                      enabled: true,
                    })
                  }}
                >
                  {uiText('启用服务')}
                </button>
                {(isAuthenticated || isConfigured) && (
                  <button
                    type="button"
                    className="hbs-plugin-btn hbs-plugin-account-btn"
                    disabled={busy}
                    aria-label={actionAria(uiText(isHeaderAuth ? '清除密钥' : '退出登录'))}
                    onClick={() => {
                      void onRunServiceAction({ action: 'logout', serverId: conn.serverId })
                    }}
                  >
                    {uiText(isHeaderAuth ? '清除密钥' : '退出登录')}
                  </button>
                )}
              </>
            ) : isHeaderAuth ? (
              isConfigured ? (
                <>
                  <button
                    type="button"
                    className="hbs-plugin-btn hbs-plugin-account-btn"
                    disabled={busy}
                    aria-label={actionAria(uiText('更新密钥'))}
                    onClick={() => {
                      void onRunServiceAction({
                        action: 'credential',
                        target: { kind: 'mcp-header', serverId: conn.serverId },
                      })
                    }}
                  >
                    {uiText('更新密钥')}
                  </button>
                  <button
                    type="button"
                    className="hbs-plugin-btn hbs-plugin-account-btn"
                    disabled={busy}
                    aria-label={actionAria(uiText('清除密钥'))}
                    onClick={() => {
                      void onRunServiceAction({ action: 'logout', serverId: conn.serverId })
                    }}
                  >
                    {uiText('清除密钥')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="hbs-plugin-btn hbs-plugin-btn-primary hbs-plugin-account-btn"
                  disabled={busy}
                  aria-label={actionAria(uiText('填写密钥'))}
                  onClick={() => {
                    void onRunServiceAction({
                      action: 'credential',
                      target: { kind: 'mcp-header', serverId: conn.serverId },
                    })
                  }}
                >
                  {uiText('填写密钥')}
                </button>
              )
            ) : isAuthenticated ? (
              <button
                type="button"
                className="hbs-plugin-btn hbs-plugin-account-btn"
                disabled={busy}
                aria-label={actionAria(uiText('退出登录'))}
                onClick={() => {
                  void onRunServiceAction({ action: 'logout', serverId: conn.serverId })
                }}
              >
                {uiText('退出登录')}
              </button>
            ) : isAuthorizing ? (
              <button
                type="button"
                className="hbs-plugin-btn hbs-plugin-account-btn"
                disabled={!conn.authentication.operationId}
                aria-label={actionAria(uiText('取消登录'))}
                onClick={() => {
                  if (!conn.authentication.operationId) return
                  void onRunServiceAction({
                    action: 'cancel_auth',
                    serverId: conn.serverId,
                    operationId: conn.authentication.operationId,
                  })
                }}
              >
                {uiText('取消登录')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="hbs-plugin-btn hbs-plugin-btn-primary hbs-plugin-account-btn"
                  disabled={busy}
                  aria-label={actionAria(uiText(authState === 'insufficient_scope' ? '重新授权' : '登录'))}
                  onClick={() => {
                    void onRunServiceAction({ action: 'authenticate', serverId: conn.serverId })
                  }}
                >
                  {uiText(authState === 'insufficient_scope' ? '重新授权' : '登录')}
                </button>
                {authState === 'needs_client_configuration' && (
                  <button
                    type="button"
                    className="hbs-plugin-btn hbs-plugin-account-btn"
                    onClick={() => onConfigureMcp(conn.configurationId)}
                  >
                    {uiText('客户端配置…')}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {isAuthorizing && (
          <p className="hbs-plugin-account-hint" role="status">
            {uiText('请在系统浏览器中完成登录授权，完成后此页面将自动更新。')}
          </p>
        )}

        {!conn.enabled && (
          <p className="hbs-plugin-account-hint">
            {uiText('该 MCP 服务当前已停用，启用后可发起登录。')}
          </p>
        )}

        {isHeaderAuth && catalogEntry?.credentialSetup && (
          <div className="hbs-plugin-account-links">
            <a
              className="hbs-plugin-ext-link"
              href={catalogEntry.credentialSetup.url}
              target="_blank"
              rel="noopener noreferrer"
              title={catalogEntry.credentialSetup.hint ? uiText(catalogEntry.credentialSetup.hint) : undefined}
              style={{ fontSize: 12.5 }}
            >
              <span>{uiText(catalogEntry.credentialSetup.label)}</span>
              <span aria-hidden="true">↗</span>
            </a>
            {!isConfigured && catalogEntry.credentialSetup.hint && (
              <span className="hbs-plugin-account-hint">{uiText(catalogEntry.credentialSetup.hint)}</span>
            )}
          </div>
        )}

        {issueText && (
          <div className="hbs-plugin-account-error" role="alert">
            {issueText}
          </div>
        )}
      </li>
    )
  }

  const handleMcpMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      setActionsMenuOpen(false)
      setOpenMcpMenu(null)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')]
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : current < 0
            ? 0
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    items[nextIndex]?.focus({ preventScroll: true })
  }

  const renderMcpConnectionCard = (conn: ProjectedMcpConnection) => {
    const serviceName = formatAccountServiceName(conn.name)
    const failure = conn.sourceIds.map(id => connectionErrors[id]).find(Boolean)
    const unsupported = failure
      ? failure.kind === 'unsupported-version'
      : conn.availability?.reasonCodes.includes('unsupported-version')
    const authState = conn.authentication.state
    const isHeaderAuth =
      conn.configuration.type === 'header'
      || (conn.configuration.type === 'none' && catalogEntry?.authMode === 'api-key')
    const rawIssueText = unsupported
      ? t('tools.protocolMismatchDescription', { version: MCP_PROTOCOL_VERSION })
      : failure?.message ?? conn.authentication.error ?? conn.inspectionError
    const issueText = isRedundantPendingAuthCode(rawIssueText, authState) ? undefined : rawIssueText
    const isAccountConn = accountConnections.some(item => item.configurationId === conn.configurationId)
    const busy = isServerBusy(conn.serverId)
    const pendingAuth = isConnectionPendingAuth(conn)
    const authorizing = isConnectionAuthInProgress(conn)

    const statusInfo: { dotClass: string; label: string } = !conn.enabled
      ? { dotClass: 'hbs-plugin-mcp-dot', label: uiText('已停用') }
      : unsupported || Boolean(issueText) || authState === 'failed'
        ? {
            dotClass: 'hbs-plugin-mcp-dot hbs-plugin-mcp-dot-error',
            label: uiText(authState === 'failed' ? '认证未完成' : '连接异常'),
          }
        : pendingAuth
          ? {
              dotClass: 'hbs-plugin-mcp-dot hbs-plugin-mcp-dot-warn',
              label: uiText(
                authState === 'needs_auth' && isHeaderAuth
                  ? '需要密钥'
                  : AUTH_STATE_LABELS[authState] ?? authState,
              ),
            }
          : authorizing
            ? {
                dotClass: 'hbs-plugin-mcp-dot hbs-plugin-mcp-dot-accent',
                label: uiText('正在浏览器登录…'),
              }
            : { dotClass: 'hbs-plugin-mcp-dot hbs-plugin-mcp-dot-ok', label: uiText('已连接') }

    const tools = conn.tools
    const serverVersion = normalizeVersionText(conn.serverInfo?.version)
    const hasToolList = Boolean(conn.enabled && tools && tools.length > 0)
    const toolsExpanded = hasToolList && !collapsedMcpIds.has(conn.configurationId)
    const toolsLabel =
      tools && tools.length === 1
        ? uiText('1 个工具已启用')
        : uiText('{{count}} 个工具已启用', { count: tools?.length ?? 0 })

    const menuOpen = openMcpMenu?.id === conn.configurationId
    const menuTriggerId = `${tabIdPrefix}-mcp-menu-${conn.configurationId}`
    const toolsPanelId = `${tabIdPrefix}-mcp-tools-${conn.configurationId}`

    const toggleToolsExpanded = () => {
      setCollapsedMcpIds(prev => {
        const next = new Set(prev)
        if (next.has(conn.configurationId)) {
          next.delete(conn.configurationId)
        } else {
          next.add(conn.configurationId)
        }
        return next
      })
    }

    const expandToolsOnMatch = () => {
      setCollapsedMcpIds(prev => {
        if (!prev.has(conn.configurationId)) return prev
        const next = new Set(prev)
        next.delete(conn.configurationId)
        return next
      })
    }

    const accountsTabLink = (
      <button
        type="button"
        className="hbs-plugin-mcp-link"
        onClick={() => selectTab('accounts')}
      >
        {uiText('账号页')}
      </button>
    )

    return (
      <div key={conn.configurationId} className="hbs-plugin-mcp-card">
        <div className="hbs-plugin-mcp-head">
          <div className="hbs-plugin-mcp-head-main">
            <span className="hbs-plugin-mcp-name">{serviceName}</span>
            {serverVersion && (
              <span className="hbs-plugin-mcp-status-text">{formatVersionBadge(serverVersion)}</span>
            )}
            <span className={statusInfo.dotClass} aria-hidden="true" title={statusInfo.label} />
            <span className="hbs-plugins-sr-only">{statusInfo.label}</span>
            {hasToolList ? (
              <button
                type="button"
                className="hbs-plugin-mcp-tools-toggle"
                aria-expanded={toolsExpanded}
                onClick={toggleToolsExpanded}
              >
                <svg
                  className="hbs-plugin-mcp-chevron"
                  aria-hidden="true"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
                <span>{toolsLabel}</span>
              </button>
            ) : (
              <span className="hbs-plugin-mcp-status-text">
                {!conn.enabled
                  ? uiText('已停用')
                  : pendingAuth || authorizing
                    ? statusInfo.label
                    : busy
                      ? uiText('正在检查工具…')
                      : tools && tools.length === 0
                        ? uiText('暂无可用工具')
                        : conn.transport === 'stdio'
                          ? t('tools.localMcp')
                          : uiText('尚未检测工具')}
              </span>
            )}
          </div>

          <div style={{ position: 'relative' }}>
            <button
              id={menuTriggerId}
              type="button"
              className="hbs-plugin-mcp-kebab"
              aria-label={`${uiText('更多操作')} ${serviceName}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={event => {
                const fromKeyboard = event.detail === 0
                setOpenMcpMenu(prev =>
                  prev?.id === conn.configurationId
                    ? null
                    : { id: conn.configurationId, focusFirst: fromKeyboard },
                )
              }}
              onKeyDown={event => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setOpenMcpMenu({ id: conn.configurationId, focusFirst: true })
                }
              }}
            >
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="5" r="1.6" />
                <circle cx="12" cy="12" r="1.6" />
                <circle cx="12" cy="19" r="1.6" />
              </svg>
            </button>
            {menuOpen && (
              <AnchoredPopup
                align="end"
                side="bottom"
                role="menu"
                aria-labelledby={menuTriggerId}
                initialFocus={openMcpMenu.focusFirst ? 'button[role="menuitem"]:not(:disabled)' : undefined}
                onDismiss={() => setOpenMcpMenu(null)}
                onKeyDown={handleMcpMenuKeyDown}
                style={{
                  width: 184,
                  padding: 5,
                  borderRadius: 11,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--surface-elevated)',
                  boxShadow: 'var(--shadow-pop)',
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="hbs-plugins-menu-item"
                  disabled={busy || !conn.enabled}
                  onClick={() => {
                    setOpenMcpMenu(null)
                    void onRunServiceAction({ action: 'inspect', serverId: conn.serverId })
                  }}
                >
                  {busy ? uiText('检查中…') : uiText('刷新工具')}
                </button>
                {hasAccounts && isAccountConn && (
                  <button
                    type="button"
                    role="menuitem"
                    className="hbs-plugins-menu-item"
                    onClick={() => {
                      setOpenMcpMenu(null)
                      selectTab('accounts')
                    }}
                  >
                    {uiText('管理账号')}
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="hbs-plugins-menu-item"
                  onClick={() => {
                    setOpenMcpMenu(null)
                    onConfigureMcp(conn.configurationId)
                  }}
                >
                  {uiText('连接配置…')}
                </button>
                <hr className="hbs-plugin-menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="hbs-plugins-menu-item"
                  disabled={busy}
                  onClick={() => {
                    setOpenMcpMenu(null)
                    void onRunServiceAction({
                      action: conn.transport === 'stdio' ? 'stdio' : 'mcp',
                      serverId: conn.serverId,
                      enabled: !conn.enabled,
                    })
                  }}
                >
                  {t(conn.enabled ? 'prototype.ui.disableAction' : 'prototype.ui.enableAction')}
                </button>
              </AnchoredPopup>
            )}
          </div>
        </div>

        {hasAccounts && isAccountConn ? (
          !conn.enabled ? (
            <p className="hbs-plugin-mcp-sub">
              {uiText('该服务已停用，可在右侧菜单中重新启用。')}
            </p>
          ) : authorizing ? (
            <p className="hbs-plugin-mcp-sub">
              {uiText('正在浏览器中完成授权，可在')}
              {accountsTabLink}
              {uiText('查看进度或取消。')}
            </p>
          ) : pendingAuth ? (
            <p className="hbs-plugin-mcp-sub">
              {isHeaderAuth ? (
                <>
                  {uiText('请先前往')}
                  {accountsTabLink}
                  {uiText('填写密钥后连接服务。')}
                </>
              ) : (
                <>
                  {uiText('请先在')}
                  {accountsTabLink}
                  {uiText('完成登录后连接服务。')}
                </>
              )}
            </p>
          ) : null
        ) : (
          <p className="hbs-plugin-mcp-sub">
            {conn.transport === 'stdio' ? t('tools.localMcp') : conn.url}
          </p>
        )}

        {issueText && (
          <div className="hbs-plugin-account-error" role="alert">
            {issueText}
          </div>
        )}

        {hasToolList && tools && (
          <DisclosurePanel
            id={toolsPanelId}
            open={toolsExpanded}
            onBeforeMatch={expandToolsOnMatch}
          >
            <McpToolPills tools={tools} />
          </DisclosurePanel>
        )}
      </div>
    )
  }

  return (
    <dialog
      ref={dialogRef}
      className="hbs-plugin-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <div className="hbs-plugin-dialog-topbar">
        <nav className="hbs-plugin-breadcrumb" aria-label={uiText('面包屑导航')}>
          <ol>
            <li>
              <a
                href="#plugins"
                onClick={event => {
                  event.preventDefault()
                  requestClose()
                }}
              >
                {uiText('插件')}
              </a>
            </li>
            <li>
              <a
                href={`#${breadcrumbSlug}`}
                aria-current="page"
                onClick={event => event.preventDefault()}
              >
                {breadcrumbSlug}
              </a>
            </li>
          </ol>
        </nav>

        <button
          type="button"
          className="hbs-plugins-icon-btn"
          onClick={requestClose}
          aria-label={uiText('关闭')}
        >
          ×
        </button>
      </div>

      <div className="hbs-plugin-dialog-body">
        <div className="hbs-plugin-detail-content">
          <header className="hbs-plugin-detail-hero">
            <div className="hbs-plugin-detail-identity">
              <PluginGlyphIcon
                iconUrl={extension?.iconUrl ?? catalogEntry?.iconUrl}
                iconDarkUrl={extension?.iconDarkUrl ?? catalogEntry?.iconDarkUrl}
                glyph={
                  catalogEntry?.iconGlyph
                  ?? (standaloneMcp
                    ? 'mcp'
                    : extension
                      ? resolveExtensionCategoryGlyph(extension, { hasCompanionMcp: ownedConnections.length > 0 })
                      : 'extension')
                }
                accent={catalogEntry?.iconAccent}
                size={42}
              />
              <div className="hbs-plugin-detail-heading">
                <div className="hbs-plugin-detail-title-row">
                  <h1 id={titleId} className="hbs-plugin-detail-title">
                    {displayName}
                  </h1>
                  {extension?.contributes.hostRuntime && (
                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">{uiText('需更新')}</span>
                  )}
                  {extension && !extension.enabled && (
                    <span className="hbs-plugins-badge">{uiText('已停用')}</span>
                  )}
                </div>
                {(catalogEntry?.author || displayVersion || categoryShelf) && (
                  <div className="hbs-plugin-detail-meta">
                    {catalogEntry?.author && <span>{catalogEntry.author}</span>}
                    {categoryShelf && (
                      <span>{uiText(categoryShelf.title)}</span>
                    )}
                    {displayVersion && <span>{formatVersionBadge(displayVersion)}</span>}
                    {!extension && catalogEntry && <span>{uiText(catalogEntry.authBadge)}</span>}
                  </div>
                )}
              </div>
            </div>

            <div className="hbs-plugin-detail-actions">
              {standaloneMcp ? (
                <>
                  {pendingAuthConnection && activeTab !== 'accounts' && (
                    <button
                      type="button"
                      className="hbs-plugins-auth-pill hbs-plugins-auth-pill-hero"
                      onClick={() => selectTab('accounts')}
                    >
                      {uiText(pendingAuthPillLabelKey(pendingAuthConnection, catalogEntry))}
                    </button>
                  )}
                  <button
                    type="button"
                    role="switch"
                    className="hbs-plugins-switch"
                    aria-checked={standaloneMcp.enabled}
                    aria-label={`${standaloneMcp.enabled ? uiText('停用') : uiText('启用')} ${standaloneMcp.name}`}
                    disabled={isServerBusy(standaloneMcp.serverId)}
                    onClick={() => {
                      void onRunServiceAction({
                        action: standaloneMcp.transport === 'stdio' ? 'stdio' : 'mcp',
                        serverId: standaloneMcp.serverId,
                        enabled: !standaloneMcp.enabled,
                      })
                    }}
                  >
                    <span className="hbs-plugins-switch-track">
                      <span className="hbs-plugins-switch-thumb" />
                    </span>
                  </button>
                  {standaloneMcp.removable && (
                    <button
                      type="button"
                      className="hbs-plugin-btn hbs-plugin-btn-danger"
                      onClick={() => {
                        void onRunServiceAction({ action: 'delete', serverId: standaloneMcp.serverId }).then(
                          requestClose,
                        )
                      }}
                    >
                      {uiText('删除连接')}
                    </button>
                  )}
                </>
              ) : extension ? (
                <>
                  {pendingAuthConnection && activeTab !== 'accounts' && (
                    <button
                      type="button"
                      className="hbs-plugins-auth-pill hbs-plugins-auth-pill-hero"
                      onClick={() => selectTab('accounts')}
                    >
                      {uiText(pendingAuthPillLabelKey(pendingAuthConnection, catalogEntry))}
                    </button>
                  )}
                  <span className="hbs-plugin-added-pill">
                    <svg
                      aria-hidden="true"
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                    <span>{uiText('已添加')}</span>
                  </span>
                  <div style={{ position: 'relative' }}>
                    <button
                      type="button"
                      className="hbs-plugins-icon-btn"
                      aria-label={uiText('更多操作')}
                      aria-haspopup="menu"
                      aria-expanded={actionsMenuOpen}
                      onClick={() => setActionsMenuOpen(open => !open)}
                    >
                      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="12" cy="5" r="1.6" />
                        <circle cx="12" cy="12" r="1.6" />
                        <circle cx="12" cy="19" r="1.6" />
                      </svg>
                    </button>
                    {actionsMenuOpen && (
                      <AnchoredPopup
                        align="end"
                        side="bottom"
                        role="menu"
                        initialFocus={'[role="menuitem"]:not(:disabled)'}
                        onKeyDown={handleMcpMenuKeyDown}
                        onDismiss={() => setActionsMenuOpen(false)}
                        style={{
                          width: 192,
                          padding: 5,
                          borderRadius: 11,
                          border: '1px solid var(--border-subtle)',
                          background: 'var(--surface-elevated)',
                          boxShadow: 'var(--shadow-pop)',
                        }}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="hbs-plugins-menu-item"
                          disabled={checkingRemoteUpdate}
                          onClick={() => {
                            setActionsMenuOpen(false)
                            void onToggleExtension(extension)
                          }}
                        >
                          {t(extension.enabled ? 'prototype.ui.disableAction' : 'prototype.ui.enableAction')}
                        </button>
                        {remoteSource ? (
                          <button
                            type="button"
                            role="menuitem"
                            className="hbs-plugins-menu-item"
                            disabled={checkingRemoteUpdate}
                            onClick={() => {
                              setActionsMenuOpen(false)
                              void onCheckRemoteUpdate(extension)
                            }}
                          >
                            {checkLabel}
                          </button>
                        ) : directMcpSource ? null : extension.sourceStatus === 'unbound' ? (
                          <button
                            type="button"
                            role="menuitem"
                            className="hbs-plugins-menu-item"
                            onClick={() => {
                              setActionsMenuOpen(false)
                              void onAssociateSource(extension.id)
                            }}
                          >
                            {uiText('关联来源')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            role="menuitem"
                            className="hbs-plugins-menu-item"
                            onClick={() => {
                              setActionsMenuOpen(false)
                              void onUpdateLocalFromPicker(extension.id)
                            }}
                          >
                            {uiText('更新包')}
                          </button>
                        )}
                        {!directMcpSource && extension.sourceDirectory && (
                          <button
                            type="button"
                            role="menuitem"
                            className="hbs-plugins-menu-item"
                            onClick={() => {
                              setActionsMenuOpen(false)
                              void onOpenSourceDirectory(extension.id)
                            }}
                          >
                            {uiText('打开源码目录')}
                          </button>
                        )}
                        {reportOptions}
                        <hr className="hbs-plugin-menu-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="hbs-plugins-menu-item hbs-plugins-menu-item-danger"
                          disabled={checkingUninstall || checkingRemoteUpdate}
                          onClick={() => {
                            void beginUninstallPrompt()
                          }}
                        >
                          {uiText('卸载')}
                        </button>
                      </AnchoredPopup>
                    )}
                  </div>
                </>
              ) : catalogEntry ? (
                <>
                {catalogEntryHasMcp(catalogEntry) && installScopeControl}
                <button
                  type="button"
                  className="hbs-plugin-btn hbs-plugin-btn-primary hbs-plugin-install-pill"
                  disabled={Boolean(installingCatalogId)}
                  autoFocus
                  onClick={() => {
                    void onInstallCatalog(catalogEntry)
                  }}
                >
                  {isInstallingThis ? uiText('正在安装…') : uiText('+ 添加')}
                </button>
                </>
              ) : null}
              {reportLinks && !extension && (
                <div style={{ position: 'relative' }}>
                  <button type="button" className="hbs-plugins-icon-btn" aria-label={uiText('更多操作')}
                    aria-haspopup="menu" aria-expanded={actionsMenuOpen} onClick={() => setActionsMenuOpen(open => !open)}>
                    <span aria-hidden="true">•••</span>
                  </button>
                  {actionsMenuOpen && (
                    <AnchoredPopup align="end" side="bottom" role="menu" onDismiss={() => setActionsMenuOpen(false)}
                      initialFocus={'[role="menuitem"]'} onKeyDown={handleMcpMenuKeyDown}
                      style={{ width: 200, padding: 5, borderRadius: 11, border: '1px solid var(--border-subtle)',
                        background: 'var(--surface-elevated)', boxShadow: 'var(--shadow-pop)' }}>
                      {reportOptions}
                    </AnchoredPopup>
                  )}
                </div>
              )}
            </div>
          </header>

          {updatePhase && extension && <PluginUpdateProgress phase={updatePhase} />}
          {!updatePhase && updateError && (
            <div role="alert" className="hbs-plugins-banner hbs-plugins-banner-error">
              <span>{updateError.message}</span>
              {updateError.conflict && extension && (
                <button type="button" className="hbs-plugin-btn" onClick={() => void onCheckRemoteUpdate(extension)}>
                  {uiText('检查更新')}
                </button>
              )}
            </div>
          )}

          {!updatePhase && confirmUninstall && extension && (
            <div role="alert" className="hbs-plugin-confirm-bar">
              <span style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                {confirmUninstall.hasData
                  ? uiText('该插件存有设置或本地数据，请选择卸载方式：')
                  : uiText('确认卸载该插件？会话历史与工作区文件将保留。')}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="hbs-plugin-btn"
                  disabled={uninstalling}
                  autoFocus
                  onClick={() => setConfirmUninstall(null)}
                >
                  {uiText('取消')}
                </button>
                {confirmUninstall.hasData ? (
                  <>
                    <button
                      type="button"
                      className="hbs-plugin-btn"
                      disabled={uninstalling}
                      onClick={() => {
                        void confirmRemove(true)
                      }}
                    >
                      {uiText('卸载并保留数据')}
                    </button>
                    <button
                      type="button"
                      className="hbs-plugin-btn hbs-plugin-btn-danger"
                      disabled={uninstalling}
                      onClick={() => {
                        void confirmRemove(false)
                      }}
                    >
                      {uiText('卸载并清除数据')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="hbs-plugin-btn hbs-plugin-btn-danger"
                    disabled={uninstalling}
                    onClick={() => {
                      void confirmRemove(undefined)
                    }}
                  >
                    {uiText('确认卸载')}
                  </button>
                )}
              </div>
            </div>
          )}

          {!updatePhase && activeRemoteUpdateCheck && extension && (
            <div
              role="region"
              aria-label={uiText('远程更新检查结果')}
              className="hbs-plugin-confirm-bar"
              style={
                activeRemoteUpdateCheck.localModified || activeRemoteUpdateCheck.hostIncompatible || activeRemoteUpdateCheck.breaking
                  ? undefined
                  : {
                      borderColor: 'color-mix(in srgb, var(--accent) 32%, var(--border-subtle))',
                      background: 'color-mix(in srgb, var(--accent) 6%, var(--surface-1))',
                    }
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text-primary)' }}>
                  {activeRemoteUpdateCheck.status === 'pinned'
                    ? uiText('已锁定在 v{{current}}（远程最新 v{{latest}}）', {
                        current: activeRemoteUpdateCheck.currentVersion,
                        latest: activeRemoteUpdateCheck.latestVersion,
                      })
                    : activeRemoteUpdateCheck.currentVersion !== activeRemoteUpdateCheck.latestVersion
                      ? uiText('发现新版本 v{{current}} → v{{latest}}', {
                          current: activeRemoteUpdateCheck.currentVersion,
                          latest: activeRemoteUpdateCheck.latestVersion,
                        })
                      : uiText('发现远程更新（当前 v{{current}}）', {
                          current: activeRemoteUpdateCheck.currentVersion,
                        })}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {activeRemoteUpdateCheck.hostIncompatible && (
                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">
                      {uiText('需要宿主 ≥ v{{required}}（当前 v{{current}}）', {
                        required: activeRemoteUpdateCheck.requiredHostVersion ?? '?',
                        current: activeRemoteUpdateCheck.currentHostVersion ?? '?',
                      })}
                    </span>
                  )}
                  {activeRemoteUpdateCheck.breaking && (
                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">{uiText('破坏性变更')}</span>
                  )}
                  {activeRemoteUpdateCheck.permissionChanged && (
                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">{uiText('权限范围变更')}</span>
                  )}
                  {activeRemoteUpdateCheck.localModified && (
                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">{uiText('检测到本地修改')}</span>
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {activeRemoteUpdateCheck.status === 'update-available' && activeRemoteUpdateCheck.localModified && !activeRemoteUpdateCheck.hostIncompatible ? (
                  <>
                    <button
                      type="button"
                      className="hbs-plugin-btn"
                      onClick={() => {
                        void Promise.resolve(
                          onSetUpdatePreferences?.(extension.id, { updatePolicy: 'pinned' }),
                        ).then(() => {
                          onDismissRemoteUpdateCheck?.()
                        })
                      }}
                    >
                      {uiText('保留修改并锁定版本')}
                    </button>
                    <button
                      type="button"
                      className="hbs-plugin-btn hbs-plugin-btn-primary"
                      onClick={() => {
                        void onApplyRemoteUpdate?.(extension, 'backup-and-overwrite')
                      }}
                    >
                      {uiText('备份本地修改并更新')}
                    </button>
                    <button
                      type="button"
                      className="hbs-plugin-btn hbs-plugin-btn-danger"
                      onClick={() => {
                        void onApplyRemoteUpdate?.(extension, 'overwrite')
                      }}
                    >
                      {uiText('放弃修改覆盖更新')}
                    </button>
                  </>
                ) : activeRemoteUpdateCheck.status === 'pinned' ? (
                  <>
                    <button
                      type="button"
                      className="hbs-plugin-btn"
                      onClick={() => onDismissRemoteUpdateCheck?.()}
                    >
                      {uiText('关闭')}
                    </button>
                    {!activeRemoteUpdateCheck.hostIncompatible && (
                      <button
                        type="button"
                        className="hbs-plugin-btn hbs-plugin-btn-primary"
                        onClick={() => {
                          void onUnlockAndUpdate(extension, activeRemoteUpdateCheck.localModified)
                        }}
                      >
                        {uiText('解除锁定并更新')}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="hbs-plugin-btn"
                      onClick={() => onDismissRemoteUpdateCheck?.()}
                    >
                      {uiText('暂不更新')}
                    </button>
                    <button
                      type="button"
                      className="hbs-plugin-btn hbs-plugin-btn-primary"
                      disabled={activeRemoteUpdateCheck.hostIncompatible}
                      data-hbs-tooltip={
                        activeRemoteUpdateCheck.hostIncompatible
                          ? uiText('当前宿主版本过低，请先升级鸿宝书')
                          : undefined
                      }
                      aria-description={
                        activeRemoteUpdateCheck.hostIncompatible
                          ? uiText('当前宿主版本过低，请先升级鸿宝书')
                          : undefined
                      }
                      onClick={() => {
                        void onApplyRemoteUpdate?.(extension, 'abort')
                      }}
                    >
                      {uiText('立即更新')}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {leadSummary && <p className="hbs-plugin-detail-lead">{uiText(leadSummary)}</p>}

          {catalogEntry?.examplePrompts && catalogEntry.examplePrompts.length > 0 && (
            <section className="hbs-plugin-prompts-card" aria-label={uiText('示例用法')}>
              {catalogEntry.examplePrompts.map(prompt => {
                const localizedPrompt = uiText(prompt)
                return (
                  <button
                    key={prompt}
                    type="button"
                    className="hbs-plugin-prompt-row"
                    onClick={() => handleTryPrompt(localizedPrompt)}
                  >
                    <PluginGlyphIcon
                      iconUrl={extension?.iconUrl ?? catalogEntry.iconUrl}
                      iconDarkUrl={extension?.iconDarkUrl ?? catalogEntry.iconDarkUrl}
                      glyph={catalogEntry.iconGlyph}
                      accent={catalogEntry.iconAccent}
                      size={20}
                    />
                    <span className="hbs-plugin-prompt-text">{localizedPrompt}</span>
                    <span className="hbs-plugin-prompt-go" aria-hidden="true">
                      →
                    </span>
                  </button>
                )
              })}
            </section>
          )}

          <div
            ref={tabListRef}
            className="hbs-plugin-tablist"
            role="tablist"
            aria-label={uiText('插件详情分区')}
            {...({ focusgroup: 'tablist nomemory' } as Record<string, unknown>)}
          >
            {availableTabs.map((tabItem, index) => {
              const selected = activeTab === tabItem.id
              return (
                <button
                  key={tabItem.id}
                  ref={el => {
                    tabRefs.current[tabItem.id] = el
                  }}
                  id={`${tabIdPrefix}-tab-${tabItem.id}`}
                  type="button"
                  role="tab"
                  className="hbs-plugin-tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  {...(selected ? ({ focusgroupstart: '' } as Record<string, unknown>) : {})}
                  onMouseDown={focusOnPointerDownWithoutScroll}
                  onClick={() => selectTab(tabItem.id)}
                  onKeyDown={event => handleTabKeyDown(event, index)}
                >
                  {tabItem.label}
                </button>
              )
            })}
          </div>

          <div className="hbs-plugin-tabpanels">
            <DetailTabPanel
              id={`${tabIdPrefix}-panel-overview`}
              labelledBy={`${tabIdPrefix}-tab-overview`}
              active={activeTab === 'overview'}
              onBeforeMatch={() => setActiveTab('overview')}
            >
              <section className="hbs-plugin-doc-section">
                <h2 className="hbs-plugin-doc-h2">{displayName}</h2>
                {fullDescription && <p className="hbs-plugin-doc-p">{uiText(fullDescription)}</p>}
              </section>

              {catalogEntry?.previewUrl && <a className="hbs-plugin-ext-link" href={catalogEntry.previewUrl} target="_blank" rel="noopener noreferrer">{uiText('查看效果截图')} ↗</a>}
              {extension && activeTab === 'overview' && <ExtensionAppearance key={extension.id} extension={extension} installed={installedExtensions} />}
              {extension && activeTab==='overview' && (!!extension.bundledCapabilities?.mcp || !!extension.contributes.capabilityProviders?.length || !!extension.contributes.consumesCapabilities?.length) && <SharedCapabilityPanel installationId={extension.id} />}
              {extension && activeTab === 'overview' && (!!extension.contributes.backgroundTasks?.some(task => task.capability)
                || extension.contributes.apps.some(app => app.requirements?.some(requirement => requirement.capability === 'modalityV1'
                  || requirement.capability === 'modelPickerV1' && requirement.purposes?.length))) &&
                <PluginTaskRoutes key={extension.id} installationId={extension.id} leave={requestClose} />}
              {!!extension?.contributes.backgroundTasks?.length && <BackgroundTasks visible={activeTab==='overview'} installationId={extension.id} leave={requestClose}/>}
              {includedRows.length > 0 && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('包含内容')}</h3>
                  <ul className="hbs-plugin-doc-list">
                    {includedRows.map(row => (
                      <li key={`${row.label}:${row.detail}`}>
                        <strong>{row.label}</strong>
                        <span> — {row.detail}</span>
                        {row.actionLabel && row.onAction && (
                          <button type="button" className="hbs-plugin-inline-link" onClick={row.onAction}>
                            {row.actionLabel}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {catalogEntry?.prerequisiteNote && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('认证与前置要求')}</h3>
                  <p className="hbs-plugin-doc-p">{uiText(catalogEntry.prerequisiteNote)}</p>
                  {catalogEntry.credentialSetup && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                      <a
                        className="hbs-plugin-ext-link"
                        href={catalogEntry.credentialSetup.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={catalogEntry.credentialSetup.hint ? uiText(catalogEntry.credentialSetup.hint) : undefined}
                      >
                        <span>{uiText(catalogEntry.credentialSetup.label)}</span>
                        <span aria-hidden="true">↗</span>
                      </a>
                    </div>
                  )}
                </section>
              )}

              {(discoveredTools.length > 0
                || (catalogEntry?.highlightedTools && catalogEntry.highlightedTools.length > 0)) && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('可用工具与能力')}</h3>
                  <div className="hbs-plugin-tools-stack">
                    {discoveredTools.length > 0
                      ? <McpToolDocs tools={discoveredTools} />
                      : catalogEntry?.highlightedTools?.map(tool => (
                          <div key={tool.name} className="hbs-plugin-tool-doc">
                            <div className="hbs-plugin-tool-name">{tool.name}</div>
                            <p className="hbs-plugin-doc-p">{uiText(tool.summary)}</p>
                            {tool.example && <pre className="hbs-plugin-code-block">{uiText(tool.example)}</pre>}
                          </div>
                        ))}
                  </div>
                </section>
              )}

              {extension && hasLocalSourceDir && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('开发与更新')}</h3>
                  <div className="hbs-plugin-card">
                    <div className="hbs-plugin-kv-row">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
                          {uiText('开发热重载')}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                          {uiText('监听本地源码目录变更并自动同步到宿主，内容未变时不打断当前运行')}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        className="hbs-plugins-switch"
                        aria-checked={Boolean(extension.devAutoReload)}
                        aria-label={uiText('开发热重载')}
                        onClick={() => {
                          void onSetUpdatePreferences?.(extension.id, {
                            devAutoReload: !extension.devAutoReload,
                          })
                        }}
                      >
                        <span className="hbs-plugins-switch-track">
                          <span className="hbs-plugins-switch-thumb" />
                        </span>
                      </button>
                    </div>
                  </div>
                </section>
              )}

              {extension && remoteSource && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('更新策略')}</h3>
                  <div className="hbs-plugin-card">
                    <div className="hbs-plugin-kv-row">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
                          {uiText('远程更新方式')}
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                          {uiText('控制远程版本检查行为；若本地文件已修改，始终优先保护本地改动')}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <ThemedSelect
                          className="hbs-plugin-input"
                          aria-label={uiText('更新策略')}
                          disabled={checkingRemoteUpdate}
                          value={extension.updatePolicy ?? 'manual'}
                          onChange={event => {
                            const nextPolicy = event.currentTarget.value as ExtensionUpdatePolicy
                            void onSetUpdatePreferences?.(extension.id, { updatePolicy: nextPolicy })
                          }}
                        >
                          <option value="manual">{uiText('手动检查并确认（默认）')}</option>
                          <option value="auto-compatible">{uiText('仅自动应用兼容更新')}</option>
                          <option value="pinned">{uiText('锁定当前版本（永不自动更新）')}</option>
                        </ThemedSelect>
                        <button
                          type="button"
                          className="hbs-plugin-btn"
                          disabled={checkingRemoteUpdate}
                          onClick={() => {
                            void onCheckRemoteUpdate(extension)
                          }}
                        >
                          {checkLabel}
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              )}

              {extension?.diagnostics && extension.diagnostics.length > 0 && (
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('诊断提示')}</h3>
                  {extension.diagnostics.map((diag, idx) => (
                    <div key={`${diag.component}:${idx}`} className="hbs-plugins-banner">
                      <span>
                        {diag.component}: {diag.message}
                      </span>
                    </div>
                  ))}
                </section>
              )}
            </DetailTabPanel>

            {hasAccounts && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-accounts`}
                labelledBy={`${tabIdPrefix}-tab-accounts`}
                active={activeTab === 'accounts'}
                onBeforeMatch={() => setActiveTab('accounts')}
              >
                <section className="hbs-plugin-doc-section">
                  <p className="hbs-plugin-accounts-intro">
                    {uiText('该插件代你连接的外部服务。凭据仅保存在本机，且只发送给下方列出的域名。')}
                  </p>
                  {accountConnections.length > 0 ? (
                    <ul className="hbs-plugin-accounts-list">
                      {accountConnections.map(conn => renderAccountCard(conn, accountConnections.length))}
                    </ul>
                  ) : !extension && !standaloneMcp && catalogEntry ? (
                    (() => {
                      const previewDomains = [
                        ...new Set(
                          [
                            ...(catalogEntry.source.kind === 'mcp-http' ? [catalogEntry.source.url] : []),
                            ...(catalogEntry.mcpOverrides ?? []).map(item => item.url),
                            ...(catalogEntry.companionMcp ?? []).map(item => item.url),
                          ]
                            .map(url => extractConnectionDomain(url))
                            .filter((host): host is string => Boolean(host)),
                        ),
                      ]
                      const isApiKey = catalogEntry.authMode === 'api-key'
                      return (
                        <ul className="hbs-plugin-accounts-list">
                          <li className="hbs-plugin-account-card">
                            <div className="hbs-plugin-account-row">
                              <div className="hbs-plugin-account-info">
                                <div className="hbs-plugin-account-head">
                                  <span className="hbs-plugin-account-name">{catalogEntry.name}</span>
                                  <span className="hbs-plugin-account-kind">
                                    {isApiKey ? 'API KEY' : 'OAUTH'}
                                  </span>
                                  <span className="hbs-plugin-account-status">{uiText('未安装')}</span>
                                </div>
                                <p className="hbs-plugin-account-meta">
                                  {uiText('用于：{{target}}', { target: `${catalogEntry.name} (MCP)` })}
                                </p>
                                {previewDomains.length > 0 && (
                                  <p className="hbs-plugin-account-meta">
                                    {uiText('域名：{{domains}}', { domains: previewDomains.join(', ') })}
                                  </p>
                                )}
                              </div>
                              <div className="hbs-plugin-account-actions">
                                <button
                                  type="button"
                                  className="hbs-plugin-btn hbs-plugin-btn-primary hbs-plugin-account-btn"
                                  disabled={Boolean(installingCatalogId)}
                                  onClick={() => {
                                    void onInstallCatalog(catalogEntry)
                                  }}
                                >
                                  {isInstallingThis ? uiText('正在安装…') : uiText('+ 添加')}
                                </button>
                              </div>
                            </div>
                            {isApiKey && catalogEntry.credentialSetup && (
                              <div className="hbs-plugin-account-links">
                                <a
                                  className="hbs-plugin-ext-link"
                                  href={catalogEntry.credentialSetup.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={
                                    catalogEntry.credentialSetup.hint
                                      ? uiText(catalogEntry.credentialSetup.hint)
                                      : undefined
                                  }
                                  style={{ fontSize: 12.5 }}
                                >
                                  <span>{uiText(catalogEntry.credentialSetup.label)}</span>
                                  <span aria-hidden="true">↗</span>
                                </a>
                              </div>
                            )}
                          </li>
                        </ul>
                      )
                    })()
                  ) : (
                    <div className="hbs-plugin-account-card">
                      <p className="hbs-plugin-account-meta">
                        {uiText('尚未检测到该插件的活跃 MCP 服务连接，请先在 MCP 分区检查连接状态。')}
                      </p>
                    </div>
                  )}
                </section>
              </DetailTabPanel>
            )}

            {hasHooks && extension && <DetailTabPanel id={`${tabIdPrefix}-panel-hooks`} labelledBy={`${tabIdPrefix}-tab-hooks`}
              active={activeTab === 'hooks'} onBeforeMatch={() => setActiveTab('hooks')}>
              <PluginHooksPanel extension={extension} setTrust={onSetHookTrust} />
            </DetailTabPanel>}
            {hasSkills && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-skills`}
                labelledBy={`${tabIdPrefix}-tab-skills`}
                active={activeTab === 'skills'}
                onBeforeMatch={() => setActiveTab('skills')}
              >
                <section className="hbs-plugin-doc-section">
                  <div className="hbs-plugin-panel-head">
                    <h3 className="hbs-plugin-doc-h3">{uiText('包含的技能')}</h3>
                    {extension && (
                      <button
                        type="button"
                        className="hbs-plugin-btn"
                        onClick={() => {
                          requestClose()
                          navigate('/agent?section=method')
                        }}
                      >
                        {uiText('在技能页管理 ›')}
                      </button>
                    )}
                  </div>
                  {extension ? (
                    <div className="hbs-plugin-card">
                      {visibleSkills && visibleSkills.length > 0 ? (
                        visibleSkills.map(skill => (
                          <div key={skill.id} className="hbs-plugin-kv-row">
                            <code className="hbs-plugin-tool-name">{skill.id}</code>
                            <span style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>
                              {extension.enabled ? uiText('已随插件启用') : uiText('插件已停用')}
                            </span>
                          </div>
                        ))
                      ) : (
                        <div className="hbs-plugin-kv-row">
                          <span style={{ color: 'var(--text-primary)' }}>{uiText('包内技能集')}</span>
                          <span style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>
                            {uiText('安装后已自动发现并挂载，可在智能体技能页细化配置')}
                          </span>
                        </div>
                      )}
                      {extension.contributes.skillSlots?.map(slot => (
                        <div key={slot.id} className="hbs-plugin-kv-row">
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{slot.name}</span>
                            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                              {uiText('扩展槽位')} · {slot.id}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="hbs-plugin-inline-link"
                            onClick={() => {
                              requestMethodSkillFocus('manage', undefined, { slotIds: [slot.id] })
                              requestClose()
                              navigate('/agent?section=method')
                            }}
                          >
                            {uiText('管理快捷入口')}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="hbs-plugin-card">
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {uiText('安装该插件后，其内置技能将自动发现并启用，无需手动导入。')}
                        </span>
                      </div>
                    </div>
                  )}
                </section>
              </DetailTabPanel>
            )}

            {hasMcp && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-mcp`}
                labelledBy={`${tabIdPrefix}-tab-mcp`}
                active={activeTab === 'mcp'}
                onBeforeMatch={() => setActiveTab('mcp')}
              >
                <section className="hbs-plugin-doc-section">
                  {standaloneMcp ? (
                    <div className="hbs-plugin-mcp-list">
                      {renderMcpConnectionCard(standaloneMcp)}
                    </div>
                  ) : ownedConnections.length > 0 ? (
                    <div className="hbs-plugin-mcp-list">
                      {ownedConnections.map(renderMcpConnectionCard)}
                    </div>
                  ) : (
                    <div className="hbs-plugin-card">
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{uiText('连接状态')}</span>
                        <span style={{ color: 'var(--text-primary)' }}>
                          {extension ? uiText('未检测到活跃 MCP 服务连接') : uiText('安装后按所选范围挂载 MCP 服务')}
                        </span>
                      </div>
                      {catalogEntry && (
                        <div className="hbs-plugin-kv-row">
                          <span style={{ color: 'var(--text-tertiary)' }}>{uiText('认证方式')}</span>
                          <span style={{ color: 'var(--text-primary)' }}>{uiText(catalogEntry.authBadge)}</span>
                        </div>
                      )}
                      {catalogEntry?.mcpOverrides?.map(override => (
                        <div key={override.url} className="hbs-plugin-kv-row">
                          <span style={{ color: 'var(--text-tertiary)' }}>{uiText('本机默认地址')}</span>
                          <code className="hbs-plugin-tool-chip">{override.url}</code>
                        </div>
                      ))}
                      {catalogEntry?.companionMcp?.map(companion => (
                        <div key={companion.url} className="hbs-plugin-kv-row">
                          <span style={{ color: 'var(--text-tertiary)' }}>{uiText('官方远程 MCP')}</span>
                          <code className="hbs-plugin-tool-chip">{companion.url}</code>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </DetailTabPanel>
            )}

            {hasSettings && extension && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-settings`}
                labelledBy={`${tabIdPrefix}-tab-settings`}
                active={activeTab === 'settings'}
                onBeforeMatch={() => setActiveTab('settings')}
              >
                {settings.length > 0 && (
                  <section className="hbs-plugin-doc-section">
                    <h3 className="hbs-plugin-doc-h3">{uiText('插件设置')}</h3>
                    <div className="hbs-plugin-card">
                      {settings.map(setting => {
                        const value = extension.settings[setting.id] ?? setting.default
                        const draftKey = `${extension.id}:${setting.id}`
                        const controlId = `hbs-ext-setting-${extension.id}-${setting.id}`
                        return (
                          <div key={setting.id} className="hbs-plugin-kv-row" style={{ alignItems: 'center' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                              <label
                                htmlFor={controlId}
                                style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text-primary)' }}
                              >
                                {setting.label}
                              </label>
                              {setting.description && (
                                <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                                  {setting.description}
                                </span>
                              )}
                            </div>
                            {setting.type === 'boolean' ? (
                              <button
                                id={controlId}
                                type="button"
                                role="switch"
                                className="hbs-plugins-switch"
                                aria-checked={value === true}
                                aria-label={setting.label}
                                onClick={() => {
                                  void onUpdateSetting(extension.id, setting.id, value !== true)
                                }}
                              >
                                <span className="hbs-plugins-switch-track">
                                  <span className="hbs-plugins-switch-thumb" />
                                </span>
                              </button>
                            ) : setting.type === 'choice' ? (
                              <ThemedSelect
                                id={controlId}
                                value={String(value ?? '')}
                                onChange={event => {
                                  const picked = setting.options.find(opt => String(opt.value) === event.target.value)
                                  if (picked) void onUpdateSetting(extension.id, setting.id, picked.value)
                                }}
                                className="hbs-plugin-input"
                              >
                                {setting.options.map(opt => (
                                  <option key={String(opt.value)} value={String(opt.value)}>
                                    {opt.label}
                                  </option>
                                ))}
                              </ThemedSelect>
                            ) : (
                              <input
                                id={controlId}
                                type={setting.type === 'number' ? 'number' : 'text'}
                                value={inlineDrafts[draftKey] ?? String(value ?? '')}
                                onChange={event => {
                                  const next = event.currentTarget.value
                                  setInlineDrafts(prev => ({ ...prev, [draftKey]: next }))
                                }}
                                onBlur={event => {
                                  const raw = event.currentTarget.value
                                  if (setting.type === 'number') {
                                    if (!raw.trim()) {
                                      setInlineDrafts(prev => {
                                        const copy = { ...prev }
                                        delete copy[draftKey]
                                        return copy
                                      })
                                      return
                                    }
                                    const parsed = Number(raw)
                                    if (Number.isFinite(parsed) && parsed !== value) {
                                      void onUpdateSetting(extension.id, setting.id, parsed)
                                    }
                                  } else if (raw !== value) {
                                    void onUpdateSetting(extension.id, setting.id, raw)
                                  }
                                }}
                                className="hbs-plugin-input"
                                style={{ width: setting.type === 'number' ? 110 : 220 }}
                              />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}

                {headlessSetup && (() => {
                  const canConfigureHeadless =
                    headlessSetup.pluginInstalled !== false
                    && headlessSetup.pluginEnabled !== false
                    && headlessSetup.pluginReady !== false
                    && !headlessSetup.pluginNeedsUpdate
                  const headlessHint =
                    headlessMessage
                    ?? (headlessSetup.pluginNeedsUpdate
                      ? t('prototype.headless.updateHint')
                      : headlessSetup.pluginError)
                    ?? (headlessSetup.pluginEnabled === false
                      ? t('prototype.headless.enableHint')
                      : t('prototype.headless.hint'))
                  return (
                    <section className="hbs-plugin-doc-section">
                      <h3 className="hbs-plugin-doc-h3">{t('prototype.headless.title')}</h3>
                      <div
                        className="hbs-plugin-card"
                        style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                            {t('prototype.headless.browser')}
                          </span>
                          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            {HEADLESS_BROWSER_CHANNELS.map(channel => (
                              <button
                                key={channel}
                                type="button"
                                className="hbs-plugins-pill"
                                disabled={!canConfigureHeadless}
                                aria-pressed={headlessDraft.browser === channel}
                                onClick={() => setHeadlessDraft(prev => ({ ...prev, browser: channel }))}
                              >
                                {BROWSER_NAMES[channel]}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                            {t('prototype.headless.retain')}
                          </span>
                          <button
                            type="button"
                            role="switch"
                            className="hbs-plugins-switch"
                            disabled={!canConfigureHeadless}
                            aria-checked={headlessDraft.retainSession}
                            aria-label={t('prototype.headless.retain')}
                            onClick={() => setHeadlessDraft(prev => ({ ...prev, retainSession: !prev.retainSession }))}
                          >
                            <span className="hbs-plugins-switch-track">
                              <span className="hbs-plugins-switch-thumb" />
                            </span>
                          </button>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                            {t('prototype.headless.enable')}
                          </span>
                          <button
                            type="button"
                            role="switch"
                            className="hbs-plugins-switch"
                            disabled={!canConfigureHeadless}
                            aria-checked={headlessEnabled}
                            aria-label={t('prototype.headless.enable')}
                            onClick={() => setHeadlessEnabled(prev => !prev)}
                          >
                            <span className="hbs-plugins-switch-track">
                              <span className="hbs-plugins-switch-thumb" />
                            </span>
                          </button>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                          <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{headlessHint}</span>
                          {canConfigureHeadless && (
                            <button
                              type="button"
                              className="hbs-plugin-btn hbs-plugin-btn-primary"
                              disabled={headlessSaving}
                              onClick={() => {
                                setHeadlessSaving(true)
                                setHeadlessMessage(null)
                                void window.workbench
                                  .saveHeadlessBrowserSetup({ settings: headlessDraft, enabled: headlessEnabled })
                                  .then(saved => {
                                    setHeadlessSetup(saved)
                                    setHeadlessMessage(uiText('无头浏览器设置已保存'))
                                  })
                                  .catch(err => setHeadlessMessage(err instanceof Error ? err.message : String(err)))
                                  .finally(() => setHeadlessSaving(false))
                              }}
                            >
                              {t(headlessSaving ? 'prototype.headless.saving' : 'prototype.headless.save')}
                            </button>
                          )}
                        </div>
                      </div>
                    </section>
                  )
                })()}
              </DetailTabPanel>
            )}

            {(!standaloneMcp || Boolean(catalogEntry)) && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-permissions`}
                labelledBy={`${tabIdPrefix}-tab-permissions`}
                active={activeTab === 'permissions'}
                onBeforeMatch={() => setActiveTab('permissions')}
              >
                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('权限范围')}</h3>
                  <div className="hbs-plugin-card">
                    {appPerms.length > 0 ? (
                      appPerms.map(perm => (
                        <div key={`${perm.title}:${perm.value}`} className="hbs-plugin-kv-row">
                          <span style={{ color: 'var(--text-tertiary)' }}>{perm.title}</span>
                          <span style={{ color: 'var(--text-primary)' }}>{perm.value}</span>
                        </div>
                      ))
                    ) : (
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{uiText('访问范围')}</span>
                        <span style={{ color: 'var(--text-secondary)', textAlign: 'right' }}>
                          {uiText('应用只能读写自身数据；技能与 MCP 按会话权限处理')}
                        </span>
                      </div>
                    )}
                  </div>
                </section>

                <section className="hbs-plugin-doc-section">
                  <h3 className="hbs-plugin-doc-h3">{uiText('来源与包信息')}</h3>
                  <div className="hbs-plugin-card">
                    {extension && (
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{t('common.source')}</span>
                        <span style={{ color: 'var(--text-primary)' }}>
                          {uiText(
                            directMcpSource
                              ? '标准 MCP 配置'
                              : extension.source === 'github'
                                ? 'GitHub 安装'
                                : extension.source === 'https'
                                  ? 'HTTPS 安装'
                                  : extension.managedAuthoringSource
                                    ? '本地自建'
                                    : '本地安装',
                          )}
                        </span>
                      </div>
                    )}
                    {(extension?.packageId || catalogEntry?.packageIds[0]) && (
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{uiText('包标识')}</span>
                        <code className="hbs-plugin-tool-chip">
                          {extension?.packageId ?? catalogEntry?.packageIds[0]}
                        </code>
                      </div>
                    )}
                    {(displayVersion || shortRevision) && (
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{uiText('版本')}</span>
                        <code className="hbs-plugin-tool-chip" title={resolvedRevision}>
                          {displayVersion && shortRevision
                            ? `${formatVersionValue(displayVersion)} (${shortRevision})`
                            : displayVersion
                              ? formatVersionValue(displayVersion)
                              : shortRevision}
                        </code>
                      </div>
                    )}
                    {catalogEntry && (
                      <div className="hbs-plugin-kv-row">
                        <span style={{ color: 'var(--text-tertiary)' }}>{uiText('作者')}</span>
                        <span style={{ color: 'var(--text-primary)' }}>{catalogEntry.author}</span>
                      </div>
                    )}
                    <div className="hbs-plugin-kv-row">
                      <span style={{ color: 'var(--text-tertiary)' }}>
                        {uiText(
                          directMcpSource?.kind === 'mcp-http'
                            ? '标准远程 MCP'
                            : directMcpSource?.kind === 'mcp-stdio'
                              ? '标准本地 MCP'
                              : remoteSource
                                ? '远程来源'
                                : '本地来源',
                        )}
                      </span>
                      <span
                        style={{
                          color: 'var(--text-secondary)',
                          fontSize: 12,
                          textAlign: 'right',
                          wordBreak: 'break-all',
                          fontFamily: directMcpSource || remoteSource ? 'var(--font-mono)' : 'inherit',
                        }}
                      >
                        {directMcpSource?.kind === 'mcp-http'
                          ? directMcpSource.url
                          : directMcpSource?.kind === 'mcp-stdio'
                            ? `${directMcpSource.command} ${directMcpSource.args.join(' ')}`
                            : remoteSource
                              ? remoteSource.kind === 'github'
                                ? `${remoteSource.repository}${remoteSource.subdirectory ? `/${remoteSource.subdirectory}` : ''}${remoteSource.ref ? ` @ ${remoteSource.ref}` : ''}`
                                : remoteSource.url
                              : extension?.sourceDirectory ?? uiText('内置或已解绑目录')}
                      </span>
                    </div>
                  </div>
                </section>

                {extension && (
                  <section className="hbs-plugin-doc-section">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {remoteSource ? (
                          <button
                            type="button"
                            className="hbs-plugin-btn"
                            disabled={checkingRemoteUpdate}
                            onClick={() => {
                              void onCheckRemoteUpdate(extension)
                            }}
                          >
                            {checkLabel}
                          </button>
                        ) : directMcpSource ? null : extension.sourceStatus === 'unbound' ? (
                          <button
                            type="button"
                            className="hbs-plugin-btn"
                            onClick={() => {
                              void onAssociateSource(extension.id)
                            }}
                          >
                            {uiText('关联来源')}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="hbs-plugin-btn"
                              onClick={() => {
                                void onUpdateLocalFromPicker(extension.id)
                              }}
                            >
                              {uiText('更新包')}
                            </button>
                            {extension.sourceDirectory && (
                              <button
                                type="button"
                                className="hbs-plugin-btn"
                                onClick={() => {
                                  void onOpenSourceDirectory(extension.id)
                                }}
                              >
                                {uiText('打开源码目录')}
                              </button>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          className="hbs-plugin-btn"
                          disabled={checkingRemoteUpdate}
                          onClick={() => {
                            void onToggleExtension(extension)
                          }}
                        >
                          {t(extension.enabled ? 'prototype.ui.disableAction' : 'prototype.ui.enableAction')}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="hbs-plugin-btn hbs-plugin-btn-danger"
                        disabled={checkingUninstall || checkingRemoteUpdate}
                        onClick={() => {
                          void beginUninstallPrompt()
                        }}
                      >
                        {uiText('卸载')}
                      </button>
                    </div>
                  </section>
                )}
              </DetailTabPanel>
            )}

            {hasDocs && extension && (
              <DetailTabPanel
                id={`${tabIdPrefix}-panel-docs`}
                labelledBy={`${tabIdPrefix}-tab-docs`}
                active={activeTab === 'docs'}
                onBeforeMatch={() => setActiveTab('docs')}
              >
                {declaredDocs.length > 0 && (
                  <section className="hbs-plugin-card" style={{ marginBottom: 14 }}>
                    <div className="hbs-plugin-card-head">
                      <span className="hbs-plugin-card-title">{uiText('已注册到宿主「使用说明」的扩展指南')}</span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 6 }}>
                      {declaredDocs.map(doc => {
                        const title = extension.i18n?.[locale]?.[`docs.${doc.id}.title`]
                          ?? extension.i18n?.[locale.split('-')[0] ?? '']?.[`docs.${doc.id}.title`]
                          ?? doc.title
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            className="hbs-plugin-btn"
                            disabled={!extension.enabled}
                            data-hbs-tooltip={!extension.enabled ? uiText('启用此插件后可在使用说明中打开该章节') : undefined} aria-description={!extension.enabled ? uiText('启用此插件后可在使用说明中打开该章节') : undefined}
                            onClick={() => {
                              onClose()
                              navigate(manualRoute(`extensions/${extension.packageId}/${doc.id}.md`))
                            }}
                          >
                            {title} ↗
                          </button>
                        )
                      })}
                    </div>
                  </section>
                )}
                {readmeDoc ? (
                  <div style={{ fontSize: 13, lineHeight: 1.7 }}>
                    <Suspense fallback={<pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{readmeDoc.content}</pre>}>
                      <LazyPluginDocMarkdown text={readmeDoc.content} filePreview />
                    </Suspense>
                  </div>
                ) : (
                  <p style={{ fontSize: 12.5, color: 'var(--text-tertiary)' }}>
                    {uiText('此插件未附带根目录 README 文件，可点击上方章节在使用说明中阅读指南。')}
                  </p>
                )}
              </DetailTabPanel>
            )}
          </div>

          {catalogEntry && (
            <footer className="hbs-plugin-detail-footer">
              <div className="hbs-plugin-detail-footer-row">
                <div className="hbs-plugin-detail-footer-meta">
                  <div className="hbs-plugin-detail-footer-group">
                    <span className="hbs-plugin-detail-footer-label">{uiText('开发者')}</span>
                    <span className="hbs-plugin-detail-footer-value">{catalogEntry.author}</span>
                  </div>
                  {displayVersion && (
                    <div className="hbs-plugin-detail-footer-group">
                      <span className="hbs-plugin-detail-footer-label">{uiText('版本')}</span>
                      <span className="hbs-plugin-detail-footer-value">{formatVersionValue(displayVersion)}</span>
                    </div>
                  )}
                </div>

                {(catalogEntry.homepageUrl || catalogEntry.repositoryUrl) && (
                  <div className="hbs-plugin-detail-footer-group">
                    <span className="hbs-plugin-detail-footer-label">{uiText('链接')}</span>
                    <div className="hbs-plugin-detail-footer-links">
                      {catalogEntry.homepageUrl && (
                        <a
                          className="hbs-plugin-ext-link"
                          href={catalogEntry.homepageUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{uiText('官网')}</span>
                          <span aria-hidden="true">↗</span>
                        </a>
                      )}
                      {catalogEntry.repositoryUrl && catalogEntry.repositoryUrl !== catalogEntry.homepageUrl && (
                        <a
                          className="hbs-plugin-ext-link"
                          href={catalogEntry.repositoryUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{uiText('仓库')}</span>
                          <span aria-hidden="true">↗</span>
                        </a>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <p className="hbs-plugin-detail-disclaimer">
                {uiText(
                  '第三方插件与标准 MCP 服务由各自作者或服务提供方独立维护。HBS 不控制第三方服务的可用性、功能或数据政策，连接后发往该服务的数据将受对方服务条款与隐私政策约束。',
                )}
              </p>
            </footer>
          )}
        </div>
      </div>
    </dialog>
  )
}
