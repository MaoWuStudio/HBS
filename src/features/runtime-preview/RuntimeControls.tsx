// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState } from 'react'
import { BookmarkPlus, Camera, ChevronDown, ChevronUp, Circle, Info, Maximize2, Pause, Play, RotateCcw, Repeat2, StepForward, X } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { ActivityPreview } from '@/features/chat/activity/ActivityPreview'
import { FrameReview, type FrozenFrame } from '@/features/chat/attachments/FrameReview'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { readRuntimeFrame, type RuntimeCommand } from '@shared/gen-ui/runtimePreview'
import { useRuntimeEntries, useViewRuntime, type RuntimeEntry } from './runtimeRegistry'
import './RuntimeControls.css'

function Controls({ entry }: { entry: RuntimeEntry }) {
  const { locale, runtimeLocale } = useI18n()
  const t = (zh: string, en: string) => (runtimeLocale ?? locale).startsWith('zh') ? zh : en
  const { state, scope, sessionId } = entry
  const [seconds, setSeconds] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [frozen, setFrozen] = useState<FrozenFrame>()
  const [recording, setRecording] = useState(entry.tape.recording)
  const [steps, setSteps] = useState<RuntimeCommand[]>(entry.tape.steps)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => { pending.current?.abort() }, [])
  const target = { sessionId, scope: scope ?? 'main' as const }
  const title = entry.owner === 'plugin' ? entry.label + ' · ' + state.title : entry.label + ' · v' + entry.revision
  const supports = (action: RuntimeCommand['action']) => state.actions.includes(action)
  const capture = (value: unknown) => {
    const frame = readRuntimeFrame(value)
    const facts = 'state' in frame ? JSON.stringify(frame.state) : undefined
    const checkpoint = 'checkpoint' in frame && frame.checkpoint ? 'checkpoint=' + frame.checkpoint : undefined
    setFrozen({ url: frame.image, caption: title, target, quote: {
      scope: 'selection', sourceRole: 'assistant', sourceLabel: title, sourceMessageId: entry.messageId,
      text: [title, checkpoint, facts].filter(Boolean).join(' · '),
    } })
  }
  const run = async (commands: RuntimeCommand[], replay = false) => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setError('')
    try {
      for (const command of commands) {
        const result = await entry.run(command, controller.signal)
        controller.signal.throwIfAborted()
        if (command.action === 'inspect') setInfo(JSON.stringify(result, null, 2))
        else if (command.action === 'frame') capture(result)
        else {
          setInfo('')
          if (entry.tape.recording && !replay && command.action !== 'cancel' && command.action !== 'checkpoint') {
            entry.tape.steps = [...entry.tape.steps, command]
            setSteps(entry.tape.steps)
          }
        }
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(String(failure))
    } finally {
      pending.current = null
      setBusy(false)
    }
  }
  const invoke = (action: RuntimeCommand['action'], args: RuntimeCommand['args'] = {}) => void run([{ action, args }])
  const button = (text: string, Icon: typeof Pause, click: () => void, pressed?: boolean) =>
    <button type="button" data-hbs-tooltip={text} aria-label={text} onClick={click} disabled={busy} aria-pressed={pressed}><Icon size={15} /></button>
  const paused = state.phase === 'paused'
  const inline = entry.owner === 'gen-ui'
  return <div className="hbs-runtime-controls" data-inline={inline} data-pinned={!!(info || error || recording || busy)}>
    <div className="hbs-runtime-buttons">
      {!paused && supports('pause') ? button(t('暂停运行','Pause runtime'), Pause, () => invoke('pause'))
        : supports('resume') && button(t('继续运行','Resume runtime'), Play, () => invoke('resume'))}
      {supports('step') && button(t('前进一步','Step forward'),StepForward,() => invoke('step', { frames: 1 }))}
      {supports('reset') && button(t('重新开始','Restart'), RotateCcw, () => invoke('reset'))}
      {(inline || entry.allowDraft) && (supports('frame') || state.preview) && button(t('冻结画面并批注','Freeze and annotate'), Camera,
        () => supports('frame') ? invoke('frame') : state.preview && capture(state.preview))}
      {supports('inspect') && button(t('运行状态','Inspect state'), Info, () => info ? setInfo('') : invoke('inspect'), !!info)}
      {!!state.scenes?.length && supports('loadScene') && <ThemedSelect disabled={busy} aria-label={t('测试场景','Test scene')} value="" onChange={e => invoke('loadScene',{ name: e.target.value })}>
        <option value="" disabled>{t('场景','Scene')}</option>
        {state.scenes.map(name => <option key={name}>{name}</option>)}
      </ThemedSelect>}
      {supports('checkpoint') && button(t('保存检查点','Save checkpoint'), BookmarkPlus, () => invoke('checkpoint', { name: new Date().toISOString() }))}
      {!!state.checkpoints?.length && supports('restore') && <ThemedSelect disabled={busy} aria-label={t('恢复检查点','Restore checkpoint')} value="" onChange={e => invoke('restore',{ name: e.target.value })}>
        <option value="" disabled>{t('恢复','Restore')}</option>
        {state.checkpoints.map(name => <option key={name}>{name}</option>)}
      </ThemedSelect>}
      {supports('seek') && <input type="number" min={0} step="any" value={seconds} aria-label={t('跳转到秒','Seek to seconds')}
        placeholder={t('秒','sec')} title={t('输入秒数并按回车跳转','Enter a time in seconds and press Enter')} disabled={busy}
        onChange={e => setSeconds(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && e.currentTarget.validity.valid && seconds) {
            e.preventDefault()
            invoke('seek', { seconds: e.currentTarget.valueAsNumber })
          }
        }} />}
      {supports('speed') && <ThemedSelect aria-label={t('调整运行速度','Speed')} value="" disabled={busy} onChange={e => invoke('speed',{ rate: +e.target.value })}>
        <option value="" disabled>{t('倍速','Rate')}</option>
        {[.25,.5,1,1.5,2].map(n => <option key={n} value={n}>{n}×</option>)}
      </ThemedSelect>}
      {inline && (supports('step') || supports('loadScene') || supports('restore')) && button(
        recording ? t('结束记录','Stop recording') : t('记录工具栏操作','Record toolbar actions'), Circle, () => {
          if (!recording) { entry.tape.steps = []; setSteps(entry.tape.steps) }
          entry.tape.recording = !recording
          setRecording(!recording)
        },recording)}
      {!recording && !!steps.length && button(t('重放已记录操作','Replay actions') + ' (' + steps.length + ')', Repeat2, () => void run(steps,true))}
      {inline && <button type="button" aria-label={t('切换全屏','Toggle full screen')} data-hbs-tooltip={t('切换全屏','Toggle full screen')}
        onClick={e => {
          const view = e.currentTarget.closest<HTMLElement>('.hbs-gen-ui-card,.hbs-gen-ui-workbench-view')
          const change = document.fullscreenElement ? document.exitFullscreen() : view?.requestFullscreen?.()
          void change?.catch(err => setError(String(err)))
        }}><Maximize2 size={15} /></button>}
      {supports('cancel') && button(t('取消任务','Cancel task'), X, () => invoke('cancel'))}
      {busy && <button type="button" onClick={() => pending.current?.abort()}>{t('停止等待','Stop waiting')}</button>}
    </div>
    {(info || error) && <div className="hbs-runtime-detail">
      <pre role={error ? 'alert' : 'status'}>{error || info}</pre>
      {!error && (inline || entry.allowDraft) && <button type="button" onClick={() => insertComposerReference({ kind: 'quote', quote: {
        sourceRole: 'assistant', scope: 'selection', sourceLabel: title, sourceMessageId: entry.messageId, text: title + '\n' + info,
      } }, target)}>{t('引用状态','Quote state')}</button>}
      <button type="button" onClick={() => { setInfo(''); setError('') }}>{t('关闭','Close')}</button>
    </div>}
    {frozen && <FrameReview frame={frozen} close={() => setFrozen(undefined)} />}
  </div>
}

