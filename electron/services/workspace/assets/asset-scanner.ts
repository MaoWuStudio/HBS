// SPDX-License-Identifier: MPL-2.0
import { normalizeFilesystemPathForComparison as normalizeForCompare } from '../../sandbox/filesystem/filesystem-path-normalization'
import { bindPresetVersions, type PresetVersion } from './selected-tool-preset-cache'
import { createHash } from 'crypto'
import type { BigIntStats } from 'node:fs'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  promises as fsPromises,
  readFileSync,
  realpathSync,
} from 'fs'
import path from 'path'
import { parseDocument } from 'yaml'
import type { AssetKind, AssetManifest, AssetRecord, SkillAsset } from '@shared/assets/assetContracts'
import type { AssetStoreScope, FileAssetStoreRoots } from '../../assets/file-asset-store'
import {
  ASSET_KINDS,
} from '@shared/assets/assetContracts'
import { getAssetDirectory } from '../../assets/file-asset-store'
import { scanProfilePromptModulesInBackground } from '../../assets/selected-prompt-modules'

export interface AssetScanEntry {
  scope: AssetStoreScope
  kind: AssetKind
  manifestPath: string
  asset: AssetManifest
  contentHash: string
}

export interface AssetScanError {
  scope: AssetStoreScope
  kind: AssetKind
  manifestPath: string
  message: string
}

export interface AssetScanResult {
  assets: AssetScanEntry[]
  errors: AssetScanError[]
}

export interface AssetScannerRestrictedReadDirectoryEntry {
  readonly name: string
  readonly absolutePath: string
  readonly kind: 'file' | 'directory'
}

export interface AssetScannerRestrictedReadAuthority {
  readonly rootPath: string
  isCurrent(): boolean
  listDirectory(directoryPath: string, onUnreadableEntry?: AssetDirectoryIssue): readonly AssetScannerRestrictedReadDirectoryEntry[]
  listDirectoryAsync?(directoryPath: string, onUnreadableEntry?: AssetDirectoryIssue): Promise<readonly AssetScannerRestrictedReadDirectoryEntry[]>
  readVersionedUtf8File?(filePath: string, knownVersion?: string): Promise<{ version: string; content?: string }>
  readUtf8FileAsync?(filePath: string, maxBytes?: number): Promise<ReturnType<AssetScannerRestrictedReadAuthority['readUtf8File']>>
  readUtf8File(filePath: string, maxBytes?: number): Readonly<{
    absolutePath: string
    content: string
    byteLength: number
  }>
}

type AssetDirectoryIssue = (filename: string, message: string) => void

export interface AssetScannerOptions {
  scopes?: AssetStoreScope[]
  kinds?: AssetKind[]
  /**
   * Optional Host-canonical boundary for a restricted read inventory. Every
   * manifest is revalidated immediately before it is consumed; lexical
   * children and nested manifest links are not sufficient authority.
   */
  canonicalReadRoot?: string
  /** Exact Main-owned workspace read lease. Required for workspace scope. */
  restrictedReadAuthority?: AssetScannerRestrictedReadAuthority
  /** Same-session skill picker scan, validated under the current Main lease. */
  takeWorkspaceSkills?: () => Promise<AssetScanResult | undefined>
}

const ASSET_SCAN_YIELD_INTERVAL = 32

const ASSET_MANIFEST_FILE_NAMES = Object.freeze([
  'module.json',
  'asset.json',
  'skill.json',
  'server.json',
  'pack.json',
])

interface AssetScanState {
  asyncOperations: number
}

async function yieldAssetScanIfNeeded(budget: AssetScanState): Promise<void> {
  budget.asyncOperations += 1
  if (budget.asyncOperations % ASSET_SCAN_YIELD_INTERVAL === 0) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

}

function createContentHash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

