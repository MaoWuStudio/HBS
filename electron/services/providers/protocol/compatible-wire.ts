// SPDX-License-Identifier: MPL-2.0
type Body = Record<string, unknown>
function record(value: unknown): value is Body {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Infer only a single textual field on the selected Chat choice. Mixed or
 * structured fields are left to the native decoder or an explicit adapter. */
export function detectedChatReasoningField(payload: unknown, slot: 'delta' | 'message') {
  if (!record(payload) || !Array.isArray(payload.choices)) return undefined
  const choice = payload.choices.find((item, index) => record(item) && (item.index ?? index) === 0)
  const message = record(choice) ? choice[slot] : undefined
  if (!record(message) || message.reasoning_content != null || message.reasoning != null) return undefined
  const candidates = (['reasoning_text', 'thinking'] as const).filter(key => message[key] != null)
  const [field] = candidates
  return candidates.length === 1 && field && typeof message[field] === 'string' ? field : undefined
}

/** Normalize both JSON and SSE before decoding and collecting native continuations. */
export function projectChatReasoning(value: unknown, slot: 'delta' | 'message', field?: string, choiceIndex?: number): Body | undefined {
  if (!field || field === 'reasoning_content' || !record(value) || !Array.isArray(value.choices)) return undefined
  let changed = false
  const choices = value.choices.map((choice, index) => {
    if (!record(choice) || choiceIndex !== undefined && (choice.index ?? index) !== choiceIndex) return choice
    const content = choice[slot]
    if (!record(content) || !Object.hasOwn(content, field) || typeof content[field] !== 'string') return choice
    changed = true
    const mapped: Body = { ...content, reasoning_content: content[field] }
    delete mapped[field]
    return { ...choice, [slot]: mapped }
  })
  return changed ? { ...value, choices } : undefined
}
