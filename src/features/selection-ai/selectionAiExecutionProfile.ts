// SPDX-License-Identifier: MPL-2.0
import type {
  BackendType,
  ModelOption,
  ThinkingTier,
} from '@/store'
import { resolveSelectedModelOption } from '@/store'
import { isChatModelSource } from '@/features/chat/models/chatModelSourcePolicy'
import {
  resolveExecutionRoute,
  type DirectModelBackendType,
} from '@shared/providers/executionRoute'
import { createLocalToolSessionMetadata } from '@/features/sessions/localToolSessionMetadata'
import {
  createConversationSessionMetadata,
  createDocumentDomainContext,
  createPlanDomainContext,
} from '@/features/chat/context/conversationContext'

export type SelectionAiSurface =
  | 'documents'
  | 'plan'
  | 'skill'
  | 'files'
  | 'resources'

export type SelectionAiProfileSource =
  | 'surface-default'
  | 'workbench-current'
  | 'fallback'

export interface SelectionAiSurfacePreference {
  modelOptionId?: string
  backendType?: DirectModelBackendType
  thinkingTier?: ThinkingTier
}

export interface SelectionAiPreferencesManifest {
  version: 1
  surfaces: Partial<Record<SelectionAiSurface, SelectionAiSurfacePreference>>
}

export interface SelectionAiModelOption {
  id: string
  modelId: string
  label: string
  providerLabel: string
  channelLabel: string
  backendType: DirectModelBackendType
  providerId: string
  available: boolean
  supportsThinking?: boolean
}

export interface SelectionAiExecutionProfile {
  surface: SelectionAiSurface
  source: SelectionAiProfileSource
  modelOptionId: string
  modelId: string
  modelLabel: string
  providerId: string
  providerLabel: string
  channelLabel: string
  backendType: DirectModelBackendType
  available: boolean
  thinkingTier: ThinkingTier
}

export const SELECTION_AI_PREFERENCES_STORAGE_KEY = 'hongbaoshu.selection-ai-preferences.v1'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function normalizeBackendType(value: unknown): DirectModelBackendType | undefined {
  return value === 'native_agent' ? value : undefined
}

function normalizeThinkingTier(value: unknown): ThinkingTier | undefined {
  return value === 'off'
    || value === 'low'
    || value === 'mid'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
    ? value
    : undefined
}

function normalizeSurface(value: string): SelectionAiSurface | null {
  return value === 'documents'
    || value === 'plan'
    || value === 'skill'
    || value === 'files'
    || value === 'resources'
    ? value
    : null
}

function normalizePreference(value: unknown): SelectionAiSurfacePreference | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const backendType = normalizeBackendType(value.backendType)
  const hasRejectedBackend = value.backendType !== undefined && !backendType
  return {
    ...(!hasRejectedBackend && typeof value.modelOptionId === 'string' && value.modelOptionId.trim()
      ? { modelOptionId: value.modelOptionId.trim() }
      : {}),
    ...(backendType ? { backendType } : {}),
    ...(normalizeThinkingTier(value.thinkingTier) ? { thinkingTier: normalizeThinkingTier(value.thinkingTier) } : {}),
  }
}

export function createDefaultSelectionAiPreferences(): SelectionAiPreferencesManifest {
  return {
    version: 1,
    surfaces: {},
  }
}

export function parseSelectionAiPreferences(raw: string | null | undefined): SelectionAiPreferencesManifest {
  if (!raw?.trim()) {
    return createDefaultSelectionAiPreferences()
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || !isRecord(parsed.surfaces)) {
      return createDefaultSelectionAiPreferences()
    }

    const surfaces: SelectionAiPreferencesManifest['surfaces'] = {}
    for (const [surfaceKey, rawPreference] of Object.entries(parsed.surfaces)) {
      const surface = normalizeSurface(surfaceKey)
      const preference = normalizePreference(rawPreference)
      if (surface && preference) {
        surfaces[surface] = preference
      }
    }

    return {
      version: 1,
      surfaces,
    }
  } catch {
    return createDefaultSelectionAiPreferences()
  }
}

export function serializeSelectionAiPreferences(manifest: SelectionAiPreferencesManifest): string {
  return JSON.stringify({
    version: 1,
    surfaces: manifest.surfaces,
  })
}

export function withSelectionAiSurfacePreference(
  manifest: SelectionAiPreferencesManifest,
  surface: SelectionAiSurface,
  preference: SelectionAiSurfacePreference,
): SelectionAiPreferencesManifest {
  return {
    version: 1,
    surfaces: {
      ...manifest.surfaces,
      [surface]: {
        ...manifest.surfaces[surface],
        ...preference,
      },
    },
  }
}

function isSelectionAiDirectModel(
  model: ModelOption,
): model is ModelOption & { backendType: DirectModelBackendType; providerId: string } {
  return isChatModelSource(model) && resolveExecutionRoute({
    backendType: model.backendType,
    apiProvider: model.providerId,
    model: model.modelId,
  })?.kind === 'direct_model'
}

export function toSelectionAiModelOption(model: ModelOption): SelectionAiModelOption | null {
  if (!isSelectionAiDirectModel(model)) return null
  return {
    id: model.id,
    modelId: model.modelId,
    label: model.name,
    providerLabel: model.provider,
    channelLabel: model.channelName,
    backendType: model.backendType,
    providerId: model.providerId,
    available: model.available,
    ...(typeof model.supportsThinking === 'boolean' ? { supportsThinking: model.supportsThinking } : {}),
  }
}

