// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type HarnessModelEvent, type HarnessToolCall, type JsonObject } from '@hongbaoshu/harness-core'
import { summarizeProviderHostedActivityCounts } from '../protocol/harness-model-primitives'
import { GoogleHostedSearchObserver } from '../google-generate-content/hosted-search'
import { projectGoogleWebCitations, projectGoogleVisitedSources } from '../protocol/provider-web-citations'
import type { GeminiGroundingChunk, GeminiGroundingSupport } from '../google-generate-content/wire-client'

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface Draft {
  readonly step: Record<string, unknown>
  readonly call?: { id: string; name: string }
  text: string
  args: string
  summaries: unknown[]
  annotations: unknown[]
  stopped?: boolean
  checkpointed?: boolean
}

export class InteractionOutput {
  private readonly drafts: Draft[] = []
  private readonly indices = new Map<number, Draft>()
  private readonly callIds: Set<string>
  private readonly wireIds = new Set<string>()
  private nextId = 0
  readonly hosted: GoogleHostedSearchObserver
  text = ''
  private processingObserved = false

  get remoteActivity(): boolean {
    return this.processingObserved || this.hosted.hasActivity
  }

  constructor(usedIds: Iterable<string>, hosted: boolean, private readonly provider = 'google') {
    this.callIds = new Set(usedIds)
    this.hosted = new GoogleHostedSearchObserver(provider, hosted, 'google-interactions')
  }

  nextHop() {
    // A checkpoint may either continue a still-open step or start a new hop timeline at index 0.
    for (const [index, draft] of this.indices) {
      if (draft.stopped) this.indices.delete(index)
      else draft.checkpointed = true
    }
  }

