// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BellPlus } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import type { SecretarySharePreview } from '@shared/extensions/extensionContracts'
import './SecretaryShare.css'

const bindDate = (node: HTMLInputElement | null) => (node ? enhanceDateField(node) : undefined)
type Source = { sessionId: string; messageId: string }
const label = (english: boolean) => (english ? 'Share with assistant' : '交给秘书')
export function SecretaryShare(source: Source) {
  const [selection, setSelection] = useState<string>()
  const english = useI18n().locale.startsWith('en')
  const { extensions } = useInstalledExtensions()
  if (!extensions.some((ext) => ext.enabled && ext.packageId === 'hbs.secretary')) return null
  return (
    <>
      <button
        className="hbs-follow-share"
        type="button"
        aria-label={label(english)}
        data-hbs-tooltip={label(english)}
        onClick={() => setSelection(window.getSelection()?.toString() ?? '')}
      >
        <BellPlus size={14} />
      </button>
      {selection !== undefined &&
        createPortal(
          <ShareDialog
            key={source.messageId}
            {...source}
            english={english}
            selectedText={selection}
            close={() => setSelection(undefined)}
          />,
          document.body,
        )}
    </>
  )
}
function ShareDialog({
  sessionId,
  messageId,
  english,
  selectedText,
  close,
}: Source & { english: boolean; selectedText: string; close: () => void }) {
  const t = (zh: string, en: string) => (english ? en : zh)
  const dialog = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<SecretarySharePreview>()
  const [mode, setMode] = useState<'create' | 'associate' | 'remind'>('create')
  const [index, setIndex] = useState(0)
  const [title, setTitle] = useState('')
  const [at, setAt] = useState('')
  const [target, setTarget] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  useNativeDialog(dialog, { onDismiss: close, canDismiss: () => !busy })
  useEffect(() => {
    let live = true
    void window.workbench
      .secretaryIntent({ action: 'share', mode: 'preview', sessionId, messageId })
      .then((result) => {
        if (!live) return
        if (!result.ok) throw new Error(result.error.message)
        const p = result.value
        setPreview(p)
        const i = p.items.findIndex((part) => selectedText.trim() && part.includes(selectedText.trim()))
        setIndex(Math.max(i, 0))
        setTarget(p.matters[0]?.id ?? '')
      })
      .catch((err: unknown) => {
        if (live) setError(String(err))
      })
    return () => {
      live = false
    }
  }, [messageId, sessionId, selectedText])
  const full = preview?.items[index] ?? ''
  const body = selectedText.trim() && full.includes(selectedText.trim()) ? selectedText.trim() : full
  const current = preview?.matters.find((m) => m.id === target)
  const save = async () => {
    if (busy || !preview || !body.trim()) return
    setBusy(true)
    try {
      const result = await window.workbench.secretaryIntent({
        action: 'share',
        sessionId,
        messageId,
        mode,
        requestId,
        body,
        title,
        fingerprint: preview.fingerprint,
        ...(mode === 'associate' && { id: target, version: current?.version }),
        ...(mode === 'remind' && { at: new Date(at).toISOString() }),
      })
      if (!result.ok) throw new Error(result.error.message)
      setError('')
      setDone(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <dialog ref={dialog} className="hbs-follow-dialog" aria-label={label(english)}>
      <h3>
        {label(english)}
        {preview && preview.name !== '秘书' && ' · ' + preview.name}
      </h3>
      {!preview && !error && <p role="status">{t('正在核对原消息…', 'Checking the original message…')}</p>}
      {done ? (
        <p role="status">
          {t('已保存，可在秘书的近期活动与例程中查看。', 'Saved. Open recent activity in Assistant to review.')}
        </p>
      ) : (
        preview && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            {preview.items.length > 1 && (
              <ThemedSelect
                aria-label={t('分享内容', 'Shared content')}
                value={index}
                onChange={(e) => setIndex(Number(e.target.value))}
              >
                {preview.items.map((part, i) => (
                  <option key={i} value={i}>
                    {part.slice(0, 64)}
                  </option>
                ))}
              </ThemedSelect>
            )}
            <blockquote>{body || t('没有可分享的正文。', 'No shareable content.')}</blockquote>
            <small>
              {t(
                '仅保存上面的文字或文件名及原消息引用。',
                'Only this text or filename and a reference to the message will be saved.',
              )}
            </small>
            <ThemedSelect
              aria-label={t('交给秘书的方式', 'Share as')}
              value={mode}
              onChange={(e) => setMode(e.target.value as typeof mode)}
            >
              <option value="create">{t('交给秘书跟进', 'New follow-up')}</option>
              <option value="remind">{t('提醒我', 'Remind me')}</option>
              {preview.matters.length > 0 && (
                <option value="associate">{t('关联本会话的事项', 'Link to a follow-up in this chat')}</option>
              )}
            </ThemedSelect>
            {mode === 'associate' ? (
              <>
                <ThemedSelect
                  aria-label={t('事项', 'Follow-up')}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  {preview.matters.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title}
                    </option>
                  ))}
                </ThemedSelect>
                {current?.next && <p>{current.next}</p>}
              </>
            ) : (
              <input
                required
                value={title}
                aria-label={t('标题', 'Title')}
                placeholder={t('要跟进或提醒的事', 'What to follow up on')}
                onChange={(e) => setTitle(e.target.value)}
              />
            )}
            {mode === 'remind' && (
              <input
                required
                type="datetime-local"
                ref={bindDate}
                aria-label={t('提醒时间', 'Reminder time')}
                value={at}
                onChange={(e) => setAt(e.target.value)}
              />
            )}
            <footer>
              <button type="button" disabled={busy} onClick={close}>
                {t('取消', 'Cancel')}
              </button>
              <button disabled={!body.trim() || busy} type="submit">
                {t('确定', 'Confirm')}
              </button>
            </footer>
          </form>
        )
      )}
      {error && <p role="alert">{error}</p>}
      {(done || !preview) && <button onClick={close}>{t('关闭', 'Close')}</button>}
    </dialog>
  )
}
