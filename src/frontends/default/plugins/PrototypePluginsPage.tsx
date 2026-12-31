// SPDX-License-Identifier: MPL-2.0
import { useMarketplaceFavorites } from '@/features/extensions/useMarketplaceFavorites'
import { ThemedSelect } from '@/components/ui/ThemedSelect'

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BrowserExtensionsSection, useBrowserExtensions } from './BrowserExtensionsSection'
import { SearchField } from '@/components/ui/SearchField'
import { useSearchParams } from 'react-router-dom'
import type {
  ExtensionLocalChangeResolution,
  ExtensionRemoteUpdateCheckResult,
  ExtensionRemoteUpdatePhase,
  ExtensionResult,
  ExtensionSettingValue,
  ExtensionUpdatePolicy,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import {
  PLUGIN_MARKETPLACE_SHELVES,
  catalogEntryHasMcp,
  catalogEntryMatchesCapability,
  findCatalogEntryById,
  findCatalogEntryForConnection,
  findCatalogEntryForInstalled,
  findCompanionConnectionsForCatalogEntry,
  findConnectionForCatalogEntry,
  findInstalledForCatalogEntry,
  getCatalogEntriesForShelf,
  parseCatalogEntryUpdatedAtMs,
  type PluginMarketplaceCatalogEntry,
  type PluginMarketplaceShelfId,
} from '@shared/extensions/pluginMarketplaceCatalog'
import {
  PLUGIN_MARKETPLACE_CAPABILITY_FILTERS,
  normalizePluginMarketplaceCapabilityFilter,
  type PluginMarketplaceCapabilityFilter,
} from '@shared/extensions/pluginMarketplaceFilters'
import { usePluginMarketplaceCatalog } from '@/features/extensions/usePluginMarketplaceCatalog'
import { Settings2 } from 'lucide-react'
import { PluginScopeSelect, useDiscoveryText } from '@/features/extensions/PluginScopeSelect'
import { resolvePluginInstallScope, type PluginInstallScope } from '@shared/extensions/pluginInstallScope'
import { PluginDiscoveryDialog } from './PluginDiscoveryDialog'
import type { DiscoveryRule } from '@shared/extensions/pluginDiscovery'
import './pluginDiscovery.css'
import { useExtensionRemoteUpdates } from '@/features/extensions/useExtensionRemoteUpdates'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { ExtensionSourceDialog, type InstalledPluginMcpHandoff } from '@/features/configuration/ExtensionSourceDialog'
import { ServiceConnectionsDialog } from '@/features/configuration/ServiceConnectionsDialog'
import { useServiceConnections } from '@/features/configuration/useServiceConnections'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { installAndAssembleCatalogEntry } from '@/features/extensions/pluginAutoAssembly'
import { usePrototypeUi } from '@/frontends/default/shell/PrototypeUi'
import { useI18n } from '@/i18n/I18nProvider'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { useWorkbenchStore } from '@/store'
import {
  PluginDetailDialog,
  isConnectionAuthInProgress,
  isConnectionPendingAuth,
  pendingAuthPillLabelKey,
  type DetailTabId,
  type PluginDetailTarget,
  type ProjectedMcpConnection,
} from './PluginDetailDialog'
import { PluginUpdateProgress } from './PluginUpdateProgress'
import { PluginGlyphIcon, resolveExtensionCategoryGlyph } from './PluginGlyphIcon'
import {
  distinctContributorLabel,
  excerptAroundMatch,
  installedDistinctContributor,
  matchesInstalledExtensionQuery,
  matchesStandaloneMcpQuery,
  parsePluginSearchQuery,
  renderHighlightedText,
  resolveCatalogCardDescription,
  searchAndTierCatalog,
} from './pluginSearchAndIdentity'
import './prototypePlugins.css'

type InstalledKindFilter = 'all' | 'app' | 'tool' | 'mcp' | 'skill' | 'prompt' | 'provider' | 'hook' | 'theme' | 'language'

const INSTALLED_KIND_ORDER: readonly Exclude<InstalledKindFilter, 'all'>[] = [
  'app', 'tool', 'mcp', 'skill', 'prompt', 'provider', 'hook', 'theme', 'language',
]

const MARKETPLACE_SHELF_COLLAPSED_LIMIT = 6

// Even groups preserve the two-column row pairing. Only the grid participates
// in windowing, so dialogs and anchored menus keep their normal coordinate space.
const cardsPerGroup = 12
function PluginGrid({ count, findActive, modalOpen, children }: {
  count: number; findActive: boolean; modalOpen: boolean; children: (index: number) => ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(() => new Set<number>())
  const [focus, setFocus] = useState<number>()
  const grouped = count > cardsPerGroup * 2 && typeof IntersectionObserver !== 'undefined' && typeof ResizeObserver !== 'undefined'
  const groups = Math.ceil(count / cardsPerGroup)
  useLayoutEffect(() => {
    if (!grouped || !root.current || modalOpen) return
    const observer = new IntersectionObserver(entries => {
      setNear(previous => {
        const next = new Set(previous)
        for (const entry of entries) {
          const index = Number((entry.target as HTMLElement).dataset.pluginGroup)
          if (entry.isIntersecting) next.add(index)
          else next.delete(index)
        }
        return next
      })
    }, { rootMargin: '100% 0px' })
    const sizes = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        if (target.childElementCount && contentRect.height > 0) {
          (target as HTMLElement).style.setProperty('--group-height', contentRect.height + 'px')
        }
      }
    })
    for (const group of root.current.children) {
      observer.observe(group)
      sizes.observe(group)
    }
    return () => { observer.disconnect(); sizes.disconnect() }
  }, [grouped, groups, modalOpen])
  const render = (start: number, length: number) => Array.from({ length }, (_, i) => children(start + i))
  return <div className="hbs-plugins-grid" ref={root}>
    {!grouped ? render(0, count) : Array.from({ length: groups }, (_, index) => {
      const start = cardsPerGroup * index
      // Keep both keyboard entry points and the groups adjacent to focus in the tab order.
      const mounted = findActive || index === 0 || index === groups - 1 || near.has(index)
        || (focus !== undefined && Math.abs(focus - index) <= 1)
      return <div key={index} className="hbs-plugins-grid hbs-plugins-group" data-plugin-group={index}
        onFocusCapture={() => setFocus(index)}>
        {mounted && render(start, Math.min(cardsPerGroup, count - start))}
      </div>
    })}
  </div>
}

function hasSkin(item: InstalledExtension) {
  const { styles, shellLayout, controlOverlays } = item.contributes
  return Boolean(styles?.length || shellLayout || controlOverlays?.length)
}

function extensionKindLabels(
  item: InstalledExtension,
  appLabel: string,
  uiText: (key: string) => string,
  hookLabel: string,
): string[] {
  const kinds: string[] = []
  if (item.contributes.apps.length) kinds.push(appLabel)
  if (item.contributes.tools?.length) kinds.push(uiText('工具'))
  if (item.bundledCapabilities.mcp) kinds.push('MCP')
  if (item.bundledCapabilities.skills || item.contributes.skills?.length) kinds.push('Skill')
  if (item.contributes.themes.length) kinds.push(uiText('主题'))
  if (hasSkin(item)) kinds.push(uiText('皮肤'))
  if (item.contributes.promptModules?.length || item.contributes.sessionProfiles?.length || item.contributes.agents?.length) kinds.push(uiText('提示词'))
  if (item.contributes.providerAdapters?.length) kinds.push(uiText('渠道适配'))
  if (item.contributes.hooks?.length) kinds.push(hookLabel)
  if (item.contributes.languagePacks?.length) kinds.push(uiText('语言包'))
  return kinds
}

