// SPDX-License-Identifier: MPL-2.0
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type ThoughtTag = { open: string; close: string }
const THINK_TAGS: readonly ThoughtTag[] = [{ open: '<think>', close: '</think>' }]
const GOOGLE_THOUGHT_TAGS: readonly ThoughtTag[] = [...THINK_TAGS, { open: '<thought>', close: '</thought>' }]

/** Which signal opened the current thought run; `null` means visible text. */
type ThoughtState = {
  source: 'marker' | 'tag' | null
  closingTag?: string
  openingChecked?: boolean
  pending?: { tag: string; length: number } | undefined
  markerOpeningChecked?: boolean
}

function takePending(state: ThoughtState): string {
  const prefix = state.pending
  delete state.pending
  return prefix ? prefix.tag.slice(0, prefix.length) : ''
}

function trailingTagPrefix(text: string, candidates: readonly string[]): ThoughtState['pending'] {
  let best: ThoughtState['pending']
  for (const tag of candidates) {
    for (let length = Math.min(text.length, tag.length - 1); length > (best?.length ?? 0); length--) {
      if (text.endsWith(tag.slice(0, length))) {
        best = { tag, length }
        break
      }
    }
  }
  return best
}

function readThoughtMarker(extraContent: unknown): boolean {
  return isRecord(extraContent) && isRecord(extraContent.google) && extraContent.google.thought === true
}

/** Drops Google's per-chunk `thought` flag; `thought_signature` and unknown fields stay for replay. */
function withoutThoughtMarker(extraContent: unknown): unknown {
  if (!isRecord(extraContent) || !isRecord(extraContent.google) || !('thought' in extraContent.google)) {
    return extraContent
  }
  const { thought: _thought, ...google } = extraContent.google
  const { google: _google, ...rest } = extraContent
  const next = Object.keys(google).length > 0 ? { ...rest, google } : rest
  return Object.keys(next).length > 0 ? next : undefined
}

/**
 * Google's OpenAI-compatible endpoint returns `include_thoughts` summaries inside
 * `content`, wrapped in literal `<thought>` tags and flagged with
 * `extra_content.google.thought`; the closing tag is glued to the first answer
 * chunk. Split one content fragment into reasoning and visible text.
 */
function splitThoughtContent(
  state: ThoughtState,
  content: string,
  marked: boolean,
  tags: readonly ThoughtTag[],
  flush: boolean,
): { reasoning: string; visible: string } {
  let text = takePending(state) + content
  let reasoning = ''
  let visible = ''
  if (marked) {
    state.source = 'marker'
    state.openingChecked = true
    if (!state.markerOpeningChecked) {
      const trimmed = text.trimStart()
      const partial = tags.find(item => item.open.startsWith(trimmed) && trimmed.length < item.open.length)
      if (!flush && trimmed && partial) {
        state.pending = { tag: partial.open, length: trimmed.length }
        return { reasoning: '', visible: '' }
      }
      state.markerOpeningChecked = true
      const tag = tags.find(item => trimmed.startsWith(item.open))
      if (tag) { text = trimmed.slice(tag.open.length); state.closingTag = tag.close }
    }
  } else {
    delete state.markerOpeningChecked
    if (state.source === 'marker') {
      // The marked thought run ended with the previous chunk; only the glued closing tag may remain.
      const trimmed = text.trimStart()
      const closeCandidates = state.closingTag ? [state.closingTag] : tags.map(item => item.close)
      const partial = closeCandidates.find(close => close.startsWith(trimmed) && trimmed.length < close.length)
      if (!flush && trimmed && partial) {
        state.pending = { tag: partial, length: trimmed.length }
        return { reasoning: '', visible: '' }
      }
      state.source = null
      const closeTag = closeCandidates.find(close => trimmed.startsWith(close))
      if (closeTag) text = trimmed.slice(closeTag.length)
      delete state.closingTag
    }
  }
  while (text) {
    if (state.source) {
      const closeCandidates = state.closingTag ? [state.closingTag] : tags.map(tag => tag.close)
      const closing = closeCandidates
        .map(tag => ({ tag, at: text.indexOf(tag) })).filter(item => item.at >= 0).sort((left, right) => left.at - right.at)[0]
      if (!closing) {
        state.pending = flush ? undefined : trailingTagPrefix(text, closeCandidates)
        reasoning += state.pending ? text.slice(0, -state.pending.length) : text
        break
      }
      reasoning += text.slice(0, closing.at)
      text = text.slice(closing.at + closing.tag.length)
      state.source = null
      delete state.closingTag
      delete state.markerOpeningChecked
    } else {
      if (state.openingChecked) { visible += text; break }
      const trimmed = text.trimStart()
      visible += text.slice(0, text.length - trimmed.length)
      if (!trimmed) break
      const opening = tags.find(tag => trimmed.startsWith(tag.open))
      const partial = !opening && !flush && tags.find(tag => tag.open.startsWith(trimmed))
      if (partial) {
        state.pending = { tag: partial.open, length: trimmed.length }
        break
      }
      state.openingChecked = true
      if (!opening) { visible += trimmed; break }
      text = trimmed.slice(opening.open.length)
      state.source = 'tag'
      state.closingTag = opening.close
    }
  }
  return { reasoning, visible }
}

