// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { HarnessReasoningOptions } from '@hongbaoshu/harness-core'
import type { LocalModelOptions } from '@shared/contracts/localRuntime'
import { ollamaRoot } from './runtime-options'

type Row = Record<string, unknown>
const record = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

function object(value: unknown): Row {
  if (!record(value)) throw new Error('ollama_invalid_object')
  return value
}

function parse(text: string): Row {
  try { return object(JSON.parse(text)) }
  catch { throw new Error('ollama_invalid_json') }
}

// Only project the Chat Completions fields produced by the admitted Harness request.
// A tool reply must identify the exact historical call, including parallel calls.
function projectMessages(input: unknown) {
  if (!Array.isArray(input) || !input.length) throw new Error('ollama_missing_messages')
  const names = new Map<string, string>()
  return input.map((item: unknown) => {
    const row = object(item)
    const role = row.role === 'developer' ? 'system' : row.role
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') throw new Error('ollama_invalid_role')
    const images: string[] = []
    let content = ''
    if (typeof row.content === 'string') content = row.content
    else if (Array.isArray(row.content)) {
      for (const part of row.content) {
        const block = object(part)
        if (block.type === 'text' && typeof block.text === 'string') {
          content += block.text
          continue
        }
        const url = record(block.image_url) ? block.image_url.url : block.image_url
        const image = block.type === 'image_url' && typeof url === 'string'
          ? /^data:image\/(?:png|jpeg|gif|webp);base64,([a-z0-9+/=]+)$/iu.exec(url) : null
        if (!image) throw new Error('ollama_unsupported_content')
        images.push(image[1]!)
      }
    } else if (row.content != null || !Array.isArray(row.tool_calls)) throw new Error('ollama_invalid_content')
    const msg: Row = { role, content }
    if (images.length) msg.images = images
    const thinking = row.reasoning_content ?? row.reasoning
    if (role === 'assistant' && typeof thinking === 'string') msg.thinking = thinking
    if (role === 'assistant' && Array.isArray(row.tool_calls)) {
      msg.tool_calls = row.tool_calls.map((entry: unknown, index: number) => {
        const call = object(entry), fn = object(call.function)
        if (typeof call.id !== 'string' || !call.id || typeof fn.name !== 'string' || !fn.name) throw new Error('ollama_invalid_tool_call')
        names.set(call.id, fn.name)
        // Only blank strings in a historical call mean no arguments. Keep malformed data invalid.
        const args = typeof fn.arguments === 'string' ? parse(fn.arguments.trim() || '{}') : object(fn.arguments)
        return { id: call.id, function: { name: fn.name, index, arguments: args } }
      })
    }
    if (role === 'tool') {
      const id = row.tool_call_id
      if (typeof id !== 'string' || !names.has(id)) throw new Error('ollama_unpaired_tool_result')
      msg.tool_call_id = id
      msg.tool_name = names.get(id)
    }
    return msg
  })
}

// Ollama uses the model default for unsupported names. Only map known library
// tags; a custom namespace may implement a different thinking ladder.
// https://docs.ollama.com/capabilities/thinking
function nativeThinking(model: string, effort: unknown, enabled?: boolean) {
  if (enabled === false || effort === 'none') return false
  if (typeof effort !== 'string') return enabled
  const family = model.toLowerCase().replace(/^(?:registry\.ollama\.ai\/)?library\//u, '').replace(/:[^/:]+$/u, '')
  const level = effort === 'minimal' ? 'low' : effort
  switch (family) {
    case 'qwen4':
      return level === 'medium' ? 'high' : level === 'max' ? 'xhigh' : level
    case 'qwen3.8':
      return level === 'high' || level === 'max' ? 'xhigh' : level
    case 'gpt-oss':
      return level === 'xhigh' || level === 'max' ? 'high' : level
    default:
      return effort
  }
}

function nativeBody(wire: Row, prefs: LocalModelOptions, reasoning?: HarnessReasoningOptions) {
  if (typeof wire.model !== 'string' || !wire.model.trim()) throw new Error('ollama_no_model')
  const options = {
    num_ctx: prefs.numCtx, num_predict: wire.max_completion_tokens ?? wire.max_tokens,
    temperature: prefs.temperature ?? wire.temperature, top_p: prefs.topP ?? wire.top_p, top_k: prefs.topK ?? wire.top_k,
    seed: prefs.seed ?? wire.seed, repeat_penalty: prefs.repeatPenalty,
    frequency_penalty: prefs.frequencyPenalty ?? wire.frequency_penalty,
    presence_penalty: prefs.presencePenalty ?? wire.presence_penalty,
    stop: typeof wire.stop === 'string' ? [wire.stop] : wire.stop,
  }
  const format = wire.response_format == null ? undefined : object(wire.response_format)
  const think = nativeThinking(wire.model, wire.reasoning_effort ?? reasoning?.effort, reasoning?.enabled)
  return {
    model: wire.model, messages: projectMessages(wire.messages), stream: wire.stream === true,
    ...(wire.tool_choice !== 'none' && Array.isArray(wire.tools) && wire.tools.length && { tools: wire.tools }),
    format: format?.type === 'json_schema' ? object(object(format.json_schema).schema) : format?.type === 'json_object' ? 'json' : undefined,
    // Native numeric keep_alive is measured in seconds. Omission delegates to the service.
    keep_alive: prefs.keepAlive, options, think, truncate: false, shift: false,
  }
}

function usage(row: Row) {
  const input = row.prompt_eval_count, output = row.eval_count, cached = row.prompt_eval_cached_count
  if (!count(input) && !count(output)) return
  return {
    ...(count(input) && { prompt_tokens: input }),
    ...(count(output) && { completion_tokens: output }),
    ...(count(input) && count(output) && { total_tokens: input + output }),
    ...(count(cached) && count(input) && cached <= input && { prompt_tokens_details: { cached_tokens: cached } }),
  }
}

function responseMapper(model: string, stream: boolean) {
  const id = 'chatcmpl-' + randomUUID()
  const ids = new Set<string>()
  return (row: Row) => {
    if (row.error || typeof row.done !== 'boolean' || !stream && !row.done) throw new Error('ollama_incomplete_response')
    const message = row.done && row.message == null ? {} : object(row.message)
    if (message.role && message.role !== 'assistant') throw new Error('ollama_invalid_role')
    const part: Row = { role: 'assistant', content: message.content ?? '' }
    if (typeof part.content !== 'string') throw new Error('ollama_invalid_content')
    if (typeof message.thinking === 'string') part.reasoning_content = message.thinking
    if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw new Error('ollama_invalid_tool_calls')
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
      // Each native tool event contains a complete object. Some versions emit
      // index zero for every call or omit IDs. Assign a stable position once.
      part.tool_calls = message.tool_calls.map((item: unknown) => {
        const call = object(item), fn = object(call.function)
        const name = fn.name, index = ids.size
        const callId = typeof call.id === 'string' && call.id.trim() ? call.id : 'call_' + randomUUID()
        if (ids.has(callId) || typeof name !== 'string' || !name.trim()) throw new Error('ollama_invalid_tool_call')
        ids.add(callId)
        return { id: callId, type: 'function', ...(stream && { index }), function: { name, arguments: JSON.stringify(object(fn.arguments)) } }
      })
    }
    const reason = row.done_reason ?? 'stop'
    const finish = !row.done ? null : reason === 'stop' && ids.size ? 'tool_calls' : reason
    if (finish !== null && finish !== 'stop' && finish !== 'tool_calls' && finish !== 'length') throw new Error('ollama_invalid_finish')
    return {
      id, model, object: stream ? 'chat.completion.chunk' : 'chat.completion',
      choices: [{ index: 0, [stream ? 'delta' : 'message']: part, finish_reason: finish }],
      usage: row.done ? usage(row) : undefined,
    }
  }
}

