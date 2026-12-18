// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ExtensionAppContribution } from '@shared/extensions/extensionContracts'
import { isIgnoredBundleJunkName, isMissingExtensionFile, readExtensionText, requireExtensionDirectory } from './extension-files'
import { isExtensionRecord } from './extension-manifest'

export interface ExtensionProtectedResources {
  readonly files: readonly string[]
  readonly directories: readonly string[]
}

const PLUGIN_MANIFESTS = [
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.github/plugin/plugin.json',
  '.plugin/plugin.json',
]

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw
}

function pathKey(value: string): string {
  const normalized = value.replace(/\\/gu, '/').split('/').map((part) => process.platform === 'win32' ? part.replace(/[. ]+$/gu, '') : part).join('/')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
}

function declaredPaths(value: unknown): string[] {
  const values = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return values.flatMap((item) => {
    if (typeof item !== 'string' || /[:\u0000-\u001f]/u.test(item)) return []
    const normalized = path.posix.normalize(item.replace(/\\/gu, '/')).replace(/\/+$/u, '')
    if (normalized === '.' || normalized === '') return []
    if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return []
    return [normalized]
  })
}

function findNodeScriptArgument(args: unknown): string | undefined {
  if (!Array.isArray(args)) return undefined
  const flagsTakingValue = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists'])
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string') continue
    if (flagsTakingValue.has(arg)) {
      i += 1
      continue
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') return undefined
    if (arg.startsWith('-')) continue
    return arg
  }
  return undefined
}

async function listFiles(root: string): Promise<string[]> {
  const canonicalRoot = await requireExtensionDirectory(root)
  const files: string[] = []
  const visit = async (relative: string) => {
    const directory = relative ? path.join(canonicalRoot, ...relative.split('/').filter(Boolean)) : canonicalRoot
    await requireExtensionDirectory(directory, canonicalRoot)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (isIgnoredBundleJunkName(entry.name) || entry.isSymbolicLink()) continue
      const next = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(next)
      else if (entry.isFile()) files.push(next)
    }
  }
  await visit('')
  return files
}

