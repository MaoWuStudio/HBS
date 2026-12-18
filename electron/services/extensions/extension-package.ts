// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import path from 'node:path'
import { parseDocument } from 'yaml'
import type {
  ExtensionDiagnostic,
  ExtensionI18nCatalog,
  ExtensionManifestV1,
  ExtensionProviderAdapterContribution,
  ExtensionSettingContribution,
} from '@shared/extensions/extensionContracts'
import { AGENT_PLUGIN_MANIFEST_PATH, AGENT_PLUGIN_SCHEMA, EXTENSION_MANIFEST_PATH } from '@shared/extensions/extensionContracts'
import { EXTENSION_LOCALE_TAG_RE } from '@shared/i18n/localeContract'
import { isMissingExtensionFile, openExtensionFile, readExtensionText } from './extension-files'
import { isProviderAdapterIdPart } from '@shared/providers/providerAdapterContracts'
import { projectMarkdownComponents } from './extension-markdown-components'
import { projectPortableHooks } from './extension-hook-contributions'
import { isSensitiveConfigEntry, sensitiveDeclaredSettingIds } from './extension-sensitive-config'
import {
  ExtensionOperationError,
  isExtensionRecord,
  parseExtensionIconPath,
  parseExtensionManifest,
  parseExtensionMinHostVersion,
  projectExtensionContributions,
  projectExtensionLocaleTable,
} from './extension-manifest'

export interface ExtensionPackage {
  format: 'agent-plugin' | 'hbs-v1'
  manifest: ExtensionManifestV1
  retainedManifest: unknown
  sourceManifest: unknown
  sourceManifestDigest: string
  diagnostics: ExtensionDiagnostic[]
  primaryManifestPath?: string
  siblingManifests?: readonly { path: string; value: unknown }[]
}

export const ECOSYSTEM_PLUGIN_MANIFEST_PATHS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.github/plugin/plugin.json',
  '.plugin/plugin.json',
] as const

const KNOWN_ROOT_FIELDS = new Set([
  '$schema',
  'id',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'category',
  'tags',
  'icon',
  'iconDark',
  'logo',
  'interface',
  'mcpServers',
  'lspServers',
  'skills',
  'agents',
  'commands',
  'hooks',
  'outputStyles',
  'userConfig',
  'variables',
  'settings',
  'extensions',
])

const fail = (message: string): never => { throw new ExtensionOperationError('invalid_manifest', message) }

export function isSupportedAgentPluginSchema(schema: unknown): boolean {
  return typeof schema === 'string'
    && /^https:\/\/agent-plugins\.org\/schemas\/1\.\d+(?:\.\d+)?\/plugin\.schema\.json$/u.test(schema)
}

export function readPortableSkill(raw: string, directory?: string, diagnostics?: ExtensionDiagnostic[]) {
  const normalizedRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(normalizedRaw)
  if (!match) return fail('Agent Skills requires YAML frontmatter with name and description.')
  const document = parseDocument(match[1])
  if (document.errors.length) return fail(`Invalid skill YAML: ${document.errors[0].message}`)
  const fields: unknown = document.toJSON()
  if (!isExtensionRecord(fields) || typeof fields.description !== 'string' || !fields.description.trim()) {
    return fail('Skill frontmatter requires a non-empty description.')
  }

  let resolvedName: string
  let declaredName = ''
  if (directory !== undefined) {
    if (fields.name !== undefined && fields.name !== null && typeof fields.name !== 'string') {
      return fail('Skill frontmatter name must be a string.')
    }
    declaredName = typeof fields.name === 'string' ? fields.name.trim() : ''
    if (!declaredName || declaredName !== directory) {
      diagnostics?.push({
        component: `skills:${directory}`,
        severity: 'warning',
        code: 'skill_name_mismatch',
        message: `Skill frontmatter name "${declaredName || '(missing)'}" differs from directory "${directory}"; using directory name.`,
      })
    }
    resolvedName = directory
  } else {
    if (typeof fields.name !== 'string' || !fields.name.trim()) {
      return fail('Skill frontmatter requires a non-empty name.')
    }
    declaredName = fields.name.trim()
    const candidate = declaredName.replace(/^@([^/\\:\0\r\n]+)\/([^/\\:\0\r\n]+)$/u, '$1-$2')
    if (candidate === '.' || candidate === '..' || /[/\\:\0\r\n]/u.test(candidate)) {
      return fail('Skill name contains invalid path characters.')
    }
    resolvedName = candidate
  }

  const allowedTools = fields['allowed-tools']
  if (
    (fields.compatibility != null && typeof fields.compatibility !== 'string')
    || (fields.license != null && typeof fields.license !== 'string')
    || (
      allowedTools != null
      && typeof allowedTools !== 'string'
      && !(Array.isArray(allowedTools) && allowedTools.every(item => typeof item === 'string'))
    )
  ) {
    return fail('Invalid Agent Skills optional metadata.')
  }

  return { name: resolvedName, declaredName: declaredName || resolvedName, description: fields.description, body: normalizedRaw.slice(match[0].length), fields }
}

