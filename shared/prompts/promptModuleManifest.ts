// SPDX-License-Identifier: MPL-2.0
import { normalizePersonaSamplingParameters, PERSONA_SAMPLING_PARAMETER_KEYS } from '../agents/agentProfiles'
import { stableJson } from './prompt-envelope/hash'
import type { PromptModuleAsset } from '../assets/assetContracts'

export const PROMPT_MODULE_SCHEMA_VERSION = 1

export const PROMPT_MODULE_IMPORT_FINDING_CODES = [
  'new',
  'exact_duplicate',
  'same_id_same_content',
  'same_id_different_content',
  'content_duplicate',
  'version_upgrade',
  'version_downgrade',
] as const

export type PromptModuleImportFindingCode = (typeof PROMPT_MODULE_IMPORT_FINDING_CODES)[number]
export type PromptModuleImportRecommendation = 'add' | 'skip' | 'replace' | 'review'

export interface PromptModuleImportPreflightResult {
  incoming: PromptModuleAsset
  contentHash: string
  localContentHash?: string
  matchedLocal?: PromptModuleAsset
  duplicateLocal?: PromptModuleAsset
  findings: PromptModuleImportFindingCode[]
  primaryFinding: PromptModuleImportFindingCode
  recommendedAction: PromptModuleImportRecommendation
}

export interface PromptModuleImportPreflightReport {
  generatedAt: string
  total: number
  summary: Record<PromptModuleImportFindingCode, number>
  diagnostics?: Array<{ path: string; message: string; value: unknown }>
  results: PromptModuleImportPreflightResult[]
}

export function normalizePromptModuleContent(input: string | undefined): string {
  return (input ?? '').replace(/\r\n?/g, '\n').trim()
}

export function hashPromptModuleContent(input: string | undefined): string {
  const normalized = normalizePromptModuleContent(input)
  let hash = 0x811c9dc5
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function computePromptModuleContentHash(asset: PromptModuleAsset): string {
  if (typeof asset.inlineContent === 'string') {
    return hashPromptModuleContent(asset.inlineContent)
  }
  if (typeof asset.contentHash === 'string' && /^[a-f0-9]{8,64}$/i.test(asset.contentHash.trim())) {
    return asset.contentHash.trim().toLowerCase()
  }
  if (typeof asset.contentRef === 'string' && asset.contentRef.trim()) {
    return hashPromptModuleContent(`contentRef:${asset.contentRef}`)
  }
  return hashPromptModuleContent(asset.inlineContent)
}

/** Validate the understood activation fields independently of opaque manifest data. */
export function promptModuleFieldIssue(asset: Record<string, unknown> | PromptModuleAsset): string | undefined {
  for (const key of ['modelMatchers', 'sceneMatchers', 'tagMatchers', 'disabledPromptBlockIds'] as const) {
    const value = asset[key]
    if (value !== undefined && (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim()))) {
      return `${key} 需要非空字符串组成的数组。`
    }
  }
  if (asset.activationScope !== undefined && asset.activationScope !== 'global' && asset.activationScope !== 'referenced') {
    return 'activationScope 无效。'
  }
  const sampling = asset.samplingParameters
  if (sampling !== undefined) {
    if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling)) return 'samplingParameters 需要对象。'
    const normalized = normalizePersonaSamplingParameters(sampling)
    for (const key of PERSONA_SAMPLING_PARAMETER_KEYS) {
      if (key in sampling && normalized?.[key] === undefined) return `samplingParameters.${key} 无效。`
    }
  }
}

/** Keep future JSON and conditional settings when an existing editor replaces a manifest. */
export function preservePromptModuleFields(previous: PromptModuleAsset, next: PromptModuleAsset): PromptModuleAsset {
  const retained = { ...previous }
  for (const key of ['inlineContent', 'contentRef', 'contentHash', 'tokenBudgetHint', 'tags', 'extends', 'description', 'originPackage'] as const) delete retained[key]
  const sampling = { ...previous.samplingParameters }
  for (const key of PERSONA_SAMPLING_PARAMETER_KEYS) delete sampling[key]
  return { ...retained, ...next,
    ...(next.metadata && { metadata: { ...previous.metadata, ...next.metadata } }),
    ...(next.samplingParameters && { samplingParameters: { ...sampling, ...next.samplingParameters } }),
  }
}

export function normalizePromptModuleManifest(
  asset: PromptModuleAsset,
  updatedAt = new Date().toISOString(),
): PromptModuleAsset {
  return {
    ...asset,
    schemaVersion: asset.schemaVersion || PROMPT_MODULE_SCHEMA_VERSION,
    enabled: asset.enabled !== false,
    contentHash: computePromptModuleContentHash(asset),
    updatedAt: asset.updatedAt ?? updatedAt,
  }
}

export function comparePromptModuleVersions(left: string | undefined, right: string | undefined): -1 | 0 | 1 | null {
  const leftParts = parseVersionParts(left)
  const rightParts = parseVersionParts(right)
  if (!leftParts || !rightParts) {
    return null
  }

  const length = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? 0
    const rightPart = rightParts[index] ?? 0
    if (leftPart > rightPart) return 1
    if (leftPart < rightPart) return -1
  }
  return 0
}

