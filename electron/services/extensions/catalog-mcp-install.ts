// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { inspectExtensionBundle } from './extension-files'
import { marketplaceModeration } from './marketplace-moderation'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { isControlledExternalMcpCommand } from '@shared/assets/mcpStdioLaunch'
import type { PluginManagementResult } from '@shared/contracts/pluginManagement'
import {
  AGENT_PLUGIN_SCHEMA,
  type ChromeDevtoolsMcpConnectionInfo,
  type ChromeDevtoolsMcpMode,
  type ChromeDevtoolsMcpStatus,
} from '@shared/extensions/extensionContracts'
import type { PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'
import { getActiveMarketplaceCatalogEntries } from './marketplace-catalog-service'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerToolBinding,
} from '../harness/mcp/mcp-host-asset-registry'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { callMcpTool } from '../tools/mcp/mcp-server-inspector'
import type { ExtensionManager } from './extension-manager'
import { ExtensionOperationError, isExtensionRecord } from './extension-manifest'

function launcherIndex(command: string, args: readonly string[]) {
  if (command === 'uvx') return 0
  return command === 'npx' ? (args[0] === '-y' || args[0] === '--yes' ? 1 : 0) : -1
}

function requireFixedLauncher(command: string, args: readonly string[]) {
  const index = launcherIndex(command, args)
  const spec = args[index] ?? ''
  if (!/^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(spec)) {
    throw new ExtensionOperationError('unavailable', '市场尚未提供已审核的固定启动包版本。')
  }
  return index
}

const pendingCatalogMcpInstalls = new Map<string, Promise<PluginManagementResult>>()

function isSameLocalDirectory(left: string | undefined, right: string): boolean {
  if (!left) return false
  const resolvedLeft = path.resolve(left)
  const resolvedRight = path.resolve(right)
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight
}

/**
 * Installs (or repairs) a Host-verified `mcp-stdio` marketplace catalog entry
 * by writing its controlled `plugin.json` + `.mcp.json` package under `<appStorage>/catalog-mcp/<id>`.
 */
