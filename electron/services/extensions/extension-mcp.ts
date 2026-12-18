// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { createHash } from 'node:crypto'
import { mkdirSync, lstatSync, realpathSync } from 'node:fs'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { findMcpNodeScriptArgument } from '@shared/assets/mcpStdioLaunch'
import type { ExtensionDiagnostic, ExtensionSettingValue } from '@shared/extensions/extensionContracts'
import { isExtensionRecord } from './extension-manifest'
import { isInsideExtensionDirectory, isMissingExtensionFile, readExtensionText, readExtensionTextSync, sameExtensionPath } from './extension-files'
import { HOST_MCP_NODE_RUNTIME_ID, listHostMcpTrustedRuntimeProjections, describeHostMcpTrustedRuntime } from '../tools/mcp/mcp-trusted-runtime-authority'

export type PluginMcpDeclaration =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: 'streamable-http'; url: string; headers?: Record<string, string> }

export interface ResolvedPackageMcpSource {
  declarations: Record<string, PluginMcpDeclaration>
  sourceHash: string
  sourceFiles: string[]
}

const RESERVED_ENV_KEYS = new Set([
  'PLUGIN_ROOT',
  'PLUGIN_DATA',
  'CLAUDE_PLUGIN_ROOT',
  'CURSOR_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
])

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw
}

function strings(value: unknown): value is Record<string, string> {
  return isExtensionRecord(value) && Object.values(value).every(item => typeof item === 'string')
}

function isRelativePluginCommand(command: string): boolean {
  return command.startsWith('./')
    || /^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT)\}\//u.test(command)
}

function validateRelativePluginPath(raw: string): boolean {
  const normalized = raw.replace(/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT)\}\//u, './')
  if (!normalized.startsWith('./') || /[\\:\u0000-\u001f]/u.test(normalized)) return false
  const body = normalized.slice(2).replace(/\/+$/u, '')
  if (!body) return false
  return !body.split('/').some(part => !part || part === '.' || part === '..')
}

function validatePluginCwd(cwd: string): boolean {
  if (/[\u0000-\u001f\\:]/u.test(cwd)) return false
  if (cwd === '.' || cwd === './') return true
  const stripped = cwd
    .replace(/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT|PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}(?:\/|$)/u, '')
    .replace(/^\.\//u, '')
    .replace(/\/+$/u, '')
  if (!/^(?:\.(?:\/|$)|\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT|PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}(?:\/|$))/u.test(cwd)) {
    return false
  }
  if (!stripped) return true
  return !stripped.split('/').some(part => !part || part === '.' || part === '..')
}

function previewInterpolatedString(raw: string, fallbackPlaceholder = 'placeholder'): string {
  return raw.replace(/\$\{([^}]+)\}/gu, (_match, expr: string) => {
    const idx = expr.indexOf(':-')
    if (idx >= 0) return expr.slice(idx + 2)
    return fallbackPlaceholder
  })
}

function findNodeScriptArgIndex(args: readonly string[]): number | undefined {
  const flagsTakingValue = new Set([
    '-r',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '-C',
    '--conditions',
    '--env-file',
    '--env-file-if-exists',
  ])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (flagsTakingValue.has(arg)) {
      index += 1
      continue
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') return undefined
    if (arg.startsWith('-')) continue
    return index
  }
  return undefined
}

function extractMcpServerRecords(
  value: Record<string, unknown>,
  error: (component: string, message: string) => void,
): Record<string, unknown> | null {
  if ('mcpServers' in value) {
    if (!isExtensionRecord(value.mcpServers)) {
      error('mcp', 'mcpServers must be an object of MCP server declarations.')
      return null
    }
    return value.mcpServers
  }
  if (
    'servers' in value
    && isExtensionRecord(value.servers)
    && !('command' in value.servers)
    && !('url' in value.servers)
    && !('serverUrl' in value.servers)
    && !('httpUrl' in value.servers)
    && Object.keys(value).every(key => key === '$schema' || key === 'servers' || key === 'inputs')
  ) {
    return value.servers
  }
  const flat: Record<string, unknown> = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    if (key === '$schema') continue
    flat[key] = item
  }
  return flat
}

