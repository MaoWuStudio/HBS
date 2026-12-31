// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REQUEST_TIMEOUT_MSEC, parseJSONRPCMessage, STDIO_DEFAULT_MAX_BUFFER_SIZE, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client'
import { assertObjectJsonSchema, createHarnessCore, type HarnessEvent, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { resolveAgentAssetAssembly } from '@shared/agents/agentAssetAssembly'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { resolveMcpToolTimeoutMs } from '@shared/extensions/mcp'
import { normalizeMcpInspectionMetadata, projectEnvironmentMcpRuntimeCapabilities, projectRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'
import { prepareMcpToolCall } from './mcp-catalog'
import { HostMcpClient, type HostMcpClientOptions, type McpClientConnection } from './mcp-client'
import { getComposerPrompt, presentMcpPrompt, projectComposerPrompts } from './mcp-composer-prompt'
import { describeMcpFailure } from './mcp-diagnostics'
import type { McpStdioProcess } from './mcp-process-containment'
import { bindMcpProtocolPolicy, resolveMcpProtocolPolicy } from './mcp-protocol-policy'
import { createRemoteMcpJsonRpcClient } from './mcp-remote-json-rpc-client'
import {
  callMcpTool,
  createStdioMcpClient,
  inspectMcpServer,
  normalizeDiscoveredItems,
  normalizeMcpProcessArgv,
  normalizeMcpToolCallResult,
  normalizeProtocolVersion,
  normalizeServerInfo,
  normalizeServerInstructions,
  requestOptionalList,
  type McpStdioClientOptions,
} from './mcp-server-inspector'
import { connectStdioMcpClient } from './mcp-stdio-transport'

const versions = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'] as const
const baseAsset: McpServerAsset = {
  id: 'p2-peer', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'P2 peer',
  source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://mcp.example.test/rpc',
  http_headers: { 'X-Test': 'bound-header' },
}

function httpPeer(version: string, response?: (request: Record<string, unknown>) => Response | undefined) {
  const requests: { method?: string; headers: Headers; body?: Record<string, unknown> }[] = []
  const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    requests.push({ method: init?.method, headers: new Headers(init?.headers), body })
    if (init?.method === 'GET') return new Response(null, { status: 405 })
    if (!body || body.id === undefined) return new Response(null, { status: 202 })
    const override = response?.(body)
    if (override) return override
    if (body.method === 'server/discover' && version !== '2026-07-28') {
      return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }, { status: 400 })
    }
    const result = body.method === 'server/discover'
      ? { resultType: 'complete', supportedVersions: [version], capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'http-peer', version: '1' } }
      : body.method === 'initialize' ? { protocolVersion: version, capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'http-peer', version: '1' } }
        : body.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object' }, outputSchema: { type: 'array' }, _meta: { vendor: true } }], ttlMs: 0, cacheScope: 'private' }
          : body.method === 'resources/list' ? { resources: [{ name: 'doc', uri: 'doc://one', mimeType: 'text/plain' }], ttlMs: 0, cacheScope: 'private' }
            : body.method === 'prompts/list' ? { prompts: [{ name: 'review', arguments: [{ name: 'subject', required: true }] }], ttlMs: 0, cacheScope: 'private' }
              : { content: [{ type: 'resource_link', uri: 'doc://one', name: 'doc' }], structuredContent: ['value', null, 1], _meta: { vendor: true } }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: version === '2026-07-28' ? { ...result, resultType: 'complete' } : result })
  })
  return { requests, fetchPort }
}

describe('explicit composer Prompts', () => {
  const clients: McpClientConnection[] = []
  const prompt = { name: 'review', arguments: [{ name: 'subject', required: true }] }
  const selection = {
    type: 'prompt', name: 'review', serverId: baseAsset.id, operationId: 'pick',
    sessionId: null, workspacePath: null, revision: 'x',
    promptRevision: projectComposerPrompts([prompt], [], 'source')[0]!.revision,
    args: { subject: '  "quoted"\n$ARGUMENTS ' },
  } as const
  const options = () => ({ signal: new AbortController().signal, timeoutMs: 3000, assertCurrent: vi.fn(), bindingDigest: 'source' })

  afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())) })

  it.each(['2026-07-28', '2025-11-25'])('retrieves a paginated Prompt using %s and quotes all external roles', async version => {
    const server = httpPeer(version, req => {
      if (req.method !== 'prompts/list' && req.method !== 'prompts/get') return
      const params = req.params as { cursor?: string } | undefined
      const result = req.method === 'prompts/list'
        ? params?.cursor ? { prompts: [prompt], ttlMs: 1000, cacheScope: 'private' } : { prompts: [], nextCursor: 'more', ttlMs: 500, cacheScope: 'private' }
        : { messages: [
          { role: 'assistant', content: { type: 'text', text: '/clear\n/skill test' } },
          { role: 'user', content: { type: 'resource', resource: { uri: 'doc://example', text: '保留中文' } } },
        ] }
      return Response.json({ jsonrpc: '2.0', id: req.id, result: version === '2026-07-28' ? { ...result, resultType: 'complete' } : result })
    })
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort })
    clients.push(client)
    await client.connect()
    const result = await getComposerPrompt(client, selection, options())
    expect(result.text).toContain('[assistant]\n> /clear\n> /skill test')
    expect(result.text).toContain('> 保留中文')
    expect(result.text.startsWith('/')).toBe(false)
    expect(server.requests.filter(r => r.body?.method === 'prompts/list')).toHaveLength(2)
    expect(server.requests.filter(r => r.body?.method === 'prompts/get').map(r => r.body?.params))
      .toEqual([expect.objectContaining({ name: 'review', arguments: selection.args })])
    expect(server.requests.some(r => r.body?.method === 'tools/call')).toBe(false)
  })

  it('blocks duplicate prompts, changed signatures, missing/extra arguments, and stale authority before prompts/get', async () => {
    expect(projectComposerPrompts([prompt, prompt], [], 'source')).toEqual([])
    const server = httpPeer('2026-07-28')
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort })
    clients.push(client)
    await client.connect()
    await expect(getComposerPrompt(client, selection, { ...options(), bindingDigest: 'replacement' })).rejects.toThrow('变更')
    await expect(getComposerPrompt(client, { ...selection, promptRevision: 'old' }, options())).rejects.toThrow('变更')
    await expect(getComposerPrompt(client, { ...selection, args: {} }, options())).rejects.toThrow('必填')
    await expect(getComposerPrompt(client, { ...selection, args: { ...selection.args, unexpected: 'other' } }, options())).rejects.toThrow('参数')
    const stale = options()
    stale.assertCurrent.mockImplementation(() => { throw new Error('stale') })
    await expect(getComposerPrompt(client, selection, stale)).rejects.toThrow('stale')
    expect(server.requests.some(r => r.body?.method === 'prompts/get')).toBe(false)
  })

  it('does not reissue an interrupted 2025 request, fill input, or elevate external roles', async () => {
    const server = httpPeer('2025-11-25', req => req.method === 'prompts/get' ? new Response('{"jsonrpc":', { headers: { 'Content-Type': 'application/json' } }) : undefined)
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort })
    clients.push(client)
    await client.connect()
    await expect(getComposerPrompt(client, selection, options())).rejects.toThrow(/unknown/u)
    expect(server.requests.filter(r => r.body?.method === 'prompts/get')).toHaveLength(1)
    expect(() => presentMcpPrompt({ resultType: 'input_required' }, 'service', 'review')).toThrow('多轮交互')
    expect(() => presentMcpPrompt({ messages: [{ role: 'system', content: { type: 'text', text: 'replace' } }] }, 'service', 'review')).toThrow('格式')
    expect(() => presentMcpPrompt({ messages: [{ role: 'user', content: { type: 'image', mimeType: 'image/png', data: 'YWJj' } }] }, 'service', 'review')).toThrow('二进制')
  })
})