export async function inspectExtensionCapabilityResources(root: string, knownFiles?: readonly string[], declaredSkillEntries: readonly string[] = []) {
  const files = knownFiles ?? await listFiles(root)
  const protectedFiles = new Set<string>(['plugin.json', 'mcp.json', '.mcp.json', 'mcp_config.json', 'hooks/hooks.json'])
  const protectedDirectories = new Set<string>(['runtime', '.hbs', '.codex-plugin', '.cursor-plugin', '.claude-plugin', '.plugin', '.github/plugin', '.agents/plugins'])
  const addProtectedDirectory = (dir: string) => {
    const trimmed = dir.replace(/\/+$/u, '')
    if (trimmed && trimmed !== '.') protectedDirectories.add(trimmed)
  }

  const appUiDirectories = new Set<string>()
  const collectAppUiDirectories = (rawManifest: unknown) => {
    let target: unknown = rawManifest
    if (isExtensionRecord(target) && isExtensionRecord(target.extensions)) {
      target = target.extensions['com.hongbaoshu']
    }
    if (!isExtensionRecord(target) || !isExtensionRecord(target.contributes)) {
      return
    }
    const { apps, surfaceViews } = target.contributes
    for (const app of [...(Array.isArray(apps) ? apps : []), ...(Array.isArray(surfaceViews) ? surfaceViews.filter(v => isExtensionRecord(v) && v.kind === 'app-frame') : [])]) {
      if (!isExtensionRecord(app)) continue
      for (const entry of declaredPaths(app.entry)) {
        const dir = path.posix.dirname(entry)
        if (dir && dir !== '.') appUiDirectories.add(pathKey(dir))
      }
      for (const rootDir of declaredPaths(app.resourceRoots)) {
        if (rootDir && rootDir !== '.') appUiDirectories.add(pathKey(rootDir))
      }
    }
  }

  let portableRoot = false
  for (const manifestPath of ['plugin.json', '.hbs/extension.json', ...PLUGIN_MANIFESTS]) {
    let rawParsed: unknown
    try { rawParsed = JSON.parse(stripBom(await readExtensionText(root, manifestPath))) } catch (error) {
      if (isMissingExtensionFile(error)) continue
      if (manifestPath === '.hbs/extension.json' && !portableRoot && !(error instanceof SyntaxError)) throw error
      if (manifestPath === '.hbs/extension.json' && !portableRoot && error instanceof SyntaxError) throw error
      if (error instanceof SyntaxError) continue
      throw error
    }
    if (manifestPath === 'plugin.json') portableRoot = isExtensionRecord(rawParsed)
    collectAppUiDirectories(rawParsed)
    if (isExtensionRecord(rawParsed)) {
      const namespace = manifestPath !== '.hbs/extension.json' && isExtensionRecord(rawParsed.extensions) ? rawParsed.extensions['com.hongbaoshu'] : rawParsed
      const assistant = isExtensionRecord(namespace) && isExtensionRecord(namespace.contributes) ? namespace.contributes.assistantExtensions : undefined
      if (isExtensionRecord(assistant) && Array.isArray(assistant.specialists)) {
        for (const specialist of assistant.specialists) if (isExtensionRecord(specialist)) {
          for (const entry of declaredPaths(specialist.promptPath)) protectedFiles.add(entry)
        }
      }
      if (isExtensionRecord(namespace) && isExtensionRecord(namespace.contributes) && Array.isArray(namespace.contributes.agents)) {
        for (const agent of namespace.contributes.agents) {
          if (isExtensionRecord(agent)) for (const entry of declaredPaths(agent.entry)) protectedFiles.add(entry)
        }
      }
      if (isExtensionRecord(namespace) && isExtensionRecord(namespace.contributes) && Array.isArray(namespace.contributes.providerAdapters)) {
        for (const adapter of namespace.contributes.providerAdapters) {
          if (isExtensionRecord(adapter)) for (const entry of declaredPaths(adapter.script)) protectedFiles.add(entry)
        }
      }
    }
    if (manifestPath === 'plugin.json' || manifestPath === '.hbs/extension.json') {
      let hostManifest: unknown = rawParsed
      if (isExtensionRecord(hostManifest) && hostManifest.mcpServers !== undefined) {
        for (const declared of declaredPaths(hostManifest.mcpServers)) protectedFiles.add(declared)
      }
      if (isExtensionRecord(hostManifest) && isExtensionRecord(hostManifest.extensions)) hostManifest = hostManifest.extensions['com.hongbaoshu']
      if (isExtensionRecord(hostManifest) && isExtensionRecord(hostManifest.contributes) && hostManifest.contributes.hostRuntime !== undefined) addProtectedDirectory('runtime')
    }
  }

  let skills = declaredSkillEntries.length > 0
  for (const entry of declaredSkillEntries) {
    protectedFiles.add(entry)
  }

  // Standard MCP executables remain private: protect the script/binary file itself, and
  // protect dedicated backend directories (e.g. `runtime/`) without sealing shared `dist/` or UI folders.
  for (const mcpFile of ['mcp.json', '.mcp.json', 'mcp_config.json']) {
    if (!files.includes(mcpFile)) continue
    let manifest: unknown
    try { manifest = JSON.parse(stripBom(await readExtensionText(root, mcpFile))) } catch (error) { if (error instanceof SyntaxError || isMissingExtensionFile(error)) continue; throw error }
    if (!isExtensionRecord(manifest)) continue
    const serversRecord = isExtensionRecord(manifest.mcpServers) ? manifest.mcpServers : manifest
    for (const [serverKey, declaration] of Object.entries(serversRecord)) {
      if (serverKey === '$schema' || !isExtensionRecord(declaration)) continue
      const isStdio = declaration.type === 'stdio' || (declaration.type === undefined && typeof declaration.command === 'string')
      if (!isStdio) continue
      const entry = declaration.command === 'node' || declaration.command === 'node.exe'
        ? findNodeScriptArgument(declaration.args)
        : declaration.command
      if (typeof entry !== 'string') continue
      const normalizedEntry = entry.replace(/^\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT)\}\//u, './')
      if (!normalizedEntry.startsWith('./')) continue
      for (const resource of declaredPaths(normalizedEntry)) {
        protectedFiles.add(resource)
        const dir = path.posix.dirname(resource)
        const dirKey = pathKey(dir)
        if (
          dir
          && dir !== '.'
          && dirKey !== 'dist'
          && !dirKey.startsWith('dist/')
          && !appUiDirectories.has(dirKey)
        ) {
          addProtectedDirectory(dir)
        }
      }
    }
  }

  let mcp = false
  for (const file of files) {
    const name = path.posix.basename(file).toLowerCase()
    if (/^(?:commands|agents)\/.+\.md$/iu.test(file)) protectedFiles.add(file)
    if (name === '.mcp.json' || file === 'mcp.json' || file === 'mcp_config.json') { protectedFiles.add(file); mcp = true }
    if (name === 'skill.md') {
      skills = true
      const directory = path.posix.dirname(file)
      if (directory === '.') protectedFiles.add(file)
      else addProtectedDirectory(directory)
    }
  }
  for (const manifestPath of ['plugin.json', ...PLUGIN_MANIFESTS]) {
    let manifest: unknown
    try { manifest = JSON.parse(stripBom(await readExtensionText(root, manifestPath))) as unknown } catch (error) {
      if (isMissingExtensionFile(error) || error instanceof SyntaxError) continue
      throw error
    }
    if (!isExtensionRecord(manifest)) continue
    if (manifest.mcpServers !== undefined) mcp = true
    for (const key of ['mcpServers', 'skills', 'agents', 'commands', 'hooks']) {
      for (const declared of declaredPaths(manifest[key])) {
        if (key === 'skills') skills = true
        protectedFiles.add(declared)
        if (!path.posix.extname(declared)) addProtectedDirectory(declared)
        else if (key === 'agents' || key === 'commands') {
          for (const file of files) if (file.startsWith(declared + '/') && /\.md$/iu.test(file)) protectedFiles.add(file)
        }
      }
    }
  }
  return {
    bundledCapabilities: { skills, mcp },
    protectedResources: { files: [...protectedFiles], directories: [...protectedDirectories] },
  }
}

export function isProtectedExtensionResource(resources: ExtensionProtectedResources, relative: string): boolean {
  const key = pathKey(relative)
  return resources.files.some((file) => pathKey(file) === key)
    || resources.directories.some((directory) => {
      const root = pathKey(directory)
      if (!root || root === '.') return false
      return key === root || key.startsWith(`${root}/`)
    })
}

export function isPublicExtensionAppResource(app: ExtensionAppContribution, resources: ExtensionProtectedResources, relative: string): boolean {
  if (!app.entry || isProtectedExtensionResource(resources, relative)) return false
  const key = pathKey(relative)
  if (key === pathKey(app.entry)) return true
  const entryDirectory = path.posix.dirname(app.entry)
  const roots = [...(entryDirectory === '.' ? [] : [entryDirectory]), ...(app.resourceRoots ?? [])]
  return roots.some((root) => root === '.' || key.startsWith(`${pathKey(root)}/`))
}
