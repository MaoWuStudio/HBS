// SPDX-License-Identifier: MPL-2.0
import type { JsonObject, JsonValue } from '@hongbaoshu/harness-core'

export interface ProgrammaticToolDescription {
  readonly name: string
  readonly namespace: 'hbs' | 'mcp' | 'catalog' | 'results'
}

export interface ProgrammaticDiagnostic {
  readonly name: string
  readonly message: string
  readonly stack?: string
}

export type ProgrammaticCompletion = Readonly<{ fieldHints?: readonly string[] }> & (
  | Readonly<{ status: 'completed'; value: JsonValue; logs: readonly string[]; pendingCalls: number }>
  | Readonly<{ status: 'failed' | 'cancelled'; error: ProgrammaticDiagnostic; logs: readonly string[]; pendingCalls: number }>
)

export type ProgrammaticHostMessage =
  | Readonly<{ type: 'run'; code: string; tools: readonly ProgrammaticToolDescription[]; memoryLimitBytes?: number }>
  | Readonly<{ type: 'open_pure_transform'; code: string }>
  | Readonly<{ type: 'run_pure_transform'; id: number; hook: PureTransformHook; inputJson: string }>
  | Readonly<{ type: 'close_pure_transform' }>
  | Readonly<{ type: 'tool_result'; id: string; value: JsonValue; error?: undefined }>
  | Readonly<{ type: 'tool_result'; id: string; error: JsonObject; value?: undefined }>

export type ProgrammaticWorkerMessage =
  | Readonly<{ type: 'ready' }>
  | Readonly<{ type: 'pure_transform_ready'; hooks: readonly PureTransformHook[] }>
  | Readonly<{ type: 'pure_transform_result'; id: number; outputJson: string | null }>
  | Readonly<{ type: 'pure_transform_failed'; message: string }>
  | Readonly<{ type: 'pure_transform_closed' }>
  | Readonly<{ type: 'tool_call'; id: string; name: string; namespace: ProgrammaticToolDescription['namespace']; arguments: JsonObject }>
  | Readonly<{ type: 'result'; result: ProgrammaticCompletion }>

export const pureTransformHooks = ['transformRequest', 'transformSseEvent', 'transformResponse', 'transformError', 'transformCatalog'] as const
export type PureTransformHook = typeof pureTransformHooks[number]

export class ProgrammaticToolError extends Error {
  constructor(readonly details: JsonObject) {
    super(typeof details.message === 'string' ? details.message : 'Tool execution failed.')
    this.name = typeof details.name === 'string' ? details.name : 'ToolError'
  }
}