function isPathWithin(rootPath: string, targetPath: string) {
  const relative = path.relative(normalizeForCompare(rootPath), normalizeForCompare(targetPath))
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function requireWorkspaceReadAuthority(
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): AssetScannerRestrictedReadAuthority | null {
  if (scope !== 'workspace') return null
  const authority = options?.restrictedReadAuthority
  if (!authority || !authority.isCurrent()) {
    throw new Error('asset_workspace_scan_authority_required')
  }
  return authority
}

function resolveAssetPathForRead(
  filePath: string,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): string {
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (!authority) {
    return resolveManifestPathForRestrictedRead(filePath, options?.canonicalReadRoot)
  }
  const lexicalPath = path.resolve(filePath)
  if (!isPathWithin(path.resolve(authority.rootPath), lexicalPath)) {
    throw new Error('asset_workspace_scan_path_outside_root')
  }
  return lexicalPath
}

async function resolveAssetPathForReadAsync(
  filePath: string,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): Promise<string> {
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (!authority) {
    return await resolveManifestPathForRestrictedReadAsync(filePath, options?.canonicalReadRoot)
  }
  const lexicalPath = path.resolve(filePath)
  if (!isPathWithin(path.resolve(authority.rootPath), lexicalPath)) {
    throw new Error('asset_workspace_scan_path_outside_root')
  }
  return lexicalPath
}

function resolveManifestPathForRestrictedRead(
  manifestPath: string,
  canonicalReadRoot?: string,
): string {
  if (!canonicalReadRoot) return manifestPath

  const manifestStats = lstatSync(manifestPath)
  if (manifestStats.isSymbolicLink()) {
    throw new Error(`Asset manifest links are not allowed in restricted inventories: ${manifestPath}`)
  }
  if (!manifestStats.isFile()) {
    throw new Error(`Asset manifest is not a regular file: ${manifestPath}`)
  }

  const canonicalRoot = realpathSync.native(canonicalReadRoot)
  const canonicalManifestPath = realpathSync.native(manifestPath)
  if (!isPathWithin(canonicalRoot, canonicalManifestPath)) {
    throw new Error(`Asset manifest is outside the restricted inventory root: ${manifestPath}`)
  }
  return canonicalManifestPath
}

async function resolveManifestPathForRestrictedReadAsync(
  manifestPath: string,
  canonicalReadRoot?: string,
): Promise<string> {
  if (!canonicalReadRoot) return manifestPath

  const manifestStats = await fsPromises.lstat(manifestPath)
  if (manifestStats.isSymbolicLink()) {
    throw new Error(`Asset manifest links are not allowed in restricted inventories: ${manifestPath}`)
  }
  if (!manifestStats.isFile()) {
    throw new Error(`Asset manifest is not a regular file: ${manifestPath}`)
  }

  const [canonicalRoot, canonicalManifestPath] = await Promise.all([
    fsPromises.realpath(canonicalReadRoot),
    fsPromises.realpath(manifestPath),
  ])
  if (!isPathWithin(canonicalRoot, canonicalManifestPath)) {
    throw new Error(`Asset manifest is outside the restricted inventory root: ${manifestPath}`)
  }
  return canonicalManifestPath
}

function readRegularUtf8FileSync(filePath: string): string {
  const descriptor = openSync(filePath, 'r')
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error('asset_scan_not_regular_file')
    return readFileSync(descriptor, 'utf8')
  } finally {
    closeSync(descriptor)
  }
}

function readAssetUtf8FileSync(
  filePath: string,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): string {
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (!authority) return readRegularUtf8FileSync(filePath)

  return checkedAssetText(authority, authority.readUtf8File(filePath))
}

function checkedAssetText(authority: AssetScannerRestrictedReadAuthority, result: ReturnType<AssetScannerRestrictedReadAuthority['readUtf8File']>) {
  if (
    !authority.isCurrent()
    || typeof result.content !== 'string'
    || !Number.isSafeInteger(result.byteLength)
    || result.byteLength < 0
    || !isPathWithin(path.resolve(authority.rootPath), path.resolve(result.absolutePath))
  ) throw new Error('asset_workspace_scan_read_identity_changed')

  return result.content
}

