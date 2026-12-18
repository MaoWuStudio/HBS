// SPDX-License-Identifier: MPL-2.0
import { useContext, useEffect, useState } from 'react'
import { useWorkbenchStore } from '@/store'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { bindChatReferenceTarget } from '@/features/chat/attachments/chatReferenceTargets'
import { resolveWorkspaceReference, type ChatFileReference } from '@/features/chat/activity/chatRichContent'
import { probeChatFileReference } from '@/features/chat/attachments/useChatFileOpener'
import { ChatReferenceWorkspaceContext } from '@/features/chat/attachments/chatReferenceWorkspace'

export function ChatFileReferenceLink({ reference, variant }: { reference: ChatFileReference; variant?: 'code' }) {
  const currentWorkspaceRoot = useWorkbenchStore((state) => state.currentWorkspace?.path)
  const capturedWorkspaceRoot = useContext(ChatReferenceWorkspaceContext)
  const referenceRoot = reference.workspacePath ?? capturedWorkspaceRoot
  const workspaceRoot = referenceRoot ?? currentWorkspaceRoot
  const scopedReference = referenceRoot && !reference.workspacePath ? { ...reference, workspacePath: referenceRoot } : reference
  const [confirmedPath, setConfirmedPath] = useState<string | null>(null)
  const identity = `${workspaceRoot ?? ''}\n${reference.path}`
  useEffect(() => {
    if (!reference.implicit || !workspaceRoot || !resolveWorkspaceReference(reference.path).ok) return
    let active = true
    void probeChatFileReference(workspaceRoot, reference.path).then((result) => { if (active) setConfirmedPath(result === 'exists' ? identity : null) })
    return () => { active = false }
  }, [identity, reference.implicit, reference.path, workspaceRoot])
  if (reference.implicit && confirmedPath !== identity) {
    return variant === 'code' ? <code className="message__inline-code">{reference.raw}</code> : <>{reference.raw}</>
  }
  const line = reference.line ? `${reference.line}${reference.endLine && reference.endLine !== reference.line ? `-${reference.endLine}` : ''}` : ''
  const location = `${reference.path}${line ? `:${line}` : ''}`
  const label = reference.implicit || reference.raw === reference.path || reference.raw === location
    ? `${reference.path.split('/').pop()}${line ? `:${line}` : ''}`
    : reference.raw
  return <button type="button" className="message__fileref" ref={(element) => bindChatReferenceTarget(element, { kind: 'file', reference: scopedReference })}
    data-hbs-file={reference.path} data-file-path={reference.path} data-hbs-line={line}
    data-hbs-tooltip={location} aria-label={location}>
    <FileTypeIcon path={reference.path} size={14} className="message__fileref-icon" /><span>{label}</span>
  </button>
}