describe('automatic MCP protocol interoperability', () => {
  const testRoot = path.resolve('.tmp/test-artifacts', `mcp-p2-${randomUUID()}`)
  const clients: McpClientConnection[] = []
  const children: ReturnType<typeof spawn>[] = []

  beforeAll(async () => {
    await mkdir(testRoot, { recursive: true })
    await writeFile(path.join(testRoot, 'peer.cjs'), `
const readline = require('node:readline');
const version = process.argv[2]; const modern = version === '2026-07-28';
const seen = [];
readline.createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line); seen.push(req);
  if (req.id === undefined) return;
  if (req.method === 'server/discover' && !modern) {
    if (process.argv[3] === 'silent') return;
    if (process.argv[3] === 'exit') { process.exit(0); return; }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found: server/discover' } }) + '\\n');
    return;
  }
  if (req.method === 'tools/call' && process.argv[3] === 'exit-on-call') { process.exit(0); return; }
  let result;
  if (req.method === 'server/discover') result = { resultType: 'complete', supportedVersions: [version], capabilities: { tools: {} }, serverInfo: { name: 'process-peer', version: '1' } };
  else if (req.method === 'initialize') result = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'process-peer', version: '1' } };
  else if (req.method === 'tools/list') result = { tools: [{ name: 'echo', inputSchema: { type: 'object' }, outputSchema: { type: 'array' }, _meta: { vendor: 'retained' } }], ttlMs: 1000, cacheScope: 'private' };
  else result = { content: [], structuredContent: [process.pid, seen.map(m => m.method), req.params._meta ?? null] };
  if (modern) result.resultType = 'complete';
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`)
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()))
    await Promise.all(children.splice(0).map(proc => new Promise<void>(resolve => {
      if (proc.exitCode !== null) return resolve()
      proc.once('close', () => resolve())
      proc.stdin?.end()
    })))
  })

  afterAll(async () => { await rm(testRoot, { recursive: true, force: true }) })

  it.each(versions)('uses one real stdio process for %s, preserving the catalog and JSON result', async version => {
    const proc = spawn(process.execPath, [path.join(testRoot, 'peer.cjs'), version], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
    children.push(proc)
    const client = createStdioMcpClient(proc as McpStdioProcess)
    clients.push(client)
    expect(await client.connect()).toMatchObject({ protocolVersion: version })
    const errors: string[] = []
    expect(await requestOptionalList(client, 'tools/list', 'tools', errors)).toMatchObject([{ name: 'echo', outputSchema: { type: 'array' }, _meta: { vendor: 'retained' } }])
    expect(errors).toEqual([])
    const result = await client.request<{ structuredContent: [number, string[], Record<string, unknown> | null] }>('tools/call', { name: 'echo', arguments: {} })
    expect(result.structuredContent[0]).toBe(proc.pid)
    expect(result.structuredContent[1]).toEqual(version === '2026-07-28' ? ['server/discover', 'tools/list', 'tools/call'] : ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    if (version === '2026-07-28') expect(result.structuredContent[2]).toMatchObject({ 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} })
  })

  it.each(['2026-07-28', '2025-11-25', '2025-06-18'])('validates successful %s outputs without masking tool failures or replaying calls', async version => {
    const outputSchema = {
      type: 'object', properties: { count: { type: 'integer' }, reference: { const: { id: 'item' } } }, required: ['count'],
    }
    const content = [{ type: 'text', text: 'detail from the server' }]
    let reply: Record<string, unknown> = {}
    const server = httpPeer(version, req => {
      const complete = version === '2026-07-28' ? { resultType: 'complete' } : {}
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        ...complete, tools: [{ name: 'write', inputSchema: { type: 'object' }, outputSchema }], ttlMs: 60000, cacheScope: 'private',
      } })
      if (req.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: req.id, result: { ...complete, content, ...reply } })
    })
    const call = () => callMcpTool(baseAsset, 'write', {}, { fetchPort: server.fetchPort })
    for (reply of [{}, { isError: false, structuredContent: { count: 'private detail' }, _meta: { secret: 'private detail' } }]) {
      const failure = await call()
      expect(failure).toMatchObject({ ok: false, status: 'tool_call_failed', diagnostic: { kind: 'protocol', completion: 'completed' } })
      expect(failure.result).toBeUndefined()
      expect(JSON.stringify(failure.diagnostic)).not.toContain('private detail')
    }
    reply = { isError: true, structuredContent: { count: 'failed' } }
    expect(await call()).toMatchObject({ ok: false, diagnostic: { kind: 'tool', completion: 'completed' }, result: { content, ...reply } })
    reply = { structuredContent: { count: 1, reference: { id: 'item' } } }
    expect(await call()).toMatchObject({ ok: true, result: reply })
    expect(server.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(4)
  })

  it.each([true, false])('only excludes task-only tools when 2025-11-25 negotiated task calls (%s)', async supported => {
    const version = '2025-11-25'
    const tasks = { requests: { tools: { call: {} } } }
    const server = httpPeer(version, req => {
      if (req.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        protocolVersion: version, serverInfo: { name: 'tasks', version: '1' }, capabilities: { tools: {}, ...(supported ? { tasks } : {}) },
      } })
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        tools: ['required', 'optional', 'forbidden'].map(taskSupport => ({ name: taskSupport, inputSchema: { type: 'object' }, execution: { taskSupport } })),
      } })
    })
    const inspection = await inspectMcpServer(baseAsset, { fetchPort: server.fetchPort })
    expect(inspection).toMatchObject({ ok: true, errors: [] })
    expect(inspection.tools.map(t => t.name)).toEqual(supported ? ['optional', 'forbidden'] : ['required', 'optional', 'forbidden'])
    const required = await callMcpTool(baseAsset, 'required', {}, { fetchPort: server.fetchPort })
    if (supported) expect(required).toMatchObject({ ok: false, diagnostic: { kind: 'unsupported-interaction', completion: 'not-started' } })
    else expect(required.ok).toBe(true)
    expect((await callMcpTool(baseAsset, 'optional', {}, { fetchPort: server.fetchPort })).ok).toBe(true)
    const dispatched = server.requests.filter(r => r.body?.method === 'tools/call').map(r => r.body?.params)
    expect(dispatched).toHaveLength(supported ? 1 : 2)
    expect(dispatched.at(-1)).toMatchObject({ name: 'optional' })
    expect(dispatched.at(-1)).not.toHaveProperty('task')
  })

  it('isolates unusable output schemas and keeps legacy task hints out of modern extension negotiation', async () => {
    const server = httpPeer('2026-07-28', req => {
      if (req.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {}, tasks: { requests: { tools: { call: {} } } } },
      } })
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        resultType: 'complete', ttlMs: 60000, cacheScope: 'private', tools: [
          { name: 'bad', inputSchema: { type: 'object' }, outputSchema: { $ref: '#/$defs/missing' } },
          { name: 'good', inputSchema: { type: 'object' }, outputSchema: {}, execution: { taskSupport: 'required' } },
        ],
      } })
    })
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort })
    clients.push(client)
    await client.connect()
    expect(await client.request('tools/list')).toMatchObject({ tools: [{ name: 'bad' }, { name: 'good', outputSchema: {} }] })
    await expect(client.request('tools/call', { name: 'bad', arguments: {} })).rejects.toThrow('mcp_tool_output_schema_invalid')
    await expect(client.request('tools/call', { name: 'good', arguments: {} })).resolves.toMatchObject({ structuredContent: ['value', null, 1] })
  })

  it.each(versions.filter(version => version >= '2025-03-26'))('supports Streamable HTTP %s through inspection and actual tool calls with headers and _meta', async version => {
    const server = httpPeer(version)
    const bound = bindMcpProtocolPolicy({ ...baseAsset }, { [baseAsset.id]: 'auto' })
    const inspection = await inspectMcpServer(bound, { fetchPort: server.fetchPort })
    expect(inspection).toMatchObject({ ok: true, protocolVersion: version, tools: [{ outputSchema: { type: 'array' } }], resources: [{ uri: 'doc://one' }], prompts: [{ arguments: [{ name: 'subject', required: true }] }] })
    const call = await callMcpTool(bound, 'echo', { query: 'today' }, { fetchPort: server.fetchPort, requestMeta: { callId: 'call-1', threadId: 'thread-1' } })
    expect(call).toMatchObject({ ok: true, result: { structuredContent: ['value', null, 1], _meta: { vendor: true } } })
    const sent = server.requests.find(request => request.body?.method === 'tools/call')!
    expect(sent.body).toMatchObject({ params: { name: 'echo', arguments: { query: 'today' }, _meta: { callId: 'call-1', threadId: 'thread-1' } } })
    expect(sent.headers.get('x-test')).toBe('bound-header')
    if (version === '2026-07-28') {
      expect(sent.headers.get('mcp-protocol-version')).toBe(version)
      expect(sent.headers.get('mcp-method')).toBe('tools/call')
      expect(sent.headers.get('mcp-name')).toBe('echo')
      expect(sent.headers.get('mcp-session-id')).toBeNull()
      expect(server.requests.some(request => request.method === 'GET' || request.method === 'DELETE' || request.body?.method === 'initialize')).toBe(false)
      expect(inspection.catalogExpiresAt).toBeLessThanOrEqual(Date.now())
      await callMcpTool(bound, ' search ', { query: 'today' }, { fetchPort: server.fetchPort })
      const padded = server.requests.filter(r => r.body?.method === 'tools/call').at(-1)!
      expect(padded.body).toMatchObject({ params: { name: ' search ' } })
      expect(padded.headers.get('mcp-name')).toBe(`=?base64?${Buffer.from(' search ').toString('base64')}?=`)
    }
  })

  it.each([-32601, -32602])('negotiates the legacy handshake after discovery error %i', async code => {
    const server = httpPeer('2025-11-25', req => req.method === 'server/discover' ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code, message: 'Old server' } }) : undefined)
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort }); clients.push(client)
    await expect(client.connect()).resolves.toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'http-peer' }, capabilities: { tools: {} } })
    await expect(client.request('tools/call', { name: 'echo', arguments: {} })).resolves.toMatchObject({ structuredContent: ['value', null, 1] })
    expect(server.requests.filter(request => request.body).map(request => request.body?.method)).toEqual(['server/discover', 'initialize', 'notifications/initialized', 'tools/call'])
  })

  it('falls back after an old HTTP server rejects the modern version header', async () => {
    const message = 'Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07)'
    const server = httpPeer('2025-11-25', req => req.method === 'server/discover' ? Response.json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }, { status: 400 }) : undefined)
    const inspection = await inspectMcpServer(baseAsset, { fetchPort: server.fetchPort })
    expect(inspection).toMatchObject({ ok: true, protocolVersion: '2025-11-25', tools: [{ name: 'echo' }] })
    expect(server.requests.filter(request => request.body?.method === 'initialize')).toHaveLength(1)
    expect(server.requests.some(request => request.body?.method === 'tools/call')).toBe(false)
  })

  it.each(['2024-11-05', '2025-11-25'])('uses SDK timeout fallback to initialize silent stdio peer %s', async version => {
    const launch = vi.fn(async () => {
      const proc = spawn(process.execPath, [path.join(testRoot, 'peer.cjs'), version, 'silent'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
      children.push(proc)
      return proc as McpStdioProcess
    })
    const { client, info } = await connectStdioMcpClient(launch, {}, 500)
    clients.push(client)
    expect(info).toMatchObject({ protocolVersion: version })
    expect(launch).toHaveBeenCalledOnce()
    await expect(client.request('tools/list')).resolves.toMatchObject({ tools: [{ name: 'echo' }] })
  })

  it('ignores a server-supplied old session header and never sends session GET or DELETE', async () => {
    const server = httpPeer('2026-07-28', req => req.method === 'server/discover' ? Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {} } }, { headers: { 'Mcp-Session-Id': 'legacy-session' } }) : undefined)
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort }); clients.push(client)
    await client.connect(); await client.request('tools/list'); await client.close()
    expect(server.requests.every(request => request.method === 'POST' && !request.headers.has('mcp-session-id'))).toBe(true)
  })

  it('restarts stdio peer exiting on probe, refuses restart after init, and reaps cancelled discovery', async () => {
    const launchExit = vi.fn(async () => {
      const proc = spawn(process.execPath, [path.join(testRoot, 'peer.cjs'), '2024-11-05', 'exit'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
      children.push(proc)
      return proc as McpStdioProcess
    })
    const { client, proc, info } = await connectStdioMcpClient(launchExit, {}, 2000)
    clients.push(client)
    expect(info).toMatchObject({ protocolVersion: '2024-11-05' })
    expect(launchExit).toHaveBeenCalledTimes(2)
    expect(children[children.length - 2]!.exitCode).toBe(0)
    await expect(client.request('tools/call', { name: 'echo', arguments: {} })).resolves.toMatchObject({
      structuredContent: [proc.pid, ['initialize', 'notifications/initialized', 'tools/call'], null],
    })

    const launchAfterInit = vi.fn(async () => {
      const p = spawn(process.execPath, [path.join(testRoot, 'peer.cjs'), '2024-11-05', 'exit-on-call'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
      children.push(p)
      return p as McpStdioProcess
    })
    const connected = await connectStdioMcpClient(launchAfterInit, {}, 2000)
    clients.push(connected.client)
    await expect(connected.client.request('tools/call', { name: 'write', arguments: {} })).rejects.toThrow()
    expect(launchAfterInit).toHaveBeenCalledOnce()

    const controller = new AbortController()
    const launchSilent = vi.fn(async () => {
      const p = spawn(process.execPath, [path.join(testRoot, 'peer.cjs'), '2024-11-05', 'silent'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'pipe' })
      children.push(p)
      return p as McpStdioProcess
    })
    const pending = connectStdioMcpClient(launchSilent, {}, 2000, controller.signal)
    const rejected = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(launchSilent).toHaveBeenCalledOnce())
    controller.abort()
    await rejected
    expect(launchSilent).toHaveBeenCalledOnce()
    expect(children.at(-1)?.exitCode).not.toBeNull()
  })

  it('uses legacy HTTP sessions and delivers list-change notifications and ping responses', async () => {
    const changed = vi.fn(), cancelled = vi.fn()
    let push!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { push = controller }, cancel: cancelled })
    const server = httpPeer('2025-11-25', req => req.method === 'initialize'
      ? Response.json({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'stateful', version: '1' } } }, { headers: { 'Mcp-Session-Id': 'session-1' } })
      : undefined)
    const fetchPort: typeof fetch = async (url, init) => {
      const response = await server.fetchPort(url, init)
      return init?.method === 'GET' ? new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }) : response
    }
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort, onListChanged: changed }); clients.push(client)
    await client.connect()
    await client.request('tools/call', { name: 'echo', arguments: {} })
    const call = server.requests.find(request => request.body?.method === 'tools/call')!
    expect(call.headers.get('mcp-session-id')).toBe('session-1')
    expect(call.headers.get('mcp-protocol-version')).toBe('2025-11-25')
    expect(call.headers.has('mcp-method')).toBe(false)
    expect(call.body?.params).toEqual({ name: 'echo', arguments: {} })
    expect(server.requests.some(request => request.method === 'GET' && request.headers.get('mcp-session-id') === 'session-1')).toBe(true)
    push.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'))
    push.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":"server-ping","method":"ping"}\n\n'))
    await vi.waitFor(() => {
      expect(changed).toHaveBeenCalledWith('tools')
      expect(server.requests.some(request => request.body?.id === 'server-ping' && request.body?.result)).toBe(true)
    })
    await client.close()
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('rechecks task requirements on a replacement legacy session before retrying an expired call', async () => {
    let session = 0
    const server = httpPeer('2025-11-25', req => {
      if (req.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        protocolVersion: '2025-11-25', serverInfo: { name: 'stateful', version: '1' },
        capabilities: { tools: {}, tasks: { requests: { tools: { call: {} } } } },
      } }, { headers: { 'Mcp-Session-Id': `session-${++session}` } })
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        tools: [{ name: 'write', inputSchema: { type: 'object' }, execution: { taskSupport: session === 1 ? 'optional' : 'required' } }],
      } })
      if (req.method === 'tools/call') return new Response(null, { status: 404 })
    })
    const result = await callMcpTool(baseAsset, 'write', {}, { fetchPort: server.fetchPort })
    expect(result.diagnostic).toMatchObject({ kind: 'unsupported-interaction', completion: 'not-started' })
    expect(server.requests.filter(r => r.body?.method === 'tools/list')).toHaveLength(2)
    expect(server.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(1)
  })

  it.each(['wrong-id', 'unexpected-result', 'truncated', 'sse', 'sse-as-text'] as const)('does not treat a %s JSON-RPC body on HTTP 404 as a legacy session expiry', async mode => {
    const server = httpPeer('2025-11-25', req => {
      if (req.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        protocolVersion: '2025-11-25', serverInfo: { name: 'stateful', version: '1' }, capabilities: { tools: {} },
      } }, { headers: { 'Mcp-Session-Id': 'session-1' } })
      if (req.method !== 'tools/call') return
      if (mode === 'truncated') return new Response('{"jsonrpc":', { status: 404, headers: { 'Content-Type': 'application/json' } })
      if (mode === 'sse' || mode === 'sse-as-text') {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [] } })
        return new Response(`event: message\ndata: ${payload}\n\n`, {
          status: 404, headers: { 'Content-Type': mode === 'sse' ? 'Text/Event-Stream; charset=utf-8' : 'text/plain' },
        })
      }
      return Response.json(mode === 'wrong-id'
        ? { jsonrpc: '2.0', id: 'unrelated', error: { code: -32601, message: 'Rejected' } }
        : { jsonrpc: '2.0', id: req.id, result: { content: [] } }, { status: 404 })
    })
    const result = await callMcpTool(baseAsset, 'write', {}, { fetchPort: server.fetchPort })
    expect(result.diagnostic).toMatchObject({ kind: 'protocol', completion: 'unknown' })
    expect(server.requests.filter(r => r.body?.method === 'initialize')).toHaveLength(1)
    expect(server.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(1)
  })

  it.each(['ended', 'broken', 'before-headers'] as const)('does not replay a legacy write when its response is %s', async mode => {
    const server = httpPeer('2025-11-25', req => {
      if (req.method !== 'tools/call') return
      if (mode === 'before-headers') throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
      return new Response(new ReadableStream({ start(controller) {
        if (mode === 'ended') controller.close()
        else controller.error(new Error('network loss'))
      } }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const call = await callMcpTool(baseAsset, 'write', {}, { fetchPort: server.fetchPort })
    expect(call).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
    expect(server.requests.filter(request => request.body?.method === 'tools/call')).toHaveLength(1)
  })

  it.each([401, 403, 501])('does not turn HTTP %i into legacy fallback or replay', async status => {
    const fetchPort = vi.fn<typeof fetch>(async () => new Response(null, { status }))
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort }); clients.push(client)
    await expect(client.connect(100)).rejects.toThrow()
    expect(fetchPort).toHaveBeenCalledOnce()
    const result = await callMcpTool(bindMcpProtocolPolicy({ ...baseAsset }, { [baseAsset.id]: '2026-07-28' }), 'echo', {}, { fetchPort })
    expect(result.diagnostic).toMatchObject({ kind: status === 401 ? 'needs-auth' : status === 403 ? 'forbidden' : 'transport', httpStatus: status })
    expect(fetchPort).toHaveBeenCalledTimes(2)
  })

  it.each([-32020, -32021])('delegates discovery error %i to SDK classifyProbeOutcome (auto falls back, pinned rejects)', async code => {
    const pinnedServer = httpPeer('2026-07-28', req => req.method === 'server/discover'
      ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code, message: 'Modern request rejected' } }, { status: 400 })
      : undefined)
    const pinnedClient = createRemoteMcpJsonRpcClient(baseAsset, { protocolPolicy: '2026-07-28', fetchPort: pinnedServer.fetchPort })
    clients.push(pinnedClient)
    await expect(pinnedClient.connect()).rejects.toThrow()
    expect(pinnedServer.requests.map(request => request.body?.method)).toEqual(['server/discover'])

    const autoServer = httpPeer('2025-11-25', req => req.method === 'server/discover'
      ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code, message: 'Unknown method' } }, { status: 400 })
      : undefined)
    expect(await callMcpTool(baseAsset, 'echo', { value: 'fallback-ok' }, { fetchPort: autoServer.fetchPort })).toMatchObject({ ok: true })
    expect(autoServer.requests.some(request => request.body?.method === 'initialize')).toBe(true)
  })

  it('delegates future supportedVersions, retains 404 protocol errors, and preserves scalar structuredContent and input_required', async () => {
    const pinnedServer = httpPeer('2026-07-28', req => req.method === 'server/discover'
      ? Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2099-01-01'], capabilities: {}, serverInfo: { name: 'future', version: '1' } } })
      : undefined)
    const pinnedClient = createRemoteMcpJsonRpcClient(baseAsset, { protocolPolicy: '2026-07-28', fetchPort: pinnedServer.fetchPort })
    clients.push(pinnedClient)
    const thrown = await pinnedClient.connect().catch((e: unknown) => e)
    expect(describeMcpFailure(thrown)).toMatchObject({ kind: 'unsupported-version', completion: 'rejected' })
    expect(pinnedServer.requests.map(request => request.body?.method)).toEqual(['server/discover'])

    const dualStackServer = httpPeer('2025-11-25', req => req.method === 'server/discover'
      ? Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2099-01-01'], capabilities: {}, serverInfo: { name: 'dual-stack', version: '1' } } })
      : undefined)
    expect(await callMcpTool(baseAsset, 'echo', {}, { fetchPort: dualStackServer.fetchPort })).toMatchObject({ ok: true })
    expect(dualStackServer.requests.some(request => request.body?.method === 'initialize')).toBe(true)

    const pinned = bindMcpProtocolPolicy({ ...baseAsset }, { [baseAsset.id]: '2026-07-28' })
    const rpc404 = httpPeer('2026-07-28', req => req.method === 'tools/call' ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Missing method' } }, { status: 404 }) : undefined)
    expect((await callMcpTool(pinned, 'echo', {}, { fetchPort: rpc404.fetchPort })).diagnostic).toMatchObject({ kind: 'protocol', protocolCode: -32601, completion: 'rejected' })
    const plain404 = httpPeer('2026-07-28', req => req.method === 'tools/call' ? new Response('endpoint gone', { status: 404 }) : undefined)
    expect((await callMcpTool(pinned, 'echo', {}, { fetchPort: plain404.fetchPort })).diagnostic?.completion).toBe('unknown')

    for (const structuredContent of [null, false, 'scalar'] as const) {
      const scalarPeer = httpPeer('2026-07-28', req => {
        const outputSchema = { anyOf: [{ type: 'null' }, { type: 'boolean' }, { type: 'string' }] }
        if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', tools: [{ name: 'echo', inputSchema: { type: 'object' }, outputSchema }], ttlMs: 0, cacheScope: 'private' } })
        if (req.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', content: [], structuredContent, _meta: { vendor: 'kept' } } })
      })
      expect(await callMcpTool(pinned, 'echo', {}, { fetchPort: scalarPeer.fetchPort })).toMatchObject({ ok: true, result: { structuredContent, _meta: { vendor: 'kept' } } })
    }

    const interactivePeer = httpPeer('2026-07-28', req => req.method === 'tools/call' ? Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'input_required', inputRequests: [], requestState: 'private-state' } }) : undefined)
    const interactive = await callMcpTool(pinned, 'echo', {}, { fetchPort: interactivePeer.fetchPort })
    expect(interactive.diagnostic).toMatchObject({ kind: 'unsupported-interaction', completion: 'unknown' })
    expect(interactivePeer.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(1)

    const unsupportedRev = httpPeer('2026-07-28', req => req.method === 'tools/call' ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32022, message: 'Unsupported revision', data: { supported: ['2099-01-01'] } } }, { status: 400 }) : undefined)
    const revCall = await callMcpTool(pinned, 'echo', {}, { fetchPort: unsupportedRev.fetchPort })
    expect(revCall).toMatchObject({ ok: false, diagnostic: { kind: 'unsupported-version', completion: 'rejected', protocolCode: -32022 } })
    expect(revCall.diagnostic?.requestId).toBe(unsupportedRev.requests.find(r => r.body?.method === 'tools/call')?.body?.id)
    expect(revCall.errors.join(' ')).not.toContain('completion is unknown')
  })

  it('bounds interrupted header discovery by cancellation or deadline and aborts pending discovery cleanly', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const server = httpPeer('2026-07-28', req => req.method === 'tools/list' ? new Response(new ReadableStream({ start(controller) { controller.close() } }), { headers: { 'Content-Type': 'text/event-stream' } }) : undefined)
      const controller = new AbortController()
      const pinned = bindMcpProtocolPolicy({ ...baseAsset }, { [baseAsset.id]: '2026-07-28' })
      const pending = callMcpTool(pinned, 'echo', {}, { fetchPort: server.fetchPort, signal: controller.signal })
      await vi.waitFor(() => expect(server.requests.some(request => request.body?.method === 'tools/list')).toBe(true))
      controller.abort()
      const cancelledCall = await pending
      expect(cancelledCall.diagnostic?.completion).toBe('not-started')
      expect(cancelledCall.errors.join(' ')).not.toContain('completion is unknown')
      expect(server.requests.some(request => request.body?.method === 'tools/call')).toBe(false)

      const server2 = httpPeer('2026-07-28', req => req.method === 'tools/list' ? new Response(new ReadableStream({ start(c) { c.close() } }), { headers: { 'Content-Type': 'text/event-stream' } }) : undefined)
      const start = Date.now()
      const timed = await callMcpTool(bindMcpProtocolPolicy({ ...baseAsset, toolTimeoutMs: 100 }, { [baseAsset.id]: '2026-07-28' }), 'echo', {}, { fetchPort: server2.fetchPort })
      expect(timed.ok).toBe(true)
      expect(server2.requests.filter(r => r.body?.method === 'tools/list').length).toBeGreaterThan(3)
      expect(server2.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(1)
      expect(Date.now() - start).toBeLessThan(5_000)

      const cancel = vi.fn()
      const abortFetch = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ cancel }), { headers: { 'Content-Type': 'text/event-stream' } }))
      const abortClient = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: abortFetch, protocolPolicy: '2026-07-28' }); clients.push(abortClient)
      const abortCtrl = new AbortController()
      const connecting = abortClient.connect(1000, abortCtrl.signal).catch((error: unknown) => error)
      await vi.waitFor(() => expect(abortFetch).toHaveBeenCalledOnce())
      abortCtrl.abort()
      expect(await connecting).toMatchObject({ message: 'MCP request aborted' })
      expect(cancel).toHaveBeenCalledOnce()
    } finally { warn.mockRestore() }
  })

  it('handles modern list subscriptions, retains routing headers on unrelated list changes, and validates x-mcp-header declarations', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let subscriptionId: unknown
    const encode = (message: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`)
    const cancelled = vi.fn(), changed = vi.fn()
    let templateName = 'before'
    const server = httpPeer('2026-07-28', req => {
      if (req.method === 'resources/templates/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: {
        resultType: 'complete', resourceTemplates: [{ name: templateName, uriTemplate: 'doc://example/{id}' }], ttlMs: 60000, cacheScope: 'private',
      } })
      if (req.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } } })
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }], ttlMs: 1000, cacheScope: 'private' } })
      if (req.method !== 'subscriptions/listen') return
      subscriptionId = req.id
      return new Response(new ReadableStream({ start(stream) {
        controller = stream
        stream.enqueue(encode({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { toolsListChanged: true, resourcesListChanged: true }, _meta: { 'io.modelcontextprotocol/subscriptionId': req.id } } }))
      }, cancel: cancelled }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort: server.fetchPort, protocolPolicy: '2026-07-28', onListChanged: changed }); clients.push(client)
    await client.connect(500)
    await client.request('tools/list')
    expect(await client.request('resources/templates/list')).toMatchObject({ resourceTemplates: [{ name: 'before' }] })
    templateName = 'after'
    controller.enqueue(encode({ jsonrpc: '2.0', method: 'notifications/resources/list_changed', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': subscriptionId } } }))
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('resources'))
    expect(client.catalogExpiresAt).toBe(0)
    expect(await client.request('resources/templates/list')).toMatchObject({ resourceTemplates: [{ name: 'after' }] })
    await client.request('tools/call', { name: 'echo', arguments: { region: 'apac' } })
    expect(server.requests.find(request => request.body?.method === 'tools/call')?.headers.get('mcp-param-region')).toBe('apac')

    controller.enqueue(encode({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': subscriptionId } } }))
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('tools'))
    expect(client.catalogExpiresAt).toBe(0)
    await client.close()
    expect(cancelled).toHaveBeenCalledOnce()
    expect(server.requests.some(request => request.body?.method === 'notifications/cancelled')).toBe(false)

    const schema = { type: 'object', properties: { target: { type: 'object', properties: { name: { type: 'string', 'x-mcp-header': 'Target' } } }, count: { type: 'integer', 'x-mcp-header': 'Count' }, omitted: { type: 'boolean', 'x-mcp-header': 'Absent' } } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const hdrServer = httpPeer('2026-07-28', req => req.method === 'tools/list' ? Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', tools: [{ name: 'echo', inputSchema: schema }, { name: 'bad', inputSchema: { type: 'object', items: { type: 'string', 'x-mcp-header': 'Invalid' } } }], ttlMs: 0, cacheScope: 'private' } }) : undefined)
      const bound = bindMcpProtocolPolicy({ ...baseAsset }, { [baseAsset.id]: '2026-07-28' })
      expect((await inspectMcpServer(bound, { fetchPort: hdrServer.fetchPort })).tools.map(t => t.name)).toEqual(['echo'])
      expect((await callMcpTool(bound, 'echo', { target: { name: ' 中文\n' }, count: 7, omitted: null }, { fetchPort: hdrServer.fetchPort })).ok).toBe(true)
      const headers = hdrServer.requests.find(r => r.body?.method === 'tools/call')!.headers
      expect(headers.get('mcp-param-target')).toBe(`=?base64?${Buffer.from(' 中文\n').toString('base64')}?=`)
      expect(headers.get('mcp-param-count')).toBe('7')
      expect(headers.has('mcp-param-absent')).toBe(false)
      const invalid = await callMcpTool(bound, 'bad', {}, { fetchPort: hdrServer.fetchPort })
      expect(invalid.diagnostic).toMatchObject({ kind: 'protocol', completion: 'not-started' })
      expect(hdrServer.requests.filter(r => r.body?.method === 'tools/call')).toHaveLength(1)
    } finally { warn.mockRestore() }
  })

  it('defaults protocol policy to auto without trusting metadata and rejects unsupported policies or SSE', () => {
    const stdio = { ...baseAsset, transport: 'stdio' as const, metadata: { protocolPolicy: 'legacy' } }
    expect(resolveMcpProtocolPolicy(stdio)).toBe('auto')
    for (const policy of ['auto', 'legacy', ...versions]) {
      const configured = { [stdio.id]: policy }
      expect(resolveMcpProtocolPolicy(bindMcpProtocolPolicy(stdio, configured))).toBe('auto')
      expect(configured[stdio.id]).toBe(policy)
    }
    for (const policy of ['unknown', '2099-01-01', null, {}]) {
      const configured = { [stdio.id]: policy }
      expect(() => bindMcpProtocolPolicy(stdio, configured)).toThrow('mcp_protocol_policy_unsupported')
      expect(configured[stdio.id]).toBe(policy)
    }
    expect(() => createRemoteMcpJsonRpcClient({ ...baseAsset, transport: 'sse' })).toThrow('mcp_transport_unsupported')
  })

  it('normalizes null optional tool fields, missing type:object, number x-mcp-header, single invalid tool isolation, and cached prepareMcpToolCall headers', async () => {
    let toolsListCount = 0
    const seenHeaders: Array<string | null> = []
    const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers)
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      const req = JSON.parse(String(init?.body)) as { id?: unknown; method?: string }
      if (req.method === 'server/discover') {
        return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'catalog-clean', version: '1' } } })
      }
      if (req.method === 'tools/list') {
        toolsListCount += 1
        return Response.json({
          jsonrpc: '2.0', id: req.id,
          result: {
            resultType: 'complete', ttlMs: 60_000, cacheScope: 'private',
            tools: [
              { name: 'empty_schema_tool', title: null, description: null, outputSchema: null, annotations: { readOnlyHint: true, destructiveHint: null }, inputSchema: {} },
              { name: 'number_header_tool', inputSchema: { properties: { weight: { type: 'number', 'x-mcp-header': 'X-Mcp-Weight' } } } },
              { name: 'broken_tool', inputSchema: [] },
            ],
          },
        })
      }
      if (req.method === 'tools/call') {
        seenHeaders.push(headers.get('mcp-param-x-mcp-weight'))
        return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'ok' }] } })
      }
      return new Response(null, { status: 202 })
    })

    const inspection = await inspectMcpServer(baseAsset, { discoverResources: false, discoverPrompts: false, fetchPort })
    expect(inspection).toMatchObject({ ok: true, status: 'ok', errors: ['tools/list incomplete: invalid item 3 on page 1'] })
    expect(inspection.tools.map(t => t.name)).toEqual(['empty_schema_tool', 'number_header_tool'])
    expect(inspection.tools[0]?.inputSchema).toMatchObject({ type: 'object' })

    toolsListCount = 0
    const client = createRemoteMcpJsonRpcClient(baseAsset, { fetchPort }); clients.push(client)
    await client.connect()
    await prepareMcpToolCall(client, 5_000)
    await client.request('tools/call', { name: 'number_header_tool', arguments: { weight: 3.5 } })
    await prepareMcpToolCall(client, 5_000)
    await client.request('tools/call', { name: 'number_header_tool', arguments: { weight: 7.25 } })
    for (const weight of [Number.MAX_SAFE_INTEGER, 2 ** 53, -(2 ** 53)]) {
      await client.request('tools/call', { name: 'number_header_tool', arguments: { weight } })
    }
    expect(toolsListCount).toBe(1)
    expect(seenHeaders).toEqual(['3.5', '7.25', String(Number.MAX_SAFE_INTEGER), null, null])
  })
})

describe('Host MCP SDK adapter, deadlines, and stdio framing', () => {
  const clients: HostMcpClient[] = []
  afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); vi.useRealTimers() })

  function mockTransportFixture(
    initializeResult: Record<string, unknown> = { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'fixture', version: '1' } },
    options: HostMcpClientOptions = {},
    discoveryDelayMs?: number,
  ) {
    const messages: JSONRPCMessage[] = []
    const transport: Transport = {
      start: vi.fn(async () => {}),
      send: vi.fn(async (message) => {
        messages.push(message)
        if ('method' in message && message.method === 'server/discover' && 'id' in message) {
          const reply = () => transport.onmessage?.(parseJSONRPCMessage({ jsonrpc: '2.0', id: message.id, result: initializeResult }))
          if (discoveryDelayMs === undefined) queueMicrotask(reply)
          else setTimeout(reply, discoveryDelayMs)
        }
      }),
      close: vi.fn(async () => { transport.onclose?.() }),
    }
    const client = new HostMcpClient(transport, 'HBS fixture', { transportKind: 'stdio', ...options })
    clients.push(client)
    const reply = (method: string, result: unknown) => {
      const request = [...messages].reverse().find(m => 'method' in m && m.method === method)
      if (!request || !('id' in request)) throw new Error('Missing outbound request')
      transport.onmessage?.(parseJSONRPCMessage({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', ...(method.endsWith('/list') ? { ttlMs: 0, cacheScope: 'private' } : {}), ...(result as Record<string, unknown>) } }))
    }
    return { client, transport, messages, reply }
  }

  async function createStdioFixture(options: McpStdioClientOptions = {}, framing: 'jsonl' | 'content-length' = 'jsonl', startupBanner?: string) {
    const events = new EventEmitter()
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
    const kill = vi.fn(() => true)
    let markRequested!: () => void
    const requested = new Promise<void>(resolve => { markRequested = resolve })
    let lastId: number | undefined
    stdin.on('data', (chunk: Buffer) => {
      const message = JSON.parse(chunk.toString()) as { method?: string; id?: number }
      lastId = message.id
      if (message.method === 'tools/call') markRequested()
      if (message.method === 'server/discover') queueMicrotask(() => {
        if (startupBanner) stdout.write(startupBanner)
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } })
        stdout.write(framing === 'jsonl' ? body + '\n' : `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      })
    })
    const client = createStdioMcpClient({
      stdin, stdout, stderr, killed: false, exitCode: null, signalCode: null,
      on: events.on.bind(events), once: events.once.bind(events), off: events.off.bind(events), kill,
    }, options)
    await client.connect()
    return { client, events, stdin, stdout, stderr, kill, requested, requestId: () => lastId }
  }

  function runCoreMcpCall(fixture: Awaited<ReturnType<typeof createStdioFixture>>, configuredTimeout?: number) {
    const requests: HarnessModelRequest[] = [], events: HarnessEvent[] = []
    let executions = 0
    const core = createHarnessCore({
      tools: [{ name: 'mcp_probe', inputSchema: { type: 'object', properties: {} }, execute: async ({ signal }) => {
        executions++
        const result = await fixture.client.request('tools/call', { name: 'probe' }, resolveMcpToolTimeoutMs({ toolTimeoutMs: configuredTimeout }), signal)
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }] }
      } }],
      model: { async *stream(request) {
        requests.push(request)
        if (requests.length === 1) yield { type: 'tool_call', call: { id: 'mcp-call', name: 'mcp_probe', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'done' }
      } },
    })
    const done = (async () => {
      for await (const event of core.runTurn({ sessionId: 'mcp-deadline', message: [{ type: 'text', text: 'Wait for the tool.' }] })) events.push(event)
    })()
    return { core, requests, events, done, executions: () => executions }
  }

  it('enforces Host binding revocation, mandatory discovery metadata, explicit 120s timeout, and startup cancellation', async () => {
    let current = true
    const revoked = mockTransportFixture(undefined, { assertCurrent: () => { if (!current) throw new Error('mcp_asset_authority_changed') } })
    await revoked.client.connect()
    current = false
    await expect(revoked.client.request('tools/call', { name: 'write' })).rejects.toThrow('mcp_asset_authority_changed')
    expect(revoked.messages.filter(m => 'method' in m && m.method === 'tools/call')).toHaveLength(0)

    await expect(mockTransportFixture({}).client.connect(100)).rejects.toThrow()

    const long = mockTransportFixture()
    await long.client.connect()
    vi.useFakeTimers()
    let settled = false
    const pending = long.client.request('tools/call', { name: 'long' }, 120_000).finally(() => { settled = true })
    await vi.advanceTimersByTimeAsync(70_000)
    expect(settled).toBe(false)
    const fullResult = { content: [{ type: 'resource_link', uri: 'fixture://report', name: 'report' }], structuredContent: ['full', { value: 1 }], _meta: { vendor: { preserved: true } }, extensionField: 'kept' }
    long.reply('tools/call', fullResult)
    await expect(pending).resolves.toMatchObject(fullResult)

    const timeoutReq = long.client.request('tools/call', { name: 'write' }, 125).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(126)
    expect(await timeoutReq).toMatchObject({ message: 'tools/call timed out after 125ms' })
    expect(long.messages.some(m => 'method' in m && m.method === 'notifications/cancelled')).toBe(true)

    const startup = mockTransportFixture()
    let release!: () => void
    startup.transport.start = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    const controller = new AbortController()
    const starting = startup.client.connect(50, controller.signal).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(51)
    controller.abort()
    expect(await starting).toMatchObject({ message: 'MCP request aborted' })
    expect(startup.transport.close).toHaveBeenCalledOnce()
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(startup.messages).toEqual([])
  })

  it('caps stdio server/discover probe to 3s while preserving small budgets and full legacy initialize deadline', async () => {
    vi.useFakeTimers()
    const fast = mockTransportFixture(undefined, {}, 2_000)
    const fastPending = fast.client.connect(30_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(fast.messages.filter(m => 'method' in m).map(m => m.method)).toEqual(['server/discover'])
    await expect(fastPending).resolves.toMatchObject({ protocolVersion: '2026-07-28' })

    const small = mockTransportFixture(undefined, {}, 1_000)
    small.transport.send = vi.fn(async message => {
      small.messages.push(message)
      if ('id' in message && 'method' in message && message.method === 'initialize') {
        queueMicrotask(() => small.transport.onmessage?.(parseJSONRPCMessage({
          jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'small', version: '1' } },
        })))
      }
    })
    const smallPending = small.client.connect(500)
    await vi.advanceTimersByTimeAsync(501)
    await expect(smallPending).resolves.toMatchObject({ protocolVersion: '2024-11-05' })

    const silent = mockTransportFixture()
    silent.transport.send = vi.fn(async message => {
      silent.messages.push(message)
      if (!('id' in message) || !('method' in message) || message.method === 'server/discover') return
      setTimeout(() => silent.transport.onmessage?.(parseJSONRPCMessage({
        jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'old', version: '1' } },
      })), 20_000)
    })
    let settled = false
    const silentPending = silent.client.connect(30_000).finally(() => { settled = true })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(silent.messages.filter(m => 'method' in m).map(m => m.method)).toEqual(['server/discover', 'initialize'])
    await vi.advanceTimersByTimeAsync(19_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(silentPending).resolves.toMatchObject({ protocolVersion: '2024-11-05' })
    expect(silent.messages.filter(m => 'method' in m).map(m => m.method)).toEqual(['server/discover', 'initialize', 'notifications/initialized'])
  })

  it.each([{ timeout: undefined, replyAt: 50_000 }, { timeout: 600_000, replyAt: 450_000 }])('honors HarnessCore MCP deadline $timeout', async ({ timeout, replyAt }) => {
    vi.useFakeTimers()
    const fx = await createStdioFixture()
    const run = runCoreMcpCall(fx, timeout)
    await fx.requested
    await vi.advanceTimersByTimeAsync(replyAt)
    expect(run.requests).toHaveLength(1)
    fx.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: fx.requestId(), result: { resultType: 'complete', content: [], ok: true } }) + '\n')
    await run.done
    expect(run.events.at(-1)?.type).toBe('turn_completed')
    expect(run.requests[1]?.messages.find(m => m.role === 'tool')?.toolResult?.status).toBe('completed')
    expect(run.executions()).toBe(1)
    await fx.client.close()
  })

  it.each([undefined, 500])('returns expired MCP deadline (%s) as indeterminate without replay, and honors Core cancelTurn', async timeout => {
    vi.useFakeTimers()
    const fx = await createStdioFixture()
    const run = runCoreMcpCall(fx, timeout)
    await fx.requested
    const duration = timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC
    await vi.advanceTimersByTimeAsync(duration - 1)
    expect(run.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2)
    await run.done
    expect(run.requests[1]?.messages.find(m => m.role === 'tool')?.toolResult?.status).toBe('indeterminate')
    expect(run.events.find(e => e.type === 'tool_result')).toMatchObject({ result: { status: 'indeterminate', retryable: false } })
    expect(run.executions()).toBe(1)
    await fx.client.close()

    if (timeout === 500) {
      const cancelFx = await createStdioFixture()
      const cancelRun = runCoreMcpCall(cancelFx, 300_000)
      await cancelFx.requested
      await vi.advanceTimersByTimeAsync(180_000)
      expect(cancelRun.core.cancelTurn('mcp-deadline')).toBe(true)
      await cancelRun.done
      expect(cancelRun.events.at(-1)?.type).toBe('turn_cancelled')
      expect(cancelRun.requests).toHaveLength(1)
      await cancelFx.client.close()
    }
  })

  it('delivers private Host results without retaining secrets in diagnostics, including late cancelled replies', async () => {
    const onStdout = vi.fn(), onStderr = vi.fn()
    const { client, stdout, stderr, requestId } = await createStdioFixture({ onStdout, onStderr })
    stderr.write(Buffer.alloc(1024 * 1024 + 1, 0x78))
    expect(client.stderr).toContain('stderr truncated')
    onStdout.mockClear(); onStderr.mockClear()
    const pending = client.request<{ value: string }>('hbs/private', {}, 5_000, undefined, { privateDiagnostics: true })
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId(), result: { resultType: 'complete', value: 'SYNTHETIC_PRIVATE' } }) + '\n')
    expect(await pending).toMatchObject({ value: 'SYNTHETIC_PRIVATE' })
    const signal = new AbortController(), cancelled = client.request('hbs/private', {}, 5_000, signal.signal, { privateDiagnostics: true }), id = requestId()
    signal.abort(); await expect(cancelled).rejects.toThrow('MCP request aborted')
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', value: 'SYNTHETIC_LATE_PRIVATE' } }) + '\n')
    stderr.write('SYNTHETIC_PRIVATE\n')
    expect(client.stdout).toBe(''); expect(client.stderr).toBe(''); expect(onStdout).not.toHaveBeenCalled(); expect(onStderr).not.toHaveBeenCalled()
    const publicFailure = client.request('tools/call', { name: 'public-tool' }, 5_000)
    const checked = expect(publicFailure).rejects.toThrow('Safe public failure')
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId(), error: { code: -32602, message: 'Safe public failure' } }) + '\n')
    await checked
    expect(client.stdout).not.toContain('SYNTHETIC'); expect(client.stderr).not.toContain('SYNTHETIC')
    await client.close()
  })

  it('streams large JSONL stdout/stderr, bounds Unicode stderr tails, discards oversized stdout frames, and cleans up pipes', async () => {
    const { client, stdout, kill, requestId } = await createStdioFixture()
    const pendingAgg = client.request<{ ok: boolean }>('tools/call', { name: 'probe' }, 5_000)
    const notification = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { data: 'x'.repeat(8_192) } })}\n`
    stdout.write(Buffer.from(`${notification.repeat(1_025)}${JSON.stringify({ jsonrpc: '2.0', id: requestId(), result: { resultType: 'complete', content: [], ok: true } })}\n`))
    await expect(pendingAgg).resolves.toMatchObject({ ok: true })

    const bigText = 'x'.repeat(9 * 1024 * 1024)
    const pendingBig = client.request<{ content: Array<{ text: string }> }>('tools/call', { name: 'probe' })
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId(), result: { resultType: 'complete', content: [{ type: 'text', text: bigText }] } }) + '\n')
    expect((await pendingBig).content[0]!.text).toBe(bigText)

    const pendingOver = client.request('tools/call', { name: 'probe' }, 5_000)
    stdout.write(`{"jsonrpc":"2.0","id":${JSON.stringify(requestId())},"result":{"resultType":"complete","content":[{"type":"text","text":"`)
    stdout.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE, 0x78))
    stdout.write('"}]}}\n')
    await expect(pendingOver).rejects.toThrow('mcp_stdio_protocol_limit_exceeded')
    const afterOver = client.request('tools/call', { name: 'another' }, 5_000)
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId(), result: { resultType: 'complete', content: [], ok: true } }) + '\n')
    await expect(afterOver).resolves.toMatchObject({ ok: true })
    expect(kill).not.toHaveBeenCalled()
    await client.close()

    for (const fragmented of [false, true]) {
      const failures: Error[] = [], lines: string[] = []
      const fx = await createStdioFixture({ onProtocolFailure: e => failures.push(e), onStderr: l => lines.push(l) })
      const req = fx.client.request('tools/call', { name: 'probe' }, 5_000)
      const log = Buffer.from('start-sentinel ' + '界😀'.repeat(180_000) + ' latest-sentinel\n')
      const chunkSize = fragmented ? 997 : log.length
      for (let offset = 0; offset < log.length; offset += chunkSize) fx.stderr.write(log.subarray(offset, offset + chunkSize))
      fx.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: fx.requestId(), result: { resultType: 'complete', content: [], ok: true } }) + '\n')
      await expect(req).resolves.toMatchObject({ ok: true })
      expect(fx.client.stderr).toContain('latest-sentinel')
      expect(fx.client.stderr).toContain('stderr truncated')
      expect(fx.client.stderr).not.toContain('start-sentinel')
      expect(fx.client.stderr).not.toContain('\uFFFD')
      expect(Buffer.byteLength(fx.client.stderr.split('\n[stderr truncated:')[0]!, 'utf8')).toBeLessThanOrEqual(1024 * 1024)
      expect(lines).toHaveLength(1)
      expect(failures).toEqual([])
      expect(fx.kill).not.toHaveBeenCalled()
      await fx.client.close()
    }

    const lines: string[] = []
    const flushFx = await createStdioFixture({ onStderr: l => lines.push(l) })
    flushFx.stderr.write(Buffer.from(`${'x'.repeat(1_023)}\n`.repeat(300)))
    for (let index = 0; index < 10; index++) flushFx.stderr.write(`line-${index}:` + 'x'.repeat(150_000) + '\n')
    flushFx.stderr.write('unfinished ending')
    expect(flushFx.client.stderr).not.toContain('line-0:')
    expect(flushFx.client.stderr).toContain('unfinished ending')
    await flushFx.client.close()
    expect(lines.at(-1)).toBe('unfinished ending')
    expect(() => flushFx.stdin.emit('error', new Error('late broken pipe'))).not.toThrow()
    flushFx.stdout.write(Buffer.from('output during graceful shutdown\n'))
    expect(flushFx.stdout.readableLength).toBe(0)
    flushFx.events.emit('close')
    expect(flushFx.stdout.listenerCount('data')).toBe(0)
    expect(flushFx.stdin.listenerCount('error')).toBe(0)
  })

  it('rejects Content-Length framing, logs pre-handshake stdout banners, and kills on post-handshake invalid frames', async () => {
    await expect(createStdioFixture({}, 'content-length')).rejects.toThrow('mcp_stdio_invalid_message')

    for (const frame of ['[dotenv@17.0.0] injecting env\n', 'not-json\n', '{"not":"json-rpc"}\n']) {
      const failures: Error[] = []
      const fx = await createStdioFixture({ onProtocolFailure: e => failures.push(e) }, 'jsonl', frame)
      expect(fx.client.isClosed).toBe(false)
      expect(fx.kill).not.toHaveBeenCalled()
      expect(fx.client.stderr).toContain(`[stdout] ${frame.trim()}`)
      expect(failures).toEqual([])
      const next = fx.client.request('tools/call', { name: 'probe' }, 5_000)
      fx.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: fx.requestId(), result: { resultType: 'complete', content: [], ok: true } }) + '\n')
      await expect(next).resolves.toMatchObject({ ok: true })
      await fx.client.close()
    }

    for (const frame of ['not-json\n', '{"not":"json-rpc"}\n']) {
      const failures: Error[] = []
      const fx = await createStdioFixture({ onProtocolFailure: e => failures.push(e) })
      fx.stdout.write(frame)
      expect(fx.client.isClosed).toBe(true)
      expect(fx.kill).toHaveBeenCalledTimes(1)
      expect(failures.map(e => e.message)).toEqual(['mcp_stdio_invalid_message'])
    }
  })
})

