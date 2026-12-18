// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { TerminalCommandMode, TerminalWorkbenchExecution, TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import { TerminalTextDecoder } from '@shared/terminal/terminalText'
import { useWorkbenchStore } from '@/store'
import { useBuiltinModuleEnabled } from '@/features/extensions/BuiltinModuleRegistry'
import { TERMINAL_COMMAND_LANGUAGE, terminalCommandSourceKey } from './terminalCommandIdentity'

const EMPTY: TerminalWorkbenchState = { enabled: true, revision: 0, sessions: [] }

/** Message controls only observe the Host execution. Mounting never starts a process. */
export function useTerminalCommand({ text, language, workspaceRoot, sessionId, allowed = true, commandRoot }: {
  text: string; language: string; workspaceRoot?: string; sessionId?: string; allowed?: boolean; commandRoot?: RefObject<HTMLDivElement | null>
}) {
  const localRoot = useRef<HTMLDivElement>(null)
  const root = commandRoot ?? localRoot
  const [sourceKey, setSourceKey] = useState('')
  const [state, setState] = useState(EMPTY)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [preview, setPreview] = useState({ text: '', earlier: false })
  const pending = useRef(false)
  const enabled = useBuiltinModuleEnabled('terminal')
  const available = allowed && TERMINAL_COMMAND_LANGUAGE.test(language) && Boolean(window.workbench?.terminalWorkbenchExecute)
  useLayoutEffect(() => {
    if (!available) return
    setSourceKey(terminalCommandSourceKey(root.current, text, sessionId))
  }, [available, root, sessionId, text])
  useEffect(() => {
    if (!available || !sourceKey) return
    let active = true
    const accept = (next: TerminalWorkbenchState) => { if (active) setState(current => next.revision >= current.revision ? next : current) }
    const stop = window.workbench.onTerminalWorkbenchChanged(accept)
    void window.workbench.terminalWorkbenchGetState().then(accept).catch(cause => { if (active) setError(String(cause)) })
    return () => { active = false; stop() }
  }, [available, sourceKey])
  let match: { session: TerminalWorkbenchSession; execution: TerminalWorkbenchExecution } | undefined
  for (const session of state.sessions) {
    const executions = session.executions ?? (session.execution ? [session.execution] : [])
    for (const execution of executions) {
      if (execution.sourceKey !== sourceKey) continue
      // A reused older terminal can own the newest run. Unsequenced legacy
      // snapshots keep their previous terminal/history traversal order.
      if (!match || (execution.sequence ?? -Infinity) >= (match.execution.sequence ?? -Infinity)) match = { session, execution }
    }
  }
  const session = match?.session
  const execution = match?.execution
  const active = Boolean(execution && session?.execution?.id === execution.id)
  const status = execution?.status ?? (active ? session?.status : undefined)
  const running = Boolean(status && ['starting', 'running', 'closing'].includes(status))
  const canInput = Boolean(active && status === 'running' && session?.status === 'running'
    && (session.inputState === undefined || session.inputState === 'busy'))
  const live = useRef({ session, execution, canInput, enabled: enabled && state.enabled })
  live.current = { session, execution, canInput, enabled: enabled && state.enabled }
  const reader = useRef<{ terminalId: string; executionId: string; start: number; offset: number; decoder: TerminalTextDecoder; tail: string; earlier: boolean; reading: boolean } | null>(null)
  useEffect(() => {
    if (!session || !execution) {
      reader.current = null
      setPreview({ text: '', earlier: false })
      return
    }
    const start = execution.outputStart ?? 0
    const current = reader.current?.terminalId === session.id && reader.current.executionId === execution.id && reader.current.start === start
      ? reader.current : { terminalId: session.id, executionId: execution.id, start, offset: start, decoder: new TerminalTextDecoder(), tail: '', earlier: false, reading: false }
    if (reader.current !== current) setPreview({ text: '', earlier: false })
    reader.current = current
    if (current.reading) return
    current.reading = true
    const currentExecution = () => {
      const latest = live.current
      return reader.current === current && latest.session?.id === current.terminalId
        && latest.execution?.id === current.executionId && (latest.execution.outputStart ?? 0) === current.start ? latest : undefined
    }
    void (async () => {
      try {
        while (true) {
          const latest = currentExecution()
          if (!latest?.session || !latest.execution || current.offset >= (latest.execution.outputEnd ?? latest.session.outputBytes)) break
          const page = await window.workbench.terminalWorkbenchReadOutput(current.terminalId, current.offset)
          const afterRead = currentExecution()
          if (!afterRead?.session || !afterRead.execution) break
          if (page.nextOffset <= current.offset) break
          // ConPTY can begin with viewport-padding blank lines. They are kept
          // in the source log but do not consume the inline preview's tail.
          const end = afterRead.execution.outputEnd ?? afterRead.session.outputBytes
          const bytes = page.data.subarray(0, Math.max(0, end - current.offset))
          if (!bytes.length) break
          const text = (current.tail + current.decoder.push(bytes)).replace(/^(?:[ \t]*\n)+/u, '')
          const lines = text.split('\n')
          current.earlier ||= lines.length > 12 || text.length > 24_000
          current.tail = lines.slice(-12).join('\n').slice(-24_000)
          current.offset += bytes.length
          if (reader.current === current) setPreview({ text: current.tail, earlier: current.earlier })
        }
      } catch (cause) { if (currentExecution()) setError(String(cause)) }
      finally { current.reading = false }
    })()
  }, [session, execution])
  useEffect(() => () => { reader.current = null }, [])
  const action = async (run: () => Promise<unknown>) => {
    setError(null)
    try { await run(); return true } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false }
  }
  const run = async (mode?: TerminalCommandMode) => {
    if (!sourceKey || !enabled || !state.enabled || pending.current || running) return
    pending.current = true; setStarting(true)
    await action(async () => {
      const next = await window.workbench.terminalWorkbenchExecute({ command: text, language, sourceKey, sessionId: sessionId ?? useWorkbenchStore.getState().currentSessionId, cwd: workspaceRoot ?? useWorkbenchStore.getState().currentWorkspace?.path, columns: 100, rows: 30, ...(mode ? { mode } : {}) })
      setState(current => next.revision >= current.revision ? next : current)
    })
    pending.current = false; setStarting(false)
  }
  return {
    root, available: available && Boolean(sourceKey), enabled: enabled && state.enabled, session, execution, status, canInput, error, preview, running, starting, run,
    input: (data: string) => {
      const current = live.current
      if (!execution || !current.session || current.execution?.id !== execution.id || !current.canInput || !current.enabled) return Promise.resolve(false)
      return action(() => window.workbench.terminalWorkbenchInput(current.session!.id, data, execution.id))
    },
    open: () => action(async () => { if (session) { await window.workbench.terminalWorkbenchSelect(session.id, useWorkbenchStore.getState().currentSessionId); useWorkbenchStore.getState().openWorkbenchSurface('terminal') } }),
    quote: (toAi: boolean) => action(async () => { if (session && execution) await window.workbench.terminalWorkbenchQuote({ id: session.id, sessionId: useWorkbenchStore.getState().currentSessionId, toAi, executionId: execution.id }) }),
  }
}
