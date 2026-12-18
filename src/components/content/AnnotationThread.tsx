// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactNode } from 'react'
import { Check, MessageSquarePlus, Pencil, Trash2, X } from 'lucide-react'
import { AnnotationComposer, type AnnotationComposerInput } from './AnnotationComposer'
import './Annotation.css'

export function AnnotationThread({ quote, note, createdAt, replies = [], attachments, resolved = false, saving = false, error, localAttachments, onReply, onResolve, onEdit, onDelete, onClose }: {
  quote: string
  note: string
  createdAt?: string
  replies?: readonly { id: string; note: string; createdAt?: string; attachments?: ReactNode }[]
  attachments?: ReactNode
  resolved?: boolean
  saving?: boolean
  error?: string | null
  localAttachments?: boolean
  onReply: (input: AnnotationComposerInput) => void | Promise<void>
  onResolve: (resolved: boolean) => void
  onEdit: () => void
  onDelete: () => void
  onClose: () => void
}) {
  const [replying, setReplying] = useState(false)
  return <section className="annotation-thread">
    <header><strong>{resolved ? '已解决的批注' : '批注'}</strong><button type="button" aria-label="编辑批注" data-hbs-tooltip="编辑批注" onClick={onEdit} disabled={saving}><Pencil size={14} /></button><button type="button" aria-label="删除批注" data-hbs-tooltip="删除批注" onClick={onDelete} disabled={saving}><Trash2 size={14} /></button><button type="button" aria-label="关闭批注" data-hbs-tooltip="关闭批注" onClick={onClose}><X size={14} /></button></header>
    {quote && <blockquote className="annotation-quote">{quote}</blockquote>}
    <div className="annotation-thread__comment"><p>{note}</p>{attachments}{createdAt && <time>{new Date(createdAt).toLocaleString()}</time>}</div>
    {replies.map((reply) => <div key={reply.id} className="annotation-thread__comment"><p>{reply.note}</p>{reply.attachments}{reply.createdAt && <time>{new Date(reply.createdAt).toLocaleString()}</time>}</div>)}
    {error && <p className="annotation-error" role="alert">{error}</p>}
    {replying ? <AnnotationComposer localAttachments={localAttachments} saving={saving} saveLabel="回复" onCancel={() => setReplying(false)} onSave={async (input) => { await onReply(input); setReplying(false) }} /> : <footer><button type="button" onClick={() => setReplying(true)}><MessageSquarePlus size={14} />回复</button><button type="button" onClick={() => onResolve(!resolved)} disabled={saving}><Check size={14} />{resolved ? '重新打开' : '解决'}</button></footer>}
  </section>
}