// Keep fetch backpressure, abort and reader cancellation intact. A truncated
// NDJSON stream must never create a successful final tool transaction.
function chatStream(body: ReadableStream<Uint8Array>, model: string, signal: AbortSignal) {
  const decoder = new TextDecoder('utf-8', { fatal: true }), encoder = new TextEncoder()
  const project = responseMapper(model, true)
  let pending = '', finished = false
  function emit(line: string, output: TransformStreamDefaultController<Uint8Array>) {
    if (!line.trim()) return
    if (finished) throw new Error('ollama_after_done')
    const row = parse(line)
    output.enqueue(encoder.encode('data: ' + JSON.stringify(project(row)) + '\n\n'))
    finished = row.done === true
  }
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
      pending = lines.pop()!
      for (const line of lines) emit(line, output)
    },
    flush(output) {
      emit(pending + decoder.decode(), output)
      if (!finished) throw new Error('ollama_incomplete_response')
      output.enqueue(encoder.encode('data: [DONE]\n\n'))
    },
  }), { signal })
}

function failure(status: number, message: string) {
  return Response.json({ error: { message, code: 'ollama_chat_error' } }, { status, headers: { 'x-should-retry': 'false' } })
}

/** Native Ollama transport for this bound loopback Chat Completions client only. */
export function ollamaChatFetch(send: typeof fetch, root: string, prefs: LocalModelOptions, reasoning?: HarnessReasoningOptions): typeof fetch {
  const origin = ollamaRoot(root)
  return async (input, init) => {
    const request = new Request(input, init)
    const { signal } = request
    signal.throwIfAborted()
    if (request.method !== 'POST' || request.url !== origin + '/v1/chat/completions') {
      return failure(400, 'Ollama 请求地址无效。')
    }
    let body
    try { body = nativeBody(parse(await request.text()), prefs, reasoning) }
    catch {
      signal.throwIfAborted()
      return failure(400, 'Ollama 请求格式无效，请检查输入素材及工具历史。')
    }
    signal.throwIfAborted()
    const headers = new Headers({ 'Content-Type': 'application/json' })
    const authorization = request.headers.get('authorization')
    if (authorization) headers.set('Authorization', authorization)
    const response = await send(origin + '/api/chat', {
      method: 'POST', signal, headers, body: JSON.stringify(body), redirect: 'error', credentials: 'omit',
    })
    signal.throwIfAborted()
    if (!response.ok) {
      const detail: unknown = await response.json().catch(() => undefined)
      signal.throwIfAborted()
      const error = record(detail) && typeof detail.error === 'string' ? detail.error : 'Ollama HTTP ' + response.status
      const token = authorization?.replace(/^Bearer\s+/iu, '')
      return failure(response.status, token ? error.replaceAll(token, '[REDACTED]') : error)
    }
    if (!response.body) return failure(422, 'Ollama 响应为空。')
    if (body.stream) {
      return new Response(chatStream(response.body, body.model, signal), { headers: { 'content-type': 'text/event-stream' } })
    }
    const value: unknown = await response.json().catch(() => undefined)
    signal.throwIfAborted()
    try { return Response.json(responseMapper(body.model, false)(object(value))) }
    catch { return failure(422, 'Ollama 响应不完整或格式无效。') }
  }
}
