// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import type { ImageAnnotationOp, ImageAnnotationTool, ImageBox } from '../attachments/imageAnnotationOps'
import { imagePinNumber, imagePinOwner } from '../attachments/imagePinQuotes'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'

/**
 * §V1 保存语义在真前端的落法：草稿附件本来就是内存里的 base64，保存 = 把烧好的 PNG 写回 content / preview，
 * 发出去的就是标注版；original + ops + crop 只在这里留一份（重开接着改、「重置」回原图），
 * 不进草稿、不持久化，附件一从输入器移走就清。写回草稿那一段在 imageEditorSave.ts，随编辑器懒加载。
 */
export interface ImageEditRecord {
  readonly original: { readonly content: string; readonly mimeType: string }
  readonly width: number
  readonly height: number
  readonly ops: readonly ImageAnnotationOp[]
  readonly crop: ImageBox | null
}
export interface ImageEditorSession {
  readonly attachment: PendingAttachment
  readonly record: ImageEditRecord | null
  /** 抽屉里还在的钉评论编号：抽屉删掉的那几条，重开时圆点一起去掉 */
  readonly pinNumbers: ReadonlySet<number>
  readonly initialTool?: ImageAnnotationTool
  /** 非 base64 来源（如宿主媒体协议或插件资源）在进入标注编辑时由调用方按需解析原始字节 */
  readonly resolveOriginal?: () => Promise<{ readonly content: string; readonly mimeType: string } | null>
}
export interface ImageEditorSaveResult {
  readonly attachmentId: string
  readonly width: number
  readonly height: number
  readonly ops: readonly ImageAnnotationOp[]
  readonly crop: ImageBox | null
  readonly original: ImageEditRecord['original']
  /** 烧进副本的 PNG（base64，不带 data: 头）；没有标注也没裁剪时为 null → 回原图 */
  readonly burned: string | null
}

// 同草稿缓冲：输入器卸载重挂不丢；主 / 侧两个输入器各自只清自己见过的附件。
const records = new Map<string, ImageEditRecord>()

export function usePrototypeComposerImageEditor(draft: PrototypeComposerDraft) {
  const [editingState, setEditingState] = useState<{ id: string; initialTool?: ImageAnnotationTool } | null>(null)
  const editingId = editingState?.id ?? null
  const editingRef = useRef(editingId)
  editingRef.current = editingId
  const [, bump] = useState(0)
  const armed = useRef<readonly PendingAttachment[] | null>(null)
  const seen = useRef(new Set<string>())
  const { attachments, sessionId, visible } = draft
  useEffect(() => {
    for (const { id } of attachments) seen.current.add(id)
    for (const id of seen.current) if (!attachments.some((attachment) => attachment.id === id)) { seen.current.delete(id); records.delete(id) }
    // ＋「截图或图片」：选完直接进编辑器（QQ 的习惯）——武装之后到的第一张图就是它
    if (armed.current) {
      const fresh = attachments.find((attachment) => attachment.type === 'image' && !armed.current!.includes(attachment))
      if (fresh) { armed.current = null; setEditingState({ id: fresh.id }) }
    }
  }, [attachments])
  useEffect(() => { setEditingState(null); armed.current = null }, [sessionId, visible])
  const attachment = editingId ? attachments.find((entry) => entry.id === editingId && entry.type === 'image') : undefined
  useEffect(() => { if (editingId && !attachment) setEditingState(null) }, [attachment, editingId])
  const open = useCallback((id: string, initialTool?: ImageAnnotationTool) => setEditingState({ id, ...(initialTool ? { initialTool } : {}) }), [])
  const close = useCallback(() => setEditingState(null), [])
  const armNext = useCallback(() => { armed.current = attachments }, [attachments])
  const annotated = useCallback((id: string) => { const record = records.get(id); return Boolean(record && (record.ops.length || record.crop)) }, [])
  const getSessionFor = useCallback((id: string, initialTool?: ImageAnnotationTool): ImageEditorSession | null => {
    const target = attachments.find((entry) => entry.id === id && entry.type === 'image')
    if (!target || !visible) return null
    const pins = new Set(draft.quotes.flatMap((quote) => imagePinOwner(quote.annotation?.id) === target.id ? [imagePinNumber(quote.annotation?.id) ?? 0] : []))
    return {
      attachment: target,
      record: records.get(target.id) ?? null,
      pinNumbers: pins,
      ...(initialTool ? { initialTool } : {}),
    }
  }, [attachments, draft.quotes, visible])
  const commitFor = useCallback((id: string, record: ImageEditRecord | null) => {
    if (record) records.set(id, record)
    else records.delete(id)
    bump((value) => value + 1)
  }, [])
  /** 编辑器把草稿写好后交回：记下这一版（null = 回原图，不留），关掉浮层 */
  const commit = useCallback((record: ImageEditRecord | null) => { const id = editingRef.current; if (id) { if (record) records.set(id, record); else records.delete(id) } bump((value) => value + 1); setEditingState(null) }, [])
  const pinNumbers = new Set(draft.quotes.flatMap((quote) => attachment && imagePinOwner(quote.annotation?.id) === attachment.id ? [imagePinNumber(quote.annotation?.id) ?? 0] : []))
  return {
    open, close, armNext, annotated, commit, getSessionFor, commitFor,
    session: attachment && visible ? { attachment, record: records.get(attachment.id) ?? null, pinNumbers, ...(editingState?.initialTool ? { initialTool: editingState.initialTool } : {}) } satisfies ImageEditorSession : null,
  }
}
export type PrototypeComposerImageEditor = ReturnType<typeof usePrototypeComposerImageEditor>
