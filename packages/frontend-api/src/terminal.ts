// SPDX-License-Identifier: Apache-2.0
export interface HbsTerminalShellDescriptor { readonly id: string; readonly name: string; readonly version: string | null; readonly versionError?: string }
export interface HbsTerminalSourceDirectory { readonly id: string; readonly name: string; readonly path: string }
export interface HbsTerminalLaunchOptions {
  readonly shells: readonly HbsTerminalShellDescriptor[]
  readonly defaultShellId: string
  readonly resolvedDefaultShellId?: string
  readonly directories: readonly HbsTerminalSourceDirectory[]
}

/** Program-reported display state; independent of shell and command facts. */
export interface HbsTerminalProgramStatus {
  readonly id: string
  readonly state: 'idle' | 'working' | 'blocked' | 'done' | 'error'
  readonly kind?: 'permission' | 'question' | 'auth'
  readonly app?: string
  readonly title?: string
  readonly msg?: string
  readonly progress?: number
}

/** Retained command coordinates remain stable when the terminal runs another command. */
export interface HbsTerminalExecution {
  readonly id: string; readonly sourceKey: string; readonly command: string; readonly language: string
  readonly sessionId?: string | null
  /** Host ordering across terminals, including reruns in an older shell. */
  readonly sequence?: number
  readonly status?: 'starting' | 'running' | 'completed' | 'interrupted' | 'shell_exited' | 'unknown'
  readonly exitCode?: number | null
  readonly outputStart?: number
  readonly outputEnd?: number
}

/** User-terminal plugin capability. Native handles and execution leases stay in the Host. */
export interface HbsTerminalSession {
  readonly id: string
  readonly title: string
  readonly cwd: string
  readonly workspacePath?: string
  readonly cwdKnown?: boolean
  readonly shellId?: string
  readonly shellName?: string
  readonly shellVersion?: string | null
  readonly hasRunCommand?: boolean
  readonly shell: string
  readonly status: 'starting' | 'running' | 'closing' | 'exited' | 'error'
  readonly createdAt: number
  readonly outputBytes: number
  readonly exitCode: number | null
  readonly error: string | null
  readonly canClose: boolean
  /** Latest command, retained for existing terminal consumers. */
  readonly execution?: HbsTerminalExecution
  readonly executions?: readonly HbsTerminalExecution[]
  readonly inputState?: 'starting' | 'idle' | 'busy' | 'unknown'
  readonly programStatuses?: readonly HbsTerminalProgramStatus[]
  readonly lastCommand?: { readonly command: string; readonly startOffset: number; readonly endOffset: number }
}
export interface HbsTerminalState {
  readonly enabled: boolean
  readonly revision: number
  readonly sessions: readonly HbsTerminalSession[]
  readonly selectedId?: string
}
/** Opt-in output-only event. Read getState again after a revision gap. */
export interface HbsTerminalOutputUpdate {
  readonly baseRevision: number
  readonly revision: number
  readonly offsets: readonly (readonly [string, number])[]
}
export interface HbsTerminalOutput {
  readonly id: string
  readonly offset: number
  readonly nextOffset: number
  readonly totalBytes: number
  /** UTF-8 / VT bytes, represented as JSON numbers at the plugin boundary. */
  readonly data: readonly number[]
}
export interface HbsTerminalMethods {
  getState: { input: { outputEvents?: 'offsets' }; output: HbsTerminalState }
  getLaunchOptions: { input: { refresh?: boolean; workspaceCollectionId?: string | null }; output: HbsTerminalLaunchOptions }
  ensureOpened: { input: { requestId: string; columns: number; rows: number }; output: HbsTerminalState }
  create: { input: { columns: number; rows: number; shellId?: string }; output: HbsTerminalState }
  changeDirectory: { input: { id: string; directoryId: string; workspaceCollectionId?: string | null }; output: HbsTerminalState }
  select: { input: { id: string }; output: HbsTerminalState }
  quoteOutput: { input: { id: string; selection?: string; toAi?: boolean }; output: null }
  input: { input: { id: string; data: string }; output: null }
  resize: { input: { id: string; columns: number; rows: number }; output: null }
  close: { input: { id: string }; output: HbsTerminalState }
  remove: { input: { id: string }; output: HbsTerminalState }
  readOutput: { input: { id: string; offset: number }; output: HbsTerminalOutput }
  exportOutput: { input: { id: string }; output: string | null }
  openOutputDirectory: { input: Record<string, never>; output: null }
}
export type HbsTerminalMethod = keyof HbsTerminalMethods
export type HbsTerminalRequest = { [M in HbsTerminalMethod]: { method: M; input: HbsTerminalMethods[M]['input'] } }[HbsTerminalMethod]
export type HbsTerminalResponse = HbsTerminalMethods[HbsTerminalMethod]['output']
export interface HbsTerminalClient {
  request<M extends HbsTerminalMethod>(method: M, input: HbsTerminalMethods[M]['input']): Promise<HbsTerminalMethods[M]['output']>
  subscribe(listener: (state: HbsTerminalState) => void): () => void
}