export function PrototypePluginsPage({ findActive = false }: { findActive?: boolean }) {
  const uiText = useAgentToolsText()
  const { t, locale } = useI18n()
  const ui = usePrototypeUi()
  const [searchParams, setSearchParams] = useSearchParams()
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const searchInputId = useId()

  const installed = useInstalledExtensions()
  const services = useServiceConnections(true)
  const marketplace = usePluginMarketplaceCatalog()
  const remoteUpdates = useExtensionRemoteUpdates()
  const catalogEntries = marketplace.entries

  const requestedTab = searchParams.get('tab')?.trim().toLowerCase()
  const requestedKind = searchParams.get('kind')?.trim().toLowerCase()
  const requestedPlugin = searchParams.get('plugin')?.trim()
  const requestedAuth = searchParams.get('auth')?.trim()
  const requestedSection = searchParams.get('section')?.trim().toLowerCase()
  const requestedDetailTab: DetailTabId | undefined =
    requestedSection === 'accounts'
      ? 'accounts'
      : requestedSection === 'mcp'
        ? 'mcp'
        : requestedSection === 'skills'
          ? 'skills'
          : requestedSection === 'settings'
            ? 'settings'
            : requestedSection === 'permissions'
              ? 'permissions'
              : undefined

  const [tab, setTab] = useState<'marketplace' | 'browser-extensions' | 'installed'>(() =>
    requestedTab === 'installed' || requestedTab === 'extensions' || requestedTab === 'mcp'
      ? 'installed'
      : requestedTab === 'browser-extensions' ? 'browser-extensions' : 'marketplace',
  )
  const isBrowser = tab === 'browser-extensions'
  const browser = useBrowserExtensions(isBrowser)
  const [browserQuery, setBrowserQuery] = useState('')
  const [installedKind, setInstalledKind] = useState<InstalledKindFilter>(() => {
    const normalizedKind = normalizePluginMarketplaceCapabilityFilter(requestedKind)
    if (normalizedKind) return normalizedKind
    if (requestedTab === 'mcp') return 'mcp'
    return 'all'
  })
  const [query, setQuery] = useState('')
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false)
  const [discoveryOpen, setDiscoveryOpen] = useState(false)
  const [rules, setRules] = useState<readonly DiscoveryRule[]>([])
  useEffect(() => {
    if (discoveryOpen) return
    let current = true
    void window.workbench?.extensionsMarketplacePreferences?.().then(result => {
      if (current && result.ok) setRules(result.value.rules)
    }).catch(() => undefined)
    return () => { current = false }
  }, [discoveryOpen])
  const [detailScope, setDetailScope] = useState<PluginInstallScope>(() => resolvePluginInstallScope('marketplace'))
  const text = useDiscoveryText()
  const [connectionEditor, setConnectionEditor] = useState<{ serverId?: string } | null>(null)
  const [detailTarget, setDetailTarget] = useState<PluginDetailTarget | null>(null)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [marketView, setMarketView] = useState<'all' | 'hot' | 'recent' | 'favorites'>('all')
  const [marketCapability, setMarketCapability] = useState<'all' | PluginMarketplaceCapabilityFilter>('all')
  const [marketStatus, setMarketStatus] = useState<'all' | 'not-installed' | 'installed' | 'no-auth'>('all')
  const detailCatalogId = detailTarget?.kind === 'catalog' ? detailTarget.entry.id : null
  useEffect(() => {
    setDetailScope(resolvePluginInstallScope('marketplace'))
  }, [detailCatalogId])
  const favorites = useMarketplaceFavorites(useCallback(() => {
    setErrorBanner(text('无法读写本机收藏，已有记录未清除。', 'Could not read or save local favorites. Existing data was kept.'))
  }, [text]))
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null)
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [expandedShelves, setExpandedShelves] = useState<Partial<Record<PluginMarketplaceShelfId, boolean>>>({})
  const pendingUpdates = useRef(new Map<string, ExtensionRemoteUpdatePhase>())
  const [localUpdates, setLocalUpdates] = useState(() => new Map<string, ExtensionRemoteUpdatePhase>())
  const updatePhases = new Map(localUpdates)
  for (const { extensionId, phase } of remoteUpdates.snapshot?.activeUpdates ?? []) updatePhases.set(extensionId, phase)
  const [updateFailure, setUpdateFailure] = useState<{ id: string; message: string; conflict: boolean } | null>(null)
  const [review, setReview] = useState<{
    target: PluginDetailTarget | null
    result: ExtensionRemoteUpdateCheckResult | null
  }>()
  const detailId = detailTarget?.kind === 'extension' ? detailTarget.extensionId
    : detailTarget?.kind === 'catalog' ? findInstalledForCatalogEntry(detailTarget.entry, installed.extensions)?.id : undefined
  const cachedReview = detailId ? remoteUpdates.updatesById[detailId] : undefined
  const remoteUpdateCheck = updateFailure?.conflict && updateFailure.id === detailId ? null
    : review?.target === detailTarget ? review.result
    : cachedReview?.status === 'update-available' ? cachedReview : null

  useEffect(() => {
    if (requestedTab === 'installed' || requestedTab === 'extensions' || requestedTab === 'mcp') {
      setTab('installed')
      if (requestedKind === 'mcp' || requestedTab === 'mcp') setInstalledKind('mcp')
      else if (requestedKind === 'language') setInstalledKind('language')
    } else if (requestedTab === 'browser-extensions') {
      setTab('browser-extensions')
    } else if (!requestedTab || requestedTab === 'marketplace' || requestedTab === 'install') {
      setTab('marketplace')
    }
  }, [requestedKind, requestedTab])

  const switchTab = (next: 'marketplace' | 'browser-extensions' | 'installed') => {
    setTab(next)
    setAddMenuOpen(false)
    setDropActive(false)
    setErrorBanner(null)
    setNoticeBanner(null)
    const nextParams = new URLSearchParams(searchParams)
    if (next === 'installed') {
      nextParams.set('tab', 'installed')
    } else {
      if (next === 'browser-extensions') nextParams.set('tab', next)
      else nextParams.delete('tab')
      nextParams.delete('kind')
    }
    setSearchParams(nextParams, { replace: true })
  }

  const connections: ProjectedMcpConnection[] = useMemo(() => {
    const owners = new Map(installed.extensions.map(extension => [extension.id, extension]))
    const aliases = new Map<string, string[]>()
    for (const item of services.connections) {
      const owner = item.configurationAliasFor
      if (!owner) continue
      const ids = aliases.get(owner)
      if (ids) ids.push(item.serverId)
      else aliases.set(owner, [item.serverId])
    }
    return services.connections
      .filter(item => !item.configurationAliasFor)
      .map(connection => {
        const ownerExt = connection.installationId ? owners.get(connection.installationId) : undefined
        const sepIndex = ownerExt ? connection.name.indexOf(' · ') : -1
        const localizedName =
          ownerExt && sepIndex > 0 ? `${ownerExt.name}${connection.name.slice(sepIndex)}` : connection.name
        return {
          ...connection,
          name: localizedName,
          configurationId: connection.serverId,
          sourceIds: [connection.serverId, ...(aliases.get(connection.serverId) ?? [])],
        }
      })
  }, [installed.extensions, services.connections])

  const connectionsByInstallation = useMemo(() => {
    const grouped = new Map<string, ProjectedMcpConnection[]>()
    for (const connection of connections) {
      if (!connection.installationId) continue
      const group = grouped.get(connection.installationId)
      if (group) group.push(connection)
      else grouped.set(connection.installationId, [connection])
    }
    return grouped
  }, [connections])

  const ownedCompanionConnectionIds = useMemo(() => {
    const owned = new Set<string>()
    for (const ext of installed.extensions) {
      const catalogMatch = findCatalogEntryForInstalled(ext, catalogEntries)
      if (!catalogMatch?.companionMcp?.length) continue
      for (const conn of findCompanionConnectionsForCatalogEntry(catalogMatch, connections)) {
        owned.add(conn.configurationId)
      }
    }
    return owned
  }, [catalogEntries, connections, installed.extensions])

  useEffect(() => {
    if (!requestedPlugin && !requestedAuth) return
    if (installed.loading || !services.loaded) return
    if (requestedAuth) {
      const matchedConn = connections.find(
        conn => conn.serverId === requestedAuth || conn.configurationId === requestedAuth,
      )
      if (matchedConn?.installationId) {
        const ownerExt = installed.extensions.find(ext => ext.id === matchedConn.installationId)
        const catalogEntry = ownerExt ? findCatalogEntryForInstalled(ownerExt, catalogEntries) : undefined
        setDetailTarget({
          kind: 'extension',
          extensionId: matchedConn.installationId,
          ...(catalogEntry ? { catalogEntry } : {}),
          initialTab: 'accounts',
        })
      } else if (matchedConn) {
        const companionOwner = installed.extensions.find(ext => {
          const catalogMatch = findCatalogEntryForInstalled(ext, catalogEntries)
          return findCompanionConnectionsForCatalogEntry(catalogMatch, [matchedConn]).length > 0
        })
        if (companionOwner) {
          const catalogEntry = findCatalogEntryForInstalled(companionOwner, catalogEntries)
          setDetailTarget({
            kind: 'extension',
            extensionId: companionOwner.id,
            ...(catalogEntry ? { catalogEntry } : {}),
            initialTab: 'accounts',
          })
        } else {
          const catalogEntry = findCatalogEntryForConnection(matchedConn, catalogEntries)
          setDetailTarget({
            kind: 'standalone-mcp',
            serverId: matchedConn.configurationId,
            ...(catalogEntry ? { catalogEntry } : {}),
            initialTab: 'accounts',
          })
        }
      } else {
        setConnectionEditor({ serverId: requestedAuth })
      }
    } else if (requestedPlugin) {
      const catalogEntry = findCatalogEntryById(requestedPlugin, catalogEntries)
      if (catalogEntry) {
        const installedMatch = findInstalledForCatalogEntry(catalogEntry, installed.extensions)
        const directConnectionMatch = !installedMatch
          ? findConnectionForCatalogEntry(catalogEntry, connections)
          : undefined
        setDetailTarget(
          installedMatch
            ? {
                kind: 'extension',
                extensionId: installedMatch.id,
                catalogEntry,
                ...(requestedDetailTab ? { initialTab: requestedDetailTab } : {}),
              }
            : directConnectionMatch
              ? {
                  kind: 'standalone-mcp',
                  serverId: directConnectionMatch.configurationId,
                  catalogEntry,
                  ...(requestedDetailTab ? { initialTab: requestedDetailTab } : {}),
                }
              : {
                  kind: 'catalog',
                  entry: catalogEntry,
                  ...(requestedDetailTab ? { initialTab: requestedDetailTab } : {}),
                },
        )
      } else {
        const installedMatch = installed.extensions.find(
          ext => ext.id === requestedPlugin || ext.packageId === requestedPlugin,
        )
        if (installedMatch) {
          setDetailTarget({
            kind: 'extension',
            extensionId: installedMatch.id,
            ...(requestedDetailTab ? { initialTab: requestedDetailTab } : {}),
          })
        }
      }
    }
    const nextParams = new URLSearchParams(searchParams)
    nextParams.delete('plugin')
    nextParams.delete('auth')
    nextParams.delete('section')
    setSearchParams(nextParams, { replace: true })
  }, [
    catalogEntries,
    connections,
    installed.extensions,
    installed.loading,
    requestedAuth,
    requestedDetailTab,
    requestedPlugin,
    searchParams,
    services.loaded,
    setSearchParams,
  ])

  const standaloneMcpConnections = useMemo(
    () => connections.filter(item => !item.installationId && !ownedCompanionConnectionIds.has(item.configurationId)),
    [connections, ownedCompanionConnectionIds],
  )

  const retainedData = useMemo(
    () => (installed.retained ?? []).filter(item => item.hasData),
    [installed.retained],
  )

  const runExtensionOp = useCallback(
    async (operation: () => Promise<ExtensionResult<unknown>>): Promise<boolean> => {
      try {
        const result = await operation()
        if (!result.ok) {
          setErrorBanner(result.error.message)
          return false
        }
        await installed.refresh()
        setErrorBanner(null)
        return true
      } catch (failure) {
        setErrorBanner(failure instanceof Error ? failure.message : String(failure))
        return false
      }
    },
    [installed],
  )

  const handleRefreshAll = async () => {
    if (refreshing) return
    setRefreshing(true)
    setErrorBanner(null)
    try {
      await Promise.all([
        installed.refresh(),
        services.refresh(),
        marketplace.refresh(),
        remoteUpdates.checkAll(),
      ])
    } catch (failure) {
      setErrorBanner(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setRefreshing(false)
    }
  }

  const handleInstallCatalog = async (
    entry: PluginMarketplaceCatalogEntry,
    explicitScope?: PluginInstallScope,
  ) => {
    if (installingId) return
    setInstallingId(entry.id)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const outcome = await installAndAssembleCatalogEntry({
        entry,
        currentSessionId,
        scope: explicitScope ?? resolvePluginInstallScope('marketplace'),
      })
      if (!outcome.ok) {
        setErrorBanner(outcome.message)
        return
      }
      await Promise.all([installed.refresh(), services.refresh()])
      if (outcome.assembled.needsAuthServerId) {
        ui.notify(
          uiText(
            entry.authMode === 'api-key'
              ? '{{name}} 已安装，请前往账号页填写访问令牌。'
              : '{{name}} 已安装，请前往账号页完成登录授权。',
            { name: entry.name },
          ),
        )
        if (outcome.assembled.warning) setNoticeBanner(outcome.assembled.warning)
        setDetailTarget(prev => {
          if (!prev) return null
          const matchesEntry =
            prev.kind === 'catalog'
              ? prev.entry.id === entry.id
              : prev.catalogEntry?.id === entry.id
          return matchesEntry ? { ...prev, initialTab: 'accounts' } : prev
        })
      } else if (outcome.assembled.warning) {
        ui.notify(uiText('{{name}} 已安装（部分组件需关注）。', { name: entry.name }))
        setNoticeBanner(outcome.assembled.warning)
      } else {
        ui.notify(uiText('{{name}} 已安装并启用。', { name: entry.name }))
        setNoticeBanner(uiText('{{name}} 已安装并启用。', { name: entry.name }))
      }
    } catch (failure) {
      setErrorBanner(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setInstallingId(null)
    }
  }

  const handleInstalledFromSourceDialog = async (handoff: InstalledPluginMcpHandoff) => {
    await Promise.all([installed.refresh(), services.refresh()])
    switchTab('installed')
    if (handoff.installationId) {
      setDetailTarget({
        kind: 'extension',
        extensionId: handoff.installationId,
        ...(handoff.needsAuthServerId ? { initialTab: 'accounts' } : {}),
      })
    } else if (handoff.needsAuthServerId) {
      setDetailTarget({
        kind: 'standalone-mcp',
        serverId: handoff.needsAuthServerId,
        initialTab: 'accounts',
      })
    }
  }

  const handleRemoteUpdate = async (
    item: InstalledExtension,
    action: 'check' | ExtensionLocalChangeResolution,
    unlock = false,
  ) => {
    const src = (item.pluginOrigin ?? item.skillOrigin)?.source
    if (!src || src.kind === 'local' || updatePhases.has(item.id) || pendingUpdates.current.has(item.id)) return
    const check = action === 'check' && window.workbench.extensionsCheckRemoteUpdate
    const markPending = (phase: ExtensionRemoteUpdatePhase) => {
      pendingUpdates.current.set(item.id, phase)
      setLocalUpdates(new Map(pendingUpdates.current))
    }
    markPending(check ? 'checking' : 'preparing')
    setUpdateFailure(null)
    setErrorBanner(null)
    setNoticeBanner(null)
    const showReview = (result: ExtensionRemoteUpdateCheckResult | null) => {
      setReview({ target: detailTarget, result })
    }
    const refresh = () => {
      markPending('installing')
      return Promise.all([installed.refresh(), services.refresh()])
    }
    const notify = (message: string) => {
      setNoticeBanner(message)
      ui.notify(message)
    }
    try {
      if (unlock) {
        const unlocked = await window.workbench.extensionsSetUpdatePreferences?.({ extensionId: item.id, updatePolicy: 'manual' })
        if (!unlocked?.ok) throw new Error(unlocked?.error.message ?? uiText('更新未完成'))
        await installed.refresh()
      }
      const request = { extensionId: item.id, ...(src.kind === 'github' && src.ref ? { ref: src.ref } : {}) }
      if (check) {
        const result = await check({ ...request, allowAutoApply: !unlock && item.updatePolicy === 'auto-compatible' })
        if (!result.ok) throw new Error(result.error.message)
        const update = result.value
        if (update.autoApplied) {
          showReview(null)
          await refresh()
          notify(uiText('已自动应用兼容更新至 v{{version}}。', { version: update.latestVersion }))
        } else if (update.status === 'up-to-date') {
          showReview(null)
          notify(uiText('当前已是最新版本（v{{version}}）。', { version: update.currentVersion }))
        } else showReview(update)
        return
      }
      const result = window.workbench.extensionsUpdateFromSource
        ? await window.workbench.extensionsUpdateFromSource({
            ...request,
            ...(action === 'check' ? {} : { localChanges: action }),
          })
        : await window.workbench.extensionsInstallFromSource(src)
      if (!result.ok) throw new Error(result.error.message)
      if (result.value.status !== 'completed') {
        if (result.value.saved) {
          showReview(null)
          await refresh()
        }
        throw new Error(result.value.message ?? uiText('更新未完成'))
      }
      showReview(null)
      await refresh()
      notify(result.value.backupPath
        ? uiText('已更新插件，原本地修改已备份至 {{path}}。', { path: result.value.backupPath })
        : (result.value.message ?? uiText('插件已更新。')))
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure)
      const conflict = message === 'plugin_installation_changed_since_review'
        || message === 'The plugin changed after review; existing files are preserved.'
      if (conflict) {
        showReview(null)
        await Promise.allSettled([installed.refresh(), services.refresh()])
      }
      const reason = conflict
        ? uiText('插件状态已变化，本次更新未覆盖现有内容。请重新检查更新。')
        : message === '该插件正在检查或更新，请稍候。' ? uiText(message) : message
      setUpdateFailure({ id: item.id, message: reason, conflict })
      setErrorBanner(reason)
    } finally {
      pendingUpdates.current.delete(item.id)
      setLocalUpdates(new Map(pendingUpdates.current))
    }
  }

  const handleSetUpdatePreferences = async (
    extensionId: string,
    prefs: Readonly<{ updatePolicy?: ExtensionUpdatePolicy; devAutoReload?: boolean }>,
  ) => {
    if (typeof window.workbench.extensionsSetUpdatePreferences !== 'function') return
    const ok = await runExtensionOp(() =>
      window.workbench.extensionsSetUpdatePreferences!({
        extensionId,
        ...prefs,
      }),
    )
    if (!ok) return
    if (prefs.devAutoReload !== undefined) {
      ui.notify(prefs.devAutoReload ? uiText('已开启开发热重载。') : uiText('已关闭开发热重载。'))
    } else if (prefs.updatePolicy === 'pinned') {
      ui.notify(uiText('已锁定当前版本。'))
    }
  }

  const handleToggleExtension = useCallback(
    async (ext: InstalledExtension) => {
      const nextEnabled = !ext.enabled
      const ok = await runExtensionOp(() =>
        window.workbench.extensionsSetEnabled({ extensionId: ext.id, enabled: nextEnabled }),
      )
      if (!ok) return
      const catalogMatch = findCatalogEntryForInstalled(ext, catalogEntries)
      const companions = findCompanionConnectionsForCatalogEntry(catalogMatch, connections)
      if (companions.length > 0) {
        for (const conn of companions) {
          if (conn.enabled === nextEnabled) continue
          await services
            .run({
              action: conn.transport === 'stdio' ? 'stdio' : 'mcp',
              serverId: conn.serverId,
              enabled: nextEnabled,
            })
            .catch(() => undefined)
        }
        await services.refresh()
      }
    },
    [catalogEntries, connections, runExtensionOp, services],
  )

  const handleUninstallExtension = useCallback(
    async (ext: InstalledExtension, keepData?: boolean): Promise<boolean> => {
      const catalogMatch = findCatalogEntryForInstalled(ext, catalogEntries)
      const companions = findCompanionConnectionsForCatalogEntry(catalogMatch, connections)
      const ok = await runExtensionOp(() =>
        window.workbench.extensionsUninstall({
          extensionId: ext.id,
          ...(keepData !== undefined ? { keepData } : {}),
        }),
      )
      if (ok && companions.length > 0) {
        for (const conn of companions) {
          if (conn.removable) {
            await services.run({ action: 'delete', serverId: conn.serverId }).catch(() => undefined)
          } else if (conn.enabled) {
            await services
              .run({
                action: conn.transport === 'stdio' ? 'stdio' : 'mcp',
                serverId: conn.serverId,
                enabled: false,
              })
              .catch(() => undefined)
          }
        }
        await services.refresh()
      }
      return ok
    },
    [catalogEntries, connections, runExtensionOp, services],
  )

  const parsedQuery = useMemo(() => parsePluginSearchQuery(query), [query])

  const tieredMatches = useMemo(
    () => searchAndTierCatalog(catalogEntries, parsedQuery, rules, uiText),
    [catalogEntries, parsedQuery, rules, uiText],
  )

  const isCatalogEntryAdded = useCallback(
    (entry: PluginMarketplaceCatalogEntry) =>
      Boolean(
        findInstalledForCatalogEntry(entry, installed.extensions)
        || findConnectionForCatalogEntry(entry, connections),
      ),
    [connections, installed.extensions],
  )

  const hasUpdatedAtEntries = useMemo(
    () => catalogEntries.some(item => parseCatalogEntryUpdatedAtMs(item.updatedAt) !== undefined),
    [catalogEntries],
  )
  const effectiveMarketView = marketView === 'recent' && !hasUpdatedAtEntries ? 'all' : marketView
  const availableCapabilities = useMemo(
    () =>
      PLUGIN_MARKETPLACE_CAPABILITY_FILTERS.filter(
        cap =>
          cap === 'mcp'
          || cap === 'skill'
          || cap === marketCapability
          || catalogEntries.some(entry => catalogEntryMatchesCapability(entry, cap)),
      ),
    [catalogEntries, marketCapability],
  )

  const matchesCatalogFilters = useCallback(
    (item: PluginMarketplaceCatalogEntry) => {
      if (marketCapability !== 'all' && !catalogEntryMatchesCapability(item, marketCapability)) return false
      if (marketStatus === 'not-installed' && isCatalogEntryAdded(item)) return false
      if (marketStatus === 'installed' && !isCatalogEntryAdded(item)) return false
      if (marketStatus === 'no-auth' && item.authMode !== 'none') return false
      return true
    },
    [isCatalogEntryAdded, marketCapability, marketStatus],
  )

  const filteredPrimaryCatalog = useMemo(
    () => tieredMatches.primary.filter(matchesCatalogFilters),
    [matchesCatalogFilters, tieredMatches.primary],
  )
  const filteredRelatedCatalog = useMemo(
    () => tieredMatches.related.filter(matchesCatalogFilters),
    [matchesCatalogFilters, tieredMatches.related],
  )

  const filteredCatalog = useMemo(() => {
    const scoped = [...filteredPrimaryCatalog, ...filteredRelatedCatalog]
    if (effectiveMarketView === 'hot') return scoped.filter(item => item.hotRank).sort((a, b) => a.hotRank! - b.hotRank!)
    if (effectiveMarketView === 'recent') {
      return [...scoped].sort((a, b) => {
        const diff = (parseCatalogEntryUpdatedAtMs(b.updatedAt) ?? -Infinity) - (parseCatalogEntryUpdatedAtMs(a.updatedAt) ?? -Infinity)
        return diff !== 0 ? diff : a.name.localeCompare(b.name, locale)
      })
    }
    if (effectiveMarketView !== 'favorites') return scoped
    const byId = new Map(scoped.map(item => [item.id, item]))
    return favorites.items.flatMap(({ id }) => byId.get(id) ?? [])
  }, [effectiveMarketView, favorites.items, filteredPrimaryCatalog, filteredRelatedCatalog, locale])
  const missingFavorites = useMemo(() => {
    if (
      effectiveMarketView !== 'favorites'
      || marketCapability !== 'all'
      || (marketStatus !== 'all' && marketStatus !== 'not-installed')
      || parsedQuery.hasStructuredFilters
      || (!marketplace.snapshot && window.workbench?.extensionsMarketplaceRead)
    ) return []
    const ids = new Set(catalogEntries.map(entry => entry.id))
    return favorites.items.filter(item => !ids.has(item.id) && item.name.normalize('NFKC').toLowerCase().includes(parsedQuery.normalizedFreeText))
  }, [catalogEntries, effectiveMarketView, favorites.items, marketCapability, marketStatus, marketplace.snapshot, parsedQuery])

  const installedExtensionMatchesKind = useCallback(
    (item: InstalledExtension, kind: Exclude<InstalledKindFilter, 'all'>): boolean => {
      if (kind === 'app') return item.contributes.apps.length > 0
      if (kind === 'tool') return Boolean(item.contributes.tools?.length)
      if (kind === 'mcp') {
        return Boolean(
          item.bundledCapabilities.mcp
          || findCompanionConnectionsForCatalogEntry(findCatalogEntryForInstalled(item, catalogEntries), connections).length,
        )
      }
      if (kind === 'skill') return Boolean(item.bundledCapabilities.skills || item.contributes.skills?.length)
      if (kind === 'prompt') {
        return Boolean(item.contributes.promptModules?.length || item.contributes.sessionProfiles?.length || item.contributes.agents?.length)
      }
      if (kind === 'provider') return Boolean(item.contributes.providerAdapters?.length)
      if (kind === 'hook') return Boolean(item.contributes.hooks?.length)
      if (kind === 'theme') return Boolean(item.contributes.themes.length || hasSkin(item))
      if (kind === 'language') return Boolean(item.contributes.languagePacks?.length)
      return true
    },
    [catalogEntries, connections],
  )

  const availableInstalledKinds = useMemo(
    () =>
      INSTALLED_KIND_ORDER.filter(
        kind =>
          kind === installedKind
          || (kind === 'mcp' && standaloneMcpConnections.length > 0)
          || installed.extensions.some(item => installedExtensionMatchesKind(item, kind)),
      ),
    [installed.extensions, installedExtensionMatchesKind, installedKind, standaloneMcpConnections.length],
  )

  const filteredInstalledExtensions = useMemo(() => {
    return installed.extensions
      .filter(item => {
        if (installedKind !== 'all' && !installedExtensionMatchesKind(item, installedKind)) return false
        const catalogMatch = findCatalogEntryForInstalled(item, catalogEntries)
        return matchesInstalledExtensionQuery(item, catalogMatch, parsedQuery)
      })
      .sort((left, right) => left.name.localeCompare(right.name, locale))
  }, [catalogEntries, installed.extensions, installedExtensionMatchesKind, installedKind, locale, parsedQuery])

  const filteredStandaloneMcp = useMemo(() => {
    if (installedKind !== 'all' && installedKind !== 'mcp') return []
    return standaloneMcpConnections.filter(item => {
      const catalogMatch = findCatalogEntryForConnection(item, catalogEntries)
      return matchesStandaloneMcpQuery(item, catalogMatch, parsedQuery)
    })
  }, [catalogEntries, installedKind, parsedQuery, standaloneMcpConnections])

  const totalInstalledCount = installed.extensions.length + standaloneMcpConnections.length
  const enabledInstalledCount =
    installed.extensions.filter(item => item.enabled).length
    + standaloneMcpConnections.filter(item => item.enabled).length

  const detailScopeControl = <PluginScopeSelect scope={detailScope} onChange={setDetailScope} sessionId={currentSessionId}
    extensions={installed.extensions} disabled={Boolean(installingId)} />
  const modalOpen = Boolean(sourceDialogOpen || connectionEditor || detailTarget || discoveryOpen)
  const clearDropActive = useCallback(() => setDropActive(false), [])
  useGlobalDragReset(dropActive, clearDropActive)

  const renderMarketplaceCard = (entry: PluginMarketplaceCatalogEntry) => {
    const installedMatch = findInstalledForCatalogEntry(entry, installed.extensions)
    const directConnectionMatch = !installedMatch ? findConnectionForCatalogEntry(entry, connections) : undefined
    const companionMatches = findCompanionConnectionsForCatalogEntry(entry, connections)
    const isAdded = Boolean(installedMatch || directConnectionMatch)
    const ownedMcp = [
      ...(installedMatch
        ? connectionsByInstallation.get(installedMatch.id) ?? []
        : directConnectionMatch
          ? [directConnectionMatch]
          : []),
      ...companionMatches,
    ].filter((conn, idx, arr) => arr.findIndex(other => other.configurationId === conn.configurationId) === idx)
    const pendingAuthMcp = ownedMcp.find(
      conn => isConnectionPendingAuth(conn) || isConnectionAuthInProgress(conn),
    )
    const isInstalling = installingId === entry.id
    const openDetailTarget = (initialTab?: DetailTabId): PluginDetailTarget =>
      installedMatch
        ? { kind: 'extension', extensionId: installedMatch.id, catalogEntry: entry, ...(initialTab ? { initialTab } : {}) }
        : directConnectionMatch
          ? {
              kind: 'standalone-mcp',
              serverId: directConnectionMatch.configurationId,
              catalogEntry: entry,
              ...(initialTab ? { initialTab } : {}),
            }
          : { kind: 'catalog', entry, ...(initialTab ? { initialTab } : {}) }

    const pendingAuthLabel = pendingAuthMcp ? uiText(pendingAuthPillLabelKey(pendingAuthMcp, entry)) : null
    const distinctAuthor = distinctContributorLabel(entry.name, entry.author)
    const captionLabels = {
      tool: text('工具 ·', 'Tool ·'),
      source: text('来源 ·', 'Source ·'),
      alias: text('别名 ·', 'Alias ·'),
    }

    return (
      <div key={entry.id} className="hbs-plugins-row">
        <button
          type="button"
          className="hbs-plugins-row-trigger"
          onClick={() => setDetailTarget(openDetailTarget())}
        >
          <PluginGlyphIcon
            iconUrl={installedMatch?.iconUrl ?? entry.iconUrl}
            iconDarkUrl={installedMatch?.iconDarkUrl ?? entry.iconDarkUrl}
            glyph={entry.iconGlyph}
            accent={entry.iconAccent}
            size={40}
          />
          <div className="hbs-plugins-row-body">
            <div className="hbs-plugins-row-top">
              <span className="hbs-plugins-row-name">{renderHighlightedText(entry.name, parsedQuery.highlightTerms)}</span>
              {distinctAuthor && (
                <span className="hbs-plugins-row-author">{renderHighlightedText(distinctAuthor, parsedQuery.highlightTerms)}</span>
              )}
              <span className="hbs-plugins-badge">{entry.capabilities.map(cap => uiText(cap)).join(' · ')}</span>
              {!isAdded && entry.authMode === 'oauth' && (
                <span className="hbs-plugins-badge hbs-plugins-badge-accent">{uiText('需登录')}</span>
              )}
              {!isAdded && entry.authMode === 'api-key' && (
                <span className="hbs-plugins-badge hbs-plugins-badge-accent">{uiText('需令牌')}</span>
              )}
              {!isAdded && entry.authMode === 'local-app' && (
                <span className="hbs-plugins-badge">{uiText('桌面端')}</span>
              )}
            </div>
            <span className="hbs-plugins-row-desc" title={uiText(entry.summary)}>
              {resolveCatalogCardDescription(entry, parsedQuery.highlightTerms, uiText, captionLabels)}
            </span>
          </div>
        </button>

        <div className="hbs-plugins-row-actions">
          <button type="button" className="hbs-plugins-icon-btn"
            aria-pressed={favorites.ids.has(entry.id)}
            aria-label={(favorites.ids.has(entry.id) ? text('取消收藏', 'Remove favorite') : text('收藏', 'Favorite')) + ' ' + entry.name}
            onClick={() => favorites.toggle(entry)}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8"
              fill={favorites.ids.has(entry.id) ? 'currentColor' : 'none'} strokeLinejoin="round">
              <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z" />
            </svg>
          </button>
          {isAdded ? (
            pendingAuthMcp && pendingAuthLabel ? (
              <button
                type="button"
                className="hbs-plugins-auth-pill"
                aria-label={`${pendingAuthLabel} ${entry.name}`}
                onClick={() => setDetailTarget(openDetailTarget('accounts'))}
              >
                {pendingAuthLabel}
              </button>
            ) : (
              <button
                type="button"
                className="hbs-plugins-plus-btn"
                aria-label={`${entry.name} ${uiText('已安装，查看详情')}`}
                onClick={() => setDetailTarget(openDetailTarget())}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              </button>
            )
          ) : (
            <button
              type="button"
              className="hbs-plugins-plus-btn"
              disabled={Boolean(installingId)}
              aria-label={`${uiText('安装')} ${entry.name}`}
              onClick={() => {
                void handleInstallCatalog(entry)
              }}
            >
              {isInstalling ? (
                <svg aria-hidden="true" className="hbs-plugins-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 5v14" />
                  <path d="M5 12h14" />
                </svg>
              )}
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      className="hbs-plugins-page"
      onDragOver={
        !isBrowser && !modalOpen
          ? event => {
              if (!hasDroppedFiles(event.dataTransfer)) return
              event.preventDefault()
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
              setDropActive(true)
            }
          : undefined
      }
      onDragLeave={
        !isBrowser && !modalOpen
          ? event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                setDropActive(false)
              }
            }
          : undefined
      }
      onDrop={
        !isBrowser && !modalOpen
          ? event => {
              setDropActive(false)
              const files = Array.from(event.dataTransfer?.files ?? [])
              if (!files.length || !window.workbench.extensionsInstallFromDroppedFile) return
              event.preventDefault()
              event.stopPropagation()
              for (const file of files) {
                void runExtensionOp(() => window.workbench.extensionsInstallFromDroppedFile!(file)).then(ok => {
                  if (ok) switchTab('installed')
                })
              }
            }
          : undefined
      }
    >
      {dropActive && !modalOpen && (
        <div
          data-hbs-page-dropzone="1"
          aria-hidden="true"
          style={{
            position: 'fixed',
            inset: '52px 16px 16px 62px',
            zIndex: 30,
            pointerEvents: 'none',
            borderRadius: 12,
            border: '1.5px dashed var(--accent)',
            background: 'color-mix(in srgb, color-mix(in srgb, var(--surface-1) 90%, var(--accent) 10%) 78%, transparent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--accent)',
            fontSize: 13,
            fontWeight: 500,
          }}
        >
          {uiText('松开安装本地扩展包 (文件夹 / .zip)')}
        </div>
      )}

      <div className="hbs-plugins-inner">
        <header className="hbs-plugins-header">
          <div className="hbs-plugins-title-group">
            <h1 className="hbs-plugins-title">{uiText('插件')}</h1>
          </div>

          <div className="hbs-plugins-toolbar">
            <SearchField id={searchInputId} shellClassName="hbs-plugins-search-wrap"
              aria-label={uiText(isBrowser ? '搜索浏览器扩展' : '搜索插件')} placeholder={uiText(isBrowser ? '搜索浏览器扩展…' : '搜索插件…')}
              value={isBrowser ? browserQuery : query} onValueChange={isBrowser ? setBrowserQuery : setQuery} />
            {!isBrowser && <button type="button" className="hbs-plugins-icon-btn" aria-label={text('能力发现', 'Capability discovery')}
              data-hbs-tooltip={text('能力发现', 'Capability discovery')} onClick={() => setDiscoveryOpen(true)}>
              <Settings2 size={15} aria-hidden="true" />
            </button>}

            <button
              type="button"
              className="hbs-plugins-icon-btn"
              disabled={isBrowser ? !!browser.busy : refreshing || marketplace.refreshing || remoteUpdates.checking}
              aria-label={uiText('刷新插件状态')}
              onClick={() => {
                if (isBrowser) void browser.run('refresh')
                else void handleRefreshAll()
              }}
            >
              <svg
                aria-hidden="true"
                className={(isBrowser ? browser.busy === 'refresh' : refreshing || marketplace.refreshing || remoteUpdates.checking) ? 'hbs-plugins-spin' : undefined}
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
            </button>

            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="hbs-plugins-add-btn"
                aria-expanded={addMenuOpen}
                aria-haspopup="menu"
                onClick={() => setAddMenuOpen(open => !open)}
              >
                <span>{uiText('添加')}</span>
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              {addMenuOpen && (
                <AnchoredPopup
                  align="end"
                  side="bottom"
                  role="menu"
                  onDismiss={() => setAddMenuOpen(false)}
                  style={{
                    width: 224,
                    padding: 5,
                    borderRadius: 11,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-elevated)',
                    boxShadow: 'var(--shadow-pop)',
                  }}
                >
                  {isBrowser ? browser.actions.map(action => <button type="button" role="menuitem" key={action.label}
                    disabled={!browser.enabled || !!browser.busy} className="hbs-plugins-menu-item"
                    onClick={() => { setAddMenuOpen(false); action.click() }}>{action.label}</button>) : <>
                  <button
                    type="button"
                    role="menuitem"
                    className="hbs-plugins-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false)
                      setSourceDialogOpen(true)
                    }}
                  >
                    <span>{t('tools.installGithub')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="hbs-plugins-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false)
                      void runExtensionOp(() => window.workbench.extensionsInstallFromPicker()).then(ok => {
                        if (ok) switchTab('installed')
                      })
                    }}
                  >
                    <span>{t('tools.installLocal')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="hbs-plugins-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false)
                      setConnectionEditor({})
                    }}
                  >
                    <span>{t('tools.addMcp')}</span>
                  </button>
                  </>}
                </AnchoredPopup>
              )}
            </div>
          </div>
        </header>

        <nav className="hbs-plugins-subbar" aria-label={uiText('插件视图与分类')}>
          <div className="hbs-plugins-seg">
            <button
              type="button"
              className="hbs-plugins-seg-btn"
              aria-pressed={tab === 'marketplace'}
              onClick={() => switchTab('marketplace')}
            >
              <span>{uiText('HBS 市场')}</span>
            </button>
            <button type="button" className="hbs-plugins-seg-btn" aria-pressed={isBrowser} onClick={() => switchTab('browser-extensions')}>
              <span>{uiText('浏览器扩展')}</span>
              {browser.count > 0 && <span style={{ fontSize: 11, opacity: 0.72 }}>{browser.count}</span>}
            </button>
            <button
              type="button"
              className="hbs-plugins-seg-btn"
              aria-pressed={tab === 'installed'}
              onClick={() => switchTab('installed')}
            >
              <span>{uiText('已安装')}</span>
              <span style={{ fontSize: 11, opacity: 0.72 }}>{totalInstalledCount}</span>
              {remoteUpdates.availableCount > 0 && (
                <span
                  className="hbs-plugins-badge hbs-plugins-badge-accent"
                  title={uiText('有 {{count}} 个插件可更新', { count: remoteUpdates.availableCount })}
                >
                  {uiText('{{count}} 可更新', { count: remoteUpdates.availableCount })}
                </span>
              )}
            </button>
          </div>

          {isBrowser && browser.enabled && <div className="hbs-browser-shortcuts">
            {browser.actions.slice(0, 2).map(({ label, icon: Glyph, click }) => <button key={label} type="button"
              className="hbs-plugin-btn" disabled={!!browser.busy} onClick={click}><Glyph aria-hidden="true" size={14} />{label}</button>)}
          </div>}
          {tab === 'marketplace' && (
            <div className="hbs-discovery-controls">
              <ThemedSelect
                aria-label={text('市场筛选', 'Marketplace filter')}
                data-active-filter={effectiveMarketView !== 'all' ? 'true' : undefined}
                value={effectiveMarketView}
                onChange={event => setMarketView(event.target.value as 'all' | 'hot' | 'recent' | 'favorites')}
              >
                <option value="all">{text('全部推荐', 'Featured & categories')}</option>
                <option value="hot">{text('热门排行', 'Popular')}</option>
                {hasUpdatedAtEntries && <option value="recent">{text('最近更新', 'Recently updated')}</option>}
                <option value="favorites">{text('我的收藏', 'Favorites')} ({favorites.items.length})</option>
              </ThemedSelect>
              <ThemedSelect
                aria-label={text('类型筛选', 'Type filter')}
                data-active-filter={marketCapability !== 'all' ? 'true' : undefined}
                value={marketCapability}
                onChange={event => setMarketCapability(event.target.value as 'all' | PluginMarketplaceCapabilityFilter)}
              >
                <option value="all">{text('全部类型', 'All types')}</option>
                {availableCapabilities.map(cap => (
                  <option key={cap} value={cap}>
                    {cap === 'mcp' ? 'MCP'
                      : cap === 'skill' ? 'Skill'
                        : cap === 'tool' ? uiText('工具')
                          : cap === 'app' ? t('tools.extensionKind.app')
                            : cap === 'theme' ? uiText('主题')
                              : cap === 'language' ? uiText('语言包')
                                : cap === 'prompt' ? text('提示词', 'Prompts')
                                  : cap === 'hook' ? text('钩子', 'Hooks')
                                    : text('渠道适配', 'Providers')}
                  </option>
                ))}
              </ThemedSelect>
              <ThemedSelect
                aria-label={text('状态筛选', 'Status filter')}
                data-active-filter={marketStatus !== 'all' ? 'true' : undefined}
                value={marketStatus}
                onChange={event => setMarketStatus(event.target.value as 'all' | 'not-installed' | 'installed' | 'no-auth')}
              >
                <option value="all">{text('全部状态', 'All statuses')}</option>
                <option value="not-installed">{text('未安装', 'Not installed')}</option>
                <option value="installed">{text('已安装', 'Installed')}</option>
                <option value="no-auth">{text('免登录', 'No sign-in')}</option>
              </ThemedSelect>
            </div>
          )}
          {tab === 'installed' && (
            <div className="hbs-plugins-pills">
              {(['all', ...availableInstalledKinds] as const).map(id => {
                const label =
                  id === 'all' ? uiText('全部')
                    : id === 'app' ? t('tools.extensionKind.app')
                      : id === 'tool' ? uiText('工具')
                        : id === 'mcp' ? 'MCP'
                          : id === 'skill' ? 'Skill'
                            : id === 'prompt' ? text('提示词', 'Prompts')
                              : id === 'provider' ? text('渠道适配', 'Providers')
                                : id === 'hook' ? text('钩子', 'Hooks')
                                  : id === 'theme' ? uiText('主题')
                                    : uiText('语言包')
                return (
                  <button
                    key={id}
                    type="button"
                    className="hbs-plugins-pill"
                    aria-pressed={installedKind === id}
                    onClick={() => setInstalledKind(id)}
                  >
                    {label}
                  </button>
                )
              })}
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)', marginLeft: 4 }}>
                {uiText('{{active}} / {{total}} 已启用', {
                  active: enabledInstalledCount,
                  total: totalInstalledCount,
                })}
              </span>
            </div>
          )}
        </nav>

        {!isBrowser && (errorBanner || installed.error || services.error) && (
          <div role="alert" className="hbs-plugins-banner hbs-plugins-banner-error">
            <span>{errorBanner ?? installed.error ?? services.error}</span>
          </div>
        )}

        {!isBrowser && noticeBanner && !errorBanner && (
          <div role="status" className="hbs-plugins-banner">
            <span>{noticeBanner}</span>
          </div>
        )}

        {!isBrowser && installed.unavailableInstallations > 0 && (
          <div className="hbs-plugins-banner">
            <span>{uiText('部分插件安装记录无法读取，原数据已保留。')}</span>
          </div>
        )}

        <main className="hbs-plugins-main">
          {isBrowser ? <BrowserExtensionsSection model={browser} query={browserQuery.trim().normalize('NFKC').toLowerCase()} /> : tab === 'marketplace' ? (
            <>
              {missingFavorites.map(item => (
                <div key={item.id} className="hbs-plugins-row">
                  <span className="hbs-plugins-row-body">{item.name} · {text('暂不可用', 'Unavailable')}</span>
                  <button type="button" className="hbs-plugin-btn" onClick={() => favorites.toggle(item)}>{text('取消收藏', 'Remove favorite')}</button>
                </div>
              ))}
              {filteredCatalog.length === 0 ? (
                missingFavorites.length === 0 && <div className="hbs-plugins-empty">
                  {effectiveMarketView === 'favorites' ? text('没有匹配的收藏。点击插件旁的书签即可收藏。', 'No matching favorites. Select a bookmark to save a plugin.')
                    : effectiveMarketView === 'hot' ? text('暂无匹配的热门插件。', 'No matching ranked plugins.')
                      : uiText('没有匹配的市场插件，也可点击右上角「添加」直接输入 GitHub 仓库或本地目录安装。')}
                </div>
              ) : parsedQuery.hasQuery && effectiveMarketView === 'all' ? (
                filteredPrimaryCatalog.length > 0 && filteredRelatedCatalog.length > 0 ? (
                  <>
                    <section className="hbs-plugins-shelf" data-search-tier="primary">
                      <div className="hbs-plugins-shelf-head">
                        <h2 className="hbs-plugins-shelf-title">{text('最佳匹配', 'Best matches')}</h2>
                        <span className="hbs-plugins-shelf-sub">{filteredPrimaryCatalog.length}</span>
                      </div>
                      <PluginGrid count={filteredPrimaryCatalog.length} findActive={findActive} modalOpen={modalOpen}>
                        {index => renderMarketplaceCard(filteredPrimaryCatalog[index]!)}
                      </PluginGrid>
                    </section>
                    <section className="hbs-plugins-shelf" data-search-tier="related">
                      <div className="hbs-plugins-shelf-head">
                        <h2 className="hbs-plugins-shelf-title">{text('相关能力与工具', 'Related capabilities & tools')}</h2>
                        <span className="hbs-plugins-shelf-sub">{filteredRelatedCatalog.length}</span>
                      </div>
                      <PluginGrid count={filteredRelatedCatalog.length} findActive={findActive} modalOpen={modalOpen}>
                        {index => renderMarketplaceCard(filteredRelatedCatalog[index]!)}
                      </PluginGrid>
                    </section>
                  </>
                ) : filteredPrimaryCatalog.length === 0 && filteredRelatedCatalog.length > 0 ? (
                  <section className="hbs-plugins-shelf" data-search-tier="related">
                    <div className="hbs-plugins-shelf-head">
                      <h2 className="hbs-plugins-shelf-title">{text('相关能力与工具', 'Related capabilities & tools')}</h2>
                      <span className="hbs-plugins-shelf-sub">{filteredRelatedCatalog.length}</span>
                    </div>
                    <PluginGrid count={filteredRelatedCatalog.length} findActive={findActive} modalOpen={modalOpen}>
                      {index => renderMarketplaceCard(filteredRelatedCatalog[index]!)}
                    </PluginGrid>
                  </section>
                ) : (
                  <section className="hbs-plugins-shelf" data-search-tier="primary">
                    <PluginGrid count={filteredPrimaryCatalog.length} findActive={findActive} modalOpen={modalOpen}>
                      {index => renderMarketplaceCard(filteredPrimaryCatalog[index]!)}
                    </PluginGrid>
                  </section>
                )
              ) : parsedQuery.hasQuery || effectiveMarketView !== 'all' || marketCapability !== 'all' || marketStatus !== 'all' ? (
                <section className="hbs-plugins-shelf">
                  <PluginGrid count={filteredCatalog.length} findActive={findActive} modalOpen={modalOpen}>
                    {index => renderMarketplaceCard(filteredCatalog[index]!)}
                  </PluginGrid>
                </section>
              ) : (
                PLUGIN_MARKETPLACE_SHELVES.map(shelf => {
                  const shelfItems = getCatalogEntriesForShelf(shelf.id, filteredCatalog)
                  if (shelfItems.length === 0) return null
                  const canCollapse = shelfItems.length > MARKETPLACE_SHELF_COLLAPSED_LIMIT
                  const isExpanded = Boolean(expandedShelves[shelf.id])
                  const visibleItems =
                    canCollapse && !isExpanded
                      ? shelfItems.slice(0, MARKETPLACE_SHELF_COLLAPSED_LIMIT)
                      : shelfItems
                  return (
                    <section key={shelf.id} className="hbs-plugins-shelf">
                      <div className="hbs-plugins-shelf-head">
                        <h2 className="hbs-plugins-shelf-title">
                          {uiText(shelf.title)}
                        </h2>
                        {canCollapse && (
                          <button
                            type="button"
                            className="hbs-plugins-shelf-toggle"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedShelves(prev => ({
                                ...prev,
                                [shelf.id]: !prev[shelf.id],
                              }))
                            }
                          >
                            <span>
                              {isExpanded
                                ? uiText('收起')
                                : uiText('展开全部 ({{count}})', { count: shelfItems.length })}
                            </span>
                            <svg
                              aria-hidden="true"
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              style={{
                                transform: isExpanded ? 'rotate(180deg)' : 'none',
                                transition: 'transform 140ms ease',
                              }}
                            >
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                        )}
                      </div>
                      <PluginGrid count={visibleItems.length} findActive={findActive} modalOpen={modalOpen}>
                        {index => renderMarketplaceCard(visibleItems[index]!)}
                      </PluginGrid>
                    </section>
                  )
                })
              )}
              <footer className="hbs-plugins-disclaimer">
                {uiText(
                  '第三方插件与标准 MCP 服务由各自作者或服务提供方独立维护，安装时直接从上游公开源获取或连接对应服务端点。HBS 不控制第三方服务的可用性、功能或数据政策，请在使用前核对来源与授权范围。',
                )}
              </footer>
            </>
          ) : (
            <>
              {filteredInstalledExtensions.length === 0 && filteredStandaloneMcp.length === 0 ? (
                <div className="hbs-plugins-empty">{uiText('没有匹配的已装扩展')}</div>
              ) : (
                <section className="hbs-plugins-shelf">
                  <PluginGrid count={filteredInstalledExtensions.length + filteredStandaloneMcp.length} findActive={findActive} modalOpen={modalOpen}>
                    {index => {
                      const item = filteredInstalledExtensions[index]
                      if (item) {
                        const catalogMatch = findCatalogEntryForInstalled(item, catalogEntries)
                        const phase = updatePhases.get(item.id)
                        const cachedUpdate = remoteUpdates.updatesById[item.id]
                        const companionMcp = findCompanionConnectionsForCatalogEntry(catalogMatch, connections)
                        const kinds = extensionKindLabels(item, t('tools.extensionKind.app'), uiText, text('钩子', 'Hook'))
                        if (companionMcp.length > 0 && !kinds.includes('MCP')) kinds.push('MCP')
                        const installedAuthor = installedDistinctContributor(item, catalogMatch)
                        const installedSummary = item.description?.split('。')[0] || item.packageId
                        const ownedMcp = [
                          ...(connectionsByInstallation.get(item.id) ?? []),
                          ...companionMcp,
                        ]
                        const pendingAuth = ownedMcp.find(
                          conn => isConnectionPendingAuth(conn) || isConnectionAuthInProgress(conn),
                        )
                        const pendingAuthLabel = pendingAuth ? uiText(pendingAuthPillLabelKey(pendingAuth, catalogMatch)) : null
                        return (
                          <div key={item.id} className="hbs-plugins-row">
                            <button
                              type="button"
                              className="hbs-plugins-row-trigger"
                              onClick={() =>
                                setDetailTarget({
                                  kind: 'extension',
                                  extensionId: item.id,
                                  ...(catalogMatch ? { catalogEntry: catalogMatch } : {}),
                                })
                              }
                            >
                              <PluginGlyphIcon
                                iconUrl={item.iconUrl}
                                iconDarkUrl={item.iconDarkUrl}
                                glyph={
                                  catalogMatch?.iconGlyph
                                  ?? resolveExtensionCategoryGlyph(item, { hasCompanionMcp: companionMcp.length > 0 })
                                }
                                accent={catalogMatch?.iconAccent}
                                size={40}
                              />
                              <div className="hbs-plugins-row-body">
                                <div className="hbs-plugins-row-top">
                                  <span className="hbs-plugins-row-name">{renderHighlightedText(item.name, parsedQuery.highlightTerms)}</span>
                                  {installedAuthor && (
                                    <span className="hbs-plugins-row-author">{renderHighlightedText(installedAuthor, parsedQuery.highlightTerms)}</span>
                                  )}
                                  <span className="hbs-plugins-badge">
                                    {kinds.join(' · ') || uiText('扩展')}
                                  </span>
                                  {item.devAutoReload && (
                                    <span className="hbs-plugins-badge">{uiText('热重载')}</span>
                                  )}
                                  {item.updatePolicy === 'pinned' && (
                                    <span className="hbs-plugins-badge">{uiText('已锁定')}</span>
                                  )}
                                  {!phase && cachedUpdate?.status === 'update-available' && (
                                    <span
                                      className="hbs-plugins-badge hbs-plugins-badge-accent"
                                      title={uiText('发现新版本 v{{version}}', { version: cachedUpdate.latestVersion })}
                                    >
                                      {uiText('可更新')}
                                    </span>
                                  )}
                                  {item.contributes.hostRuntime && (
                                    <span className="hbs-plugins-badge hbs-plugins-badge-warn">
                                      {uiText('需更新')}
                                    </span>
                                  )}
                                </div>
                                {phase ? <PluginUpdateProgress phase={phase} compact /> : (
                                  <span className="hbs-plugins-row-desc" title={installedSummary}>
                                    {renderHighlightedText(excerptAroundMatch(installedSummary, parsedQuery.highlightTerms), parsedQuery.highlightTerms)}
                                  </span>
                                )}
                              </div>
                            </button>

                            <div className="hbs-plugins-row-actions">
                              {pendingAuth && pendingAuthLabel && (
                                <button
                                  type="button"
                                  className="hbs-plugins-auth-pill"
                                  aria-label={`${pendingAuthLabel} ${item.name}`}
                                  onClick={() =>
                                    setDetailTarget({
                                      kind: 'extension',
                                      extensionId: item.id,
                                      ...(catalogMatch ? { catalogEntry: catalogMatch } : {}),
                                      initialTab: 'accounts',
                                    })
                                  }
                                >
                                  {pendingAuthLabel}
                                </button>
                              )}
                              <button
                                type="button"
                                role="switch"
                                className="hbs-plugins-switch"
                                aria-checked={item.enabled}
                                disabled={!!phase}
                                aria-label={`${item.enabled ? uiText('停用') : uiText('启用')} ${item.name}`}
                                onClick={() => {
                                  void handleToggleExtension(item)
                                }}
                              >
                                <span className="hbs-plugins-switch-track">
                                  <span className="hbs-plugins-switch-thumb" />
                                </span>
                              </button>
                            </div>
                          </div>
                        )
                      }
                      const conn = filteredStandaloneMcp[index - filteredInstalledExtensions.length]!
                      const catalogMatch = findCatalogEntryForConnection(conn, catalogEntries)
                      const failure = conn.sourceIds.map(id => services.connectionErrors[id]).find(Boolean)
                      const needsAuth = isConnectionPendingAuth(conn) || isConnectionAuthInProgress(conn)
                      const pendingAuthLabel = needsAuth ? uiText(pendingAuthPillLabelKey(conn, catalogMatch)) : null
                      const busy = services.isServerBusy(conn.serverId)
                      return (
                        <div key={conn.configurationId} className="hbs-plugins-row">
                          <button
                            type="button"
                            className="hbs-plugins-row-trigger"
                            onClick={() =>
                              setDetailTarget({
                                kind: 'standalone-mcp',
                                serverId: conn.configurationId,
                                ...(catalogMatch ? { catalogEntry: catalogMatch } : {}),
                              })
                            }
                          >
                            <PluginGlyphIcon
                              glyph={catalogMatch?.iconGlyph ?? 'mcp'}
                              accent={catalogMatch?.iconAccent}
                              size={40}
                            />
                            <div className="hbs-plugins-row-body">
                              <div className="hbs-plugins-row-top">
                                <span className="hbs-plugins-row-name">{renderHighlightedText(conn.name, parsedQuery.highlightTerms)}</span>
                                {distinctContributorLabel(conn.name, catalogMatch?.author) && (
                                  <span className="hbs-plugins-row-author">
                                    {renderHighlightedText(distinctContributorLabel(conn.name, catalogMatch?.author)!, parsedQuery.highlightTerms)}
                                  </span>
                                )}
                                <span className="hbs-plugins-badge">MCP</span>
                                {failure && !needsAuth && (
                                  <span className="hbs-plugins-badge hbs-plugins-badge-warn">
                                    {t('tools.connectionFailed')}
                                  </span>
                                )}
                              </div>
                              <span className="hbs-plugins-row-desc">
                                {renderHighlightedText(
                                  excerptAroundMatch(
                                    catalogMatch ? uiText(catalogMatch.summary) : conn.transport === 'stdio' ? t('tools.localMcp') : conn.url,
                                    parsedQuery.highlightTerms,
                                  ),
                                  parsedQuery.highlightTerms,
                                )}
                              </span>
                            </div>
                          </button>

                          <div className="hbs-plugins-row-actions">
                            {needsAuth && pendingAuthLabel && (
                              <button
                                type="button"
                                className="hbs-plugins-auth-pill"
                                aria-label={`${pendingAuthLabel} ${conn.name}`}
                                onClick={() =>
                                  setDetailTarget({
                                    kind: 'standalone-mcp',
                                    serverId: conn.configurationId,
                                    ...(catalogMatch ? { catalogEntry: catalogMatch } : {}),
                                    initialTab: 'accounts',
                                  })
                                }
                              >
                                {pendingAuthLabel}
                              </button>
                            )}
                            <button
                              type="button"
                              role="switch"
                              className="hbs-plugins-switch"
                              aria-checked={conn.enabled}
                              aria-label={`${conn.enabled ? uiText('停用') : uiText('启用')} ${conn.name}`}
                              disabled={busy}
                              onClick={() => {
                                void services.run({
                                  action: conn.transport === 'stdio' ? 'stdio' : 'mcp',
                                  serverId: conn.serverId,
                                  enabled: !conn.enabled,
                                })
                              }}
                            >
                              <span className="hbs-plugins-switch-track">
                                <span className="hbs-plugins-switch-thumb" />
                              </span>
                            </button>
                          </div>
                        </div>
                      )
                    }}
                  </PluginGrid>
                </section>
              )}

              {retainedData.length > 0 && (
                <section className="hbs-plugins-shelf">
                  <div className="hbs-plugins-shelf-head">
                    <h2 className="hbs-plugins-shelf-title">{uiText('保留的数据')}</h2>
                    <span className="hbs-plugins-shelf-sub">
                      {uiText('已卸载插件保留的本地设置或数据，可重新安装或彻底清除')}
                    </span>
                  </div>
                  <div className="hbs-plugin-card">
                    {retainedData.map(item => (
                      <div key={item.id} className="hbs-plugin-kv-row">
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{item.name}</span>
                          <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                            {item.packageSource && item.packageSource.kind !== 'local'
                              ? uiText('远程来源与本地数据已保留')
                              : item.sourceStatus === 'unbound'
                                ? uiText('重新安装前需关联原本地目录')
                                : uiText('可从原本地目录重新安装')}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {(!item.packageSource || item.packageSource.kind === 'local') && (
                            <button
                              type="button"
                              className="hbs-plugin-btn"
                              onClick={() => {
                                void runExtensionOp(() =>
                                  item.sourceStatus === 'unbound'
                                    ? window.workbench.extensionsAssociateSourceFromPicker({ extensionId: item.id })
                                    : window.workbench.extensionsInstallFromPicker(),
                                )
                              }}
                            >
                              {uiText(item.sourceStatus === 'unbound' ? '关联来源' : '重新安装')}
                            </button>
                          )}
                          {confirmClearId === item.id ? (
                            <>
                              <span style={{ fontSize: 11.5, color: 'var(--danger)' }}>
                                {uiText('清除后无法撤销')}
                              </span>
                              <button
                                type="button"
                                className="hbs-plugin-btn"
                                onClick={() => setConfirmClearId(null)}
                              >
                                {uiText('取消')}
                              </button>
                              <button
                                type="button"
                                className="hbs-plugin-btn hbs-plugin-btn-danger"
                                onClick={() => {
                                  void runExtensionOp(() =>
                                    window.workbench.extensionsClearData({ extensionId: item.id }),
                                  ).then(ok => {
                                    if (ok) setConfirmClearId(null)
                                  })
                                }}
                              >
                                {uiText('确认清除')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="hbs-plugin-btn hbs-plugin-btn-danger"
                              onClick={() => setConfirmClearId(item.id)}
                            >
                              {uiText('彻底清除')}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </main>
      </div>

      {detailTarget && (
        <PluginDetailDialog
          target={detailTarget}
          favorites={favorites}
          installedExtensions={installed.extensions}
          connections={connections}
          connectionErrors={services.connectionErrors}
          isServerBusy={services.isServerBusy}
          installingCatalogId={installingId}
          onClose={() => setDetailTarget(null)}
          onInstallCatalog={entry => handleInstallCatalog(entry, catalogEntryHasMcp(entry) ? detailScope : undefined)}
          installScopeControl={detailScopeControl}
          onToggleExtension={handleToggleExtension}
          onSetHookTrust={async input => {
            const result = await window.workbench.extensionsSetHookTrust(input)
            await installed.refresh()
            if (!result.ok) throw new Error(result.error.message)
          }}
          onUpdateSetting={(extensionId: string, settingId: string, value: ExtensionSettingValue) => {
            void runExtensionOp(() =>
              window.workbench.extensionsUpdateSetting({ extensionId, settingId, value }),
            )
          }}
          onCheckRemoteUpdate={item => handleRemoteUpdate(item, 'check')}
          onApplyRemoteUpdate={(item, changes = 'abort') => handleRemoteUpdate(item, changes)}
          onUnlockAndUpdate={(item, recheck) => handleRemoteUpdate(item, recheck ? 'check' : 'abort', true)}
          onSetUpdatePreferences={handleSetUpdatePreferences}
          remoteUpdateCheck={remoteUpdateCheck}
          updatePhase={detailId ? updatePhases.get(detailId) : undefined}
          updateError={updateFailure && updateFailure.id === detailId ? updateFailure : undefined}
          onDismissRemoteUpdateCheck={() => setReview({ target: detailTarget, result: null })}
          onUpdateLocalFromPicker={(extensionId: string) => {
            void runExtensionOp(() => window.workbench.extensionsUpdateFromPicker({ extensionId }))
          }}
          onAssociateSource={(extensionId: string) => {
            void runExtensionOp(() => window.workbench.extensionsAssociateSourceFromPicker({ extensionId }))
          }}
          onOpenSourceDirectory={(extensionId: string) => {
            void runExtensionOp(() => window.workbench.extensionsOpenSourceDirectory({ extensionId }))
          }}
          onUninstallExtension={handleUninstallExtension}
          onRunServiceAction={services.run}
          onConfigureMcp={(serverId: string) => {
            setDetailTarget(null)
            setConnectionEditor({ serverId })
          }}
        />
      )}

      {discoveryOpen && (
        <PluginDiscoveryDialog
          extensions={installed.extensions}
          catalogEntries={catalogEntries}
          onClose={() => setDiscoveryOpen(false)}
        />
      )}
      {sourceDialogOpen && (
        <ExtensionSourceDialog
          onClose={() => setSourceDialogOpen(false)}
          onInstalledMcp={handleInstalledFromSourceDialog}
        />
      )}

      {connectionEditor && (
        <ServiceConnectionsDialog
          serverId={connectionEditor.serverId}
          onSaved={() => {
            void services.refresh()
            switchTab('installed')
          }}
          onClose={() => {
            const targetId = connectionEditor.serverId
            setConnectionEditor(null)
            if (targetId) {
              const matched = connections.find(item => item.configurationId === targetId)
              for (const id of matched?.sourceIds ?? [targetId]) {
                services.clearConnectionError(id)
              }
            }
            void services.refresh()
          }}
        />
      )}
    </div>
  )
}
