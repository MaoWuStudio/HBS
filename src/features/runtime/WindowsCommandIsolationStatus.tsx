// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { WindowsCommandIsolationReadResult, WindowsCommandIsolationScope, WindowsCommandIsolationState } from '@shared/permissions/windowsCommandIsolation'
import { usePermissionUiText as usePrototypeText } from '@/i18n/usePermissionUiText'
import './WindowsCommandIsolationStatus.css'

export function WindowsCommandIsolationStatus({ scope, enabled }: { scope: WindowsCommandIsolationScope; enabled: boolean }) {
  const uiText = usePrototypeText()
  const [snapshot, setSnapshot] = useState<WindowsCommandIsolationReadResult | null>(null)
  const [dismissed, setDismissed] = useState(-1)
  const [busy, setBusy] = useState(false), [error, setError] = useState(false)
  const generation = useRef(0)
  const currentSnapshot = useRef(snapshot)
  currentSnapshot.current = snapshot
  useEffect(() => {
    const current = ++generation.current
    setSnapshot(null); setBusy(false); setError(false); setDismissed(-1)
    if (!enabled) return
    const pending = new Map<string, WindowsCommandIsolationState>()
    const key = (state: Pick<WindowsCommandIsolationState, 'implementation' | 'privateDesktop'>) => `${state.implementation}:${state.privateDesktop}`
    let readRevision = 0
    const reload = () => {
      const revision = ++readRevision
      void window.workbench?.getWindowsCommandIsolationState?.(scope).then(result => {
        if (generation.current !== current || revision !== readRevision) return
        const latest = result.implementation && typeof result.privateDesktop === 'boolean' ? pending.get(key({ implementation: result.implementation, privateDesktop: result.privateDesktop })) : undefined
        setSnapshot(latest && latest.revision > (result.state?.revision ?? -1) ? { ...result, state: latest } : result)
      }).catch(() => { /* No known setup failure: do not invent a banner. */ })
    }
    const unsubscribe = window.workbench?.onWindowsCommandIsolationChanged?.(state => {
      if (generation.current !== current) return
      pending.set(key(state), state)
      const selected = currentSnapshot.current
      if (selected && (!selected.applicable || state.implementation !== selected.implementation || state.privateDesktop !== selected.privateDesktop)) {
        // A new command may use updated settings; Main decides which configuration belongs here.
        reload()
        return
      }
      setSnapshot(previous => {
        if (!previous?.applicable || state.implementation !== previous.implementation || state.privateDesktop !== previous.privateDesktop) return previous
        return previous.state && previous.state.revision > state.revision ? previous : { ...previous, state }
      })
    })
    reload()
    return () => { ++generation.current; unsubscribe?.() }
  }, [enabled, scope.sessionId, scope.workspaceId])
  const state = snapshot?.applicable ? snapshot.state : null
  if (!enabled || !state || state.status === 'ready' || state.status === 'failed' && dismissed === state.revision) return null
  if (state.status === 'preparing') return <div className="hbs-command-isolation" role="status">
    <span className="hbs-activity-sweep" style={{ '--sweep-rest': 'var(--text-tertiary)', '--sweep-peak': 'var(--text-secondary)' } as CSSProperties}>{uiText(state.implementation === 'elevated' ? '正在准备命令隔离… 可能会弹出一次管理员授权' : '正在准备命令隔离…')}</span>
  </div>
  const act = async () => {
    if (busy) return
    const current = generation.current
    setBusy(true); setError(false)
    try {
      const result = await window.workbench.runWindowsCommandIsolationAction(scope, 'retry')
      if (generation.current === current) setSnapshot(previous => previous?.applicable === result.applicable && previous?.implementation === result.implementation && previous?.privateDesktop === result.privateDesktop && previous?.state && result.state && previous.state.revision > result.state.revision ? previous : result)
    } catch { if (generation.current === current) setError(true) }
    finally { if (generation.current === current) setBusy(false) }
  }
  return <section className="hbs-command-isolation hbs-command-isolation--failed" aria-label={uiText('命令隔离准备状态')}>
    <div className="hbs-command-isolation__heading"><span>{uiText('命令隔离没准备好')}</span><button type="button" aria-label={uiText('关闭命令隔离提示')} onClick={() => setDismissed(state.revision)}>×</button></div>
    <p>{state.reason && uiText(state.reason)}</p>
    {state.canRetry && <div className="hbs-command-isolation__actions"><button type="button" disabled={busy} onClick={() => { void act() }}>{uiText('重试准备')}</button></div>}
    {error && <div role="status">{uiText('操作未完成，请再试一次。')}</div>}
  </section>
}