async function readManifest(root: string, filename: string): Promise<{ value: unknown; text: string } | null> {
  let text: string
  try { text = await readExtensionText(root, filename) } catch (error) { if (isMissingExtensionFile(error)) return null; throw error }
  try { return { value: JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text) as unknown, text } } catch { return fail(`${filename} is not valid JSON.`) }
}

function normalizePluginPackageId(
  rawName: unknown,
  fallbackName: string | undefined,
  warn: (component: string, message: string) => void,
): { id: string; rawLabel: string } {
  const candidate = typeof rawName === 'string' && rawName.trim()
    ? rawName.trim()
    : typeof fallbackName === 'string' && fallbackName.trim()
      ? fallbackName.trim()
      : ''
  if (!candidate) return fail('plugin.json name must be a non-empty string.')

  if (candidate.length <= 128 && /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u.test(candidate)) {
    return { id: candidate, rawLabel: candidate }
  }

  let slug = candidate
    .replace(/^@([^/]+)\/(.+)$/u, '$1.$2')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, '')

  if (!slug) {
    slug = `plugin-${createHash('sha256').update(candidate).digest('hex').slice(0, 12)}`
  } else if (slug.length > 128) {
    const suffix = createHash('sha256').update(candidate).digest('hex').slice(0, 8)
    slug = `${slug.slice(0, 115).replace(/[^a-z0-9]+$/gu, '')}-${suffix}`
  }

  if (slug !== candidate) {
    warn('manifest', `Normalized package identifier "${candidate}" to "${slug}".`)
  }
  return { id: slug, rawLabel: candidate }
}

function extractInterfaceField(manifest: Record<string, unknown>, field: 'displayName' | 'logo' | 'icon' | 'composerIcon'): string | undefined {
  if (isExtensionRecord(manifest.interface) && typeof manifest.interface[field] === 'string' && (manifest.interface[field] as string).trim()) {
    return (manifest.interface[field] as string).trim()
  }
  if (
    isExtensionRecord(manifest.extensions)
    && isExtensionRecord(manifest.extensions['com.openai'])
    && isExtensionRecord(manifest.extensions['com.openai'].interface)
    && typeof manifest.extensions['com.openai'].interface[field] === 'string'
    && (manifest.extensions['com.openai'].interface[field] as string).trim()
  ) {
    return (manifest.extensions['com.openai'].interface[field] as string).trim()
  }
  return undefined
}