  *consume(event: Record<string, unknown>): Generator<HarnessModelEvent> {
    const index = event.index
    if (!Number.isSafeInteger(index) || Number(index) < 0) throw new Error('Missing Interactions step index.')
    if (event.event_type === 'step.start') {
      const existing = this.indices.get(Number(index))
      if ((existing && !existing.checkpointed) || !record(event.step)) throw new Error('Invalid Interactions step.start.')
      const step = event.step
      if (step.type === 'processing_call' || step.type === 'processing_result') this.processingObserved = true
      if (!['thought', 'model_output', 'function_call', 'google_search_call', 'google_search_result', 'processing_call', 'processing_result'].includes(String(step.type))) {
        throw new Error('Unsupported Interactions output step: ' + String(step.type))
      }
      let call: Draft['call']
      if (step.type === 'function_call') {
        if (typeof step.id !== 'string' || !step.id.trim() || this.wireIds.has(step.id) || typeof step.name !== 'string' || !step.name.trim()) {
          throw new Error('Invalid or duplicate Interactions function call.')
        }
        this.wireIds.add(step.id)
        let id = step.id
        while (this.callIds.has(id)) id = 'google_call_' + this.nextId++
        call = { id, name: step.name }
        this.callIds.add(id)
      }
      const draft: Draft = { step: { ...step }, call, text: '', args: '', summaries: [], annotations: [] }
      this.indices.set(Number(index), draft)
      this.drafts.push(draft)
      if (call) yield { type: 'tool_call_delta', callId: call.id, name: call.name, argumentsDelta: '' }
      if (step.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (!record(item) || item.type !== 'text' || typeof item.text !== 'string') {
            throw new Error('Unsupported Interactions output content: ' + String(record(item) ? item.type : typeof item))
          }
          const byteOffset = Buffer.byteLength(draft.text, 'utf8')
          draft.text += item.text
          this.text += item.text
          if (Array.isArray(item.annotations)) {
            draft.annotations.push(...(byteOffset > 0
              ? item.annotations.map(a => record(a) && typeof a.end_index === 'number'
                  ? { ...a, start_index: (typeof a.start_index === 'number' ? a.start_index : 0) + byteOffset, end_index: a.end_index + byteOffset }
                  : a)
              : item.annotations))
          }
          if (item.text) yield { type: 'text_delta', delta: item.text }
        }
      } else if (step.type === 'thought' && Array.isArray(step.summary)) {
        for (const item of step.summary) {
          if (!record(item)) continue
          if (item.type === 'text' && (typeof item.text !== 'string' || !item.text)) continue
          draft.summaries.push(item)
          if (item.type === 'text' && typeof item.text === 'string' && item.text) {
            yield { type: 'reasoning_delta', delta: item.text }
          }
        }
      } else if (step.type === 'google_search_result') {
        yield* this.hosted.observeServerToolPart({ toolResponse: { toolType: 'GOOGLE_SEARCH' } })
      } else if (step.type === 'google_search_call') {
        yield* this.hosted.observeServerToolPart({ toolCall: { toolType: 'GOOGLE_SEARCH',
          ...(record(step.arguments) ? { args: step.arguments } : {}) } })
      }
      return
    }
    const draft = this.indices.get(Number(index))
    if (!draft || draft.stopped) throw new Error('Unexpected Interactions step index.')
    delete draft.checkpointed
    if (event.event_type === 'step.stop') {
      draft.stopped = true
      return
    }
    const d = event.delta
    if (!record(d)) throw new Error('Missing Interactions step.delta.')
    if (draft.call && d.type !== 'arguments_delta') throw new Error('Mismatched Interactions function delta.')
    switch (d.type) {
      case 'arguments_delta':
        if (!draft.call || typeof d.arguments !== 'string') {
          throw new Error('Invalid Interactions arguments_delta.')
        }
        if (d.arguments) {
          draft.args += d.arguments
          yield { type: 'tool_call_delta', callId: draft.call.id, name: draft.call.name, argumentsDelta: d.arguments }
        }
        break
      case 'text':
        if (draft.step.type !== 'model_output' || typeof d.text !== 'string') throw new Error('Invalid Interactions text delta.')
        draft.text += d.text
        this.text += d.text
        if (d.text) yield { type: 'text_delta', delta: d.text }
        break
      case 'thought_summary': {
        if (d.content !== undefined && !record(d.content)) throw new Error('Invalid Interactions thought summary.')
        if (record(d.content)) {
          if (d.content.type !== 'text' || (typeof d.content.text === 'string' && d.content.text)) {
            draft.summaries.push(d.content)
          }
          if (typeof d.content.text === 'string' && d.content.text) yield { type: 'reasoning_delta', delta: d.content.text }
        }
        break
      }
      case 'thought_signature':
        if (typeof d.signature === 'string') draft.step.signature = d.signature
        break
      case 'text_annotation_delta':
        if (Array.isArray(d.annotations)) draft.annotations.push(...d.annotations)
        else if (record(d.annotation)) draft.annotations.push(d.annotation)
        break
      case 'google_search_call':
      case 'google_search_result':
        if (draft.step.type !== d.type) throw new Error('Mismatched Interactions search delta.')
        for (const field of ['arguments', 'result', 'is_error', 'signature']) {
          if (Object.hasOwn(d, field)) draft.step[field] = d[field]
        }
        if (d.type === 'google_search_call') yield* this.hosted.observeServerToolPart({ toolCall: { toolType: 'GOOGLE_SEARCH',
          ...(record(d.arguments) ? { args: d.arguments } : {}) } })
        break
      case 'processing_call':
      case 'processing_result':
        if (draft.step.type !== d.type) throw new Error('Mismatched Interactions processing delta.')
        if (typeof d.signature === 'string') draft.step.signature = d.signature
        break
      default:
        throw new Error('Unsupported Interactions output delta: ' + String(d.type))
    }
  }

  *settle(status: 'requires_action' | 'completed'): Generator<HarnessModelEvent, { calls: HarnessToolCall[]; steps: JsonObject[] }> {
    // Check every call before releasing any of a parallel batch. A checkpoint
    // can split a draft, but only a matching step.stop can close it.
    const unfinished = this.drafts.some(d => !d.stopped && (d.call || !d.checkpointed))
    if (this.wireIds.size && (status !== 'requires_action' || unfinished)) {
      throw new Error('Google Interactions returned an unconfirmed function call.')
    }
    const calls: HarnessToolCall[] = []
    const steps: JsonObject[] = []
    for (const draft of this.drafts) {
      const step = { ...draft.step }
      if (draft.call) {
        // A streamed call may start with an empty placeholder. Never replace a
        // populated argument object with a second payload or invent missing input.
        let args: unknown = step.arguments
        if (draft.args) {
          if (args !== undefined && (!isJsonObject(args) || Object.keys(args).length)) {
            throw new Error('Conflicting Google Interactions function arguments.')
          }
          try { args = JSON.parse(draft.args) } catch { args = null }
        }
        if (!isJsonObject(args)) throw new Error('Invalid Google Interactions function arguments.')
        const json = draft.args || JSON.stringify(args)
        if (!draft.args) yield { type: 'tool_call_delta', callId: draft.call.id, name: draft.call.name, argumentsDelta: json }
        calls.push({ ...draft.call, argumentsJson: json, arguments: args })
        step.arguments = args
      } else if (step.type === 'google_search_result') {
        this.hosted.recordSearchResult(step.is_error === true, step.result)
      } else if (step.type === 'model_output') {
        if (!draft.text) continue
        step.content = [{ type: 'text', text: draft.text, ...(draft.annotations.length ? { annotations: draft.annotations } : {}) }]
      } else if (step.type === 'thought') {
        if (draft.summaries.length) step.summary = draft.summaries
        else delete step.summary
      }
      if (!isJsonObject(step)) throw new Error('Invalid Interactions output step.')
      steps.push(step)
    }
    return { calls, steps }
  }

  groundingData(): { groundingChunks: GeminiGroundingChunk[]; groundingSupports: GeminiGroundingSupport[]; parts: Array<{ text?: string }> } {
    const groundingChunks: GeminiGroundingChunk[] = []
    const groundingSupports: GeminiGroundingSupport[] = []
    const parts = this.drafts.map((d, partIndex) => {
      for (const a of d.annotations) {
        if (!record(a) || a.type !== 'url_citation' || typeof a.url !== 'string') continue
        const chunkIndex = groundingChunks.push({ web: { uri: a.url, ...(typeof a.title === 'string' ? { title: a.title } : {}) } }) - 1
        if (typeof a.end_index === 'number') groundingSupports.push({ segment: { partIndex,
          startIndex: typeof a.start_index === 'number' ? a.start_index : 0, endIndex: a.end_index }, groundingChunkIndices: [chunkIndex] })
      }
      return d.step.type === 'model_output' ? { text: d.text } : {}
    })
    return { groundingChunks, groundingSupports, parts }
  }

  metadata(id: string | undefined, model: string, status: string): HarnessModelEvent {
    const { groundingChunks, groundingSupports, parts } = this.groundingData()
    const grounding = { groundingChunks, groundingSupports }
    const visitedSources = projectGoogleVisitedSources(grounding)
    const webCitations = projectGoogleWebCitations(grounding, parts, this.text, this.hosted.suggestions)
    const hostedActivities = this.hosted.snapshots
    return { type: 'metadata', metadata: { provider: this.provider, protocol: 'google-interactions', model, stopReason: status,
      ...(id ? { providerRequestId: id } : {}),
      ...(webCitations ? { providerWebCitations: webCitations as unknown as JsonObject } : {}),
      ...(visitedSources.length > 0 ? { providerVisitedSources: visitedSources as unknown as JsonObject[] } : {}),
      ...(hostedActivities.length > 0 ? { providerHostedActivityCounts: summarizeProviderHostedActivityCounts(hostedActivities) } : {}) } }
  }
}