export async function installCatalogStdioExtension(input: {
  readonly entry: PluginMarketplaceCatalogEntry
  readonly manager: () => ExtensionManager
  readonly changed: () => void | Promise<void>
  readonly catalogStorageRoot?: string
  readonly signal?: AbortSignal
}): Promise<PluginManagementResult> {
  const { entry, manager, changed, signal } = input
  if (entry.source.kind !== 'mcp-stdio' || !isControlledExternalMcpCommand(entry.source.command)) {
    throw new ExtensionOperationError('unavailable', '未找到可用的标准 MCP 目录项。')
  }
  const stdioSource = entry.source
  requireFixedLauncher(stdioSource.command, stdioSource.args)
  const storageRoot = input.catalogStorageRoot ?? path.join(resolveAppStorageBaseDir(), 'catalog-mcp')
  const lockKey = `${path.resolve(storageRoot)}::${entry.id}`
  const inFlight = pendingCatalogMcpInstalls.get(lockKey)
  if (inFlight) return inFlight

  const run = (async (): Promise<PluginManagementResult> => {
    signal?.throwIfAborted()
    const catalogSourceDir = path.join(storageRoot, entry.id)
    const writeCatalogSource = async () => {
      await fs.promises.mkdir(catalogSourceDir, { recursive: true })
      const pluginManifest = {
        $schema: AGENT_PLUGIN_SCHEMA,
        name: entry.packageIds[0] ?? entry.id,
        description: entry.description,
        extensions: {
          'com.hongbaoshu': {
            schemaVersion: 1,
            displayName: entry.name,
          },
        },
      }
      const mcpConfig = {
        mcpServers: {
          [stdioSource.serverKey]: {
            command: stdioSource.command,
            args: [...stdioSource.args],
            ...(stdioSource.env ? { env: { ...stdioSource.env } } : {}),
          },
        },
      }
      await fs.promises.writeFile(path.join(catalogSourceDir, 'plugin.json'), `${JSON.stringify(pluginManifest, null, 2)}\n`, 'utf8')
      await fs.promises.writeFile(path.join(catalogSourceDir, '.mcp.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')
    }

    const existing = (await manager().list()).extensions.find(ext =>
      entry.packageIds.some(pkg => pkg.toLowerCase() === ext.packageId.toLowerCase()),
    )
    let installed = existing
    let saved = false
    if (!installed) {
      await writeCatalogSource()
      signal?.throwIfAborted()
      installed = await manager().installDirectory(catalogSourceDir)
      saved = true
      await changed()
    } else if (
      installed.version === '1.0.0'
      && isSameLocalDirectory(installed.sourceDirectory, catalogSourceDir)
    ) {
      await writeCatalogSource()
      signal?.throwIfAborted()
      installed = await manager().updateDirectory(installed.id, catalogSourceDir, { onlyIfChanged: true })
      saved = true
      await changed()
    }
    let checked: Awaited<ReturnType<ReturnType<typeof manager>['inspectPluginPackage']>>
    try {
      checked = await manager().inspectPluginPackage(installed.id, signal)
    } catch (error) {
      const errCode = error instanceof ExtensionOperationError
        ? error.code
        : (error as NodeJS.ErrnoException | undefined)?.code
      if (errCode !== 'ENOENT' && errCode !== 'not_found' && errCode !== 'invalid_package_path') {
        throw error
      }
      await writeCatalogSource()
      signal?.throwIfAborted()
      installed = await manager().updateDirectory(installed.id, catalogSourceDir)
      saved = true
      await changed()
      checked = await manager().inspectPluginPackage(installed.id, signal)
    }
    return {
      status: 'completed',
      saved,
      installation: {
        installationId: checked.installation.id,
        packageId: checked.installation.packageId,
        name: checked.installation.name,
        version: checked.installation.version,
        enabled: checked.installation.enabled,
        contentDigest: checked.installation.contentDigest,
        components: {
          skills: checked.installation.contributes.skills?.length ?? 0,
          mcp: checked.installation.bundledCapabilities.mcp,
          apps: checked.installation.contributes.apps.length,
          themes: checked.installation.contributes.themes.length,
        },
        diagnostics: [...(checked.installation.diagnostics ?? [])],
      },
      verification: {
        installed: true,
        enabled: checked.installation.enabled,
        integrity: checked.integrity,
        fileCount: checked.fileCount,
        skills: (checked.skills?.assets ?? []).map(item => ({ id: item.asset.id, enabled: item.asset.enabled })),
        mcpServers: (checked.mcp?.assets ?? []).map(item => ({ id: item.asset.id, enabled: item.asset.enabled })),
        inventory: {
          skills: !checked.skills ? 'unknown' : checked.skills.errors.length ? 'partial' : 'complete',
          mcpServers: !checked.mcp ? 'unknown' : checked.mcp.errors.length ? 'partial' : 'complete',
          mcpAvailability: 'unknown',
        },
        execution: 'not_tested',
      },
    }
  })()

  pendingCatalogMcpInstalls.set(lockKey, run)
  try {
    return await run
  } finally {
    if (pendingCatalogMcpInstalls.get(lockKey) === run) {
      pendingCatalogMcpInstalls.delete(lockKey)
    }
  }
}

/**
 * Migrates previously generated `catalog-mcp` stdio wrappers that carried a hardcoded
 * placeholder `"version": "1.0.0"` so their displayed version comes from runtime MCP
 * `serverInfo` instead of a synthetic manifest string. Failures are isolated per entry
 * and preserve existing enabled state, settings, and `.mcp.json`.
 */
export async function reconcileLegacyCatalogStdioExtensions(
  manager: ExtensionManager,
  catalogStorageRoot?: string,
): Promise<void> {
  const storageRoot = catalogStorageRoot ?? path.join(resolveAppStorageBaseDir(), 'catalog-mcp')
  const stdioEntries = getActiveMarketplaceCatalogEntries().filter(entry => entry.source.kind === 'mcp-stdio')
  if (stdioEntries.length === 0) return

  const installed = (await manager.list()).extensions
  for (const ext of installed) {
    if (ext.version !== '1.0.0' || !ext.sourceDirectory) continue
    const entry = stdioEntries.find(candidate =>
      candidate.packageIds.some(pkg => pkg.toLowerCase() === ext.packageId.toLowerCase())
      && isSameLocalDirectory(ext.sourceDirectory, path.join(storageRoot, candidate.id)),
    )
    if (!entry) continue

    const catalogSourceDir = path.join(storageRoot, entry.id)
    const manifestPath = path.join(catalogSourceDir, 'plugin.json')
    try {
      const raw = await fs.promises.readFile(manifestPath, 'utf8')
      const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
      if (!isExtensionRecord(parsed) || parsed.version !== '1.0.0') continue
      const { version: _placeholder, ...nextManifest } = parsed
      await fs.promises.writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8')
      await manager.updateDirectory(ext.id, catalogSourceDir, { onlyIfChanged: true })
    } catch {
      // Isolate per-entry migration failures; retain existing installation and settings.
    }
  }
}


/** Version-only upgrades of unchanged, host-generated wrappers. Never rewrite arbitrary local MCP definitions. */
export async function updateReviewedLaunchers(manager: ExtensionManager, storage = path.join(resolveAppStorageBaseDir(), 'catalog-mcp')) {
  const entries = getActiveMarketplaceCatalogEntries().filter(entry => entry.source.kind === 'mcp-stdio')
  if (!entries.length) return []
  const updated: string[] = []
  for (const item of (await manager.list()).extensions) {
    if (!item.sourceDirectory || !item.enabled || (item.updatePolicy && item.updatePolicy !== 'auto-compatible')) continue
    const entry = entries.find(row => row.packageIds.includes(item.packageId) && isSameLocalDirectory(item.sourceDirectory, path.join(storage, row.id)))
    if (!entry || entry.source.kind !== 'mcp-stdio' || pendingCatalogMcpInstalls.has(path.resolve(storage) + '::' + entry.id)) continue
    const { source } = entry
    try {
      const index = requireFixedLauncher(source.command, source.args)
      const dir = path.join(storage, entry.id)
      const file = path.join(dir, '.mcp.json')
      if ((await inspectExtensionBundle(dir)).contentDigest !== item.contentDigest) continue
      const old = await fs.promises.readFile(file, 'utf8')
      const payload: unknown = JSON.parse(old)
      if (!isExtensionRecord(payload) || !isExtensionRecord(payload.mcpServers) || Object.keys(payload.mcpServers).length !== 1) continue
      const server = payload.mcpServers[source.serverKey]
      if (!isExtensionRecord(server) || server.command !== source.command || !Array.isArray(server.args)
        || !isDeepStrictEqual(server.env ?? {}, source.env ?? {})) continue
      const args: unknown[] = [...server.args]
      const previous = args[index], next = source.args[index]!
      if (typeof previous !== 'string' || previous === next || previous.slice(0, previous.lastIndexOf('@')) !== next.slice(0, next.lastIndexOf('@'))) continue
      args[index] = next
      if (!isDeepStrictEqual(args.slice(0, source.args.length), source.args)) continue
      const extra = args.slice(source.args.length)
      if (extra.length && (entry.id !== CHROME_DEVTOOLS_CATALOG_ID || extra.length !== 1
        || typeof extra[0] !== 'string' || !(extra[0] === '--autoConnect' || extra[0].startsWith('--browserUrl=')))) continue
      const checked = await manager.inspectPluginPackage(item.id)
      if (checked.integrity !== 'verified' || checked.installation.generation !== item.generation
        || !isDeepStrictEqual(getActiveMarketplaceCatalogEntries().find(row => row.id === entry.id)?.source, source)
        || await fs.promises.readFile(file, 'utf8') !== old) continue
      server.args = args
      const edited = JSON.stringify(payload, null, 2) + '\n'
      await fs.promises.writeFile(file, edited, 'utf8')
      try {
        await manager.updateDirectory(item.id, dir, { onlyIfChanged: true })
        updated.push(item.name)
      } catch (error) {
        if (await fs.promises.readFile(file, 'utf8') === edited) await fs.promises.writeFile(file, old, 'utf8')
        throw error
      }
    } catch { console.warn('[marketplace] Retaining existing launcher', entry.id) }
  }
  return updated
}

const CHROME_DEVTOOLS_CATALOG_ID = 'chrome-devtools-mcp'
const CHROME_DEVTOOLS_SERVER_KEY = 'chrome-devtools'
const CHROME_DEVTOOLS_FALLBACK_SERVER_ID = 'ext-mcp:chrome-devtools'
const CHROME_DEVTOOLS_BROWSER_URL_ERROR = '仅允许本机回环调试地址（http://127.0.0.1:<端口> 或 http://localhost:<端口>）。'
const CHROME_DEVTOOLS_LOOPBACK_PROBE_TIMEOUT_MS = 1_500
const CHROME_DEVTOOLS_LOOPBACK_PROBE_MAX_BYTES = 256 * 1024

interface ChromeDevtoolsTargetProbeResult {
  readonly ready: boolean
  readonly fingerprint: string
  readonly summary: string
  readonly detail?: string
  readonly targetPort?: number
  readonly browserVersion?: string
}

interface ChromeDevtoolsVerificationRecord {
  readonly configKey: string
  readonly targetFingerprint: string
  readonly state: 'connected' | 'error'
  readonly checkedAt: string
  readonly detail?: string
  readonly targetPort?: number
  readonly browserVersion?: string
  readonly pageCount?: number
}

export interface ChromeDevtoolsMcpToolTestResult {
  readonly ok: boolean
  readonly pageCount?: number
  readonly error?: string
}

export type ChromeDevtoolsMcpConnectionRunner = (input: {
  readonly serverId: string
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly signal?: AbortSignal
}) => Promise<ChromeDevtoolsMcpToolTestResult>

const chromeDevtoolsVerificationCache = new Map<string, ChromeDevtoolsVerificationRecord>()

function buildChromeDevtoolsConfigKey(mode: ChromeDevtoolsMcpMode, browserUrl?: string): string {
  return mode === 'browserUrl' ? `${mode}:${browserUrl ?? ''}` : mode
}

export function resolveDefaultChromeUserDataDir(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(localAppData, 'Google', 'Chrome', 'User Data')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
  }
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config')
  return path.join(configHome, 'google-chrome')
}

