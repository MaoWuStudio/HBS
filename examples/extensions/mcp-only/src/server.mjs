// SPDX-License-Identifier: MPL-2.0
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

const server = new Server({ name: 'example.mcp-only', version: '1' }, {
  capabilities: { tools: {} }, supportedProtocolVersions: ['2026-07-28'],
})
server.setRequestHandler('tools/list', async () => ({
  tools: [{ name: 'echo', description: 'Return the supplied text without modifying any files.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }],
  ttlMs: 0, cacheScope: 'private',
}))
server.setRequestHandler('tools/call', async request => {
  if (request.params.name !== 'echo' || typeof request.params.arguments?.text !== 'string') {
    return { isError: true, content: [{ type: 'text', text: 'echo requires a text argument.' }] }
  }
  return { content: [{ type: 'text', text: request.params.arguments.text }] }
})
server.onerror = error => console.error(error)
const handle = serveStdio(() => server, { legacy: 'reject', onerror: error => console.error(error) })
process.stdin.once('end', () => { void handle.close().catch(error => { console.error(error); process.exitCode = 1 }) })
