// SPDX-License-Identifier: MPL-2.0
import { isExecutionBackend } from '@shared/providers/executionRoute'
import type { BackendType, ModelOption } from '@/app/workbenchStoreTypes'
import { buildSessionExecutionSelectionMetadata } from '@/store/sessionExecutionSelectionMetadata'
import type { PatchSessionStateCommandResult } from '@shared/chat/sessionHostCommands'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderModelSelection } from '@shared/contracts/providerManagement'

export type ModelSelectionOutcome = 'selected' | 'superseded' | 'unavailable'

export interface ModelSelectionCoordinatorState {
  readonly currentSessionId: string | null
  readonly sessions: readonly SessionInfo[]
  readonly selectedModel: string
  readonly selectedBackendType: BackendType
  readonly availableModels: readonly ModelOption[]
}

export type ModelSelectionCoordinatorStatePatch = Readonly<{
  selectedModel?: string
  selectedBackendType?: BackendType
  sessions?: SessionInfo[]
}>

export interface ModelSelectionPersistInput {
  readonly sessionId: string
  readonly previous: Readonly<Record<string, unknown>> | null | undefined
  readonly next: Readonly<Record<string, unknown>> | null | undefined
  readonly touchUpdatedAt?: boolean
}

export interface ModelSelectionCoordinatorDependencies {
  readonly get: () => ModelSelectionCoordinatorState
  readonly set: (patch: ModelSelectionCoordinatorStatePatch) => void
  readonly resolveModelOption: (
    models: readonly ModelOption[],
    modelId: string,
    backendType: BackendType,
  ) => ModelOption | undefined
  readonly persist: (
    input: ModelSelectionPersistInput,
  ) => Promise<PatchSessionStateCommandResult | null>
  /** Changes whenever ownership moves to another selected session or draft. */
  readonly sessionEpoch: () => number
}

export interface ModelSelectionCoordinator {
  acceptHostSelection(selection: ProviderModelSelection): void
  select(input: Readonly<{ modelId: string }>): Promise<ModelSelectionOutcome>
  /** Publishes the selected model only after Main accepts the session preference. */
  selectConfirmed(input: Readonly<{ modelId: string }>): Promise<ModelSelectionOutcome>
  selectPair(input: Readonly<{
    modelId: string
    backendType: BackendType
  }>): Promise<ModelSelectionOutcome>
}

interface SelectionOperation {
  readonly intent: number
  readonly sessionId: string
  readonly sessionEpoch: number
  readonly targetId: string
  readonly targetBackendType: BackendType
  readonly targetOption?: ModelOption
  readonly requireCatalogEntry: boolean
  readonly publishBeforePersist: boolean
  readonly rollbackModel: string
  readonly rollbackBackendType: BackendType
  readonly initialMetadata: Readonly<Record<string, unknown>> | null | undefined
}

function findCatalogModel(
  state: ModelSelectionCoordinatorState,
  modelId: string,
  backendType?: BackendType,
): ModelOption | undefined {
  return state.availableModels.find((model) => (
    model.id === modelId
    && (backendType === undefined || model.backendType === backendType)
  ))
}

