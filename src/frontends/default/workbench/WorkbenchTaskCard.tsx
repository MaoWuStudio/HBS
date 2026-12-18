// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronRight, Square, Trash2 } from 'lucide-react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import type { RuntimeTaskCenterModel } from '@/features/runtime/runtimeTaskCenterPresentation'
import type { RuntimeTaskCenterStatus, RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const STATUS_TEXT: Record<RuntimeTaskCenterStatus, string> = {
  running: '运行中', backgrounded: '后台运行中', completed: '已完成', failed: '失败',
  blocked: '受阻', cancelled: '已中断', timed_out: '已超时', orphaned_unconfirmed: '结果未确认',
}

function durationLabel(task: RuntimeTaskCenterTask, now: number) {
  if (task.status === 'orphaned_unconfirmed') return '—'
  const started = Date.parse(task.createdAt ?? '')
  const ended = task.section === 'active' ? now : Date.parse(task.updatedAt ?? '')
  const duration = task.section !== 'active' && task.durationMs !== undefined ? task.durationMs
    : Number.isFinite(started) && Number.isFinite(ended) && (task.section === 'active' || ended > started) ? ended - started : task.durationMs
  if (duration === undefined || !Number.isFinite(duration)) return '—'
  const seconds = Math.max(0, Math.floor(duration / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** One summary/details card; the existing runtime model owns facts and paged output. */
export function WorkbenchTaskCard({ task, model, now, visible, open, onToggleDetails }: {
  task: RuntimeTaskCenterTask
  model: RuntimeTaskCenterModel
  now: number
  visible: boolean
  open: boolean
  onToggleDetails: () => void
}) {
  const uiText = usePrototypeText()
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [copyNotice, setCopyNotice] = useState('')
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState('')
  const outputElement = useRef<HTMLDivElement>(null)
  const detailsId = useId()
  const output = model.outputStateByTaskKey?.[task.key]
  const latest = useRef({ task, model, output })
  latest.current = { task, model, output }
  const requestedPage = useRef<typeof output>(undefined)
  const atOutputEnd = () => {
    const element = outputElement.current
    return Boolean(element && element.clientHeight > 0 && element.scrollHeight - element.scrollTop - element.clientHeight < 24)
  }
  const loadMoreAtEnd = () => {
    if (!visible || !open || document.hidden || !output?.hasMore || output.previewOnly || output.status !== 'ready' || requestedPage.current === output || !atOutputEnd()) return
    requestedPage.current = output
    model.onLoadMore(task)
  }
  useEffect(() => {
    if (!open || !visible || !task.canReadOutput) return
    const current = latest.current
    current.model.onToggleTask(current.task)
    // Reopening, or moving a running card into history, also reads its final tail.
    if (current.output?.status === 'ready' && !current.output.previewOnly) {
      requestedPage.current = current.output
      current.model.onLoadMore(current.task)
    }
  }, [open, visible, task.key, task.status, task.canReadOutput])
  useEffect(() => {
    const element = outputElement.current
    if (!open || !visible || !element) return
    const fill = () => {
      const current = latest.current
      if (!document.hidden && current.output?.status === 'ready' && current.output.hasMore && !current.output.previewOnly && requestedPage.current !== current.output && atOutputEnd()) {
        requestedPage.current = current.output
        current.model.onLoadMore(current.task)
      }
    }
    fill()
    const observer = new ResizeObserver(fill)
    observer.observe(element)
    return () => observer.disconnect()
  }, [open, visible, output])
  useEffect(() => {
    if (!open || !visible || !task.canReadOutput || task.section !== 'active') return
    const timer = window.setInterval(() => {
      const current = latest.current
      if (!document.hidden && current.output?.status === 'ready' && !current.output.previewOnly && !current.output.hasMore && atOutputEnd()) current.model.onLoadMore(current.task)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, visible, task.canReadOutput, task.section])
  const displayTask = task.historicalResult ? { ...task, ...task.historicalResult } : task
  const failed = displayTask.status === 'failed' || displayTask.status === 'timed_out'
  const status = uiText(STATUS_TEXT[displayTask.status])
  const name = task.displayLabel === 'Command' ? uiText('命令任务') : task.displayLabel
  const diagnostics = [task.historicalResult?.message, task.historicalResult?.reasonCode, task.message, task.reasonCode, task.historyError].filter(Boolean).join('\n')
  const outputCopy = useCopyFeedback(output?.content ?? '')
  const diagnosticsCopy = useCopyFeedback(diagnostics)
  const copy = async (value: string, confirm: ReturnType<typeof useCopyFeedback>['copy']) => {
    setCopyNotice('')
    try { await confirm(() => navigator.clipboard.writeText(value)) }
    catch { setCopyNotice('复制失败，请选择文字后复制。') }
  }
  const remove = async () => {
    if (removing || model.busy || !model.onRemove) return
    setRemoving(true); setRemoveError('')
    try { await model.onRemove(task) } catch (error) { setRemoveError(error instanceof Error ? error.message : uiText('未能移除历史记录，请重试。')) }
    finally { setRemoving(false) }
  }
  const summary = task.historicalResult ? '上次保存的运行结果。'
    : task.status === 'orphaned_unconfirmed' ? '没有收到可信的结束回执，无法确认这条命令的结果。'
    : task.status === 'blocked' ? '命令受阻，具体原因见诊断详情。'
      : task.status === 'timed_out' ? '命令已超时。'
        : task.status === 'failed' ? '命令执行失败，详情见输出与诊断。' : ''

  return <article className="hbs-task-card" data-task-key={task.key} data-open={open} onClick={onToggleDetails}>
    <div className="hbs-task-card-head" onClick={(event) => event.stopPropagation()}>
      <button type="button" className="hbs-task-summary" title={name} aria-expanded={open} aria-controls={detailsId}
        aria-label={uiText(open ? '收起任务 · {{name}}' : '展开任务 · {{name}}', { name })} onClick={onToggleDetails}>
        <ChevronRight size={12} className="hbs-task-chevron" style={{ transform: open ? 'rotate(90deg)' : undefined }} aria-hidden="true" />
        <span className="hbs-task-summary-text">
          <span className="hbs-task-name">{name}</span>
          <span className="hbs-task-meta">{uiText('命令')} · {durationLabel(displayTask, now)} · <span className={failed ? 'hbs-task-failure' : undefined}>{status}</span>{task.historicalResult && <> · {uiText('上次记录')}</>}</span>
        </span>
      </button>
      {task.canCancel && <button type="button" className="hbs-task-icon" data-hbs-tooltip={uiText('中断 {{name}}', { name })}
        aria-label={uiText('中断 {{name}}', { name })} disabled={model.actionKey === task.key} onClick={() => model.onCancel(task)}>
        <Square size={12} aria-hidden="true" />
      </button>}
      {task.canRemoveHistory && model.onRemove && <button type="button" className="hbs-task-icon" data-hbs-tooltip={uiText('移除记录，保留日志，不会终止进程。')}
        aria-label={uiText('移除记录 · {{name}}', { name })} disabled={removing || model.busy} onClick={() => void remove()}><Trash2 size={12} aria-hidden="true" /></button>}
    </div>
    {removeError && <p role="alert" className="hbs-task-failure hbs-task-action-error">{removeError}</p>}
    {open && <div id={detailsId} className="hbs-task-details" onClick={(event) => event.stopPropagation()}>
      {summary && <p className="hbs-task-description">{uiText(summary)}</p>}
      {task.historyError && <p className="hbs-task-output-note">{uiText('历史展示信息暂不可用，当前运行结果未受影响。')}</p>}
      {(task.canReadOutput || typeof displayTask.exitCode === 'number') && <div className="hbs-task-output-head">
        <span>{uiText(output?.previewOnly ? '输出预览' : '输出')}</span>
        <span className="hbs-task-output-actions">
          {displayTask.status !== 'orphaned_unconfirmed' && typeof displayTask.exitCode === 'number' && <span className={`hbs-task-exit${failed ? ' hbs-task-failure' : ''}`}>
            {displayTask.status === 'completed' && displayTask.exitCode === 0 && <span aria-hidden="true">✓ </span>}{uiText('退出码 {{code}}', { code: displayTask.exitCode })}
          </span>}
          {task.canReadOutput && <button type="button" className="hbs-task-text-action" data-hbs-tooltip={uiText(outputCopy.copied ? '已复制' : '复制已读取的输出')} aria-label={outputCopy.copied ? uiText('已复制') : uiText('复制输出 · {{name}}', { name })} data-copied={outputCopy.copied ? '' : undefined}
            disabled={!output?.content} onClick={() => void copy(output?.content ?? '', outputCopy.copy)}>{outputCopy.copied && <Check size={12} aria-hidden="true" />}{uiText(outputCopy.copied ? '已复制' : '复制')}</button>}
        </span>
      </div>}
      {task.canReadOutput && <>
        <div ref={outputElement} className="hbs-task-output" data-workbench-scroll role="region" tabIndex={0} aria-label={uiText('输出 · {{name}}', { name })}
          aria-busy={output?.status === 'loading'} onScroll={loadMoreAtEnd}>
          {output?.content || (output?.status === 'ready'
            ? uiText(displayTask.status === 'running' || displayTask.status === 'backgrounded' ? '等待命令输出…' : '暂无输出')
            : '')}
        </div>
        {output?.status === 'loading' && <p role="status" className="hbs-task-output-note">{uiText('正在读取输出…')}</p>}
        {output?.status === 'error' && <button type="button" className="hbs-task-output-action hbs-task-failure" onClick={() => model.onToggleTask(task)}>{uiText('读取输出失败 · 重试')}</button>}
        {output?.hasMore && !output.previewOnly && output.status === 'ready' && <p className="hbs-task-output-note">{uiText('向下滚动继续读取输出')}</p>}
        {output?.previewOnly ? <p className="hbs-task-output-note">{uiText('仅有历史输出预览，无法继续读取。')}</p>
          : output?.truncated && <p className="hbs-task-output-note">{uiText('当前显示的输出已截断，复制仅包含这里保留的内容。')}</p>}
      </>}
      {diagnostics && <div className="hbs-task-diagnostics">
        <button type="button" className="hbs-task-diagnostics-toggle" aria-expanded={diagnosticsOpen} onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}>
          <ChevronRight size={12} className="hbs-task-chevron" style={{ transform: diagnosticsOpen ? 'rotate(90deg)' : undefined }} aria-hidden="true" />{uiText('诊断详情')}
        </button>
        {diagnosticsOpen && <>
          <div className="hbs-task-output-head"><span>{uiText('原始信息')}</span><button type="button" className="hbs-task-text-action" data-hbs-tooltip={uiText(diagnosticsCopy.copied ? '已复制' : '复制诊断')} data-copied={diagnosticsCopy.copied ? '' : undefined} onClick={() => void copy(diagnostics, diagnosticsCopy.copy)}>{diagnosticsCopy.copied && <Check size={12} aria-hidden="true" />}{uiText(diagnosticsCopy.copied ? '已复制' : '复制诊断')}</button></div>
          <pre className="hbs-task-output" data-workbench-scroll>{diagnostics}</pre>
        </>}
      </div>}
      {copyNotice && <p className="hbs-task-output-note" role="status">{uiText(copyNotice)}</p>}
    </div>}
  </article>
}
