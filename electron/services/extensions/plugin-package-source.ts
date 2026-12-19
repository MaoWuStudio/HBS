// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { AGENT_PLUGIN_MANIFEST_PATH, EXTENSION_MANIFEST_PATH, type ExtensionDiagnostic } from '@shared/extensions/extensionContracts'
import type { PluginPackageOrigin, PluginPackageSource } from '@shared/contracts/pluginManagement'
import { skillResourcePath } from '@shared/contracts/skillManagement'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { readPackageMcpDeclarations } from './extension-mcp'
import {
  copyExtensionBundle,
  inspectExtensionBundle,
  isInsideExtensionDirectory,
  isMissingExtensionFile,
  readExtensionText,
  requireExtensionDirectory,
} from './extension-files'
import { ExtensionOperationError, isExtensionRecord } from './extension-manifest'
import { ECOSYSTEM_PLUGIN_MANIFEST_PATHS, readExtensionPackage } from './extension-package'
import { preparePackageSource } from './package-source'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'

const MARKETPLACE_MANIFEST_PATHS = [
  '.agents/plugins/marketplace.json',
  '.claude-plugin/marketplace.json',
  '.cursor-plugin/marketplace.json',
  '.github/plugin/marketplace.json',
] as const

const DIRECT_PLUGIN_MANIFEST_PATHS = [
  AGENT_PLUGIN_MANIFEST_PATH,
  EXTENSION_MANIFEST_PATH,
  ...ECOSYSTEM_PLUGIN_MANIFEST_PATHS,
] as const