export function createModelSelectionCoordinator(
  dependencies: ModelSelectionCoordinatorDependencies,
): ModelSelectionCoordinator {
  let latestIntent = 0
  const hostIntentFloors = new Map<string, number>()
  const selectionRevisions = new Map<string, number>()
  let persistenceTail: Promise<void> = Promise.resolve()

  const ownsSelectionIntent = (operation: SelectionOperation): boolean => {
    const state = dependencies.get()
    return latestIntent === operation.intent
      && dependencies.sessionEpoch() === operation.sessionEpoch
      && state.currentSessionId === operation.sessionId
  }

  const ownsCurrentTarget = (operation: SelectionOperation): boolean => {
    const state = dependencies.get()
    return ownsSelectionIntent(operation)
      && state.selectedModel === operation.targetId
      && state.selectedBackendType === operation.targetBackendType
  }

  const rollbackIfCurrent = (operation: SelectionOperation) => {
    if (!ownsSelectionIntent(operation)) return
    const state = dependencies.get()
    const acceptedSession = state.sessions.find(
      (session) => session.id === operation.sessionId,
    )
    const acceptedModel = acceptedSession?.model
    const acceptedBackend = acceptedSession?.backendType
    if (acceptedModel && isExecutionBackend(acceptedBackend)) {
      dependencies.set({
        selectedModel: acceptedModel,
        selectedBackendType: acceptedBackend,
      })
      return
    }
    dependencies.set({
      selectedModel: operation.rollbackModel,
      selectedBackendType: operation.rollbackBackendType,
    })
  }

  const updateCapturedSession = (
    operation: SelectionOperation,
    result: PatchSessionStateCommandResult,
  ) => {
    const state = dependencies.get()
    if (!state.sessions.some((session) => session.id === operation.sessionId)) return
    dependencies.set({
      sessions: state.sessions.map((session) => (
        session.id === operation.sessionId
          ? {
              ...session,
              updatedAt: result.updatedAt,
              model: operation.targetId,
              backendType: operation.targetBackendType,
              metadata: result.metadata ? { ...result.metadata } : result.metadata,
            }
          : session
      )),
    })
  }

  const runPersistedSelection = async (
    operation: SelectionOperation,
  ): Promise<ModelSelectionOutcome> => {
    if (operation.intent <= (hostIntentFloors.get(operation.sessionId) ?? 0)) return 'superseded'
    if (
      dependencies.sessionEpoch() !== operation.sessionEpoch
      || dependencies.get().currentSessionId !== operation.sessionId
    ) {
      return 'superseded'
    }

    const catalogTarget = findCatalogModel(
      dependencies.get(),
      operation.targetId,
      operation.targetBackendType,
    )
    if (operation.requireCatalogEntry && !catalogTarget) {
      rollbackIfCurrent(operation)
      return 'unavailable'
    }
    const targetOption = catalogTarget ?? operation.targetOption

    const previous = dependencies.get().sessions.find(
      (session) => session.id === operation.sessionId,
    )?.metadata ?? operation.initialMetadata
    const next = buildSessionExecutionSelectionMetadata({
      previous,
      selectedModel: operation.targetId,
      selectedBackendType: operation.targetBackendType,
      ...(targetOption ? { selectedModelOption: targetOption } : {}),
    })

    let result: PatchSessionStateCommandResult | null
    try {
      result = await dependencies.persist({
        sessionId: operation.sessionId,
        previous,
        next,
        touchUpdatedAt: true,
      })
    } catch {
      rollbackIfCurrent(operation)
      return 'unavailable'
    }

    if (!result || result.sessionId !== operation.sessionId) {
      rollbackIfCurrent(operation)
      return 'unavailable'
    }

    if (operation.intent <= (hostIntentFloors.get(operation.sessionId) ?? 0)) return 'superseded'
    selectionRevisions.set(operation.sessionId, result.updatedAt)
    updateCapturedSession(operation, result)

    if (!ownsSelectionIntent(operation)) return 'superseded'
    if (!operation.publishBeforePersist) {
      dependencies.set({
        selectedModel: operation.targetId,
        selectedBackendType: operation.targetBackendType,
      })
    }

    if (
      operation.requireCatalogEntry
      && !findCatalogModel(
        dependencies.get(),
        operation.targetId,
        operation.targetBackendType,
      )
    ) {
      // Main already accepted this preference. Keep Renderer and Session on the
      // same authoritative value even if the live catalog changed meanwhile;
      // a later catalog fallback is another serialized selection intent.
      return 'unavailable'
    }
    if (!ownsCurrentTarget(operation)) {
      return 'superseded'
    }
    return 'selected'
  }

  const enqueue = (operation: SelectionOperation): Promise<ModelSelectionOutcome> => {
    const result = persistenceTail.then(() => runPersistedSelection(operation))
    persistenceTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  const beginSelection = (input: Readonly<{
    targetId: string
    targetBackendType: BackendType
    targetOption?: ModelOption
    requireCatalogEntry: boolean
    publishBeforePersist: boolean
  }>): Promise<ModelSelectionOutcome> => {
    const state = dependencies.get()
    latestIntent += 1
    const intent = latestIntent
    const capturedSessionId = state.currentSessionId
    const capturedSessionEpoch = dependencies.sessionEpoch()
    const capturedSession = capturedSessionId
      ? state.sessions.find((session) => session.id === capturedSessionId)
      : undefined

    if (input.publishBeforePersist || !capturedSessionId) {
      dependencies.set({
        selectedModel: input.targetId,
        selectedBackendType: input.targetBackendType,
      })
    }

    if (!capturedSessionId) return Promise.resolve('selected')

    return enqueue({
      intent,
      sessionId: capturedSessionId,
      sessionEpoch: capturedSessionEpoch,
      targetId: input.targetId,
      targetBackendType: input.targetBackendType,
      ...(input.targetOption ? { targetOption: input.targetOption } : {}),
      requireCatalogEntry: input.requireCatalogEntry,
      publishBeforePersist: input.publishBeforePersist,
      rollbackModel: state.selectedModel,
      rollbackBackendType: state.selectedBackendType,
      initialMetadata: capturedSession?.metadata,
    })
  }

  return Object.freeze({
    acceptHostSelection: (selection: ProviderModelSelection) => {
      if (selection.updatedAt <= (selectionRevisions.get(selection.sessionId) ?? -1)) return
      const state = dependencies.get()
      selectionRevisions.set(selection.sessionId, selection.updatedAt)
      hostIntentFloors.set(selection.sessionId, latestIntent)
      if (state.currentSessionId === selection.sessionId) latestIntent += 1
      dependencies.set({
        ...(state.currentSessionId === selection.sessionId ? { selectedModel: selection.selectionId, selectedBackendType: 'native_agent' as const } : {}),
        sessions: state.sessions.map(session => session.id !== selection.sessionId ? session : {
          ...session, updatedAt: Math.max(session.updatedAt, selection.updatedAt), model: selection.selectionId, backendType: 'native_agent' as const,
          metadata: { ...session.metadata, preferredModelId: selection.selectionId, preferredApiProvider: selection.provider,
            preferredBackendType: 'native_agent', preferredModelLabel: selection.model, preferredProviderLabel: selection.provider },
        }),
      })
    },
    select: (
      { modelId }: Readonly<{ modelId: string }>,
    ): Promise<ModelSelectionOutcome> => {
      const state = dependencies.get()
      const target = findCatalogModel(state, modelId)
      if (!target) return Promise.resolve('unavailable')
      return beginSelection({
        targetId: target.id,
        targetBackendType: target.backendType,
        targetOption: target,
        requireCatalogEntry: true,
        publishBeforePersist: true,
      })
    },
    selectConfirmed: (
      { modelId }: Readonly<{ modelId: string }>,
    ): Promise<ModelSelectionOutcome> => {
      const state = dependencies.get()
      const target = findCatalogModel(state, modelId)
      if (!target) return Promise.resolve('unavailable')
      return beginSelection({
        targetId: target.id,
        targetBackendType: target.backendType,
        targetOption: target,
        requireCatalogEntry: true,
        publishBeforePersist: false,
      })
    },
    selectPair: (
      { modelId, backendType }: Readonly<{
        modelId: string
        backendType: BackendType
      }>,
    ): Promise<ModelSelectionOutcome> => beginSelection({
      targetId: modelId,
      targetBackendType: backendType,
      targetOption: dependencies.resolveModelOption(
        dependencies.get().availableModels,
        modelId,
        backendType,
      ),
      requireCatalogEntry: false,
      publishBeforePersist: true,
    }),
  })
}