export function preflightPromptModuleImport(
  incomingModules: unknown,
  localModules: unknown,
  generatedAt = new Date().toISOString(),
): PromptModuleImportPreflightReport {
  const localById = new Map<string, PromptModuleAsset>()
  const localByHash = new Map<string, PromptModuleAsset[]>()

  const diagnostics: NonNullable<PromptModuleImportPreflightReport['diagnostics']> = []
  const readModules = (value: unknown, path: string): PromptModuleAsset[] => {
    if (!Array.isArray(value)) {
      diagnostics.push({ path, message: '需要提示模块数组。', value })
      return []
    }
    return value.flatMap((item: unknown, index) => {
      const raw = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined
      const invalid = !raw || raw.kind !== 'prompt-module' || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string'
        || raw.version !== undefined && typeof raw.version !== 'string' || raw.inlineContent !== undefined && typeof raw.inlineContent !== 'string'
        || raw.contentRef !== undefined && typeof raw.contentRef !== 'string'
      const message = invalid ? '提示模块清单无效。' : promptModuleFieldIssue(raw)
      if (message) {
        diagnostics.push({ path: `${path}[${index}]`, message, value: item })
        return []
      }
      return [normalizePromptModuleManifest(item as PromptModuleAsset, generatedAt)]
    })
  }
  for (const local of readModules(localModules, 'localModules')) {
    localById.set(local.id, local)
    const hash = computePromptModuleContentHash(local)
    const sameHash = localByHash.get(hash) ?? []
    sameHash.push(local)
    localByHash.set(hash, sameHash)
  }

  const sameActivation = (left: PromptModuleAsset, right: PromptModuleAsset) =>
    (['activationScope', 'modelMatchers', 'sceneMatchers', 'tagMatchers', 'samplingParameters', 'disabledPromptBlockIds'] as const)
      .every(key => stableJson(left[key]) === stableJson(right[key]))
  const summary = emptySummary()
  const results = readModules(incomingModules, 'promptModules').map(incoming => {
    const contentHash = computePromptModuleContentHash(incoming)
    const matchedLocal = localById.get(incoming.id)
    const localContentHash = matchedLocal ? computePromptModuleContentHash(matchedLocal) : undefined
    const duplicateLocal = (localByHash.get(contentHash) ?? []).find((local) => local.id !== incoming.id && sameActivation(local, incoming))
    const findings: PromptModuleImportFindingCode[] = []

    if (matchedLocal) {
      const versionCompare = comparePromptModuleVersions(incoming.version, matchedLocal.version)
      const sameContent = localContentHash === contentHash
      if (sameContent && sameActivation(matchedLocal, incoming) && incoming.version === matchedLocal.version) {
        findings.push('exact_duplicate')
      }
      if (sameContent) {
        findings.push('same_id_same_content')
      } else {
        findings.push('same_id_different_content')
      }
      if (versionCompare === 1) {
        findings.push('version_upgrade')
      } else if (versionCompare === -1) {
        findings.push('version_downgrade')
      }
    } else if (duplicateLocal) {
      findings.push('content_duplicate')
    } else {
      findings.push('new')
    }

    for (const finding of findings) {
      summary[finding] += 1
    }

    const primaryFinding = pickPrimaryFinding(findings)
    return {
      incoming,
      contentHash,
      localContentHash,
      matchedLocal,
      duplicateLocal,
      findings,
      primaryFinding,
      recommendedAction: matchedLocal && !sameActivation(matchedLocal, incoming) ? 'review' as const : recommendImportAction(findings),
    }
  })

  return {
    generatedAt,
    total: Array.isArray(incomingModules) ? incomingModules.length : 0,
    summary,
    results,
    ...(diagnostics.length > 0 && { diagnostics }),
  }
}

function parseVersionParts(value: string | undefined): number[] | null {
  const normalized = (value ?? '').trim()
  if (!normalized) {
    return null
  }
  const version = normalized.startsWith('v') ? normalized.slice(1) : normalized
  const match = version.match(/^\d+(?:\.\d+){0,3}/)
  if (!match) {
    return null
  }
  return match[0].split('.').map((part) => Number(part))
}

function emptySummary(): Record<PromptModuleImportFindingCode, number> {
  return PROMPT_MODULE_IMPORT_FINDING_CODES.reduce((summary, code) => {
    summary[code] = 0
    return summary
  }, {} as Record<PromptModuleImportFindingCode, number>)
}

function pickPrimaryFinding(findings: PromptModuleImportFindingCode[]): PromptModuleImportFindingCode {
  const priority: PromptModuleImportFindingCode[] = [
    'same_id_different_content',
    'version_upgrade',
    'version_downgrade',
    'content_duplicate',
    'exact_duplicate',
    'same_id_same_content',
    'new',
  ]
  return priority.find((code) => findings.includes(code)) ?? 'new'
}

function recommendImportAction(findings: PromptModuleImportFindingCode[]): PromptModuleImportRecommendation {
  if (findings.includes('new')) {
    return 'add'
  }
  if (findings.includes('same_id_different_content') && findings.includes('version_upgrade')) {
    return 'replace'
  }
  if (findings.includes('same_id_different_content') || findings.includes('version_downgrade')) {
    return 'review'
  }
  return 'skip'
}