async function readRegularUtf8FileAsync(filePath: string): Promise<string> {
  const handle = await fsPromises.open(filePath, 'r')
  try {
    if (!(await handle.stat()).isFile()) throw new Error('asset_scan_not_regular_file')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

async function readAssetUtf8FileAsync(
  filePath: string,
  budget: AssetScanState,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): Promise<string> {
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (!authority) {
    const result = await readRegularUtf8FileAsync(filePath)
    await yieldAssetScanIfNeeded(budget)
    return result
  }
  const result = checkedAssetText(authority, authority.readUtf8FileAsync
    ? await authority.readUtf8FileAsync(filePath)
    : authority.readUtf8File(filePath))
  await yieldAssetScanIfNeeded(budget)
  return result
}

function readSkillPresentationList(value: unknown, field: 'tags' | 'slots', allowScalar = false): string[] | undefined {
  if (value === undefined || value === null || (allowScalar && typeof value === 'string' && !value.trim())) return undefined
  const list: unknown = allowScalar && typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) throw new Error(`asset_skill_${field}_invalid`)
  if (field === 'slots') {
    return uniqueStrings(list as string[])
  }
  return allowScalar ? uniqueStrings(list as string[]) : list as string[]
}

function parseAssetManifest(raw: string): AssetManifest {
  const normalizedRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const parsed = JSON.parse(normalizedRaw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('asset_scan_manifest_invalid')
  }
  if ('kind' in parsed && parsed.kind === 'skill') {
    const skill = parsed as Record<string, unknown>
    if (skill.tags === null || (typeof skill.tags === 'string' && !skill.tags.trim())) delete skill.tags
    if (skill.slots === null || (typeof skill.slots === 'string' && !skill.slots.trim())) delete skill.slots
    readSkillPresentationList(skill.tags, 'tags')
    const normalizedSlots = readSkillPresentationList(skill.slots, 'slots')
    if (normalizedSlots !== undefined) skill.slots = normalizedSlots
  }
  return parsed as AssetManifest
}

function listAssetSubdirectory(authority: AssetScannerRestrictedReadAuthority, directory: string, onUnreadableEntry: AssetDirectoryIssue): readonly AssetScannerRestrictedReadDirectoryEntry[] {
  try { return authority.listDirectory(directory, onUnreadableEntry) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (!authority.isCurrent() || (code !== 'EACCES' && code !== 'EPERM')) throw error
    onUnreadableEntry(directory, error instanceof Error ? error.message : 'Asset directory is unreadable.')
    return []
  }
}

async function listRestrictedDirectoryAsync(authority: AssetScannerRestrictedReadAuthority, directory: string, onUnreadableEntry: AssetDirectoryIssue, isolateChild = false) {
  try {
    return authority.listDirectoryAsync
      ? await authority.listDirectoryAsync(directory, onUnreadableEntry)
      : authority.listDirectory(directory, onUnreadableEntry)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (!isolateChild || !authority.isCurrent() || (code !== 'EACCES' && code !== 'EPERM')) throw error
    onUnreadableEntry(directory, error instanceof Error ? error.message : 'Asset directory is unreadable.')
    return []
  }
}

function listAssetManifestPathsSync(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  kind: AssetKind,
  onUnreadableEntry: AssetDirectoryIssue,
  options?: AssetScannerOptions,
): string[] {
  const assetDirectory = getAssetDirectory(roots, scope, kind)
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (authority) {
    const result: string[] = []
    for (const entry of authority.listDirectory(assetDirectory, onUnreadableEntry)) {

      if (entry.kind === 'file' && entry.name.endsWith('.json')) {
        result.push(entry.absolutePath)
        continue
      }
      if (entry.kind !== 'directory') continue
      const children = listAssetSubdirectory(authority, entry.absolutePath, onUnreadableEntry)
      for (const child of children) {

        if (child.kind === 'file' && ASSET_MANIFEST_FILE_NAMES.some((name) => name === child.name)) {
          result.push(child.absolutePath)
        }
      }
    }
    if (!authority.isCurrent()) throw new Error('asset_workspace_scan_authority_changed')
    return result
  }
  if (!existsSync(assetDirectory)) return []

  const result: string[] = []
  let directory: ReturnType<typeof opendirSync>; try { directory = opendirSync(assetDirectory) } catch (error) { onUnreadableEntry(assetDirectory, error instanceof Error ? error.message : String(error)); return [] }
  try {
    while (true) {
      const entry = directory.readSync()
      if (!entry) break

      const entryPath = path.join(assetDirectory, entry.name)
      if (entry.isFile() && entry.name.endsWith('.json')) {
        result.push(entryPath)
        continue
      }
      if (!entry.isDirectory()) continue
      for (const fileName of ASSET_MANIFEST_FILE_NAMES) {

        const candidatePath = path.join(entryPath, fileName)
        if (existsSync(candidatePath)) result.push(candidatePath)
      }
    }
  } finally {
    directory.closeSync()
  }
  return result
}

async function pathExists(candidatePath: string): Promise<boolean> {
  try {
    await fsPromises.access(candidatePath)
    return true
  } catch {
    return false
  }
}

async function listAssetManifestPathsAsync(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  kind: AssetKind,
  budget: AssetScanState,
  onUnreadableEntry: AssetDirectoryIssue,
  options?: AssetScannerOptions,
  directoryEntries?: readonly AssetScannerRestrictedReadDirectoryEntry[],
): Promise<string[]> {
  const assetDirectory = getAssetDirectory(roots, scope, kind)
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (authority) {
    const result: string[] = []
    for (const entry of directoryEntries ?? await listRestrictedDirectoryAsync(authority, assetDirectory, onUnreadableEntry)) {

      await yieldAssetScanIfNeeded(budget)
      if (entry.kind === 'file' && entry.name.endsWith('.json')) {
        result.push(entry.absolutePath)
      } else if (entry.kind === 'directory') {
        for (const child of await listRestrictedDirectoryAsync(authority, entry.absolutePath, onUnreadableEntry, true)) {

          await yieldAssetScanIfNeeded(budget)
          if (child.kind === 'file' && ASSET_MANIFEST_FILE_NAMES.some(name => name === child.name)) result.push(child.absolutePath)
        }
      }
    }
    if (!authority.isCurrent()) throw new Error('asset_workspace_scan_authority_changed')
    return result
  }
  if (!await pathExists(assetDirectory)) return []

  const result: string[] = []
  let directory: Awaited<ReturnType<typeof fsPromises.opendir>>; try { directory = await fsPromises.opendir(assetDirectory) } catch (error) { onUnreadableEntry(assetDirectory, error instanceof Error ? error.message : String(error)); return [] }
  try {
    while (true) {
      const entry = await directory.read()
      if (!entry) break

      await yieldAssetScanIfNeeded(budget)
      const entryPath = path.join(assetDirectory, entry.name)
      if (entry.isFile() && entry.name.endsWith('.json')) {
        result.push(entryPath)
        continue
      }
      if (!entry.isDirectory()) continue
      let childNames: Set<string>
      try {
        childNames = new Set(await fsPromises.readdir(entryPath))
      } catch {
        continue
      }
      for (const fileName of ASSET_MANIFEST_FILE_NAMES) {
        if (childNames.has(fileName)) result.push(path.join(entryPath, fileName))
      }
      await yieldAssetScanIfNeeded(budget)
    }
  } finally {
    await directory.close()
  }
  return result
}

function makeAssetId(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'skill'
}

function stripMarkdownExtension(fileName: string): string {
  return fileName.replace(/\.md$/iu, '')
}

function readRecordString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readRecordBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === 'yes' || normalized === '1') return true
  if (normalized === 'false' || normalized === 'no' || normalized === '0') return false
  return undefined
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function readRecordStringArray(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()]
  }
  if (!Array.isArray(value)) {
    return []
  }
  return uniqueStrings(value.map((item) => (typeof item === 'string' ? item : undefined)))
}