function projectExternalSettings(
  sources: readonly Record<string, unknown>[],
  declared: readonly ExtensionSettingContribution[],
  diagnostics?: ExtensionDiagnostic[],
): ExtensionSettingContribution[] {
  const seen = new Set(declared.map(setting => setting.id))
  const sensitiveWarned = new Set<string>()
  const projected: ExtensionSettingContribution[] = [...declared]

  const addEntry = (rawKey: string, rawSpec: unknown) => {
    const id = rawKey.trim()
    if (!id) return
    if (isSensitiveConfigEntry(id, rawSpec)) {
      if (!sensitiveWarned.has(id)) {
        sensitiveWarned.add(id)
        diagnostics?.push({
          component: `settings:${id}`,
          severity: 'warning',
          code: 'sensitive_user_config_omitted',
          message: `Sensitive user configuration "${id}" is omitted from plaintext plugin settings; configure secrets through HBS service credentials or MCP headers instead.`,
        })
      }
      return
    }
    if (seen.has(id)) return
    if (typeof rawSpec === 'string' || typeof rawSpec === 'number' || typeof rawSpec === 'boolean') {
      seen.add(id)
      if (typeof rawSpec === 'boolean') {
        projected.push({ id, label: id, type: 'boolean', default: rawSpec })
      } else if (typeof rawSpec === 'number' && Number.isFinite(rawSpec)) {
        projected.push({ id, label: id, type: 'number', default: rawSpec })
      } else {
        projected.push({ id, label: id, type: 'string', default: String(rawSpec) })
      }
      return
    }
    if (!isExtensionRecord(rawSpec)) return
    const label = (typeof rawSpec.title === 'string' && rawSpec.title.trim())
      || (typeof rawSpec.label === 'string' && rawSpec.label.trim())
      || (typeof rawSpec.name === 'string' && rawSpec.name.trim())
      || id
    const description = typeof rawSpec.description === 'string' && rawSpec.description.trim()
      ? rawSpec.description
      : undefined
    const rawType = typeof rawSpec.type === 'string' ? rawSpec.type.toLowerCase() : undefined
    const rawOptions = Array.isArray(rawSpec.options) ? rawSpec.options : Array.isArray(rawSpec.enum) ? rawSpec.enum : undefined

    if (rawOptions && rawOptions.length > 0) {
      const options: { value: string; label: string }[] = []
      const optionValues = new Set<string>()
      for (const opt of rawOptions) {
        if (typeof opt === 'string' && opt && !optionValues.has(opt)) {
          optionValues.add(opt)
          options.push({ value: opt, label: opt })
        } else if (isExtensionRecord(opt) && typeof opt.value === 'string' && opt.value && !optionValues.has(opt.value)) {
          optionValues.add(opt.value)
          options.push({
            value: opt.value,
            label: typeof opt.label === 'string' && opt.label.trim() ? opt.label : opt.value,
          })
        }
      }
      if (options.length > 0) {
        const defaultChoice = typeof rawSpec.default === 'string' && optionValues.has(rawSpec.default)
          ? rawSpec.default
          : options[0].value
        seen.add(id)
        projected.push({
          id,
          label,
          ...(description ? { description } : {}),
          type: 'choice',
          default: defaultChoice,
          options,
        })
        return
      }
    }

    if (rawType === 'boolean' || (rawType === undefined && typeof rawSpec.default === 'boolean')) {
      seen.add(id)
      projected.push({
        id,
        label,
        ...(description ? { description } : {}),
        type: 'boolean',
        default: typeof rawSpec.default === 'boolean' ? rawSpec.default : false,
      })
      return
    }

    if (rawType === 'number' || rawType === 'integer' || (rawType === undefined && typeof rawSpec.default === 'number')) {
      seen.add(id)
      projected.push({
        id,
        label,
        ...(description ? { description } : {}),
        type: 'number',
        default: typeof rawSpec.default === 'number' && Number.isFinite(rawSpec.default) ? rawSpec.default : 0,
      })
      return
    }

    seen.add(id)
    projected.push({
      id,
      label,
      ...(description ? { description } : {}),
      type: 'string',
      default: typeof rawSpec.default === 'string'
        ? rawSpec.default
        : rawSpec.default != null && (typeof rawSpec.default === 'number' || typeof rawSpec.default === 'boolean')
          ? String(rawSpec.default)
          : '',
    })
  }

  for (const source of sources) {
    for (const containerKey of ['userConfig', 'variables'] as const) {
      const container = source[containerKey]
      if (!container) continue
      if (Array.isArray(container)) {
        for (const item of container) {
          if (!isExtensionRecord(item)) continue
          const key = typeof item.key === 'string' ? item.key : typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : ''
          if (key) addEntry(key, item)
        }
      } else if (isExtensionRecord(container)) {
        for (const [key, spec] of Object.entries(container)) {
          addEntry(key, spec)
        }
      }
    }
  }

  return projected.filter(setting => !sensitiveWarned.has(setting.id))
}

async function synthesizeManifestIfEligible(
  root: string,
  files: readonly string[],
  fallbackName?: string,
): Promise<{ value: Record<string, unknown>; text: string } | null> {
  const hasRootSkill = files.includes('SKILL.md')
  const skillFiles = files.filter(file => /^skills\/[^/]+\/SKILL\.md$/u.test(file))
  const hasMcp = files.includes('mcp.json') || files.includes('.mcp.json') || files.includes('mcp_config.json')
  if (!hasRootSkill && skillFiles.length === 0 && !hasMcp) {
    return null
  }

  let inferredName: string | undefined
  let inferredVersion = ''
  let inferredDescription: string | undefined

  if (files.includes('package.json')) {
    try {
      const rawPkg = await readExtensionText(root, 'package.json')
      const pkg = JSON.parse(rawPkg.startsWith('\uFEFF') ? rawPkg.slice(1) : rawPkg) as unknown
      if (isExtensionRecord(pkg)) {
        if (typeof pkg.name === 'string' && pkg.name.trim()) inferredName = pkg.name.trim()
        if (typeof pkg.version === 'string') inferredVersion = pkg.version
        if (typeof pkg.description === 'string' && pkg.description.trim()) inferredDescription = pkg.description
      }
    } catch {
      // Optional package.json metadata only.
    }
  }

  if (hasRootSkill) {
    try {
      const parsedSkill = readPortableSkill(await readExtensionText(root, 'SKILL.md'))
      inferredName ??= parsedSkill.name
      inferredDescription ??= parsedSkill.description
    } catch {
      // Skill validation diagnostic will be recorded during skill discovery.
    }
  } else if (skillFiles.length === 1) {
    const skillDirName = skillFiles[0].split('/')[1]
    inferredName ??= fallbackName || skillDirName
    try {
      const parsedSkill = readPortableSkill(await readExtensionText(root, skillFiles[0]), skillDirName)
      inferredDescription ??= parsedSkill.description
    } catch {
      // Skill validation diagnostic will be recorded during skill discovery.
    }
  }

  const finalName = inferredName || fallbackName || path.basename(root) || 'synthesized-plugin'
  const synthesized: Record<string, unknown> = {
    $schema: AGENT_PLUGIN_SCHEMA,
    name: finalName,
    ...(inferredVersion ? { version: inferredVersion } : {}),
    ...(inferredDescription ? { description: inferredDescription } : {}),
  }
  return {
    value: synthesized,
    text: JSON.stringify(synthesized),
  }
}

