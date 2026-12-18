// SPDX-License-Identifier: MPL-2.0
/**
 * CLI Detector — 检测 Claude Code / Codex / Grok Build 的安装、版本和认证状态
 *
 * 通过 spawn 子进程执行 --version 命令检测安装状态，
 * 通过环境变量和配置文件检测认证状态。
 */

import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import path from 'path'
import { stripVTControlCharacters } from 'node:util'
import { clearCliSpawnCommandCache, resolveCliSpawnCommand } from './process-utils'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from './runtime-locale-guard-port'
import {
  classifyClaudeStatusFailure,
  classifyCodexStatusFailure,
  classifyGrokModelsFailure,
  type CliRuntimeHealthProjection,
} from './cli-runtime-health'
import type { CliRuntimeHealth } from '@shared/providers/cliRuntimeHealth'
import type { ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { probeCodexAppServer } from './codex-app-server-preflight'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CliDetectionResult {
  id: string
  name: string
  installed: boolean
  available: boolean
  version?: string
  authType?: string
  authStatus?: string
  subscriptionType?: string
  /** Executable/config/protocol/auth readiness. Credential presence alone never means ready. */
  runtimeHealth: CliRuntimeHealth
  healthMessage?: string
  credentialPresent?: boolean
  /** Models returned by the same CLI probe, when it also owns discovery. */
  models?: ProviderCatalogModel[]
}

interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

type AuthDetectionResult = Pick<CliDetectionResult, 'authType' | 'authStatus' | 'subscriptionType'>
type CodexAuthDetectionResult = AuthDetectionResult
  & CliRuntimeHealthProjection
  & Pick<CliDetectionResult, 'credentialPresent'>

const CODEX_CHATGPT_PLAN_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bplus\b/i, label: 'ChatGPT Plus' },
  { pattern: /\bpro\b/i, label: 'ChatGPT Pro' },
  { pattern: /\b(?:business|team)\b/i, label: 'ChatGPT Business' },
  { pattern: /\benterprise\b/i, label: 'ChatGPT Enterprise' },
  { pattern: /\b(?:edu|education)\b/i, label: 'ChatGPT Edu' },
  { pattern: /\bgo\b/i, label: 'ChatGPT Go' },
  { pattern: /\bfree\b/i, label: 'ChatGPT Free' },
]

export function inferCodexChatGptPlan(output: string): string | undefined {
  if (!/chatgpt|subscription/i.test(output)) return undefined

  for (const plan of CODEX_CHATGPT_PLAN_PATTERNS) {
    if (plan.pattern.test(output)) return plan.label
  }

  return 'ChatGPT'
}

export function parseCodexLoginStatusAuth(output: string): AuthDetectionResult | null {
  const normalized = output.replace(/\s+/g, ' ').trim()
  if (!normalized) return null

  const lower = normalized.toLowerCase()

  if (
    /\bnot\s+logged\s+in\b/.test(lower)
    || /\blogged\s+out\b/.test(lower)
    || lower.includes('unauthorized')
    || lower.includes('unauthenticated')
    || /\bno\s+api\s*key\b/.test(lower)
    || /\bmissing\s+api\s*key\b/.test(lower)
  ) {
    return { authType: 'none', authStatus: 'none' }
  }

  if (/\bapi\s*key\b/i.test(normalized) || /\bopenai_api_key\b/i.test(normalized)) {
    return { authType: 'api_key', authStatus: 'api_key' }
  }

  const chatGptPlan = inferCodexChatGptPlan(normalized)
  if (chatGptPlan) {
    return {
      authType: 'subscription',
      authStatus: 'logged_in',
      subscriptionType: chatGptPlan,
    }
  }

  if (
    /\blogged\s+in\b/i.test(normalized)
    || /\bsigned\s+in\b/i.test(normalized)
    || /\bauthenticated\b/i.test(normalized)
    || /\boauth\b/i.test(normalized)
  ) {
    return { authType: 'oauth', authStatus: 'logged_in' }
  }

  return null
}

export function parseClaudeAuthStatus(output: string): AuthDetectionResult | null {
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  if (start < 0 || end < start) return null

  try {
    const payload = JSON.parse(output.slice(start, end + 1)) as {
      loggedIn?: unknown
      authMethod?: unknown
      subscriptionType?: unknown
    }
    if (typeof payload.loggedIn !== 'boolean') return null
    if (!payload.loggedIn) {
      return { authType: 'none', authStatus: 'none' }
    }

    const authMethod = typeof payload.authMethod === 'string'
      ? payload.authMethod
      : 'unknown'
    const subscriptionType = typeof payload.subscriptionType === 'string'
      ? payload.subscriptionType
      : undefined
    if (authMethod === 'claude.ai') {
      return {
        authType: 'subscription',
        authStatus: 'logged_in',
        ...(subscriptionType ? { subscriptionType } : {}),
      }
    }
    if (authMethod === 'api_key' || authMethod === 'api_key_helper') {
      return { authType: 'api_key', authStatus: 'api_key' }
    }
    return {
      authType: authMethod,
      authStatus: 'logged_in',
      ...(subscriptionType ? { subscriptionType } : {}),
    }
  } catch {
    return null
  }
}

