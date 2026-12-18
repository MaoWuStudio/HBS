// SPDX-License-Identifier: MPL-2.0
import { defineProviderTool, type ProviderToolDefinition } from '../../../shared/providers/providerToolProtocol'
import { projectOpenAICompatibleTools } from '../../../shared/providers/openai-compatible/openai-compatible-tool-protocol'
import { projectAnthropicMessagesTools } from './anthropic-tools'
import { projectGoogleFunctionDeclarations, projectResponsesFunctionTool } from './tools'
import { isRecord } from './values'

export type ModelProtocol = 'chat_completions' | 'responses' | 'anthropic_messages' | 'google_generate_content'

interface ContentPart {
  readonly type: string
  readonly text?: string
  readonly source?: unknown
  readonly detail?: string
}

export interface ModelMessage {
  readonly role: 'user' | 'system' | 'assistant' | 'tool'
  readonly content: string | readonly ContentPart[]
  readonly toolCalls?: readonly { id: string; name: string; argumentsJson: string }[]
  readonly toolResult?: { callId: string; toolName: string; isError: boolean }
  readonly providerContinuation?: {
    schemaVersion: 1; provider: string; protocol: string; modelId?: string; data: unknown
  }
}

export interface ModelInput {
  readonly modelId?: string
  readonly messages: readonly ModelMessage[]
  readonly systemPrompt?: string
  readonly context?: readonly { content: readonly ContentPart[]; label?: string }[]
  readonly turnStartMessageIndex?: number
  readonly trailingUserInstruction?: string
  readonly tools?: readonly { name: string; description?: string; inputSchema: object; async?: boolean }[]
  readonly maxOutputTokens?: number
  readonly hostedTools?: readonly unknown[]
  readonly finalOutput?: unknown
  readonly reasoning?: { enabled: boolean }
}

export interface ModelSettings {
  readonly protocol: ModelProtocol
  readonly model: string
  readonly stream?: boolean
  readonly maxOutputTokens?: number
  /** Scope retained native state to one account/endpoint. Never use a credential here. */
  readonly provider?: string
}

function parts(content: ModelMessage['content']): readonly ContentPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

function text(content: ModelMessage['content']): string {
  return parts(content).map(part => {
    if (part.type !== 'text' || typeof part.text !== 'string') throw new TypeError('Expected text content.')
    return part.text
  }).join('')
}

function userParts(content: ModelMessage['content'], protocol: ModelProtocol) {
  const google = protocol === 'google_generate_content'
  const responses = protocol === 'responses'
  return parts(content).map(part => {
    if (part.type === 'text' && typeof part.text === 'string') {
      return google ? { text: part.text } : { type: responses ? 'input_text' : 'text', text: part.text }
    }
    const source = part.source
    if (part.type !== 'image' || !isRecord(source)) throw new TypeError('Unsupported model content: ' + part.type)
    let url: string
    if (source.type === 'base64' && typeof source.mediaType === 'string' && typeof source.data === 'string') {
      if (google) return { inlineData: { mimeType: source.mediaType, data: source.data } }
      if (protocol === 'anthropic_messages') {
        return { type: 'image', source: { type: 'base64', media_type: source.mediaType, data: source.data } }
      }
      url = 'data:' + source.mediaType + ';base64,' + source.data
    } else if (source.type === 'url' && typeof source.url === 'string') {
      url = source.url
      if (google) return { fileData: { fileUri: url, ...(source.mediaType ? { mimeType: source.mediaType } : {}) } }
      if (protocol === 'anthropic_messages') return { type: 'image', source: { type: 'url', url } }
    } else throw new TypeError('Invalid image source.')
    const detail = part.detail ?? 'auto'
    return responses ? { type: 'input_image', image_url: url, detail } : { type: 'image_url', image_url: { url, detail } }
  })
}

function parsedArguments(json: string) {
  const args: unknown = JSON.parse(json)
  if (!isRecord(args)) throw new TypeError('Expected tool arguments to be an object.')
  return args
}

function toolDefinitions(input: ModelInput): ProviderToolDefinition[] {
  const seen = new Set<string>()
  return (input.tools ?? []).map(tool => {
    if (!isRecord(tool.inputSchema)) throw new TypeError('Invalid tool schema.')
    if (seen.has(tool.name)) throw new TypeError('Duplicate tool: ' + tool.name)
    seen.add(tool.name)
    return defineProviderTool({ ...tool, inputSchema: tool.inputSchema })
  })
}

