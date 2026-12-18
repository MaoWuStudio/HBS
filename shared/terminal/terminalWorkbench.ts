// SPDX-License-Identifier: MPL-2.0
export type TerminalCommandMode = 'reuse' | 'new'

export interface TerminalShellDescriptor { id: string; name: string; version: string | null; versionError?: string }
export interface TerminalSourceDirectory { id: string; name: string; path: string }
export interface TerminalLaunchOptions {
  shells: TerminalShellDescriptor[]
  defaultShellId: string
  resolvedDefaultShellId?: string
  directories: TerminalSourceDirectory[]
}

/** Untrusted program-reported display state; never command/reuse authority. */
export interface TerminalProgramStatus {
  id: string
  state: 'idle' | 'working' | 'blocked' | 'done' | 'error'
  kind?: 'permission' | 'question' | 'auth'
  app?: string
  title?: string
  msg?: string
  progress?: number
}

/** A command owns its output range independently of the persistent shell. */
export interface TerminalWorkbenchExecution {
  id: string; sourceKey: string; command: string; language: string
  sessionId?: string | null
  /** Host ordering across different terminals, including reruns on an older shell. */
  sequence?: number
  status?: 'starting' | 'running' | 'completed' | 'interrupted' | 'shell_exited' | 'unknown'
  exitCode?: number | null
  outputStart?: number
  outputEnd?: number
}

/** User terminal display state. Native execution leases never cross preload. */
export interface TerminalWorkbenchSession {
  id: string
  title: string
  cwd: string
  /** Immutable creation binding, independent of a user's later cd. */
  workspacePath?: string
  cwdKnown?: boolean
  shellId?: string
  shellName?: string
  shellVersion?: string | null
  hasRunCommand?: boolean
  shell: string
  status: 'starting' | 'running' | 'closing' | 'exited' | 'error'
  createdAt: number
  outputBytes: number
  exitCode: number | null
  error: string | null
  canClose: boolean
  /** Foreground command facts are independent of the persistent shell's status/exitCode. */
  execution?: TerminalWorkbenchExecution
  /** Kept for message cards and output references after this shell runs another command. */
  executions?: TerminalWorkbenchExecution[]
  inputState?: 'starting' | 'idle' | 'busy' | 'unknown'
  programStatuses?: TerminalProgramStatus[]
  lastCommand?: { command: string; startOffset: number; endOffset: number }
}
export interface TerminalWorkbenchState {
  enabled: boolean
  revision: number
  sessions: TerminalWorkbenchSession[]
  selectedId?: string
}

/** Output pages live with the Host. These offsets advance a known state snapshot. */
export interface TerminalOutputUpdate {
  readonly baseRevision: number
  readonly revision: number
  readonly offsets: ReadonlyArray<readonly [string, number]>
}

export function applyTerminalOutputUpdate(state: TerminalWorkbenchState, update: TerminalOutputUpdate): TerminalWorkbenchState | undefined {
  if (update.revision <= state.revision) return state
  // getState can observe persisted output during this coalescing interval.
  // The offsets cover every changed terminal since baseRevision.
  if (update.baseRevision > state.revision) return undefined
  const offsets = new Map(update.offsets)
  return { ...state, revision: update.revision, sessions: state.sessions.map(session => {
    const offset = offsets.get(session.id)
    return offset === undefined || offset === session.outputBytes ? session : { ...session, outputBytes: offset }
  }) }
}
export interface TerminalWorkbenchCreateRequest {
  cwd?: string
  columns: number
  rows: number
}
export interface TerminalWorkbenchOutput {
  id: string
  offset: number
  nextOffset: number
  totalBytes: number
  data: Uint8Array
}
export interface TerminalWorkbenchExecuteRequest extends TerminalWorkbenchCreateRequest {
  sessionId?: string | null
  /** Explicit button action overrides the saved command mode. */
  mode?: TerminalCommandMode
  sourceKey: string
  command: string
  language: string
}
export interface TerminalOutputReference {
  id: string
  terminalId: string
  executionId?: string
  title: string
  command?: string
  /** Immutable user-selected output, paged through the read-only Host file_read tool. */
  address: string
  text: string
  totalCharacters: number
  previewOnly: boolean
}
export interface TerminalQuoteRequest { id: string; selection?: string; toAi?: boolean; executionId?: string }
export interface TerminalQuoteEvent { reference: TerminalOutputReference; sessionId: string | null; toAi: boolean }