export function parseGrokModelsAuth(output: string): AuthDetectionResult | null {
  if (/^You are not authenticated\./im.test(output)) {
    return { authType: 'none', authStatus: 'none' }
  }
  if (/^You are using XAI_API_KEY\./im.test(output)) {
    return { authType: 'api_key', authStatus: 'api_key' }
  }
  if (/^You are logged in with .+\./im.test(output)) {
    return { authType: 'oauth', authStatus: 'logged_in' }
  }
  if (/^Model '.+' is using its own API key\./im.test(output)) {
    return { authType: 'model_api_key', authStatus: 'api_key' }
  }
  if (/^You are authenticated via deployment key\./im.test(output)) {
    return { authType: 'deployment_key', authStatus: 'api_key' }
  }
  return null
}

function parseGrokModelCatalog(output: string): ProviderCatalogModel[] {
  const lines = output.split(/\r?\n/).map(line => line.trim())
  const header = lines.indexOf('Available models:')
  if (header < 0) return []
  const models = new Map<string, ProviderCatalogModel>()
  for (const line of lines.slice(header + 1)) {
    if (!line) continue
    const match = /^[*-]\s+(\S+)(?:\s+\(default\))?$/.exec(line)
    if (!match) break
    const id = match[1]
    // The command reports IDs only; it does not advertise context or reasoning metadata.
    models.set(id, { id, displayName: id, provider: 'xai', supportsThinking: false, contextWindowStatus: 'unknown' })
  }
  return [...models.values()]
}

// ---------------------------------------------------------------------------
// CliDetector
// ---------------------------------------------------------------------------

export class CliDetector {
  private readonly timeout: number

  constructor(timeout = 15000) {
    this.timeout = timeout
  }

  /** 并行检测所有 CLI */
  async detectAll(): Promise<CliDetectionResult[]> {
    clearCliSpawnCommandCache('claude')
    clearCliSpawnCommandCache('codex')
    clearCliSpawnCommandCache('grok')

    const results = await Promise.allSettled([
      this.detectClaude(),
      this.detectCodex(),
      this.detectGrokBuild(),
    ])

    return results.map((r) =>
      r.status === 'fulfilled'
        ? r.value
        : {
            id: 'unknown',
            name: 'Unknown',
            installed: false,
            available: false,
            runtimeHealth: 'runtime_unavailable',
          },
    )
  }

  /** 按 ID 检测单个 CLI */
  async detectOne(cliId: string): Promise<CliDetectionResult> {
    switch (cliId) {
      case 'claude_code':
        clearCliSpawnCommandCache('claude')
        return this.detectClaude()
      case 'codex':
        clearCliSpawnCommandCache('codex')
        return this.detectCodex()
      case 'grok_build':
        clearCliSpawnCommandCache('grok')
        return this.detectGrokBuild()
      default:
        return {
          id: cliId,
          name: cliId,
          installed: false,
          available: false,
          runtimeHealth: 'not_installed',
        }
    }
  }

  // ─── Claude Code ───

  async detectClaude(): Promise<CliDetectionResult> {
    const base: CliDetectionResult = {
      id: 'claude_code',
      name: 'Claude Code',
      installed: false,
      available: false,
      runtimeHealth: 'not_installed',
    }

    try {
      // 1. 检测安装 + 版本
      const versionResult = await this.runCommand('claude', ['--version'])
      if (versionResult.exitCode !== 0) return base

      base.installed = true
      base.version = this.parseVersion(versionResult.stdout)
      base.runtimeHealth = 'auth_missing'

      // 2. 使用 Claude Code 自己的结构化认证命令作为唯一运行时真相。
      // 凭据文件只投影“存在”，不能证明当前版本、配置和认证链可运行。
      const credentialPresent = Boolean(process.env.ANTHROPIC_API_KEY)
        || this.hasClaudeOAuthCredentials()
      const statusResult = await this.runCommand('claude', ['auth', 'status', '--json'])
      const statusOutput = `${statusResult.stdout}\n${statusResult.stderr}`
      const auth = parseClaudeAuthStatus(statusOutput)
      base.credentialPresent = credentialPresent
      if (auth) {
        base.authType = auth.authType
        base.authStatus = auth.authStatus
        base.subscriptionType = auth.subscriptionType
        base.available = auth.authStatus === 'logged_in' || auth.authStatus === 'api_key'
        base.runtimeHealth = base.available ? 'ready' : 'auth_missing'
      } else if (statusResult.exitCode !== 0) {
        base.authType = process.env.ANTHROPIC_API_KEY
          ? 'api_key'
          : credentialPresent
            ? 'oauth'
            : 'none'
        base.authStatus = credentialPresent ? 'credentials_present' : 'none'
        const health = classifyClaudeStatusFailure(statusOutput)
        base.runtimeHealth = health.runtimeHealth
        base.healthMessage = health.healthMessage
      } else {
        base.authType = credentialPresent ? 'oauth' : 'none'
        base.authStatus = credentialPresent ? 'credentials_present' : 'none'
        base.runtimeHealth = 'protocol_incompatible'
        base.healthMessage = 'Claude auth status returned an unrecognized response.'
      }
    } catch {
      // 检测失败，返回 not installed
    }

    return base
  }

