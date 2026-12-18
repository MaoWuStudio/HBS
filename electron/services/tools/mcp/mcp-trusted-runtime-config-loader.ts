// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import path from 'node:path'
import { TextDecoder } from 'node:util'

import {
  bindHostMcpTrustedRuntimeSourceStorage,
  configureDefaultHostMcpTrustedRuntimeAuthority,
  configureHostMcpTrustedRuntimeAuthority,
  createDefaultHostMcpTrustedRuntimeProvision,
  type HostMcpTrustedRuntimeProvision,
  type HostMcpTrustedRuntimeSource,
} from './mcp-trusted-runtime-authority'

export const MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME = 'mcp-trusted-runtimes.json'
const MANIFEST_KEYS = new Set(['$schema', 'schemaVersion', 'runtimes'])
const RUNTIME_KEYS = new Set([
  'runtimeId',
  'kind',
  'displayName',
  'executablePath',
  'version',
  'startupEnv',
])
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

type RuntimeManifestSource = 'packaged-manifest' | 'main-config'

export type ProductionMcpTrustedRuntimeInitialization = Readonly<
  | {
      status: 'ready'
      nativeRuntimeCount: number
      sourceDigests: readonly `sha256:${string}`[]
    }
  | {
      status: 'unavailable'
      reasonCode:
        | 'mcp_trusted_runtime_security_root_invalid'
        | 'mcp_trusted_runtime_manifest_unsafe'
        | 'mcp_trusted_runtime_manifest_oversize'
        | 'mcp_trusted_runtime_manifest_invalid'
        | 'mcp_trusted_runtime_authority_invalid'
      details: readonly string[]
    }
>

function unavailable(
  reasonCode: Extract<ProductionMcpTrustedRuntimeInitialization, { status: 'unavailable' }>['reasonCode'],
  detail: string,
): ProductionMcpTrustedRuntimeInitialization {
  return Object.freeze({
    status: 'unavailable',
    reasonCode,
    details: Object.freeze([detail]),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => value[key] === undefined || allowed.has(key))
}

function exactCanonicalDirectory(directoryPath: string): string {
  if (!path.isAbsolute(directoryPath)) throw new Error('security_root_not_absolute')
  const resolved = path.resolve(directoryPath)
  if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true })
  const canonical = realpathSync.native(resolved)
  const stats = lstatSync(canonical, { bigint: true })
  if (!stats.isDirectory()
    || stats.isSymbolicLink()
    || stats.dev <= 0n
    || stats.ino <= 0n) throw new Error('security_root_not_canonical')
  return canonical
}

function isSameOrInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function readBoundedManifest(filePath: string): Buffer {
  let descriptor: number | undefined
  try {
    descriptor = openSync(filePath, 'r')
    const before = fstatSync(descriptor, { bigint: true })
    if (!before.isFile()) throw new Error('manifest_not_regular_file')
    if (before.size < 1n) throw new Error('manifest_empty')
    const output = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < output.length) {
      const count = readSync(descriptor, output, offset, output.length - offset, offset)
      if (count <= 0) throw new Error('manifest_short_read')
      offset += count
    }
    const after = fstatSync(descriptor, { bigint: true })
    if (before.dev !== after.dev
      || before.ino !== after.ino
      || before.birthtimeNs !== after.birthtimeNs
      || before.mtimeNs !== after.mtimeNs
      || before.size !== after.size) throw new Error('manifest_changed_while_reading')
    return output
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function requiredString(value: unknown): string | undefined {
  return typeof value === 'string'
    && value.length > 0
    && value.trim() === value
    && !value.includes('\0')
    ? value
    : undefined
}

function startupEnvironment(value: unknown): Readonly<Record<string, string>> | undefined | null {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) return null
  const output: Record<string, string> = {}
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined) continue
    if (!requiredString(key)
      || typeof item !== 'string'
      || item.includes('\0')) return null
    output[key] = item
  }
  return Object.freeze(output)
}

function resolveExecutablePath(input: Readonly<{
  source: RuntimeManifestSource
  manifestPath: string
  configuredPath: string
}>): string | undefined {
  if (input.source === 'main-config') {
    return path.isAbsolute(input.configuredPath) ? path.resolve(input.configuredPath) : undefined
  }
  if (path.isAbsolute(input.configuredPath)) return undefined
  const manifestRoot = path.dirname(input.manifestPath)
  const resolved = path.resolve(manifestRoot, input.configuredPath)
  return isSameOrInside(manifestRoot, resolved) ? resolved : undefined
}

