// SPDX-License-Identifier: MPL-2.0
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'
import {
  buildChatDispatchContextAccountingRequest,
  buildChatDispatchProviderDispatchRecord,
} from '../dispatch/chat-dispatch-support'
import { buildRuntimeContextBudgetMetadata } from '../dispatch/chat-dispatch-runtime-context-budget-metadata'
import { buildProviderRequestManifestMetadata } from './chat-provider-request-manifest-metadata'

export type ProviderManifestMetadataInput = Parameters<
  typeof buildProviderRequestManifestMetadata
>[0]

type InitialMetadataInput = Parameters<typeof buildChatDispatchProviderDispatchRecord>[0] & {
  providerHistoryOwnership: Parameters<typeof buildRuntimeContextBudgetMetadata>[1]
}

export function buildInitialChatProviderAttemptMetadata(
  input: InitialMetadataInput,
): ProviderMessageMetadata {
  return {
    providerDispatchRecord: buildChatDispatchProviderDispatchRecord(input),
    contextAccounting: buildChatDispatchContextAccountingRequest(input),
    runtimeContextBudget: buildRuntimeContextBudgetMetadata(
      input.runtimeContextBudget,
      input.providerHistoryOwnership,
      input.params,
    ),
  }
}

export function buildChatProviderManifestAttemptMetadata(
  input: ProviderManifestMetadataInput,
  providerHistoryOwnership: Parameters<typeof buildRuntimeContextBudgetMetadata>[1],
): ProviderMessageMetadata {
  return {
    ...buildProviderRequestManifestMetadata(input),
    runtimeContextBudget: buildRuntimeContextBudgetMetadata(
      input.runtimeContextBudget,
      providerHistoryOwnership,
      input.params,
    ),
  }
}

export type ProviderAttemptManifestMaterialization<TObservation> = Readonly<{
  metadata: ProviderMessageMetadata
  observation: TObservation
}>

/**
 * Buffers request-attempt metadata until the provider stream produces an
 * accepted chunk. Harness Core's answer projection replaces the provisional
 * pre-answer metadata before cache/signature observations can escape.
 */
export function createProviderAttemptMetadataBuffer<TManifestInput, TObservation>(input: {
  initialMetadata?: ProviderMessageMetadata
  materializeManifest: (
    manifestInput: TManifestInput,
  ) => ProviderAttemptManifestMaterialization<TObservation>
  emit: (metadata: ProviderMessageMetadata) => void
}) {
  let pendingMetadata = input.initialMetadata
  let pendingManifestInput: TManifestInput | undefined

  return {
    beginAttempt(metadata?: ProviderMessageMetadata): void {
      pendingMetadata = metadata
      pendingManifestInput = undefined
    },
    replaceManifest(manifestInput: TManifestInput): void {
      pendingManifestInput = manifestInput
    },
    flush(): Readonly<{
      manifestMaterialized: boolean
      observation?: TObservation
    }> {
      const manifestInput = pendingManifestInput
      const materialized = manifestInput
        ? input.materializeManifest(manifestInput)
        : undefined
      const metadata = materialized
        ? { ...pendingMetadata, ...materialized.metadata }
        : pendingMetadata
      pendingMetadata = undefined
      pendingManifestInput = undefined
      if (metadata) input.emit(metadata)
      return materialized
        ? {
            manifestMaterialized: true,
            ...(materialized.observation !== undefined
              ? { observation: materialized.observation }
              : {}),
          }
        : { manifestMaterialized: false }
    },
  }
}
