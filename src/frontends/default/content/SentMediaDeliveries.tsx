// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'
import { openStoredDeliverySide, storedDeliveryHandle, useStoredDeliverySide } from '@/features/chat/attachments/storedMediaDelivery'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { locationLabel, type DeliveryIdentity, type DeliveryPosition } from '@/features/chat/attachments/deliveryPlayback'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { videoReview } from '@/features/chat/attachments/FrameReview'
import { DeliveryPlayer } from './DeliveryPlayer'

const WorkbenchMediaLightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then(module => ({ default: module.WorkbenchMediaLightbox })))

export function sentMediaDelivery(attachment: ChatAttachment, sessionId: string, messageId: string, attachmentIndex: number) {
  const stored = attachment.storedFile
  const kind = stored?.mediaDelivery
  if (!stored || !sessionId || !messageId || attachment.type !== 'file' || (kind !== 'video' && kind !== 'audio')) return null
  return storedDeliveryHandle(sessionId, messageId, attachmentIndex, attachment.name, kind, stored.sha256)
}

export type SentMediaContext = {
  scope: 'main' | 'side'
  readOnly: boolean
  visible: boolean
  pending: boolean
}

export function SentMediaDeliveries({ deliveries, scope, readOnly, visible, pending, sidePosition }: SentMediaContext & {
  deliveries: NonNullable<ReturnType<typeof sentMediaDelivery>>[]
  sidePosition?: DeliveryPosition
}) {
  const text = usePrototypeText()
  const { notify } = usePrototypeUi()
  const [selected, select] = useState<number>()
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = visible
    if (!visible) select(undefined)
    return () => { active.current = false }
  }, [visible])
  const items = deliveries.map(item => {
    const { kind, key, identity, artifactId, load, storedSource, name } = item
    const target = { scope, sessionId: storedSource.sessionId }
    const validate = async (id: DeliveryIdentity) => {
      const current = id.sessionId === identity.sessionId && id.artifactId === identity.artifactId
        && id.revision === identity.revision && await load().catch(() => null)
      if (!active.current) return false
      if (!current) notify(text('预览已失效。请重新打开文件核对当前版本。'), 'info')
      return !!current
    }
    const quote = (id: DeliveryIdentity, startSec: number, endSec?: number) => {
      if (readOnly || !active.current) return
      const media = { artifactId, revision: id.revision, kind, startSec, ...(endSec !== undefined ? { endSec } : {}) }
      insertComposerReference({ kind: 'quote', quote: {
        sourceRole: 'user', sourceMessageId: storedSource.messageId, sourceLabel: name, scope: 'selection',
        media, text: text('媒体定位 · {{file}} · {{time}}', { file: name, time: locationLabel(media) }),
      } }, target)
    }
    const save = async () => {
      if (!await validate(identity)) return
      try { await window.workbench.saveChatStoredAttachment(storedSource) }
      catch (error) { if (active.current) notify(String(error), 'error') }
    }
    const openSide = sidePosition ? undefined : () => openStoredDeliverySide(item, scope, readOnly)
    const attach = (png: string, time: number) => insertComposerReference({ kind: 'attachment', attachment: {
      type: 'image', mimeType: 'image/png', name: name + '-' + time.toFixed(3) + 's.png', content: png, preview: 'data:image/png;base64,' + png,
    } }, target)
    const reviewFrame = readOnly ? undefined : videoReview(name, target, storedSource.messageId)
    const lightbox: WorkbenchMediaLightboxItem = {
      id: key, kind, name, reviewFrame, storedSource, loadDelivery: load, validateDelivery: validate, openStoredSide: openSide,
      ...(!readOnly ? { onCaptureFrame: attach, onQuoteToComposer: (range, id) => {
        if (range && id) void validate(id).then(ok => { if (ok) quote(id, range.startSec, range.endSec) })
      } } : {}),
    }
    return { key, name, kind, load, validate, quote, reviewFrame, attach, save, lightbox, openSide }
  })
  // Wait for durable admission; optimistic messages cannot yet resolve a history attachment.
  if (pending) return null
  return <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, width: 568, maxWidth: '100%' }}>
    {items.map(({ key, name, kind, load, validate, quote, reviewFrame, attach, save, openSide }, index) => <DeliveryPlayer
      key={key} name={name} visible={visible} video={kind === 'video'}
      reviewFrame={reviewFrame} load={load} validate={validate} quote={readOnly ? undefined : quote} attach={readOnly ? undefined : attach}
      save={save} expand={() => select(index)} openSide={openSide} sidePosition={sidePosition}
    />)}
    {visible && selected !== undefined && <Suspense fallback={null}>
      <WorkbenchMediaLightbox items={items.map(item => item.lightbox)} initialIndex={selected} onClose={() => select(undefined)} />
    </Suspense>}
  </div>
}

/** Keep the user's file editor mounted while a retained attachment is being previewed. */
export function StoredDeliverySide({ visible, project, children }: { visible: boolean; project?: string; children: ReactNode }) {
  const current = useStoredDeliverySide(visible, project)
  const text = usePrototypeText()
  return <>
    <div style={{ display: current ? 'none' : 'contents' }}>{children}</div>
    {current && <section data-stored-delivery-side="" style={{ padding: 12, overflow: 'auto', minWidth: 0 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, color: 'var(--text-secondary)', fontSize: 13 }}>
        <span style={{ flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{current.delivery.name}</span>
        <button type="button" onClick={current.close} aria-label={text('关闭预览')} style={{ fontSize: 18 }}>×</button>
      </header>
      <SentMediaDeliveries key={current.navigation} deliveries={[current.delivery]} scope={current.scope}
        visible readOnly={current.readOnly} pending={false} sidePosition={current.position} />
    </section>}
  </>
}
