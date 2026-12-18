// SPDX-License-Identifier: MPL-2.0
import { parseToolResultRecord } from '@/features/chat/activity/toolResultReadback'
import { useNavigate } from 'react-router-dom'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readPluginManagementResult } from '@shared/contracts/pluginManagement'
import { useSharedServiceConnections } from '@/features/configuration/useServiceConnections'
import { extensionAppPath, useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const capsuleStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 8px',
  borderRadius: 999,
  border: '1px solid var(--border-subtle)',
  background: 'var(--accent-soft)',
  color: 'var(--accent)',
  fontSize: 12,
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
} as const

const warnCapsuleStyle = {
  ...capsuleStyle,
  background: 'color-mix(in srgb, var(--warning) 14%, transparent)',
  color: 'var(--warning)',
  borderColor: 'color-mix(in srgb, var(--warning) 35%, transparent)',
} as const

const disabledCapsuleStyle = {
  ...capsuleStyle,
  background: 'transparent',
  color: 'var(--text-tertiary)',
  cursor: 'default',
} as const

export function PluginManagementActions({ call }: { call: ToolCall }) {
  const navigate = useNavigate()
  const uiText = usePrototypeText()
  const installed = useInstalledExtensions()
  const action = typeof call.arguments?.action === 'string' ? call.arguments.action : ''
  const parsed = readPluginManagementResult(parseToolResultRecord(call))
  const catalogInstall = action === 'install' ? parsed?.catalogInstall : undefined
  const services = useSharedServiceConnections(Boolean(catalogInstall?.needsAuthServerId))

  if (action !== 'install' && action !== 'update' && action !== 'set_enabled') return null
  if (action === 'set_enabled' && call.arguments?.enabled === false) return null
  if (!parsed || (parsed.status !== 'completed' && parsed.status !== 'partial')) return null

  const installation = parsed.installation
  const liveExtension = installation
    ? installed.extensions.find((item) => item.id === installation.installationId)
    : undefined
  const apps = installation
    ? (installation.apps?.length
      ? installation.apps
      : liveExtension?.contributes.apps.map((app) => ({ id: app.id, title: app.title, placement: app.placement ?? 'page' })) ?? [])
    : []

  const liveAuthConn = catalogInstall?.needsAuthServerId
    ? services.connections.find((conn) => conn.serverId === catalogInstall.needsAuthServerId)
    : undefined
  const stillNeedsAuth = Boolean(
    catalogInstall?.needsAuthServerId
    && (!liveAuthConn
      || liveAuthConn.authentication.state === 'needs_auth'
      || liveAuthConn.authentication.state === 'insufficient_scope'
      || liveAuthConn.authentication.state === 'needs_client_configuration'
      || liveAuthConn.authentication.state === 'failed'
      || liveAuthConn.authentication.state === 'cancelled'
      || liveAuthConn.authentication.state === 'authorizing'
      || liveAuthConn.availability?.state === 'needs_auth'),
  )

  if (!apps.length && !catalogInstall) return null

  return (
    <span
      data-plugin-open-actions={installation?.installationId ?? catalogInstall?.catalogId}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
      onClick={(event) => event.stopPropagation()}
    >
      {apps.map((app) => {
        const liveApp = liveExtension?.enabled
          ? liveExtension.contributes.apps.find((candidate) => candidate.id === app.id)
          : undefined
        const available = Boolean(liveExtension && liveExtension.enabled && liveApp)
        const unavailableReason = !liveExtension
          ? uiText('扩展已卸载')
          : !liveExtension.enabled
            ? uiText('扩展已停用')
            : uiText('视图已变更')
        return (
          <button
            key={`${installation!.installationId}:${app.id}`}
            type="button"
            disabled={!available}
            data-hbs-tooltip={available ? uiText('打开 {{title}}', { title: liveApp?.title ?? app.title }) : unavailableReason}
            aria-description={available ? undefined : unavailableReason}
            style={available ? capsuleStyle : disabledCapsuleStyle}
            onClick={() => {
              if (!available) return
              navigate(extensionAppPath(installation!.installationId, app.id))
            }}
          >
            {uiText('打开 {{title}}', { title: liveApp?.title ?? app.title })}
          </button>
        )
      })}
      {catalogInstall && stillNeedsAuth && catalogInstall.needsAuthServerId ? (
        <button
          type="button"
          style={warnCapsuleStyle}
          onClick={() =>
            navigate(`/plugins?plugin=${encodeURIComponent(catalogInstall.catalogId)}&section=accounts`)
          }
        >
          {liveAuthConn?.authentication.state === 'authorizing'
            ? uiText('登录中…')
            : catalogInstall.authMode === 'api-key'
              ? uiText('需要密钥')
              : uiText('需要登录')}
        </button>
      ) : null}
      {catalogInstall ? (
        <button
          type="button"
          style={capsuleStyle}
          onClick={() => navigate(`/plugins?plugin=${encodeURIComponent(catalogInstall.catalogId)}`)}
        >
          {uiText('在插件页查看')}
        </button>
      ) : null}
    </span>
  )
}