async function hasRegularFileInRoot(root: string, relativeFile: string): Promise<boolean> {
  try {
    const stats = await fs.lstat(path.join(root, ...relativeFile.split('/')))
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

export async function hasDirectPluginManifest(directory: string): Promise<boolean> {
  for (const manifestFile of DIRECT_PLUGIN_MANIFEST_PATHS) {
    if (await hasRegularFileInRoot(directory, manifestFile)) return true
  }
  return false
}

function normalizeRelativeCandidateSubdir(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!trimmed || trimmed === '.') return ''
  if (trimmed.startsWith('/') || /[:\0?#]/u.test(trimmed)) return null
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/u, '')
  if (!normalized || normalized === '.') return ''
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return null
  return normalized
}

async function resolveExistingSubdir(canonicalBase: string, relativeSubdir: string): Promise<string | null> {
  if (relativeSubdir === '') return canonicalBase
  const target = path.join(canonicalBase, ...relativeSubdir.split('/'))
  try {
    const resolved = await requireExtensionDirectory(target, canonicalBase)
    return isInsideExtensionDirectory(canonicalBase, resolved) ? resolved : null
  } catch {
    return null
  }
}

async function findStandardAgentPluginSubdir(
  canonicalBase: string,
  preferredName?: string,
  requestedPlugin?: string,
): Promise<{ directory: string; subdirectory: string } | null> {
  const agentPluginsRoot = await resolveExistingSubdir(canonicalBase, 'plugins/agent-plugins')
  if (!agentPluginsRoot) return null

  const entries = await fs.readdir(agentPluginsRoot, { withFileTypes: true }).catch(() => [])
  const validSubdirs: { name: string; directory: string; subdirectory: string }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const subdir = `plugins/agent-plugins/${entry.name}`
    const dir = path.join(agentPluginsRoot, entry.name)
    if (await hasRegularFileInRoot(dir, AGENT_PLUGIN_MANIFEST_PATH)) {
      validSubdirs.push({ name: entry.name, directory: dir, subdirectory: subdir })
    }
  }
  if (validSubdirs.length === 0) return null

  if (requestedPlugin) {
    const exact = validSubdirs.find(item => item.name.toLowerCase() === requestedPlugin.toLowerCase())
    if (exact) return { directory: exact.directory, subdirectory: exact.subdirectory }
    return null
  }
  if (validSubdirs.length === 1) {
    return { directory: validSubdirs[0].directory, subdirectory: validSubdirs[0].subdirectory }
  }
  if (preferredName) {
    const matched = validSubdirs.find(item => item.name.toLowerCase() === preferredName.toLowerCase())
    if (matched) return { directory: matched.directory, subdirectory: matched.subdirectory }
  }
  return null
}

export async function resolvePluginPackageDirectory(
  baseDir: string,
  options?: {
    plugin?: string
    preferredName?: string
    assertRead?: (absolutePath: string) => void
  },
): Promise<{ directory: string; subdirectory?: string; fallbackVersion?: string }> {
  const canonicalBase = await requireExtensionDirectory(baseDir)
  if (await hasDirectPluginManifest(canonicalBase)) {
    return { directory: canonicalBase }
  }

  for (const marketplaceFile of MARKETPLACE_MANIFEST_PATHS) {
    if (!(await hasRegularFileInRoot(canonicalBase, marketplaceFile))) continue
    options?.assertRead?.(path.join(canonicalBase, ...marketplaceFile.split('/')))
    let parsed: unknown
    try {
      const raw = await readExtensionText(canonicalBase, marketplaceFile)
      parsed = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw) as unknown
    } catch (error) {
      if (isMissingExtensionFile(error)) continue
      throw new ExtensionOperationError('invalid_manifest', `${marketplaceFile} is not valid JSON.`)
    }
    if (!isExtensionRecord(parsed) || !Array.isArray(parsed.plugins)) continue

    const pluginRootPrefix = isExtensionRecord(parsed.metadata) && typeof parsed.metadata.pluginRoot === 'string'
      ? normalizeRelativeCandidateSubdir(parsed.metadata.pluginRoot)
      : null

    const candidates: { name: string; directory: string; subdirectory: string; version?: string }[] = []
    for (const rawEntry of parsed.plugins) {
      if (!isExtensionRecord(rawEntry)) continue
      const entryName = typeof rawEntry.name === 'string' && rawEntry.name.trim() ? rawEntry.name.trim() : undefined
      const entryVersion = typeof rawEntry.version === 'string' && rawEntry.version.trim() ? rawEntry.version.trim() : undefined
      let rawSourcePath: string | undefined
      if (typeof rawEntry.source === 'string') {
        rawSourcePath = rawEntry.source
      } else if (
        isExtensionRecord(rawEntry.source)
        && rawEntry.source.url === undefined
        && rawEntry.source.repo === undefined
        && rawEntry.source.repository === undefined
      ) {
        if (typeof rawEntry.source.path === 'string') rawSourcePath = rawEntry.source.path
        else if (typeof rawEntry.source.subdirectory === 'string') rawSourcePath = rawEntry.source.subdirectory
      }
      if (rawSourcePath === undefined) continue

      const directRel = normalizeRelativeCandidateSubdir(rawSourcePath)
      let resolvedRel: string | null = null
      let resolvedDir: string | null = null
      if (directRel !== null) {
        resolvedDir = await resolveExistingSubdir(canonicalBase, directRel)
        if (resolvedDir) resolvedRel = directRel
      }
      if (!resolvedDir && pluginRootPrefix && directRel) {
        const combined = normalizeRelativeCandidateSubdir(`${pluginRootPrefix}/${directRel}`)
        if (combined !== null) {
          resolvedDir = await resolveExistingSubdir(canonicalBase, combined)
          if (resolvedDir) resolvedRel = combined
        }
      }
      if (!resolvedDir || resolvedRel === null) continue
      const name = entryName ?? (resolvedRel ? path.posix.basename(resolvedRel) : (options?.preferredName ?? path.basename(canonicalBase)))
      candidates.push({ name, directory: resolvedDir, subdirectory: resolvedRel, ...(entryVersion ? { version: entryVersion } : {}) })
    }

    if (candidates.length === 0) continue

    let selected: (typeof candidates)[number] | undefined
    if (options?.plugin) {
      const targetLower = options.plugin.trim().toLowerCase()
      selected = candidates.find(item => (
        item.name.toLowerCase() === targetLower
        || (item.subdirectory && path.posix.basename(item.subdirectory).toLowerCase() === targetLower)
      ))
      if (!selected) {
        const standardMatch = await findStandardAgentPluginSubdir(canonicalBase, options.preferredName, options.plugin)
        if (standardMatch) return standardMatch
        throw new ExtensionOperationError(
          'invalid_manifest',
          `未找到市场插件 "${options.plugin}"；可选插件：${candidates.map(c => c.name).join('、')}。`,
        )
      }
    } else if (candidates.length === 1) {
      selected = candidates[0]
    } else {
      const preferredNames = [
        options?.preferredName,
        typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined,
      ].filter((v): v is string => Boolean(v))
      for (const pref of preferredNames) {
        const matches = candidates.filter(item => item.name.toLowerCase() === pref.toLowerCase())
        if (matches.length === 1) {
          selected = matches[0]
          break
        }
      }
      if (!selected) {
        const uniqueDirectories = new Set(candidates.map(item => item.directory))
        if (uniqueDirectories.size === 1) {
          selected = candidates[0]
        }
      }
      if (!selected) {
        throw new ExtensionOperationError(
          'invalid_manifest',
          `该仓库市场清单包含多个插件（${candidates.map(c => c.name).join('、')}），请指定插件名称或子目录。`,
        )
      }
    }

    const upgradedStandard = await findStandardAgentPluginSubdir(canonicalBase, selected.name, selected.name)
    if (upgradedStandard) {
      return {
        ...upgradedStandard,
        ...(selected.version ? { fallbackVersion: selected.version } : {}),
      }
    }
    return {
      directory: selected.directory,
      ...(selected.subdirectory ? { subdirectory: selected.subdirectory } : {}),
      ...(selected.version ? { fallbackVersion: selected.version } : {}),
    }
  }

  const standaloneStandard = await findStandardAgentPluginSubdir(canonicalBase, options?.preferredName, options?.plugin)
  if (standaloneStandard) {
    return standaloneStandard
  }

  return { directory: canonicalBase }
}

