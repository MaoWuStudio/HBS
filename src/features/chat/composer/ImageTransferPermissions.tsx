// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import type { ImageTransferPermission } from '@shared/permissions/toolApprovals'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import '@/frontends/default/content/GenerationDetails.css'

export default function ImageTransferPermissions({ sessionId, close }: { sessionId: string; close: () => void }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [rows, setRows] = useState<ImageTransferPermission[]>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: close })
  useEffect(() => {
    let live = true
    void window.workbench.imageTransferPermissions({ action: 'list', sessionId }).then(
      data => { if (live) setRows(data) }, () => { if (live) setError(true) })
    return () => { live = false }
  }, [sessionId])
  const revoke = async (id: string) => {
    setBusy(true)
    setError(false)
    try { setRows(await window.workbench.imageTransferPermissions({ action: 'revoke', sessionId, id })) }
    catch { setError(true) }
    finally { setBusy(false) }
  }
  return createPortal(<dialog className="hbs-generation-details" ref={dialog} aria-label={t('image.transfer.manage')}>
    <header><strong>{t('image.transfer.manage')}</strong>
      <button type="button" aria-label={t('image.transfer.close')} onClick={close}><X size={16} /></button>
    </header>
    <section aria-busy={busy || (!rows && !error)}>
      {error && <p role="alert">{t('image.transfer.failed')}</p>}
      {rows?.length === 0 && <p>{t('image.transfer.none')}</p>}
      {!!rows?.length && <small>{t('image.transfer.effect')}</small>}
      {rows?.map(row => <article key={row.id}>
        <h3>{new Date(row.created).toLocaleString()}
          <button type="button" className="hbs-generation-link" disabled={busy} onClick={() => { void revoke(row.id) }}>{t('image.transfer.revoke')}</button>
        </h3>
        <dl>
          <div><dt>{t('image.transfer.source')}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{row.source}</dd></div>
          <div><dt>{t('image.transfer.destination')}</dt><dd>{row.destination}</dd></div>
          <div><dt>{t('image.transfer.use')}</dt><dd>{row.purpose}</dd></div>
        </dl>
      </article>)}
    </section>
  </dialog>, document.body)
}
