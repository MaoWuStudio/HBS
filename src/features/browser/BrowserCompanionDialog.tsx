// SPDX-License-Identifier: MPL-2.0
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useEffect, useId, useRef, useState } from 'react'
import { AlertCircle, Check, CheckCircle2, Copy, FolderOpen, Link2, Loader2, Plug, RefreshCw, Terminal, Unplug, X } from 'lucide-react'
import type {
  HbsBrowserCompanionBrowserKind,
  HbsBrowserCompanionRequest,
  HbsBrowserCompanionState,
  HbsBrowserPageTarget,
} from '@hongbaoshu/frontend-api/plugin'
import type {
  ChromeDevtoolsMcpMode,
  ChromeDevtoolsMcpRequest,
  ChromeDevtoolsMcpStatus,
} from '@shared/extensions/extensionContracts'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useBrowserPageState } from './browserPageState'
import { showBrowserPage } from './browserPresentationState'
import { useBrowserServiceText } from './useBrowserServiceText'
import './BrowserCompanionDialog.css'

const BROWSER_META: Record<HbsBrowserCompanionBrowserKind, { label: string; extensionsUrl: string }> = {
  chrome: { label: 'Google Chrome', extensionsUrl: 'chrome://extensions' },
  edge: { label: 'Microsoft Edge', extensionsUrl: 'edge://extensions' },
}

const CHROME_REMOTE_DEBUGGING_URL = 'chrome://inspect/#remote-debugging'
const DEFAULT_CHROME_DEBUG_URL = 'http://127.0.0.1:9222'

type ChromeDevtoolsMcpResponse =
  | { ok: true; value: ChromeDevtoolsMcpStatus }
  | { ok: false; error: { code: string; message: string } }

function getChromeDevtoolsMcpApi(): ((input: ChromeDevtoolsMcpRequest) => Promise<ChromeDevtoolsMcpResponse>) | undefined {
  const workbench = window.workbench as (typeof window.workbench & {
    extensionsConfigureChromeDevtoolsMcp?: (input: ChromeDevtoolsMcpRequest) => Promise<ChromeDevtoolsMcpResponse>
  }) | undefined
  return workbench?.extensionsConfigureChromeDevtoolsMcp
}

function formatChromeDevtoolsMcpStatusLabel(
  status: ChromeDevtoolsMcpStatus | null,
  loading: boolean,
  text: (source: string) => string,
): string {
  if (loading && !status) return text('正在检查…')
  if (!status?.enabled) return text('未启用')
  const state = status.connection?.state
  if (state === 'connected') {
    if (status.mode === 'isolated') return text('已验证 · 独立实例可用')
    if (status.mode === 'browserUrl') return text('已连接 · 本机调试端口')
    return text('已连接 · 直连本机 Chrome')
  }
  if (state === 'error') return text('连接失败')
  if (state === 'target_missing') {
    return status.mode === 'browserUrl'
      ? text('未连接 · 调试端口无响应')
      : text('未连接 · 未检测到 Chrome 调试入口')
  }
  if (status.mode === 'isolated') return text('已配置 · 独立实例（待验证）')
  if (status.mode === 'browserUrl') return text('已配置 · 检测到端口（待验证）')
  return text('已配置 · 待验证连接')
}

function BrowserBadgeIcon({ browser }: { browser: HbsBrowserCompanionBrowserKind }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20">
      {browser === 'chrome' ? (
        <>
          <circle cx="10" cy="10" r="9" fill="#dfab45" />
          <path d="M2 6a9 9 0 0 1 16.6 1H10l-4 6Z" fill="#d96049" />
          <path d="M2 6l5 9h6l-3 4A9 9 0 0 1 2 6" fill="#639873" />
          <circle cx="10" cy="10" r="4" fill="#578fbe" stroke="white" />
        </>
      ) : (
        <>
          <path d="M18.5 12.5c-1 5-6 7-10 6A9 9 0 0 1 1 10C1 2 11-2 17 4c4 5 1 9-3 9-3 0-5-1.5-5-4 2 3 6 1 4-1C8 3 3 10 7 14c3 3 9 2 11.5-1.5Z" fill="#438bac" />
          <path d="M1 10C1 4 5 1 10 1c4 0 7 2 8.5 5-3-2-7-2-9 0-3-1-6 1-8.5 4Z" fill="#54ad95" />
        </>
      )}
    </svg>
  )
}

