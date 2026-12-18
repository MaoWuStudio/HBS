// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  McpRemoteAuthentication,
  ServiceConfigurationRequest,
  ServiceConfigurationResult,
  ServiceConnectionSummary,
} from '@shared/contracts/serviceConnections'
import type { McpTrustedRuntimeProjection } from '@shared/contracts/mcpAvailability'
import { isValidMcpOperationTimeoutMs } from '@shared/extensions/mcp'
import { findCatalogEntryForConnection } from '@shared/extensions/pluginMarketplaceCatalog'
import { usePluginMarketplaceCatalog } from '@/features/extensions/usePluginMarketplaceCatalog'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import './serviceConnections.css'

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

const availabilityLabels = {
  disabled: '已停用',
  missing_dependency: '缺少依赖',
  needs_auth: '等待认证',
  not_mounted: '未挂载到本轮',
  check_required: '待检查',
  executable: '本轮可调用',
  unsupported: '协议或运行方式不支持',
  blocked: '执行条件未满足',
  failed: '检查失败',
} as const

const states: Record<ServiceConnectionSummary['authentication']['state'], string> = {
  none: '无需认证',
  configured: '密钥已配置',
  needs_auth: '需要认证',
  needs_client_configuration: '需要客户端配置',
  authorizing: '等待登录',
  authenticated: '已认证',
  insufficient_scope: '需要更多权限',
  failed: '认证未完成',
  cancelled: '已取消登录',
}

function formatErrorMessage(failure: unknown, fallback: string): string {
  if (failure instanceof Error && failure.message.trim()) return failure.message
  if (typeof failure === 'string' && failure.trim()) return failure
  return fallback
}

