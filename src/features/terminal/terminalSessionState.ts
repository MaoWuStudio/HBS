// SPDX-License-Identifier: MPL-2.0
import { useEffect, useSyncExternalStore } from 'react'
import type { TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { WorkbenchPanelPlacement, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { useWorkbenchStore } from '@/store'
import { isTerminalSessionSurface, terminalSessionSurface, terminalSurfaceSessionId, type TerminalSessionSurface } from './terminalSessionSurface'

let state: TerminalWorkbenchState | null = null
const listeners = new Set<() => void>()
let release: (() => void) | undefined
let generation = 0

export function acceptTerminalWorkbenchState(next: TerminalWorkbenchState): void {
  if (state && next.revision < state.revision) return
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!release && typeof window !== 'undefined' && typeof window.workbench?.terminalWorkbenchGetState === 'function') {
    const current = ++generation
    release = window.workbench.onTerminalWorkbenchChanged?.(acceptTerminalWorkbenchState)
    void window.workbench.terminalWorkbenchGetState()
      .then((next) => { if (current === generation && next) acceptTerminalWorkbenchState(next) })
      .catch((error) => console.error('[Terminal tabs]', error))
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      release?.()
      release = undefined
      state = null
      generation += 1
    }
  }
}

const idleSubscribe = () => () => {}
const emptySnapshot = () => null

export function readTerminalWorkbenchState(): TerminalWorkbenchState | null {
  return state
}

export function useTerminalWorkbenchState(enabled = true): TerminalWorkbenchState | null {
  return useSyncExternalStore(enabled ? subscribe : idleSubscribe, enabled ? readTerminalWorkbenchState : emptySnapshot)
}

/** True when the terminal is actively running a foreground command, program, or startup phase and should confirm before closing. */
export function isTerminalSessionBusy(session: TerminalWorkbenchSession | undefined): boolean {
  if (!session) return false
  if (session.status === 'exited' || session.status === 'closing') return false
  if (session.status === 'error' && !session.canClose) return false
  if (session.status === 'starting') return true
  if (session.execution && (session.execution.status === 'starting' || session.execution.status === 'running')) {
    return true
  }
  if (session.programStatuses?.some((item) => item.state === 'working' || item.state === 'blocked')) {
    return true
  }
  if (session.inputState === 'busy' || session.inputState === 'starting') {
    return true
  }
  return false
}

export function synchronizeTerminalSessions(terminal: TerminalWorkbenchState): void {
  if (!terminal.enabled) return
  const available = new Set(terminal.sessions.map((item) => terminalSessionSurface(item.id)))
  useWorkbenchStore.setState((storeState) => {
    const panel = storeState.workbenchPanel
    const kept = panel.tabs.filter((surface) => !isTerminalSessionSurface(surface) || available.has(surface))
    const tabs = [...kept]
    for (const session of terminal.sessions) {
      const surface = terminalSessionSurface(session.id)
      if (!tabs.includes(surface)) {
        tabs.push(surface)
      }
    }
    let active = panel.activeSurface
    let expanded = panel.expandedSurface
    const selectedSessionId = terminal.selectedId ?? terminal.sessions.at(-1)?.id
    const selectedSurface = selectedSessionId ? terminalSessionSurface(selectedSessionId) : null
    if (selectedSurface && tabs.includes('terminal')) {
      const legacyIndex = tabs.indexOf('terminal')
      tabs.splice(legacyIndex, 1)
      if (active === 'terminal') active = selectedSurface
      if (expanded === 'terminal') expanded = selectedSurface
    }
    if (active && !tabs.includes(active)) active = tabs[0] ?? null
    if (!active && !panel.open) active = tabs[0] ?? null
    if (expanded && !tabs.includes(expanded)) expanded = active
    if (
      tabs.length === panel.tabs.length
      && tabs.every((value, index) => value === panel.tabs[index])
      && active === panel.activeSurface
      && expanded === panel.expandedSurface
    ) {
      return storeState
    }
    return {
      workbenchPanel: {
        ...panel,
        tabs,
        activeSurface: active,
        expandedSurface: expanded,
        ...(panel.placement === 'expanded' && !expanded ? { placement: 'docked' as const } : {}),
      },
    }
  })
}

export function useTerminalSessionsSync(enabled = true): TerminalWorkbenchState | null {
  const terminal = useTerminalWorkbenchState(enabled)
  useEffect(() => {
    if (terminal) synchronizeTerminalSessions(terminal)
  }, [terminal])
  return terminal
}

export async function createWorkbenchTerminalTab(options?: {
  replaceSurface?: WorkbenchSurface
  placement?: WorkbenchPanelPlacement
  cwd?: string
}): Promise<WorkbenchSurface | null> {
  const store = useWorkbenchStore.getState()
  if (!store.builtinModules.modules.terminal) return null
  const create = typeof window !== 'undefined' ? window.workbench?.terminalWorkbenchCreate : undefined
  if (typeof create !== 'function') {
    store.openWorkbenchSurface('terminal', {
      initializeTerminal: true,
      replaceSurface: options?.replaceSurface,
      ...(options?.placement ? { placement: options.placement } : {}),
    })
    return 'terminal'
  }
  const cwd = options?.cwd ?? resolveActiveSessionExecutionWorkspace(store)?.path ?? undefined
  const next = await create({ ...(cwd ? { cwd } : {}), columns: 80, rows: 24 })
  const created = (next.selectedId ? next.sessions.find((item) => item.id === next.selectedId) : undefined) ?? next.sessions.at(-1)
  if (!created) {
    acceptTerminalWorkbenchState(next)
    return null
  }
  const surface = terminalSessionSurface(created.id)
  useWorkbenchStore.getState().openWorkbenchSurface(surface, {
    replaceSurface: options?.replaceSurface,
    ...(options?.placement ? { placement: options.placement } : {}),
  })
  acceptTerminalWorkbenchState(next)
  return surface
}

export async function selectWorkbenchTerminalTab(surface: TerminalSessionSurface, placement?: WorkbenchPanelPlacement): Promise<void> {
  const id = terminalSurfaceSessionId(surface)
  if (id && typeof window !== 'undefined' && typeof window.workbench?.terminalWorkbenchSelect === 'function') {
    const next = await window.workbench.terminalWorkbenchSelect(id, useWorkbenchStore.getState().currentSessionId)
    if (next) acceptTerminalWorkbenchState(next)
  }
  useWorkbenchStore.getState().openWorkbenchSurface(surface, placement ? { placement } : undefined)
}

export async function closeWorkbenchTerminalTab(surface: TerminalSessionSurface): Promise<void> {
  const id = terminalSurfaceSessionId(surface)
  if (id && typeof window !== 'undefined' && typeof window.workbench?.terminalWorkbenchRemove === 'function') {
    const next = await window.workbench.terminalWorkbenchRemove(id)
    if (next) acceptTerminalWorkbenchState(next)
  }
  useWorkbenchStore.getState().closeWorkbenchSurface(surface)
}
