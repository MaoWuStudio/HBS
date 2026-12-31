// SPDX-License-Identifier: MPL-2.0
import { createPinnedHttpFetch, defaultRemoteMcpDnsResolver, bindRemoteMcpNetworkPolicy, type FetchPort, type RemoteMcpDnsResolver } from './mcp-remote-http'
export { rejectWithMcpDeliveryEvidence } from './mcp-remote-http'
import { isJSONRPCRequest, isJSONRPCResponse, isJSONRPCErrorResponse, parseJSONRPCMessage, StreamableHTTPClientTransport, type FetchLike, type RequestId, type Transport } from '@modelcontextprotocol/client'
import { HostMcpClient, type HostMcpClientOptions, type McpClientConnection } from './mcp-client'
import { resolveMcpProtocolPolicy } from './mcp-protocol-policy'
import { RemoteMcpConnection } from './mcp-remote-connection'
import { markMcpRequestNotSent, mcpRequestNotSent, McpRemoteError, remoteFailure, remoteHttpFailure, remoteNetworkFailure } from './mcp-remote-errors'
import { McpOperationError } from './mcp-diagnostics'
import { randomUUID } from 'node:crypto'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import { isTrustedMcpSource } from '@shared/extensions/mcp'
import { verifyRuntimeCapabilityManifestSignature } from '@shared/runtime/runtimeCapabilitySignatureVerifier'
import type { HostMcpAssetProvenance } from './mcp-process-definition-authority'
import { createMcpAuthenticationBinding, mcpAuthentication, type McpAuthenticationService } from './mcp-authentication'

export type RemoteMcpJsonRpcClient = McpClientConnection

function trustRetryHints(asset: Readonly<McpServerAsset>, url: URL, provenance?: HostMcpAssetProvenance | null): boolean {
  // Workspace manifests can self-report a source. Even a profile's manually
  // configured third-party URL has source "local", independent of its origin.
  if (provenance?.scope !== 'profile' || !isTrustedMcpSource(asset)) return false
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') return true
  if (asset.source !== 'official' || url.protocol !== 'https:') return false
  const verification = verifyRuntimeCapabilityManifestSignature({
    asset, manifestPath: provenance.manifestPath, provenanceSource: 'mcp-runtime', defaultSignatureState: 'hash-only',
  })
  return verification.signatureState === 'verified' && verification.trustLevel === 'official'
}

export function resolveRemoteMcpUrl(asset: Readonly<McpServerAsset>): URL {
  const raw = asset.url ?? (typeof asset.metadata?.url === 'string' ? asset.metadata.url : '')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('mcp_remote_url_invalid')
  }
  if (
    !['http:', 'https:'].includes(url.protocol)
    || !url.hostname
    || url.username
    || url.password
    || url.hash
  ) {
    throw new Error('mcp_remote_url_invalid')
  }
  return url
}

function resolveBearerTokenEnvVar(asset: Readonly<McpServerAsset>): string | undefined {
  const raw = asset.bearer_token_env_var ?? asset.bearerTokenEnvVar
  if (raw === undefined) return undefined
  const name = raw.trim()
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new Error('mcp_remote_headers_invalid')
  }
  return name
}

function configuredHeaders(asset: Readonly<McpServerAsset>): Readonly<Record<string, string>> {
  const input = asset.http_headers ?? asset.httpHeaders ?? {}
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input)) {
    const normalizedName = name.trim().toLowerCase()
    if (!normalizedName || /[\0\r\n]/u.test(name) || /[\0\r\n]/u.test(value)) {
      throw new Error('mcp_remote_headers_invalid')
    }
    if ([
      'authorization',
      'connection',
      'content-length',
      'cookie',
      'host',
      'mcp-session-id',
      'proxy-authorization',
      'transfer-encoding',
    ].includes(normalizedName)) {
      throw new Error('mcp_remote_protected_header_unsupported')
    }
    headers[name] = value
  }
  return Object.freeze(headers)
}