async function probeAutoConnectTarget(chromeUserDataDir?: string): Promise<ChromeDevtoolsTargetProbeResult> {
  const userDataDir = chromeUserDataDir ?? resolveDefaultChromeUserDataDir()
  const activePortFile = path.join(userDataDir, 'DevToolsActivePort')
  let raw: string
  try {
    raw = await fs.promises.readFile(activePortFile, 'utf8')
  } catch {
    return {
      ready: false,
      fingerprint: `autoConnect:missing:${activePortFile}`,
      summary: '未检测到 Chrome 远程调试入口',
      detail: '尚未在 Chrome 配置目录找到 DevToolsActivePort。请先在 Chrome 地址栏打开 chrome://inspect/#remote-debugging 并开启远程调试，然后点击「测试连接」。',
    }
  }
  const lines = raw
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  const portRaw = lines[0] ?? ''
  const wsPath = lines[1] ?? ''
  const port = /^\d+$/u.test(portRaw) ? Number(portRaw) : NaN
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !wsPath.startsWith('/') || /\s/u.test(wsPath)) {
    return {
      ready: false,
      fingerprint: `autoConnect:invalid:${activePortFile}`,
      summary: 'Chrome 远程调试入口无效',
      detail: 'DevToolsActivePort 内容无法解析。请重新在 Chrome 打开 chrome://inspect/#remote-debugging 确认远程调试已开启。',
    }
  }
  return {
    ready: true,
    fingerprint: `autoConnect:${port}:${wsPath}`,
    targetPort: port,
    summary: `已检测到 Chrome 调试入口（端口 ${port}，待验证连接）`,
    detail: '点击「测试连接」并在 Chrome 弹出的远程调试授权提示中点击「允许」，确认端到端真正连通。',
  }
}

