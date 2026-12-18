// SPDX-License-Identifier: MPL-2.0
import { applyOrchestratorSettingsUpdate, DEFAULT_ORCHESTRATOR_SETTINGS, type OrchestratorSettings } from '@shared/agents/orchestratorSettings'
import { normalizeHbsCustomPermissionProfileId, type HbsPermissionProfileId, type HbsApprovalPolicy, type HbsApprovalReviewer } from '@shared/permissions/permissionProfiles'

export type HeadlessThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface HeadlessRunConfig {
  provider?: string
  model?: string
  thinkingLevel?: HeadlessThinkingLevel
  credentialId?: string
  baseUrl?: string
  vertexProject?: string
  vertexLocation?: string
  permissionProfileId?: HbsPermissionProfileId
  approvalPolicy?: HbsApprovalPolicy
  approvalReviewer?: HbsApprovalReviewer
  tools?: Record<string, boolean>
  orchestrator?: OrchestratorSettings & { enabled: boolean }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseHeadlessThinkingLevel(value: unknown): HeadlessThinkingLevel {
  if (value === 'off' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max') return value
  throw new Error('Invalid thinkingLevel')
}

export function parseHeadlessRunConfig(value: unknown): HeadlessRunConfig {
  if (!isRecord(value) || (value.schemaVersion !== undefined && value.schemaVersion !== 1)) throw new Error('Invalid Headless run config')
  const config: HeadlessRunConfig = {}
  for (const key of ['provider', 'model', 'baseUrl', 'credentialId', 'vertexProject', 'vertexLocation'] as const) {
    const field = value[key]
    if (field === undefined) continue
    if (typeof field !== 'string' || !field.trim()) throw new Error('Invalid Headless config field ' + key)
    config[key] = field.trim()
  }
  if (value.thinkingLevel !== undefined) config.thinkingLevel = parseHeadlessThinkingLevel(value.thinkingLevel)
  if (value.permissionProfileId !== undefined) {
    const id = value.permissionProfileId
    const profile = id === ':workspace' || id === ':danger-full-access' ? id : normalizeHbsCustomPermissionProfileId(id)
    if (!profile) throw new Error('Invalid permissionProfileId')
    config.permissionProfileId = profile
  }
  if (value.approvalPolicy !== undefined) {
    if (value.approvalPolicy !== 'never' && value.approvalPolicy !== 'untrusted' && value.approvalPolicy !== 'on-request') throw new Error('Invalid approvalPolicy')
    config.approvalPolicy = value.approvalPolicy
  }
  if (value.approvalReviewer !== undefined) {
    if (value.approvalReviewer !== 'user' && value.approvalReviewer !== 'reviewer') throw new Error('Invalid approvalReviewer')
    config.approvalReviewer = value.approvalReviewer
  }
  if (value.tools !== undefined) {
    if (!isRecord(value.tools)) throw new Error('Invalid Headless tools')
    const tools: Record<string, boolean> = Object.create(null)
    for (const [name, enabled] of Object.entries(value.tools)) {
      if (typeof enabled !== 'boolean') throw new Error('Invalid toggle for ' + name)
      tools[name] = enabled
    }
    config.tools = tools
  }
  if (value.orchestrator !== undefined) {
    if (!isRecord(value.orchestrator) || typeof value.orchestrator.enabled !== 'boolean') throw new Error('Invalid orchestrator settings')
    const { enabled, ...slots } = value.orchestrator
    config.orchestrator = { ...applyOrchestratorSettingsUpdate(DEFAULT_ORCHESTRATOR_SETTINGS, slots), enabled }
  }
  return config
}
