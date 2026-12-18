// SPDX-License-Identifier: MPL-2.0
import type { AssetReference, AssetSource, AssetStoreScope, SkillAsset } from '@shared/assets/assetContracts'

export type SkillDraftSourceKind = 'builtin' | 'local' | 'imported'
export type SkillDraftStoreScope = Exclude<AssetStoreScope, 'system'>
export const SKILL_BODY_ENTRY_FILE = 'SKILL.md'

export interface SkillDraftDependency {
  id: string
  label: string
  kind: 'tool' | 'mcp'
  required?: boolean
}

export interface SkillDraftProfile {
  id: string
  name: string
  description: string
  source: string
  input: string
  output: string
  outputKind?: 'replacement' | 'answer'
  tools: string[]
  dependencies?: SkillDraftDependency[]
  scene: string
  enabled: boolean
  sourceKind?: SkillDraftSourceKind
  entry?: string
  body?: string
  forkedFrom?: AssetReference
  storeScope?: SkillDraftStoreScope
  manifestPath?: string
  slots?: string[]
  tags?: string[]
}

const SKILL_ASSET_SCHEMA_VERSION = 1
const SKILL_DRAFT_ENTRY_PREFIX = 'local-draft://skill/'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function readStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map((item) => item.trim())
    : []
}

function makeSkillId(input: string) {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'skill'
}

function normalizeSourceKind(value: unknown): SkillDraftSourceKind {
  if (value === 'builtin' || value === 'imported' || value === 'local') {
    return value
  }
  return 'local'
}

function sourceKindToAssetSource(sourceKind?: SkillDraftSourceKind): AssetSource {
  if (sourceKind === 'builtin') return 'official'
  if (sourceKind === 'imported') return 'imported'
  return 'local'
}

function normalizeOutputKind(value: unknown): SkillDraftProfile['outputKind'] {
  if (value === 'replacement' || value === 'answer') {
    return value
  }
  return undefined
}

function normalizeAssetReference(value: unknown): AssetReference | undefined {
  if (!isRecord(value)) return undefined
  const kind = readString(value.kind)
  const id = readString(value.id)
  if (kind !== 'skill' || !id) return undefined
  return { kind: 'skill', id }
}

function normalizeStoreScope(value: unknown): SkillDraftStoreScope | undefined {
  if (value === 'profile' || value === 'workspace') {
    return value
  }
  return undefined
}

export function buildSkillBodyFileContent(skill: Pick<SkillDraftProfile, 'name' | 'description' | 'body'>): string {
  if (skill.body !== undefined) return skill.body
  const body = [
    `# ${skill.name}`,
    '',
    skill.description,
  ].filter(Boolean).join('\n')
  return `${body.trimEnd()}\n`
}

export function normalizeSkillDraftDependencies(value: unknown): SkillDraftDependency[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item): SkillDraftDependency | null => {
      if (typeof item === 'string' && item.trim()) {
        const id = item.trim()
        return { id, label: id, kind: 'tool' }
      }
      if (!isRecord(item)) return null
      const id = readString(item.id)
      const label = readString(item.label) || id
      const kind = item.kind === 'mcp' ? 'mcp' : 'tool'
      if (!id || !label) return null
      return {
        id,
        label,
        kind,
        ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
      }
    })
    .filter((item): item is SkillDraftDependency => Boolean(item))
}

function mcpAssetRefFromRequirement(requirement: string): AssetReference {
  return {
    kind: 'mcp-server',
    id: requirement.split(':')[0] || requirement,
  }
}

function uniqueStrings(values: string[]) {
  return Array.from(new Set(values.filter(Boolean)))
}

function dependencyAssetRefs(dependencies: SkillDraftDependency[]) {
  const refs = dependencies
    .filter((dependency) => dependency.kind === 'mcp')
    .map((dependency) => mcpAssetRefFromRequirement(dependency.id))
  const byKey = new Map(refs.map((ref) => [`${ref.kind}:${ref.id}`, ref]))
  return [...byKey.values()]
}