function parseManifest(input: Readonly<{
  source: RuntimeManifestSource
  manifestPath: string
  bytes: Buffer
}>): readonly Readonly<Omit<HostMcpTrustedRuntimeProvision, 'source' | 'sourceBinding'>>[] | undefined {
  let parsed: unknown
  try {
    const decoded = STRICT_UTF8_DECODER.decode(input.bytes)
    parsed = JSON.parse(decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(parsed)
    || !hasOnlyKeys(parsed, MANIFEST_KEYS)
    || parsed.schemaVersion !== 1
    || !Array.isArray(parsed.runtimes)) return undefined
  const runtimes: Array<Readonly<Omit<HostMcpTrustedRuntimeProvision, 'source' | 'sourceBinding'>>> = []
  for (const value of parsed.runtimes) {
    if (!isRecord(value)
      || !hasOnlyKeys(value, RUNTIME_KEYS)
      || value.kind !== 'native-executable') return undefined
    const runtimeId = requiredString(value.runtimeId)
    const displayName = requiredString(value.displayName)
    const configuredExecutablePath = requiredString(value.executablePath)
    const version = requiredString(value.version)
    const env = startupEnvironment(value.startupEnv)
    if (!runtimeId || !displayName || !configuredExecutablePath || !version || env === null) {
      return undefined
    }
    const executablePath = resolveExecutablePath({
      source: input.source,
      manifestPath: input.manifestPath,
      configuredPath: configuredExecutablePath,
    })
    if (!executablePath) return undefined
    runtimes.push(Object.freeze({
      runtimeId,
      kind: 'native-executable' as const,
      displayName,
      executablePath,
      version,
      ...(env === undefined ? {} : { startupEnv: env }),
    }))
  }
  return Object.freeze(runtimes)
}

function loadOptionalManifest(input: Readonly<{
  source: RuntimeManifestSource
  manifestPath: string
}>): Readonly<{
  provisions: readonly Readonly<HostMcpTrustedRuntimeProvision>[]
  contentDigest: `sha256:${string}`
}> | undefined {
  if (!existsSync(input.manifestPath)) return undefined
  const bytes = readBoundedManifest(input.manifestPath)
  const sourceBinding = bindHostMcpTrustedRuntimeSourceStorage({
    kind: input.source,
    storagePath: input.manifestPath,
  })
  const contentDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const
  if (sourceBinding.contentSha256 !== contentDigest) {
    throw new Error('manifest_changed_before_binding')
  }
  const parsed = parseManifest({ ...input, bytes })
  if (!parsed) throw new Error('manifest_shape_invalid')
  return Object.freeze({
    provisions: Object.freeze(parsed.map((runtime) => Object.freeze({
      ...runtime,
      source: input.source as HostMcpTrustedRuntimeSource,
      sourceBinding,
    }))),
    contentDigest,
  })
}

/**
 * Main composition root for trusted MCP runtimes. The two optional files have
 * fixed Host-owned locations; neither Renderer metadata nor workspace paths
 * participate. Any present-but-invalid file drops every configured native
 * runtime and leaves only the built-in Host Node runtime.
 */
export function initializeProductionHostMcpTrustedRuntimeAuthority(input: Readonly<{
  appStorageBaseDir: string
  resourcesPath: string
  isPackaged: boolean
  appVersion: string
}>): ProductionMcpTrustedRuntimeInitialization {
  const fallback = () => configureDefaultHostMcpTrustedRuntimeAuthority({
    isPackaged: input.isPackaged,
    appVersion: input.appVersion,
  })
  let securityRoot: string
  let resourcesRoot: string | undefined
  try {
    securityRoot = exactCanonicalDirectory(path.join(input.appStorageBaseDir, 'security'))
    resourcesRoot = input.isPackaged ? exactCanonicalDirectory(input.resourcesPath) : undefined
  } catch (error) {
    fallback()
    return unavailable(
      'mcp_trusted_runtime_security_root_invalid',
      error instanceof Error ? error.message : 'security_root_invalid',
    )
  }

  try {
    const sources = [
      ...(resourcesRoot
        ? [{
            source: 'packaged-manifest' as const,
            manifestPath: path.join(resourcesRoot, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME),
          }]
        : []),
      {
        source: 'main-config' as const,
        manifestPath: path.join(securityRoot, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME),
      },
    ]
    const loaded = sources.map(loadOptionalManifest).filter((value): value is NonNullable<typeof value> => (
      value !== undefined
    ))
    const nativeProvisions = loaded.flatMap((value) => value.provisions)
    const { configuredNativeCount } = configureHostMcpTrustedRuntimeAuthority([
      createDefaultHostMcpTrustedRuntimeProvision(input),
      ...nativeProvisions,
    ], { isolateInvalidProvisions: true })
    return Object.freeze({
      status: 'ready',
      nativeRuntimeCount: configuredNativeCount,
      sourceDigests: Object.freeze(loaded.map((value) => value.contentDigest)),
    })
  } catch (error) {
    fallback()
    const detail = error instanceof Error ? error.message : 'manifest_invalid'
    const unsafeManifestErrors = new Set([
      'manifest_changed_before_binding',
      'manifest_changed_while_reading',
      'manifest_not_regular_file',
      'manifest_short_read',
      'mcp_trusted_runtime_path_changed',
      'mcp_trusted_runtime_reparse_disallowed',
      'mcp_trusted_runtime_storage_provenance_changed',
    ])
    return unavailable(
      detail === 'manifest_oversize'
        ? 'mcp_trusted_runtime_manifest_oversize'
        : unsafeManifestErrors.has(detail)
          ? 'mcp_trusted_runtime_manifest_unsafe'
        : detail.startsWith('manifest_')
          ? 'mcp_trusted_runtime_manifest_invalid'
          : 'mcp_trusted_runtime_authority_invalid',
      detail,
    )
  }
}
