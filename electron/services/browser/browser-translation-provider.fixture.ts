// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import http from 'node:http'
import { randomUUID } from 'node:crypto'

/** Synthetic loopback Provider: no external network or real credentials. */
export async function createSyntheticTranslationProvider() {
  const requests: { path: string; authorization: string; paragraphs: number }[] = []
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString())
    const search = (value: unknown): { paragraphs: { id: string; text: string }[] } | undefined => {
      if (typeof value === 'string') { try { const parsed = JSON.parse(value); if (Array.isArray(parsed?.paragraphs)) return parsed } catch { /* Other protocol strings are not the user payload. */ } }
      if (Array.isArray(value)) { for (const row of value) { const result = search(row); if (result) return result } }
      else if (value && typeof value === 'object') for (const row of Object.values(value)) { const result = search(row); if (result) return result }
      return undefined
    }
    const input = search(body)
    if (!input) { response.writeHead(400); response.end('fixture paragraphs missing'); return }
    requests.push({ path: request.url ?? '', authorization: request.headers.authorization ?? '', paragraphs: input.paragraphs.length })
    const text = JSON.stringify(input.paragraphs.map(row => ({ id: row.id, text: `模型译：${row.text}` }))), id = `fixture-${randomUUID()}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
    if (request.url?.includes('/responses')) {
      const message = { id: `msg-${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      event({ type: 'response.created', response: { id, status: 'in_progress', output: [] } })
      event({ type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } })
      event({ type: 'response.content_part.added', item_id: message.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      event({ type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: text })
      event({ type: 'response.output_text.done', item_id: message.id, output_index: 0, content_index: 0, text })
      event({ type: 'response.content_part.done', item_id: message.id, output_index: 0, content_index: 0, part: message.content[0] })
      event({ type: 'response.output_item.done', output_index: 0, item: message })
      event({ type: 'response.completed', response: { id, status: 'completed', model: 'synthetic', output: [message], usage: { input_tokens: 20, output_tokens: 15, total_tokens: 35 } } })
    } else {
      event({ id, model: 'synthetic', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
      event({ id, model: 'synthetic', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } })
    }
    response.end('data: [DONE]\n\n')
  })
  const { port } = await listenOnFetchLoopback(server)
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, close: () => server.close() }
}
