// SPDX-License-Identifier: MPL-2.0
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'

/** Selection AI has its own admission and settlement contract, even for incomplete records. */
export function assertRendererMutableCanonicalMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): void {
  if (metadata && Object.hasOwn(metadata, SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY)) {
    throw new Error('selection_ai_persisted_run_renderer_mutation_forbidden')
  }
}