function registrationLabel(
  status: HbsBrowserCompanionState['registrations'][HbsBrowserCompanionBrowserKind] | undefined,
  text: (source: string) => string,
) {
  if (status === 'registered') return text('已注册')
  if (status === 'broken') return text('需修复')
  return text('未注册')
}

function formatCompanionError(failure: unknown, text: (source: string) => string): string {
  const raw = failure instanceof Error ? failure.message : String(failure)
  const stripped = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '')
    .replace(/\s*#<\s*CLIXML[\s\S]*$/u, '')
    .trim()
  return stripped || text('本机通信桥操作失败，请稍后重试')
}

export function BrowserCompanionDialog({
  onClose,
  onChanged,
  onDevtoolsChanged,
}: {
  onClose: () => void
  onChanged?: (next: HbsBrowserCompanionState) => void
  onDevtoolsChanged?: (next: ChromeDevtoolsMcpStatus) => void
}) {
  const text = useBrowserServiceText()
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const devtoolsUrlId = useId()
  const liveCompanion = useBrowserPageState()?.companion
  const [localState, setLocalState] = useState<HbsBrowserCompanionState | null>(liveCompanion ?? null)
  const [loading, setLoading] = useState(!liveCompanion)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [devtoolsState, setDevtoolsState] = useState<ChromeDevtoolsMcpStatus | null>(null)
  const [devtoolsLoading, setDevtoolsLoading] = useState(false)
  const [devtoolsBusy, setDevtoolsBusy] = useState(false)
  const [devtoolsTesting, setDevtoolsTesting] = useState(false)
  const [devtoolsError, setDevtoolsError] = useState('')
  const [devtoolsBrowserUrl, setDevtoolsBrowserUrl] = useState(DEFAULT_CHROME_DEBUG_URL)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const state = liveCompanion ?? localState
  const anyBusy = busy || devtoolsBusy || devtoolsTesting
  const devtoolsApiAvailable = Boolean(getChromeDevtoolsMcpApi())
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  const onDevtoolsChangedRef = useRef(onDevtoolsChanged)
  onDevtoolsChangedRef.current = onDevtoolsChanged
  const textRef = useRef(text)
  textRef.current = text

  useNativeSurfaceOverlay(true)
  useNativeDialog(ref, { onDismiss: onClose, canDismiss: reason => reason === 'close' || !anyBusy })

  useEffect(() => {
    if (liveCompanion) {
      setLocalState(liveCompanion)
      onChangedRef.current?.(liveCompanion)
    }
  }, [liveCompanion])

  useEffect(() => {
    let active = true
    const configureDevtoolsMcp = getChromeDevtoolsMcpApi()
    if (configureDevtoolsMcp) {
      setDevtoolsLoading(true)
      void configureDevtoolsMcp({ action: 'status' })
        .then(res => {
          if (!active) return
          if (res.ok) {
            setDevtoolsState(res.value)
            if (res.value.browserUrl) setDevtoolsBrowserUrl(res.value.browserUrl)
            onDevtoolsChangedRef.current?.(res.value)
          } else {
            setDevtoolsError(res.error.message)
          }
        })
        .catch(failure => {
          if (active) setDevtoolsError(formatCompanionError(failure, textRef.current))
        })
        .finally(() => {
          if (active) setDevtoolsLoading(false)
        })
    }
    const request = window.workbench?.browserCompanionRequest
    if (!request) {
      setError(textRef.current('当前环境暂不支持浏览器伴侣管理'))
      setLoading(false)
    } else {
      void (async () => {
        try {
          let next = await request({ action: 'status' })
          if (!active) return
          setLocalState(next)
          onChangedRef.current?.(next)
          if (
            !next.profiles.length
            && (next.registrations.chrome !== 'registered' || next.registrations.edge !== 'registered')
          ) {
            setBusy(true)
            try {
              next = await request({ action: 'install_host', browsers: ['chrome', 'edge'] })
              if (!active) return
              setLocalState(next)
              onChangedRef.current?.(next)
            } catch (failure) {
              if (active) setError(formatCompanionError(failure, textRef.current))
            } finally {
              if (active) setBusy(false)
            }
          }
        } catch (failure) {
          if (active) setError(formatCompanionError(failure, textRef.current))
        } finally {
          if (active) setLoading(false)
        }
      })()
    }
    return () => {
      active = false
      clearTimeout(copyTimer.current)
    }
  }, [])


  const applyDevtoolsStatus = (next: ChromeDevtoolsMcpStatus) => {
    setDevtoolsState(next)
    if (next.browserUrl) setDevtoolsBrowserUrl(next.browserUrl)
    onDevtoolsChangedRef.current?.(next)
  }

  const refreshDevtoolsStatus = async () => {
    const api = getChromeDevtoolsMcpApi()
    if (!api || devtoolsBusy || devtoolsTesting) return
    setDevtoolsLoading(true)
    setDevtoolsError('')
    try {
      const res = await api({ action: 'status' })
      if (res.ok) applyDevtoolsStatus(res.value)
      else setDevtoolsError(res.error.message)
    } catch (failure) {
      setDevtoolsError(formatCompanionError(failure, text))
    } finally {
      setDevtoolsLoading(false)
    }
  }

  const testDevtoolsConnection = async () => {
    const api = getChromeDevtoolsMcpApi()
    if (!api || devtoolsBusy || devtoolsTesting) return
    setDevtoolsTesting(true)
    setDevtoolsError('')
    try {
      const res = await api({ action: 'test' })
      if (res.ok) applyDevtoolsStatus(res.value)
      else setDevtoolsError(res.error.message)
    } catch (failure) {
      setDevtoolsError(formatCompanionError(failure, text))
    } finally {
      setDevtoolsTesting(false)
    }
  }

  const configureDevtools = async (
    input: Extract<ChromeDevtoolsMcpRequest, { action: 'configure' }>,
    options?: { autoTestWhenReady?: boolean },
  ) => {
    const api = getChromeDevtoolsMcpApi()
    if (!api || devtoolsBusy || devtoolsTesting) return
    setDevtoolsBusy(true)
    setDevtoolsError('')
    let shouldAutoTest = false
    try {
      const res = await api(input)
      if (res.ok) {
        applyDevtoolsStatus(res.value)
        shouldAutoTest = Boolean(
          options?.autoTestWhenReady
          && res.value.enabled
          && res.value.connection?.state === 'target_ready',
        )
      } else {
        setDevtoolsError(res.error.message)
      }
    } catch (failure) {
      setDevtoolsError(formatCompanionError(failure, text))
    } finally {
      setDevtoolsBusy(false)
    }
    if (shouldAutoTest) {
      setDevtoolsTesting(true)
      try {
        const tested = await api({ action: 'test' })
        if (tested.ok) applyDevtoolsStatus(tested.value)
        else setDevtoolsError(tested.error.message)
      } catch (failure) {
        setDevtoolsError(formatCompanionError(failure, text))
      } finally {
        setDevtoolsTesting(false)
      }
    }
  }

  const send = async (input: HbsBrowserCompanionRequest) => {
    const request = window.workbench?.browserCompanionRequest
    if (!request) {
      setError(text('当前环境暂不支持浏览器伴侣管理'))
      return null
    }
    const next = await request(input)
    setLocalState(next)
    onChangedRef.current?.(next)
    return next
  }

  const runAction = async (operation: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await operation()
    } catch (failure) {
      setError(formatCompanionError(failure, text))
    } finally {
      setBusy(false)
    }
  }

  const copyValue = async (key: string, value: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
      }
      setCopiedKey(key)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      setError(text('复制失败，请手动选中复制'))
    }
  }

  const installAndExport = () => runAction(async () => {
    await send({ action: 'install_host', browsers: ['chrome', 'edge'] })
    await send({ action: 'export_extension' })
  })

  const openAuthorizedTab = (target: HbsBrowserPageTarget) => {
    void runAction(async () => {
      await showBrowserPage(target)
      onClose()
    })
  }

  const anyRegistered = state
    ? state.registrations.chrome === 'registered' || state.registrations.edge === 'registered'
    : false
  const anyBroken = state
    ? state.registrations.chrome === 'broken' || state.registrations.edge === 'broken'
    : false
  const profiles = state?.profiles ?? []

  const devtoolsConnectionState = devtoolsState?.enabled ? (devtoolsState.connection?.state ?? 'target_ready') : 'disabled'
  const devtoolsConnected = devtoolsConnectionState === 'connected'
  const devtoolsWarning = devtoolsConnectionState === 'target_missing'
  const devtoolsFailed = devtoolsConnectionState === 'error'
  const devtoolsBannerClass = devtoolsConnected
    ? 'is-online'
    : devtoolsFailed
      ? 'is-error'
      : devtoolsWarning
        ? 'is-warning'
        : ''
  const devtoolsPillClass = devtoolsConnected
    ? 'is-registered'
    : devtoolsFailed
      ? 'is-error'
      : devtoolsWarning
        ? 'is-broken'
        : ''
  const devtoolsConnectedMetaParts = [
    devtoolsState?.connection?.browserVersion ?? '',
    devtoolsState?.connection?.targetPort ? `端口 ${devtoolsState.connection.targetPort}` : '',
    devtoolsState?.connection?.pageCount !== undefined ? `当前 ${devtoolsState.connection.pageCount} 个页面` : '',
  ].filter(Boolean)
  const devtoolsConnectedMeta = devtoolsConnectedMetaParts.length > 0
    ? `（${devtoolsConnectedMetaParts.join(' · ')}）`
    : ''
  const devtoolsStatusNote = devtoolsTesting
    ? text('正在通过 chrome-devtools-mcp 测试真实连接（若 Chrome 弹出「允许远程调试」，请点击允许）…')
    : devtoolsState?.enabled
      ? devtoolsConnected
        ? devtoolsState.mode === 'isolated'
          ? text('已通过端到端连接验证，AI 调用时可正常启动独立调试浏览器实例。')
          : text('已通过 chrome-devtools-mcp 真实连通目标 Chrome{{meta}}。').replace('{{meta}}', devtoolsConnectedMeta)
        : (devtoolsState.connection?.detail || devtoolsState.connection?.summary || text('MCP 已配置，尚未验证与 Chrome 的真实连接，请点击「测试连接」。'))
      : ''

  return (
    <dialog
      ref={ref}
      className="hbs-browser-companion-dialog"
      aria-labelledby={titleId}
      {...({ closedby: anyBusy ? 'none' : 'any' } as Record<string, unknown>)}
    >
      <header>
        <div>
          <h2 id={titleId}>{text('连接 Chrome / Edge 主力浏览器')}</h2>
          <p>{text('免关闭浏览器、免导出 v20 加密 Cookie，支持 Google 官方直连或伴侣扩展按标签页授权')}</p>
        </div>
        <button type="button" aria-label={text('关闭')} disabled={anyBusy} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div className="hbs-browser-companion-body">
        <section
          className={`hbs-browser-companion-banner ${devtoolsBannerClass}`}
          aria-label={text('Google 官方 Chrome DevTools 直连（免装扩展 · Chrome 144+）')}
        >
          <div
            className="hbs-browser-companion-banner-head"
            style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              {devtoolsConnected
                ? <CheckCircle2 size={16} aria-hidden="true" />
                : devtoolsWarning || devtoolsFailed
                  ? <AlertCircle size={16} aria-hidden="true" />
                  : <Terminal size={15} aria-hidden="true" />}
              <strong>{text('Google 官方 Chrome DevTools 直连（免装扩展 · Chrome 144+）')}</strong>
            </span>
            <span className={`hbs-browser-companion-reg-pill ${devtoolsPillClass}`}>
              <em>{formatChromeDevtoolsMcpStatusLabel(devtoolsState, devtoolsLoading, text)}</em>
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-primary)' }}>
              {text('AI 直连本机已登录 Chrome (--autoConnect)')}
            </div>
            <p>{text('1. 在 Chrome 地址栏打开下方地址并勾选允许远程调试：')}</p>
            <div className="hbs-browser-companion-path-box">
              <code title={CHROME_REMOTE_DEBUGGING_URL}>{CHROME_REMOTE_DEBUGGING_URL}</code>
              <button
                type="button"
                className="hbs-browser-companion-ghost-btn"
                disabled={anyBusy}
                onClick={() => void copyValue('devtools:remote-debugging', CHROME_REMOTE_DEBUGGING_URL)}
              >
                {copiedKey === 'devtools:remote-debugging'
                  ? <Check size={12} aria-hidden="true" />
                  : <Copy size={12} aria-hidden="true" />}
                {text(copiedKey === 'devtools:remote-debugging' ? '已复制' : '复制地址')}
              </button>
            </div>
            <p>{text('2. 配置 chrome-devtools-mcp 并测试真实连接（首次连接时需在 Chrome 弹窗点「允许」）。')}</p>
          </div>

          {devtoolsStatusNote && (
            <div
              role={devtoolsFailed ? 'alert' : 'status'}
              className={`hbs-browser-companion-status-note ${devtoolsBannerClass}`}
            >
              {devtoolsStatusNote}
            </div>
          )}

          <div className="hbs-browser-companion-step-actions">
            {(!devtoolsState?.enabled || devtoolsState.mode !== 'autoConnect') ? (
              <button
                type="button"
                className="hbs-browser-companion-primary-btn"
                disabled={anyBusy || !devtoolsApiAvailable}
                onClick={() => void configureDevtools(
                  { action: 'configure', mode: 'autoConnect', enabled: true },
                  { autoTestWhenReady: true },
                )}
              >
                {devtoolsBusy || devtoolsTesting
                  ? <Loader2 size={14} className="hbs-browser-companion-spin" aria-hidden="true" />
                  : <Plug size={14} aria-hidden="true" />}
                {text(devtoolsTesting ? '正在测试连接…' : '启用并测试本机 Chrome 直连')}
              </button>
            ) : (
              <button
                type="button"
                className="hbs-browser-companion-primary-btn"
                disabled={anyBusy || !devtoolsApiAvailable}
                onClick={() => void testDevtoolsConnection()}
              >
                {devtoolsTesting
                  ? <Loader2 size={14} className="hbs-browser-companion-spin" aria-hidden="true" />
                  : <Plug size={14} aria-hidden="true" />}
                {text(devtoolsTesting ? '正在测试连接…' : devtoolsConnected || devtoolsFailed ? '重新测试连接' : '测试连接')}
              </button>
            )}
            {devtoolsState?.enabled && devtoolsState.mode !== 'autoConnect' && (
              <button
                type="button"
                className="hbs-browser-companion-ghost-btn"
                disabled={anyBusy || !devtoolsApiAvailable}
                onClick={() => void testDevtoolsConnection()}
              >
                {devtoolsTesting
                  ? <Loader2 size={13} className="hbs-browser-companion-spin" aria-hidden="true" />
                  : <Plug size={13} aria-hidden="true" />}
                {text(devtoolsTesting ? '正在测试…' : '测试当前模式')}
              </button>
            )}
            {devtoolsState?.enabled && (
              <button
                type="button"
                className="hbs-browser-companion-ghost-btn"
                disabled={anyBusy || devtoolsLoading || !devtoolsApiAvailable}
                onClick={() => void refreshDevtoolsStatus()}
              >
                <RefreshCw size={12} className={devtoolsLoading ? 'hbs-browser-companion-spin' : undefined} aria-hidden="true" />
                {text('刷新检测')}
              </button>
            )}
            {devtoolsState?.enabled && (
              <button
                type="button"
                className="hbs-browser-companion-ghost-btn"
                disabled={anyBusy || !devtoolsApiAvailable}
                onClick={() => void configureDevtools({
                  action: 'configure',
                  mode: devtoolsState.mode,
                  ...(devtoolsState.mode === 'browserUrl' && devtoolsState.browserUrl ? { browserUrl: devtoolsState.browserUrl } : {}),
                  enabled: false,
                })}
              >
                {text('停用')}
              </button>
            )}
          </div>

          <details style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 8, marginTop: 2 }}>
            <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--text-secondary)', userSelect: 'none' }}>
              {text('更多连接模式（独立实例 / 本机调试端口）')}
            </summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9, paddingTop: 8 }}>
              <div className="hbs-browser-companion-step-actions">
                <button
                  type="button"
                  className="hbs-browser-companion-ghost-btn"
                  style={devtoolsState?.enabled && devtoolsState.mode === 'isolated' ? { borderColor: 'var(--accent)', color: 'var(--text-primary)' } : undefined}
                  disabled={anyBusy || !devtoolsApiAvailable}
                  onClick={() => void configureDevtools({ action: 'configure', mode: 'isolated', enabled: true })}
                >
                  {devtoolsState?.enabled && devtoolsState.mode === 'isolated' && <Check size={12} aria-hidden="true" />}
                  {text('独立调试浏览器实例 (isolated)')}
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <label htmlFor={devtoolsUrlId} style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {text('本机调试端口 (browserUrl)')}
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    id={devtoolsUrlId}
                    type="url"
                    value={devtoolsBrowserUrl}
                    placeholder={DEFAULT_CHROME_DEBUG_URL}
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="none"
                    disabled={anyBusy || !devtoolsApiAvailable}
                    onChange={event => {
                      setDevtoolsBrowserUrl(event.target.value)
                      if (devtoolsError) setDevtoolsError('')
                    }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      height: 30,
                      padding: '0 9px',
                      borderRadius: 8,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--surface-elevated)',
                      color: 'var(--text-primary)',
                      fontFamily: '"Cascadia Code", Consolas, monospace',
                      fontSize: 11.5,
                    }}
                  />
                  <button
                    type="button"
                    className="hbs-browser-companion-ghost-btn"
                    disabled={anyBusy || !devtoolsApiAvailable || !devtoolsBrowserUrl.trim()}
                    onClick={() => void configureDevtools({
                      action: 'configure',
                      mode: 'browserUrl',
                      browserUrl: devtoolsBrowserUrl.trim(),
                      enabled: true,
                    }, { autoTestWhenReady: true })}
                  >
                    {text('保存并检测')}
                  </button>
                </div>
              </div>
            </div>
          </details>

          {devtoolsError && <div role="alert" className="hbs-browser-companion-error">{devtoolsError}</div>}
        </section>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
          <strong style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
            {text('Chrome / Edge 伴侣扩展（逐页授权 · 支持 Edge）')}
          </strong>
        </div>

        {loading && !state ? (
          <div className="hbs-browser-companion-loading" role="status">
            <Loader2 size={15} className="hbs-browser-companion-spin" aria-hidden="true" />
            <span>{text('正在检查本机伴侣桥与扩展状态…')}</span>
          </div>
        ) : (
          <>
            <section className={`hbs-browser-companion-banner ${profiles.length ? 'is-online' : ''}`} role="status">
              <div className="hbs-browser-companion-banner-head">
                {profiles.length > 0 ? (
                  <>
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <strong>
                      {text('已配对在线 · {{p}} 个浏览器实例 · {{t}} 个已授权标签页')
                        .replace('{{p}}', String(profiles.length))
                        .replace('{{t}}', String(profiles.reduce((sum, p) => sum + p.tabs.length, 0)))}
                    </strong>
                  </>
                ) : (
                  <>
                    <Link2 size={16} aria-hidden="true" />
                    <strong>{text('尚未连接到 Chrome / Edge 伴侣扩展')}</strong>
                  </>
                )}
              </div>
              {profiles.length > 0 ? (
                <div className="hbs-browser-companion-profiles">
                  {profiles.map(profile => (
                    <div key={profile.profileId} className="hbs-browser-companion-profile">
                      <div className="hbs-browser-companion-profile-top">
                        <span className="hbs-browser-companion-profile-id">
                          <BrowserBadgeIcon browser={profile.browser} />
                          <span>
                            <strong>{BROWSER_META[profile.browser].label} · {profile.profileName}</strong>
                            <small>
                              {text('{{n}} 个已授权标签页')
                                .replace('{{n}}', String(profile.tabs.length))}
                              {' · '}
                              {text(profile.allowNewTabs ? '允许新建受控页' : '仅访问已勾选页')}
                            </small>
                          </span>
                        </span>
                        <button
                          type="button"
                          className="hbs-browser-companion-ghost-btn"
                          disabled={busy}
                          onClick={() => void runAction(() => send({ action: 'disconnect_profile', profileId: profile.profileId }))}
                        >
                          <Unplug size={12} aria-hidden="true" />
                          {text('断开')}
                        </button>
                      </div>
                      {profile.tabs.length > 0 && (
                        <div className="hbs-browser-companion-tab-list">
                          {profile.tabs.map(tab => (
                            <button
                              key={`${profile.profileId}:${tab.target.tabId}`}
                              type="button"
                              className="hbs-browser-companion-tab-chip"
                              disabled={busy}
                              title={tab.url}
                              onClick={() => openAuthorizedTab(tab.target)}
                            >
                              <span>{tab.title || tab.url}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p>{text('按下方三步完成一次配对后，即可直接复用已登录网页，空闲时无调试横幅。')}</p>
              )}
            </section>

            <ol className="hbs-browser-companion-steps">
              <li className="hbs-browser-companion-step">
                <div className="hbs-browser-companion-step-head">
                  <span className="hbs-browser-companion-step-num">1</span>
                  <div className="hbs-browser-companion-step-copy">
                    <strong>{text('注册本机通信桥并准备扩展包')}</strong>
                    <small>{text('仅写入当前用户级配置，不请求管理员权限')}</small>
                  </div>
                </div>
                {state && (
                  <div className="hbs-browser-companion-reg-row">
                    {(['chrome', 'edge'] as const).map(browser => (
                      <span
                        key={browser}
                        className={`hbs-browser-companion-reg-pill is-${state.registrations[browser]}`}
                      >
                        <BrowserBadgeIcon browser={browser} />
                        <span>{BROWSER_META[browser].label}</span>
                        <em>{registrationLabel(state.registrations[browser], text)}</em>
                      </span>
                    ))}
                  </div>
                )}
                <div className="hbs-browser-companion-step-actions">
                  <button
                    type="button"
                    className="hbs-browser-companion-primary-btn"
                    disabled={busy}
                    onClick={() => void installAndExport()}
                  >
                    {busy ? <Loader2 size={14} className="hbs-browser-companion-spin" aria-hidden="true" /> : <Plug size={14} aria-hidden="true" />}
                    {text(anyBroken ? '修复本机桥并导出扩展' : anyRegistered ? '重新同步本机桥并导出扩展' : '一键注册本机桥并导出扩展')}
                  </button>
                  {anyRegistered && (
                    <button
                      type="button"
                      className="hbs-browser-companion-ghost-btn"
                      disabled={busy}
                      onClick={() => void runAction(() => send({ action: 'uninstall_host', browsers: ['chrome', 'edge'] }))}
                    >
                      {text('取消本机注册')}
                    </button>
                  )}
                </div>
              </li>

              <li className="hbs-browser-companion-step">
                <div className="hbs-browser-companion-step-head">
                  <span className="hbs-browser-companion-step-num">2</span>
                  <div className="hbs-browser-companion-step-copy">
                    <strong>{text('在浏览器中加载伴侣扩展')}</strong>
                    <small>{text('粘贴下方地址到浏览器地址栏 → 开启右上角「开发者模式」→ 点击「加载已解压的扩展程序」选择该目录')}</small>
                  </div>
                </div>
                {state?.extensionDir && (
                  <div className="hbs-browser-companion-path-box">
                    <code title={state.extensionDir}>{state.extensionDir}</code>
                    <button
                      type="button"
                      className="hbs-browser-companion-ghost-btn"
                      disabled={busy}
                      onClick={() => void copyValue('dir', state.extensionDir)}
                    >
                      {copiedKey === 'dir' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      {text(copiedKey === 'dir' ? '已复制' : '复制路径')}
                    </button>
                  </div>
                )}
                <div className="hbs-browser-companion-step-actions">
                  <button
                    type="button"
                    className="hbs-browser-companion-ghost-btn"
                    disabled={busy}
                    onClick={() => void runAction(() => send({ action: 'reveal_extension_dir' }))}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    {text('打开扩展文件夹')}
                  </button>
                  {(['chrome', 'edge'] as const).map(browser => {
                    const url = BROWSER_META[browser].extensionsUrl
                    const key = `url:${browser}`
                    return (
                      <button
                        key={browser}
                        type="button"
                        className="hbs-browser-companion-ghost-btn"
                        disabled={busy}
                        onClick={() => void copyValue(key, url)}
                      >
                        {copiedKey === key ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                        <span>{copiedKey === key ? text('已复制地址') : url}</span>
                      </button>
                    )
                  })}
                </div>
              </li>

              <li className="hbs-browser-companion-step">
                <div className="hbs-browser-companion-step-head">
                  <span className="hbs-browser-companion-step-num">3</span>
                  <div className="hbs-browser-companion-step-copy">
                    <strong>{text('按标签页按需授权')}</strong>
                    <small>{text('点击浏览器右上角「鸿宝书浏览器伴侣」图标，打开「允许鸿宝书访问此标签页」即可免导入直连；未勾选标签页完全隔离。')}</small>
                  </div>
                </div>
              </li>
            </ol>

            {error && <div role="alert" className="hbs-browser-companion-error">{error}</div>}
          </>
        )}
      </div>

      <footer>
        <button type="button" disabled={anyBusy} onClick={onClose}>{text('完成')}</button>
      </footer>
    </dialog>
  )
}