async function bundledProviderAdapters(root: string, packageId: string, adapters: readonly ExtensionProviderAdapterContribution[] | undefined, diagnostics: ExtensionDiagnostic[]) {
  if (!adapters) return {}
  const providerAdapters: ExtensionProviderAdapterContribution[] = []
  for (const adapter of adapters) {
    try {
      if (!isProviderAdapterIdPart(packageId)) throw new Error('The package id cannot identify a provider adapter binding.')
      if (adapter.script) {
        const file = await openExtensionFile(root, adapter.script)
        await file.handle.close()
      }
      providerAdapters.push(adapter)
    } catch (error) {
      diagnostics.push({ component: `providerAdapters:${adapter.id}`, severity: 'error',
        code: error instanceof ExtensionOperationError ? error.code : isMissingExtensionFile(error) ? 'not_found' : 'invalid_manifest',
        message: isMissingExtensionFile(error) ? 'Provider adapter script was not found in the package.' : String(error) })
    }
  }
  return { providerAdapters }
}

/** No schema fetch or package execution. Raw documents and usable contributions stay separate. */
export async function readExtensionPackage(
  root: string,
  files: readonly string[],
  options?: { fallbackName?: string; fallbackVersion?: string },
): Promise<ExtensionPackage> {
  const portable = await readManifest(root, AGENT_PLUGIN_MANIFEST_PATH)
  const schema = isExtensionRecord(portable?.value) ? portable.value.$schema : undefined
  if (typeof schema === 'string' && schema.startsWith('https://agent-plugins.org/schemas/') && !isSupportedAgentPluginSchema(schema)) {
    throw new ExtensionOperationError('unsupported_manifest_version', `Unsupported Agent Plugins schema: ${schema}`)
  }

  let selected: { value: unknown; text: string } | null = null
  let primaryManifestPath: string | undefined

  if (portable && isSupportedAgentPluginSchema(schema)) {
    selected = portable
    primaryManifestPath = AGENT_PLUGIN_MANIFEST_PATH
  } else if (!portable) {
    const legacy = await readManifest(root, EXTENSION_MANIFEST_PATH)
    if (legacy) {
      const diagnostics: ExtensionDiagnostic[] = []
      const manifest = parseExtensionManifest(legacy.value, diagnostics)
      const markdown = await projectMarkdownComponents(root, manifest.contributes, diagnostics)
      const adapters = await bundledProviderAdapters(root, manifest.id, manifest.contributes.providerAdapters, diagnostics)
      const hooks = await projectPortableHooks(root, manifest.contributes.hooks, diagnostics)
      const raw = isExtensionRecord(legacy.value) ? legacy.value : {}
      const retained = isExtensionRecord(raw.contributes) ? raw.contributes : {}
      return {
        format: 'hbs-v1',
        manifest: { ...manifest, contributes: { ...manifest.contributes, ...markdown, ...adapters, ...hooks } },
        retainedManifest: { ...raw, contributes: { ...retained, ...markdown, ...adapters, ...hooks } },
        sourceManifest: legacy.value,
        sourceManifestDigest: createHash('sha256').update(legacy.text).digest('hex'),
        diagnostics,
        primaryManifestPath: EXTENSION_MANIFEST_PATH,
      }
    }
  }

  if (!selected && portable) {
    selected = portable
    primaryManifestPath = AGENT_PLUGIN_MANIFEST_PATH
  }

  if (!selected) {
    for (const candidatePath of ECOSYSTEM_PLUGIN_MANIFEST_PATHS) {
      if (!files.includes(candidatePath)) continue
      const loaded = await readManifest(root, candidatePath)
      if (loaded) {
        selected = loaded
        primaryManifestPath = candidatePath
        break
      }
    }
  }

  if (!selected) {
    const synthesized = await synthesizeManifestIfEligible(root, files, options?.fallbackName)
    if (!synthesized) {
      return fail('No supported plugin.json or .hbs/extension.json was found.')
    }
    selected = synthesized
    primaryManifestPath = undefined
  }

  const value = selected.value
  if (!isExtensionRecord(value)) return fail(`${primaryManifestPath ?? 'plugin.json'} must be an object.`)
  const selectedSchema = value.$schema
  if (
    typeof selectedSchema === 'string'
    && selectedSchema.startsWith('https://agent-plugins.org/schemas/')
    && !isSupportedAgentPluginSchema(selectedSchema)
  ) {
    throw new ExtensionOperationError('unsupported_manifest_version', `Unsupported Agent Plugins schema: ${selectedSchema}`)
  }

  const diagnostics: ExtensionDiagnostic[] = []
  const warn = (component: string, message: string) => diagnostics.push({ component, severity: 'warning', code: 'ignored_metadata', message })

  const { id: packageId, rawLabel: rawNameLabel } = normalizePluginPackageId(
    value.name ?? value.id,
    options?.fallbackName,
    warn,
  )

  for (const key of ['version', 'description', 'homepage', 'license']) {
    if (key in value && value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') {
      warn('manifest', `Manifest ${key} is not a string and was ignored.`)
    }
  }
  if (value.repository !== undefined && value.repository !== null && typeof value.repository !== 'string' && !isExtensionRecord(value.repository)) {
    warn('manifest', 'Manifest repository must be a string or object and was ignored.')
  }
  if (
    value.author !== undefined
    && value.author !== null
    && typeof value.author !== 'string'
    && !isExtensionRecord(value.author)
    && !Array.isArray(value.author)
  ) {
    warn('manifest', 'Manifest author must be a string or object and was ignored.')
  }
  if (value.keywords !== undefined && value.keywords !== null && typeof value.keywords !== 'string' && !Array.isArray(value.keywords)) {
    warn('manifest', 'Manifest keywords must be an array of strings and was ignored.')
  }

  for (const key of Object.keys(value)) {
    if (!KNOWN_ROOT_FIELDS.has(key)) warn('manifest', `Unknown metadata ${key} is retained but not used.`)
  }
  if (value.extensions !== undefined && !isExtensionRecord(value.extensions)) {
    warn('manifest', 'Non-object extensions is retained but not used.')
  }

  const siblingManifests: { path: string; value: unknown }[] = []
  for (const siblingPath of [AGENT_PLUGIN_MANIFEST_PATH, ...ECOSYSTEM_PLUGIN_MANIFEST_PATHS]) {
    if (siblingPath === primaryManifestPath || !files.includes(siblingPath)) continue
    try {
      const rawSibling = await readExtensionText(root, siblingPath)
      const parsedSibling = JSON.parse(rawSibling.startsWith('\uFEFF') ? rawSibling.slice(1) : rawSibling) as unknown
      if (isExtensionRecord(parsedSibling)) {
        siblingManifests.push({ path: siblingPath, value: parsedSibling })
      }
    } catch {
      // Read-only polyglot enrichment never fails the primary package.
    }
  }

  const namespaces = isExtensionRecord(value.extensions) ? value.extensions : {}
  let hbs: unknown = namespaces['com.hongbaoshu']
  let overlay: Awaited<ReturnType<typeof readManifest>> = null
  try { overlay = await readManifest(root, EXTENSION_MANIFEST_PATH) }
  catch (error) {
    // A root package already owns identity and independent components. Only the
    // subordinate JSON syntax can fail locally; filesystem authority errors still abort.
    if (!(error instanceof ExtensionOperationError) || error.code !== 'invalid_manifest') throw error
    diagnostics.push({ component: 'hbs-overlay', severity: Object.hasOwn(namespaces, 'com.hongbaoshu') ? 'warning' : 'error', code: 'invalid_manifest', message: error.message })
  }
  if (!Object.hasOwn(namespaces, 'com.hongbaoshu')) {
    hbs = overlay?.value
    if (isExtensionRecord(hbs)) for (const key of ['id', 'name', 'version', 'description']) {
      const rootValue = value[key === 'id' ? 'name' : key]
      if (hbs[key] !== undefined && hbs[key] !== rootValue) warn('hbs', `Overlay ${key} does not override the root manifest identity or metadata.`)
    }
  }

  const baseContributes: ExtensionManifestV1['contributes'] = hbs === undefined ? { actions: [], apps: [], settings: [], themes: [] } : projectExtensionContributions(hbs, diagnostics)
  const polyglotSources: Record<string, unknown>[] = [
    value,
    ...siblingManifests.map(item => item.value).filter(isExtensionRecord),
  ]
  const declarations = isExtensionRecord(hbs) && isExtensionRecord(hbs.contributes) ? hbs.contributes : {}
  const privateSettings = sensitiveDeclaredSettingIds(declarations.settings)
  const contributes = {
    ...baseContributes,
    settings: projectExternalSettings(polyglotSources, baseContributes.settings, diagnostics).filter(setting => !privateSettings.has(setting.id)),
    ...await projectMarkdownComponents(root, baseContributes, diagnostics, { files, sources: polyglotSources }),
    ...await bundledProviderAdapters(root, packageId, baseContributes.providerAdapters, diagnostics),
    ...await projectPortableHooks(root, baseContributes.hooks, diagnostics),
  }

  const presentation = isExtensionRecord(declarations.skillPresentation) ? declarations.skillPresentation : {}
  if (declarations.skills !== undefined) warn('skills', 'Portable skills are discovered only from skills/<name>/SKILL.md; use skillPresentation for HBS defaults.')

  const candidateSkillEntries: { id: string; entry: string; validateDirectoryMatch: boolean }[] = []
  const seenSkillEntries = new Set<string>()
  for (const entry of files.filter(file => /^skills\/[^/]+\/SKILL\.md$/u.test(file))) {
    seenSkillEntries.add(entry)
    candidateSkillEntries.push({ id: entry.split('/')[1], entry, validateDirectoryMatch: true })
  }
  // Support custom skill paths declared in ecosystem manifests (e.g., Claude/Cursor `skills` array/string).
  for (const sourceObj of polyglotSources) {
    const rawSkills = sourceObj.skills
    const skillPaths = typeof rawSkills === 'string' ? [rawSkills] : Array.isArray(rawSkills) ? rawSkills : []
    for (const rawSkillPath of skillPaths) {
      if (typeof rawSkillPath !== 'string' || /[\\:\0?#]/u.test(rawSkillPath)) continue
      const cleanPath = rawSkillPath.trim().replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
      if (!cleanPath || cleanPath === '.' || cleanPath.startsWith('/') || cleanPath.split('/').some(p => !p || p === '.' || p === '..')) continue
      const directEntry = cleanPath.toLowerCase().endsWith('/skill.md') ? cleanPath : `${cleanPath}/SKILL.md`
      if (files.includes(directEntry) && !seenSkillEntries.has(directEntry)) {
        const dirId = path.posix.basename(path.posix.dirname(directEntry))
        if (dirId && dirId !== '.') {
          seenSkillEntries.add(directEntry)
          candidateSkillEntries.push({ id: dirId, entry: directEntry, validateDirectoryMatch: true })
        }
      }
      const prefix = `${cleanPath}/`
      for (const file of files) {
        if (!file.startsWith(prefix) || seenSkillEntries.has(file)) continue
        const remainder = file.slice(prefix.length)
        if (/^[^/]+\/SKILL\.md$/u.test(remainder)) {
          seenSkillEntries.add(file)
          candidateSkillEntries.push({ id: remainder.split('/')[0], entry: file, validateDirectoryMatch: true })
        }
      }
    }
  }
  if (candidateSkillEntries.length === 0 && files.includes('SKILL.md')) {
    candidateSkillEntries.push({ id: packageId, entry: 'SKILL.md', validateDirectoryMatch: false })
  }

  const skills: { id: string; entry: string; slots?: string[]; tags?: string[]; displayName?: string; defaultEnabled?: boolean }[] = []
  const usedSkillIds = new Set<string>()
  for (const candidateSkill of candidateSkillEntries) {
    let id = candidateSkill.id
    let parsedSkill: ReturnType<typeof readPortableSkill>
    try {
      parsedSkill = readPortableSkill(
        await readExtensionText(root, candidateSkill.entry),
        candidateSkill.validateDirectoryMatch ? id : undefined,
        diagnostics,
      )
      if (!candidateSkill.validateDirectoryMatch && parsedSkill.name) {
        id = parsedSkill.name
      }
    } catch (error) {
      diagnostics.push({ component: `skills:${id}`, severity: 'error', code: 'invalid_skill', message: String(error) })
      continue
    }
    if (usedSkillIds.has(id)) {
      const parentSlug = path.posix.dirname(candidateSkill.entry)
        .replace(/[^A-Za-z0-9._-]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
      let disambiguated = parentSlug && !usedSkillIds.has(parentSlug) ? parentSlug : ''
      if (!disambiguated) {
        let suffix = 2
        while (usedSkillIds.has(`${id}-${suffix}`)) suffix += 1
        disambiguated = `${id}-${suffix}`
      }
      diagnostics.push({
        component: `skills:${id}`,
        severity: 'warning',
        code: 'duplicate_skill_id',
        message: `Duplicate skill identifier "${id}" from "${candidateSkill.entry}" was registered as "${disambiguated}".`,
      })
      id = disambiguated
    }
    const defaults = presentation[id]
    if (isExtensionRecord(defaults) && defaults.defaultEnabled !== undefined && typeof defaults.defaultEnabled !== 'boolean') {
      diagnostics.push({ component: `skills:${id}`, severity: 'error', code: 'invalid_skill', message: 'defaultEnabled must be boolean; this skill is unavailable.' })
      continue
    }
    usedSkillIds.add(id)
    const result: { id: string; entry: string; slots?: string[]; tags?: string[]; displayName?: string; defaultEnabled?: boolean } = {
      id,
      entry: candidateSkill.entry,
    }
    if (isExtensionRecord(defaults)) {
      if (typeof defaults.displayName === 'string' && defaults.displayName.trim()) result.displayName = defaults.displayName
      else if (defaults.displayName !== undefined) warn(`skills:${id}`, 'Invalid displayName is not used.')
      if (typeof defaults.defaultEnabled === 'boolean') result.defaultEnabled = defaults.defaultEnabled
      for (const field of ['slots', 'tags'] as const) {
        const list = defaults[field]
        if (Array.isArray(list) && list.every(item => typeof item === 'string')) result[field] = list
        else if (list !== undefined) warn(`skills:${id}`, `Invalid ${field} presentation is not used.`)
      }
    }
    skills.push(result)
  }

  // Resolve icon with full fault isolation (never aborting package load on bad optional icon path).
  const iconCandidates: { raw: unknown; explicit: boolean }[] = []
  if (isExtensionRecord(hbs) && hbs.icon !== undefined) {
    iconCandidates.push({ raw: hbs.icon, explicit: true })
  }
  for (const src of polyglotSources) {
    const directIcon = src.icon ?? src.logo ?? extractInterfaceField(src, 'logo') ?? extractInterfaceField(src, 'icon') ?? extractInterfaceField(src, 'composerIcon')
    if (directIcon !== undefined) {
      iconCandidates.push({ raw: directIcon, explicit: src === value })
    }
  }
  for (const conventionIcon of ['assets/icon.png', 'assets/icon.svg', 'assets/icon.webp']) {
    if (files.includes(conventionIcon)) {
      iconCandidates.push({ raw: conventionIcon, explicit: false })
      break
    }
  }

  let icon: string | undefined
  for (const candidate of iconCandidates) {
    try {
      const parsedIcon = parseExtensionIconPath(candidate.raw)
      icon = parsedIcon
      break
    } catch (error) {
      if (candidate.explicit) {
        diagnostics.push({
          component: 'icon',
          severity: 'warning',
          code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const iconDarkCandidates: { raw: unknown; explicit: boolean }[] = []
  if (isExtensionRecord(hbs) && hbs.iconDark !== undefined) {
    iconDarkCandidates.push({ raw: hbs.iconDark, explicit: true })
  }
  for (const src of polyglotSources) {
    const directDarkIcon = src.iconDark ?? src.darkIcon
    if (directDarkIcon !== undefined) {
      iconDarkCandidates.push({ raw: directDarkIcon, explicit: src === value })
    }
  }
  for (const conventionIcon of ['assets/icon-dark.png', 'assets/icon-dark.svg', 'assets/icon-dark.webp']) {
    if (files.includes(conventionIcon)) {
      iconDarkCandidates.push({ raw: conventionIcon, explicit: false })
      break
    }
  }

  let iconDark: string | undefined
  for (const candidate of iconDarkCandidates) {
    try {
      const parsedIcon = parseExtensionIconPath(candidate.raw)
      iconDark = parsedIcon
      break
    } catch (error) {
      if (candidate.explicit) {
        diagnostics.push({
          component: 'iconDark',
          severity: 'warning',
          code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const digest = createHash('sha256').update(selected.text)
  const i18nTables: Record<string, Record<string, string>> = {}
  const mergeLocaleTable = (locale: string, table: Record<string, string>) => {
    const existingKey = Object.keys(i18nTables).find((key) => key.toLowerCase() === locale.toLowerCase())
    const targetKey = existingKey ?? locale
    i18nTables[targetKey] = { ...(i18nTables[targetKey] ?? {}), ...table }
  }
  for (const localeFile of files.filter((file) => /^locales\/[^/]+\.json$/u.test(file)).sort((a, b) => a.localeCompare(b, 'en'))) {
    const locale = localeFile.slice('locales/'.length, -'.json'.length)
    let rawLocaleText: string
    try {
      rawLocaleText = await readExtensionText(root, localeFile)
    } catch (error) {
      if (isMissingExtensionFile(error)) continue
      throw error
    }
    digest.update('\0').update(localeFile).update('\0').update(rawLocaleText)
    if (!EXTENSION_LOCALE_TAG_RE.test(locale)) {
      warn(`locales:${locale}`, 'Locale filename must be a valid BCP-47 language tag and was ignored.')
      continue
    }
    let parsedLocale: unknown
    try {
      parsedLocale = JSON.parse(rawLocaleText.startsWith('\uFEFF') ? rawLocaleText.slice(1) : rawLocaleText) as unknown
    } catch {
      diagnostics.push({
        component: `locales:${locale}`,
        severity: 'warning',
        code: 'invalid_manifest',
        message: `${localeFile} is not valid JSON and was ignored.`,
      })
      continue
    }
    const projected = projectExtensionLocaleTable(`locales:${locale}`, parsedLocale, diagnostics)
    if (projected) mergeLocaleTable(locale, projected)
  }
  if (isExtensionRecord(hbs) && hbs.i18n !== undefined) {
    if (!isExtensionRecord(hbs.i18n)) {
      diagnostics.push({
        component: 'i18n',
        severity: 'warning',
        code: 'invalid_manifest',
        message: 'Extension i18n must be an object of locale tables.',
      })
    } else {
      for (const [locale, rawTable] of Object.entries(hbs.i18n)) {
        if (!EXTENSION_LOCALE_TAG_RE.test(locale)) {
          warn(`i18n:${locale}`, 'Invalid BCP-47 locale tag in i18n was ignored.')
          continue
        }
        const projected = projectExtensionLocaleTable(`i18n:${locale}`, rawTable, diagnostics)
        if (projected) mergeLocaleTable(locale, projected)
      }
    }
  }
  const i18n: ExtensionI18nCatalog | undefined = Object.keys(i18nTables).length > 0 ? i18nTables : undefined

  const resolvedDisplayName = (isExtensionRecord(hbs) && typeof hbs.displayName === 'string' && hbs.displayName.trim() ? hbs.displayName.trim() : undefined)
    ?? polyglotSources.map(src => (typeof src.displayName === 'string' && src.displayName.trim() ? src.displayName.trim() : undefined) ?? extractInterfaceField(src, 'displayName')).find(Boolean)
    ?? rawNameLabel

  const resolvedDescription = typeof value.description === 'string'
    ? value.description
    : polyglotSources.map(src => (typeof src.description === 'string' ? src.description : undefined)).find(item => item !== undefined)

  const nonEmptyVersion = (raw: unknown): string | undefined => (
    typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  )
  let resolvedVersion = nonEmptyVersion(value.version)
    ?? polyglotSources.map(src => nonEmptyVersion(src.version)).find(Boolean)
  if (!resolvedVersion && files.includes('package.json')) {
    try {
      const rawPkg = await readExtensionText(root, 'package.json')
      const pkg = JSON.parse(rawPkg.startsWith('\uFEFF') ? rawPkg.slice(1) : rawPkg) as unknown
      if (isExtensionRecord(pkg)) {
        resolvedVersion = nonEmptyVersion(pkg.version)
      }
    } catch {
      // Optional package.json metadata fallback only.
    }
  }
  resolvedVersion ??= nonEmptyVersion(options?.fallbackVersion)

  let minHostVersion: string | undefined
  if (isExtensionRecord(hbs) && hbs.minHostVersion !== undefined) {
    try {
      minHostVersion = parseExtensionMinHostVersion(hbs.minHostVersion)
    } catch (error) {
      diagnostics.push({
        component: 'minHostVersion',
        severity: 'warning',
        code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  let breaking: boolean | undefined
  if (isExtensionRecord(hbs) && hbs.breaking !== undefined) {
    if (typeof hbs.breaking === 'boolean') {
      if (hbs.breaking) breaking = true
    } else {
      diagnostics.push({
        component: 'breaking',
        severity: 'warning',
        code: 'invalid_manifest',
        message: 'Extension breaking flag must be a boolean and was ignored.',
      })
    }
  }

  const manifest: ExtensionManifestV1 = {
    schemaVersion: 1,
    id: packageId,
    name: resolvedDisplayName,
    version: resolvedVersion ?? '',
    ...(minHostVersion ? { minHostVersion } : {}),
    ...(breaking ? { breaking } : {}),
    ...(resolvedDescription !== undefined ? { description: resolvedDescription } : {}),
    ...(icon ? { icon } : {}),
    ...(iconDark ? { iconDark } : {}),
    ...(i18n ? { i18n } : {}),
    contributes: { ...contributes, skills },
  }

  return {
    format: 'agent-plugin',
    manifest,
    retainedManifest: manifest,
    sourceManifest: value,
    sourceManifestDigest: digest.digest('hex'),
    diagnostics,
    primaryManifestPath,
    siblingManifests,
  }
}
