// SPDX-License-Identifier: MPL-2.0
import type { HarnessModel, HarnessModelMessage, JsonObject } from '@hongbaoshu/harness-core'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Keep the first complete observation of each state in the current request.
 * Later matches refer to it, without changing stored results or the request prefix. */
export function foldRepeatedBrowserObservations(messages: readonly HarnessModelMessage[]): readonly HarnessModelMessage[] {
  if (!messages.some(m => m.toolResult?.toolName === 'browser')) return messages
  const calls = new Map<string, JsonObject>()
  const previous = new Map<string, { callId: string; value: string; markdown?: string }>()
  let projected: HarnessModelMessage[] | undefined
  for (const [index, message] of messages.entries()) {
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'browser' && call.arguments) calls.set(call.id, call.arguments)
    }
    const ref = message.toolResult
    if (ref?.toolName !== 'browser' || ref.isError) continue
    const args = calls.get(ref.callId)
    const [text, image] = message.content
    if (!args || text?.type !== 'text' || (args.action !== 'snapshot' && args.action !== 'screenshot' && !args.postSnapshot)) continue
    let payload: unknown
    try { payload = JSON.parse(text.text) } catch { continue }
    if (!record(payload) || !record(payload.data)) continue
    const data = payload.data
    if (data.outcome !== 'completed' || data.action !== args.action || !data.tabId) continue
    const visual = data.action === 'screenshot'
    const snapshot = data.action === 'snapshot' ? data : data.postSnapshot
    const locator = visual || data.action === 'snapshot' ? args.locator : args.postSnapshot
    const profile = record(args.target) ? args.target.profileId : undefined
    const key = JSON.stringify([profile, data.tabId, data.currentUrl, data.documentRevision, locator, visual])
    let value: string
    let markdown: string | undefined
    if (visual) {
      if (message.content.length !== 2 || image?.type !== 'image' || image.source.type !== 'base64') continue
      value = image.source.data
    } else {
      if (message.content.length !== 1 || !record(snapshot) || typeof snapshot.snapshot !== 'string'
          || !record(snapshot.content) || typeof snapshot.content.text !== 'string') continue
      value = snapshot.snapshot
      markdown = snapshot.content.text
    }
    const prior = previous.get(key)
    if (prior?.value !== value || prior.markdown !== markdown) {
      previous.set(key, { callId: ref.callId, value, markdown })
      continue
    }
    if (visual) {
      data.imageAvailable = false
      data.unchangedFrom = prior.callId
    } else if (record(snapshot) && record(snapshot.content)) {
      delete snapshot.snapshot
      delete snapshot.content.text
      snapshot.unchangedFrom = prior.callId
    }
    projected ??= messages.slice()
    projected[index] = { ...message, content: [{ type: 'text', text: JSON.stringify(payload) }] }
  }
  return projected ?? messages
}

export function withFoldedBrowserObservations(model: HarnessModel): HarnessModel {
  return {
    capabilities: model.capabilities,
    releaseTurn: model.releaseTurn?.bind(model),
    stream(request) {
      const messages = foldRepeatedBrowserObservations(request.messages)
      return model.stream(messages === request.messages ? request : { ...request, messages })
    },
  }
}
