// SPDX-License-Identifier: MPL-2.0
import { AgentToolDetailDialog, toolProtocolAlias } from './AgentToolDetailDialog'
import { CapabilitySurfaceSettings, useCapabilitySurfaceEditor } from './components/CapabilitySurfaceSettings'
import { useAgentToolsText } from './useAgentToolsText'
import { useI18n } from '@/i18n/I18nProvider'
import { createElement, useEffect, useRef, useState, type MouseEvent } from 'react'
import { CircleAlert } from 'lucide-react'
import { extensionAppPath } from '@/features/extensions/ExtensionRegistry'
import { useNavigate } from 'react-router-dom'
import { inferAgentApiProvider, resolveAgentPermittedToolNames } from '@shared/agents/agentProfiles'
import {
  SESSION_CONFIGURABLE_TOOL_NAMES,
  LIFECYCLE_TOOL_NAMES,
  COMPANION_HIDDEN_TOOL_NAMES,
  TOOL_PRESENTATION_GROUPS,
  isSessionToolSelected,
  mcpToolPreferenceKey,
  supportsNativePatchToolRoute,
} from '@shared/tools/toolConfiguration'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useServiceConnections } from '@/features/configuration/useServiceConnections'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import type { RuntimeToolCatalogProjection } from '@shared/runtime/runtimeToolCatalog'
import { MCP_PROTOCOL_VERSION } from '@shared/extensions/mcp'
import { resolveExtensionIconUrl, useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { type PrototypeFormBlockInput, type PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import type { PrototypeAgentSection } from './prototypeAgentModelNavigation'
import { useHeadlessBrowserSetup } from './useHeadlessBrowserSetup'

import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'

const toolCatalog = createConfigurationReadCache<RuntimeToolCatalogProjection>((host, invalidate) => {
  host.onExtensionsChanged?.(invalidate)
  host.onBuiltinModulesChanged?.(invalidate)
  host.onServiceConnectionsChanged?.(invalidate)
})

export function usePrototypeAgentTools(
  owner: PrototypeAgentResources,
  enabled: boolean,
  onSectionChange: (section: PrototypeAgentSection) => void,
) {
  const uiText = useAgentToolsText()
  const ui = useWorkbenchUi()
  const { t } = useI18n()
  const isDark = useThemeOptional()?.resolvedThemePreset === 'dark'
  const navigate = useNavigate()
  const services = useServiceConnections(enabled)
  const [connectionEditor, setConnectionEditor] = useState<{ serverId?: string } | null>(null)
  const installed = useInstalledExtensions()
  const installationRevision = installed.extensions
    .map(entry => `${entry.id}:${entry.version}:${entry.enabled}:${entry.installedAt}:${entry.generation ?? 0}`)
    .join('|')
  const [query, setQuery] = useState('')
  const [filterPopup, setFilterPopup] = useState<string | null>(null)
  const [mcpDetail, setMcpDetail] = useState<{ id: string } | null>(null)
  const [mcpQuery, setMcpQuery] = useState('')
  const attemptedMcp = useRef<string | null>(null)
  const [detailName, setDetailName] = useState<string | null>(null)
  let detailDialog = null
  const [expanded, setExpanded] = useState<string | null>(null)

  const headless = useHeadlessBrowserSetup(enabled, () => {
    navigate('/plugins?tab=installed')
  })

  const connections = services.connections
    .filter(item => !item.configurationAliasFor)
    .map(connection => {
      const aliases = services.connections.filter(item => item.configurationAliasFor === connection.serverId)
      const effective = aliases.find(item => item.serverId === headless.setup?.serverId) ?? connection
      const ownerExt = connection.installationId
        ? installed.extensions.find(ext => ext.id === connection.installationId)
        : undefined
      const sepIndex = ownerExt ? connection.name.indexOf(' · ') : -1
      const localizedName =
        ownerExt && sepIndex > 0 ? `${ownerExt.name}${connection.name.slice(sepIndex)}` : connection.name
      const policy = ownerExt?.contributes.capabilityManagement?.find(item => item.kind === 'mcp' && item.id === connection.extensionServerId)
      return {
        ...effective, policy,
        name: localizedName,
        configurationId: connection.serverId,
        sourceIds: [connection.serverId, ...aliases.map(item => item.serverId)],
        tools:
          effective.tools
          ?? connection.tools?.map(tool => ({
            ...tool,
            key: mcpToolPreferenceKey(effective.serverId, tool.name),
          })),
      }
    })
    .filter(c => c.policy?.presentation !== 'plugin')
  const currentMcp = connections.find(connection => connection.configurationId === mcpDetail?.id &&
    connection.policy?.presentation !== 'summary' && connection.policy?.management !== 'plugin')
  const surfaces = useCapabilitySurfaceEditor('mcp', currentMcp?.sourceIds ?? [], { active: enabled })
  useEffect(() => {
    if (
      !enabled
      || !currentMcp
      || !currentMcp.enabled
      || currentMcp.tools !== undefined
      || services.isServerBusy(currentMcp.serverId)
      || attemptedMcp.current === currentMcp.configurationId
    ) {
      return
    }
    attemptedMcp.current = currentMcp.configurationId
    void services.run({ action: 'inspect', serverId: currentMcp.serverId })
  }, [enabled, currentMcp?.configurationId, currentMcp?.serverId, currentMcp?.tools, currentMcp?.enabled, services])

  const openMcpDetail = (id: string) => {
    attemptedMcp.current = null
    setMcpQuery('')
    setFilterPopup(null)
    setExpanded(null)
    setMcpDetail({ id })
  }
  const backFromMcp = () => {
    void surfaces.requestClose(() => {
      setMcpDetail(null)
      setFilterPopup(null)
    })
  }

  const configurationRevision = useAgentConfigurationRevision()
  const [catalog, setCatalog] = useState(() => toolCatalog.peek('catalog') ?? null)
  const [error, setError] = useState<string | null>(null)
  const lastInstallation = useRef(installationRevision)
  useEffect(() => {
    if (!enabled) return
    const host = window.workbench
    let request = 0
    const refresh = (force = false) => {
      const current = ++request
      void toolCatalog.read('catalog', () => host.getRuntimeToolCatalog(), force).then(next => {
        if (current === request) { setCatalog(next); setError(null) }
      }).catch(failure => {
        if (current === request) setError(failure instanceof Error ? failure.message : String(failure))
      })
    }
    refresh(!installed.subscribed && lastInstallation.current !== installationRevision)
    lastInstallation.current = installationRevision
    const read = () => refresh()
    const stopServices = host.onServiceConnectionsChanged?.(read)
    const stopModules = host.onBuiltinModulesChanged?.(read)
    const stopExtensions = host.onExtensionsChanged?.(read)
    return () => { ++request; stopServices?.(); stopModules?.(); stopExtensions?.() }
  }, [configurationRevision, enabled, installationRevision, installed.subscribed])

  const enabledTools = new Set(owner.profile ? resolveAgentPermittedToolNames(owner.profile) : [])
  const blocks: PrototypeFormBlockInput[] = []
  const act = (label: string, click: () => void) => ({
    label,
    click,
    w: 400,
    bg: 'transparent',
    fg: 'var(--text-secondary)',
    bd: '1px solid var(--border-strong)',
  })

  type McpConnection = (typeof connections)[number]
  const mcpIssue = (connection: McpConnection) => {
    const failure = connection.sourceIds.map(id => services.connectionErrors[id]).find(Boolean)
    const unsupported = failure
      ? failure.kind === 'unsupported-version'
      : connection.availability?.reasonCodes.includes('unsupported-version')
    if (unsupported) {
      return {
        label: t('tools.protocolMismatch'),
        description: t('tools.protocolMismatchDescription', { version: MCP_PROTOCOL_VERSION }),
        details: failure?.message,
      }
    }
    return failure ? { label: t('tools.connectionFailed'), description: failure.message, details: undefined } : undefined
  }
  const mcpSelected = (connection: McpConnection) =>
    Boolean(
      owner.profile?.mcpRefs?.some(ref => connection.sourceIds.includes(ref.id))
        || (connection.sourceIds.includes(headless.setup?.serverId ?? '')
          && owner.profile?.headlessBrowserEnabled !== false
          && enabledTools.has('browser')),
    )
  const toggleMcp = (connection: McpConnection) => {
    const mounted = mcpSelected(connection)
    void owner.updateProfile(profile => ({
      ...profile,
      ...(connection.sourceIds.includes(headless.setup?.serverId ?? '') ? { headlessBrowserEnabled: !mounted } : {}),
      mcpRefs: [
        ...(profile.mcpRefs ?? []).filter(ref => !connection.sourceIds.includes(ref.id)),
        ...(mounted ? [] : [{ kind: 'mcp-server' as const, id: connection.serverId }]),
      ],
    }))
  }
  const personaFilter = () => ({
    label: t('tools.profile'),
    value: owner.profile?.name ?? '',
    open: filterPopup === 'profile',
    close: () => setFilterPopup(null),
    toggle: () => setFilterPopup(filterPopup === 'profile' ? null : 'profile'),
    options: owner.profiles.map(profile => ({
      name: profile.name,
      active: profile.id === owner.profile?.id,
      bg: profile.id === owner.profile?.id ? 'var(--selected)' : 'transparent',
      click: () => {
        owner.setSelectedId(profile.id)
        setFilterPopup(null)
      },
    })),
  })

  if (mcpDetail) {
    const connection = currentMcp
    const ownerExtension = connection
      ? installed.extensions.find(item => item.id === connection.installationId)
      : undefined
    blocks.push({
      isExtDetail: true,
      crumb: uiText('工具') + ' / ' + (connection?.name ?? 'MCP'),
      back: backFromMcp,
      iconUrl: resolveExtensionIconUrl(ownerExtension, isDark),
      name: connection?.name ?? 'MCP',
      meta: connection?.transport === 'stdio' ? 'MCP · ' + t('tools.localMcp') : 'MCP · ' + t('tools.remoteMcp'),
      sub: connection?.url || undefined,
      acts: connection
        ? [
            act(t('tools.configure'), () => setConnectionEditor({ serverId: connection.configurationId })),
            ...(connection.enabled
              ? [act(uiText('刷新'), () => { void services.run({ action: 'inspect', serverId: connection.serverId }) })]
              : []),
          ]
        : [],
      info: connection ? [{ k: t('tools.source'), plain: true, v: ownerExtension?.name ?? 'MCP' }] : [],
    })
    if (connection) {
      blocks.push({ content: createElement(CapabilitySurfaceSettings, { editor: surfaces }) })
      const issue = mcpIssue(connection)
      const errorKey = 'mcp-error:' + connection.configurationId
      if (issue) {
        blocks.push({
          isList: true,
          items: [
            {
              title: issue.label,
              sub: issue.description,
              ...(issue.details
                ? {
                    rowClick: () => setExpanded(expanded === errorKey ? null : errorKey),
                    chevOpen: expanded === errorKey,
                    kvs: [{ k: t('tools.errorDetails'), v: issue.details }],
                  }
                : {}),
            },
          ],
        })
      }
      blocks.push({
        isTopBar: true,
        responsiveTopbar: true,
        title: uiText('工具'),
        hasSearch: true,
        searchVal: mcpQuery,
        searchPh: t('tools.search'),
        searchInput: setMcpQuery,
        filters: [personaFilter()],
        topText:
          connection.tools === undefined
            ? ''
            : uiText('{{active}} / {{total}} 已启用', {
                active: connection.tools.filter(tool => owner.profile?.tools[tool.key] !== false).length,
                total: connection.tools.length,
              }),
      })
      blocks.push({
        isList: true,
        items: [
          {
            title: t('tools.useService'),
            toggleLabel: t('tools.useService') + ' · ' + connection.name,
            hasToggle: true,
            on: mcpSelected(connection),
            locked: owner.saving,
            toggle: () => toggleMcp(connection),
            meta: !connection.enabled ? t('tools.serviceDisabled') : undefined,
          },
        ],
      })
      const tools = connection.tools?.filter(tool =>
        (tool.name + ' ' + (tool.title ?? '') + ' ' + (tool.description ?? ''))
          .normalize('NFKC')
          .toLowerCase()
          .includes(mcpQuery.normalize('NFKC').trim().toLowerCase()),
      )
      if (tools?.length) {
        blocks.push({
          isList: true,
          items: tools.map(tool => ({
            title: tool.title || tool.name,
            origin: tool.title ? tool.name : undefined,
            codeOrigin: true,
            sub: tool.description,
            toggleLabel: connection.name + ' · ' + tool.name,
            hasToggle: true,
            on: owner.profile?.tools[tool.key] !== false,
            locked: owner.saving,
            toggle: () => {
              void owner.updateProfile(profile => ({
                ...profile,
                tools: {
                  ...profile.tools,
                  ...Object.fromEntries(
                    connection.sourceIds.map(id => [
                      mcpToolPreferenceKey(id, tool.name),
                      profile.tools[tool.key] === false,
                    ]),
                  ),
                },
              }))
            },
            rowClick: () => setExpanded(expanded === tool.key ? null : tool.key),
            chevOpen: expanded === tool.key,
            kvs: [
              { k: t('tools.identifier'), v: tool.name },
              { k: t('tools.source'), v: connection.name },
              { k: t('tools.description'), v: tool.description ?? '' },
            ],
          })),
        })
      } else {
        blocks.push({
          isCaption: true,
          caption: services.isServerBusy(connection.serverId)
            ? t('tools.loadingTools')
            : issue || services.error
              ? undefined
              : !connection.enabled
                ? t('tools.serviceDisabled')
                : connection.tools === undefined
                  ? t('tools.toolsUnavailable')
                  : mcpQuery
                    ? t('tools.noMatches')
                    : t('tools.noTools'),
        })
      }
    } else {
      blocks.push({ isCaption: true, caption: t('tools.connectionMissing') })
    }
  } else {
    const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
    const matches = (value: string) => normalize(value).includes(normalize(query).trim())
    const policies = new Map(surfaces.settings?.managed?.filter(item => item.kind === 'tool').map(item => [item.id, item]))
    const entries = (catalog?.entries ?? []).filter(
      entry => !COMPANION_HIDDEN_TOOL_NAMES.includes(entry.logicalName) && policies.get(entry.logicalName)?.presentation !== 'plugin',
    )
    const configurable = entries.filter(entry => !LIFECYCLE_TOOL_NAMES.includes(entry.logicalName)
      && policies.get(entry.logicalName)?.management !== 'plugin')
    const hostConnections = connections.filter(connection => connection.policy?.management !== 'plugin')
    const profileModel = owner.profile?.model
    const profileProvider = owner.profile?.apiProvider ?? inferAgentApiProvider(profileModel)
    const selected = (name: string) =>
      (SESSION_CONFIGURABLE_TOOL_NAMES as readonly string[]).includes(name) || name === 'present_browser'
        ? isSessionToolSelected(name, owner.profile?.tools, { provider: profileProvider, model: profileModel })
        : enabledTools.has(name)
    const restoreAutomaticPatch = () => {
      void owner.updateProfile(profile => {
        const tools = { ...profile.tools }
        delete tools.apply_patch
        return { ...profile, tools }
      })
    }
    const setAll = (active: boolean) => {
      void owner.updateProfile(profile => {
        const nextTools = {
          ...profile.tools,
          ...Object.fromEntries(configurable.map(entry => [entry.logicalName, active])),
        }
        delete nextTools.skills_list
        delete nextTools.schedule_create
        delete nextTools.schedule_list
        delete nextTools.schedule_update
        return {
          ...profile,
          tools: nextTools,
          ...(hostConnections.some(connection => connection.sourceIds.includes(headless.setup?.serverId ?? ''))
            ? { headlessBrowserEnabled: active }
            : {}),
          mcpRefs: [
            ...(profile.mcpRefs ?? []).filter(
              ref => !hostConnections.some(connection => connection.sourceIds.includes(ref.id)),
            ),
            ...(active
              ? hostConnections.map(connection => ({ kind: 'mcp-server' as const, id: connection.serverId }))
              : []),
          ],
        }
      })
    }
    blocks.push({
      isTopBar: true,
      responsiveTopbar: true,
      title: uiText('工具分配'),
      hasSearch: true,
      searchVal: query,
      searchPh: t('tools.search'),
      searchInput: setQuery,
      filters: [personaFilter()],
      topText: uiText('{{active}} / {{total}} 已启用', {
        active:
          configurable.filter(entry => selected(entry.logicalName)).length
          + hostConnections.filter(mcpSelected).length,
        total: configurable.length + hostConnections.length,
      }),
      topLinks: [
        { label: t('tools.enableAll'), click: () => setAll(true) },
        { label: t('tools.disableAll'), click: () => setAll(false) },
      ],
    })
    const assigned = new Set<string>()
    for (const [group, names] of Object.entries(TOOL_PRESENTATION_GROUPS) as Array<
      [keyof typeof TOOL_PRESENTATION_GROUPS, readonly string[]]
    >) {
      const items = entries
        .filter(entry => (names as readonly string[]).includes(entry.logicalName))
        .flatMap(entry => {
          assigned.add(entry.logicalName)
          const tool = localizeTool(entry.logicalName, t)
          const policy = policies.get(entry.logicalName)
          const delegated = policy?.management === 'plugin' || policy?.presentation === 'summary'
          const lifecycle = LIFECYCLE_TOOL_NAMES.includes(entry.logicalName)
          const alias = toolProtocolAlias(entry.logicalName, normalize(query).trim())
          if (!alias && !matches(`${tool.label} ${tool.technicalName} ${entry.logicalName} ${tool.description}`)) return []
          const isPatch = entry.logicalName === 'apply_patch'
          const followsProvider = isPatch && owner.profile?.tools.apply_patch === undefined
          const item = {
            title: tool.label,
            origin: tool.technicalName,
            codeOrigin: true,
            sub: alias ? uiText('关联名称 · {{name}}', { name: alias }) : tool.description,
            meta: !entry.hbsCoreChat.available
              ? entry.hbsCoreChat.reason ?? t('tools.unavailable')
              : lifecycle
                ? tool.condition
                : followsProvider
                  ? createElement(
                      'button',
                      {
                        type: 'button',
                        'aria-label': t('tools.followsProvider'),
                        'data-hbs-tooltip': t('tools.applyPatchProviderWhitelist'),
                        'data-hbs-tooltip-placement': 'top',
                        onClick: (event: MouseEvent<HTMLButtonElement>) => {
                          event.stopPropagation()
                        },
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '22px',
                          height: '22px',
                          padding: 0,
                          border: 'none',
                          borderRadius: '50%',
                          background: 'transparent',
                          color: 'var(--text-tertiary)',
                          cursor: 'help',
                        },
                      },
                      createElement(CircleAlert, { size: 14, 'aria-hidden': 'true' }),
                    )
                  : undefined,
            ...(isPatch && !followsProvider && !owner.saving
              ? { hasLink: true, linkText: t('tools.restoreAuto'), linkClick: restoreAutomaticPatch }
              : {}),
            hasToggle: !lifecycle && policy?.management !== 'plugin',
            on: selected(entry.logicalName),
            locked: owner.saving || !owner.profile,
            toggle: () => {
              const nextSelected = !selected(entry.logicalName)
              const commit = () => {
                void owner.updateProfile(profile => {
                  const nextTools = { ...profile.tools, [entry.logicalName]: nextSelected }
                  if (entry.logicalName === 'skills_read') delete nextTools.skills_list
                  if (entry.logicalName === 'schedule') {
                    delete nextTools.schedule_create
                    delete nextTools.schedule_list
                    delete nextTools.schedule_update
                  }
                  return { ...profile, tools: nextTools }
                })
              }
              if (isPatch && nextSelected && !supportsNativePatchToolRoute(profileProvider, profileModel)) {
                void ui.confirm({
                  title: t('tools.applyPatchConfirmTitle'),
                  body: t('tools.applyPatchConfirmBody'),
                  label: t('tools.applyPatchConfirmAction'),
                  tone: 'primary',
                  width: 'min(440px, calc(100vw - 32px))',
                }).then(confirmed => {
                  if (confirmed) commit()
                })
                return
              }
              commit()
            },
            rowClick: delegated ? policy?.settingsApp ? () => navigate(extensionAppPath(policy.extensionId, policy.settingsApp!)) : undefined
              : () => setDetailName(entry.logicalName),
          }
          if (detailName === entry.logicalName && !delegated) {
            detailDialog = createElement(AgentToolDetailDialog, {
              key: entry.logicalName, owner, entry, alias, selected: item.on,
              toggle: item.hasToggle ? item.toggle : undefined,
              restoreAuto: item.linkClick,
              close: () => setDetailName(null),
              onSectionChange,
            })
          }
          return [item]
        })
      if (items.length) blocks.push({ title: t(`tools.${group}`), isList: true, items })
    }
    const other = entries.filter(entry => !assigned.has(entry.logicalName) && matches(entry.logicalName))
    if (other.length) {
      blocks.push({
        title: t('tools.other'),
        isList: true,
        items: other.map(entry => ({ title: entry.logicalName, sub: entry.hbsCoreChat.reason })),
      })
    }
    const mcpItems = connections
      .filter(
        connection =>
          matches(connection.name)
          || connection.tools?.some(tool => matches(tool.name + ' ' + (tool.title ?? ''))),
      )
      .map(connection => ({
        hasExtIcon: true,
        iconUrl: resolveExtensionIconUrl(installed.extensions.find(item => item.id === connection.installationId), isDark),
        title: connection.name,
        origin: 'MCP',
        sub:
          connection.tools === undefined
            ? connection.transport === 'stdio'
              ? t('tools.localMcp')
              : t('tools.remoteMcp')
            : t('tools.toolCount', { count: connection.tools.length }),
        rowClick: connection.policy?.settingsApp && connection.installationId
          ? () => navigate(extensionAppPath(connection.installationId!, connection.policy!.settingsApp!))
          : connection.policy?.management === 'plugin' || connection.policy?.presentation === 'summary' ? undefined
            : () => openMcpDetail(connection.configurationId),
        hasToggle: connection.policy?.management !== 'plugin',
        on: mcpSelected(connection),
        toggleLabel: t('tools.useService') + ' · ' + connection.name,
        locked: owner.saving,
        toggle: () => toggleMcp(connection),
        meta: mcpIssue(connection)?.label ?? (!connection.enabled ? t('tools.serviceDisabled') : undefined),
      }))
    if (mcpItems.length) {
      blocks.push({
        title: 'MCP',
        titleAct: uiText('去插件页管理 ›'),
        titleActClick: () => navigate('/plugins?tab=installed&kind=mcp'),
        isList: true,
        listCard: true,
        items: mcpItems,
      })
    }
    if (query && !blocks.some(block => block.isList)) {
      blocks.push({ isCaption: true, caption: t('tools.noMatches') })
    }
  }

  if (error || installed.error || services.error) {
    blocks.push({ isCaption: true, caption: error ?? installed.error ?? services.error })
  }
  const values: PrototypeFormValues = {}
  return {
    blocks,
    values: headless.values.edShow ? headless.values : values,
    catalog,
    detailDialog,
    connectionEditor,
    closeConnection: () => setConnectionEditor(null),
    connected: () => {
      const connection = connections.find(item => item.configurationId === connectionEditor?.serverId)
      for (const id of connection?.sourceIds ?? []) services.clearConnectionError(id)
      void services.refresh()
    },
  }
}