async function probeLoopbackBrowserUrlTarget(browserUrl: string): Promise<ChromeDevtoolsTargetProbeResult> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(validateChromeDevtoolsBrowserUrl(browserUrl))
  } catch {
    return {
      ready: false,
      fingerprint: `browserUrl:invalid:${browserUrl}`,
      summary: '调试地址无效',
      detail: CHROME_DEVTOOLS_BROWSER_URL_ERROR,
    }
  }
  const targetOrigin = parsedUrl.origin
  const port = Number(parsedUrl.port)
  const endpoint = new URL('/json/version', targetOrigin)

  const response = await new Promise<
    | { ok: true; statusCode: number; body: string }
    | { ok: false; message: string }
  >((resolve) => {
    let settled = false
    const finish = (outcome: { ok: true; statusCode: number; body: string } | { ok: false; message: string }) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    const req = http.get(
      {
        hostname: endpoint.hostname,
        port,
        path: endpoint.pathname,
        timeout: CHROME_DEVTOOLS_LOOPBACK_PROBE_TIMEOUT_MS,
        headers: { Accept: 'application/json' },
      },
      res => {
        const chunks: Buffer[] = []
        let totalBytes = 0
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes <= CHROME_DEVTOOLS_LOOPBACK_PROBE_MAX_BYTES) {
            chunks.push(chunk)
          }
        })
        res.on('end', () => {
          finish({
            ok: true,
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', error => finish({ ok: false, message: error.message }))
      },
    )
    req.on('timeout', () => {
      req.destroy()
      finish({ ok: false, message: '连接超时' })
    })
    req.on('error', error => finish({ ok: false, message: error.message }))
  })

  if (!response.ok) {
    return {
      ready: false,
      fingerprint: `browserUrl:unreachable:${targetOrigin}`,
      targetPort: port,
      summary: '本机调试端口未响应',
      detail: `无法访问 ${targetOrigin}/json/version（${response.message}）。请确认 Chrome 已带 --remote-debugging-port=${port} 启动。`,
    }
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    return {
      ready: false,
      fingerprint: `browserUrl:http-${response.statusCode}:${targetOrigin}`,
      targetPort: port,
      summary: '本机调试端口返回异常',
      detail: `${targetOrigin}/json/version 返回 HTTP ${response.statusCode}，请确认该端口为 Chrome 远程调试端点。`,
    }
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(response.body)
  } catch {
    return {
      ready: false,
      fingerprint: `browserUrl:bad-json:${targetOrigin}`,
      targetPort: port,
      summary: '调试端口响应格式异常',
      detail: `${targetOrigin}/json/version 未返回有效的 Chrome DevTools 元数据。`,
    }
  }
  const wsUrl = isExtensionRecord(parsedJson) && typeof parsedJson.webSocketDebuggerUrl === 'string'
    ? parsedJson.webSocketDebuggerUrl.trim()
    : ''
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//iu.test(wsUrl)) {
    return {
      ready: false,
      fingerprint: `browserUrl:missing-ws:${targetOrigin}`,
      targetPort: port,
      summary: '调试端口缺少 WebSocket 调试地址',
      detail: `${targetOrigin}/json/version 未返回本机 webSocketDebuggerUrl。`,
    }
  }
  const browserVersion = isExtensionRecord(parsedJson) && typeof parsedJson.Browser === 'string'
    ? parsedJson.Browser.trim() || undefined
    : undefined
  return {
    ready: true,
    fingerprint: `browserUrl:${targetOrigin}:${wsUrl}`,
    targetPort: port,
    ...(browserVersion ? { browserVersion } : {}),
    summary: browserVersion
      ? `已检测到调试端口（${browserVersion}，待验证连接）`
      : `已检测到本机调试端口 ${targetOrigin}（待验证连接）`,
    detail: '点击「测试连接」验证 chrome-devtools-mcp 与该调试端口端到端连通。',
  }
}