/** Only the native request body. Credentials, endpoint choice and retries belong to the caller. */
export function buildModelRequest(settings: ModelSettings, input: ModelInput): Record<string, unknown> {
  const { protocol } = settings
  const model = input.modelId ?? settings.model
  const stream = settings.stream ?? true
  const limit = input.maxOutputTokens ?? settings.maxOutputTokens
  if (!model.trim()) throw new TypeError('Missing model ID.')
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError('Invalid maxOutputTokens.')
  if (input.hostedTools?.length || input.finalOutput != null || input.reasoning?.enabled) {
    throw new TypeError('Hosted tools, structured output and reasoning controls require a native adapter.')
  }
  const tools = toolDefinitions(input)
  const history = [...input.messages]
  const context = (input.context ?? []).flatMap(row => [
    ...(row.label ? [{ type: 'text', text: row.label + '\n' }] : []), ...row.content,
  ])
  if (context.length) history.splice(input.turnStartMessageIndex ?? 0, 0, { role: 'user', content: context })
  if (input.trailingUserInstruction) history.push({ role: 'user', content: input.trailingUserInstruction })
  const systems = input.systemPrompt ? [input.systemPrompt] : []
  const messages: Record<string, unknown>[] = []
  const googleIds = new Map<string, string>()
  const anthropic = protocol === 'anthropic_messages'
  const google = protocol === 'google_generate_content'
  const responses = protocol === 'responses'
  for (const message of history) {
    const { role, content, toolResult, toolCalls = [] } = message
    if (role === 'system') {
      systems.push(text(content))
    } else if (role === 'user') {
      const user = userParts(content, protocol)
      messages.push(google ? { role, parts: user } : { role, content: user })
    } else if (role === 'tool') {
      if (!toolResult) throw new TypeError('Tool result lacks a call reference.')
      const { callId, toolName, isError } = toolResult
      const output = text(content)
      if (responses) messages.push({ type: 'function_call_output', call_id: callId, output })
      else if (anthropic || google) {
        const wireId = googleIds.get(callId)
        const block = google
          ? { functionResponse: { ...(wireId ? { id: wireId } : {}), name: toolName, response: isError ? { error: output } : { result: output } } }
          : { type: 'tool_result', tool_use_id: callId, content: output, is_error: isError }
        const key = google ? 'parts' : 'content'
        const last = messages.at(-1)
        if (last?.role === 'user' && Array.isArray(last[key])) last[key].push(block)
        else messages.push({ role: 'user', [key]: [block] })
      } else messages.push({ role, tool_call_id: callId, content: output })
    } else {
      const body = text(content)
      const native = message.providerContinuation
      const replay = native?.schemaVersion === 1 && native.provider === (settings.provider ?? protocol)
        && native.protocol === protocol && native.modelId === model && isRecord(native.data) ? native.data : undefined
      if (responses) {
        if (body) messages.push({ role, content: body })
        for (const call of toolCalls) messages.push({
          type: 'function_call', call_id: call.id, name: call.name, arguments: call.argumentsJson,
        })
      } else if (google || anthropic) {
        const blocks = toolCalls.map((call, index) => {
          const args = parsedArguments(call.argumentsJson)
          const signature = Array.isArray(replay?.signatures) ? replay.signatures[index] : undefined
          const wireId = Array.isArray(replay?.ids) ? replay.ids[index] : undefined
          if (google && typeof wireId === 'string') googleIds.set(call.id, wireId)
          return google
            ? { functionCall: { ...(typeof wireId === 'string' ? { id: wireId } : {}), name: call.name, args },
                ...(typeof signature === 'string' ? { thoughtSignature: signature } : {}) }
            : { type: 'tool_use', id: call.id, name: call.name, input: args }
        })
        if (body || blocks.length) messages.push({
          role: google ? 'model' : 'assistant',
          [google ? 'parts' : 'content']: [...(body ? [google ? { text: body } : { type: 'text', text: body }] : []), ...blocks],
        })
      } else messages.push({ role, content: body || null, ...(toolCalls.length ? {
        tool_calls: toolCalls.map(call => ({ type: 'function', id: call.id, function: { name: call.name, arguments: call.argumentsJson } })),
      } : {}) })
    }
  }

  const system = systems.join('\n\n')
  switch (protocol) {
    case 'chat_completions':
      return {
        model, stream, messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        ...(limit !== undefined ? { max_completion_tokens: limit } : {}),
        ...(tools.length ? { tools: projectOpenAICompatibleTools(tools) } : {}),
      }
    case 'responses':
      return {
        model, stream, input: messages, store: false, ...(system ? { instructions: system } : {}),
        ...(limit !== undefined ? { max_output_tokens: limit } : {}),
        ...(tools.length ? { tools: tools.map(projectResponsesFunctionTool) } : {}),
      }
    case 'anthropic_messages':
      if (limit === undefined) throw new TypeError('Anthropic Messages requires maxOutputTokens.')
      return { model, stream, messages, max_tokens: limit, ...(system ? { system } : {}),
        ...(tools.length ? { tools: projectAnthropicMessagesTools(tools) } : {}) }
    case 'google_generate_content':
      return { contents: messages, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(limit !== undefined ? { generationConfig: { maxOutputTokens: limit } } : {}),
        ...(tools.length ? { tools: [{ functionDeclarations: projectGoogleFunctionDeclarations(tools) }] } : {}) }
    default:
      throw new TypeError('Unsupported model protocol.')
  }
}
