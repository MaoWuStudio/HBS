// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { CONTEXT_POLICY_CHANNELS, isConversationInputBudget, type ContextPolicyResult, type ContextPolicyTargetInput, type ContextPolicySnapshot } from '@shared/chat/conversationContextPolicy'
import { conversationContextPolicy, ContextPolicyError } from '../../../services/harness/context/conversation-context-policy'
import { SESSION_PROMPT_CACHE_CHANNELS, type SessionCacheTarget } from '@shared/chat/sessionPromptCache'
import { sessionPromptCachePolicy } from '../../../services/harness/sessions/session-prompt-cache-policy'
import { assertHostPinnedMainFrame, isHostPinnedAppUrl, type HostPinnedAppLocation } from '../../runtime/host-pinned-app-trust'

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ContextPolicyError('invalid_input', 'The context policy request is invalid.')
  return value as Record<string, unknown>
}

export function decodeContextPolicyTarget(value: unknown): ContextPolicyTargetInput {
  const input = record(value)
  const selection = record(input.selection)
  if (input.sessionId !== null && (typeof input.sessionId !== 'string' || !input.sessionId.trim())
    || input.provisionalOwnerToken !== undefined && typeof input.provisionalOwnerToken !== 'string'
    || ['backendType', 'apiProvider', 'model'].some((key) => selection[key] !== undefined && typeof selection[key] !== 'string')) {
    throw new ContextPolicyError('invalid_input', 'The context policy target is invalid.')
  }
  return { sessionId: input.sessionId as string | null,
    ...(typeof input.provisionalOwnerToken === 'string' ? { provisionalOwnerToken: input.provisionalOwnerToken } : {}),
    selection: { ...(typeof selection.backendType === 'string' ? { backendType: selection.backendType } : {}),
      ...(typeof selection.apiProvider === 'string' ? { apiProvider: selection.apiProvider } : {}),
      ...(typeof selection.model === 'string' ? { model: selection.model } : {}) } }
}

export function contextPolicyResult<T>(operation: () => T): ContextPolicyResult<T> {
  try { return { ok: true, value: operation() } } catch (error) {
    if (error instanceof ContextPolicyError) return { ok: false, error: { code: error.code, message: error.message, retryable: error.code === 'conflict' } }
    console.error('[Context policy] Operation failed:', error)
    return { ok: false, error: { code: 'unavailable', message: 'The context policy is unavailable. Existing settings have been retained.', retryable: true } }
  }
}

export function decodeContextPolicyChange(value: unknown): { expectedRevision: string; inputBudgetTokens: number | null } {
  const input = record(value)
  if (typeof input.expectedRevision !== 'string' || !input.expectedRevision || !isConversationInputBudget(input.inputBudgetTokens)) {
    throw new ContextPolicyError('invalid_input', 'Choose a positive whole-token budget, or restore automatic mode.')
  }
  return { expectedRevision: input.expectedRevision, inputBudgetTokens: input.inputBudgetTokens }
}

export function decodeSessionCacheRequest(value: unknown, write: boolean) {
  const input = record(value)
  const { sessionId, model, provider, expectedRevision } = input
  const allowed = write ? ['sessionId', 'provider', 'model', 'expectedRevision', 'value'] : ['sessionId', 'provider', 'model']
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof model !== 'string' || !model.trim()
    || typeof provider !== 'string' || !provider.trim() || Object.keys(input).some(key => !allowed.includes(key))) {
    throw new ContextPolicyError('invalid_input', 'Invalid prompt cache target.')
  }
  const target: SessionCacheTarget = { sessionId, provider, model }
  if (!write) return { target }
  if (typeof expectedRevision !== 'string' || !expectedRevision || input.value !== null && typeof input.value !== 'string') {
    throw new ContextPolicyError('invalid_input', 'Invalid prompt cache change.')
  }
  return { target, change: { expectedRevision, value: input.value } }
}

export function registerConversationContextPolicyHandlers(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation): void {
  for (const channel of [SESSION_PROMPT_CACHE_CHANNELS.read, SESSION_PROMPT_CACHE_CHANNELS.update]) {
    ipcMain.handle(channel, (event, payload: unknown) => contextPolicyResult(() => {
      assertHostPinnedMainFrame(event, windowGetter, location)
      const { target, change } = decodeSessionCacheRequest(payload, channel === SESSION_PROMPT_CACHE_CHANNELS.update)
      const view = sessionPromptCachePolicy(target, change)
      if (change && view && change.expectedRevision !== view.revision) {
        event.sender.send(SESSION_PROMPT_CACHE_CHANNELS.changed, target.sessionId)
      }
      return view
    }))
  }
  const observed = new WeakSet<Electron.WebContents>()
  for (const channel of [CONTEXT_POLICY_CHANNELS.read, CONTEXT_POLICY_CHANNELS.bind, CONTEXT_POLICY_CHANNELS.update]) {
    ipcMain.handle(channel, (event, payload: unknown): ContextPolicyResult<ContextPolicySnapshot> => contextPolicyResult(() => {
      assertHostPinnedMainFrame(event, windowGetter, location)
      const target = decodeContextPolicyTarget(payload)
      if (channel === CONTEXT_POLICY_CHANNELS.bind) {
        if (!observed.has(event.sender)) {
          observed.add(event.sender)
          const owner = event.sender.id
          event.sender.once('destroyed', () => conversationContextPolicy.releaseOwner(owner))
        }
        return conversationContextPolicy.bind(event.sender.id, target)
      }
      return channel === CONTEXT_POLICY_CHANNELS.read ? conversationContextPolicy.read(target)
        : conversationContextPolicy.update({ ...target, ...decodeContextPolicyChange(payload) })
    }))
  }
  ipcMain.handle(CONTEXT_POLICY_CHANNELS.release, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const input = record(payload)
    if (typeof input.bindingId === 'string') conversationContextPolicy.releaseBinding(event.sender.id, input.bindingId)
  })
  conversationContextPolicy.subscribe((event) => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
      win.webContents.send(CONTEXT_POLICY_CHANNELS.changed, event)
    }
  })
}