async function probeChromeDevtoolsTarget(input: {
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly chromeUserDataDir?: string
}): Promise<ChromeDevtoolsTargetProbeResult> {
  if (input.mode === 'autoConnect') {
    return probeAutoConnectTarget(input.chromeUserDataDir)
  }
  if (input.mode === 'browserUrl') {
    return probeLoopbackBrowserUrlTarget(input.browserUrl ?? '')
  }
  return {
    ready: true,
    fingerprint: 'isolated',
    summary: '已配置独立实例（尚未验证连接）',
    detail: '独立实例将在调用时按需启动，可点击「测试连接」验证本机 Node.js 与 Chrome 运行环境。',
  }
}

function buildChromeDevtoolsConnectionInfo(input: {
  readonly installed: boolean
  readonly enabled: boolean
  readonly serverId?: string
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly probe?: ChromeDevtoolsTargetProbeResult
}): ChromeDevtoolsMcpConnectionInfo {
  if (!input.installed || !input.enabled) {
    return {
      state: 'disabled',
      verified: false,
      summary: '未启用',
    }
  }
  const probe = input.probe
  const configKey = buildChromeDevtoolsConfigKey(input.mode, input.browserUrl)
  const cacheKey = input.serverId ?? CHROME_DEVTOOLS_FALLBACK_SERVER_ID
  const cached = chromeDevtoolsVerificationCache.get(cacheKey)

  if (!probe || !probe.ready) {
    if (cached && cached.configKey === configKey) {
      chromeDevtoolsVerificationCache.delete(cacheKey)
    }
    return {
      state: 'target_missing',
      verified: false,
      summary: probe?.summary ?? '未检测到 Chrome 调试入口',
      ...(probe?.detail ? { detail: probe.detail } : {}),
      ...(probe?.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
    }
  }

  if (cached && cached.configKey === configKey && cached.targetFingerprint === probe.fingerprint) {
    if (cached.state === 'connected') {
      const targetPort = probe.targetPort ?? cached.targetPort
      const browserVersion = probe.browserVersion ?? cached.browserVersion
      const pageCount = cached.pageCount
      const summary = input.mode === 'isolated'
        ? '已验证 · 独立实例可用'
        : input.mode === 'browserUrl'
          ? (pageCount !== undefined ? `已连接 · 本机调试端口（${pageCount} 个页面）` : '已连接 · 本机调试端口')
          : (pageCount !== undefined ? `已连接 · 直连本机 Chrome（${pageCount} 个页面）` : '已连接 · 直连本机 Chrome')
      return {
        state: 'connected',
        verified: true,
        summary,
        ...(cached.detail ? { detail: cached.detail } : {}),
        checkedAt: cached.checkedAt,
        ...(targetPort !== undefined ? { targetPort } : {}),
        ...(browserVersion ? { browserVersion } : {}),
        ...(pageCount !== undefined ? { pageCount } : {}),
      }
    }
    return {
      state: 'error',
      verified: false,
      summary: '连接失败',
      ...(cached.detail ? { detail: cached.detail } : {}),
      checkedAt: cached.checkedAt,
      ...(probe.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
      ...(probe.browserVersion ? { browserVersion: probe.browserVersion } : {}),
    }
  }

  return {
    state: 'target_ready',
    verified: false,
    summary: probe.summary,
    ...(probe.detail ? { detail: probe.detail } : {}),
    ...(probe.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
    ...(probe.browserVersion ? { browserVersion: probe.browserVersion } : {}),
  }
}

function extractMcpContentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map(item => (isExtensionRecord(item) && typeof item.text === 'string' ? item.text.trim() : ''))
    .filter(Boolean)
    .join('\n')
    .trim()
}

function parseListedPagesCount(text: string): number | undefined {
  if (!text) return undefined
  const matches = text
    .split(/\r?\n/u)
    .filter(line => /^\s*\d+:\s+\S/u.test(line))
  return matches.length > 0 ? matches.length : undefined
}

function formatMcpTestFailureDetail(raw: string, mode: ChromeDevtoolsMcpMode): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return mode === 'autoConnect'
      ? '未能连接到本机 Chrome。请确认 Chrome 已在 chrome://inspect/#remote-debugging 开启远程调试，并在弹出授权提示时点击「允许」。'
      : '未能连接到 Chrome DevTools MCP 服务，请检查 Node.js 环境与 Chrome 调试配置。'
  }
  if (/ENOENT|mcp_executable_not_found/iu.test(trimmed)) {
    return `本机未找到可用的 Node.js / npx 运行环境（${trimmed}）。`
  }
  if (/DevToolsActivePort/iu.test(trimmed)) {
    return `未能读取或连接到 Chrome 的 DevToolsActivePort，请确认 Chrome 已开启 chrome://inspect/#remote-debugging（${trimmed}）。`
  }
  if (/ECONNREFUSED|Could not connect/iu.test(trimmed)) {
    return `无法连接到 Chrome 远程调试端口，可能调试端口已关闭或被拒绝（${trimmed}）。`
  }
  if (/timed out|timeout/iu.test(trimmed)) {
    return mode === 'autoConnect'
      ? `等待 Chrome 连接超时，请检查 Chrome 窗口是否弹出了「允许远程调试」确认提示（${trimmed}）。`
      : `连接 Chrome DevTools 超时（${trimmed}）。`
  }
  return trimmed
}