export function interactionUsage(usage: unknown): Extract<HarnessModelEvent, { type: 'usage' }> | undefined {
  if (!record(usage)) return undefined
  const count = (key: string) => Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0 ? Number(usage[key]) : undefined
  const input = count('total_input_tokens'), tool = count('total_tool_use_tokens')
  const initialInput = count('initial_input_tokens')
  const output = count('total_output_tokens'), thought = count('total_thought_tokens')
  const cached = count('total_cached_tokens'), total = count('total_tokens')
  const hasInput = input !== undefined || tool !== undefined
  const billedInput = hasInput ? (input ?? 0) + (tool ?? 0) : undefined
  const hasOutput = output !== undefined || thought !== undefined
  if (
    billedInput === undefined
    && initialInput === undefined
    && !hasOutput
    && cached === undefined
    && total === undefined
  ) {
    return undefined
  }
  const isMultiStepBilling = initialInput !== undefined && billedInput !== undefined && billedInput !== initialInput
  return { type: 'usage', final: true, usage: {
    ...(isMultiStepBilling ? { inputTokensScope: 'billing' as const } : {}),
    ...(initialInput !== undefined ? { requestInputTokens: initialInput } : {}),
    ...(billedInput !== undefined ? { inputTokens: billedInput } : {}),
    ...(hasOutput ? { outputTokens: (output ?? 0) + (thought ?? 0) } : {}),
    ...(thought !== undefined ? { reasoningOutputTokens: thought } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
  } }
}