function routeThoughts(
  state: ThoughtState,
  delta: Record<string, unknown>,
  tags: readonly ThoughtTag[],
  flush: boolean,
  google: boolean,
): Record<string, unknown> {
  const marked = google && readThoughtMarker(delta.extra_content)
  const next: Record<string, unknown> = { ...delta }
  const rawContent = typeof delta.content === 'string' ? delta.content : undefined
  if (delta.reasoning_content != null || delta.reasoning != null) {
    if (state.pending) next.content = takePending(state) + (rawContent ?? '')
    state.source = null
    state.openingChecked = true
    return next
  }
  if (rawContent !== undefined || (flush && state.pending)) {
    const { reasoning, visible } = splitThoughtContent(state, rawContent ?? '', marked, tags, flush)
    if (reasoning) next.reasoning_content = reasoning
    if (visible || (!reasoning && !state.pending)) next.content = visible
    else delete next.content
  } else if (marked) {
    state.source = 'marker'
  }
  if (google && 'extra_content' in delta) {
    const extraContent = withoutThoughtMarker(delta.extra_content)
    if (extraContent === undefined) delete next.extra_content
    else next.extra_content = extraContent
  }
  return next
}

/**
 * Google emits identified function calls without indices, terminates them with
 * `stop`, and ships thought summaries as tagged visible content. Normalize all
 * three so the shared assembler sees ordinary Chat Completions payloads.
 */
export function createChatCompletionStreamNormalizer(options: { google: boolean; vertex?: boolean }): (chunk: unknown) => unknown {
  const tags = options.google ? GOOGLE_THOUGHT_TAGS : THINK_TAGS
  const choices = new Map<number, {
    ids: Map<string, number>
    indices: Set<number>
    toolObserved: boolean
    thought: ThoughtState
  }>()
  return (chunk) => {
    if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return chunk
    let usage = chunk.usage
    if (options.vertex && isRecord(usage) && isRecord(usage.completion_tokens_details)) {
      const prompt = usage.prompt_tokens, completion = usage.completion_tokens, reasoning = usage.completion_tokens_details.reasoning_tokens, total = usage.total_tokens
      // Observed Vertex wire format (2026-10-28): prompt=45, completion=10,
      // reasoning=44, total=99. Normalize only when the total confirms that
      // thinking is separate; already-inclusive OpenAI usage stays unchanged.
      if ([prompt, completion, reasoning, total].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        && Number(reasoning) > 0 && Number(total) === Number(prompt) + Number(completion) + Number(reasoning)) {
        usage = { ...usage, completion_tokens: Number(completion) + Number(reasoning) }
      }
    }
    return { ...chunk, ...(usage === chunk.usage ? {} : { usage }), choices: chunk.choices.map((choice, offset) => {
      if (!isRecord(choice)) return choice
      const choiceIndex = choice.index ?? offset
      if (typeof choiceIndex !== 'number' || !Number.isSafeInteger(choiceIndex) || choiceIndex < 0) return choice
      let state = choices.get(choiceIndex)
      if (!state) {
        state = { ids: new Map(), indices: new Set(), toolObserved: false, thought: { source: null } }
        choices.set(choiceIndex, state)
      }
      const deltaKey = isRecord(choice.delta) ? 'delta' : 'message'
      const delta = choice[deltaKey]
      const toolCalls = options.google && isRecord(delta) && Array.isArray(delta.tool_calls)
        ? delta.tool_calls.map((call: unknown) => {
            if (!isRecord(call)) return call
            state.toolObserved = true
            let index = call.index
            const id = typeof call.id === 'string' && call.id ? call.id : undefined
            if (index === undefined && id) {
              index = state.ids.get(id)
              if (index === undefined) {
                let nextIndex = 0
                while (state.indices.has(nextIndex)) nextIndex += 1
                index = nextIndex
              }
            } else if (index === undefined && call.id === undefined && state.indices.size === 1) {
              // A nameless fragment can continue the only known call. With
              // multiple calls its identity stays unresolved for the assembler.
              index = state.indices.values().next().value
            }
            if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
              state.indices.add(index)
              if (id && !state.ids.has(id)) state.ids.set(id, index)
            }
            return index === call.index ? call : { ...call, index }
          })
        : undefined
      const flush = deltaKey === 'message' || (choice.finish_reason !== null && choice.finish_reason !== undefined)
      const routed = isRecord(delta) ? routeThoughts(state.thought, delta, tags, flush, options.google) : delta
      return {
        ...choice,
        ...(isRecord(routed) ? { [deltaKey]: toolCalls ? { ...routed, tool_calls: toolCalls } : routed } : {}),
        ...(state.toolObserved && choice.finish_reason === 'stop' ? { finish_reason: 'tool_calls' } : {}),
      }
    }) }
  }
}
