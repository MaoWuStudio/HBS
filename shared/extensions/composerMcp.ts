// SPDX-License-Identifier: MPL-2.0
/** An explicit, editable turn request, not a grant. No authority is recovered from prose. */
export interface ComposerMcpTurnRequest {
  readonly serverId: string
  readonly bindingDigest: string
  readonly toolName?: string
  readonly toolDigest?: string
}
export interface ComposerMcpSource {
  id: string
  name: string
  transport: 'http' | 'stdio'
  revision: string
}
export interface ComposerMcpPrompt {
  name: string
  description?: string
  revision: string
  args: { name: string; required: boolean; description?: string }[]
}
export interface ComposerMcpCatalog {
  server: ComposerMcpTurnRequest
  tools: { name: string; description?: string; request: ComposerMcpTurnRequest }[]
  prompts: ComposerMcpPrompt[]
  warnings: string[]
}
type Scope = Readonly<{ sessionId: string | null; workspacePath: string | null }>
type Operation = Scope & { serverId: string; revision: string; operationId: string }
export type ComposerMcpQuery =
  | (Scope & { type: 'servers' })
  | (Operation & { type: 'catalog' })
  | (Operation & { type: 'prompt'; name: string; promptRevision: string; args: Record<string, string> })
  | { type: 'cancel'; operationId: string }
export type ComposerMcpResult =
  | { type: 'servers'; servers: ComposerMcpSource[] }
  | { type: 'catalog'; catalog: ComposerMcpCatalog }
  | { type: 'prompt'; text: string; warnings: string[] }
  | { type: 'cancel' }
  | { type: 'error'; message: string }

export function mcpRequestLine(request: ComposerMcpTurnRequest) {
  return (
    '本轮请使用 MCP 服务 ' +
    JSON.stringify(request.serverId) +
    (request.toolName ? ' 的工具 ' + JSON.stringify(request.toolName) : '') +
    '。'
  )
}

export function matchesMcpRequestLine(text: string, request: ComposerMcpTurnRequest) {
  const line = mcpRequestLine(request)
  return text === line || text.startsWith(line + '\n')
}

export function parseComposerMcpTurnRequest(input: unknown): ComposerMcpTurnRequest | undefined {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input))
  )
    return
  const fields = Object.getOwnPropertyDescriptors(input)
  const keys = Reflect.ownKeys(input)
  if (
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        !['serverId', 'bindingDigest', 'toolName', 'toolDigest'].includes(key) ||
        !fields[key]?.enumerable ||
        typeof fields[key]?.value !== 'string',
    )
  )
    return
  const serverId: unknown = fields.serverId?.value
  const bindingDigest: unknown = fields.bindingDigest?.value
  if (
    typeof serverId !== 'string' ||
    !serverId.trim() ||
    serverId !== serverId.trim() ||
    /[\u0000-\u001f\u007f]/u.test(serverId) ||
    typeof bindingDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(bindingDigest)
  )
    return
  if (keys.length === 2) return { serverId, bindingDigest }
  const toolName: unknown = fields.toolName?.value
  const toolDigest: unknown = fields.toolDigest?.value
  if (typeof toolName === 'string' && toolName.trim() && typeof toolDigest === 'string' && /^[a-f0-9]{64}$/u.test(toolDigest))
    return { serverId, bindingDigest, toolName, toolDigest }
}