  // ─── Codex ───

  async detectCodex(): Promise<CliDetectionResult> {
    const base: CliDetectionResult = {
      id: 'codex',
      name: 'Codex',
      installed: false,
      available: false,
      runtimeHealth: 'not_installed',
    }

    try {
      // 1. 检测安装 + 版本
      const versionResult = await this.runCommand('codex', ['--version'])
      if (versionResult.exitCode !== 0) return base

      base.installed = true
      base.version = this.parseVersion(versionResult.stdout)
      base.runtimeHealth = 'auth_missing'

      // 2. 检测认证
      const auth = await this.detectCodexAuth()
      base.authType = auth.authType
      base.authStatus = auth.authStatus
      base.subscriptionType = auth.subscriptionType
      base.runtimeHealth = auth.runtimeHealth
      base.healthMessage = auth.healthMessage
      base.credentialPresent = auth.credentialPresent

      if (auth.runtimeHealth === 'ready') {
        const protocol = await probeCodexAppServer(Math.min(this.timeout, 8_000))
        base.runtimeHealth = protocol.runtimeHealth
        base.healthMessage = protocol.healthMessage
      }
      base.available = base.runtimeHealth === 'ready'
    } catch {
      // 检测失败，返回 not installed
    }

    return base
  }

  // ─── Grok Build ───

  async detectGrokBuild(): Promise<CliDetectionResult> {
    const base: CliDetectionResult = {
      id: 'grok_build',
      name: 'Grok Build',
      installed: false,
      available: false,
      runtimeHealth: 'not_installed',
    }

    try {
      const versionResult = await this.runCommand('grok', ['--version'])
      if (versionResult.exitCode !== 0) return base

      base.installed = true
      base.version = this.parseVersion(versionResult.stdout)
      base.runtimeHealth = 'auth_missing'

      // `grok models` is Grok Build's own non-interactive auth projection and
      // performs the same ACP initialize used by its mature client path.
      const credentialPresent = Boolean(process.env.XAI_API_KEY)
        || this.hasGrokBuildCredentials()
      const modelsResult = await this.runCommand('grok', ['models'])
      const modelsOutput = stripVTControlCharacters(`${modelsResult.stdout}\n${modelsResult.stderr}`)
      const auth = parseGrokModelsAuth(modelsOutput)
      base.credentialPresent = credentialPresent
      if (modelsResult.exitCode !== 0) {
        base.authType = process.env.XAI_API_KEY
          ? 'api_key'
          : credentialPresent
            ? 'oauth'
            : 'none'
        base.authStatus = credentialPresent ? 'credentials_present' : 'none'
        const health = classifyGrokModelsFailure(modelsOutput)
        base.runtimeHealth = health.runtimeHealth
        base.healthMessage = health.healthMessage
      } else if (auth) {
        base.models = parseGrokModelCatalog(stripVTControlCharacters(modelsResult.stdout))
        base.authType = auth.authType
        base.authStatus = auth.authStatus
        base.available = auth.authStatus === 'logged_in' || auth.authStatus === 'api_key'
        base.runtimeHealth = base.available ? 'ready' : 'auth_missing'
      } else {
        base.authType = credentialPresent ? 'oauth' : 'none'
        base.authStatus = credentialPresent ? 'credentials_present' : 'none'
        base.runtimeHealth = 'protocol_incompatible'
        base.healthMessage = 'Grok models returned an unrecognized authentication status.'
      }
    } catch {
      // 检测失败，返回 not installed
    }

    return base
  }

  // ─── Helpers ───

