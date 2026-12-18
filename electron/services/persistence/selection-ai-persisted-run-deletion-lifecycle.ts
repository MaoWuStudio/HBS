// SPDX-License-Identifier: MPL-2.0
export type SelectionAiPersistedRunDeletionRequest = Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
}>

type DeletionSettler = (request: SelectionAiPersistedRunDeletionRequest) => boolean

let deletionSettler: DeletionSettler | null = null

export function registerSelectionAiPersistedRunDeletionSettler(
  settler: DeletionSettler,
): () => void {
  deletionSettler = settler
  return () => {
    if (deletionSettler === settler) deletionSettler = null
  }
}

export function prepareSelectionAiPersistedRunForDeletion(
  request: SelectionAiPersistedRunDeletionRequest,
): boolean {
  try {
    return deletionSettler?.(request) === true
  } catch {
    return false
  }
}
