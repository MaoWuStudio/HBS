// SPDX-License-Identifier: MPL-2.0
import type { HarnessTool, JsonValue } from '@hongbaoshu/harness-core'
import { isModernOpenAIGptModel } from '@shared/providers/modelIdentity'
import { isAstra63 } from '@shared/providers/openaiAstra'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { resolveMainClaudeCapabilities } from '../../providers/capabilities/main-context-capability-registry'

export function asyncToolModeForRoute(provider?: string, model?: string, endpoint?: string | null, adapter?: string | null): boolean | 'claude' {
  if (provider === 'anthropic' && !adapter && resolveMainClaudeCapabilities(model, endpoint)?.anthropicTools?.asyncTools === true) {
    return 'claude'
  }
  return (provider === 'openai' || provider === 'openai-codex')
    && isModernOpenAIGptModel(model)
}

const messageUser: HarnessTool = {
  name: resolveBuiltinToolWireAlias('send_user_message'),
  executionKind: 'interaction',
  concurrency: 'parallel_safe',
  description: 'Answer a mid-task question or status request promptly, or flag a critical finding. This sends a message without waiting for a reply or ending the turn. Continue unfinished work unless the user pauses or redirects it. Use ordinary text for routine progress. For decisions, call ask_user_question asynchronously and continue independent work.',
  inputSchema: {
    type: 'object', properties: { message: { type: 'string', minLength: 1 } },
    required: ['message'], additionalProperties: false,
  },
  async execute(context) {
    const message = context.arguments.message
    if (typeof message !== 'string' || !message.trim() || !context.emitMessage) {
      return { status: 'failed', content: [{ type: 'text', text: 'Provide a nonempty message in an active conversation.' }] }
    }
    // Core acknowledges the history-only assistant message after persistence, independently of user input.
    await context.emitMessage(message.trim())
    return { status: 'completed', content: [{ type: 'text', text: '{"accepted":true}' }], metadata: { hbsProgramData: { accepted: true } } }
  },
}

export function createHbsHarnessInteractionTools(options?: Readonly<{
  asyncToolsEnabled?: boolean | 'claude'
  userMessageModel?: string
}>): readonly HarnessTool[] {
  const asyncToolsEnabled = options?.asyncToolsEnabled ?? true
  if (asyncToolsEnabled === 'claude') return [{
    name: 'wait_for_tools', executionKind: 'interaction',
    description: 'When blocked on pending tools, wait for the first result or the optional timeout. Check the actual result before continuing.',
    inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'integer', minimum: 0 } }, additionalProperties: false },
    async execute(context) {
      if (!context.waitForTools) throw new Error('No pending-tool owner is available.')
      const start = Date.now()
      const seconds = context.arguments.timeout_seconds
      const wait = () => context.waitForTools!(undefined, { until: 'first', ...(typeof seconds === 'number' && { timeoutSeconds: seconds }) })
      context.reportTargetState?.('not_started')
      const outcome = await (context.waitForUser ? context.waitForUser(wait) : wait())
      const text = !outcome.callIds.length ? 'No call is running.' : outcome.status === 'completed'
        ? 'A result arrived.' : `No news. The wait ended after ${Math.floor((Date.now() - start) / 1000)} seconds.`
      return { status: 'completed', content: [{ type: 'text', text }] }
    },
  }]
  return asyncToolsEnabled ? [{
    name: 'wait_for_tools', executionKind: 'interaction' as const,
    description: 'Async results arrive automatically. Wait only when blocked, for specific handles or all pending calls. Check the actual results.',
    inputSchema: { type: 'object', properties: {
      task_handles: { type: 'array', items: { type: 'string' } },
      until: { type: 'string', enum: ['all', 'first'], description: 'Default all. Use first alone to resume on any selected result.' },
    }, additionalProperties: false },
    async execute(context: Parameters<HarnessTool['execute']>[0]) {
      if (!context.waitForTools) return { status: 'failed' as const, content: [{ type: 'text' as const, text: 'No pending-tool owner is available.' }] }
      const handles = context.arguments.task_handles as string[] | undefined
      const first = context.arguments.until === 'first'
      const wait = () => first ? context.waitForTools!(handles, { until: 'first' }) : context.waitForTools!(handles)
      context.reportTargetState?.('not_started')
      const outcome = context.waitForUser ? await context.waitForUser(wait) : await wait()
      // A first-result barrier returns the whole selection. Only acknowledge
      // receipts already in the transcript, without duplicating their payloads.
      const text = JSON.stringify(first ? {
        status: outcome.status, until: 'first',
        call_ids: outcome.callIds.filter(id => context.readToolResult?.(id)),
      } : { status: outcome.status, call_ids: outcome.callIds })
      return { status: 'completed' as const, content: [{ type: 'text' as const, text }], metadata: { hbsProgramData: JSON.parse(text) as JsonValue } }
    },
  }, ...(isAstra63(options?.userMessageModel) ? [messageUser] : [])] : []
}