export function RuntimeControls({ runtimeKey, scope }: { runtimeKey: string; scope?: 'main' | 'side' }) {
  const entry = useViewRuntime(runtimeKey)
  return entry ? <Controls entry={{ ...entry, scope }} key={entry.id} /> : null
}

function RuntimeCard({ entry }: { entry: RuntimeEntry }) {
  const [override, setOverride] = useState<boolean>()
  const { state } = entry
  const compact = override ?? (state.phase === 'settled')
  const title = entry.label + ' · ' + state.title
  return <div className="hbs-runtime-card">
    <ActivityPreview label={title} phase={state.phase} compact={compact}
      header={<button type="button" className="hbs-runtime-heading" aria-expanded={!compact} title={title} onClick={() => setOverride(!compact)}>
        {compact && state.preview && <img src={state.preview} alt="" />}
        <strong>{title}</strong>
        {state.progress !== undefined && <span>{Math.round(state.progress * 100)}%</span>}
        {compact ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
      </button>}>
      {state.preview && <img className="hbs-runtime-image" src={state.preview} alt={title} />}
      {state.detail && <div role={state.phase === 'failed' ? 'alert' : 'status'}>{state.detail}</div>}
      {state.phase !== 'settled' && <Controls entry={entry} />}
    </ActivityPreview>
  </div>
}

export function PluginRuntimeActivities({ sessionId, scope }: { sessionId: string | null; scope: 'main' | 'side' }) {
  const entries = useRuntimeEntries()
  return <>{entries.filter(entry => entry.owner === 'plugin' && entry.sessionId === sessionId && entry.scope === scope)
    .map(entry => <RuntimeCard entry={entry} key={entry.id} />)}</>
}