export function deriveFallbackPluginNameFromSource(source: PluginPackageSource): string {
  if (source.kind === 'github') {
    if (source.subdirectory) {
      const leaf = source.subdirectory.split('/').filter(Boolean).pop()
      if (leaf) return leaf
    }
    return source.repository.replace('/', '.')
  }
  if (source.kind === 'https') {
    if (source.subdirectory) {
      const leaf = source.subdirectory.split('/').filter(Boolean).pop()
      if (leaf) return leaf
    }
    try {
      const pathname = new URL(source.url).pathname
      const base = path.posix.basename(pathname).replace(/\.zip$/iu, '')
      if (base) return base
    } catch {
      // Fallback below.
    }
    return 'remote-plugin'
  }
  return path.basename(source.path) || 'local-plugin'
}

export async function preparePluginPackage(input: {
  source: PluginPackageSource
  plugin?: string
  stagingRoot: string
  signal?: AbortSignal
  fetchPort?: FetchPort
  assertLocalRead?: (path: string) => void
}) {
  const archiveDiagnostics: ExtensionDiagnostic[] = []
  const prepared = await preparePackageSource({
    ...input,
    skipSymlinks: true,
    diagnostics: archiveDiagnostics,
  })
  try {
    const assertRead = prepared.source.kind === 'local' ? input.assertLocalRead : undefined
    const preferredName = prepared.source.kind === 'github'
      ? (prepared.source.subdirectory?.split('/').pop() ?? prepared.source.repository.split('/')[1])
      : prepared.source.kind === 'local'
        ? path.basename(prepared.source.path)
        : undefined

    const target = await resolvePluginPackageDirectory(prepared.base, {
      plugin: input.plugin,
      preferredName,
      assertRead,
    })

    let effectiveSource: PluginPackageSource = prepared.source
    if (target.subdirectory) {
      if (prepared.source.kind === 'local') {
        effectiveSource = { kind: 'local', path: target.directory }
      } else {
        const combinedSubdir = prepared.source.subdirectory
          ? skillResourcePath(`${prepared.source.subdirectory}/${target.subdirectory}`)
          : skillResourcePath(target.subdirectory)
        effectiveSource = { ...prepared.source, subdirectory: combinedSubdir }
      }
    }

    const directory = path.join(prepared.temporary, 'package')
    const bundleDiagnostics: ExtensionDiagnostic[] = [...archiveDiagnostics]
    const files = await copyExtensionBundle(target.directory, directory, input.signal, assertRead, bundleDiagnostics)
    const fallbackName = deriveFallbackPluginNameFromSource(effectiveSource)
    const loaded = await readExtensionPackage(directory, files, {
      fallbackName,
      ...(target.fallbackVersion ? { fallbackVersion: target.fallbackVersion } : {}),
    })
    if (bundleDiagnostics.length > 0) {
      loaded.diagnostics.unshift(...bundleDiagnostics)
    }

    const resolvedMcp = loaded.format === 'agent-plugin'
      ? await readPackageMcpDeclarations({
          root: directory,
          files,
          sourceManifest: loaded.sourceManifest,
          primaryManifestPath: loaded.primaryManifestPath,
          siblingManifests: loaded.siblingManifests,
          diagnostics: loaded.diagnostics,
        })
      : undefined
    const mcp = resolvedMcp?.declarations ?? {}
    const mcpSummary = Object.entries(mcp).map(([id, value]) => value.type === 'streamable-http'
      ? { id, type: value.type, url: projectWebSourceUrl(value.url), headerNames: Object.keys(value.headers ?? {}) }
      : { id, type: value.type, command: value.command, argumentCount: value.args?.length ?? 0, environmentNames: Object.keys(value.env ?? {}) })

    const observed = await inspectExtensionBundle(directory, files, input.signal)
    const key = effectiveSource.kind === 'local'
      ? ['local', process.platform === 'win32' ? effectiveSource.path.toLowerCase() : effectiveSource.path]
      : effectiveSource.kind === 'github'
        ? ['github', effectiveSource.repository, effectiveSource.subdirectory ?? '']
        : ['https', effectiveSource.url, effectiveSource.subdirectory ?? '']
    const origin: PluginPackageOrigin = {
      source: effectiveSource,
      identity: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
      ...(prepared.resolvedRevision ? { resolvedRevision: prepared.resolvedRevision } : {}),
    }
    return {
      directory,
      origin,
      mcpDeclarations: mcp,
      mcpSummary,
      manifest: loaded.manifest,
      diagnostics: loaded.diagnostics,
      contentDigest: observed.contentDigest,
      fileCount: files.length,
      ...(prepared.etag ? { etag: prepared.etag } : {}),
      ...(target.fallbackVersion ? { fallbackVersion: target.fallbackVersion } : {}),
      cleanup: prepared.cleanup,
    }
  } catch (error) {
    await prepared.cleanup()
    throw error
  }
}
