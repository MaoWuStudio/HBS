// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { record, required } from '../secretary/secretary-store'
import { scopeList } from './connection-scopes'

const execute = promisify(execFile)
async function run(args: string[], signal?: AbortSignal) {
  try {
    return (await execute('gws', args, { windowsHide: true, signal })).stdout
  } catch {
    throw new Error('Google CLI 请求未完成，请检查账号或授权。')
  }
}
export async function googleCliAccount(signal?: AbortSignal) {
  const { stdout } = await execute('gws', ['auth', 'status'], { windowsHide: true, signal }).catch(() => {
    throw new Error('Google CLI 不可用。')
  })
  const status: unknown = JSON.parse(stdout)
  if (!record(status) || status.token_valid !== true) throw new Error('Google CLI 尚未登录。')
  const scopes = scopeList(status.scopes ?? status.scope)
  let email = status.user ?? status.email ?? status.user_email
  if (typeof email !== 'string') {
    const data: unknown = JSON.parse(
      await run(['drive', 'about', 'get', '--params', JSON.stringify({ fields: 'user(emailAddress)' })], signal),
    )
    email = record(data) && record(data.user) && data.user.emailAddress
  }
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))
    throw new Error('无法核对 CLI 账号。')
  return { email, scopes }
}
export async function googleCliFetch(email: string, url: URL, init: RequestInit) {
  const signal = init.signal ?? undefined
  if ((await googleCliAccount(signal)).email !== email) throw new Error('本机 CLI 账号已切换。')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  const params: Record<string, unknown> = {}
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key)
    params[key] = values.length > 1 ? values : values[0]
  }
  let command: string[]
  if (url.hostname === 'gmail.googleapis.com' && parts.slice(0, 4).join('/') === 'gmail/v1/users/me') {
    params.userId = email
    if (parts[4] === 'profile') command = ['gmail', 'users', 'getProfile']
    else if (parts[4] === 'history') command = ['gmail', 'users', 'history', 'list']
    else if (parts[4] === 'messages') {
      if (parts[5] === 'send' && init.method === 'POST') command = ['gmail', 'users', 'messages', 'send']
      else if (parts[5]) {
        params.id = parts[5]
        command = ['gmail', 'users', 'messages', parts[6] === 'modify' ? 'modify' : 'get']
      } else command = ['gmail', 'users', 'messages', 'list']
    } else throw new Error('未知邮件请求。')
  } else if (parts.join('/') === 'calendar/v3/freeBusy') command = ['calendar', 'freebusy', 'query']
  else if (parts.join('/') === 'calendar/v3/calendars/primary/events') {
    params.calendarId = email
    command = ['calendar', 'events', 'list']
  } else if (parts.slice(0, 3).join('/') === 'drive/v3/files') {
    if (parts[3]) params.fileId = parts[3]
    command = ['drive', 'files', parts[4] === 'export' ? 'export' : parts[3] ? 'get' : 'list']
  } else throw new Error('未知的工作区请求。')
  const args = [...command, '--params', JSON.stringify(params)]
  if (init.body) args.push('--json', required(init.body))
  const text = await run(args, signal)
  return new Response(text)
}
