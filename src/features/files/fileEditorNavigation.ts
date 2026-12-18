// SPDX-License-Identifier: MPL-2.0
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'

type EditorNavigation = (source: ChatAttachmentSource) => Promise<boolean>
let current: EditorNavigation | null = null

/** The mounted file owner saves/checks its current draft before accepting navigation. */
export function registerFileEditorNavigation(navigate: EditorNavigation): () => void {
  current = navigate
  return () => { if (current === navigate) current = null }
}

export async function openWorkspaceSourceEditor(source: ChatAttachmentSource): Promise<boolean> {
  if (!current) throw new Error('file_editor_unavailable')
  return current(source)
}