  /** 执行命令并返回结果，带超时 */
  private runCommand(cmd: string, args: string[]): Promise<CommandResult> {
    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      const invocation = resolveCliSpawnCommand(cmd, args)
      const localeGuard = createRuntimeProcessLocaleGuard()
      const stdoutDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)
      const stderrDecoder = createRuntimeOutputDecoder(localeGuard.snapshot)

      const proc = spawn(invocation.command, invocation.args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: localeGuard.env,
      })

      proc.stdout?.on('data', (data: Buffer) => { stdout += stdoutDecoder.decode(data) })
      proc.stderr?.on('data', (data: Buffer) => { stderr += stderrDecoder.decode(data) })

      const finish = (exitCode: number) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve({
          stdout: (stdout + stdoutDecoder.flush()).trim(),
          stderr: (stderr + stderrDecoder.flush()).trim(),
          exitCode,
        })
      }

      proc.on('close', (code) => finish(code ?? -1))
      proc.on('error', () => finish(-1))

      // 超时强制终止
      const killTimer = setTimeout(() => {
        if (settled) return
        try {
          if (process.platform === 'win32' && proc.pid) {
            spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
              shell: false,
              windowsHide: true,
              stdio: 'ignore',
            })
          } else {
            proc.kill('SIGTERM')
          }
        } catch {
          // kill 失败不影响
        }
        finish(-1)
      }, this.timeout)
    })
  }

  /** 从 --version 输出中提取版本号 */
  private parseVersion(stdout: string): string | undefined {
    // 匹配常见格式: "1.2.3", "v1.2.3", "cli-name 1.2.3", "cli-name/1.2.3"
    const match = stdout.match(/v?(\d+\.\d+[\w.-]*)/)
    return match?.[1]
  }

  /** 检测 Codex OAuth 凭据文件是否存在（~/.codex/auth.json） */
  private hasCodexCredentials(): boolean {
    const home = homedir()
    const candidates = [
      path.join(home, '.codex', 'auth.json'),
    ]

    if (process.platform === 'win32') {
      const appData = process.env.APPDATA
      if (appData) {
        candidates.push(path.join(appData, 'codex', 'auth.json'))
      }
    }

    return candidates.some((p) => existsSync(p))
  }

  /**
   * 使用 `codex login status` 同时验证配置可解析且认证状态可读取。
   * 凭据文件存在只作为独立事实投影；它不能证明当前 CLI/config/protocol 可运行。
   */
  private async detectCodexAuth(): Promise<CodexAuthDetectionResult> {
    const hasApiKey = Boolean(process.env.OPENAI_API_KEY)
    const credentialPresent = hasApiKey || this.hasCodexCredentials()
    const statusResult = await this.runCommand('codex', ['login', 'status'])
    const output = `${statusResult.stdout}\n${statusResult.stderr}`

    if (statusResult.exitCode !== 0) {
      const health = classifyCodexStatusFailure(output)
      return {
        authType: hasApiKey ? 'api_key' : credentialPresent ? 'oauth' : 'none',
        authStatus: credentialPresent ? 'credentials_present' : 'none',
        ...(credentialPresent && !hasApiKey ? { subscriptionType: 'ChatGPT OAuth' } : {}),
        credentialPresent,
        ...health,
      }
    }

    const parsed = parseCodexLoginStatusAuth(output)
    if (!parsed) {
      return {
        authType: hasApiKey ? 'api_key' : credentialPresent ? 'oauth' : 'none',
        authStatus: credentialPresent ? 'credentials_present' : 'none',
        credentialPresent,
        runtimeHealth: 'protocol_incompatible',
        healthMessage: 'Codex login status returned an unrecognized response.',
      }
    }

    const ready = parsed.authStatus === 'logged_in' || parsed.authStatus === 'api_key'
    return {
      ...parsed,
      credentialPresent: ready || credentialPresent,
      runtimeHealth: ready ? 'ready' : 'auth_missing',
    }
  }

  /** 检测 Claude Code OAuth 凭据文件是否存在 */
  private hasClaudeOAuthCredentials(): boolean {
    const home = homedir()
    const candidates = [
      path.join(home, '.claude', 'credentials.json'),
      path.join(home, '.claude', '.credentials.json'),
      path.join(home, '.claude.json'),
    ]

    // Windows 额外检查 AppData
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA
      if (appData) {
        candidates.push(path.join(appData, 'claude', 'credentials.json'))
      }
    }

    return candidates.some((p) => existsSync(p))
  }

  /** 检测 Grok Build 非交互凭据文件（~/.grok/auth.json）。 */
  private hasGrokBuildCredentials(): boolean {
    return existsSync(path.join(homedir(), '.grok', 'auth.json'))
  }
}
