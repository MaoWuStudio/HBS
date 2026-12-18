// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_CONTEXT_ORIGINAL_CHANNEL = 'runtime-context:read-original'
export type RuntimeContextOriginalRequest = {
  sessionId: string
  offset?: number
  expectedRevision?: string
} & ({ kind: 'tool-definition'; name: string } | { kind: 'tool-result'; messageId: string; toolCallId: string } | { kind: 'project-memory'; turnId: string })
export interface RuntimeContextOriginalPage {
  title: string
  sourceKind: 'current-tool-definition' | 'canonical-tool-result' | 'legacy-result-preview' | 'retained-project-memory'
  format: 'text' | 'json'
  revision: string
  offset: number
  nextOffset: number | null
  totalLength: number
  content: string
}
export interface RuntimeContextOriginalApi { readRuntimeContextOriginal(input: RuntimeContextOriginalRequest): Promise<RuntimeContextOriginalPage> }
