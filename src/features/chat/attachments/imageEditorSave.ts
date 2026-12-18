// SPDX-License-Identifier: MPL-2.0
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES } from '@shared/runtime/context/runtimePromptImage'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import { fullImageBox, imagePinAnchorText, imagePinAnnotationId } from './imagePinAnchors'
import { imagePinOwner } from './imagePinQuotes'
import type { PrototypeComposerDraft } from '../composer/prototypeComposerDraft'
import type { ImageEditRecord, ImageEditorSaveResult } from '../composer/prototypeComposerImageEditor'
import type { ComposerQuote } from '../history/useChatHistoryRewindDraft'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { fitsComposerAttachmentBudget } from './composerAttachmentBudget'

const base64Bytes = (value: string) => Math.floor(value.length * 3 / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)

/**
 * 保存 = 标注版写回草稿附件（content / preview / mimeType），钉评论合成批注条目；只被懒加载的编辑器调用。
 * 返回要记进编辑器会话的那一份（null = 这一版没有标注，回原图不用留）；写不进去时返回 undefined。
 */
export function saveImageEdit(draft: PrototypeComposerDraft, result: ImageEditorSaveResult, uiText: PrototypeText): ImageEditRecord | null | undefined {
  const target = draft.attachments.find((entry) => entry.id === result.attachmentId)
  if (!target) return undefined
  const annotated = result.ops.length > 0 || result.crop !== null
  const content = annotated && result.burned ? result.burned : result.original.content
  const mimeType = annotated && result.burned ? 'image/png' : result.original.mimeType
  const size = base64Bytes(content)
  if (size > RUNTIME_PROMPT_IMAGE_MAX_BYTES) { draft.addToast({ type: 'error', message: uiText('标注版超过单张图片上限，缩小裁剪范围再试。') }); return undefined }
  // §V2 评论 = 带坐标的批注：图上留编号，文字进批注胶囊（host = 图片文件名，同一张图的条目自然成一节）
  const pins = result.ops.flatMap((op) => op.t === 'pin' ? [op] : [])
  // §W3 钉评论的附件跟着钉子走：这一版还在的进草稿并挂到那条批注上（同浏览器批注的路），不在的一起没；只一层
  const pinned: PendingAttachment[] = pins.flatMap((pin) => (pin.atts ?? []).map((att) => ({ ...att, annotationIds: [imagePinAnnotationId(target.id, pin.n)] })))
  const nextAttachments = [
    ...draft.attachments.flatMap((entry) => entry.id === target.id ? [{ ...entry, content, mimeType, preview: `data:${mimeType};base64,${content}`, size }] : entry.annotationIds?.some((id) => imagePinOwner(id) === target.id) ? [] : [entry]),
    ...pinned,
  ]
  if (!fitsComposerAttachmentBudget(nextAttachments)) {
    draft.addToast({ type: 'error', message: uiText('图片批注与已有附件合计超出单条消息的附件数量或大小。请移除部分附件后再保存；当前编辑已保留。') })
    return undefined
  }
  draft.replaceAttachments(nextAttachments)
  const crop = result.crop ?? fullImageBox(result.width, result.height)
  draft.setQuotes((current) => {
    const previous = new Map(current.flatMap((quote) => imagePinOwner(quote.annotation?.id) === target.id ? [[quote.annotation!.id!, quote] as const] : []))
    const kept = current.filter((quote) => imagePinOwner(quote.annotation?.id) !== target.id)
    const now = Date.now()
    const next: ComposerQuote[] = pins.map((pin) => {
      const annotationId = imagePinAnnotationId(target.id, pin.n)
      return { id: annotationId, sourceRole: 'user', sourceLabel: target.name, text: imagePinAnchorText(pin, crop), isSelection: true, createdAt: previous.get(annotationId)?.createdAt ?? now, annotation: { id: annotationId, note: pin.txt ?? '' } }
    })
    return [...kept, ...next]
  })
  return annotated ? { original: result.original, width: result.width, height: result.height, ops: result.ops, crop: result.crop } : null
}
