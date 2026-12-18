// SPDX-License-Identifier: MPL-2.0
let mainWorkspaceMutation: Promise<void> = Promise.resolve()
let mainWorkspaceMutationRevision = 0

export function getMainWorkspaceMutationRevision(): number {
  return mainWorkspaceMutationRevision
}

/**
 * Serializes every Renderer-initiated mutation of Main's active workspace.
 * Session restoration and visible workspace selectors share this queue so a
 * slower, older activation cannot finish after a newer user intent.
 */
export function runSerializedMainWorkspaceMutation<Result>(
  mutation: () => Promise<Result>,
): Promise<Result> {
  mainWorkspaceMutationRevision += 1
  const result = mainWorkspaceMutation.then(mutation, mutation)
  mainWorkspaceMutation = result.then(() => undefined, () => undefined)
  return result
}
