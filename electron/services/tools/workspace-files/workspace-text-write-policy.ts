// SPDX-License-Identifier: MPL-2.0
let activePolicy: 'preserve' | 'lf' = 'preserve'

/** Composition-root policy; it is never a model-controlled tool parameter. */
export function installWorkspaceTextWritePolicy(policy: 'preserve' | 'lf'): () => void {
  const previous = activePolicy
  activePolicy = policy
  return () => { activePolicy = previous }
}

export function normalizeWorkspaceTextForWrite(content: string): string {
  return activePolicy === 'lf' ? content.replace(/\r\n?/g, '\n') : content
}