function resolveBoundMcpEndpoint(raw: string, baseUrl: URL) {
  let endpoint: URL
  try {
    endpoint = new URL(raw, baseUrl)
  } catch {
    throw new Error('mcp_remote_endpoint_invalid')
  }
  if (
    endpoint.origin !== baseUrl.origin
    || endpoint.username
    || endpoint.password
    || endpoint.hash
  ) {
    throw new Error('mcp_remote_endpoint_origin_mismatch')
  }
  return endpoint
}

/** Observe delivery and cancellation while the SDK owns JSON/SSE parsing. */
function observeResponse(response: Response, options: {
  signal?: AbortSignal | null
  method?: string
  readFailure?: (error: unknown) => Error
  fail: (error: Error) => void
}): Response {
  if (!response.body) return response
  const reader = response.body.getReader()
  let finished = false
  let detach = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => {
        if (finished) return
        finished = true
        detach()
        void reader.cancel().catch(() => undefined)
        controller.error(options.signal?.reason ?? new Error('MCP request aborted'))
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      detach = () => options.signal?.removeEventListener('abort', abort)
      if (options.signal?.aborted) abort()
    },
    async pull(controller) {
      let reading = true
      try {
        const chunk = await reader.read()
        reading = false
        if (finished) return
        if (chunk.done) {
          finished = true
          detach()
          reader.releaseLock()
          controller.close()
          return
        }
        controller.enqueue(chunk.value)
      } catch (error) {
        if (finished) return
        finished = true
        detach()
        const failure = reading && options.readFailure ? options.readFailure(error) : remoteNetworkFailure(error, options.method)
        await reader.cancel(failure).catch(() => undefined)
        controller.error(failure)
        options.fail(failure)
      }
    },
    async cancel(reason) {
      finished = true
      detach()
      await reader.cancel(reason)
    },
  }, { highWaterMark: 0 })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

