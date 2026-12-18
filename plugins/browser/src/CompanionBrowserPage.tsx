// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HbsBrowserCompanionProfile,
  HbsBrowserCompanionTab,
  HbsBrowserPageFrame,
  HbsBrowserPageTarget,
  HbsBrowserPresentationRequest,
} from '@hongbaoshu/frontend-api/plugin'
import { browserClient } from './bridge'
import { useBrowserEnvironment, usePrototypeText } from './environment'

type CompanionTarget = Extract<HbsBrowserPageTarget, { engine: 'companion' }>

function matchesTarget(candidate: HbsBrowserPageTarget | undefined, target: CompanionTarget): boolean {
  return candidate?.engine === 'companion'
    && candidate.profileId === target.profileId
    && candidate.tabId === target.tabId
}

export function CompanionBrowserPage({
  target,
  profile,
  tab,
  visible,
  refreshRequest = 0,
  presentations = [],
  onControl,
}: {
  target: CompanionTarget
  profile?: HbsBrowserCompanionProfile
  tab?: HbsBrowserCompanionTab
  visible: boolean
  refreshRequest?: number
  presentations?: readonly HbsBrowserPresentationRequest[]
  onControl: (action: 'pause' | 'takeover' | 'resume' | 'finish') => void
}) {
  const text = usePrototypeText()
  const { nativeVisible } = useBrowserEnvironment()
  const [observedFrame, setObservedFrame] = useState<HbsBrowserPageFrame | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [localRefresh, setLocalRefresh] = useState(0)
  const acknowledged = useRef(new Set<string>())
  const previousPhase = useRef<HbsBrowserCompanionTab['phase'] | undefined>(undefined)
  const lastCapturedKey = useRef<string>('')

  const frame = observedFrame && matchesTarget(observedFrame.target, target) ? observedFrame : null
  const phase = tab?.control?.phase ?? tab?.phase
  const canCapture = Boolean(visible && tab && (tab.phase === 'waiting' || tab.phase === 'ended'))
  const browserLabel = (tab?.browser ?? profile?.browser) === 'edge' ? 'Microsoft Edge' : 'Google Chrome'
  const controlled = Boolean(tab?.control && tab.control.phase !== 'ended')
  const humanOrPaused = phase === 'human' || phase === 'paused'

  const acknowledge = useCallback(async () => {
    if (!visible || !nativeVisible) return
    for (const request of presentations) {
      if (acknowledged.current.has(request.id) || !matchesTarget(request.target, target)) continue
      acknowledged.current.add(request.id)
      try {
        await browserClient.request('settlePresentation', {
          requestId: request.id,
          reason: tab ? 'displayed' : 'target_unavailable',
        })
      } catch (failure) {
        acknowledged.current.delete(request.id)
        throw failure
      }
    }
  }, [visible, nativeVisible, presentations, target, tab])

  useEffect(() => {
    void acknowledge().catch(failure => setError(String(failure)))
  }, [acknowledge, frame?.dataUrl])

  useEffect(() => {
    const prev = previousPhase.current
    previousPhase.current = tab?.phase
    if (!canCapture || !tab) return
    const transitionedFromRunning = prev === 'running' && (tab.phase === 'waiting' || tab.phase === 'ended')
    const captureKey = `${target.profileId}:${target.tabId}:${tab.documentRevision}:${refreshRequest}:${localRefresh}`
    if (!transitionedFromRunning && lastCapturedKey.current === captureKey && frame) return
    lastCapturedKey.current = captureKey

    let disposed = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const capture = async (allowRetry: boolean) => {
      setLoading(true)
      try {
        const next = await browserClient.request('getPageFrame', { target })
        if (!disposed) {
          if (next) setObservedFrame(next)
          setError(null)
        }
      } catch (failure) {
        if (disposed) return
        const message = failure instanceof Error ? failure.message : String(failure)
        if (/browser_user_takeover/u.test(message)) {
          setError(null)
        } else if (/browser_tab_busy|browser_document_changed/u.test(message)) {
          setError(null)
          if (allowRetry) {
            retryTimer = setTimeout(() => { void capture(false) }, 400)
          }
        } else {
          setError(message)
        }
      } finally {
        if (!disposed) setLoading(false)
      }
    }
    void capture(true)
    return () => {
      disposed = true
      clearTimeout(retryTimer)
    }
  }, [canCapture, tab?.phase, tab?.documentRevision, target.profileId, target.tabId, refreshRequest, localRefresh])

  const statusText = !tab
    ? text('原标签页已关闭或已撤销授权')
    : phase === 'running'
      ? text('AI 正在你的 {{browser}} 窗口中操作此标签页…').replace('{{browser}}', browserLabel)
      : phase === 'human'
        ? text('已交由你在 {{browser}} 窗口直接操作（调试横幅已释放）').replace('{{browser}}', browserLabel)
        : phase === 'paused'
          ? text('任务已暂停 · 可直接在 {{browser}} 窗口查看或点击继续 AI').replace('{{browser}}', browserLabel)
          : frame
            ? text('按需快照 · {{time}}').replace('{{time}}', new Date(frame.capturedAt).toLocaleTimeString())
            : loading
              ? text('正在获取当前标签页快照…')
              : text('已连接 {{browser}} 标签页，空闲时零调试横幅').replace('{{browser}}', browserLabel)

  return (
    <div
      data-companion-page={`${target.profileId}:${target.tabId}`}
      style={{
        width: '100%',
        height: '100%',
        minHeight: 0,
        position: 'relative',
        overflow: 'hidden',
        background: 'var(--surface-1)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden', display: 'grid', placeItems: 'center' }}>
        {frame ? (
          <img
            src={frame.dataUrl}
            alt={text('主力浏览器标签页快照')}
            draggable={false}
            style={{ width: '100%', height: '100%', objectFit: 'contain', objectPosition: 'top left', display: 'block', userSelect: 'none' }}
          />
        ) : (
          <div style={{ padding: 20, maxWidth: 420, textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12.5, lineHeight: 1.6 }}>
            <strong style={{ display: 'block', marginBottom: 6, color: 'var(--text-primary)', fontSize: 13.5 }}>
              {tab?.title || browserLabel}
            </strong>
            <span>{statusText}</span>
          </div>
        )}
      </div>

      <div
        role={error ? 'alert' : 'status'}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
          padding: '7px 10px',
          borderTop: '1px solid var(--border-subtle)',
          background: 'var(--surface-elevated)',
          color: 'var(--text-secondary)',
          fontSize: 11.5,
        }}
      >
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <strong style={{ color: 'var(--text-primary)', fontWeight: 500, marginRight: 6 }}>
            {browserLabel}
            {tab?.profileName ? ` · ${tab.profileName}` : ''}
          </strong>
          <span>{error || statusText}</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none' }}>
          {tab && controlled && (humanOrPaused ? (
            <button
              type="button"
              onClick={() => onControl('resume')}
              style={{ padding: '3px 9px', borderRadius: 6, border: 0, background: 'var(--accent)', color: 'var(--accent-contrast, #fff)', fontSize: 11.5, cursor: 'pointer' }}
            >
              {text('继续 AI')}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={phase === 'pausing'}
                onClick={() => onControl('pause')}
                style={{ padding: '3px 9px', borderRadius: 6, border: '1px solid var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-primary)', fontSize: 11.5, cursor: 'pointer' }}
              >
                {text('暂停')}
              </button>
              <button
                type="button"
                disabled={phase === 'pausing'}
                onClick={() => onControl('takeover')}
                style={{ padding: '3px 9px', borderRadius: 6, border: '1px solid var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-primary)', fontSize: 11.5, cursor: 'pointer' }}
              >
                {text('接管页面')}
              </button>
            </>
          ))}
          {tab && canCapture && (
            <button
              type="button"
              disabled={loading}
              onClick={() => setLocalRefresh(value => value + 1)}
              style={{ padding: '3px 9px', borderRadius: 6, border: '1px solid var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-secondary)', fontSize: 11.5, cursor: 'pointer' }}
            >
              {text(loading ? '刷新中…' : '刷新画面')}
            </button>
          )}
        </span>
      </div>
    </div>
  )
}
