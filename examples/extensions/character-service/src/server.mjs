// SPDX-License-Identifier: MPL-2.0
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

const server = new Server({ name: 'character-service', version: '1' }, { capabilities: { tools: {} } })
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const text = { type: 'string' }
const number = { type: 'number' }
const shape = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const segment = shape({ start: number, end: number, content: text })
server.setRequestHandler('tools/list', async () => ({
  tools: [
    { name: 'speakers', description: 'Extract speaker names from lines of dialogue.',
      inputSchema: shape({ text }), outputSchema: shape({ characters: { type: 'array', items: text } }), annotations },
    { name: 'sample_captions', description: 'Synthetic test only. Accept base64 WAV and return segments in seconds.',
      inputSchema: shape({ audio: text, lang: text, return_segments: { type: 'boolean' } }),
      outputSchema: shape({ transcript: text, segments: { type: 'array', items: segment } }), annotations },
  ],
  ttlMs: 0, cacheScope: 'private',
}))
server.setRequestHandler('tools/call', async request => {
  const args = request.params.arguments
  if (request.params.name === 'speakers' && typeof args?.text === 'string') {
    const characters = [...new Set(args.text.split(/\r?\n/u).map(line => line.match(/^([^:：]+)[:：]/u)?.[1].trim()).filter(Boolean))]
    return { content: [], structuredContent: { characters } }
  }
  if (request.params.name === 'sample_captions' && typeof args?.audio === 'string'
    && Buffer.from(args.audio, 'base64').toString('ascii', 0, 4) === 'RIFF' && args.lang === 'zh' && args.return_segments === true) {
    return { content: [], structuredContent: { transcript: '今天讨论产品规划', segments: [
      { content: '今天', start: 1.25, end: 3.8 }, { content: '讨论产品规划', start: 3.8, end: 5 },
    ] } }
  }
  return { isError: true, content: [{ type: 'text', text: 'Invalid example request' }] }
})
const handle = serveStdio(() => server, { onerror: error => console.error(error) })
process.stdin.once('end', () => { void handle.close() })
