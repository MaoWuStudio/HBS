// SPDX-License-Identifier: MPL-2.0

import { useCallback, useMemo, useState } from 'react'
import { useInRouterContext, useNavigate } from 'react-router-dom'
import { Check, ExternalLink, KeyRound, Plus } from 'lucide-react'
import {
  catalogEntryHasMcp,
  findCatalogEntryById,
  findCompanionConnectionsForCatalogEntry,
  findConnectionForCatalogEntry,
  findInstalledForCatalogEntry,
} from '@shared/extensions/pluginMarketplaceCatalog'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { resolvePluginInstallScope, type PluginInstallScope } from '@shared/extensions/pluginInstallScope'
import { PluginScopeSelect } from '@/features/extensions/PluginScopeSelect'
import { useSharedServiceConnections } from '@/features/configuration/useServiceConnections'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { usePluginMarketplaceCatalog } from '@/features/extensions/usePluginMarketplaceCatalog'
import { installAndAssembleCatalogEntry } from '@/features/extensions/pluginAutoAssembly'
import { useWorkbenchStore } from '@/store'
import { PluginGlyphIcon } from './PluginGlyphIcon'
import './chatPluginCard.css'

function RouterNavigateAction({
  catalogId,
  section,
  name,
  children,
  className,
  ariaLabel,
  title,
}: {
  readonly catalogId: string
  readonly section?: 'accounts'
  readonly name: string
  readonly children: React.ReactNode
  readonly className: string
  readonly ariaLabel?: string
  readonly title?: string
}) {
  const navigate = useNavigate()
  const targetUrl = section
    ? `/plugins?plugin=${encodeURIComponent(catalogId)}&section=${section}`
    : `/plugins?plugin=${encodeURIComponent(catalogId)}`
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel ?? name}
      title={title}
      onClick={() => navigate(targetUrl)}
    >
      {children}
    </button>
  )
}