function unquoteScalar(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseFrontmatterScalar(value: string): unknown {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^(null|~)$/iu.test(trimmed)) return null
  if (/^(true|false)$/iu.test(trimmed)) {
    return trimmed.toLowerCase() === 'true'
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((item) => unquoteScalar(item))
      .filter(Boolean)
  }
  return unquoteScalar(trimmed)
}

function parseSkillMarkdownFrontmatter(raw: string): {
  fields: Record<string, unknown>
  body: string
} {
  const normalized = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  if (!normalized.startsWith('---')) {
    return { fields: {}, body: normalized }
  }

  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)
  if (!match) {
    return { fields: {}, body: normalized }
  }

  const frontmatterText = match[1] ?? ''
  const body = normalized.slice(match[0].length)
  const doc = parseDocument(frontmatterText, { prettyErrors: false })
  if (doc.errors.length === 0) {
    const parsed: unknown = doc.toJSON()
    if (parsed === null || parsed === undefined) {
      return { fields: {}, body }
    }
    if (typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { fields: parsed as Record<string, unknown>, body }
    }
  }

  const fields: Record<string, unknown> = {}
  const lines = frontmatterText.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (!line.trim() || line.trim().startsWith('#')) continue
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/u)
    if (!keyMatch) continue
    const key = keyMatch[1]!
    const inlineValue = keyMatch[2] ?? ''
    if (/^[>|][+-]?$/u.test(inlineValue.trim())) {
      const blockLines: string[] = []
      let cursor = index + 1
      while (cursor < lines.length) {
        const nextLine = lines[cursor]!
        if (nextLine.trim() && !/^\s+/u.test(nextLine)) break
        blockLines.push(nextLine.replace(/^\s+/u, ''))
        cursor += 1
      }
      fields[key] = inlineValue.trim().startsWith('>')
        ? blockLines.filter(Boolean).join(' ')
        : blockLines.join('\n').trim()
      index = cursor - 1
      continue
    }
    if (inlineValue.trim()) {
      fields[key] = parseFrontmatterScalar(inlineValue)
      continue
    }

    const items: string[] = []
    let cursor = index + 1
    while (cursor < lines.length) {
      const itemMatch = lines[cursor]!.match(/^\s*-\s*(.*)$/u)
      if (!itemMatch) break
      const item = unquoteScalar(itemMatch[1] ?? '')
      if (item) items.push(item)
      cursor += 1
    }
    if (items.length > 0) {
      fields[key] = items
      index = cursor - 1
    } else {
      fields[key] = null
    }
  }

  return {
    fields,
    body,
  }
}

