// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { app } from 'electron'
import { homedir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ProviderQuotaReading } from '@shared/providers/providerQuota'
import { fetchProviderQuotaJson, ProviderQuotaError } from './provider-quota-adapters'
import { resolveCliSpawnCommand, terminateChildProcess } from '../cli/process-utils'

export interface ClaudeQuotaCredentials { access: string; identity: string; expiresAt?: number; refreshable?: boolean }

/** Read only the selected CLI profile. Claude remains the sole refresh-token writer. */
export function readClaudeQuotaCredentials(env: NodeJS.ProcessEnv = process.env, home = homedir()): ClaudeQuotaCredentials | null {
  if (process.platform === 'win32') env = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.replace(/\/+$/, '') !== 'https://api.anthropic.com')) {
    throw new ProviderQuotaError('not_integrated', 'not_integrated')
  }
  const directory = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')
  for (const name of ['.credentials.json', 'credentials.json']) {
    const filename = path.join(directory, name)
    let text: string
    try { text = readFileSync(filename, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new ProviderQuotaError('credentials_invalid', 'sign_in_required')
    }
    try {
      const document: unknown = JSON.parse(text)
      const oauth = document && typeof document === 'object' && !Array.isArray(document) ? (document as Record<string, unknown>).claudeAiOauth : undefined
      if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) throw new Error('missing OAuth')
      const value = oauth as Record<string, unknown>
      if (typeof value.accessToken !== 'string' || !value.accessToken.trim()) throw new Error('missing access token')
      // Opaque CLI tokens have no dependable account id. Invalidate the cached
      // observation on token replacement rather than carry it to another login.
      return { access: value.accessToken, identity: createHash('sha256').update(path.resolve(filename)).update('\0').update(value.accessToken).digest('hex'), refreshable: typeof value.refreshToken === 'string' && Boolean(value.refreshToken.trim()), ...(typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) ? { expiresAt: value.expiresAt } : {}) }
    } catch { throw new ProviderQuotaError('credentials_invalid', 'sign_in_required') }
  }
  return null
}

export async function readClaudeQuota(transport: typeof fetch, credentials: ClaudeQuotaCredentials, now = Date.now(), signal?: AbortSignal): Promise<ProviderQuotaReading> {
  const expired = () => new ProviderQuotaError('credentials_expired', credentials.refreshable ? 'refresh_required' : 'sign_in_required')
  if (credentials.expiresAt !== undefined && credentials.expiresAt <= now) throw expired()
  let raw: unknown
  try { raw = await fetchProviderQuotaJson('https://api.anthropic.com/api/oauth/usage', transport, { Authorization: `Bearer ${credentials.access}`, 'anthropic-beta': 'oauth-2025-04-20' }, signal) }
  catch (error) { if (error instanceof ProviderQuotaError && error.reason === 'sign_in_required' && credentials.refreshable) throw expired(); throw error }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProviderQuotaError('invalid_response')
  const value = raw as Record<string, unknown>, reading: ProviderQuotaReading = { balances: [], windows: [] }
  for (const [id, durationSeconds] of [['five_hour', 18000], ['seven_day', 604800], ['seven_day_opus', 604800], ['seven_day_sonnet', 604800], ['seven_day_cowork', 604800], ['seven_day_routines', 604800]] as const) {
    const entry = value[id]
    if (entry == null) continue
    if (typeof entry !== 'object' || Array.isArray(entry)) throw new ProviderQuotaError('invalid_response')
    const window = entry as Record<string, unknown>
    if (window.utilization == null) continue
    if (typeof window.utilization !== 'number' || !Number.isFinite(window.utilization) || window.utilization < 0) throw new ProviderQuotaError('invalid_response')
    const resetsAt = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : NaN
    reading.windows.push({ id, usedPercent: window.utilization, durationSeconds, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) })
  }
  if (!reading.windows.length) throw new ProviderQuotaError('not_reported')
  return reading
}

/** Explicit user recovery only. The installed CLI owns refresh, locking and
 * credential persistence; /usage is a built-in command, not an agent prompt. */
export async function refreshClaudeQuotaCredentials(env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const credentials = readClaudeQuotaCredentials(env)
  if (!credentials?.refreshable) throw new ProviderQuotaError('sign_in_required', 'sign_in_required')
  mkdirSync(cwd, { recursive: true })
  const invocation = resolveCliSpawnCommand('claude', [
    '--safe-mode', '--no-chrome', '--print', '/usage', '--output-format', 'json',
    '--no-session-persistence', '--tools', '',
    '--settings', JSON.stringify({ remoteControlAtStartup: false, disableDeepLinkRegistration: 'disable' }),
  ])
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const child = spawn(invocation.command, invocation.args, { cwd, env, shell: false, windowsHide: true, stdio: 'ignore' })
    const finish = (error?: ProviderQuotaError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      app?.removeListener('will-quit', cancel)
      if (error) reject(error); else resolve()
    }
    // This bounds one non-interactive authentication probe, not user work.
    const cancel = () => { terminateChildProcess(child); finish(new ProviderQuotaError('cli_refresh_failed', 'refresh_required')) }
    const timer = setTimeout(cancel, 30_000)
    app?.once('will-quit', cancel)
    child.once('error', () => finish(new ProviderQuotaError('cli_refresh_unavailable', 'refresh_required')))
    child.once('close', code => finish(code === 0 ? undefined : new ProviderQuotaError('cli_refresh_failed', 'refresh_required')))
  })
  const updated = readClaudeQuotaCredentials(env)
  if (!updated || (updated.expiresAt !== undefined && updated.expiresAt <= Date.now())) throw new ProviderQuotaError('cli_refresh_failed', 'refresh_required')
}
