// SPDX-License-Identifier: MPL-2.0
export interface LocalToolSessionProfileSnapshot {
  modelOptionId: string
  modelId?: string
  modelLabel?: string
  providerId?: string
  providerLabel?: string
  channelLabel?: string
  backendType: string
  thinkingTier?: string
  source?: string
}

export interface CreateLocalToolSessionMetadataInput {
  surface: string
  profile: LocalToolSessionProfileSnapshot
  run: Record<string, unknown>
  workspacePath?: string
  preferredActiveView?: string
  notificationPolicy?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readSurface(metadata: Record<string, unknown>): string {
  const localToolRun = isRecord(metadata.localToolRun) ? metadata.localToolRun : null
  const selectionAiRun = isRecord(metadata.selectionAiRun) ? metadata.selectionAiRun : null
  const runSurface = typeof localToolRun?.surface === 'string' ? localToolRun.surface.trim() : ''
  const metadataSurface = typeof metadata.surface === 'string' ? metadata.surface.trim() : ''
  const legacySelectionSurface = typeof selectionAiRun?.surface === 'string' ? selectionAiRun.surface.trim() : ''
  return runSurface || metadataSurface || legacySelectionSurface
}

export function createLocalToolSessionMetadata(input: CreateLocalToolSessionMetadataInput): Record<string, unknown> {
  const surface = input.surface.trim()

  return {
    localToolSession: true,
    localToolSessionVersion: 1,
    preferredActiveView: input.preferredActiveView ?? 'chat',
    notificationPolicy: input.notificationPolicy ?? 'summary',
    preferredModelId: input.profile.modelOptionId,
    preferredBackendType: input.profile.backendType,
    ...(input.profile.providerId ? { preferredApiProvider: input.profile.providerId, apiProvider: input.profile.providerId } : {}),
    ...(input.profile.thinkingTier ? { preferredThinkingTier: input.profile.thinkingTier } : {}),
    ...(input.workspacePath ? { preferredWorkspacePath: input.workspacePath, preferredProjectPath: input.workspacePath } : {}),
    surface,
    localToolRun: {
      surface,
      ...input.run,
    },
  }
}

export function isLocalToolSessionMetadata(
  metadata: unknown,
  surface?: string,
): metadata is Record<string, unknown> {
  if (!isRecord(metadata)) {
    return false
  }

  const hasLocalToolMarker = metadata.localToolSession === true
    || isRecord(metadata.localToolRun)
    || isRecord(metadata.selectionAiRun)
  if (!hasLocalToolMarker) {
    return false
  }

  if (!surface) {
    return true
  }

  return readSurface(metadata) === surface
}

export function isLocalToolSession(
  session: unknown,
  surface?: string,
): boolean {
  if (!isRecord(session)) {
    return false
  }
  if (
    !surface
    && (session.sessionKind === 'local_tool' || session.sessionKind === 'selection_ai')
  ) {
    return true
  }
  return isLocalToolSessionMetadata(session.metadata, surface)
}
