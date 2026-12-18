// SPDX-License-Identifier: MPL-2.0
export type RuntimeDomainName = 'runtime'

export type RuntimeCommandActionKind =
  | 'read'
  | 'write'
  | 'command'
  | 'network'
  | 'mcp'

export interface RuntimeCommandHelp {
  name: string
  domain: RuntimeDomainName
  summary: string
  why: string
  compatibility: string
  experiments: string[]
  actionKind?: RuntimeCommandActionKind
  /** Compatibility projection only; derive from actionKind instead of treating as authority. */
  readOnly?: boolean
}

export interface RuntimeDomainStatus {
  name: RuntimeDomainName
  loaded: boolean
  commands: string[]
  why: string
  compatibility: string
  experiments: string[]
}

export interface RuntimeCommandEvent {
  id: string
  recordedAt: number
  command: string
  ok: boolean
  transportScope: 'main_process_shared' | 'cli_stdio_isolated'
  backendType?: string
  provider?: string
  workspaceRoot?: string
  errorCode?: string
}

export interface RuntimeCommandResult {
  ok: boolean
  command: string
  data?: Record<string, unknown>
  error?: {
    code: string
    message: string
    details?: Record<string, unknown>
  }
}