function firstMarkdownHeading(body: string): string | undefined {
  const line = body.split(/\r?\n/u).find((item) => /^#\s+\S/u.test(item.trim()))
  return line?.replace(/^#\s+/u, '').trim() || undefined
}

function firstMarkdownParagraph(body: string): string | undefined {
  const paragraph = body
    .split(/\r?\n\r?\n/u)
    .map((item) => item.trim())
    .find((item) => item && !item.startsWith('#'))
  return paragraph
    ? paragraph.replace(/\s+/gu, ' ').slice(0, 240)
    : undefined
}

function normalizeDirectSkillSource(value: unknown): SkillAsset['source'] {
  const source = readRecordString(value)?.toLowerCase()
  if (source === 'community') return 'community'
  if (source === 'imported') return 'imported'
  return 'local'
}

function normalizeDirectSkillLifecycle(fields: Record<string, unknown>): string {
  return readRecordString(fields.lifecycle)
    ?? readRecordString(fields.status)
    ?? 'draft_pending_review'
}

function directSkillEnabled(fields: Record<string, unknown>): boolean {
  const explicit = readRecordBoolean(fields.enabled)
  if (explicit !== undefined) return explicit
  const lifecycle = normalizeDirectSkillLifecycle(fields)
  return lifecycle === 'active'
}

function directSkillMcpDependencies(mcpRequirements: string[]): SkillAsset['dependencies'] {
  if (mcpRequirements.length === 0) return undefined
  return uniqueStrings(mcpRequirements.map((requirement) => requirement.split(':')[0] || requirement))
    .map((id) => ({ kind: 'mcp-server', id }))
}

export function directSkillAssetFromMarkdown(input: {
  scope: AssetStoreScope
  filePath: string
  raw: string
}): SkillAsset {
  const { fields, body } = parseSkillMarkdownFrontmatter(input.raw)
  const fileName = path.basename(input.filePath)
  const fileStem = stripMarkdownExtension(fileName)
  const id = readRecordString(fields.id) ?? makeAssetId(fileStem)
  const name = readRecordString(fields.name) ?? firstMarkdownHeading(body) ?? id
  const source = normalizeDirectSkillSource(fields.source)
  const allowedToolsHyphen = typeof fields['allowed-tools'] === 'string'
    ? fields['allowed-tools'].trim().split(/\s+/u).filter(Boolean)
    : readRecordStringArray(fields['allowed-tools'])
  const toolRequirements = uniqueStrings([
    ...allowedToolsHyphen,
    ...readRecordStringArray(fields.allowedTools),
    ...readRecordStringArray(fields.tools),
    ...readRecordStringArray(fields.toolRequirements),
  ])
  const mcpRequirements = uniqueStrings(readRecordStringArray(fields.mcpRequirements))
  const lifecycle = normalizeDirectSkillLifecycle(fields)
  const pathsGlob = readRecordStringArray(fields.pathsGlob)
  const scene = readRecordString(fields.scene)
  const tags = readSkillPresentationList(fields.tags, 'tags', true) ?? []
  const slots = readSkillPresentationList(fields.slots, 'slots', true)

  return {
    id,
    kind: 'skill',
    schemaVersion: 1,
    version: readRecordString(fields.version) ?? '0.1.0',
    name,
    description: readRecordString(fields.description) ?? firstMarkdownParagraph(body) ?? `${name} skill.`,
    source,
    scope: input.scope === 'workspace' ? 'workspace' : 'global',
    enabled: directSkillEnabled(fields),
    entry: fileName,
    inputContract: readRecordString(fields.input) ?? readRecordString(fields.inputContract),
    outputContract: readRecordString(fields.output) ?? readRecordString(fields.outputContract),
    dependencies: directSkillMcpDependencies(mcpRequirements),
    toolRequirements,
    mcpRequirements,
    tags,
    ...(slots !== undefined ? { slots } : {}),
    metadata: {
      sourceKind: source === 'imported' ? 'imported' : 'local',
      sourceLabel: input.scope === 'workspace' ? 'Workspace Skill file' : 'Profile Skill file',
      storage: 'skill-markdown-file.v1',
      lifecycle,
      body,
      bodyStorage: 'asset-entry',
      bodyFormat: 'markdown',
      ...(scene ? { scene } : {}),
      ...(pathsGlob.length > 0 ? { pathsGlob } : {}),
      ...(Object.keys(fields).length > 0 ? { frontmatter: fields } : {}),
    },
  }
}

function listDirectSkillMarkdownPaths(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  onUnreadableEntry: AssetDirectoryIssue,
  options?: AssetScannerOptions,
): string[] {
  const skillDirectory = getAssetDirectory(roots, scope, 'skill')
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (authority) {
    const result: string[] = []
    for (const entry of authority.listDirectory(skillDirectory, onUnreadableEntry)) {

      if (entry.kind === 'file' && entry.name.endsWith('.md')) result.push(entry.absolutePath)
    }
    if (!authority.isCurrent()) throw new Error('asset_workspace_scan_authority_changed')
    return result
  }
  if (!existsSync(skillDirectory)) {
    return []
  }

  const result: string[] = []
  const directory = opendirSync(skillDirectory)
  try {
    while (true) {
      const entry = directory.readSync()
      if (!entry) break

      if (entry.isFile() && entry.name.endsWith('.md')) {
        result.push(path.join(skillDirectory, entry.name))
      }
    }
  } finally {
    directory.closeSync()
  }
  return result
}

async function listDirectSkillMarkdownPathsAsync(
  roots: FileAssetStoreRoots,
  scope: AssetStoreScope,
  budget: AssetScanState,
  onUnreadableEntry: AssetDirectoryIssue,
  options?: AssetScannerOptions,
): Promise<{ paths: string[]; entries?: readonly AssetScannerRestrictedReadDirectoryEntry[] }> {
  const skillDirectory = getAssetDirectory(roots, scope, 'skill')
  const authority = requireWorkspaceReadAuthority(scope, options)
  if (authority) {
    const result: string[] = []
    const entries = await listRestrictedDirectoryAsync(authority, skillDirectory, onUnreadableEntry)
    for (const entry of entries) {

      await yieldAssetScanIfNeeded(budget)
      if (entry.kind === 'file' && entry.name.endsWith('.md')) result.push(entry.absolutePath)
    }
    if (!authority.isCurrent()) throw new Error('asset_workspace_scan_authority_changed')
    return { paths: result, entries }
  }
  if (!await pathExists(skillDirectory)) return { paths: [] }

  const result: string[] = []
  const directory = await fsPromises.opendir(skillDirectory)
  try {
    while (true) {
      const entry = await directory.read()
      if (!entry) break

      await yieldAssetScanIfNeeded(budget)
      if (entry.isFile() && entry.name.endsWith('.md')) {
        result.push(path.join(skillDirectory, entry.name))
      }
    }
  } finally {
    await directory.close()
  }
  return { paths: result }
}

function assertManifestKind(expectedKind: AssetKind, manifest: AssetManifest, manifestPath: string): void {
  if (manifest.kind !== expectedKind) {
    throw new Error(
      `Asset manifest kind mismatch for "${manifestPath}". Expected "${expectedKind}" but received "${manifest.kind}".`,
    )
  }

  if (!manifest.id) {
    throw new Error(`Asset manifest "${manifestPath}" is missing required field "id".`)
  }
}

function resolveSkillEntryPath(manifestPath: string, asset: SkillAsset): string | null {
  if (!asset.entry || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(asset.entry) || path.isAbsolute(asset.entry)) {
    return null
  }

  const assetDirectory = path.resolve(path.dirname(manifestPath))
  const entryPath = path.resolve(assetDirectory, asset.entry)
  const relative = path.relative(assetDirectory, entryPath)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return null
  }

  return entryPath
}

function readSkillEntryBody(
  manifestPath: string,
  asset: SkillAsset,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): string | null {
  const entryPath = resolveSkillEntryPath(manifestPath, asset)
  if (!entryPath) return null
  if (scope !== 'workspace' && !existsSync(entryPath)) return null
  try {
    const consumedEntryPath = resolveAssetPathForRead(entryPath, scope, options)
    return readAssetUtf8FileSync(consumedEntryPath, scope, options)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

async function readSkillEntryBodyAsync(
  manifestPath: string,
  asset: SkillAsset,
  budget: AssetScanState,
  scope: AssetStoreScope,
  options?: AssetScannerOptions,
): Promise<string | null> {
  const entryPath = resolveSkillEntryPath(manifestPath, asset)
  if (!entryPath) return null
  if (scope !== 'workspace' && !await pathExists(entryPath)) return null
  try {
    const consumedEntryPath = await resolveAssetPathForReadAsync(entryPath, scope, options)
    return await readAssetUtf8FileAsync(consumedEntryPath, budget, scope, options)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

function hydrateSkillEntryBody(manifestPath: string, asset: AssetManifest, entryBody?: string | null): AssetManifest {
  if (asset.kind !== 'skill') {
    return asset
  }

  const metadata = asset.metadata && typeof asset.metadata === 'object' && !Array.isArray(asset.metadata)
    ? asset.metadata
    : {}
  const body = entryBody == null ? null : entryBody.startsWith('\uFEFF') ? entryBody.slice(1) : entryBody
  // File-backed skills use the current entry, including an intentionally empty file.
  // A missing entry keeps any retained metadata body available to its consumers.
  const entryOwnsBody = metadata.bodyStorage === 'asset-entry' && body !== null
  if (!entryOwnsBody && typeof metadata.body === 'string' && metadata.body.trim()) {
    return asset
  }

  if (body === null || (!entryOwnsBody && !body)) {
    return asset
  }

  return {
    ...asset,
    metadata: {
      ...metadata,
      body,
      bodyStorage: metadata.bodyStorage ?? 'asset-entry',
      bodyFormat: metadata.bodyFormat ?? 'markdown',
    },
  }
}

export function scanFileAssets(
  roots: FileAssetStoreRoots,
  options?: AssetScannerOptions,
): AssetScanResult {
  const scopes = options?.scopes ?? (roots.workspaceRoot ? ['profile', 'workspace'] : ['profile'])
  const kinds = options?.kinds ?? [...ASSET_KINDS]
  const assets: AssetScanEntry[] = []
  const errors: AssetScanError[] = []

  const captureError = (
    scope: AssetStoreScope,
    kind: AssetKind,
    manifestPath: string,
    error: unknown,
    fallback: string,
  ): void => {
    errors.push({
      scope,
      kind,
      manifestPath,
      message: error instanceof Error ? error.message : fallback,
    })
  }

  for (const scope of scopes) {
    for (const kind of kinds) {
      const unreadableEntries = new Set<string>()
      const onUnreadableEntry: AssetDirectoryIssue = (manifestPath, message) => {
        if (unreadableEntries.has(manifestPath)) return
        unreadableEntries.add(manifestPath)
        errors.push({ scope, kind, manifestPath, message })
      }
      if (kind === 'skill') {
        let markdownPaths: string[]
        try {
          markdownPaths = listDirectSkillMarkdownPaths(roots, scope, onUnreadableEntry, options)
        } catch (error) {
          captureError(
            scope,
            kind,
            getAssetDirectory(roots, scope, kind),
            error,
            'Unknown skill directory scan error',
          )

          markdownPaths = []
        }
        for (const markdownPath of markdownPaths) {
          try {
            const consumedMarkdownPath = resolveAssetPathForRead(
              markdownPath,
              scope,
              options,
            )
            const raw = readAssetUtf8FileSync(consumedMarkdownPath, scope, options)
            const asset = directSkillAssetFromMarkdown({
              scope,
              filePath: consumedMarkdownPath,
              raw,
            })
            assets.push({
              scope,
              kind,
              manifestPath: consumedMarkdownPath,
              asset,
              contentHash: createContentHash(raw),
            })
          } catch (error) {
            captureError(
              scope,
              kind,
              markdownPath,
              error,
              'Unknown skill markdown scan error',
            )

          }
        }
      }

      let manifestPaths: string[]
      try {
        manifestPaths = listAssetManifestPathsSync(roots, scope, kind, onUnreadableEntry, options)
      } catch (error) {
        captureError(
          scope,
          kind,
          getAssetDirectory(roots, scope, kind),
          error,
          'Unknown asset directory scan error',
        )

        continue
      }
      for (const manifestPath of manifestPaths) {
        try {
          const consumedManifestPath = resolveAssetPathForRead(
            manifestPath,
            scope,
            options,
          )
          const raw = readAssetUtf8FileSync(consumedManifestPath, scope, options)
          const asset = parseAssetManifest(raw)
          assertManifestKind(kind, asset, consumedManifestPath)
          const skillEntryBody = asset.kind === 'skill'
            ? readSkillEntryBody(consumedManifestPath, asset, scope, options)
            : null
          const hydratedAsset = hydrateSkillEntryBody(consumedManifestPath, asset, skillEntryBody)
          assets.push({
            scope,
            kind,
            manifestPath: consumedManifestPath,
            asset: hydratedAsset,
            contentHash: createContentHash(`${raw}\n${skillEntryBody ?? ''}`),
          })
        } catch (error) {
          captureError(
            scope,
            kind,
            manifestPath,
            error,
            'Unknown asset scan error',
          )

        }
      }
    }
  }

  return { assets, errors }
}

/**
 * Cooperative main-process scanner for refresh/warm-up paths. It applies the
 * read authority of the synchronous API. Directory walks
 * yield periodically; background I/O has no implicit wall-clock deadline.
 */
export async function scanFileAssetsInBackground(
  roots: FileAssetStoreRoots,
  options?: AssetScannerOptions,
): Promise<AssetScanResult> {
  const scopes = options?.scopes ?? (roots.workspaceRoot ? ['profile', 'workspace'] : ['profile'])
  const kinds = options?.kinds ?? [...ASSET_KINDS]
  const assets: AssetScanEntry[] = []
  const errors: AssetScanError[] = []
  const budget: AssetScanState = { asyncOperations: 0 }

  const captureError = (
    scope: AssetStoreScope,
    kind: AssetKind,
    manifestPath: string,
    error: unknown,
    fallback: string,
  ): void => {
    errors.push({
      scope,
      kind,
      manifestPath,
      message: error instanceof Error ? error.message : fallback,
    })
  }

  for (const scope of scopes) {
    for (const kind of kinds) {
      if (scope === 'profile' && kind === 'prompt-module' && !options?.restrictedReadAuthority) {
        const promptScan = await scanProfilePromptModulesInBackground({
          profileRoot: roots.profileRoot,
          canonicalReadRoot: options?.canonicalReadRoot,
        })
        assets.push(...promptScan.assets)
        errors.push(...promptScan.errors)
        continue
      }
      const unreadableEntries = new Set<string>()
      const onUnreadableEntry: AssetDirectoryIssue = (manifestPath, message) => {
        if (unreadableEntries.has(manifestPath)) return
        unreadableEntries.add(manifestPath)
        errors.push({ scope, kind, manifestPath, message })
      }
      // One authorized directory snapshot covers both loose Markdown and manifests.
      let skillEntries: readonly AssetScannerRestrictedReadDirectoryEntry[] | undefined
      if (kind === 'skill') {
        if (scope === 'workspace' && options?.takeWorkspaceSkills && options.restrictedReadAuthority?.isCurrent()) {
          const prepared = await options.takeWorkspaceSkills()
          if (prepared && options.restrictedReadAuthority.isCurrent()) {
            assets.push(...prepared.assets)
            continue
          }
        }
        let markdownPaths: string[]
        try {
          const listed = await listDirectSkillMarkdownPathsAsync(roots, scope, budget, onUnreadableEntry, options)
          markdownPaths = listed.paths
          skillEntries = listed.entries
        } catch (error) {
          captureError(
            scope,
            kind,
            getAssetDirectory(roots, scope, kind),
            error,
            'Unknown skill directory scan error',
          )

          markdownPaths = []
        }
        for (const markdownPath of markdownPaths) {
          try {
            const consumedMarkdownPath = await resolveAssetPathForReadAsync(
              markdownPath,
              scope,
              options,
            )
            const raw = await readAssetUtf8FileAsync(consumedMarkdownPath, budget, scope, options)
            const asset = directSkillAssetFromMarkdown({
              scope,
              filePath: consumedMarkdownPath,
              raw,
            })
            assets.push({
              scope,
              kind,
              manifestPath: consumedMarkdownPath,
              asset,
              contentHash: createContentHash(raw),
            })
          } catch (error) {
            captureError(
              scope,
              kind,
              markdownPath,
              error,
              'Unknown skill markdown scan error',
            )

          }
        }
      }

      let manifestPaths: string[]
      try {
        manifestPaths = await listAssetManifestPathsAsync(roots, scope, kind, budget, onUnreadableEntry, options, skillEntries)
      } catch (error) {
        captureError(
          scope,
          kind,
          getAssetDirectory(roots, scope, kind),
          error,
          'Unknown asset directory scan error',
        )

        continue
      }
      for (const manifestPath of manifestPaths) {
        try {
          const consumedManifestPath = await resolveAssetPathForReadAsync(
            manifestPath,
            scope,
            options,
          )
          const raw = await readAssetUtf8FileAsync(consumedManifestPath, budget, scope, options)
          const asset = parseAssetManifest(raw)
          assertManifestKind(kind, asset, consumedManifestPath)
          const skillEntryBody = asset.kind === 'skill'
            ? await readSkillEntryBodyAsync(consumedManifestPath, asset, budget, scope, options)
            : null
          const hydratedAsset = hydrateSkillEntryBody(consumedManifestPath, asset, skillEntryBody)
          assets.push({
            scope,
            kind,
            manifestPath: consumedManifestPath,
            asset: hydratedAsset,
            contentHash: createContentHash(`${raw}\n${skillEntryBody ?? ''}`),
          })
        } catch (error) {
          captureError(
            scope,
            kind,
            manifestPath,
            error,
            'Unknown asset scan error',
          )

        }
      }
    }
  }

  return { assets, errors }
}

export function assetFileVersion(stats: BigIntStats): string {
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.size, stats.mode, stats.nlink].join(':')
}

async function readVersionedPreset(filePath: string, canonicalRoot: string, knownVersion?: string) {
  async function inspectPath() {
    const [stats, resolved] = await Promise.all([fsPromises.lstat(filePath, { bigint: true }), fsPromises.realpath(filePath)])
    if (!stats.isFile() || stats.isSymbolicLink() || !isPathWithin(canonicalRoot, resolved)) throw new Error('asset_scan_preset_path_changed')
    return { resolved, version: assetFileVersion(stats) }
  }
  const before = await inspectPath()
  const handle = await fsPromises.open(before.resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || assetFileVersion(opened) !== before.version) throw new Error('asset_scan_file_changed')
    const content = knownVersion === before.version ? undefined : await handle.readFile('utf8')
    const [checked, after] = await Promise.all([handle.stat({ bigint: true }), inspectPath()])
    if (assetFileVersion(checked) !== before.version || after.version !== before.version
      || normalizeForCompare(after.resolved) !== normalizeForCompare(before.resolved)) throw new Error('asset_scan_file_changed')
    return { version: before.version, content }
  } finally { await handle.close() }
}

/** IDs are declared inside manifests. Reconcile membership and checked file versions
 * before selecting IDs so an external editor may move an ID into any existing file. */
export async function scanSelectedToolPresets(roots: FileAssetStoreRoots, scope: AssetStoreScope, ids: ReadonlySet<string>, sessionId: string,
  authority?: AssetScannerRestrictedReadAuthority): Promise<AssetScanResult> {
  const kind = 'tool-preset'
  const directory = getAssetDirectory(roots, scope, kind)
  const key = JSON.stringify([scope, directory])
  const index = bindPresetVersions(sessionId, scope, key)
  const previous = index.versions
  const next = new Map<string, PresetVersion>()
  const assets: AssetScanEntry[] = []
  const errors: AssetScanError[] = []
  const issue = (manifestPath: string, message: string) => { errors.push({ scope, kind, manifestPath, message }) }
  const options = { restrictedReadAuthority: authority }
  const budget = { asyncOperations: 0 }
  try {
    let canonicalRoot = ''
    if (!authority) {
      try { canonicalRoot = await fsPromises.realpath(roots.profileRoot) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
        index.versions = next
        return { assets, errors }
      }
    }
    const paths = await listAssetManifestPathsAsync(roots, scope, kind, budget, issue, options)
    for (const file of paths) {
      try {
        const manifestPath = await resolveAssetPathForReadAsync(file, scope, options)
        const cached = previous?.get(manifestPath)
        const value = authority
          ? authority.readVersionedUtf8File ? await authority.readVersionedUtf8File(manifestPath, cached?.version)
            : { version: '', content: await readAssetUtf8FileAsync(manifestPath, budget, scope, options) }
          : await readVersionedPreset(manifestPath, canonicalRoot, cached?.version)
        let parsed = cached
        if (value.content !== undefined) {
          const asset = parseAssetManifest(value.content)
          assertManifestKind(kind, asset, manifestPath)
          parsed = { version: value.version, entry: { scope, kind, manifestPath, asset, contentHash: createContentHash(value.content + '\n') } }
        }
        if (!parsed || parsed.version !== value.version) throw new Error('asset_scan_file_changed')
        next.set(manifestPath, parsed)
        if (ids.has(parsed.entry.asset.id)) assets.push(parsed.entry)
      } catch (error) { issue(file, error instanceof Error ? error.message : String(error)) }
      await yieldAssetScanIfNeeded(budget)
    }
    if (authority && !authority.isCurrent()) throw new Error('asset_workspace_scan_authority_changed')
    if (canonicalRoot && normalizeForCompare(await fsPromises.realpath(roots.profileRoot)) !== normalizeForCompare(canonicalRoot)) {
      throw new Error('asset_scan_preset_root_changed')
    }
    index.versions = next
  } catch (error) {
    assets.length = 0
    issue(directory, error instanceof Error ? error.message : String(error))
  }
  return { assets, errors }
}

export function readScannedAssetManifest(entry: Pick<AssetScanEntry, 'manifestPath' | 'kind'>): AssetManifest {
  return parseAssetManifest(readRegularUtf8FileSync(entry.manifestPath))
}

export function toAssetRecord(
  entry: AssetScanEntry,
  input?: { workspaceId?: string | null },
): AssetRecord {
  return {
    assetId: entry.asset.id,
    kind: entry.asset.kind,
    name: entry.asset.name,
    scope: entry.asset.scope,
    source: entry.asset.source,
    version: entry.asset.version,
    enabled: entry.asset.enabled,
    workspaceId: input?.workspaceId ?? null,
    filePath: entry.manifestPath,
    contentHash: entry.contentHash,
    updatedAt: entry.asset.updatedAt,
  }
}
