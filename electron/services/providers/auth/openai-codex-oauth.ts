// SPDX-License-Identifier: MPL-2.0
import { app, shell } from 'electron'
import { randomUUID } from 'crypto'
import { createServer } from 'node:http'
import { readCodexTokenExpirationMs, type ProviderOAuthCredentials } from './provider-oauth'
import type { ProviderOAuthDeviceCodeNotice, ProviderOAuthLoginMethod } from '@shared/providers/providerOAuth'
import {
  authorizeCodexDevice,
  CODEX_BROWSER_REDIRECT,
  createCodexBrowserAuthorization,
  exchangeCodexOAuthTokens,
  refreshCodexOAuthTokens,
} from './openai-codex-oauth-protocol'

export const OPENAI_CODEX_PROVIDER_ID = 'openai-codex'
let activeLogin: AbortController | undefined

export type OpenAICodexOAuthCredentials = ProviderOAuthCredentials & {
  provider: 'openai-codex'
}

export function isOpenAICodexOAuthCredentials(value: unknown): value is OpenAICodexOAuthCredentials {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<OpenAICodexOAuthCredentials>
  return typeof candidate.access === 'string'
    && candidate.access.length > 0
    && typeof candidate.refresh === 'string'
    && candidate.refresh.length > 0
    && typeof candidate.expires === 'number'
}

export function isOpenAICodexOAuthConfigured(value: unknown): boolean {
  return isOpenAICodexOAuthCredentials(value)
}

export function shouldRefreshOpenAICodexCredentials(credentials: OpenAICodexOAuthCredentials): boolean {
  const deadline = Date.now() + 60_000
  if (credentials.expires <= deadline) return true
  const jwtExpires = readCodexTokenExpirationMs(credentials.access)
  return jwtExpires !== undefined && jwtExpires <= deadline
}

export async function refreshOpenAICodexOAuthCredentials(
  credentials: OpenAICodexOAuthCredentials,
  force = false,
): Promise<OpenAICodexOAuthCredentials> {
  if (!force && !shouldRefreshOpenAICodexCredentials(credentials)) {
    return credentials
  }
  const refreshed = await refreshCodexOAuthTokens({
    access: credentials.access,
    refresh: credentials.refresh,
    expires: credentials.expires,
    accountId: credentials.accountId,
  })
  return {
    provider: OPENAI_CODEX_PROVIDER_ID,
    credentialId: credentials.credentialId,
    ...refreshed,
  }
}

async function listenForBrowserRedirect(expectedState: string, signal: AbortSignal) {
  let settled = false
  let resolveRedirect!: (code: string) => void
  let rejectRedirect!: (error: unknown) => void
  const redirect = new Promise<string>((resolve, reject) => { resolveRedirect = resolve; rejectRedirect = reject })
  void redirect.catch(() => {})
  const callback = createServer((request, response) => {
    let url: URL
    try { url = new URL(request.url ?? '/', CODEX_BROWSER_REDIRECT) }
    catch { response.writeHead(400).end('Invalid callback URL.'); return }
    response.setHeader('cache-control', 'no-store')
    const code = url.searchParams.get('code')
    if (request.method !== 'GET' || url.pathname !== '/auth/callback') {
      response.writeHead(404).end('Not found.')
    } else if (url.searchParams.get('state') !== expectedState) {
      response.writeHead(400).end('Invalid sign-in state.')
    } else if (settled) {
      response.writeHead(409).end('Sign-in has already been handled.')
    } else if (url.searchParams.has('error')) {
      settled = true
      rejectRedirect(new Error(`ChatGPT sign-in failed: ${url.searchParams.get('error')}`))
      response.writeHead(400).end('Sign-in was not completed. Return to HBS.')
    } else if (!code) {
      response.writeHead(400).end('Missing sign-in code.')
    } else {
      settled = true
      resolveRedirect(code)
      response.writeHead(200).end('Sign-in received. Return to HBS to finish.')
    }
  })
  const cancel = () => { rejectRedirect(signal.reason); callback.close() }
  const close = () => { signal.removeEventListener('abort', cancel); callback.close() }
  signal.addEventListener('abort', cancel, { once: true })
  callback.on('error', rejectRedirect)
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { callback.off('error', fail); signal.removeEventListener('abort', abort) }
      const fail = (error: unknown) => {
        cleanup()
        if (error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EADDRINUSE')) {
          Object.assign(error, { errorCode: 'callback_unavailable' })
        }
        reject(error)
      }
      const abort = () => fail(signal.reason)
      callback.once('error', fail)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      else callback.listen(1455, '127.0.0.1', () => { cleanup(); resolve() })
    })
    return { redirect, close }
  } catch (error) {
    close()
    throw error
  }
}

export async function loginOpenAICodexOAuth(input: {
  method?: ProviderOAuthLoginMethod
  signal?: AbortSignal
  onAuthorizationUrl?: (url: string) => void
  onDeviceCode?: (notice: ProviderOAuthDeviceCodeNotice) => void
} = {}): Promise<OpenAICodexOAuthCredentials> {
  input.signal?.throwIfAborted()
  activeLogin?.abort(new Error('Replaced by a new ChatGPT sign-in.'))
  const controller = new AbortController()
  activeLogin = controller
  const method = input.method ?? 'browser'
  const relayAbort = () => controller.abort(input.signal?.reason)
  input.signal?.addEventListener('abort', relayAbort, { once: true })
  const stop = () => controller.abort(new Error('Application is closing.'))
  app.once('will-quit', stop)
  let browser: Awaited<ReturnType<typeof listenForBrowserRedirect>> | undefined
  const authorize = (url: string, browserRequired: boolean) => {
    controller.signal.throwIfAborted()
    input.onAuthorizationUrl?.(url)
    // A device code can be authorized on another device even without a local browser.
    void shell.openExternal(url).catch(error => { if (browserRequired) controller.abort(error) })
  }
  try {
    let credentials
    if (method === 'device_code') {
      credentials = await authorizeCodexDevice(controller.signal, notice => {
        input.onDeviceCode?.(notice)
        authorize(notice.verificationUri, false)
      })
    } else if (method === 'browser') {
      const { url, state, verifier } = createCodexBrowserAuthorization()
      browser = await listenForBrowserRedirect(state, controller.signal)
      authorize(url, true)
      credentials = await exchangeCodexOAuthTokens({
        grant_type: 'authorization_code', code: await browser.redirect, code_verifier: verifier, redirect_uri: CODEX_BROWSER_REDIRECT,
      }, controller.signal)
    } else {
      throw new Error('Unsupported ChatGPT subscription sign-in method.')
    }
    controller.signal.throwIfAborted()
    return {
      provider: OPENAI_CODEX_PROVIDER_ID,
      credentialId: randomUUID(),
      ...credentials,
    }
  } finally {
    input.signal?.removeEventListener('abort', relayAbort)
    app.removeListener('will-quit', stop)
    controller.abort()
    browser?.close()
    if (activeLogin === controller) activeLogin = undefined
  }
}