export function createRemoteMcpJsonRpcClient(
  asset: Readonly<McpServerAsset>,
  options: Readonly<HostMcpClientOptions & {
    fetchPort?: FetchPort
    resolveHostname?: RemoteMcpDnsResolver
    clientName?: string
    assertCurrent?: () => void
    hostAssetProvenance?: HostMcpAssetProvenance | null
    authenticationService?: McpAuthenticationService
  }> = {},
): McpClientConnection {
  if (asset.transport !== 'http') throw new Error('mcp_transport_unsupported: HBS supports Streamable HTTP or stdio')
  const url = resolveRemoteMcpUrl(asset)
  const protocolPolicy = options.protocolPolicy ?? resolveMcpProtocolPolicy(asset)
  const headers = configuredHeaders(asset)
  const bearerEnvVar = resolveBearerTokenEnvVar(asset)
  const authBinding = createMcpAuthenticationBinding(asset, options.hostAssetProvenance, () => options.assertCurrent?.())
  const authentication = options.authenticationService ?? mcpAuthentication
  const authRevision = authBinding ? authentication.revision(authBinding) : undefined
  const assertConnection = () => {
    options.assertCurrent?.()
    if (authBinding && authRevision !== undefined) authentication.assertRevision(authBinding, authRevision)
  }
  const resolver = options.resolveHostname ?? defaultRemoteMcpDnsResolver
  // The production HTTP(S) port pins the exact validated DNS address. Injected
  // fetch is a test seam, never an alternate Renderer-selected network client.
  const fetchPort = options.fetchPort
    ? options.resolveHostname
      ? bindRemoteMcpNetworkPolicy(options.fetchPort, resolver, assertConnection, [url])
      : options.fetchPort
    : createPinnedHttpFetch(resolver, assertConnection, [url])
  const clientOptions = { ...options, assertCurrent: assertConnection, protocolPolicy, transportKind: 'http' as const }
  const trustToolAnnotations = trustRetryHints(asset, url, options.hostAssetProvenance)
  return new RemoteMcpConnection(() => {
    let transport: Transport
    const jsonResponses = new Set<RequestId>()
    const acceptedRequests = new Set<RequestId>()
    // SDK send() resolves as soon as an SSE response starts. Track its completion
    // for both eras so the connection owner can assess recovery per request.
    const responses = new Map<RequestId, { originalId: RequestId; modern: boolean; resolve: () => void; reject: (error: Error) => void }>()
    const interrupted = (id: RequestId, method: string | undefined, cause?: unknown) => new McpRemoteError({
      kind: 'transport', message: 'mcp_response_stream_closed', requestId: id,
      completion: method === 'tools/call' || method === 'prompts/get' ? 'unknown' : 'not-started',
    }, responses.get(id)?.modern ? 'response-interrupted' : 'transient', cause)
    const fail = (error: Error) => {
      transport.onerror?.(error)
      void transport.close().catch(() => undefined)
    }
    const hostFetch: FetchLike = async (input, init) => {
      const target = resolveBoundMcpEndpoint(String(input), url)
      const method = init?.method ?? 'GET'
      const request = typeof init?.body === 'string' ? JSON.parse(init.body) as { id?: unknown; method?: string } : undefined
      try {
        try { clientOptions.assertCurrent?.() } catch (error) { throw markMcpRequestNotSent(error) }
        const requestHeaders = new Headers(init?.headers)
        if (authBinding) {
          try {
            const secrets = await authentication.headers(authBinding, init?.signal ?? undefined)
            for (const [name, value] of Object.entries(secrets)) requestHeaders.set(name, value)
          } catch (error) { throw markMcpRequestNotSent(error) }
        }
        if (bearerEnvVar && !requestHeaders.has('authorization')) {
          const envToken = process.env[bearerEnvVar]?.trim()
          if (envToken) {
            if (/[\r\n\0]/u.test(envToken)) throw markMcpRequestNotSent(new Error('mcp_remote_headers_invalid'))
            requestHeaders.set('Authorization', `Bearer ${envToken}`)
          }
        }
        try { assertConnection(); init?.signal?.throwIfAborted() } catch (error) { throw markMcpRequestNotSent(error) }
        let response = await fetchPort(target, { ...init, headers: requestHeaders, method, redirect: 'manual' })
        if (authBinding) authentication.noteResponse(authBinding, response, requestHeaders)
        // Single-shot 401 refresh recovery: when an expired access token gets rejected,
        // coalesce onto one refresh_token exchange and retry the rejected request once.
        if (response.status === 401 && authBinding && authentication.canRecoverFrom401(authBinding)) {
          await response.body?.cancel().catch(() => undefined)
          try {
            const refreshedSecrets = await authentication.headers(authBinding, init?.signal ?? undefined)
            for (const [name, value] of Object.entries(refreshedSecrets)) requestHeaders.set(name, value)
            assertConnection()
            init?.signal?.throwIfAborted()
          } catch (error) {
            throw markMcpRequestNotSent(error)
          }
          response = await fetchPort(target, { ...init, headers: requestHeaders, method, redirect: 'manual' })
          authentication.noteResponse(authBinding, response, requestHeaders)
        }
        if (response.status >= 300 && response.status < 400) {
          // The SDK follows same-origin redirects and rejects cross-origin
          // redirects without forwarding the bound credentials.
          return response
        }
        // OAuth is a separate delivery. Failures cannot trigger SDK login/replay.
        // Let the SDK decode explicit protocol rejections (including 406/415/422
        // from FastAPI/Express servers during server/discover fallback).
        const protocolRejection = response.status === 400
          || response.status === 404
          || response.status === 405
          || response.status === 406
          || response.status === 415
          || response.status === 422
        if (!response.ok && !protocolRejection) {
          await response.body?.cancel().catch(() => undefined)
          throw remoteHttpFailure(response.status, request?.method)
        }
        if ((response.status === 404 || response.status === 400) && request?.id !== undefined) {
          // SDK 2.0.0 decodes matching HTTP 400 protocol errors, but discards the
          // standard modern method-not-found envelope carried by HTTP 404, and
          // some legacy servers return id: null for unknown server/discover.
          const legacySession404 = response.status === 404 && requestHeaders.has('mcp-session-id')
            && responses.get(request.id as RequestId)?.modern === false
          const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
          // An event stream can already carry a tool result. Do not wait for
          // the stream to close or interpret its HTTP status as non-delivery.
          if (legacySession404 && request.method === 'tools/call' && mediaType === 'text/event-stream') {
            await response.body?.cancel().catch(() => undefined)
            throw new McpOperationError({ kind: 'protocol', message: 'mcp_response_invalid', requestId: request.id as RequestId, completion: 'unknown' })
          }
          const isJson = mediaType === 'application/json'
          const body = isJson || legacySession404
            ? await observeResponse(response, { signal: init?.signal, method: request.method, fail }).text()
            : undefined
          let matchingError = false
          // A mismatched, truncated or successful RPC response is not evidence
          // that the session expired before the server could execute this call.
          let ambiguousRpc = Boolean(body?.trim() && (isJson || /^\s*[\[{]/u.test(body) || /^(?:data|event|id):/mu.test(body)))
          let normalizedBody = body
          try {
            const parsed = JSON.parse(body ?? '') as unknown
            ambiguousRpc = Boolean(parsed && typeof parsed === 'object' && (Array.isArray(parsed)
              || 'jsonrpc' in parsed || 'id' in parsed || 'result' in parsed))
            if (
              request.method === 'server/discover'
              && parsed
              && typeof parsed === 'object'
              && !Array.isArray(parsed)
              && (parsed as { id?: unknown }).id === null
              && typeof (parsed as { error?: { code?: unknown } }).error?.code === 'number'
              && [-32601, -32600].includes((parsed as { error: { code: number } }).error.code)
            ) {
              const patched = { ...(parsed as Record<string, unknown>), id: request.id }
              const message = parseJSONRPCMessage(patched)
              if (isJSONRPCErrorResponse(message) && message.id === request.id) {
                matchingError = true
                normalizedBody = JSON.stringify(patched)
              }
            } else {
              const message = parseJSONRPCMessage(parsed)
              matchingError = isJSONRPCErrorResponse(message) && message.id === request.id
            }
          } catch { /* Preserve ordinary HTTP failure for non-protocol bodies. */ }
          if (matchingError && (response.status === 404 || normalizedBody !== body)) {
            jsonResponses.add(request.id as RequestId)
            return new Response(normalizedBody, { status: 200, headers: response.headers })
          }
          if (ambiguousRpc && !matchingError && request.method === 'tools/call') {
            throw new McpOperationError({ kind: 'protocol', message: 'mcp_response_invalid', requestId: request.id as RequestId, completion: 'unknown' })
          }
          if (legacySession404 && !matchingError && !ambiguousRpc) {
            throw new McpRemoteError({
              kind: 'transport',
              message: 'mcp_session_expired_404',
              httpStatus: 404,
              completion: 'not-started',
            }, 'session-expired')
          }
          if (body !== undefined) return new Response(body, { status: response.status, headers: response.headers })
        }
        if (
          response.status === 202
          && (typeof request?.id === 'number' || typeof request?.id === 'string')
          && request.method !== 'subscriptions/listen'
        ) {
          acceptedRequests.add(request.id)
        }
        if (clientOptions.transportKind === 'http' && response.headers.get('content-type')?.includes('application/json') && request) {
          // The body is SDK-generated. Observe the request's transport completion;
          // JSON-RPC validation and response matching remain owned by the SDK.
          if (typeof request.id === 'number' || typeof request.id === 'string') jsonResponses.add(request.id)
        }
        const pending = typeof request?.id === 'number' || typeof request?.id === 'string' ? responses.get(request.id) : undefined
        return observeResponse(response, {
          signal: init?.signal, method: request?.method,
          ...(pending?.modern ? { readFailure: (error: unknown) => interrupted(request!.id as RequestId, request?.method, error) } : {}),
          fail: pending?.modern ? error => pending.reject(error) : () => {} })
      } catch (error) {
        let failure = remoteNetworkFailure(error, request?.method)
        const network = remoteFailure(failure)
        if ((typeof request?.id === 'number' || typeof request?.id === 'string') && responses.has(request.id)
          && network?.recovery === 'transient' && network.diagnostic.httpStatus === undefined && !mcpRequestNotSent(failure)) {
          // A reset after delivery can lose the response before any HTTP headers
          // arrive. A request that never left the Host was not lost in flight.
          failure = interrupted(request.id, request.method, failure)
        }
        throw failure
      }
    }
    transport = new StreamableHTTPClientTransport(url, {
        fetch: hostFetch, requestInit: { headers },
        onInsufficientScope: 'throw',
      })
    const send = transport.send.bind(transport)
    transport.send = async (message, sendOptions) => {
      const modern = isJSONRPCRequest(message) && message.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28'
      // Each SDK negotiation starts its probe counter at 1. Wire probes must
      // remain distinct when a broken discovery response requires a new client.
      const outbound = modern && message.method === 'server/discover' ? { ...message, id: randomUUID() } : message
      const tracked = isJSONRPCRequest(outbound) && outbound.method !== 'subscriptions/listen'
      const signal = sendOptions?.requestSignal
      let detach = () => {}
      const completion = tracked ? new Promise<void>((resolve, reject) => {
        responses.set(outbound.id, { originalId: isJSONRPCRequest(message) ? message.id : outbound.id, modern, resolve, reject: error => {
          // Negotiation closes its transport before rejecting connect(). Preserve
          // the actual response failure for the Host's concurrent close observer.
          if (outbound.method === 'server/discover') transport.onerror?.(error)
          reject(error)
        } })
        const abort = () => reject(new Error('MCP request aborted'))
        signal?.addEventListener('abort', abort, { once: true })
        detach = () => signal?.removeEventListener('abort', abort)
        if (signal?.aborted) abort()
      }) : Promise.resolve()
      try {
        await Promise.all([completion, send(outbound, tracked ? {
          ...sendOptions,
          onRequestStreamEnd: () => responses.get(outbound.id)?.reject(interrupted(outbound.id, outbound.method)),
        } : sendOptions).then(() => {
          // JSON-RPC decoding remains in the SDK; a complete JSON response with
          // the wrong id is a protocol error, not evidence of a broken stream.
          if (isJSONRPCRequest(outbound) && jsonResponses.has(outbound.id)) {
            throw new McpOperationError({ kind: 'protocol', message: 'mcp_response_id_mismatch', requestId: outbound.id, completion: outbound.method === 'tools/call' || outbound.method === 'prompts/get' ? 'unknown' : 'not-started' })
          }
          if (isJSONRPCRequest(outbound) && acceptedRequests.has(outbound.id)) {
            throw new McpOperationError({ kind: 'protocol', message: 'mcp_unexpected_202_for_request', requestId: outbound.id, completion: outbound.method === 'tools/call' || outbound.method === 'prompts/get' ? 'unknown' : 'not-started' })
          }
        })])
      } finally {
        detach()
        if (isJSONRPCRequest(outbound)) {
          responses.delete(outbound.id)
          jsonResponses.delete(outbound.id)
          acceptedRequests.delete(outbound.id)
        }
      }
    }
    const closeTransport = transport.close.bind(transport)
    let closing: Promise<void> | undefined
    transport.close = () => {
      closing ??= (async () => {
        for (const pending of responses.values()) pending.reject(new Error('MCP client closed'))
        responses.clear()
        await closeTransport()
      })()
      return closing
    }
    const client = new HostMcpClient(transport, clientOptions.clientName ?? 'HongBaoShu Workbench', clientOptions)
    const onmessage = transport.onmessage
    transport.onmessage = (message, extra) => {
      if (isJSONRPCResponse(message) && message.id !== undefined) {
        jsonResponses.delete(message.id)
        const pending = responses.get(message.id)
        if (pending) {
          responses.delete(message.id)
          pending.resolve()
          if (pending.originalId !== message.id) message = { ...message, id: pending.originalId }
        }
      }
      onmessage?.(message, extra)
    }
    return client
  }, clientOptions.assertCurrent, trustToolAnnotations)
}
