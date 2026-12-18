// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
import {
  WorkbenchMediaLightbox,
  type WorkbenchMediaLightboxEditorBridge,
  type WorkbenchMediaLightboxItem,
} from '@/features/chat/attachments/WorkbenchMediaLightbox'
import type { PrototypeComposerDraft } from '@/features/chat/composer/prototypeComposerDraft'
import type { ImageEditRecord, ImageEditorSession } from '@/features/chat/composer/prototypeComposerImageEditor'
import { usePrototypeText } from '@/i18n/usePrototypeText'

/**
 * 统一图片编辑宿主：与大图预览共用同一个全屏 WorkbenchMediaLightbox 舞台（底部悬浮可拖动胶囊 +
 * 左侧粗细滑条 + 屏幕恒定尺寸 DOM 评论钉 + L 型八向裁剪），消除旧版独立白底弹窗的跳转割裂。
 */
export function PrototypeImageEditor({
  session,
  draft,
  onCommit,
  onClose,
}: {
  session: ImageEditorSession
  draft: PrototypeComposerDraft
  onCommit: (record: ImageEditRecord | null) => void
  onClose: () => void
}) {
  const uiText = usePrototypeText()
  const { attachment } = session

  const items = useMemo<readonly WorkbenchMediaLightboxItem[]>(
    () => [
      {
        id: attachment.id,
        kind: 'image',
        name: attachment.name,
        src: resolveSafeChatImagePreview(attachment),
        mimeType: attachment.mimeType,
        byteLength: attachment.size,
        annotated: Boolean(session.record && (session.record.ops.length || session.record.crop)),
        workspaceSource: attachment.source,
      },
    ],
    [attachment, session.record],
  )

  const editorBridge = useMemo<WorkbenchMediaLightboxEditorBridge>(
    () => ({
      draft,
      getSession: (_id, initialTool) => ({
        ...session,
        ...(initialTool ? { initialTool } : session.initialTool ? { initialTool: session.initialTool } : {}),
      }),
      commitSession: (_id, record) => {
        onCommit(record)
      },
    }),
    [draft, onCommit, session],
  )

  return (
    <WorkbenchMediaLightbox
      items={items}
      initialIndex={0}
      screenLabel={uiText('图片编辑器')}
      editorBridge={editorBridge}
      autoEnterEdit
      initialEditTool={session.initialTool}
      closeOnSave
      onClose={onClose}
    />
  )
}