/** Each invalid server is isolated; no HBS runtime fields or credential references come from the package. */
export function parsePluginMcp(value: unknown, diagnostics: ExtensionDiagnostic[]): Record<string, PluginMcpDeclaration> {
  const error = (component: string, message: string) => diagnostics.push({ component, severity: 'error', code: 'invalid_mcp_component', message })
  if (!isExtensionRecord(value)) {
    error('mcp', 'MCP configuration must be a JSON object.')
    return {}
  }
  if (typeof value.$schema === 'string' && value.$schema.startsWith('https://agent-plugins.org/schemas/2.')) {
    error('mcp', `Unsupported Agent Plugins MCP schema: ${value.$schema}`)
    return {}
  }
  const servers = extractMcpServerRecords(value, error)
  if (!servers) return {}

  const result: Record<string, PluginMcpDeclaration> = Object.create(null)
  for (const [id, entry] of Object.entries(servers)) {
    try {
      if (!id.trim() || !isExtensionRecord(entry)) throw new Error('Server must be an object.')
      const rawType = typeof entry.type === 'string'
        ? entry.type.trim().toLowerCase()
        : typeof entry.transport === 'string'
          ? entry.transport.trim().toLowerCase()
          : undefined
      const rawUrl = typeof entry.url === 'string'
        ? entry.url
        : typeof entry.serverUrl === 'string'
          ? entry.serverUrl
          : typeof entry.httpUrl === 'string'
            ? entry.httpUrl
            : undefined
      const rawCommand = entry.command

      if (
        rawType === 'streamable-http'
        || rawType === 'streamablehttp'
        || rawType === 'streamable_http'
        || rawType === 'http'
        || (rawType === undefined && rawUrl !== undefined)
      ) {
        if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\u0000-\u001f]/u.test(rawUrl)) {
          throw new Error('Invalid Streamable HTTP URL.')
        }
        const rawHeaders = entry.headers ?? entry.httpHeaders
        if (rawHeaders !== undefined && !strings(rawHeaders)) {
          throw new Error('Invalid Streamable HTTP headers.')
        }
        const trimmedUrl = rawUrl.trim()
        const startsWithVar = trimmedUrl.startsWith('${')
        const previewUrl = previewInterpolatedString(
          trimmedUrl,
          startsWithVar ? 'https://placeholder.example/mcp' : 'placeholder',
        )
        if (!startsWithVar) {
          const parsedUrl = new URL(previewUrl)
          if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
            throw new Error('Invalid MCP URL.')
          }
        }
        const names = new Set<string>()
        let normalizedHeaders: Record<string, string> | undefined
        if (rawHeaders) {
          normalizedHeaders = {}
          for (const [name, content] of Object.entries(rawHeaders)) {
            if (!HTTP_HEADER_NAME_RE.test(name) || /[\0\r\n]/u.test(content)) {
              throw new Error('Invalid HTTP header.')
            }
            if (names.has(name.toLowerCase())) throw new Error('Duplicate HTTP header name.')
            names.add(name.toLowerCase())
            normalizedHeaders[name] = content
          }
        }
        result[id] = {
          type: 'streamable-http',
          url: rawUrl.trim(),
          ...(normalizedHeaders && Object.keys(normalizedHeaders).length > 0 ? { headers: normalizedHeaders } : {}),
        }
      } else if (rawType === 'stdio' || (rawType === undefined && rawCommand !== undefined)) {
        if (typeof rawCommand !== 'string' || !rawCommand.trim() || /[\u0000-\u001f]/u.test(rawCommand)) {
          throw new Error('Invalid stdio command.')
        }
        const cmd = rawCommand.trim()
        const validCommand = isRelativePluginCommand(cmd)
          ? validateRelativePluginPath(cmd)
          : !/[/\\:$]/u.test(cmd)
        if (!validCommand) {
          throw new Error('Invalid stdio command path.')
        }
        if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some(item => typeof item !== 'string' || item.includes('\0')))) {
          throw new Error('Invalid stdio arguments.')
        }
        if (
          entry.env !== undefined
          && (!strings(entry.env) || Object.keys(entry.env).some(key => RESERVED_ENV_KEYS.has(key.toUpperCase())))
        ) {
          throw new Error('Invalid stdio environment or reserved environment override.')
        }
        if (entry.cwd !== undefined && (typeof entry.cwd !== 'string' || !validatePluginCwd(entry.cwd))) {
          throw new Error('Invalid stdio cwd.')
        }
        result[id] = {
          type: 'stdio',
          command: cmd,
          ...(entry.args !== undefined ? { args: [...(entry.args as string[])] } : {}),
          ...(entry.env !== undefined ? { env: { ...(entry.env as Record<string, string>) } } : {}),
          ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
        }
      } else {
        throw new Error(`Unsupported MCP transport: ${String(rawType ?? entry.type)}. HBS uses stdio or Streamable HTTP.`)
      }
    } catch (cause) {
      error(`mcp:${id}`, cause instanceof Error ? cause.message : String(cause))
    }
  }
  return result
}

