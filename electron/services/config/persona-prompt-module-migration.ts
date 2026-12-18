// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync } from 'node:fs'
import path from 'node:path'
import { normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import type { PromptModuleAsset } from '@shared/assets/assetContracts'
import { normalizePromptModuleManifest } from '@shared/prompts/promptModuleManifest'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { getAssetDirectory, readAssetManifest, writeAssetManifest } from '../assets/file-asset-store'
import { getBuiltinAgentDefaultsAssetGeneration } from './builtin-agent-defaults-migration'

let assetGeneration = 0

/** Runtime inventory caches observe successful migration writes before compiling references. */
export function getPersonaPromptMigrationGeneration(): number { return assetGeneration + getBuiltinAgentDefaultsAssetGeneration() }

/** Asset first, config second: a failed settings commit leaves the original inline text intact. */
export function migratePersonaPromptModules(profiles: readonly AgentProfile[], profileRoot: string, keepInlineOnError = false): { profiles: AgentProfile[]; changed: boolean; pending: boolean } {
  let changed = false, pending = false
  const migrateProfile = (profile: AgentProfile): AgentProfile => {
    if (profile.systemPrompt === '') return profile
    const body = profile.systemPrompt
    const identity = createHash('sha256').update(profile.id).update('\0').update(body).digest('hex').slice(0, 24)
    const baseId = `persona-text-${identity}`
    const directory = getAssetDirectory({ profileRoot }, 'profile', 'prompt-module')
    let id = baseId
    for (let collision = 0; ; collision += 1) {
      id = collision === 0 ? baseId : `${baseId}-${collision}`
      const manifestPath = path.join(directory, id, 'module.json')
      if (existsSync(manifestPath)) {
        try {
          const current = readAssetManifest<PromptModuleAsset>(manifestPath)
          if (current.kind === 'prompt-module' && current.id === id && current.inlineContent === body
            && current.name === profile.name && current.enabled && current.metadata?.migratedFromAgentProfileId === profile.id) break
        } catch { /* Preserve an unreadable or partial file; retry under a fresh identity. */ }
        continue
      }
      const now = new Date().toISOString()
      const asset = normalizePromptModuleManifest({
        id, kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: profile.name,
        description: '从此预设的原有提示词迁移。', source: 'local', scope: 'global', enabled: true,
        inlineContent: body, tokenBudgetHint: estimateTextTokens(body),
        createdAt: now, updatedAt: now, metadata: { migratedFromAgentProfileId: profile.id },
      }, now)
      writeAssetManifest(manifestPath, asset)
      const descriptor = openSync(manifestPath, 'r+')
      try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
      const persisted = readAssetManifest<PromptModuleAsset>(manifestPath)
      if (persisted.inlineContent !== body || persisted.id !== id) throw new Error('persona_prompt_migration_write_unconfirmed')
      assetGeneration += 1
      break
    }
    changed = true
    return { ...profile, systemPrompt: '', promptModuleRefs: [{ kind: 'prompt-module' as const, id }, ...(profile.promptModuleRefs ?? []).filter((ref) => ref.id !== id)] }
  }
  const next = profiles.map(profile => {
    try { return migrateProfile(profile) }
    catch (error) {
      if (!keepInlineOnError) throw error
      pending = true
      return profile
    }
  })
  return { profiles: next, changed, pending }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Apply only changed projected fields to the durable document, retaining opaque future data. */
function applyProjectedIntent(before: unknown, next: unknown, durable: unknown): unknown {
  if (JSON.stringify(before) === JSON.stringify(next)) return durable
  if (isRecord(before) && isRecord(next) && isRecord(durable)) {
    const result = { ...durable }
    for (const [key, value] of Object.entries(next)) {
      if (JSON.stringify(before[key]) !== JSON.stringify(value)) result[key] = applyProjectedIntent(before[key], value, durable[key])
    }
    return result
  }
  if (Array.isArray(before) && Array.isArray(next) && Array.isArray(durable)
    && [...before, ...next].every((entry) => isRecord(entry) && typeof entry.id === 'string')) {
    const byId = (entries: unknown[]) => new Map(entries.filter(isRecord).map((entry) => [entry.id, entry]))
    const previous = byId(before)
    const stored = byId(durable)
    const nextIds = new Set(next.map((entry: Record<string, unknown>) => entry.id))
    const result: unknown[] = next.map((entry: Record<string, unknown>) => stored.has(entry.id)
      ? applyProjectedIntent(previous.get(entry.id), entry, stored.get(entry.id)) : entry)
    durable.forEach((entry, index) => {
      if (!isRecord(entry) || !previous.has(entry.id) && !nextIds.has(entry.id)) result.splice(Math.min(index, result.length), 0, entry)
    })
    return result
  }
  return next
}

export function preserveAgentProfileFutureFields(rawProfiles: unknown, profiles: readonly AgentProfile[] | undefined): unknown {
  if (!profiles || !Array.isArray(rawProfiles)) return profiles
  const rawById = new Map(rawProfiles.filter(isRecord).map((profile) => [profile.id, profile]))
  return profiles.map((profile) => {
    const raw = rawById.get(profile.id)
    if (!raw) return profile
    const before = normalizeAgentProfiles([raw])[0]
    return applyProjectedIntent(before, profile, raw)
  })
}
