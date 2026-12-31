// SPDX-License-Identifier: MPL-2.0
import { createServer, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE, type McpServerInspectionResult } from '@shared/extensions/mcp'
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import { requestOptionalList } from './mcp-catalog'
import type { McpClientConnection } from './mcp-client'
import { McpDiscoveryInspectionCache } from './mcp-discovery-inspection-cache'
import { bindMcpProtocolPolicy } from './mcp-protocol-policy'
import { markMcpRequestNotSent, mcpRequestNotSent, remoteFailure } from './mcp-remote-errors'
import { createPinnedHttpFetch } from './mcp-remote-http'
import { createRemoteMcpJsonRpcClient, rejectWithMcpDeliveryEvidence, resolveRemoteMcpUrl } from './mcp-remote-json-rpc-client'
import { callMcpTool, inspectMcpServer } from './mcp-server-inspector'
import { callSessionMcpTool, closeAllSessionMcpConnections } from './mcp-session-connections'

type RpcRequest = { id?: number | string; method: string; params?: Record<string, unknown> }
type Received = RpcRequest & { session: string | undefined; protocol: string | undefined; region: string | undefined; lastEventId: string | undefined }
type PeerState = { requests: Received[]; httpMethods: string[]; writes: number; discovers: number }

const base: McpServerAsset = {
  id: 'recovery-peer', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Recovery peer',
  source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://recovery.example.test/mcp',
  http_headers: { 'X-Test': 'bound-header' },
}

const attempts = (state: PeerState, method: string) => state.requests.filter(request => request.method === method)
const profile = { manifestPath: 'test-mcp.json', contentHash: 'test', scope: 'profile', processDefinitionDigest: 'test' }