export function ServiceConnectionsDialog({
  serverId,
  onSaved,
  onClose,
}: {
  serverId?: string
  onSaved?(serverId: string): void
  onClose(): void
}) {
  const text = usePrototypeText()
  const modal = usePrototypeModalFocus(true)
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const [editing, setEditing] = useState(!serverId)
  const [transport, setTransport] = useState<'http' | 'stdio'>('http')
  const [runtimes, setRuntimes] = useState<McpTrustedRuntimeProjection[]>([])
  const [runtimeId, setRuntimeId] = useState('')
  const [args, setArgs] = useState('')
  const [cwd, setCwd] = useState('')
  const [env, setEnv] = useState('')
  const [mountToSession, setMountToSession] = useState(() => Boolean(currentSessionId?.trim()))
  const [envSecretOpen, setEnvSecretOpen] = useState(false)
  const [envSecretName, setEnvSecretName] = useState('')
  const initialized = useRef(false)
  const closedRef = useRef(false)
  const pendingActions = useRef(new Set<string>())
  const [activeActions, setActiveActions] = useState<readonly string[]>([])
  const [snapshot, setSnapshot] = useState<ServiceConfigurationResult>()
  const [selected, setSelected] = useState<ServiceConnectionSummary>()
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [toolTimeoutSeconds, setToolTimeoutSeconds] = useState('')
  const [authType, setAuthType] = useState<McpRemoteAuthentication['type']>('none')
  const [headerName, setHeaderName] = useState('Authorization')
  const [prefix, setPrefix] = useState('Bearer ')
  const [clientId, setClientId] = useState('')
  const [clientMetadataUrl, setClientMetadataUrl] = useState('')
  const [issuer, setIssuer] = useState('')
  const [scopes, setScopes] = useState('')
  const [callbackPort, setCallbackPort] = useState('')
  const [message, setMessage] = useState('')
  useNativeSurfaceOverlay(true)

  useEffect(() => {
    closedRef.current = false
    return () => {
      closedRef.current = true
    }
  }, [])

  const handleClose = useCallback(() => {
    closedRef.current = true
    onClose()
  }, [onClose])

  const invokeConfigure = useCallback(
    (request: ServiceConfigurationRequest) => {
      const sessionId = currentSessionId?.trim()
      return sessionId
        ? window.workbench.configureService(request, { sessionId })
        : window.workbench.configureService(request)
    },
    [currentSessionId],
  )

  const refresh = useCallback(async () => {
    const value = await invokeConfigure({ action: 'list' })
    if (closedRef.current) return
    if (value.status === 'completed' || value.status === 'partial') {
      setSnapshot(value)
      if (value.status === 'partial') setMessage(value.message ?? '部分连接未能读取')
    } else {
      setMessage(value.message ?? '读取连接失败')
    }
  }, [invokeConfigure])

  useEffect(() => {
    void refresh().catch(failure => {
      if (!closedRef.current) setMessage(formatErrorMessage(failure, '读取连接失败'))
    })
    return window.workbench.onServiceConnectionsChanged(() => {
      void refresh().catch(failure => {
        if (!closedRef.current) setMessage(formatErrorMessage(failure, '读取连接失败'))
      })
    })
  }, [refresh])

  const choose = useCallback((connection?: ServiceConnectionSummary) => {
    setSelected(connection)
    setName(connection?.name ?? '')
    setUrl(connection?.url ?? '')
    setToolTimeoutSeconds(connection?.toolTimeoutOverrideMs === undefined ? '' : String(connection.toolTimeoutOverrideMs / 1000))
    setTransport(connection?.transport === 'stdio' ? 'stdio' : 'http')
    setRuntimeId(connection?.stdio?.runtimeId ?? '')
    setArgs(connection?.stdio?.args?.join('\n') ?? '')
    setCwd(connection?.stdio?.cwd ?? '')
    setEnv(
      Object.entries(connection?.stdio?.plainEnv ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    )
    setEnvSecretName(connection?.stdio?.credentialNames?.[0] ?? '')
    const auth = connection?.configuration
    setAuthType(auth?.type ?? 'none')
    setHeaderName(auth?.type === 'header' ? auth.headerName : 'Authorization')
    setPrefix(auth?.type === 'header' ? auth.prefix ?? '' : 'Bearer ')
    setClientId(auth?.type === 'oauth' ? auth.clientId ?? '' : '')
    setClientMetadataUrl(auth?.type === 'oauth' ? auth.clientMetadataUrl ?? '' : '')
    setIssuer(auth?.type === 'oauth' ? auth.issuer ?? '' : '')
    setScopes(auth?.type === 'oauth' ? auth.scopes?.join(' ') ?? '' : '')
    setCallbackPort(auth?.type === 'oauth' && auth.callbackPort ? String(auth.callbackPort) : '')
    setMessage('')
  }, [])

  const run = async (request: ServiceConfigurationRequest) => {
    const lockKey = request.action === 'cancel_auth'
      ? 'cancel_auth'
      : request.action === 'authenticate'
        ? 'authenticate'
        : 'mutate'
    if (pendingActions.current.has(lockKey)) return
    pendingActions.current.add(lockKey)
    setActiveActions([...pendingActions.current])
    setMessage('')
    try {
      const result = await invokeConfigure(request)
      if (closedRef.current) return
      const verification = result.verification as
        | { ok?: boolean; status?: string; errors?: string[]; tools?: unknown[]; category?: string }
        | undefined
      setMessage(
        result.message
          ?? result.authentication?.error
          ?? (result.authentication
            ? states[result.authentication.state]
            : verification
              ? verification.ok === true
                ? `连接成功，发现 ${verification.tools?.length ?? 0} 个工具。`
                : verification.errors?.join('；') ?? verification.category ?? verification.status ?? '检查已完成'
              : result.status === 'completed'
                ? '操作已完成'
                : '操作未完成'),
      )
      if (request.action === 'delete' && result.status === 'completed') {
        handleClose()
        return
      }
      if ((request.action === 'mcp' || request.action === 'stdio') && result.status === 'completed') {
        const saved =
          result.connections?.find(item => item.serverId === request.serverId)
          ?? result.connections?.find(item => !snapshot?.connections?.some(old => old.serverId === item.serverId))
        if (saved) {
          choose(saved)
          if (!request.serverId) onSaved?.(saved.serverId)
        }
        setEditing(false)
      }
      if (request.action === 'credential' && request.target.kind === 'mcp-env' && result.status === 'completed') {
        setEnvSecretOpen(false)
      }
      await refresh()
    } catch (failure) {
      if (!closedRef.current) {
        setMessage(formatErrorMessage(failure, '操作未完成，请重试。'))
      }
    } finally {
      pendingActions.current.delete(lockKey)
      if (!closedRef.current) {
        setActiveActions([...pendingActions.current])
      }
    }
  }

  useEffect(() => {
    if (initialized.current || !serverId || !snapshot) return
    const found = snapshot.connections?.find(item => item.serverId === serverId)
    if (found) {
      initialized.current = true
      choose(found)
    } else if (snapshot.status === 'completed') {
      setMessage('连接已不存在')
    }
  }, [choose, serverId, snapshot])

  useEffect(() => {
    if (!editing || transport !== 'stdio') return
    let disposed = false
    void invokeConfigure({ action: 'runtimes' })
      .then(result => {
        if (disposed || closedRef.current) return
        setRuntimes(result.runtimes ?? [])
        if (result.status !== 'completed') setMessage(result.message ?? '读取运行时失败')
      })
      .catch(failure => {
        if (!disposed && !closedRef.current) setMessage(formatErrorMessage(failure, '读取运行时失败'))
      })
    return () => {
      disposed = true
    }
  }, [editing, invokeConfigure, transport])

  const connection = snapshot?.connections?.find(item => item.serverId === selected?.serverId) ?? selected
  const mutating = activeActions.includes('mutate')
  const authenticating = activeActions.includes('authenticate')
  const cancellingAuth = activeActions.includes('cancel_auth')

  const save = () => {
    if (transport === 'stdio') {
      const plainEnv: Array<{ key: string; value: string }> = []
      for (const line of env.split('\n').filter(item => item.trim())) {
        const equals = line.indexOf('=')
        if (equals < 1) {
          setMessage('环境变量格式应为 KEY=value')
          return
        }
        plainEnv.push({ key: line.slice(0, equals).trim(), value: line.slice(equals + 1) })
      }
      void run({
        action: 'stdio',
        ...(selected ? { serverId: selected.serverId } : {}),
        ...(selected && !selected.editable ? {} : { name }),
        runtimeId,
        args: args.split('\n').filter(line => line.length > 0),
        cwd,
        plainEnv,
        ...(selected ? {} : { mount: mountToSession }),
      })
      return
    }

    const latest = snapshot?.connections?.find(item => item.serverId === selected?.serverId)
    const previous = latest?.url === url ? latest.configuration : undefined
    const effectiveIssuer =
      issuer.trim()
      || (selected?.configuration.type === 'oauth' && !selected.configuration.issuer && previous?.type === 'oauth'
        ? previous.issuer
        : undefined)
    const sameClient =
      previous?.type === 'oauth'
      && (previous.clientId ?? '') === clientId.trim()
      && (previous.clientMetadataUrl ?? '') === clientMetadataUrl.trim()
      && (previous.issuer ?? '') === (effectiveIssuer ?? '')
    const authentication: McpRemoteAuthentication =
      authType === 'none'
        ? { type: 'none' }
        : authType === 'header'
          ? {
              type: 'header',
              headerName,
              prefix,
              ...(previous?.type === 'header' && previous.credentialId ? { credentialId: previous.credentialId } : {}),
            }
          : {
              type: 'oauth',
              ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
              ...(clientMetadataUrl.trim() ? { clientMetadataUrl: clientMetadataUrl.trim() } : {}),
              ...(effectiveIssuer ? { issuer: effectiveIssuer } : {}),
              ...(scopes.trim() ? { scopes: scopes.trim().split(/\s+/) } : {}),
              ...(callbackPort ? { callbackPort: Number(callbackPort) } : {}),
              ...(sameClient && previous?.type === 'oauth' && previous.clientSecretRef
                ? { clientSecretRef: previous.clientSecretRef }
                : {}),
            }
    void run({
      action: 'mcp',
      ...(selected ? { serverId: selected.serverId } : {}),
      ...(selected ? (selected.editable && selected.name !== name ? { name } : {}) : { name }),
      ...(selected?.url === url ? {} : { url }),
      authentication,
      ...(selected ? {} : { mount: mountToSession }),
    })
  }

  const marketplace = usePluginMarketplaceCatalog()
  const authState = connection?.authentication?.state ?? 'none'
  const credentialSetup =
    connection && connection.transport !== 'stdio' && connection.configuration.type === 'header'
      ? findCatalogEntryForConnection(connection, marketplace.entries)?.credentialSetup
      : undefined
  const canOneClickOAuth = Boolean(
    connection
      && connection.transport !== 'stdio'
      && connection.configuration.type !== 'header'
      && (connection.configuration.type === 'oauth'
        || authState === 'needs_auth'
        || authState === 'insufficient_scope'),
  )
  const hasOAuthAdvancedValues = Boolean(
    clientId.trim() || clientMetadataUrl.trim() || issuer.trim() || scopes.trim() || callbackPort.trim(),
  )
  const activeOperationId =
    connection?.authentication?.operationId
    ?? (connection && snapshot?.authentication?.serverId === connection.serverId
      ? snapshot.authentication.operationId
      : undefined)
  const isAuthorizing =
    authState === 'authorizing'
    || Boolean(connection && snapshot?.authentication?.serverId === connection.serverId && snapshot.authentication.state === 'authorizing')

  return (
    <div
      className="hbs-service-backdrop"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          handleClose()
        }
      }}
    >
      <div
        className="hbs-service-dialog hbs-service-detail"
        ref={modal.rootRef}
        onKeyDownCapture={modal.onKeyDownCapture}
        onKeyDown={modal.onKeyDown}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={text(serverId ? 'MCP 连接' : '添加 MCP 服务器')}
      >
        <header>
          <h2>{connection?.name ?? text('添加 MCP 服务器')}</h2>
          <button type="button" ref={modal.closeRef} onClick={handleClose} aria-label={text('关闭')}>×</button>
        </header>

        <div className="hbs-service-list">
          {connection && (
            <article key={connection.serverId}>
              <div>
                <p>{connection.transport === 'stdio' ? text('本地进程') : connection.url}</p>
                <span>
                  {text(states[authState])}
                  {!connection.enabled && ` · ${text('已停用')}`}
                </span>
                {connection.availability && (
                  <p role="status">
                    {text(availabilityLabels[connection.availability.state])}
                    {connection.availability.reasonCodes.length > 0 && ` · ${connection.availability.reasonCodes.join(' · ')}`}
                  </p>
                )}
              </div>
              <div className="hbs-service-actions">
                {(connection.editable || connection.transport !== 'stdio') && (
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => {
                      choose(connection)
                      setEditing(true)
                    }}
                  >
                    {text('配置')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => {
                    void run({
                      action: connection.transport === 'stdio' ? 'stdio' : 'mcp',
                      serverId: connection.serverId,
                      enabled: !connection.enabled,
                    })
                  }}
                >
                  {text(connection.enabled ? '停用' : '启用')}
                </button>
                {connection.removable && (
                  <button type="button" disabled={mutating} onClick={() => { void run({ action: 'delete', serverId: connection.serverId }) }}>
                    {text('删除连接')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={mutating || !connection.enabled}
                  onClick={() => { void run({ action: 'inspect', serverId: connection.serverId }) }}
                >
                  {text('检查连接')}
                </button>
                {connection.transport === 'stdio' && (
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => {
                      setEnvSecretName(prev => prev || connection.stdio?.credentialNames?.[0] || '')
                      setEnvSecretOpen(prev => !prev)
                    }}
                  >
                    {text('填写环境变量密钥')}
                  </button>
                )}
                {connection.configuration.type === 'header' && (
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => { void run({ action: 'credential', target: { kind: 'mcp-header', serverId: connection.serverId } }) }}
                  >
                    {text('填写密钥')}
                  </button>
                )}
                {credentialSetup && (
                  <a
                    className="hbs-service-link"
                    href={credentialSetup.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{text(credentialSetup.label)}</span>
                    <span aria-hidden="true">↗</span>
                  </a>
                )}
                {canOneClickOAuth && (
                  <button
                    type="button"
                    disabled={authenticating || mutating || !connection.enabled}
                    onClick={() => { void run({ action: 'authenticate', serverId: connection.serverId }) }}
                  >
                    {text('登录')}
                  </button>
                )}
                {connection.configuration.type === 'oauth' && (
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => { void run({ action: 'credential', target: { kind: 'mcp-client', serverId: connection.serverId } }) }}
                  >
                    {text('客户端密钥')}
                  </button>
                )}
                {isAuthorizing && activeOperationId && (
                  <button
                    type="button"
                    disabled={cancellingAuth}
                    onClick={() => {
                      void run({ action: 'cancel_auth', serverId: connection.serverId, operationId: activeOperationId })
                    }}
                  >
                    {text('取消登录')}
                  </button>
                )}
                {(connection.configuration.type !== 'none' || authState === 'authenticated') && (
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => { void run({ action: 'logout', serverId: connection.serverId }) }}
                  >
                    {text('退出连接')}
                  </button>
                )}
              </div>
              {credentialSetup?.hint && authState !== 'configured' && (
                <p className="hbs-service-hint">{text(credentialSetup.hint)}</p>
              )}
              {connection.authentication?.error && <p role="status">{connection.authentication.error}</p>}
              {connection.transport === 'stdio' && envSecretOpen && (
                <form
                  className="hbs-service-form"
                  onSubmit={event => {
                    event.preventDefault()
                    const trimmedName = envSecretName.trim()
                    if (!ENV_VAR_NAME_PATTERN.test(trimmedName)) {
                      setMessage('请输入有效的环境变量名称（如 API_KEY）')
                      return
                    }
                    void run({
                      action: 'credential',
                      target: { kind: 'mcp-env', serverId: connection.serverId, name: trimmedName },
                    })
                  }}
                >
                  <fieldset disabled={mutating}>
                    {connection.stdio?.credentialNames && connection.stdio.credentialNames.length > 0 && (
                      <div className="hbs-service-actions">
                        {connection.stdio.credentialNames.map(credName => (
                          <button key={credName} type="button" onClick={() => setEnvSecretName(credName)}>
                            {credName}
                          </button>
                        ))}
                      </div>
                    )}
                    <label>
                      {text('环境变量名')}
                      <input
                        placeholder="API_KEY"
                        value={envSecretName}
                        onChange={event => setEnvSecretName(event.target.value)}
                        required
                      />
                    </label>
                    <div className="hbs-service-actions">
                      <button type="submit" disabled={mutating || !envSecretName.trim()}>{text('录入密钥')}</button>
                      <button type="button" onClick={() => setEnvSecretOpen(false)}>{text('取消')}</button>
                    </div>
                  </fieldset>
                </form>
              )}
            </article>
          )}
        </div>

        {connection?.toolTimeoutMs !== undefined && (
          <form
            className="hbs-service-form"
            onSubmit={event => {
              event.preventDefault()
              const timeoutMs = toolTimeoutSeconds.trim() ? Math.round(Number(toolTimeoutSeconds) * 1000) : null
              if (timeoutMs !== null && !isValidMcpOperationTimeoutMs(timeoutMs)) {
                setMessage('请输入有效的工具超时。')
                return
              }
              void run({ action: 'tool_timeout', serverId: connection.serverId, toolTimeoutMs: timeoutMs })
            }}
          >
            <fieldset disabled={mutating}>
              <label>
                {text('工具超时（秒）')}
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  placeholder={String(connection.toolTimeoutMs / 1000)}
                  value={toolTimeoutSeconds}
                  onChange={event => setToolTimeoutSeconds(event.target.value)}
                />
              </label>
              <button type="submit">{text('保存工具超时')}</button>
            </fieldset>
          </form>
        )}

        {editing && (
          <form onSubmit={event => { event.preventDefault(); save() }} className="hbs-service-form">
            <fieldset disabled={mutating}>
              <label>
                {text('名称')}
                <input
                  disabled={Boolean(selected && !selected.editable)}
                  value={name}
                  onChange={event => setName(event.target.value)}
                  required
                />
              </label>
              {!selected && (
                <label>
                  {text('连接方式')}
                  <ThemedSelect
                    aria-label={text('连接方式')}
                    value={transport}
                    onChange={event => setTransport(event.target.value as 'http' | 'stdio')}
                  >
                    <option value="http">{text('远程服务')}</option>
                    <option value="stdio">{text('本地进程')}</option>
                  </ThemedSelect>
                </label>
              )}
              {transport === 'stdio' ? (
                <>
                  <label>
                    {text('运行时')}
                    <ThemedSelect aria-label={text('运行时')} required value={runtimeId} onChange={event => setRuntimeId(event.target.value)}>
                      <option value="">{text('选择运行时')}</option>
                      {runtimes.map(runtime => (
                        <option key={runtime.runtimeId} value={runtime.runtimeId}>{runtime.displayName}</option>
                      ))}
                      {runtimeId && !runtimes.some(runtime => runtime.runtimeId === runtimeId) && (
                        <option value={runtimeId}>{runtimeId}</option>
                      )}
                    </ThemedSelect>
                  </label>
                  <label>
                    {text('参数（每行一项）')}
                    <textarea value={args} onChange={event => setArgs(event.target.value)} rows={3} />
                  </label>
                  <label>
                    {text('工作目录')}
                    <input required value={cwd} onChange={event => setCwd(event.target.value)} />
                  </label>
                  <details>
                    <summary>{text('高级设置')}</summary>
                    <label>
                      {text('公开环境变量（每行 KEY=value）')}
                      <textarea value={env} onChange={event => setEnv(event.target.value)} rows={3} />
                    </label>
                  </details>
                </>
              ) : (
                <>
                  <label>
                    {text('服务地址')}
                    <input
                      value={url}
                      onChange={event => setUrl(event.target.value)}
                      placeholder="https://example.com/mcp"
                      required
                    />
                  </label>
                  <label>
                    {text('认证方式')}
                    <ThemedSelect value={authType} onChange={event => setAuthType(event.target.value as McpRemoteAuthentication['type'])}>
                      <option value="none">{text('无需认证')}</option>
                      <option value="header">{text('API 密钥')}</option>
                      <option value="oauth">OAuth</option>
                    </ThemedSelect>
                  </label>
                  {authType === 'header' && (
                    <>
                      <label>
                        {text('请求头名称')}
                        <input value={headerName} onChange={event => setHeaderName(event.target.value)} />
                      </label>
                      <label>
                        {text('前缀')}
                        <input value={prefix} onChange={event => setPrefix(event.target.value)} />
                      </label>
                    </>
                  )}
                  {authType === 'oauth' && (
                    <details open={hasOAuthAdvancedValues}>
                      <summary>{text('高级设置（可选 — 默认自动注册客户端）')}</summary>
                      <label>
                        {text('客户端 ID')}
                        <input value={clientId} onChange={event => setClientId(event.target.value)} />
                      </label>
                      <label>
                        {text('客户端元数据地址')}
                        <input
                          value={clientMetadataUrl}
                          onChange={event => setClientMetadataUrl(event.target.value)}
                          placeholder="https://…/client.json"
                        />
                      </label>
                      <label>
                        {text('授权服务器（可选）')}
                        <input value={issuer} onChange={event => setIssuer(event.target.value)} />
                      </label>
                      <label>
                        {text('权限范围（可选）')}
                        <input value={scopes} onChange={event => setScopes(event.target.value)} />
                      </label>
                      <label>
                        {text('回调端口（可选）')}
                        <input
                          type="number"
                          min="1"
                          max="65535"
                          value={callbackPort}
                          onChange={event => setCallbackPort(event.target.value)}
                        />
                      </label>
                      <p className="hbs-service-hint">
                        {text('默认通过动态客户端注册自动登录；仅在服务端要求固定凭据时填写客户端 ID 或已托管的客户端元数据地址。回调为 http://127.0.0.1:端口/oauth/mcp/callback。')}
                      </p>
                    </details>
                  )}
                </>
              )}
              {!selected && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}>
                  <input
                    type="checkbox"
                    checked={mountToSession}
                    onChange={event => setMountToSession(event.target.checked)}
                  />
                  <span>{text('挂载到当前会话')}</span>
                </label>
              )}
              <div className="hbs-service-actions">
                <button
                  type="submit"
                  disabled={mutating || !name.trim() || (transport === 'http' ? !url.trim() : !runtimeId || !cwd.trim())}
                >
                  {text('保存连接')}
                </button>
                {selected && (
                  <button type="button" disabled={mutating} onClick={() => setEditing(false)}>
                    {text('取消编辑')}
                  </button>
                )}
              </div>
            </fieldset>
          </form>
        )}
        {message && <p className="hbs-service-message" role="status">{text(message)}</p>}
      </div>
    </div>
  )
}
