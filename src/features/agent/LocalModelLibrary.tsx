// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { FolderInput, Info, RefreshCw } from 'lucide-react'
import type { LibraryAction, ModelLibrary, ModelSchedule } from '@shared/contracts/localRuntime'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { runtimeError } from './LocalRuntimeDialogs'

const call = (request: LibraryAction) => window.workbench.localRuntime({ action: 'library', ...request })

export function LocalModelLibrary() {
  const text = usePrototypeText()
  const [library, setLibrary] = useState<ModelLibrary>()
  const [schedule, setSchedule] = useState<ModelSchedule>()
  const [budget, setBudget] = useState('')
  const [pending, setPending] = useState<LibraryAction['op']>()
  const [error, setError] = useState('')
  const confirm = useScopedConfirmation(library)
  const run = async (request: LibraryAction) => {
    if (pending) return
    setPending(request.op)
    setError('')
    try {
      const result = await call(request)
      if (result.library) setLibrary(result.library)
      if (result.schedule) {
        setSchedule(result.schedule)
        if (request.op === 'inspect' || request.op === 'setBudget') setBudget(String(result.schedule.budgetMiB))
      }
      if (request.op === 'uninstall' || request.op === 'migrate') await refreshAvailableModels(false)
    } catch (failure) { setError(runtimeError(failure, text)) }
    finally { setPending(undefined) }
  }
  useEffect(() => { void run({ op: 'inspect' }) }, [])
  useEffect(() => {
    if (pending || !library && !schedule?.busy) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const result = await call({ op: library ? 'schedule' : 'inspect' })
        if (disposed) return
        if (result.library) {
          setLibrary(result.library)
          setBudget(String(result.schedule?.budgetMiB ?? 0))
        }
        setSchedule(result.schedule)
      } catch (failure) { if (!disposed) setError(runtimeError(failure, text)) }
      finally { if (!disposed) timer = setTimeout(poll, 2000) }
    }
    timer = setTimeout(poll, 2000)
    return () => { disposed = true; clearTimeout(timer) }
  }, [pending, library, text, schedule?.busy])
  const change = async (request: LibraryAction, title: string, body: string, label: string) => {
    if (await confirm(request.op, { title, body, label }, current => current === library)) await run(request)
  }
  const disabled = !!pending || schedule?.busy
  const total = library ? library.weights + library.dependencies + library.cache : 0
  const parts = library && [
    [text('模型权重'), library.weights], [text('推理依赖'), library.dependencies], [text('可清理缓存'), library.cache],
  ] as const
  const usage = (amount: number) => amount ? (amount / 1024).toFixed(1) + ' GiB' : '0 MiB'
  const device = schedule?.device
  const reserved = schedule?.reservedMiB ?? 0
  const budgetValid = /^\d+$/u.test(budget) && Number.isSafeInteger(Number(budget))
  return <section className="hbs-library" aria-label={text('模型资源库')} aria-busy={!!pending}>
    <div className="hbs-library__row">
      <strong>{text('托管存储')}{library && ' · ' + formatBytes(total)}</strong>
      <div className="hbs-local__actions">
        <button type="button" className="hbs-channel__link" disabled={disabled}
          onClick={() => void change({ op: 'migrate' }, text('迁移资源库'), text('选择上级目录后，将权重、依赖和缓存迁移到新建的 model-runtimes 目录。外部权重保留原位。'), text('选择位置'))}>
          <FolderInput size={14} />{text('迁移资源库')}</button>
        <button type="button" className="hbs-channel__icon" disabled={!!pending} aria-label={text('刷新资源库')}
          onClick={() => void run({ op: 'inspect' })}><RefreshCw size={14} /></button>
      </div>
    </div>
    {library && parts && <>
      <div className="hbs-channel__caption hbs-library__path">{library.root}</div>
      {total > 0 && <div className="hbs-library__meter" aria-hidden="true">
        {parts.map(([label, bytes]) => <span key={label} style={{ width: (bytes / total * 100) + '%' }} />)}
      </div>}
      <div className="hbs-library__row">
        {parts.map(([label, bytes]) => <span className="hbs-library__part" key={label}>{label} {formatBytes(bytes)}</span>)}
        <button type="button" className="hbs-channel__link" disabled={disabled || !library.cache}
          onClick={() => void change({ op: 'cleanCache' }, text('清理缓存'), text('删除下载缓存、未完成的分片和引擎临时文件。已安装模型可继续使用。'), text('清理缓存'))}>{text('清理缓存')}</button>
      </div>
      {library.items.map(item => <div className="hbs-library__row hbs-library__item" key={item.id}>
        <div>
          <strong>{item.model}</strong>
          <div className="hbs-channel__caption">
            {[item.imported && text('外部权重'), !item.installed && text('未安装'), item.base && text('基础模型') + ' · ' + item.base,
              item.usedBy.length > 0 && text('共享给 {{models}}', { models: item.usedBy.join(', ') }),
              !!item.sharedWith?.length && text('共享给 {{models}}', { models: item.sharedWith.join(', ') }),
              text('预计显存 {{size}}', { size: usage(item.estimateMiB) })].filter(Boolean).join(' · ')}
          </div>
        </div>
        <span>{formatBytes(item.weightBytes)}</span>
        <button type="button" className="hbs-channel__link" disabled={disabled || !!item.usedBy.length && !item.installed}
          aria-label={text('卸载') + ' · ' + item.model}
          onClick={() => void change({ op: 'uninstall', id: item.id }, text('卸载') + ' · ' + item.model,
            text('删除此模型的托管文件，保留渠道、路由、外部原件和仍被其他模型使用的权重与依赖。'), text('卸载'))}>{text('卸载')}</button>
      </div>)}
      {library.remainingSource && <div className="hbs-local-error">{text('迁移已完成，原目录仍有文件')} · {library.remainingSource}</div>}
    </>}
    {schedule && <>
      <div className="hbs-library__row hbs-library__gpu">
        <strong>{text('显存调度')}</strong>
        <span>{device ? text('可用 {{free}} / {{total}}', { free: usage(device.free), total: usage(device.total) }) : text('无法读取显存，逐个运行')}</span>
        <button type="button" disabled={disabled || !reserved} className="hbs-channel__link"
          onClick={() => void run({ op: 'releaseIdle' })}>{text('释放空闲模型')}</button>
      </div>
      <div className="hbs-library__row">
        <label>{text('显存预算')} <input type="number" min="0" step="1" value={budget} disabled={disabled}
          onChange={event => setBudget(event.target.value)} /> MiB</label>
        <span className="hbs-model-hint" role="img" tabIndex={0} aria-label={text('填 0 自动分配，预留 1 GiB')}
          data-hbs-tooltip={text('填 0 自动分配，预留 1 GiB')}><Info size={13} aria-hidden="true" /></span>
        <button type="button" className="hbs-channel__link" disabled={disabled || !budgetValid || Number(budget) === schedule.budgetMiB}
          onClick={() => void run({ op: 'setBudget', budgetMiB: Number(budget) })}>{text('应用预算')}</button>
      </div>
      <div className="hbs-channel__caption" role="status">
        {text('预计占用 {{size}} · 生成中 {{running}} · 排队 {{waiting}} · 已释放 {{releases}} 次',
          { size: usage(reserved), running: schedule.active, waiting: schedule.queued, releases: schedule.releases })}
        {!!schedule.loaded.length && <div>{text('已加载')} · {schedule.loaded.join(', ')}</div>}
        {!!schedule.waiting.length && <div>{text('等待显存')} · {schedule.waiting.join(', ')}</div>}
      </div>
    </>}
    {!library && !pending && schedule?.busy && <div role="status">{text('正在处理…')}</div>}
    {pending && <div role="status">{text(pending === 'inspect' ? '正在统计存储空间…' : pending === 'migrate' ? '正在迁移，请勿退出鸿宝书…' : '正在处理…')}</div>}
    {error && <div role="alert" className="hbs-local-error">{error}</div>}
  </section>
}
