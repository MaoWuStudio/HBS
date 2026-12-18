// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { TerminalCommandMode } from '@shared/terminal/terminalWorkbench'
import { useBuiltinModuleEnabled } from '@/features/extensions/BuiltinModuleRegistry'
import { TERMINAL_COMMAND_LANGUAGE, terminalCommandSourceKey } from './terminalCommandIdentity'
import { TerminalCommandRunControls } from './TerminalCommandRunControls'

const Controller = lazy(() => import('./TerminalCommandController'))
export interface TerminalCommandControls { runButton: ReactNode; runResult: ReactNode }
export interface TerminalCommandBoundaryProps {
  text: string
  language: string
  workspaceRoot?: string
  sessionId?: string
  allowed?: boolean
  children: (controls: TerminalCommandControls) => ReactNode
}
export interface TerminalCommandControllerProps extends TerminalCommandBoundaryProps {
  commandRoot: RefObject<HTMLDivElement | null>
  runRequested: boolean
  runMode?: TerminalCommandMode
}

/** Idle code blocks retain only an affordance and a cheap existing-execution lookup. */
export function TerminalCommandBoundary(props: TerminalCommandBoundaryProps) {
  const root = useRef<HTMLDivElement>(null)
  const enabled = useBuiltinModuleEnabled('terminal')
  const [sourceKey, setSourceKey] = useState('')
  const [active, setActive] = useState(false)
  const [requested, setRequested] = useState(false)
  const [runMode, setRunMode] = useState<TerminalCommandMode>()
  const available = props.allowed !== false && TERMINAL_COMMAND_LANGUAGE.test(props.language) && Boolean(window.workbench?.terminalWorkbenchExecute)
  useLayoutEffect(() => { if (available) setSourceKey(terminalCommandSourceKey(root.current, props.text, props.sessionId)) }, [available, props.text, props.sessionId])
  useEffect(() => {
    if (!available || !sourceKey || active) return
    let mounted = true
    const accept = (state: Awaited<ReturnType<typeof window.workbench.terminalWorkbenchGetState>>) => {
      if (mounted && state.sessions.some(session => session.execution?.sourceKey === sourceKey || session.executions?.some(execution => execution.sourceKey === sourceKey))) setActive(true)
    }
    const stop = window.workbench.onTerminalWorkbenchChanged(accept)
    void window.workbench.terminalWorkbenchGetState().then(accept).catch(() => { /* Clicking Run loads the controller's error presentation. */ })
    return () => { mounted = false; stop() }
  }, [active, available, sourceKey])
  const idle: TerminalCommandControls = {
    runResult: null,
    runButton: available && sourceKey ? <TerminalCommandRunControls disabled={!enabled || requested} starting={requested}
      onRun={mode => { setRunMode(mode); setRequested(true); setActive(true) }} /> : null,
  }
  return <div ref={root} data-hbs-terminal-command>{active
    ? <Suspense fallback={props.children(idle)}><Controller {...props} commandRoot={root} runRequested={requested} runMode={runMode} /></Suspense>
    : props.children(idle)}</div>
}