export function buildSelectionAiModelOptions(availableModels: ModelOption[]): SelectionAiModelOption[] {
  const deduped = new Map<string, SelectionAiModelOption>()
  for (const model of availableModels) {
    const option = toSelectionAiModelOption(model)
    if (option && !deduped.has(model.id)) {
      deduped.set(model.id, option)
    }
  }
  return [...deduped.values()]
}

function resolvePreferredModel(input: {
  availableModels: ModelOption[]
  selectedModel: string
  selectedBackendType: BackendType
  preference?: SelectionAiSurfacePreference | null
}): { model: ModelOption | null; source: SelectionAiProfileSource } {
  const directModels = input.availableModels.filter(isSelectionAiDirectModel)
  const preferredModelId = input.preference?.modelOptionId?.trim()
  const preferredBackendType = input.preference?.backendType
  if (
    preferredModelId
    && (preferredBackendType === undefined || preferredBackendType === 'native_agent')
  ) {
    const preferred = resolveSelectedModelOption(
      directModels,
      preferredModelId,
      preferredBackendType ?? input.selectedBackendType,
    )
    if (preferred && isSelectionAiDirectModel(preferred)) {
      return { model: preferred, source: 'surface-default' }
    }
  }

  const current = input.selectedBackendType === 'native_agent'
    ? resolveSelectedModelOption(
        directModels,
        input.selectedModel,
        input.selectedBackendType,
      )
    : undefined
  if (current && isSelectionAiDirectModel(current)) {
    return { model: current, source: 'workbench-current' }
  }

  return {
    model: directModels.find((model) => model.available) ?? directModels[0] ?? null,
    source: 'fallback',
  }
}

export function resolveSelectionAiExecutionProfile(input: {
  surface: SelectionAiSurface
  availableModels: ModelOption[]
  selectedModel: string
  selectedBackendType: BackendType
  thinkingTier: ThinkingTier
  preference?: SelectionAiSurfacePreference | null
}): SelectionAiExecutionProfile | null {
  const resolved = resolvePreferredModel(input)
  if (!resolved.model) {
    return null
  }

  const model = resolved.model
  const option = toSelectionAiModelOption(model)
  if (!option) {
    return null
  }
  return {
    surface: input.surface,
    source: resolved.source,
    modelOptionId: option.id,
    modelId: option.modelId,
    modelLabel: option.label,
    providerId: option.providerId,
    providerLabel: option.providerLabel,
    channelLabel: option.channelLabel,
    backendType: option.backendType,
    available: option.available,
    thinkingTier: input.preference?.thinkingTier ?? input.thinkingTier,
  }
}

export function summarizeSelectionAiExecutionProfile(profile: SelectionAiExecutionProfile | null): string {
  if (!profile) {
    return 'No model'
  }
  const prefix = profile.source === 'surface-default' ? 'Default' : profile.source === 'workbench-current' ? 'Current' : 'Fallback'
  return `${prefix} · ${profile.modelLabel}`
}

export function createSelectionAiRunSessionMetadata(input: {
  profile: SelectionAiExecutionProfile
  runId: string
  surface: SelectionAiSurface
  parentSessionId?: string | null
  documentPath?: string
  documentTitle?: string
  planId?: string
  planTitle?: string
  projectPath?: string
  selectionText?: string
  selectionBlockIds?: string[]
  skillId?: string
  skillLabel?: string
  allowedTools?: string[]
  workspacePath?: string
}) {
  const workspacePath = input.workspacePath ?? input.projectPath
  const isPlanSurface = input.surface === 'plan'
  const conversationMetadata = createConversationSessionMetadata({
    channel: isPlanSurface ? 'plan.selection' : 'document.selection',
    surface: 'inline-preview',
    workspace: workspacePath ? { path: workspacePath } : null,
    domainContext: isPlanSurface
      ? createPlanDomainContext({
          roleHint: 'plan-document-selection',
          planId: input.planId,
          planTitle: input.planTitle,
          projectPath: input.projectPath ?? input.workspacePath,
          runId: input.runId,
          selectionBlockIds: input.selectionBlockIds,
          tools: input.allowedTools,
        })
      : createDocumentDomainContext({
          roleHint: 'document-selection',
          documentPath: input.documentPath,
          documentTitle: input.documentTitle,
          runId: input.runId,
          workspacePath,
          selectionBlockIds: input.selectionBlockIds,
          tools: input.allowedTools,
        }),
    runtimeProfile: {
      backendType: input.profile.backendType,
      model: input.profile.modelOptionId,
      thinkingTier: input.profile.thinkingTier,
    },
    lifecycle: {
      kind: 'ephemeral',
      promotable: true,
    },
    interactionKind: 'local-temporary',
  })
  const selectionAiRun = {
    runId: input.runId,
    surface: input.surface,
    ...(input.documentPath ? { documentPath: input.documentPath } : {}),
    ...(input.documentTitle ? { documentTitle: input.documentTitle } : {}),
    ...(input.planId ? { planId: input.planId } : {}),
    ...(input.planTitle ? { planTitle: input.planTitle } : {}),
    ...(input.selectionText ? { selectionText: input.selectionText } : {}),
    ...(input.selectionBlockIds?.length ? { selectionBlockIds: input.selectionBlockIds } : {}),
    ...(input.skillId ? { skillId: input.skillId } : {}),
    ...(input.skillLabel ? { skillLabel: input.skillLabel } : {}),
  }

  return {
    ...createLocalToolSessionMetadata({
      surface: input.surface,
      profile: input.profile,
      workspacePath,
      run: {
        kind: 'selection-ai-run',
        ...selectionAiRun,
        ...(input.allowedTools?.length ? { allowedTools: input.allowedTools } : {}),
      },
    }),
    ...conversationMetadata,
    selectionAiRun: {
      ...selectionAiRun,
    },
  }
}