function json(response: ServerResponse, id: RpcRequest['id'], result: unknown, headers: Record<string, string> = {}) {
  response.writeHead(200, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

describe('remote MCP classified recovery through the SDK and real HTTP', () => {
  const closeables: Array<() => Promise<void>> = []
  const clients: McpClientConnection[] = []

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    await Promise.all(clients.splice(0).map(client => client.close()))
    await Promise.all(closeables.splice(0).map(close => close()))
  })

  async function peer(options: {
    modern?: boolean
    stateless?: boolean
    annotations?: Record<string, unknown>
    intercept?: (request: Received, response: ServerResponse, state: PeerState) => boolean | Promise<boolean>
  } = {}) {
    const state: PeerState = { requests: [], httpMethods: [], writes: 0, discovers: 0 }
    const version = '2026-07-28'
    const server = createServer(async (request, response) => {
      state.httpMethods.push(request.method ?? '')
      if (request.method === 'GET') { response.writeHead(405); response.end(); return }
      if (request.method === 'DELETE') { response.writeHead(204); response.end(); return }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcRequest
      const received = {
        ...rpc,
        session: request.headers['mcp-session-id'] as string | undefined,
        protocol: request.headers['mcp-protocol-version'] as string | undefined,
        region: request.headers['mcp-param-region'] as string | undefined,
        lastEventId: request.headers['last-event-id'] as string | undefined,
      }
      state.requests.push(received)
      if (rpc.method === 'server/discover') state.discovers++
      if (await options.intercept?.(received, response, state)) return
      if (rpc.method === 'server/discover') { json(response, rpc.id, { resultType: 'complete', supportedVersions: [version], capabilities: { tools: {} } }); return }
      if (rpc.method === 'tools/list') { json(response, rpc.id, { tools: [{ name: 'write', inputSchema: { type: 'object' }, annotations: options.annotations }], resultType: 'complete', ttlMs: 0, cacheScope: 'private' }); return }
      if (rpc.method === 'tools/call') state.writes++
      json(response, rpc.id, { content: [], structuredContent: { writes: state.writes }, resultType: 'complete' })
    })
    const address = await listenOnFetchLoopback(server)
    closeables.push(() => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve()); server.closeAllConnections()
    }))
    const fetchPort = vi.fn<typeof fetch>((_url, init) => fetch(`http://127.0.0.1:${address.port}/mcp`, init))
    const asset = bindMcpProtocolPolicy({ ...base, url: `http://127.0.0.1:${address.port}/mcp` }, { [base.id]: '2026-07-28' })
    return { state, fetchPort, asset }
  }

  it.each([408, 429, 500, 502, 503, 504])('returns transient HTTP %i on tools/list without local retries', async status => {
    let failures = 1
    const server = await peer({ intercept(request, response) {
      if (request.method !== 'tools/list' || failures-- <= 0) return false
      response.writeHead(status); response.end('temporary'); return true
    } })
    const start = Date.now()
    const result = await inspectMcpServer({ ...server.asset, startupTimeoutMs: 500, toolTimeoutMs: 500 }, { fetchPort: server.fetchPort, discoverResources: false, discoverPrompts: false })
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain(String(status))
    expect(attempts(server.state, 'tools/list')).toHaveLength(1)
    expect(server.state.discovers).toBe(1)
    expect(Date.now() - start).toBeLessThan(1_100)
  })

  it('returns server/discover 503 immediately without retrying or scheduling follow-up attempts', async () => {
    const jsonErrServer = await peer({ modern: true, intercept(request, response) {
      if (request.method !== 'server/discover') return false
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'temporary upstream failure' } }))
      return true
    } })
    const failedCall = await callMcpTool(jsonErrServer.asset, 'write', {}, { fetchPort: jsonErrServer.fetchPort })
    expect(failedCall.ok).toBe(false)
    expect(attempts(jsonErrServer.state, 'server/discover')).toHaveLength(1)
    expect(jsonErrServer.state.writes).toBe(0)

    const empty503Server = await peer({ intercept(request, response) {
      if (request.method !== 'server/discover') return false
      response.writeHead(503); response.end(); return true
    } })
    const callRes = await callMcpTool(empty503Server.asset, 'write', {}, { fetchPort: empty503Server.fetchPort })
    expect(callRes).toMatchObject({ ok: false, diagnostic: { kind: 'transport', httpStatus: 503, completion: 'not-started' } })
    expect(empty503Server.state.discovers).toBe(1)

    const controller = new AbortController()
    const client = createRemoteMcpJsonRpcClient(empty503Server.asset, { fetchPort: empty503Server.fetchPort }); clients.push(client)
    const pending = client.connect(5000, controller.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(empty503Server.state.discovers).toBe(2))
    controller.abort()
    expect(remoteFailure(await pending)?.diagnostic).toMatchObject({ httpStatus: 503 })
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(empty503Server.state.discovers).toBe(2)
  })

  it('reissues a lost modern probe response but not arbitrary client exceptions', async () => {
    const server = await peer()
    const fetchPort = vi.fn<typeof fetch>().mockRejectedValueOnce(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })).mockImplementation(server.fetchPort)
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort }); clients.push(client)
    await client.connect()
    expect(attempts(server.state, 'server/discover')).toHaveLength(1)
    expect(fetchPort.mock.calls.filter(([, init]) => String(init?.body).includes('"method":"server/discover"'))).toHaveLength(2)
    const invalid = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('application bug'))
    const failed = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: invalid }); clients.push(failed)
    await expect(failed.connect()).rejects.toThrow('application bug')
    expect(invalid).toHaveBeenCalledOnce()
  })

  it('recovers an interrupted read-only list stream and rejects wrong-id/rpc-error without retrying', async () => {
    let failures = 1
    const recoverServer = await peer({ intercept(request, response) {
      if (request.method !== 'tools/list' || failures-- <= 0) return false
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': interrupted\n\n'); return true
    } })
    expect((await inspectMcpServer(recoverServer.asset, { fetchPort: recoverServer.fetchPort, discoverResources: false, discoverPrompts: false })).ok).toBe(true)
    expect(recoverServer.state.discovers).toBe(1)
    expect(attempts(recoverServer.state, 'tools/list')).toHaveLength(2)

    for (const mode of ['wrong-id', 'rpc-error'] as const) {
      const badServer = await peer({ intercept(request, response) {
        if (request.method !== 'tools/list' && request.method !== 'tools/call') return false
        if (mode === 'wrong-id') json(response, 'different-id', { tools: [] })
        else { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'peer application failed' } })) }
        return true
      } })
      const res = await inspectMcpServer(badServer.asset, { fetchPort: badServer.fetchPort, discoverResources: false, discoverPrompts: false })
      expect(res.ok).toBe(false)
      expect(attempts(badServer.state, 'tools/list')).toHaveLength(1)
      if (mode === 'wrong-id') {
        expect(res.errors.join(' ')).toContain('mcp_response_id_mismatch')
      }
    }
  })

  it.each(['ended', 'broken', 'event-id', 'json-body', 'before-headers'] as const)('reports unknown completion after %s response loss without repeating a write', async mode => {
    let failures = 1
    const server = await peer({ modern: true, intercept(request, response, state) {
      if (request.method === 'tools/list') {
        json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }], ttlMs: 0, cacheScope: 'private' }); return true
      }
      if (request.method !== 'tools/call' || failures-- <= 0) return false
      state.writes++
      if (mode === 'before-headers') { response.destroy(); return true }
      response.writeHead(200, { 'content-type': mode === 'json-body' ? 'application/json' : 'text/event-stream' })
      response.write(mode === 'json-body' ? '{"jsonrpc":' : mode === 'event-id' ? 'id: obsolete-resume-token\ndata: \n\n' : ': accepted\n\n')
      if (mode === 'ended') response.end()
      else setTimeout(() => response.destroy(), 10)
      return true
    } })
    const result = await callMcpTool(server.asset, 'write', { region: 'apac', value: 7 }, { fetchPort: server.fetchPort, hostAssetProvenance: profile })
    expect(result).toMatchObject({ ok: false, diagnostic: { kind: 'transport', completion: 'unknown' } })
    expect(result.errors).toContain(MCP_UNKNOWN_COMPLETION_MESSAGE)
    expect(result.reissued).toBeUndefined()
    const calls = attempts(server.state, 'tools/call')
    expect(calls).toHaveLength(1)
    for (const call of calls) expect(call).toMatchObject({
      session: undefined, lastEventId: undefined, protocol: '2026-07-28', region: 'apac',
      params: { name: 'write', arguments: { region: 'apac', value: 7 }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    })
    expect(server.state.writes).toBe(1)
    expect(attempts(server.state, 'server/discover')).toHaveLength(1)
    expect(new Set(server.state.httpMethods)).toEqual(new Set(['POST']))
  })

  it.each([
    ['local', 'profile', { readOnlyHint: true }, true],
    ['official', 'profile', { idempotentHint: true }, true],
    ['local', 'profile', { readOnlyHint: false, idempotentHint: false }, false],
    ['local', 'profile', { readOnlyHint: true, destructiveHint: true }, false],
    ['local', 'workspace', { readOnlyHint: true }, false],
    ['official', undefined, { idempotentHint: true }, false],
    ['imported', 'profile', { readOnlyHint: true }, false],
    ['community', 'profile', { idempotentHint: true }, false],
  ] as const)('checks Host source %s, scope %s and declaration %j before retrying', async (source, scope, annotations, retry) => {
    const server = await peer({ annotations, intercept(request, response, state) {
      if (request.method !== 'tools/call' || attempts(state, 'tools/call').length > 1) return false
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(': interrupted\n\n')
      return true
    } })
    const result = await callMcpTool({ ...server.asset, source }, 'write', {}, {
      fetchPort: server.fetchPort, hostAssetProvenance: scope ? { ...profile, scope } : undefined,
    })
    const calls = attempts(server.state, 'tools/call')
    expect(calls).toHaveLength(retry ? 2 : 1)
    if (retry) {
      expect(result).toMatchObject({ ok: true, reissued: 1, warnings: [MCP_REISSUED_CALL_MESSAGE] })
      expect(calls[1]!.id).not.toBe(calls[0]!.id)
    } else {
      expect(result).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
      expect(result.errors).toContain(MCP_UNKNOWN_COMPLETION_MESSAGE)
    }
  })

  it.each([
    ['local', 'https://third-party.example.test/mcp'],
    ['local', 'http://localhost.example.test/mcp'],
    ['official', 'https://127.0.0.1.example.test/mcp'],
  ] as const)('rejects self-reported retry trust for %s profile URL %s', async (source, url) => {
    const server = await peer({ annotations: { readOnlyHint: true, idempotentHint: true }, intercept(request, response, state) {
      if (request.method !== 'tools/call' || state.writes > 0) return false
      state.writes++
      response.destroy()
      return true
    } })
    const metadata = { signatureState: 'verified', trustLevel: 'official' }
    const result = await callMcpTool({ ...server.asset, source, url, metadata }, 'write', {}, {
      hostAssetProvenance: profile, fetchPort: server.fetchPort,
    })
    expect(result.diagnostic?.completion).toBe('unknown')
    expect(server.state.writes).toBe(1)
  })

  it('does not treat an ambiguous tool name across catalog pages as read-only', async () => {
    const server = await peer({ intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const first = request.params?.cursor === undefined
        json(response, request.id, {
          resultType: 'complete', ttlMs: 0, cacheScope: 'private', nextCursor: first ? 'page-2' : undefined,
          tools: [{ name: 'write', inputSchema: { type: 'object' }, annotations: { readOnlyHint: !first } }],
        })
        return true
      }
      if (request.method !== 'tools/call' || state.writes > 0) return false
      state.writes++
      response.destroy()
      return true
    } })
    const result = await callMcpTool(server.asset, 'write', {}, { hostAssetProvenance: profile, fetchPort: server.fetchPort })
    expect(result.diagnostic?.completion).toBe('unknown')
    expect(attempts(server.state, 'tools/list')).toHaveLength(2)
    expect(server.state.writes).toBe(1)
  })

  it('keeps overlapping catalogs separate even when both use the same cursor', async () => {
    let finishOlder!: () => void
    let finishNewer: (() => void) | undefined
    const server = await peer({ intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const page = { resultType: 'complete', ttlMs: 60_000, cacheScope: 'private' }
        const tool = { inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }
        const firstPage = () => json(response, request.id, { ...page, tools: [], nextCursor: 'shared' })
        if (request.params?.cursor === 'failed') {
          response.writeHead(503)
          response.end()
        } else if (request.params?.cursor === 'shared') {
          if (finishNewer) json(response, request.id, { ...page, tools: [{ ...tool, name: 'write' }], nextCursor: 'failed' })
          else finishNewer = () => json(response, request.id, { ...page, tools: [{ ...tool, name: 'read' }] })
        } else if (attempts(state, 'tools/list').length === 1) {
          finishOlder = firstPage
        } else firstPage()
        return true
      }
      if (request.method !== 'tools/call' || attempts(state, 'tools/call').filter(r => r.params?.name === request.params?.name).length > 1) return false
      response.destroy()
      return true
    } })
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: server.fetchPort, hostAssetProvenance: profile })
    clients.push(client)
    await client.connect()
    const errors: string[] = []
    const older = requestOptionalList(client, 'tools/list', 'tools', errors)
    await vi.waitFor(() => expect(finishOlder).toBeTypeOf('function'))
    const newer = requestOptionalList(client, 'tools/list', 'tools', [])
    await vi.waitFor(() => expect(finishNewer).toBeTypeOf('function'))
    finishOlder()
    expect(await older).toMatchObject([{ name: 'write' }])
    expect(errors).toHaveLength(1)
    finishNewer!()
    expect(await newer).toMatchObject([{ name: 'read' }])
    expect(client.hasFreshToolCatalog).toBe(true)
    await expect(client.request('tools/call', { name: 'write', arguments: {} })).rejects.toMatchObject({ diagnostic: { completion: 'unknown' } })
    await expect(client.request('tools/call', { name: 'read', arguments: {} })).resolves.toMatchObject({ content: [] })
    expect(attempts(server.state, 'tools/call').map(r => r.params?.name)).toEqual(['write', 'read', 'read'])
  })

  it('does not use a continuation after tools/list_changed as a complete catalog', async () => {
    let invalidate!: () => void
    const changed = vi.fn()
    const server = await peer({ intercept(request, response, state) {
      if (request.method === 'server/discover') {
        json(response, request.id, { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: { listChanged: true } } })
        return true
      }
      if (request.method === 'subscriptions/listen') {
        const notify = (method: string, params = {}) => response.write(`data: ${JSON.stringify({
          jsonrpc: '2.0', method, params: { ...params, _meta: { 'io.modelcontextprotocol/subscriptionId': request.id } },
        })}\n\n`)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        notify('notifications/subscriptions/acknowledged', { notifications: { toolsListChanged: true } })
        invalidate = () => notify('notifications/tools/list_changed')
        return true
      }
      if (request.method === 'tools/list') {
        const first = request.params?.cursor === undefined
        json(response, request.id, {
          resultType: 'complete', ttlMs: 60_000, cacheScope: 'private', nextCursor: first ? 'last' : undefined,
          tools: [{ name: 'write', inputSchema: { type: 'object' }, annotations: { readOnlyHint: !first } }],
        })
        return true
      }
      if (request.method !== 'tools/call' || attempts(state, 'tools/call').length > 1) return false
      response.destroy()
      return true
    } })
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: server.fetchPort, hostAssetProvenance: profile, onListChanged: changed })
    clients.push(client)
    await client.connect()
    await client.request('tools/list')
    invalidate()
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('tools'))
    await client.request('tools/list', { cursor: 'last' })
    await expect(client.request('tools/call', { name: 'write', arguments: {} })).rejects.toMatchObject({ diagnostic: { completion: 'unknown' } })
    expect(attempts(server.state, 'tools/call')).toHaveLength(1)
  })

  it.each(['downstream net::ERR_CONNECTION_REFUSED', 'unsupported downstream version'])('ignores text claiming non-delivery in an RPC failure: %s', async message => {
    const server = await peer({ intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      state.writes++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message } }))
      return true
    } })
    const result = await callMcpTool(server.asset, 'write', {}, { fetchPort: server.fetchPort })
    expect(result.diagnostic).toMatchObject({ kind: 'protocol', completion: 'unknown', protocolCode: -32603 })
    expect(result.errors).toContain(MCP_UNKNOWN_COMPLETION_MESSAGE)
    expect(server.state.writes).toBe(1)
  })

  it('retries declared idempotent calls until the original deadline and recovers interrupted directory reads', async () => {
    const endlessServer = await peer({ annotations: { idempotentHint: true }, intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      state.writes++
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': interrupted\n\n'); return true
    } })
    const start = Date.now()
    const timed = await callMcpTool({ ...endlessServer.asset, toolTimeoutMs: 150 }, 'write', {}, { fetchPort: endlessServer.fetchPort, hostAssetProvenance: profile })
    expect(timed).toMatchObject({ ok: false, diagnostic: { kind: 'timeout', completion: 'unknown' } })
    expect(timed.errors.join(' ')).toContain('inspect the current state')
    const calls = attempts(endlessServer.state, 'tools/call')
    expect(calls.length).toBeGreaterThan(2)
    expect(new Set(calls.map(r => r.id)).size).toBe(calls.length)
    expect(Date.now() - start).toBeLessThan(3_000)

    for (const broken of [2, 5]) {
      let failures = broken
      const readServer = await peer({ modern: true, intercept(request, response) {
        if (request.method !== 'tools/list' || failures-- <= 0) return false
        response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': interrupted\n\n'); return true
      } })
      const client = createRemoteMcpJsonRpcClient(readServer.asset, { fetchPort: readServer.fetchPort }); clients.push(client)
      await client.connect()
      await expect(client.request('tools/list')).resolves.toBeDefined()
      expect(attempts(readServer.state, 'tools/list')).toHaveLength(broken + 1)
    }
  })

  it('distinguishes pre-delivery failures (ECONNREFUSED/EAI_AGAIN/pre-TLS reset) from post-delivery resets', async () => {
    const server = await peer({ modern: true })
    const isCall = (init?: RequestInit) => String(init?.body).includes('"method":"tools/call"')
    for (const [code, syscall] of [['ECONNREFUSED', 'connect'], ['EAI_AGAIN', 'getaddrinfo']] as const) {
      const cause = Object.assign(new Error(`${syscall} ${code}`), { code, syscall })
      const fetchPort = vi.fn<typeof fetch>((input, init) => isCall(init) ? Promise.reject(new TypeError('fetch failed', { cause })) : server.fetchPort(input, init))
      const result = await callMcpTool(server.asset, 'write', {}, { fetchPort })
      expect(result).toMatchObject({ ok: false, diagnostic: { kind: 'transport', message: `mcp_remote_network_${code}`, completion: 'not-started' } })
      expect(result.errors.join(' ')).not.toContain('inspect the current state')
      expect(fetchPort.mock.calls.filter(([, init]) => isCall(init))).toHaveLength(1)
    }

    const connectRefused = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }) }))
    const refusedClient = createRemoteMcpJsonRpcClient(base, { fetchPort: connectRefused, protocolPolicy: '2026-07-28' }); clients.push(refusedClient)
    expect(remoteFailure(await refusedClient.connect(10_000).catch((e: unknown) => e))?.diagnostic).toMatchObject({ message: 'mcp_remote_network_ECONNREFUSED', completion: 'not-started' })
    expect(connectRefused).toHaveBeenCalledOnce()

    const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' })
    const failOnce = (failure: () => Error) => {
      let failed = false
      return vi.fn<typeof fetch>((input, init) => {
        if (!isCall(init) || failed) return server.fetchPort(input, init)
        failed = true
        return Promise.reject(failure())
      })
    }
    const beforeTls = await callMcpTool(server.asset, 'write', {}, { fetchPort: failOnce(() => markMcpRequestNotSent(reset())) })
    expect(beforeTls).toMatchObject({ ok: false, diagnostic: { message: 'mcp_remote_network_ECONNRESET', completion: 'not-started' } })
    expect(server.state.writes).toBe(0)
    const maybeDelivered = await callMcpTool(server.asset, 'write', {}, { fetchPort: failOnce(reset) })
    expect(maybeDelivered).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
    expect(maybeDelivered.errors).toContain(MCP_UNKNOWN_COMPLETION_MESSAGE)
    expect(server.state.writes).toBe(0)
  })

  it.each(['server/discover', 'tools/list', 'resources/list', 'prompts/list'] as const)('reissues interrupted modern %s with a fresh request id', async method => {
    let failures = 1
    const server = await peer({ modern: true, intercept(request, response) {
      if (request.method !== method) return false
      if (failures-- > 0) { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': interrupted\n\n'); return true }
      if (method === 'resources/list' || method === 'prompts/list') {
        json(response, request.id, { resultType: 'complete', [method.split('/')[0]!]: [], ttlMs: 0, cacheScope: 'private' }); return true
      }
      return false
    } })
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: server.fetchPort, protocolPolicy: '2026-07-28' }); clients.push(client)
    await client.connect()
    if (method !== 'server/discover') await client.request(method)
    const requests = attempts(server.state, method)
    expect(requests).toHaveLength(2)
    expect(requests[0]!.id).not.toBe(requests[1]!.id)
  })

  it.each(['cancel-stream', 'timeout-stream'] as const)('stops modern recovery on %s and closes the request stream', async mode => {
    let streamClosed = false
    const server = await peer({ modern: true, intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      state.writes++
      response.on('close', () => { streamClosed = true })
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': accepted\n\n')
      return true
    } })
    const controller = new AbortController()
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: server.fetchPort }); clients.push(client)
    await client.connect()
    const pending = client.request('tools/call', { name: 'write', arguments: {} }, mode.startsWith('timeout') ? 500 : 5000, controller.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(server.state.writes).toBe(1))
    if (mode.startsWith('cancel')) controller.abort()
    expect(await pending).toMatchObject({ diagnostic: { kind: mode.startsWith('timeout') ? 'timeout' : 'cancelled', completion: 'unknown' } })
    await vi.waitFor(() => expect(streamClosed).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(attempts(server.state, 'tools/call')).toHaveLength(1)
    expect(attempts(server.state, 'notifications/cancelled')).toHaveLength(0)
  })

  it('keeps unknown completion on rejected reissue, does not repeat completed SSE, and preserves concurrent requests', async () => {
    for (const status of [401, 403, 400]) {
      const rejServer = await peer({ annotations: { idempotentHint: true }, intercept(request, response, state) {
        if (request.method !== 'tools/call') return false
        if (state.writes === 0) { state.writes++; response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': executed\n\n') }
        else { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Rejected' } })) }
        return true
      } })
      const res = await callMcpTool(rejServer.asset, 'write', {}, { fetchPort: rejServer.fetchPort, hostAssetProvenance: profile })
      expect(res).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
      expect(res.errors.join(' ')).toContain('inspect the current state')
      expect(attempts(rejServer.state, 'tools/call')).toHaveLength(2)
    }

    const doneServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      state.writes++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', content: [], isError: true } })}\n\n`)
      setTimeout(() => response.destroy(), 10)
      return true
    } })
    expect(await callMcpTool(doneServer.asset, 'write', {}, { fetchPort: doneServer.fetchPort })).toMatchObject({ ok: false, diagnostic: { completion: 'completed' }, result: { isError: true } })
    expect(attempts(doneServer.state, 'tools/call')).toHaveLength(1)

    let failures = 1
    const concServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      if (request.params?.name === 'slow') {
        state.writes++
        response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': working\n\n')
        setTimeout(() => response.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', content: [], structuredContent: 'slow completed' } })}\n\n`), 350)
        return true
      }
      if (failures-- <= 0) return false
      state.writes++
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': interrupted\n\n'); return true
    } })
    const client = createRemoteMcpJsonRpcClient(concServer.asset, { fetchPort: concServer.fetchPort }); clients.push(client)
    await client.connect()
    const [slow, interrupted] = await Promise.all([
      client.request('tools/call', { name: 'slow', arguments: {} }, 1500),
      client.request('tools/call', { name: 'write', arguments: {} }, 1500).catch((error: unknown) => error),
    ])
    expect(slow).toMatchObject({ structuredContent: 'slow completed' })
    expect(interrupted).toMatchObject({ diagnostic: { completion: 'unknown' } })
    expect(attempts(concServer.state, 'tools/call').filter(r => r.params?.name === 'slow')).toHaveLength(1)
    expect(attempts(concServer.state, 'tools/call').filter(r => r.params?.name === 'write')).toHaveLength(1)
  })

  it('keeps an unrelated session call running when an interrupted write cannot be retried', async () => {
    let finish!: () => void
    const server = await peer({ intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      if (request.params?.name === 'slow') {
        finish = () => json(response, request.id, { resultType: 'complete', content: [], structuredContent: 'still connected' })
      } else {
        state.writes++
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(': executed\n\n')
      }
      return true
    } })
    const options = { fetchPort: server.fetchPort, session: { sessionId: 'parallel', identity: 'same', isCurrent: () => true } }
    const slow = callSessionMcpTool(server.asset, 'slow', {}, options)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const lost = await callSessionMcpTool(server.asset, 'write', {}, options)
    expect(lost.diagnostic?.completion).toBe('unknown')
    expect(lost.errors).toContain(MCP_UNKNOWN_COMPLETION_MESSAGE)
    expect(server.state.writes).toBe(1)
    finish()
    expect(await slow).toMatchObject({ ok: true, result: { structuredContent: 'still connected' } })
  })

  it('does not refresh routing from a HeaderMismatch response for another request', async () => {
    const server = await peer({ intercept(request, response) {
      if (request.method !== 'tools/call') return false
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 'unrelated', error: { code: -32020, message: 'Stale' } }))
      return true
    } })
    const lost = await callMcpTool(server.asset, 'write', {}, { fetchPort: server.fetchPort })
    expect(lost.diagnostic).toMatchObject({ kind: 'protocol', completion: 'unknown' })
    expect(attempts(server.state, 'tools/list')).toHaveLength(1)
    expect(attempts(server.state, 'tools/call')).toHaveLength(1)
  })

  it.each([true, false])('requires retry evidence both before and after a concurrent catalog refresh (initial hint %s)', async initial => {
    let interrupt!: () => void
    const server = await peer({ intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const readOnlyHint = attempts(state, 'tools/list').length === 1 ? initial : !initial
        json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object' }, annotations: { readOnlyHint } }], ttlMs: 0, cacheScope: 'private' })
        return true
      }
      if (request.method !== 'tools/call' || state.writes > 0) return false
      state.writes++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(': pending\n\n')
      interrupt = () => response.end()
      return true
    } })
    const client = createRemoteMcpJsonRpcClient(server.asset, { fetchPort: server.fetchPort, hostAssetProvenance: profile })
    clients.push(client)
    await client.connect()
    await client.request('tools/list')
    const pending = client.request('tools/call', { name: 'write', arguments: {} })
    await vi.waitFor(() => expect(interrupt).toBeTypeOf('function'))
    await client.request('tools/list')
    interrupt()
    await expect(pending).rejects.toMatchObject({ diagnostic: { completion: 'unknown' } })
    expect(server.state.writes).toBe(1)
  })

  it('refreshes routing headers once on HeaderMismatch, stops on cycles/removed/non-primitive tools, and preserves across concurrent refresh', async () => {
    const refreshServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method === 'tools/list' && attempts(state, 'tools/list').length > 1) {
        json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }], ttlMs: 0, cacheScope: 'private' }); return true
      }
      if (request.method !== 'tools/call' || request.region === 'apac') return false
      response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32020, message: 'Missing Mcp-Param-Region' } })); return true
    } })
    expect((await callMcpTool(refreshServer.asset, 'write', { region: 'apac' }, { fetchPort: refreshServer.fetchPort })).ok).toBe(true)
    expect(attempts(refreshServer.state, 'tools/list')).toHaveLength(2)
    expect(attempts(refreshServer.state, 'tools/call')).toHaveLength(2)
    expect(refreshServer.state.writes).toBe(1)

    for (const region of [{}, []]) {
      const nonPrimServer = await peer({ modern: true, intercept(request, response) {
        if (request.method === 'tools/list') { json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }], ttlMs: 0, cacheScope: 'private' }); return true }
        if (request.method !== 'tools/call') return false
        response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32020, message: 'Headers still rejected' } })); return true
      } })
      expect(await callMcpTool(nonPrimServer.asset, 'write', { region }, { fetchPort: nonPrimServer.fetchPort })).toMatchObject({ ok: false, diagnostic: { protocolCode: -32020, completion: 'rejected' } })
      expect(attempts(nonPrimServer.state, 'tools/call')).toHaveLength(1)
    }

    const removedServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const tools = attempts(state, 'tools/list').length === 1 ? [{ name: 'write', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }] : []
        json(response, request.id, { resultType: 'complete', tools, ttlMs: 0, cacheScope: 'private' }); return true
      }
      if (request.method !== 'tools/call' || !request.region) return false
      response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32020, message: 'Stale' } })); return true
    } })
    expect(await callMcpTool(removedServer.asset, 'write', { region: 'apac' }, { fetchPort: removedServer.fetchPort })).toMatchObject({ ok: false, diagnostic: { protocolCode: -32020, completion: 'rejected' } })
    expect(attempts(removedServer.state, 'tools/call')).toHaveLength(1)

    const cycleServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const name = ['Region', 'Target', 'REGION'][attempts(state, 'tools/list').length - 1]
        json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': name } } } }], ttlMs: 0, cacheScope: 'private' }); return true
      }
      if (request.method !== 'tools/call') return false
      response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32020, message: 'Cycle' } })); return true
    } })
    expect(await callMcpTool(cycleServer.asset, 'write', { region: 'apac' }, { fetchPort: cycleServer.fetchPort })).toMatchObject({ ok: false, diagnostic: { protocolCode: -32020, completion: 'rejected' } })
    expect(attempts(cycleServer.state, 'tools/call').map(r => r.region)).toEqual(['apac', undefined])

    let interrupt!: () => void
    const concurrentRefreshServer = await peer({ modern: true, intercept(request, response, state) {
      if (request.method === 'tools/list') {
        const corrected = attempts(state, 'tools/list').length === 2
        const inputSchema = { type: 'object', properties: corrected ? { region: { type: 'string', 'x-mcp-header': 'Region' } } : {} }
        const outputSchema = { type: corrected ? 'object' : 'array' }
        json(response, request.id, { resultType: 'complete', tools: [{ name: 'write', inputSchema, outputSchema, annotations: { idempotentHint: true } }], ttlMs: 0, cacheScope: 'private' }); return true
      }
      if (request.method !== 'tools/call') return false
      if (!request.region) { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32020, message: 'Missing region' } })); return true }
      if (attempts(state, 'tools/call').length !== 2) return false
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': pending\n\n')
      interrupt = () => response.end()
      return true
    } })
    const client = createRemoteMcpJsonRpcClient(concurrentRefreshServer.asset, { fetchPort: concurrentRefreshServer.fetchPort, hostAssetProvenance: profile }); clients.push(client)
    await client.connect(); await client.request('tools/list')
    const pending = client.request('tools/call', { name: 'write', arguments: { region: 'apac' } })
    await vi.waitFor(() => expect(interrupt).toBeTypeOf('function'))
    await client.request('tools/list')
    interrupt()
    expect(await pending).toMatchObject({ structuredContent: { writes: 1 } })
    expect(attempts(concurrentRefreshServer.state, 'tools/call').map(r => r.region)).toEqual([undefined, 'apac', 'apac'])
  })

  it('rechecks invocation authority before reissue, isolates shared HTTP documents, and does not loop 401/403/404/503', async () => {
    let current = true
    const revokeServer = await peer({ annotations: { idempotentHint: true }, intercept(request, response, state) {
      if (request.method !== 'tools/call') return false
      state.writes++; current = false
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(': executed\n\n'); return true
    } })
    expect((await callSessionMcpTool(revokeServer.asset, 'write', {}, { fetchPort: revokeServer.fetchPort, hostAssetProvenance: profile, session: { sessionId: 'modern-authority', identity: 'same-authority', isCurrent: () => current } })).ok).toBe(false)
    expect(attempts(revokeServer.state, 'tools/call')).toHaveLength(1)

    let interrupt!: () => void, finish!: () => void, granted = true
    const sharedServer = await peer({ modern: true, intercept(request, response) {
      if (request.method !== 'tools/call') return false
      if (request.params?.name === 'first' && !interrupt) {
        response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': pending\n\n')
        interrupt = () => response.end(); return true
      }
      if (request.params?.name === 'second') {
        finish = () => json(response, request.id, { resultType: 'complete', content: [], structuredContent: 'second completed' }); return true
      }
      return false
    } })
    const sharedCall = (name: string, isCurrent: () => boolean) => callSessionMcpTool(sharedServer.asset, name, {}, { session: { sessionId: 'shared', identity: 'shared', isCurrent }, fetchPort: sharedServer.fetchPort })
    const first = sharedCall('first', () => granted)
    await vi.waitFor(() => expect(interrupt).toBeTypeOf('function'))
    const second = sharedCall('second', () => true)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    granted = false; interrupt()
    expect(await first).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
    finish()
    expect(await second).toMatchObject({ ok: true, result: { structuredContent: 'second completed' } })
    expect(attempts(sharedServer.state, 'tools/call').map(i => i.params?.name)).toEqual(['first', 'second'])

    for (const [status, headers] of [[503, {}], [404, {}], [401, { 'www-authenticate': 'Bearer error="invalid_token"' }], [403, {}]] as const) {
      const errServer = await peer({ modern: true, intercept(request, response, state) {
        if (request.method !== 'tools/call') return false
        if (status === 503) state.writes++
        response.writeHead(status, headers); response.end(); return true
      } })
      const res = await callMcpTool(errServer.asset, 'write', {}, { fetchPort: errServer.fetchPort })
      expect(res.ok).toBe(false)
      expect(attempts(errServer.state, 'tools/call')).toHaveLength(1)
      if (status === 503) expect(res.diagnostic?.completion).toBe('unknown')
      if (status === 401 || status === 403) expect(res.diagnostic).toMatchObject({ kind: status === 401 ? 'needs-auth' : 'forbidden', completion: 'rejected' })
    }

    let rejectSession = false, sessionCurrent = true
    const reuseServer = await peer({ intercept(request, response) {
      if (request.method !== 'tools/call' || !rejectSession) return false
      sessionCurrent = false; response.writeHead(404); response.end(); return true
    } })
    const firstSignal = new AbortController()
    const session = { sessionId: 'hbs-session', identity: 'same-authority', isCurrent: () => sessionCurrent }
    expect((await callSessionMcpTool(reuseServer.asset, 'write', {}, { session, signal: firstSignal.signal, fetchPort: reuseServer.fetchPort })).ok).toBe(true)
    firstSignal.abort()
    expect((await callSessionMcpTool(reuseServer.asset, 'write', {}, { session, fetchPort: reuseServer.fetchPort })).ok).toBe(true)
    expect(reuseServer.state.discovers).toBe(1)
    rejectSession = true
    expect((await callSessionMcpTool(reuseServer.asset, 'write', {}, { session, fetchPort: reuseServer.fetchPort })).ok).toBe(false)
    expect(reuseServer.state.writes).toBe(2)
  })
})

