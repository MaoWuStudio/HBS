// SPDX-License-Identifier: MPL-2.0
import { canChooseToolTiming, isDefaultDirectTool } from './toolDisclosure'

export type CapabilityKind = 'tool' | 'skill' | 'mcp'
export type CapabilityTiming = 'start' | 'lookup' | 'manual'

/** Absence follows the parent. A rule never grants access to a resource. */
export interface CapabilityRule {
  kind: CapabilityKind
  id: string
  surface: string
  enabled?: boolean
  timing?: CapabilityTiming
}
export interface CapabilitySettings {
  surfaces: { id: string; name: string; mountedSkillIds?: string[]; independent?: boolean; skillSlots?: readonly string[]; packageId?: string }[]
  rules: CapabilityRule[]
  collections?: { id: string; name: string }[]
  scopes?: CapabilityScope[]
  surfaceScopes?: CapabilitySurfaceScope[]
  managed?: (import('@hongbaoshu/frontend-api/plugin').HbsCapabilityManagement & { packageId: string; extensionId: string })[]
}
export interface CapabilitySurfaceScope {
  kind: CapabilityKind
  id: string
  surfaceIds: string[]
}
export const SECRETARY_SURFACE = 'app:hbs.secretary:secretary'
export function independentSurface(packageId: string, appId: string) {
  return 'app:' + encodeURIComponent(packageId) + ':' + encodeURIComponent(appId)
}
/** A missing scope means all workspaces. A deleted collection never widens a restriction. */
export interface CapabilityScope {
  kind: CapabilityKind
  id: string
  collectionIds: string[]
}
export interface CapabilitySettingsEdit {
  kind: CapabilityKind
  ids: string[]
  rules: CapabilityRule[]
  collectionIds?: string[] | null
  surfaceIds?: string[] | null
}
export interface CapabilityCatalogRequest {
  kind: CapabilityKind
  collectionId?: string
  workspaceId?: string
  surface?: string
}
export interface CapabilityItem {
  kind: CapabilityKind
  id: string
  name: string
  enabled: boolean
  timing?: CapabilityTiming
  descriptionTokens?: number
  mountedBody?: boolean
  outsideScope?: boolean
  reason?: string
  status?: string
  locked?: boolean
}
export interface CapabilityCatalog {
  surfaces: CapabilitySettings['surfaces']
  items: CapabilityItem[]
}
export const CAPABILITY_CHANNELS = {
  read: 'workspace:capabilities:settings',
  save: 'workspace:capabilities:update',
  catalog: 'workspace:capabilities:catalog',
} as const

export interface EffectiveCapabilityPolicy {
  tools: Record<string, 'off' | 'start' | 'lookup'>
  skills: Record<string, 'off' | CapabilityTiming>
  mcpDisabled: string[]
}

export function defaultCapabilityTiming(kind: CapabilityKind, id: string, explicitOnly = false): CapabilityTiming | undefined {
  if (kind === 'skill') return explicitOnly ? 'manual' : 'start'
  if (kind !== 'tool' || !canChooseToolTiming(id)) return undefined
  return isDefaultDirectTool(id) ? 'start' : 'lookup'
}

export function getCapabilityRule(rules: readonly CapabilityRule[] | undefined, kind: CapabilityKind, id: string, surface: string) {
  return rules?.find(rule => rule.kind === kind && rule.id === id && rule.surface === surface)
}

export function setCapabilityRule(rules: readonly CapabilityRule[] | undefined, rule: CapabilityRule): CapabilityRule[] {
  const list = [...(rules ?? [])]
  const previous = getCapabilityRule(list, rule.kind, rule.id, rule.surface)
  const replacement = rule.enabled === undefined && rule.timing === undefined ? [] : [rule]
  if (previous) list.splice(list.indexOf(previous), 1, ...replacement)
  else list.push(...replacement)
  return list
}

export function capabilityKind(value: unknown): value is CapabilityKind {
  return value === 'tool' || value === 'skill' || value === 'mcp'
}

export function capabilityIdentifier(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
}