function hashRawSources(rawTexts: readonly string[]): string {
  if (rawTexts.length === 1) {
    return createHash('sha256').update(rawTexts[0]).digest('hex')
  }
  const hash = createHash('sha256')
  for (let i = 0; i < rawTexts.length; i += 1) {
    if (i > 0) hash.update('\0')
    hash.update(rawTexts[i])
  }
  return hash.digest('hex')
}

function normalizeDeclaredMcpFilePaths(raw: unknown): string[] {
  const items = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []
  const resolved: string[] = []
  for (const item of items) {
    if (typeof item !== 'string' || /[\\:\u0000-\u001f?#]/u.test(item)) continue
    const cleaned = item.trim().replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
    if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').some(part => !part || part === '.' || part === '..')) continue
    if (!resolved.includes(cleaned)) resolved.push(cleaned)
  }
  return resolved
}

export async function readPackageMcpDeclarations(input: {
  root: string
  files: readonly string[]
  sourceManifest: unknown
  primaryManifestPath?: string
  siblingManifests?: readonly { path: string; value: unknown }[]
  diagnostics: ExtensionDiagnostic[]
}): Promise<ResolvedPackageMcpSource | undefined> {
  const { root, files, sourceManifest, primaryManifestPath, siblingManifests = [], diagnostics } = input

  const tryManifestMcpField = async (manifestObj: unknown, manifestFile: string | undefined): Promise<ResolvedPackageMcpSource | undefined> => {
    if (!isExtensionRecord(manifestObj) || manifestObj.mcpServers === undefined) return undefined
    if (isExtensionRecord(manifestObj.mcpServers)) {
      if (Object.keys(manifestObj.mcpServers).length === 0) return undefined
      const rawText = manifestFile
        ? await readExtensionText(root, manifestFile)
        : JSON.stringify({ mcpServers: manifestObj.mcpServers })
      const declarations = parsePluginMcp({ mcpServers: manifestObj.mcpServers }, diagnostics)
      return {
        declarations,
        sourceHash: hashRawSources([rawText]),
        sourceFiles: manifestFile ? [manifestFile] : [],
      }
    }
    const paths = normalizeDeclaredMcpFilePaths(manifestObj.mcpServers)
    if (paths.length > 0) {
      const merged: Record<string, PluginMcpDeclaration> = Object.create(null)
      const rawTexts: string[] = []
      const usedPaths: string[] = []
      for (const relPath of paths) {
        let raw: string
        try {
          raw = await readExtensionText(root, relPath)
        } catch (error) {
          if (isMissingExtensionFile(error)) {
            diagnostics.push({ component: 'mcp', severity: 'error', code: 'not_found', message: `MCP configuration ${relPath} was not found.` })
            continue
          }
          throw error
        }
        rawTexts.push(raw)
        usedPaths.push(relPath)
        try {
          const parsed = JSON.parse(stripBom(raw)) as unknown
          Object.assign(merged, parsePluginMcp(parsed, diagnostics))
        } catch {
          diagnostics.push({ component: 'mcp', severity: 'error', code: 'invalid_manifest', message: `${relPath} is not valid JSON.` })
        }
      }
      if (usedPaths.length > 0) {
        return { declarations: merged, sourceHash: hashRawSources(rawTexts), sourceFiles: usedPaths }
      }
    }
    return undefined
  }

  const fromPrimary = await tryManifestMcpField(sourceManifest, primaryManifestPath)
  if (fromPrimary) return fromPrimary

  for (const rootMcpFile of ['mcp.json', '.mcp.json', 'mcp_config.json']) {
    if (!files.includes(rootMcpFile)) continue
    const raw = await readExtensionText(root, rootMcpFile)
    let declarations: Record<string, PluginMcpDeclaration> = Object.create(null)
    try {
      declarations = parsePluginMcp(JSON.parse(stripBom(raw)), diagnostics)
    } catch {
      diagnostics.push({ component: 'mcp', severity: 'error', code: 'invalid_manifest', message: `${rootMcpFile} is not valid JSON.` })
    }
    return {
      declarations,
      sourceHash: hashRawSources([raw]),
      sourceFiles: [rootMcpFile],
    }
  }

  for (const sibling of siblingManifests) {
    const fromSibling = await tryManifestMcpField(sibling.value, sibling.path)
    if (fromSibling) return fromSibling
  }

  return undefined
}

export function verifyAndReadStoredPackageMcpSync(
  root: string,
  sourceFiles: readonly string[],
  expectedSourceHash: string,
): Record<string, PluginMcpDeclaration> {
  if (sourceFiles.length === 0) {
    throw new Error('mcp_plugin_content_changed')
  }
  const rawTexts = sourceFiles.map(file => readExtensionTextSync(root, file))
  if (hashRawSources(rawTexts) !== expectedSourceHash) {
    throw new Error('mcp_plugin_content_changed')
  }
  const merged: Record<string, PluginMcpDeclaration> = Object.create(null)
  for (let i = 0; i < sourceFiles.length; i += 1) {
    const file = sourceFiles[i]
    const parsed = JSON.parse(stripBom(rawTexts[i])) as unknown
    const isPluginManifest = file === 'plugin.json' || file.endsWith('/plugin.json')
    const mcpSource = isPluginManifest && isExtensionRecord(parsed) && isExtensionRecord(parsed.mcpServers)
      ? { mcpServers: parsed.mcpServers }
      : parsed
    Object.assign(merged, parsePluginMcp(mcpSource, []))
  }
  return merged
}

export function pluginMcpId(installationId: string, localId: string): string {
  // The retained declaration supplies reverse lookup. Display-name sanitization is never identity.
  return `plugin:${installationId}:${createHash('sha256').update(localId).digest('hex')}`
}

function interpolatePluginValue(
  raw: string,
  context: {
    root: string
    dataRoot: string
    publicSettings?: Readonly<Record<string, ExtensionSettingValue>>
  },
  depth = 0,
): string {
  if (depth > 4 || !raw.includes('${')) return raw
  return raw.replace(/\$\{([^}]+)\}/gu, (_match, expr: string) => {
    const sepIndex = expr.indexOf(':-')
    const varName = (sepIndex >= 0 ? expr.slice(0, sepIndex) : expr).trim()
    const fallback = sepIndex >= 0
      ? interpolatePluginValue(expr.slice(sepIndex + 2), context, depth + 1)
      : undefined

    if (varName === 'PLUGIN_ROOT' || varName === 'CLAUDE_PLUGIN_ROOT' || varName === 'CURSOR_PLUGIN_ROOT') {
      return context.root
    }
    if (varName === 'PLUGIN_DATA' || varName === 'CLAUDE_PLUGIN_DATA') {
      return context.dataRoot
    }
    if (varName.startsWith('user_config.')) {
      const settingKey = varName.slice('user_config.'.length)
      const val = context.publicSettings && Object.hasOwn(context.publicSettings, settingKey)
        ? context.publicSettings[settingKey]
        : undefined
      if (val !== undefined && String(val) !== '') {
        return String(val)
      }
      return fallback ?? ''
    }
    return fallback ?? ''
  })
}

function isEmptyOptionalHeaderValue(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  return /^(?:Bearer|Basic|Token)$/iu.test(trimmed)
}

export function materializePluginMcp(input: {
  installationId: string
  packageId: string
  name: string
  localId: string
  root: string
  dataRoot: string
  enabled: boolean
  version: string
  declaration: PluginMcpDeclaration
  publicSettings?: Readonly<Record<string, ExtensionSettingValue>>
  execute?: boolean
}): McpServerAsset {
  const { declaration, root, dataRoot, publicSettings } = input
  const expand = (value: string) => interpolatePluginValue(value, { root, dataRoot, publicSettings })
  const asset: McpServerAsset = {
    schemaVersion: 1,
    id: pluginMcpId(input.installationId, input.localId),
    kind: 'mcp-server',
    name: `${input.name} · ${input.localId}`,
    version: input.version,
    scope: 'global',
    source: 'imported',
    enabled: input.enabled,
    transport: declaration.type === 'stdio' ? 'stdio' : 'http',
    metadata: {
      readonly: true,
      extensionId: input.installationId,
      extensionPackageId: input.packageId,
      extensionServerId: input.localId,
    },
  }

  if (declaration.type === 'streamable-http') {
    const resolvedUrl = expand(declaration.url).trim()
    let parsedUrl: URL
    try {
      parsedUrl = new URL(resolvedUrl)
    } catch {
      throw new Error('mcp_plugin_url_invalid')
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
      throw new Error('mcp_plugin_url_invalid')
    }
    let resolvedHeaders: Record<string, string> | undefined
    if (declaration.headers) {
      const filtered: Record<string, string> = {}
      for (const [headerName, headerTemplate] of Object.entries(declaration.headers)) {
        const expandedHeader = expand(headerTemplate)
        if (isEmptyOptionalHeaderValue(expandedHeader)) continue
        filtered[headerName] = expandedHeader
      }
      if (Object.keys(filtered).length > 0) {
        resolvedHeaders = filtered
      }
    }
    return {
      ...asset,
      url: resolvedUrl,
      ...(resolvedHeaders ? { httpHeaders: resolvedHeaders } : {}),
    }
  }

  const isDataCwd = declaration.cwd !== undefined
    && /^\$\{(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}(?:\/|$)/u.test(declaration.cwd)
  const cwdRoot = isDataCwd ? dataRoot : root
  const cwd = !declaration.cwd || declaration.cwd === '.' || declaration.cwd === './'
    ? root
    : path.resolve(root, expand(declaration.cwd))
  if (!isInsideExtensionDirectory(cwdRoot, cwd)) throw new Error('mcp_plugin_cwd_outside_root')

  const relativeCommand = isRelativePluginCommand(declaration.command)
  const expandedCommand = relativeCommand
    ? path.resolve(root, expand(declaration.command))
    : expand(declaration.command)
  if (relativeCommand && !isInsideExtensionDirectory(root, expandedCommand)) {
    throw new Error('mcp_plugin_command_outside_root')
  }

  const args = (declaration.args ?? []).map(expand)
  const isNodeCommand = declaration.command === 'node' || declaration.command === 'node.exe'
  const scriptArgIndex = isNodeCommand ? findNodeScriptArgIndex(args) : undefined
  if (
    isNodeCommand
    && scriptArgIndex !== undefined
    && declaration.args?.[scriptArgIndex]
    && isRelativePluginCommand(declaration.args[scriptArgIndex])
    && !isInsideExtensionDirectory(root, path.resolve(cwd, args[scriptArgIndex]))
  ) {
    throw new Error('mcp_plugin_command_outside_root')
  }

  const environment: Record<string, string> = {
    ...Object.fromEntries(Object.entries(declaration.env ?? {}).map(([key, value]) => [key, expand(value)])),
    PLUGIN_ROOT: root,
    CLAUDE_PLUGIN_ROOT: root,
    CURSOR_PLUGIN_ROOT: root,
    PLUGIN_DATA: dataRoot,
    CLAUDE_PLUGIN_DATA: dataRoot,
  }

  Object.assign(asset, { command: expandedCommand, args, cwd, env: environment })
  const locatedNodeScript = isNodeCommand ? findMcpNodeScriptArgument(args, 0) : undefined
  const usesStandardNodeLaunch = isNodeCommand
    && (
      args.length === 0
      || (
        scriptArgIndex !== undefined
        && locatedNodeScript?.ok === true
        && locatedNodeScript.index === scriptArgIndex
        && /\.(?:m|c)?js$/iu.test(locatedNodeScript.scriptArgument)
      )
    )
  if (usesStandardNodeLaunch) {
    asset.launch = { kind: 'node-script', runtimeId: HOST_MCP_NODE_RUNTIME_ID, scriptArgIndex: 0 }
  }

  if (!input.execute) {
    if (!asset.launch) {
      asset.metadata = {
        ...asset.metadata,
        pluginRoot: root,
        pluginDataRoot: dataRoot,
        pluginManagedStdio: true,
      }
    }
    return asset
  }

  mkdirSync(dataRoot, { recursive: true })
  const dataParent = path.dirname(dataRoot)
  // Executable packages and their data directories are materialized on disk.
  const realPath = process.platform === 'win32' ? realpathSync.native : realpathSync
  const canonicalDataRoot = realPath(dataRoot)
  if (
    lstatSync(dataRoot).isSymbolicLink()
    || !isInsideExtensionDirectory(realPath(dataParent), canonicalDataRoot)
  ) {
    throw new Error('mcp_plugin_data_outside_root')
  }
  const canonicalRoot = realPath(root)
  const canonicalCwdRoot = isDataCwd ? canonicalDataRoot : canonicalRoot
  const canonicalCwd = cwd === cwdRoot ? canonicalCwdRoot : realPath(cwd)
  if (!isInsideExtensionDirectory(canonicalCwdRoot, canonicalCwd)) {
    throw new Error('mcp_plugin_cwd_outside_root')
  }

  let verifiedCommand = expandedCommand
  if (relativeCommand) {
    let canonicalCommand: string
    try {
      canonicalCommand = realPath(expandedCommand)
    } catch {
      throw new Error('mcp_plugin_command_not_found')
    }
    if (!isInsideExtensionDirectory(canonicalRoot, canonicalCommand)) {
      throw new Error('mcp_plugin_command_outside_root')
    }
    verifiedCommand = canonicalCommand
  }

  if (isNodeCommand) {
    const runtime = describeHostMcpTrustedRuntime({ runtimeId: HOST_MCP_NODE_RUNTIME_ID, expectedKind: 'node-runtime' })
    if (usesStandardNodeLaunch) {
      return {
        ...asset,
        command: runtime.executablePath,
        cwd: canonicalCwd,
        launch: { kind: 'node-script', runtimeId: runtime.runtimeId, scriptArgIndex: 0 },
      }
    }
    return {
      ...asset,
      command: runtime.executablePath,
      cwd: canonicalCwd,
      env: {
        ...environment,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      metadata: {
        ...asset.metadata,
        pluginRoot: canonicalRoot,
        pluginDataRoot: canonicalDataRoot,
        pluginManagedStdio: true,
        ...(scriptArgIndex !== undefined ? { nodeScriptArgIndex: scriptArgIndex } : {}),
      },
    }
  }

  let matchedTrustedRuntime: ReturnType<typeof describeHostMcpTrustedRuntime> | undefined
  try {
    const runtimes = listHostMcpTrustedRuntimeProjections()
    matchedTrustedRuntime = runtimes
      .map(item => describeHostMcpTrustedRuntime({ runtimeId: item.runtimeId, expectedKind: item.kind }))
      .find(item => sameExtensionPath(verifiedCommand, item.executablePath))
  } catch {
    matchedTrustedRuntime = undefined
  }

  if (matchedTrustedRuntime) {
    return {
      ...asset,
      command: matchedTrustedRuntime.executablePath,
      cwd: canonicalCwd,
      launch: matchedTrustedRuntime.kind === 'node-runtime'
        ? { kind: 'node-script', runtimeId: matchedTrustedRuntime.runtimeId, scriptArgIndex: 0 }
        : { kind: 'native-executable', runtimeId: matchedTrustedRuntime.runtimeId },
    }
  }

  return {
    ...asset,
    command: verifiedCommand,
    cwd: canonicalCwd,
    metadata: {
      ...asset.metadata,
      pluginRoot: canonicalRoot,
      pluginDataRoot: canonicalDataRoot,
      pluginManagedStdio: true,
    },
  }
}