export function ChatPluginCard({ catalogId }: { readonly catalogId: string }) {
  const marketplace = usePluginMarketplaceCatalog()
  const entry = useMemo(() => findCatalogEntryById(catalogId, marketplace.entries), [catalogId, marketplace.entries])
  const uiText = useAgentToolsText()
  const inRouter = useInRouterContext()
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const addToast = useWorkbenchStore(state => state.addToast)
  const installed = useInstalledExtensions()
  const services = useSharedServiceConnections(Boolean(entry))
  const [installing, setInstalling] = useState(false)
  const [selection, setSelection] = useState<{ sessionId?: string | null; scope: PluginInstallScope }>()
  const scope = selection && selection.sessionId === currentSessionId ? selection.scope : resolvePluginInstallScope('chat', currentSessionId)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const liveState = useMemo(() => {
    if (!entry) return null
    const installedMatch = findInstalledForCatalogEntry(entry, installed.extensions)
    const directConnectionMatch = !installedMatch
      ? findConnectionForCatalogEntry(entry, services.connections)
      : undefined
    const companionMatches = findCompanionConnectionsForCatalogEntry(entry, services.connections)
    const isAdded = Boolean(installedMatch || directConnectionMatch)
    const ownedMcp = [
      ...(installedMatch
        ? services.connections.filter(conn => conn.installationId === installedMatch.id)
        : directConnectionMatch
          ? [directConnectionMatch]
          : []),
      ...companionMatches,
    ].filter((conn, idx, arr) => arr.findIndex(other => other.serverId === conn.serverId) === idx)
    const pendingAuthMcp = ownedMcp.find(
      conn =>
        conn.authentication.state === 'needs_auth'
        || conn.authentication.state === 'insufficient_scope'
        || conn.authentication.state === 'needs_client_configuration'
        || conn.authentication.state === 'failed'
        || conn.authentication.state === 'cancelled'
        || conn.authentication.state === 'authorizing'
        || conn.availability?.state === 'needs_auth',
    )
    const inactive = installedMatch?.enabled === false || directConnectionMatch?.enabled === false
    const status = inactive ? '已停用' : ownedMcp.some(conn => conn.availability?.state === 'not_mounted') ? '未挂载'
      : ownedMcp.some(conn => conn.availability?.state !== 'executable') ? '待检查' : '已就绪'
    return { isAdded, pendingAuthMcp, status }
  }, [entry, installed.extensions, services.connections])

  const hasMcp = Boolean(entry && catalogEntryHasMcp(entry))

  const handleInstall = useCallback(async () => {
    if (!entry || installing) return
    setInstalling(true)
    setErrorMessage(null)
    try {
      const outcome = await installAndAssembleCatalogEntry({
        entry,
        currentSessionId,
        scope: hasMcp ? scope : resolvePluginInstallScope('marketplace'),
      })
      if (!outcome.ok) {
        setErrorMessage(outcome.message)
        return
      }
      await Promise.all([installed.refresh(), services.refresh()])
      if (outcome.assembled.needsAuthServerId) {
        addToast({
          type: 'info',
          message: uiText(
            entry.authMode === 'api-key'
              ? '{{name}} 已安装，请前往账号页填写访问令牌。'
              : '{{name}} 已安装，请前往账号页完成登录授权。',
            { name: entry.name },
          ),
        })
      } else if (outcome.assembled.warning) {
        addToast({
          type: 'info',
          message: uiText('{{name}} 已安装：{{warning}}', { name: entry.name, warning: outcome.assembled.warning }),
        })
      } else {
        addToast({
          type: 'success',
          message: uiText('{{name}} 已安装并启用。', { name: entry.name }),
        })
      }
    } catch (failure) {
      setErrorMessage(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setInstalling(false)
    }
  }, [addToast, currentSessionId, entry, hasMcp, installed, installing, scope, services, uiText])

  if (!entry || !liveState) return null

  const { isAdded, pendingAuthMcp } = liveState
  const authActionLabel =
    pendingAuthMcp?.authentication.state === 'authorizing'
      ? uiText('登录中…')
      : pendingAuthMcp?.configuration.type === 'header' || entry.authMode === 'api-key'
        ? uiText('需要密钥')
        : uiText('需要登录')
  const capabilityText = entry.capabilities.map(cap => uiText(cap)).join(' · ')
  const mainBody = (
    <>
      <PluginGlyphIcon
        glyph={entry.iconGlyph}
        accent={entry.iconAccent}
        size={36}
      />
      <div className="hbs-chat-plugin-card__body">
        <div className="hbs-chat-plugin-card__head">
          <span className="hbs-chat-plugin-card__name">{entry.name}</span>
          {capabilityText && <span className="hbs-chat-plugin-card__badge">{capabilityText}</span>}
          {isAdded && pendingAuthMcp ? (
            <span className="hbs-chat-plugin-card__badge hbs-chat-plugin-card__badge--warn">
              {authActionLabel}
            </span>
          ) : isAdded ? (
            <span className="hbs-chat-plugin-card__badge hbs-chat-plugin-card__badge--ok">
              {uiText('已安装')}
            </span>
          ) : entry.authMode !== 'none' ? (
            <span className="hbs-chat-plugin-card__badge hbs-chat-plugin-card__badge--warn">
              {uiText(entry.authBadge)}
            </span>
          ) : null}
        </div>
        <p className="hbs-chat-plugin-card__summary" title={uiText(entry.summary)}>
          {uiText(entry.summary)}
        </p>
        {errorMessage && (
          <p className="hbs-chat-plugin-card__error" role="alert">
            {errorMessage}
          </p>
        )}
      </div>
    </>
  )

  return (
    <article
      className="hbs-chat-plugin-card"
      data-hbs-plugin-card={entry.id}
      aria-label={uiText('插件卡片 {{name}}', { name: entry.name })}
    >
      {inRouter ? (
        <RouterNavigateAction
          catalogId={entry.id}
          name={entry.name}
          className="hbs-chat-plugin-card__main"
          ariaLabel={uiText('在插件市场查看 {{name}}', { name: entry.name })}
          title={uiText('在插件市场查看详情')}
        >
          {mainBody}
        </RouterNavigateAction>
      ) : (
        <div className="hbs-chat-plugin-card__main">{mainBody}</div>
      )}

      <div className="hbs-chat-plugin-card__actions">
        {!isAdded && hasMcp && <PluginScopeSelect scope={scope} sessionId={currentSessionId} disabled={installing}
          extensions={installed.extensions} onChange={next => setSelection({ sessionId: currentSessionId, scope: next })} />}
        {!isAdded ? (
          <button
            type="button"
            className="hbs-chat-plugin-card__btn hbs-chat-plugin-card__btn--primary"
            disabled={installing}
            aria-label={uiText('安装 {{name}}', { name: entry.name })}
            onClick={() => void handleInstall()}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{installing ? uiText('安装中…') : uiText('安装')}</span>
          </button>
        ) : pendingAuthMcp ? (
          inRouter ? (
            <RouterNavigateAction
              catalogId={entry.id}
              section="accounts"
              name={entry.name}
              className="hbs-chat-plugin-card__btn hbs-chat-plugin-card__btn--warn"
              ariaLabel={`${authActionLabel} ${entry.name}`}
            >
              <KeyRound size={13} aria-hidden="true" />
              <span>{authActionLabel}</span>
            </RouterNavigateAction>
          ) : (
            <span className="hbs-chat-plugin-card__badge hbs-chat-plugin-card__badge--warn">
              {authActionLabel}
            </span>
          )
        ) : (
          <span className="hbs-chat-plugin-card__badge hbs-chat-plugin-card__badge--ok">
            <Check size={12} aria-hidden="true" style={{ marginRight: 3 }} />
            {uiText(liveState.status)}
          </span>
        )}

        {inRouter && (
          <RouterNavigateAction
            catalogId={entry.id}
            name={entry.name}
            className="hbs-chat-plugin-card__btn"
            ariaLabel={uiText('在插件市场查看 {{name}}', { name: entry.name })}
            title={uiText('在插件市场查看')}
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>{uiText('查看')}</span>
          </RouterNavigateAction>
        )}
      </div>
    </article>
  )
}