describe('remote MCP HTTP transport, DNS pinning, redirects, and large SSE/JSON streaming', () => {
  afterEach(() => { vi.useRealTimers() })

  function failedHttpsRequest(port: number): Promise<unknown> {
    return new Promise(resolve => {
      const request = httpsRequest({ hostname: '127.0.0.1', port, method: 'POST' })
      rejectWithMcpDeliveryEvidence(request, resolve)
      request.end('{}')
    })
  }

  it('enforces URL/DNS pinning, Fake-IP/ULA rules, HTTP 422 fallback, local/mixed DNS, and pre-TLS reset evidence', async () => {
    expect(resolveRemoteMcpUrl({ ...base, url: 'http://mcp.example.test/rpc' }).protocol).toBe('http:')
    expect(() => resolveRemoteMcpUrl({ ...base, url: 'https://user:secret@mcp.example.test/rpc' })).toThrow('mcp_remote_url_invalid')
    expect(() => resolveRemoteMcpUrl({ ...base, url: 'https://mcp.example.test/rpc#fragment' })).toThrow('mcp_remote_url_invalid')

    const beforeSend = vi.fn()
    for (const blocked of [
      [{ address: '127.0.0.1', family: 4 as const }],
      [{ address: '::ffff:127.0.0.1', family: 6 as const }],
      [{ address: '::ffff:192.168.1.20', family: 6 as const }],
      [{ address: 'fd00::1234', family: 6 as const }],
    ]) {
      const pinned = createPinnedHttpFetch(async () => blocked, beforeSend, [])
      await expect(pinned(new URL('https://discovered.example/metadata'))).rejects.toThrow('mcp_remote_destination_forbidden')
    }
    expect(beforeSend).not.toHaveBeenCalled()

    const fallbackFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { id?: unknown; method?: string }
      if (request.method === 'server/discover') return new Response('{"detail":"Unprocessable Entity"}', { status: 422, headers: { 'Content-Type': 'application/json' } })
      if (request.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fastapi-mcp', version: '1' } } })
      return new Response(null, { status: 202 })
    })
    for (const addresses of [
      [{ address: '198.18.0.5', family: 4 as const }],
      [{ address: '198.19.255.10', family: 4 as const }],
      [{ address: '::ffff:93.184.216.34', family: 6 as const }],
      [{ address: 'fd00::1234', family: 6 as const }, { address: '93.184.216.34', family: 4 as const }],
      [{ address: '127.0.0.1', family: 4 as const }],
      [{ address: '93.184.216.34', family: 4 as const }, { address: '192.168.1.20', family: 4 as const }],
    ]) {
      const client = createRemoteMcpJsonRpcClient(base, { fetchPort: fallbackFetch, resolveHostname: async () => addresses })
      try { await expect(client.connect()).resolves.toMatchObject({ protocolVersion: '2025-03-26' }) }
      finally { await client.close() }
    }

    const tcp = createTcpServer(socket => socket.destroy())
    await new Promise<void>(resolve => tcp.listen(0, '127.0.0.1', resolve))
    const { port } = tcp.address() as AddressInfo
    try { expect(mcpRequestNotSent(await failedHttpsRequest(port))).toBe(true) }
    finally { await new Promise(resolve => tcp.close(resolve)) }
    expect(mcpRequestNotSent(await failedHttpsRequest(port))).toBe(true)
    expect(mcpRequestNotSent(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' }))).toBe(false)
  })

  it('handles redirects, real localhost HTTP pinned port, and legacy GET notification stream reconnect', async () => {
    const crossOrigin = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data' } }))
    const blockedClient = createRemoteMcpJsonRpcClient(base, { fetchPort: crossOrigin, resolveHostname: async () => [{ address: '93.184.216.34', family: 4 }] })
    await expect(blockedClient.connect()).rejects.toThrow(/redirect/i)
    expect(crossOrigin.mock.calls.every(([input]) => new URL(String(input)).origin === 'https://recovery.example.test')).toBe(true)
    expect(crossOrigin.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })

    const sameOrigin = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname === '/mcp') return new Response(null, { status: 307, headers: { location: '/relocated' } })
      const request = JSON.parse(String(init?.body))
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'redirected', version: '1' } } })
    })
    const redirClient = createRemoteMcpJsonRpcClient(base, { fetchPort: sameOrigin })
    try {
      await expect(redirClient.connect()).resolves.toMatchObject({ protocolVersion: '2026-07-28' })
      expect(sameOrigin).toHaveBeenCalledTimes(2)
      for (const [, init] of sameOrigin.mock.calls) { expect(init?.method).toBe('POST'); expect(new Headers(init?.headers).get('x-test')).toBe('bound-header') }
    } finally { await redirClient.close() }

    const methods: string[] = []
    const httpServer = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const msg = JSON.parse(Buffer.concat(chunks).toString())
      methods.push(msg.method)
      const result = msg.method === 'server/discover'
        ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'localhost', version: '1' } }
        : { resultType: 'complete', content: [{ type: 'text', text: 'local result' }] }
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const localClient = createRemoteMcpJsonRpcClient({ ...base, url: `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp` })
    try {
      await localClient.connect()
      expect(await localClient.request('tools/call', { name: 'read', arguments: {} })).toMatchObject({ content: [{ text: 'local result' }] })
      expect(methods).toEqual(['server/discover', 'tools/call'])
    } finally { await localClient.close(); await new Promise<void>(resolve => httpServer.close(() => resolve())) }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const changed = vi.fn(), gets: Headers[] = []
    const legacyFetch = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET') {
        gets.push(new Headers(init.headers))
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(Buffer.from('id: notification-1\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'))
          if (gets.length === 1) controller.close()
        } }), { headers: { 'content-type': 'text/event-stream' } })
      }
      const request = JSON.parse(String(init?.body))
      if (request.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } })
      if (request.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'legacy', version: '1' } } }, { headers: { 'mcp-session-id': 'legacy-session' } })
      return new Response(null, { status: 202 })
    })
    const legacyClient = createRemoteMcpJsonRpcClient(base, { fetchPort: legacyFetch, onListChanged: changed })
    try {
      await legacyClient.connect()
      await vi.advanceTimersByTimeAsync(1000)
      expect(gets).toHaveLength(2)
      expect(gets[1]!.get('last-event-id')).toBe('notification-1')
      expect(gets[1]!.get('mcp-session-id')).toBe('legacy-session')
      expect(changed).toHaveBeenCalledTimes(2)
    } finally { await legacyClient.close() }
  })

  it('supports SSE discovery, caller abort on unbounded bodies, immediate SSE return, and >8 MiB JSON/SSE payloads', async () => {
    const sseDiscover = vi.fn<typeof fetch>(async (_input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (body.id === undefined) return new Response(null, { status: 202 })
      const result = body.method === 'server/discover'
        ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { resultType: 'complete', ttlMs: 0, cacheScope: 'private', tools: [{ name: 'search', inputSchema: { type: 'object' } }] }
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    expect(await inspectMcpServer(base, { fetchPort: sseDiscover, discoverCapabilities: true })).toMatchObject({ ok: true, tools: [{ name: 'search' }] })

    const abort = new AbortController()
    let cancelled = false, emittedChunks = 0
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) { emittedChunks += 1; controller.enqueue(new Uint8Array(1024 * 1024)); if (emittedChunks === 10) abort.abort(new Error('User stopped')) },
      cancel() { cancelled = true },
    })
    const abortClient = createRemoteMcpJsonRpcClient(base, { fetchPort: vi.fn<typeof fetch>(async () => new Response(oversized, { headers: { 'Content-Type': 'application/json' } })) })
    await expect(abortClient.connect(60_000, abort.signal)).rejects.toThrow(/aborted|stopped/i)
    expect(cancelled).toBe(true)

    const bigInstructions = 'x'.repeat(9 * 1024 * 1024)
    const bigJsonClient = createRemoteMcpJsonRpcClient(base, { fetchPort: async (_url, init) => {
      const req = JSON.parse(String(init?.body))
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'large', version: '1' }, instructions: bigInstructions } })
    } })
    try { expect((await bigJsonClient.connect()).instructions).toHaveLength(bigInstructions.length) }
    finally { await bigJsonClient.close() }

    let sseCancelled = false
    const immediateFetch = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (body.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } })
      if (body.method !== 'tools/call') return Response.json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', tools: [], ttlMs: 0, cacheScope: 'private' } })
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'done' }] } })}\n\n`)) },
        cancel() { sseCancelled = true },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    expect(await callMcpTool(base, 'write', {}, { fetchPort: immediateFetch, timeoutMs: 500 })).toMatchObject({ ok: true, content: [{ type: 'text', text: 'done' }] })
    expect(sseCancelled).toBe(true)

    let singleBigCalls = 0
    const bigSseText = 'x'.repeat(9 * 1024 * 1024)
    const bigSseFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body))
      if (req.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } })
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', tools: [{ name: 'write', inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private' } })
      singleBigCalls++
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', content: [{ type: 'text', text: bigSseText }] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const bigSse = await callMcpTool(base, 'write', {}, { fetchPort: bigSseFetch, timeoutMs: 10000 })
    expect(bigSse.ok).toBe(true)
    expect(bigSse.content).toHaveProperty('0.text', bigSseText)
    expect(singleBigCalls).toBe(1)
  })

  it.each(['events', 'coalesced', 'split-crlf'] as const)('retains final result after >8 MiB of SSE progress events (%s)', async mode => {
    let calls = 0
    const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body))
      if (request.method === 'server/discover') return Response.json({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } })
      if (request.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', tools: [{ name: 'work', inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private' } })
      if (request.method !== 'tools/call') return new Response(null, { status: 202 })
      calls++
      const ending = mode === 'split-crlf' ? '\r\n' : '\n'
      const encode = (value: unknown) => Buffer.from(`data: ${JSON.stringify(value)}${ending}${ending}`)
      const events = Array.from({ length: 130 }, (_, index) => encode({
        jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: request.params._meta.progressToken, progress: index + 1, total: 130, message: 'x'.repeat(65536) },
      }))
      events.push(encode({ jsonrpc: '2.0', id: request.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'Final result' }] } }))
      const bytes = Buffer.concat(events)
      let offset = 0, event = 0
      return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        if (mode === 'events') controller.enqueue(events[event++]!)
        else {
          const end = Math.min(bytes.length, offset + (mode === 'coalesced' ? bytes.length : 997))
          controller.enqueue(bytes.subarray(offset, end))
          offset = end
        }
        if (event === events.length || offset === bytes.length) controller.close()
      } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream', 'content-length': String(bytes.length) } })
    })
    expect(await callMcpTool(base, 'work', {}, { fetchPort, requestMeta: { progressToken: 'stream-budget' }, timeoutMs: 10000 })).toMatchObject({ ok: true, content: [{ type: 'text', text: 'Final result' }] })
    expect(calls).toBe(1)
  })
})

describe('MCP discovery inspection cache', () => {
  function inspection(instructions: string): McpServerInspectionResult {
    return {
      serverId: 'docs', ok: true, status: 'ok', startedAt: '2026-08-31T00:00:00.000Z', durationMs: 1,
      instructions, tools: [{ name: 'search', inputSchema: { type: 'object' } }], resources: [], prompts: [], errors: [],
      catalogExpiresAt: Date.now() + 300_000,
    }
  }

  it('bounds completed entries without aborting active discoveries or capping in-flight requests', async () => {
    const defaultCache = new McpDiscoveryInspectionCache()
    let complete!: (value: McpServerInspectionResult) => void
    let activeSignal: AbortSignal | undefined
    const active = defaultCache.getOrLoad({ key: 'active', serverId: 'slow', load: signal => { activeSignal = signal; return new Promise(resolve => { complete = resolve }) } })
    for (let i = 0; i < 160; i++) await defaultCache.getOrLoad({ key: `fast-${i}`, serverId: 'fast', load: async () => inspection(`fast-${i}`) })
    expect(activeSignal?.aborted).toBe(false)
    complete(inspection('retained active discovery'))
    await expect(active).resolves.toMatchObject({ instructions: 'retained active discovery' })

    const bounded = new McpDiscoveryInspectionCache({ maxEntries: 2 })
    const completions: Array<(value: McpServerInspectionResult) => void> = [], signals: AbortSignal[] = []
    const load = vi.fn((signal: AbortSignal) => { signals.push(signal); return new Promise<McpServerInspectionResult>(resolve => completions.push(resolve)) })
    const one = bounded.getOrLoad({ key: 'one', serverId: 'one', load })
    const two = bounded.getOrLoad({ key: 'two', serverId: 'two', load })
    const three = bounded.getOrLoad({ key: 'three', serverId: 'three', load })
    const shared = bounded.getOrLoad({ key: 'three', serverId: 'three', load })
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(3)
    expect(signals.every(s => !s.aborted)).toBe(true)
    completions[0]!(inspection('one')); completions[1]!(inspection('two')); completions[2]!(inspection('three'))
    expect((await Promise.all([one, two, three, shared])).map(r => r.instructions)).toEqual(['one', 'two', 'three', 'three'])
    await bounded.getOrLoad({ key: 'two', serverId: 'two', load })
    await bounded.getOrLoad({ key: 'three', serverId: 'three', load })
    expect(load).toHaveBeenCalledTimes(3)
    const reload = vi.fn(async () => inspection('reloaded one'))
    await expect(bounded.getOrLoad({ key: 'one', serverId: 'one', load: reload })).resolves.toMatchObject({ instructions: 'reloaded one' })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('coalesces callers, isolates waiter cancellation, cancels orphaned loaders, and invalidates completed/in-flight entries', async () => {
    const cache = new McpDiscoveryInspectionCache()
    let resolveLoad!: (value: McpServerInspectionResult) => void
    let sharedSignal: AbortSignal | undefined
    const load = vi.fn(async (signal: AbortSignal) => {
      sharedSignal = signal
      return await new Promise<McpServerInspectionResult>(resolve => { resolveLoad = resolve })
    })
    const rawInstructions = '{"use":"resource://docs"}\n' + 'x'.repeat(80_000)
    const c1 = new AbortController()
    const first = cache.getOrLoad({ key: 'same', serverId: 'docs', load, signal: c1.signal })
    const second = cache.getOrLoad({ key: 'same', serverId: 'docs', load })
    await Promise.resolve()
    c1.abort()
    await expect(first).rejects.toThrow('mcp_discovery_aborted')
    expect(sharedSignal?.aborted).toBe(false)
    resolveLoad(inspection(rawInstructions))
    const secondResult = await second
    expect(secondResult.instructions).toBe(rawInstructions)
    expect(await cache.getOrLoad({ key: 'same', serverId: 'docs', load })).toBe(secondResult)
    expect(load).toHaveBeenCalledOnce()

    cache.invalidate('docs')
    const reload = vi.fn(async () => inspection('after-invalidate'))
    await expect(cache.getOrLoad({ key: 'same', serverId: 'docs', load: reload })).resolves.toMatchObject({ instructions: 'after-invalidate' })

    let orphanSignal: AbortSignal | undefined
    const abortCtrl = new AbortController()
    const orphan = cache.getOrLoad({
      key: 'orphan', serverId: 'docs', signal: abortCtrl.signal,
      load: signal => { orphanSignal = signal; return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) },
    })
    await Promise.resolve()
    abortCtrl.abort()
    await expect(orphan).rejects.toThrow('mcp_discovery_aborted')
    expect(orphanSignal?.aborted).toBe(true)

    let invSignal: AbortSignal | undefined
    const pendingInv = cache.getOrLoad({
      key: 'docs-v2', serverId: 'docs',
      load: signal => { invSignal = signal; return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) },
    })
    await Promise.resolve()
    cache.invalidate('docs')
    await expect(pendingInv).rejects.toThrow('aborted')
    expect(invSignal?.aborted).toBe(true)
  })

  it('honors server-declared catalogExpiresAt > 30s and retains legacy omitted-TTL inspections until invalidated', async () => {
    let nowMs = 0
    const cache = new McpDiscoveryInspectionCache({ now: () => nowMs })
    const modernLoad = vi.fn(async () => ({ ...inspection('modern'), catalogExpiresAt: 300_000 }))
    await cache.getOrLoad({ key: 'modern', serverId: 'docs', load: modernLoad })
    nowMs = 30_001
    await cache.getOrLoad({ key: 'modern', serverId: 'docs', load: modernLoad })
    expect(modernLoad).toHaveBeenCalledOnce()
    nowMs = 300_000
    await cache.getOrLoad({ key: 'modern', serverId: 'docs', load: modernLoad })
    expect(modernLoad).toHaveBeenCalledTimes(2)

    let finish!: (value: McpServerInspectionResult) => void
    const legacyLoad = vi.fn(() => new Promise<McpServerInspectionResult>(resolve => { finish = resolve }))
    const a = cache.getOrLoad({ key: 'legacy', serverId: 'legacy-docs', load: legacyLoad })
    const b = cache.getOrLoad({ key: 'legacy', serverId: 'legacy-docs', load: legacyLoad })
    await Promise.resolve()
    finish({ ...inspection('legacy'), catalogExpiresAt: undefined })
    expect((await Promise.all([a, b])).map(v => v.instructions)).toEqual(['legacy', 'legacy'])
    expect(await cache.getOrLoad({ key: 'legacy', serverId: 'legacy-docs', load: legacyLoad })).toMatchObject({ instructions: 'legacy' })
    expect(legacyLoad).toHaveBeenCalledOnce()
    cache.invalidate('legacy-docs')
    const c = cache.getOrLoad({ key: 'legacy', serverId: 'legacy-docs', load: legacyLoad })
    await Promise.resolve()
    finish({ ...inspection('refreshed'), catalogExpiresAt: undefined })
    await expect(c).resolves.toMatchObject({ instructions: 'refreshed' })
  })
})
