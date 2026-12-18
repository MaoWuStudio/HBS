// SPDX-License-Identifier: MPL-2.0
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Crosshair, Repeat, Scissors, X } from 'lucide-react'
import { artifactFileContext, mediaTime, type DeliveryIdentity } from '@/features/chat/attachments/deliveryPlayback'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { useI18n } from '@/i18n/I18nProvider'
import type { WorkspaceMediaEdit } from '@shared/workspace/mediaEdit'
import { MediaTimeline } from '@/features/chat/attachments/MediaTimeline'
import { ActivityPreview } from '@/features/chat/activity/ActivityPreview'
import './MediaEditDialog.css'

function parseTime(text: string) {
  const parts = text.trim().replace(',', '.').split(':')
  if (parts.length > 3 || !parts.every((part, index) => {
    const seconds = index === parts.length - 1
    return (seconds ? /^\d+(?:\.\d+)?$/u : /^\d+$/u).test(part) && (index === 0 || Number(part) < 60)
  })) return NaN
  return parts.reduce((sum, part) => sum * 60 + Number(part), 0)
}

export function MediaEditDialog({ identity, url, video, clip, duration, close, open, operationContext }: {
  operationContext?: import('@shared/workspace/workspaceFiles').WorkspaceFileOperationContext | null
  identity: DeliveryIdentity; url: string; video: boolean; clip?: { startSec: number; endSec: number }
  duration: number; close: () => void; open: (relativePath: string) => void
}) {
  const { locale, runtimeLocale } = useI18n()
  const t = (zh: string, en: string) => (runtimeLocale ?? locale).startsWith('zh') ? zh : en
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef<string | null>(null)
  const cancel = () => {
    if (request.current) void window.workbench.cancelWorkspaceMediaEdit(request.current).catch(() => {})
  }
  const [action, setAction] = useState<WorkspaceMediaEdit['action']>('trim')
  const [value, setValue] = useState(1)
  const [start, setStart] = useState(clip?.startSec ?? 0)
  const [end, setEnd] = useState(clip?.endSec ?? duration)
  const [draft, setDraft] = useState<{ edge: 'start' | 'end'; text: string }>()
  const [repeat, setRepeat] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{path: string; url: string; video: boolean}>()
  const [compare, setCompare] = useState(false)
  const [media, setMedia] = useState<HTMLMediaElement | null>(null)
  const current = compare ? result : undefined
  const actions = {
    trim: t('保留选段','Keep selection'), remove: t('删除选段','Remove selection'),
    gain: t('调整音量','Volume'), fade: t('淡入淡出','Fade in and out'), speed: t('调整速度','Speed'),
    rotate: t('旋转画面','Rotate'), crop: t('居中裁剪','Center crop'), extract: t('提取音频','Extract audio'),
  }
  const choices: Partial<Record<typeof action, [number, string][]>> = {
    gain: [[0,t('静音','Mute')], [.25,'25%'], [.5,'50%'], [.75,'75%'], [1.25,'125%'], [1.5,'150%'], [2,'200%']],
    speed: [[.5,'0.5×'],[.75,'0.75×'],[1.25,'1.25×'],[1.5,'1.5×'],[2,'2×']],
    rotate: [[90,'90°'],[180,'180°'],[270,'270°']],
    crop: [[1,'1∶1'],[16/9,'16∶9'],[9/16,'9∶16'],[4/3,'4∶3']],
    fade: [[.1,'0.1 s'],[.25,'0.25 s'],[.5,'0.5 s'],[1,'1 s'],[2,'2 s']],
  }
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: busy ? cancel : close })
  useEffect(() => () => cancel(), [])
  useEffect(() => {
    if (!media) return
    const position = () => { media.currentTime = current ? 0 : start }
    if (media.readyState) position()
    else media.addEventListener('loadedmetadata', position)
    return () => { media.pause(); media.removeEventListener('loadedmetadata', position) }
  }, [current, media, start])
  const invalidate = () => { setCompare(false); setError('') }
  const valueAt = (edge: 'start' | 'end') => edge === 'start' ? start : end
  const setEdge = (edge: 'start' | 'end', seconds: number) => {
    invalidate()
    setDraft(undefined)
    if (edge === 'start') setStart(seconds)
    else setEnd(seconds)
    if (media && !current) {
      media.pause()
      media.currentTime = seconds
    }
  }
  const typed = draft && parseTime(draft.text)
  const invalidTime = draft && (typed === undefined || !Number.isFinite(typed) || typed < 0 || typed > duration ||
    (draft.edge === 'start' ? typed >= end : typed <= start))
  const commitTime = () => {
    if (!draft || typed === undefined || invalidTime) return
    setEdge(draft.edge, typed)
  }
  const submit = async () => {
    if (!identity.source || request.current || busy || invalid || invalidTime) return
    const { workspacePath, relativePath } = identity.source
    const context = operationContext ?? artifactFileContext(identity.source, identity.sessionId ?? undefined)
    request.current = crypto.randomUUID()
    setBusy(true)
    setError('')
    media?.pause()
    try {
      const saved = await window.workbench.editWorkspaceMediaCopy(workspacePath, relativePath, {
        action, startSec: start, endSec: end, revision: identity.revision, ...(choices[action] ? { value } : {}),
      }, request.current, context)
      if (!saved.ok || !saved.outputRelativePath) throw new Error(saved.message || 'media_edit_failed')
      const path = saved.outputRelativePath
      const file = await window.workbench.readWorkspaceFile(workspacePath, path, context)
      const preview = resolveInlinePreviewSource(file)
      if (!preview) throw new Error(t('副本已保存，无法预览','Saved, preview unavailable') + ' · ' + path)
      setResult({ path, url: preview, video: file.kind === 'video' })
      setCompare(true)
    } catch (failure) {
      const message = String(failure)
      setError(message.includes('media_edit_cancelled') ? t('已取消导出','Export cancelled')
        : message.includes('media_version_changed') ? t('原文件已变化，请重新打开。','Source changed. Reopen it.')
        : message.includes('media_audio_required') ? t('此素材没有可用音轨。','No audio track available.')
          : message.includes('ffmpeg_unavailable') || message.includes('media_duration_unavailable') ? t('无法读取时长，请检查 FFmpeg 和 ffprobe。','Check FFmpeg, ffprobe and the source duration.') : message)
    } finally { request.current = null; setBusy(false) }
  }
  const props = {
    src: current?.url ?? url, controls: true, ref: setMedia,
    onTimeUpdate: () => {
      if (media && !current && media.currentTime >= end && !media.paused) {
        if (repeat && end > start) media.currentTime = start
        else { media.pause(); media.currentTime = end }
      }
    },
    onEnded: () => {
      if (!media || current || !repeat || end <= start) return
      media.currentTime = start
      void media.play().catch(() => setError(t('播放未开始，请再试一次','Playback failed. Try again.')))
    },
    onPlay: () => { if (media && !current && (media.currentTime < start || media.currentTime >= end)) media.currentTime = start },
  }
  const output = !video || action === 'extract' ? 'WAV' : 'MP4'
  const invalid = end <= start || (action === 'remove' && start === 0 && end === duration) || (action === 'fade' && value > (end-start)/2)
  return createPortal(<dialog className="hbs-edit-copy" aria-label={t('编辑副本','Edit a copy')} ref={dialog}>
    <header><Scissors size={16} /><strong>{t('编辑副本','Edit a copy')}</strong>
      <button type="button" disabled={busy} aria-label={t('关闭','Close')} onClick={close}><X size={16} /></button>
    </header>
    <ActivityPreview label={actions[action]} phase={busy ? 'running' : error ? 'failed' : 'ready'}>
      {(current?.video ?? video) ? <video {...props} playsInline /> : <audio {...props} />}
      {busy && <div role="status">{t('正在导出','Exporting')} {output}…
        <button type="button" onClick={cancel}>{t('取消','Cancel')}</button></div>}
    </ActivityPreview>
    {!current && !busy && <MediaTimeline media={media} video={video} url={url} selection={{ startSec: start, endSec: end }} />}
    {result && <div className="hbs-edit-result">
      <button type="button" disabled={busy} aria-pressed={!compare} onClick={() => setCompare(false)}>{t('原件','Original')}</button>
      <button type="button" disabled={busy} aria-pressed={compare} onClick={() => setCompare(true)}>{t('最近导出','Last export')}</button>
      <button type="button" disabled={busy} title={result.path} onClick={() => { open(result.path); close() }}>{result.path} ↗</button>
    </div>}
    <fieldset disabled={busy}>
      {(['start', 'end'] as const).map(edge => {
        const first = edge === 'start'
        const label = first ? t('起点','Start') : t('终点','End')
        const atPlayhead = first ? t('将当前位置设为起点','Set start at playhead') : t('将当前位置设为终点','Set end at playhead')
        return <div key={edge} className="hbs-edit-bound">
          <span>{label}</span>
          <input type="text" aria-label={first ? t('起点时间','Start time') : t('终点时间','End time')}
            aria-invalid={draft?.edge === edge && !!invalidTime} title={t('秒或 时:分:秒.毫秒','Seconds or hh:mm:ss.sss')}
            value={draft?.edge === edge ? draft.text : mediaTime(valueAt(edge), true)}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setDraft({ edge, text: e.target.value })}
            onBlur={commitTime}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); commitTime() }
              if (e.key === 'Escape' && draft) { e.preventDefault(); e.stopPropagation(); setDraft(undefined) }
            }} />
          <input type="range" min="0" max={duration} step="any" value={valueAt(edge)} aria-label={label}
            aria-valuetext={mediaTime(valueAt(edge),true)}
            onChange={e => setEdge(edge, first ? Math.min(end,e.target.valueAsNumber) : Math.max(start,e.target.valueAsNumber))} />
          <button type="button" data-hbs-tooltip={atPlayhead} aria-label={atPlayhead} disabled={!!current || !media}
            onClick={() => { if (media) setEdge(edge, first ? Math.min(end,media.currentTime) : Math.max(start,media.currentTime)) }}>
            <Crosshair size={15} />
          </button>
        </div>
      })}
      <div>
        <button type="button" className="hbs-edit-repeat" aria-label={t('循环选段','Loop selection')} data-hbs-tooltip={t('循环选段','Loop selection')}
          aria-pressed={repeat} disabled={!!current} onClick={() => setRepeat(!repeat)}><Repeat size={16} /></button>
        <ThemedSelect aria-label={t('操作','Action')} value={action} onChange={e => {
          const selected = e.target.value as typeof action
          invalidate(); setAction(selected); setValue(choices[selected]?.[0][0] ?? 1)
        }}>{Object.entries(actions).filter(([id]) => video || !['rotate','crop','extract'].includes(id)).map(([id,label]) => <option key={id} value={id}>{label}</option>)}</ThemedSelect>
        {choices[action] && <ThemedSelect aria-label={actions[action]} value={value} onChange={e => { invalidate(); setValue(+e.target.value) }}>
          {choices[action].map(([n,label]) => <option key={n} value={n}>{label}</option>)}
        </ThemedSelect>}
        <button type="button" className="hbs-edit-export" disabled={invalid || invalidTime} onClick={() => void submit()}>{t('导出','Export')} {output}</button>
      </div>
      <small>{invalidTime ? t('请输入有效的秒数或时分秒，并保持起点早于终点。','Enter seconds or a timecode. Start must precede end.') : invalid ? t('请调整选段长度或淡入淡出时长。','Adjust selection or fade duration.')
        : action === 'remove' ? t('保留选段以外的内容，另存到原文件夹。','Save everything outside the selection in the original folder.')
          : t('仅导出选段，保留原件。使用首个画面和音轨。','Export selection only. Uses first video and audio tracks. Original retained.')}</small>
      {error && <div role="alert">{error}</div>}
    </fieldset>
  </dialog>, document.body)
}
