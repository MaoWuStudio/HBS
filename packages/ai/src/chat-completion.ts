// SPDX-License-Identifier: MPL-2.0
import {
  OpenAICompatibleProviderTurnAssembler,
  type ProviderTurn,
  type ProviderTurnDeltaEvent,
} from '../../../shared/providers/openai-compatible/openai-compatible-provider-turn'

export type ChatCompletionDelta =
  | Readonly<{ type: 'text_delta'; delta: string }>
  | Readonly<{ type: 'reasoning_delta'; delta: string }>
  | Readonly<{ type: 'tool_call_delta'; callId: string; name?: string; argumentsDelta: string }>

export interface ChatCompletionTurn extends ProviderTurn {
  /** A partial tool batch was observed but no call ID was available for progress events. */
  readonly hasUnidentifiedToolDraft: boolean
}

interface ToolProgress {
  id?: string
  name?: string
  pendingArguments: string
}

/** One decoder per completion. The provider may send arguments before the call ID. */
export class ChatCompletionDecoder {
  private readonly assembler = new OpenAICompatibleProviderTurnAssembler()
  private readonly tools = new Map<number, ToolProgress>()

  ingestChunk(chunk: unknown): readonly ChatCompletionDelta[] {
    return this.deltas(this.assembler.ingestChunk(chunk))
  }

  ingestCompletion(completion: unknown): readonly ChatCompletionDelta[] {
    return this.deltas(this.assembler.ingestCompletion(completion))
  }

  finalize(): ChatCompletionTurn {
    const turn = this.assembler.finalize()
    const hasUnidentifiedToolDraft = Boolean(this.tools.size || turn.toolCalls.length || turn.toolCallsTruncated)
      && ![...this.tools.values()].some(progress => progress.id?.trim())
    return { ...turn, hasUnidentifiedToolDraft }
  }

  private deltas(events: readonly ProviderTurnDeltaEvent[]): readonly ChatCompletionDelta[] {
    const deltas: ChatCompletionDelta[] = []
    for (const event of events) {
      if (event.type === 'content_delta') {
        deltas.push(Object.freeze({ type: 'text_delta', delta: event.delta }))
      } else if (event.type === 'reasoning_delta') {
        deltas.push(Object.freeze({ type: 'reasoning_delta', delta: event.delta }))
      } else if (event.type === 'tool_call_delta') {
        const progress = this.tools.get(event.index) ?? { pendingArguments: '' }
        if (event.delta.id) progress.id = event.delta.id
        if (event.delta.name) progress.name = event.delta.name
        progress.pendingArguments += event.delta.arguments ?? ''
        this.tools.set(event.index, progress)
        if (progress.id) {
          deltas.push(Object.freeze({
            type: 'tool_call_delta',
            callId: progress.id,
            ...(progress.name ? { name: progress.name } : {}),
            argumentsDelta: progress.pendingArguments,
          }))
          progress.pendingArguments = ''
        }
      }
    }
    return deltas
  }
}