export function readCapabilityScopes(raw: unknown): CapabilityScope[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object') return []
    const { kind, id, collectionIds } = row as Record<string, unknown>
    if (!capabilityKind(kind) || !capabilityIdentifier(id) || !Array.isArray(collectionIds)) return []
    return [{ kind, id, collectionIds: collectionIds.filter(capabilityIdentifier) }]
  })
}

export function readSurfaceScopes(raw: unknown): CapabilitySurfaceScope[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object') return []
    const { kind, id, surfaceIds } = row as Record<string, unknown>
    if (!capabilityKind(kind) || !capabilityIdentifier(id) || !Array.isArray(surfaceIds)) return []
    return [{ kind, id, surfaceIds: surfaceIds.filter(capabilityIdentifier) }]
  })
}

function validRule(value: unknown): value is CapabilityRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { kind, id, surface, enabled, timing } = value as Record<string, unknown>
  return capabilityKind(kind) && capabilityIdentifier(id) && capabilityIdentifier(surface)
    && (enabled === undefined || typeof enabled === 'boolean')
    && (timing === undefined || (kind === 'skill' || (kind === 'tool' && canChooseToolTiming(id)))
      && (timing === 'start' || timing === 'lookup' || kind === 'skill' && timing === 'manual'))
}

/** Read older documents by entry. Reject malformed or ambiguous renderer writes. */
export function readCapabilityRules(raw: unknown, strict = false): CapabilityRule[] {
  const result: CapabilityRule[] = []
  const seen = new Set<string>()
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('capability_rules_invalid')
    return result
  }
  for (const item of raw as unknown[]) {
    if (validRule(item)) {
      const { kind, id, surface, enabled, timing } = item
      const key = JSON.stringify([kind, id, surface])
      if (!seen.has(key) && (!strict || Object.keys(item).every(k => ['kind', 'id', 'surface', 'enabled', 'timing'].includes(k)))) {
        seen.add(key)
        result.push({ kind, id, surface, ...(enabled !== undefined && { enabled }), ...(timing && { timing }) })
        continue
      }
    }
    if (strict) throw new Error('capability_rule_invalid')
  }
  return result
}

/** Apply a single edit without overwriting another capability or an unknown row. */
export function replaceCapabilityRules(raw: unknown, updates: CapabilityRule[], applies: (rule: CapabilityRule) => boolean): unknown[] {
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('capability_rules_unsupported')
  const next = [...updates]
  const kept: unknown[] = []
  for (const entry of (raw ?? []) as unknown[]) {
    if (!validRule(entry) || !applies(entry)) { kept.push(entry); continue }
    const replacement = getCapabilityRule(next, entry.kind, entry.id, entry.surface)
    const { enabled: _enabled, timing: _timing, ...rest } = entry
    if (replacement) {
      kept.push({ ...rest, ...replacement })
      next.splice(next.indexOf(replacement), 1)
    } else if (Object.keys(rest).length > 3) kept.push(rest)
  }
  return kept.concat(next)
}

/** Global exclusions are absolute. Local timing and local opt-out are independent. */
export function resolveCapabilityPolicy(global: readonly CapabilityRule[], local: readonly CapabilityRule[], surface: string): EffectiveCapabilityPolicy | undefined {
  const tools: EffectiveCapabilityPolicy['tools'] = Object.create(null)
  const skills: EffectiveCapabilityPolicy['skills'] = Object.create(null)
  const mcp = new Set<string>()
  for (const source of [global, local]) {
    for (const { kind, id, surface: target, enabled, timing } of source) {
      if (surface !== target) continue
      if (kind === 'mcp') {
        if (enabled === false) mcp.add(id)
      } else if (kind === 'skill') {
        if (enabled === false) skills[id] = 'off'
        else if (timing && skills[id] !== 'off') skills[id] = timing
      } else if (enabled === false) tools[id] = 'off'
      else if (timing && timing !== 'manual' && tools[id] !== 'off') tools[id] = timing
    }
  }
  if (tools.skills_read === 'off') tools.skills_list = 'off'
  if (tools.publish_ui === 'off') tools.inspect_runtime = tools.control_runtime = 'off'
  if (!Object.keys(tools).length && !Object.keys(skills).length && !mcp.size) return undefined
  return { tools, skills, mcpDisabled: [...mcp] }
}