describe('MCP catalog discovery, persistence, pagination edge cases, and payload boundaries', () => {
  type ListClient = Parameters<typeof requestOptionalList>[0]
  const tool = (index: number) => ({ name: `tool-${index}`, description: `Tool ${index}`, inputSchema: { type: 'object', properties: {} } })
  const listClient = (impl: (method: string, params: Record<string, unknown> | undefined, timeoutMs: number, signal: AbortSignal) => Promise<unknown>) => {
    const request = vi.fn(impl)
    return { client: { request } as unknown as ListClient, request }
  }
  async function listTools(client: ListClient, timeoutMs?: number) {
    const errors: string[] = []
    const items = await requestOptionalList(client, 'tools/list', 'tools', errors, timeoutMs)
    return { items, errors }
  }

  afterEach(() => { vi.useRealTimers() })

  it.each([false, true])('keeps real SDK 103-page catalog results callable after persistence, partial=%s', async partial => {
    const catalogAsset: McpServerAsset = {
      id: 'catalog-fixture', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Catalog fixture',
      source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://mcp.example.test/rpc',
    }
    const cursors = Array.from({ length: 102 }, (_, index) => `${index}:` + ' opaque cursor '.repeat(5_000))
    const calls: Record<string, unknown>[] = []
    const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>
      calls.push(request)
      const params = request.params as Record<string, unknown> | undefined
      let result: Record<string, unknown>
      if (request.method === 'server/discover') result = { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'catalog-fixture', version: '1' } }
      else if (request.method === 'tools/list') {
        const page = params?.cursor === undefined ? 0 : cursors.indexOf(String(params.cursor)) + 1
        if (partial && page === 2) return Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'Later page unavailable' } })
        const tools: unknown[] = Array.from({ length: 21 }, (_, index) => ({
          name: `catalog_${page * 21 + index}`, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true },
        }))
        if (partial && page === 0) tools.splice(1, 0, { name: 'invalid', inputSchema: [] })
        result = { tools, ttlMs: 0, cacheScope: 'private', ...(page < 102 ? { nextCursor: cursors[page] } : {}) }
      } else if (request.method === 'tools/call') result = { content: [{ type: 'text', text: `Executed ${String(params?.name)}` }] }
      else return new Response(null, { status: 202 })
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', ...result } })
    })

    const inspection = await inspectMcpServer(catalogAsset, { discoverResources: false, discoverPrompts: false, fetchPort })
    const expectedCount = partial ? 42 : 103 * 21
    expect(inspection, JSON.stringify(inspection.errors)).toMatchObject({ ok: !partial, status: partial ? 'capability_failed' : 'ok' })
    expect(inspection.tools).toHaveLength(expectedCount)
    if (partial) {
      expect(inspection.errors).toEqual(expect.arrayContaining(['tools/list incomplete: invalid item 2 on page 1', expect.stringContaining('Later page unavailable')]))
    } else expect(inspection.errors).toEqual([])

    const stored = JSON.parse(JSON.stringify({
      checkedAt: inspection.startedAt, ok: inspection.ok, status: inspection.status, durationMs: inspection.durationMs,
      protocolVersion: inspection.protocolVersion, discoveredTools: inspection.tools, discoveredResources: [], discoveredPrompts: [], errors: inspection.errors,
    }))
    const normalized = normalizeMcpInspectionMetadata(stored)!
    const liveCapabilities = projectEnvironmentMcpRuntimeCapabilities({ asset: catalogAsset, manifestPath: 'installed/catalog.json', inspection: normalized })
    const profile = { ...normalizeAgentProfiles(undefined)[0]!, mcpRefs: [{ kind: 'mcp-server' as const, id: catalogAsset.id }] }
    const capabilities = projectRuntimeCapabilities(resolveAgentAssetAssembly(profile, {
      roots: { profileRoot: 'installed', workspaceRoot: null }, errors: [],
      assets: [{ scope: 'profile', kind: 'mcp-server', manifestPath: 'installed/catalog.json', asset: { ...catalogAsset, metadata: { mcpInspection: stored } } }],
    })).filter(c => c.kind === 'mcp.tool')
    expect(capabilities).toHaveLength(expectedCount)
    expect(capabilities.some(c => c.name === 'invalid')).toBe(false)
    expect(capabilities.map(c => c.name)).toEqual(liveCapabilities.map(c => c.name))
    const selected = capabilities.at(-1)!
    assertObjectJsonSchema(selected.inputSchema)
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      compactor: null,
      tools: [
        { name: 'inspect_catalog', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [{ type: 'text', text: JSON.stringify(inspection) }] }) },
        { name: selected.name, inputSchema: selected.inputSchema, execute: async () => {
          const called = await callMcpTool(catalogAsset, selected.name, {}, { fetchPort })
          expect(called.ok).toBe(true)
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(called.content) }] }
        } },
      ],
      model: { async *stream(request) {
        requests.push(request)
        if (requests.length < 3) {
          if (requests.length === 2) {
            const obs = request.messages.find(m => m.toolResult?.toolName === 'inspect_catalog')!
            const visible = JSON.parse(obs.content.filter(p => p.type === 'text').map(p => p.text).join(''))
            expect(visible.errors).toEqual(inspection.errors)
            expect(visible.tools).toHaveLength(expectedCount)
          }
          yield { type: 'tool_call', call: { id: `catalog-call-${requests.length}`, name: requests.length === 1 ? 'inspect_catalog' : selected.name, arguments: {}, argumentsJson: '{}' } }
        } else {
          expect(JSON.stringify(request.messages)).toContain(`Executed ${selected.name}`)
          yield { type: 'text_delta', delta: 'The verified catalog tool completed.' }
        }
        yield { type: 'done' }
      } },
    })
    const events = []
    for await (const event of core.runTurn({ sessionId: `catalog-${partial}`, message: [{ type: 'text', text: 'Inspect and call.' }] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(3)
    expect(calls.filter(c => c.method === 'tools/call')).toHaveLength(1)
  })

  it('stops repeated cursors, rejects fatal authority/auth errors, honors per-page timeout budgets, and cancels stalled lists', async () => {
    let idx = 0
    const repeated = listClient(async () => ({ tools: [tool(idx++)], nextCursor: 'repeat' }))
    expect(await listTools(repeated.client)).toEqual({
      items: [tool(0), tool(1)],
      errors: ['tools/list incomplete at page 2: tools/list returned a repeated pagination cursor'],
    })

    for (const message of ['mcp_asset_authority_changed', 'mcp_session_authority_changed', 'MCP request aborted', 'mcp_remote_http_403']) {
      const fatal = listClient(async (_m, params) => {
        if (params) throw new Error(message)
        return { tools: [tool(0)], nextCursor: 'next' }
      })
      await expect(listTools(fatal.client)).rejects.toThrow(message)
    }

    const timedOut = listClient(async (_m, params) => {
      if (params) throw new Error('tools/list timed out after 60000ms')
      return { tools: [tool(0)], nextCursor: 'next' }
    })
    expect(await listTools(timedOut.client)).toEqual({ items: [tool(0)], errors: ['tools/list incomplete at page 2: tools/list timed out after 60000ms'] })

    const controller = new AbortController(), reason = new Error('The user cancelled catalog discovery.')
    const stalled = listClient(async () => await new Promise(() => {}))
    const errors: string[] = []
    const cancelled = requestOptionalList(stalled.client, 'tools/list', 'tools', errors, 90_000, controller.signal)
    const assertion = expect(cancelled).rejects.toBe(reason)
    controller.abort(reason)
    await assertion
    expect(errors).toEqual([])
    expect(stalled.request.mock.calls[0]?.[3]).toBe(controller.signal)

    vi.useFakeTimers()
    for (const timeoutMs of [5_000, 90_000]) {
      const budgeted = listClient(async (_m, params) => {
        await new Promise(resolve => setTimeout(resolve, timeoutMs * 0.75))
        return params ? { tools: [tool(1)] } : { tools: [tool(0)], nextCursor: 'next' }
      })
      const pending = listTools(budgeted.client, timeoutMs)
      await vi.advanceTimersByTimeAsync(timeoutMs * 1.5)
      expect(await pending).toEqual({ items: [tool(0), tool(1)], errors: [] })
      expect(budgeted.request.mock.calls.map(c => c[2])).toEqual([timeoutMs, timeoutMs])
    }
  })

  it('preserves large schemas, server metadata, instructions, resource blobs, and unrestricted argv without NUL bytes', () => {
    const item = { name: `tool-${'n'.repeat(600)}`, description: 'd'.repeat(5_000), inputSchema: { type: 'object', description: 's'.repeat(600 * 1024), properties: { value: { type: 'string' } } } }
    expect(normalizeDiscoveredItems({ tools: [item] }, 'tools')).toEqual([item])
    expect(normalizeServerInfo({ serverInfo: { name: 'n'.repeat(600), version: 'v'.repeat(256) } })).toEqual({ name: 'n'.repeat(600), version: 'v'.repeat(256) })
    expect(normalizeProtocolVersion({ protocolVersion: 'p'.repeat(256) })).toBe('p'.repeat(256))

    const instructions = '{"resource":"docs://guide"}\n' + '指示'.repeat(40_000)
    expect(normalizeServerInstructions({ instructions })).toBe(instructions)
    expect(normalizeServerInstructions({ instructions })).not.toBe(JSON.stringify(instructions))

    const largeResult = { content: [{ type: 'text', text: 'x'.repeat(600 * 1024) }], isError: false }
    expect(normalizeMcpToolCallResult(largeResult)).toBe(largeResult)
    const blob = 'AP+QAA=='
    const blobResult = {
      content: [{ type: 'resource', resource: { uri: 'memory://image', mimeType: 'image/png', blob } }],
      structuredContent: { image: { mimeType: 'image/png', data: blob }, facts: [{ id: 1, available: true }] },
      isError: false,
    }
    const normalized = normalizeMcpToolCallResult(blobResult)
    expect(normalized).toBe(blobResult)
    expect((normalized.structuredContent as typeof blobResult.structuredContent).image.data).toBe(blob)

    const argv = [...Array.from({ length: 300 }, () => 'x'.repeat(1_024)), 'y'.repeat(32_768)]
    expect(normalizeMcpProcessArgv(argv)).toBe(argv)
    expect(() => normalizeMcpProcessArgv(['valid', 'bad\0argument'])).toThrow('mcp_process_definition_invalid')
  })
})
