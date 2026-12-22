// SPDX-License-Identifier: MPL-2.0
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { AppShutdownSnapshot } from '@shared/app/appShutdown'
import { ActionMenu } from '@/components/ui/ActionMenu'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import type { UseAppUpdatesResult } from './useAppUpdates'
import './AppShutdownDialog.css'

function taskSummary(snapshot: AppShutdownSnapshot, immediate: boolean, text: PrototypeText) {
  const { intent, taskCount: count, approvals } = snapshot
  if (!count) return intent === 'update' ? text('安装完成后将重新启动。') : ''
  if (immediate && count === 1) return intent === 'update' ? text('立即更新会中断 1 项任务。') : text('立即退出会中断 1 项任务。')
  if (immediate) return intent === 'update'
    ? text('立即更新会中断 {{count}} 项任务。', { count })
    : text('立即退出会中断 {{count}} 项任务。', { count })
  return approvals
    ? text('{{count}} 项任务未结束，{{approvals}} 项等你审批。', { count, approvals })
    : text('{{count}} 项任务正在运行。', { count })
}

export function AppShutdownDialog({ updates }: { updates: UseAppUpdatesResult }) {
  const snapshot = updates.shutdown
  if (!snapshot || snapshot.phase === 'idle' || snapshot.phase === 'waiting') return null
  return <ShutdownDecision snapshot={snapshot} updates={updates} />
}

function ShutdownDecision({ snapshot, updates }: { snapshot: AppShutdownSnapshot; updates: UseAppUpdatesResult }) {
  const text = usePrototypeText()
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<HTMLButtonElement | null>(null)
  // Immediate consent only covers the currently displayed set of tasks.
  const [immediateRevision, setImmediateRevision] = useState<number>()
  const { phase, intent, revision, taskCount, draftFailed, updateReady } = snapshot
  const update = intent === 'update'
  const checking = phase === 'checking'
  const downloading = updates.state?.status === 'downloading'
  const version = updates.state?.availableVersion
  const busy = phase === 'saving' || phase === 'preparing'
  const failed = phase === 'failed'
  const split = phase === 'confirm' && taskCount > 0
  const now = !taskCount || immediateRevision === revision
  const { actOnShutdown, shutdownError } = updates
  const dismiss = () => actOnShutdown('cancel')
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: dismiss, initialFocus: cancel, canDismiss: () => !busy })
  useLayoutEffect(() => {
    setMenu(null)
    if (!busy) cancel.current?.focus({ preventScroll: true })
  }, [revision, busy])

  const nowText = update ? text('立即更新') : text('立即退出')
  const laterText = update ? text('任务完成后更新') : text('任务完成后退出')
  const chooseText = update ? text('选择更新时间') : text('选择退出时间')
  const title = phase === 'saving' ? text('正在保存草稿')
    : phase === 'preparing' ? (update ? text('正在准备重启') : text('正在准备退出'))
      : checking ? (updates.state?.preparing ? text('正在准备更新…') : downloading ? text('正在下载更新') : text('正在连接发布源检查新版本…'))
        : failed ? (update ? text('更新已暂停') : text('退出已暂停'))
          : update ? text('更新并重启鸿宝书？') : text('退出鸿宝书？')

  return <dialog ref={dialog} className="hbs-shutdown" aria-labelledby={id} aria-describedby={id + '-message'}
    onKeyDown={event => event.stopPropagation()}>
    <div aria-live="polite">
      <h2 id={id}>{title}</h2>
      <div className="hbs-shutdown-message" id={id + '-message'}>
        {phase === 'confirm' && <span data-caution={split && now || undefined}>{taskSummary(snapshot, now, text)}</span>}
        {phase === 'confirm' && updateReady && version && <div>{text('{{version}} 已就绪', { version })}</div>}
        {checking && downloading && !updates.state?.preparing && version && <span>{text('正在下载 {{version}} · {{percent}}%', {
          version, percent: String(updates.state?.progress?.percent ?? 0),
        })}</span>}
        {failed && <span className="hbs-shutdown-error">{snapshot.error || (draftFailed ? text('草稿未能保存') : text('操作未完成'))}</span>}
        {failed && draftFailed && taskCount > 0 && <span data-caution>{taskSummary(snapshot, true, text)}</span>}
        {phase === 'confirm' && !update && updateReady && <span> {text('退出前会复查版本，仅安装仍为最新的更新包，不自动重启。')}</span>}
        {shutdownError && <span role="alert" className="hbs-shutdown-error">{shutdownError}</span>}
      </div>
    </div>
    {busy ? <div className="hbs-shutdown-busy" role="progressbar" aria-label={title} /> :
      <div className="hbs-shutdown-actions">
        {failed && draftFailed && !update &&
          <button type="button" className="hbs-shutdown-discard" onClick={() => actOnShutdown('discard')}>
            {text('放弃未保存的输入并退出')}
          </button>}
        <button ref={cancel} type="button" className="hbs-shutdown-cancel" onClick={dismiss}>
          {failed ? text('返回应用') : text('取消')}
        </button>
        {checking && !update && <button type="button" onClick={() => actOnShutdown('now')}>{text('跳过更新并退出')}</button>}
        {!checking && !(failed && update && !updateReady) && <div className="hbs-shutdown-split">
          <button type="button" onClick={() => actOnShutdown(failed ? 'retry' : now ? 'now' : 'after-tasks')}>
            {failed ? (draftFailed ? text('重试保存') : text('重试')) : now ? nowText : laterText}
          </button>
          {split && <button type="button" className="hbs-shutdown-choose" aria-label={chooseText}
            aria-haspopup="menu" aria-expanded={!!menu} aria-controls={menu ? id + '-timing' : undefined}
            onClick={event => setMenu(menu ? null : event.currentTarget)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
              event.preventDefault()
              setMenu(event.currentTarget)
            }}>
            <ChevronDown size={16} strokeWidth={1.7} aria-hidden="true" />
          </button>}
        </div>}
      </div>}
    {split && menu && <ActionMenu id={id + '-timing'} name={chooseText} screenLabel="shutdown-timing"
      anchor={menu} align="end" onDismiss={() => setMenu(null)} items={[
        { label: laterText, selection: 'single', checked: !now, click: () => setImmediateRevision(undefined) },
        { label: nowText, selection: 'single', checked: now, click: () => setImmediateRevision(revision) },
      ]} />}
  </dialog>
}
