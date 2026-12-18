// SPDX-License-Identifier: MPL-2.0
import type { IpcMainInvokeEvent } from 'electron'
import { MCP_UNKNOWN_COMPLETION_MESSAGE } from '@shared/extensions/mcp'
import type { ComposerMcpQuery, ComposerMcpResult } from '@shared/extensions/composerMcp'
import { ComposerMcpError } from '../../services/tools/mcp/mcp-composer-prompt'
import { describeMcpFailure } from '../../services/tools/mcp/mcp-diagnostics'

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const valid = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v === v.trim()
const digest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)

export function parseComposerMcpQuery(payload: unknown): ComposerMcpQuery | null {
  if (!object(payload) || !Object.hasOwn(payload, 'type')) return null
  const { type, sessionId, workspacePath, operationId, serverId, revision, name, promptRevision, args } = payload
  if (type === 'cancel' && valid(operationId)) return { type, operationId }
  if ((sessionId !== null && !valid(sessionId)) || (workspacePath !== null && !valid(workspacePath))) return null
  if (type === 'servers') return { type, sessionId, workspacePath }
  if (!valid(operationId) || !valid(serverId) || !digest(revision)) return null
  const operation = { sessionId, workspacePath, serverId, revision, operationId }
  if (type === 'catalog') return { type, ...operation }
  if (type !== 'prompt' || !valid(name) || !digest(promptRevision) || !object(args)) return null
  const values: [string, string][] = []
  for (const [key, value] of Object.entries(args)) {
    if (!key.trim() || typeof value !== 'string') return null
    values.push([key, value])
  }
  return { type, ...operation, name, promptRevision, args: Object.fromEntries(values) }
}

export function composerMcpHandler(assertTrusted: (event: IpcMainInvokeEvent) => void) {
  const operations = new Map<string, AbortController>()
  return async (event: IpcMainInvokeEvent, payload: unknown): Promise<ComposerMcpResult> => {
    assertTrusted(event)
    const query = parseComposerMcpQuery(payload)
    if (!query) throw new Error('mcp_composer_request_invalid')
    const sender = event.sender
    const key = query.type === 'servers' ? undefined : JSON.stringify([sender.id, event.frameId, query.operationId])
    if (query.type === 'cancel') {
      operations.get(key!)?.abort()
      return { type: 'cancel' }
    }
    if (key && operations.has(key)) throw new Error('mcp_composer_request_pending')
    const controller = new AbortController()
    if (key) operations.set(key, controller)
    const close = () => controller.abort()
    const navigate = (details: Electron.WebContentsDidStartNavigationEventParams) => {
      if (details.isMainFrame && !details.isSameDocument) close()
    }
    sender.once('destroyed', close)
    sender.on('did-start-navigation', navigate)
    try {
      const { runComposerMcp } = await import('../../services/harness/mcp/composer-mcp')
      controller.signal.throwIfAborted()
      assertTrusted(event)
      const result = await runComposerMcp(query, controller.signal)
      controller.signal.throwIfAborted()
      assertTrusted(event)
      return result
    } catch (error) {
      if (controller.signal.aborted) return { type: 'cancel' }
      const diagnostic = describeMcpFailure(error)
      const message =
        diagnostic.completion === 'unknown' || diagnostic.message === MCP_UNKNOWN_COMPLETION_MESSAGE
          ? '未能确认结果，请先核查服务状态，避免重复请求。'
          : diagnostic.kind === 'needs-auth' || diagnostic.kind === 'forbidden'
            ? '服务授权不可用，请在管理页检查登录与访问权限。'
            : error instanceof ComposerMcpError
              ? error.message
              : '无法访问该服务，请检查连接、工作区和当前会话授权。'
      return { type: 'error', message }
    } finally {
      sender.removeListener('destroyed', close)
      sender.removeListener('did-start-navigation', navigate)
      if (key) operations.delete(key)
    }
  }
}