export function skillDraftProfileToAsset(skill: SkillDraftProfile, now = new Date().toISOString()): SkillAsset {
  const dependencies = normalizeSkillDraftDependencies(skill.dependencies)
  const toolRequirements = uniqueStrings([
    ...skill.tools,
    ...dependencies.filter((dependency) => dependency.kind === 'tool').map((dependency) => dependency.id),
  ])
  const mcpRequirements = uniqueStrings(
    dependencies.filter((dependency) => dependency.kind === 'mcp').map((dependency) => dependency.id),
  )

  const metadata: SkillAsset['metadata'] = {
    sourceLabel: skill.source,
    sourceKind: skill.sourceKind ?? 'local',
    scene: skill.scene,
    storage: 'method-assets.v1',
    draft: skill.sourceKind !== 'builtin',
    ...(skill.outputKind ? { outputKind: skill.outputKind, output: { kind: skill.outputKind } } : {}),
    ...(skill.body ? { bodyStorage: 'method-assets.v1:skills[].body', bodyFormat: 'markdown' } : {}),
    ...(skill.forkedFrom ? { forkedFrom: skill.forkedFrom } : {}),
    ...(skill.storeScope ? { storeScope: skill.storeScope } : {}),
    ...(skill.manifestPath ? { manifestPath: skill.manifestPath } : {}),
  }

  return {
    id: skill.id,
    kind: 'skill',
    schemaVersion: SKILL_ASSET_SCHEMA_VERSION,
    version: '0.1.0',
    name: skill.name,
    description: skill.description,
    source: sourceKindToAssetSource(skill.sourceKind),
    scope: skill.sourceKind === 'builtin' ? 'global' : 'workspace',
    enabled: skill.enabled,
    ...(skill.slots !== undefined ? { slots: [...skill.slots] } : {}),
    ...(skill.tags !== undefined ? { tags: [...skill.tags] } : {}),
    entry: skill.entry || `${SKILL_DRAFT_ENTRY_PREFIX}${skill.id}`,
    inputContract: skill.input,
    outputContract: skill.output,
    ...(dependencyAssetRefs(dependencies).length > 0 ? { dependencies: dependencyAssetRefs(dependencies) } : {}),
    ...(toolRequirements.length > 0 ? { toolRequirements } : {}),
    ...(mcpRequirements.length > 0 ? { mcpRequirements } : {}),
    updatedAt: now,
    metadata,
  }
}

export function skillDraftProfileToFileAsset(
  skill: SkillDraftProfile,
  storeScope: SkillDraftStoreScope,
  now = new Date().toISOString(),
): SkillAsset {
  const asset = skillDraftProfileToAsset({
    ...skill,
    entry: SKILL_BODY_ENTRY_FILE,
  }, now)

  return {
    ...asset,
    scope: storeScope === 'workspace' ? 'workspace' : 'global',
    entry: SKILL_BODY_ENTRY_FILE,
    metadata: {
      ...(asset.metadata ?? {}),
      storage: 'asset-file-store.v1',
      bodyStorage: 'asset-entry',
      bodyFormat: 'markdown',
    },
  }
}

