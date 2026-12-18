// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import { record, required } from '../secretary/secretary-store'

export interface WorkspaceRest {
  provider: 'google' | 'microsoft'
  signal?: AbortSignal
  assertCurrent?(): void
  grantedScopes: readonly string[]
  allowedDomains?: readonly string[]
  cliEmail?: string
  token?(rejected?: string): Promise<string>
}
const hosts = {
  google: ['gmail.googleapis.com', 'www.googleapis.com', 'drive.googleapis.com'],
  microsoft: ['graph.microsoft.com'],
}
export async function workspaceFetch(client: WorkspaceRest, url: URL, init: RequestInit = {}) {
  if (client.allowedDomains && !client.allowedDomains.some((d) => d.toLowerCase() === url.hostname.toLowerCase()))
    throw new Error('目标服务超出任务域名范围。')
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !hosts[client.provider].includes(url.hostname)
  )
    throw new Error('未知服务地址。')
  if (client.signal) init = { ...init, signal: init.signal ? AbortSignal.any([client.signal, init.signal]) : client.signal }
  if (client.cliEmail) {
    const { googleCliFetch } = await import('./google-cli')
    client.assertCurrent?.()
    return googleCliFetch(client.cliEmail, url, init)
  }
  if (!client.token) throw new Error('OAuth 连接不可用。')
  let token = await client.token()
  const request = () => {
    client.assertCurrent?.()
    return net.fetch(url.href, {
      ...init,
      credentials: 'omit',
      redirect: 'manual',
      headers: { ...init.headers, Authorization: 'Bearer ' + token },
    })
  }
  let response = await request()
  if (response.status === 401) {
    token = await client.token(token)
    response = await request()
  }
  if (!response.ok) throw new Error('服务请求失败（HTTP ' + response.status + '）。')
  return response
}
export async function workspaceJson(client: WorkspaceRest, url: URL, init?: RequestInit) {
  const response = await workspaceFetch(client, url, init)
  if (response.status === 204 || response.status === 202) return {}
  const raw: unknown = await response.json()
  if (!record(raw)) throw new Error('服务响应格式无效。')
  return raw
}
export function googleUrl(resource: string, params: Record<string, string> = {}) {
  const url = new URL('https://www.googleapis.com/' + resource)
  url.search = new URLSearchParams(params).toString()
  return url
}
export function graphUrl(resource: string, params: Record<string, string> = {}) {
  const url = new URL('https://graph.microsoft.com/v1.0/me/' + resource)
  url.search = new URLSearchParams(params).toString()
  return url
}
export function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(record)) throw new Error('服务列表不完整。')
  return value
}
export function jsonBody(value: unknown, method = 'POST'): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }
}
export async function readTextPrefix(response: Response, limit: number) {
  if (!response.body) throw new Error('缺少文档内容。')
  const reader = response.body.getReader(),
    decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const next = await reader.read()
      if (next.done) {
        text += decoder.decode()
        break
      }
      text += decoder.decode(next.value, { stream: true })
    }
    return text.slice(0, limit)
  } finally {
    await reader.cancel()
  }
}
export function readTime(value: unknown) {
  const text = required(value)
  if (!/(?:Z|[+-]\d\d:\d\d)$/iu.test(text) || !Number.isFinite(Date.parse(text))) throw new Error('时间须带时区。')
  return new Date(text).toISOString()
}