async function runDefaultChromeDevtoolsMcpConnectionCheck(input: {
  readonly serverId: string
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly signal?: AbortSignal
}): Promise<ChromeDevtoolsMcpToolTestResult> {
  let binding: ReturnType<typeof resolveHostMcpServerToolBinding>
  try {
    binding = resolveHostMcpServerToolBinding({ serverId: input.serverId })
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const result = await callMcpTool(binding.asset, 'list_pages', {}, {
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
    signal: input.signal,
  })
  const contentText = extractMcpContentText(result.content)
  if (result.ok && !result.isError) {
    return {
      ok: true,
      pageCount: parseListedPagesCount(contentText),
    }
  }
  const errorDetail = [
    contentText,
    ...result.errors.filter(Boolean),
    result.stderr?.trim() ?? '',
  ].find(Boolean) ?? `chrome-devtools-mcp ${result.status}`
  return {
    ok: false,
    error: errorDetail,
  }
}

export function clearChromeDevtoolsMcpVerificationCache(serverId?: string): void {
  if (serverId) {
    chromeDevtoolsVerificationCache.delete(serverId)
  } else {
    chromeDevtoolsVerificationCache.clear()
  }
}

function findChromeDevtoolsCatalogEntry(): PluginMarketplaceCatalogEntry {
  const entry = getActiveMarketplaceCatalogEntries().find(item => item.id === CHROME_DEVTOOLS_CATALOG_ID)
  if (!entry || entry.source.kind !== 'mcp-stdio' || !isControlledExternalMcpCommand(entry.source.command)) {
    throw new ExtensionOperationError('unavailable', '未找到可用的 Chrome DevTools MCP 目录项。')
  }
  return entry
}

function validateChromeDevtoolsBrowserUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  const trimmed = raw.trim()
  if (!trimmed || /[?#\s]/u.test(trimmed)) {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  const explicitMatch = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)\/?$/iu.exec(trimmed)
  if (!explicitMatch) {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  const portNum = Number(explicitMatch[2])
  if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  const hostname = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== 'http:'
    || (hostname !== '127.0.0.1' && hostname !== 'localhost')
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || parsed.pathname !== '/'
  ) {
    throw new ExtensionOperationError('invalid_manifest', CHROME_DEVTOOLS_BROWSER_URL_ERROR)
  }
  return parsed.origin
}

function parseChromeDevtoolsMcpArgs(args: unknown): { mode: ChromeDevtoolsMcpMode; browserUrl?: string } {
  if (!Array.isArray(args)) return { mode: 'isolated' }
  if (args.some(arg => arg === '--autoConnect')) {
    return { mode: 'autoConnect' }
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string') continue
    if (arg.startsWith('--browserUrl=')) {
      const browserUrl = arg.slice('--browserUrl='.length).trim()
      return { mode: 'browserUrl', ...(browserUrl ? { browserUrl } : {}) }
    }
    if (arg === '--browserUrl' && typeof args[i + 1] === 'string') {
      const browserUrl = (args[i + 1] as string).trim()
      return { mode: 'browserUrl', ...(browserUrl ? { browserUrl } : {}) }
    }
  }
  return { mode: 'isolated' }
}

async function readArgsFromMcpJsonFile(directory: string, serverKey: string): Promise<unknown> {
  try {
    const raw = await fs.promises.readFile(path.join(directory, '.mcp.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
    if (!isExtensionRecord(parsed) || !isExtensionRecord(parsed.mcpServers)) return undefined
    const server = parsed.mcpServers[serverKey]
    if (!isExtensionRecord(server)) return undefined
    return server.args
  } catch {
    return undefined
  }
}

export async function readChromeDevtoolsMcpStatus(input: {
  readonly manager: () => ExtensionManager
  readonly catalogStorageRoot?: string
  readonly chromeUserDataDir?: string
  readonly signal?: AbortSignal
}): Promise<ChromeDevtoolsMcpStatus> {
  const { manager, signal } = input
  const entry = findChromeDevtoolsCatalogEntry()
  const serverKey = entry.source.kind === 'mcp-stdio' ? entry.source.serverKey : CHROME_DEVTOOLS_SERVER_KEY
  const storageRoot = input.catalogStorageRoot ?? path.join(resolveAppStorageBaseDir(), 'catalog-mcp')
  const catalogSourceDir = path.join(storageRoot, entry.id)

  const existing = (await manager().list()).extensions.find(ext =>
    entry.packageIds.some(pkg => pkg.toLowerCase() === ext.packageId.toLowerCase()),
  )
  if (!existing) {
    return {
      installed: false,
      enabled: false,
      mode: 'isolated',
      connection: buildChromeDevtoolsConnectionInfo({
        installed: false,
        enabled: false,
        mode: 'isolated',
      }),
    }
  }

  let args: unknown
  let serverId: string | undefined
  try {
    const checked = await manager().inspectPluginPackage(existing.id, signal)
    const mcpAsset = checked.mcp?.assets.find(item => item.asset.metadata?.extensionServerId === serverKey)
      ?? checked.mcp?.assets[0]
    if (mcpAsset) {
      serverId = mcpAsset.asset.id
      args = mcpAsset.asset.args
    }
  } catch {
    // Fall back to reading `.mcp.json` directly when package inspection is unavailable.
  }

  if (args === undefined && existing.sourceDirectory) {
    args = await readArgsFromMcpJsonFile(existing.sourceDirectory, serverKey)
  }
  if (args === undefined) {
    args = await readArgsFromMcpJsonFile(catalogSourceDir, serverKey)
  }

  const parsed = parseChromeDevtoolsMcpArgs(args)
  const resolvedServerId = serverId ?? CHROME_DEVTOOLS_FALLBACK_SERVER_ID
  const probe = existing.enabled
    ? await probeChromeDevtoolsTarget({
        mode: parsed.mode,
        browserUrl: parsed.browserUrl,
        chromeUserDataDir: input.chromeUserDataDir,
      })
    : undefined
  return {
    installed: true,
    enabled: existing.enabled,
    installationId: existing.id,
    serverId: resolvedServerId,
    mode: parsed.mode,
    ...(parsed.browserUrl ? { browserUrl: parsed.browserUrl } : {}),
    connection: buildChromeDevtoolsConnectionInfo({
      installed: true,
      enabled: existing.enabled,
      serverId: resolvedServerId,
      mode: parsed.mode,
      browserUrl: parsed.browserUrl,
      probe,
    }),
  }
}

export async function configureChromeDevtoolsMcp(input: {
  readonly mode: ChromeDevtoolsMcpMode
  readonly browserUrl?: string
  readonly enabled?: boolean
  readonly manager: () => ExtensionManager
  readonly changed: () => void | Promise<void>
  readonly catalogStorageRoot?: string
  readonly chromeUserDataDir?: string
  readonly signal?: AbortSignal
}): Promise<ChromeDevtoolsMcpStatus> {
  const { mode, manager, changed, signal } = input
  if (mode !== 'autoConnect' && mode !== 'isolated' && mode !== 'browserUrl') {
    throw new ExtensionOperationError('invalid_manifest', '不支持的 Chrome DevTools MCP 连接模式。')
  }
  await marketplaceModeration.refresh()
  const entry = findChromeDevtoolsCatalogEntry()
  if (entry.source.kind !== 'mcp-stdio' || !isControlledExternalMcpCommand(entry.source.command)) {
    throw new ExtensionOperationError('unavailable', '未找到可用的 Chrome DevTools MCP 目录项。')
  }
  const stdioSource = entry.source
  const spec = stdioSource.args[requireFixedLauncher(stdioSource.command, stdioSource.args)]
  if (stdioSource.command !== 'npx' || !spec?.startsWith('chrome-devtools-mcp@')) throw new ExtensionOperationError('unavailable', 'Chrome DevTools 启动包与目录不符。')
  const validatedBrowserUrl = mode === 'browserUrl' ? validateChromeDevtoolsBrowserUrl(input.browserUrl) : undefined
  const args = [...stdioSource.args]
  if (mode === 'autoConnect') args.push('--autoConnect')
  if (mode === 'browserUrl') args.push(`--browserUrl=${validatedBrowserUrl}`)

  const storageRoot = input.catalogStorageRoot ?? path.join(resolveAppStorageBaseDir(), 'catalog-mcp')
  const catalogSourceDir = path.join(storageRoot, entry.id)

  signal?.throwIfAborted()
  await fs.promises.mkdir(catalogSourceDir, { recursive: true })
  const pluginManifest = {
    $schema: AGENT_PLUGIN_SCHEMA,
    name: entry.packageIds[0] ?? entry.id,
    description: entry.description,
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        displayName: entry.name,
      },
    },
  }
  const mcpConfig = {
    mcpServers: {
      [stdioSource.serverKey]: {
        command: stdioSource.command,
        args,
        ...(stdioSource.env ? { env: { ...stdioSource.env } } : {}),
      },
    },
  }
  await fs.promises.writeFile(path.join(catalogSourceDir, 'plugin.json'), `${JSON.stringify(pluginManifest, null, 2)}\n`, 'utf8')
  await fs.promises.writeFile(path.join(catalogSourceDir, '.mcp.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')
  signal?.throwIfAborted()

  const existing = (await manager().list()).extensions.find(ext =>
    entry.packageIds.some(pkg => pkg.toLowerCase() === ext.packageId.toLowerCase()),
  )
  let installed = existing
    ? await manager().updateDirectory(existing.id, catalogSourceDir, { onlyIfChanged: true })
    : await manager().installDirectory(catalogSourceDir)

  if (input.enabled !== undefined && installed.enabled !== input.enabled) {
    installed = await manager().setEnabled(installed.id, input.enabled)
  }

  const checked = await manager().inspectPluginPackage(installed.id, signal)
  const serverIds = (checked.mcp?.assets ?? []).map(item => item.asset.id)
  for (const id of serverIds) {
    chromeDevtoolsVerificationCache.delete(id)
  }
  chromeDevtoolsVerificationCache.delete(CHROME_DEVTOOLS_FALLBACK_SERVER_ID)
  await changed()

  return readChromeDevtoolsMcpStatus({
    manager,
    catalogStorageRoot: storageRoot,
    chromeUserDataDir: input.chromeUserDataDir,
    signal,
  })
}

export async function testChromeDevtoolsMcpConnection(input: {
  readonly manager: () => ExtensionManager
  readonly catalogStorageRoot?: string
  readonly chromeUserDataDir?: string
  readonly signal?: AbortSignal
  readonly runConnectionCheck?: ChromeDevtoolsMcpConnectionRunner
}): Promise<ChromeDevtoolsMcpStatus> {
  const status = await readChromeDevtoolsMcpStatus({
    manager: input.manager,
    catalogStorageRoot: input.catalogStorageRoot,
    chromeUserDataDir: input.chromeUserDataDir,
    signal: input.signal,
  })
  if (!status.installed || !status.enabled) {
    return status
  }

  const serverId = status.serverId ?? CHROME_DEVTOOLS_FALLBACK_SERVER_ID
  const configKey = buildChromeDevtoolsConfigKey(status.mode, status.browserUrl)
  const probe = await probeChromeDevtoolsTarget({
    mode: status.mode,
    browserUrl: status.browserUrl,
    chromeUserDataDir: input.chromeUserDataDir,
  })
  const checkedAt = new Date().toISOString()

  if (!probe.ready) {
    chromeDevtoolsVerificationCache.delete(serverId)
    return {
      ...status,
      connection: {
        state: 'target_missing',
        verified: false,
        summary: probe.summary,
        ...(probe.detail ? { detail: probe.detail } : {}),
        checkedAt,
        ...(probe.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
      },
    }
  }

  const runner = input.runConnectionCheck ?? runDefaultChromeDevtoolsMcpConnectionCheck
  let outcome: ChromeDevtoolsMcpToolTestResult
  try {
    outcome = await runner({
      serverId,
      mode: status.mode,
      browserUrl: status.browserUrl,
      signal: input.signal,
    })
  } catch (error) {
    outcome = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  if (outcome.ok) {
    chromeDevtoolsVerificationCache.set(serverId, {
      configKey,
      targetFingerprint: probe.fingerprint,
      state: 'connected',
      checkedAt,
      ...(probe.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
      ...(probe.browserVersion ? { browserVersion: probe.browserVersion } : {}),
      ...(outcome.pageCount !== undefined ? { pageCount: outcome.pageCount } : {}),
    })
  } else {
    chromeDevtoolsVerificationCache.set(serverId, {
      configKey,
      targetFingerprint: probe.fingerprint,
      state: 'error',
      checkedAt,
      detail: formatMcpTestFailureDetail(outcome.error ?? '', status.mode),
      ...(probe.targetPort !== undefined ? { targetPort: probe.targetPort } : {}),
      ...(probe.browserVersion ? { browserVersion: probe.browserVersion } : {}),
    })
  }

  return {
    ...status,
    connection: buildChromeDevtoolsConnectionInfo({
      installed: status.installed,
      enabled: status.enabled,
      serverId,
      mode: status.mode,
      browserUrl: status.browserUrl,
      probe,
    }),
  }
}