export function skillAssetToDraftProfile(asset: SkillAsset): SkillDraftProfile {
  const toolRequirements = readStringArray(asset.toolRequirements)
  const mcpRequirements = readStringArray(asset.mcpRequirements)
  const metadata = isRecord(asset.metadata) ? asset.metadata : {}
  const sourceKind = normalizeSourceKind(metadata.sourceKind)
  const outputRecord = isRecord(metadata.output) ? metadata.output : {}
  return {
    id: asset.id,
    name: asset.name || asset.id,
    description: asset.description || '本地 Skill 草稿。',
    source: readString(metadata.sourceLabel) || asset.source,
    input: asset.inputContract || '当前任务上下文',
    output: asset.outputContract || '结构化建议',
    outputKind: normalizeOutputKind(metadata.outputKind) ?? normalizeOutputKind(outputRecord.kind),
    tools: toolRequirements,
    dependencies: [
      ...toolRequirements.map((tool) => ({ id: tool, label: tool, kind: 'tool' as const })),
      ...mcpRequirements.map((item) => ({ id: item, label: item, kind: 'mcp' as const })),
    ],
    scene: readString(metadata.scene) || '自定义场景',
    enabled: asset.enabled,
    ...(asset.slots !== undefined ? { slots: [...asset.slots] } : {}),
    ...(asset.tags !== undefined ? { tags: [...asset.tags] } : {}),
    sourceKind,
    entry: asset.entry,
    body: typeof metadata.body === 'string' ? metadata.body : undefined,
    forkedFrom: normalizeAssetReference(metadata.forkedFrom),
    storeScope: normalizeStoreScope(metadata.storeScope),
    manifestPath: readString(metadata.manifestPath),
  }
}

export function normalizeSkillDraftProfile(value: unknown): SkillDraftProfile | null {
  if (!isRecord(value)) return null
  if (value.kind === 'skill') {
    return skillAssetToDraftProfile(value as unknown as SkillAsset)
  }
  if (isRecord(value.asset) && value.asset.kind === 'skill') {
    const fromAsset = skillAssetToDraftProfile(value.asset as unknown as SkillAsset)
    return {
      ...fromAsset,
      name: readString(value.name) || fromAsset.name,
      description: readString(value.description) || fromAsset.description,
      source: readString(value.source) || fromAsset.source,
      input: readString(value.input) || fromAsset.input,
      output: readString(value.output) || fromAsset.output,
      outputKind: normalizeOutputKind(value.outputKind) ?? fromAsset.outputKind,
      scene: readString(value.scene) || fromAsset.scene,
      enabled: typeof value.enabled === 'boolean' ? value.enabled : fromAsset.enabled,
      sourceKind: normalizeSourceKind(value.sourceKind ?? fromAsset.sourceKind),
      entry: readString(value.entry) || fromAsset.entry,
      body: typeof value.body === 'string' ? value.body : fromAsset.body,
      forkedFrom: normalizeAssetReference(value.forkedFrom) ?? fromAsset.forkedFrom,
      storeScope: normalizeStoreScope(value.storeScope) ?? fromAsset.storeScope,
      manifestPath: readString(value.manifestPath) || fromAsset.manifestPath,
      slots: value.slots === undefined ? fromAsset.slots : readStringArray(value.slots),
      tags: value.tags === undefined ? fromAsset.tags : readStringArray(value.tags),
    }
  }

  const name = readString(value.name) || readString(value.id)
  if (!name) return null
  const id = readString(value.id) || makeSkillId(name)
  const tools = readStringArray(value.tools)
  const dependencies = normalizeSkillDraftDependencies(value.dependencies)
  return {
    id,
    name,
    description: readString(value.description) || '本地 Skill 草稿。',
    source: readString(value.source) || '本地草稿',
    input: readString(value.input) || '当前任务上下文',
    output: readString(value.output) || '结构化建议',
    outputKind: normalizeOutputKind(value.outputKind),
    tools: tools.length > 0
      ? tools
      : dependencies.filter((dependency) => dependency.kind === 'tool').map((dependency) => dependency.id),
    dependencies,
    scene: readString(value.scene) || '自定义场景',
    enabled: typeof value.enabled === 'boolean' ? value.enabled : false,
    sourceKind: normalizeSourceKind(value.sourceKind),
    entry: readString(value.entry),
    body: typeof value.body === 'string' ? value.body : undefined,
    forkedFrom: normalizeAssetReference(value.forkedFrom),
    storeScope: normalizeStoreScope(value.storeScope),
    manifestPath: readString(value.manifestPath),
    ...(value.slots !== undefined ? { slots: readStringArray(value.slots) } : {}),
    ...(value.tags !== undefined ? { tags: readStringArray(value.tags) } : {}),
  }
}
