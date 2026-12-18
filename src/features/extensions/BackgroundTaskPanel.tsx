// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Clock3, RefreshCw } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import type { HbsBackgroundTrigger } from '@hongbaoshu/frontend-api/plugin'
import type { BackgroundCommand, BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useI18n } from '@/i18n/I18nProvider'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { auxiliaryIssueLabel, useAuxiliaryText } from '@/features/agent/auxiliaryRoutingText'
import { readBackgroundTasks } from './backgroundTasks'
import { extensionAppPath } from './ExtensionRegistry'
import './backgroundTasks.css'

type Run = BackgroundTaskInfo['runs'][number]
type Text = (zh: string, en: string) => string
const active = new Set(['queued', 'waiting', 'submitting', 'computing', 'delivering', 'stopping'])
function labels(t: Text) {
  return {
    manual: t('手动', 'Manual'),
    event: t('插件事件', 'Plugin event'),
    schedule: t('定时', 'Schedule'),
    queued: t('等待执行', 'Queued'),
    waiting: t('处理中', 'In progress'),
    submitting: t('提交中', 'Submitting'),
    computing: t('计算中', 'Computing'),
    delivering: t('交付中', 'Delivering'),
    completed: t('已完成', 'Completed'),
    ready: t('待领取', 'Ready'),
    stopping: t('已请求停止', 'Stopping'),
    cancelled: t('已取消', 'Cancelled'),
    superseded: t('已有更新版本', 'Superseded'),
    unknown: t('待核对', 'Check status'),
    unchanged: t('无变化', 'Unchanged'),
    failed: t('失败', 'Failed'),
    blocked: t('已受限', 'Blocked'),
  }
}
function Result({ value }: { value: Run['result'] }) {
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 1 && typeof entries[0][1] === 'string') return <pre>{entries[0][1]}</pre>
    if (
      entries.every(([, v]) => !v || typeof v !== 'object' || (Array.isArray(v) && v.every((i) => typeof i === 'string')))
    ) {
      return (
        <dl>
          {entries.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{Array.isArray(v) ? v.join(' · ') : String(v)}</dd>
            </div>
          ))}
        </dl>
      )
    }
  }
  return <pre>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>
}

function exportResult(run: Run) {
  const link = document.createElement('a')
  const blob = new Blob([JSON.stringify(run.result, null, 2)], { type: 'application/json' })
  link.href = URL.createObjectURL(blob)
  link.download = 'task-' + run.id + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 0)
}
function Switch({ value, label, onChange }: { value: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <button type="button" className="hbs-bg-switch" role="switch" aria-checked={value} onClick={() => onChange(!value)}>
      <span aria-hidden="true" />
      {label}
    </button>
  )
}

function Grant({ task, submit, t }: { task: BackgroundTaskInfo; submit: (c: BackgroundCommand) => void; t: Text }) {
  const { locale } = useI18n()
  const enhance = useCallback(
    (node: HTMLInputElement | null) => (node ? enhanceDateField(node, { locale }) : undefined),
    [locale],
  )
  const [allowed, set] = useState<HbsBackgroundTrigger[]>(task.triggers.includes('manual') ? ['manual'] : [])
  const [notify, setNotify] = useState(false)
  const [localOnly, setLocalOnly] = useState(false)
  const [at] = useState(() => new Date(Date.now() + (5 - new Date().getTimezoneOffset()) * 60000).toISOString().slice(0, 16))
  const names = labels(t)
  return (
    <form
      className="hbs-bg-grant"
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const every = Number(data.get('minutes'))
        submit({
          action: 'grant',
          installationId: task.installationId,
          taskId: task.id,
          version: task.version,
          binding: task.binding,
          expectedRevision: task.revision,
          triggers: allowed,
          notify,
          localOnly,
          ...(allowed.includes('schedule') && {
            at: new Date(String(data.get('date'))).toISOString(),
            ...(every > 0 && { everyMs: every * 60000 }),
          }),
        })
      }}
    >
      <div className="hbs-bg-row">
        {task.triggers.map((key) => (
          <Switch
            key={key}
            value={allowed.includes(key)}
            label={names[key]}
            onChange={(v) => set(v ? [...allowed, key] : allowed.filter((k) => k !== key))}
          />
        ))}
      </div>
      {allowed.includes('schedule') && (
        <div className="hbs-bg-row">
          <label>
            {t('开始时间', 'Start')}
            <input type="datetime-local" name="date" ref={enhance} required defaultValue={at} />
          </label>
          <label>
            {t('间隔（分钟）', 'Interval (min)')}
            <input type="number" min="1" name="minutes" placeholder={t('仅一次', 'Once')} />
          </label>
        </div>
      )}
      <div className="hbs-bg-row">
        {(task.capability || task.publicCapability) && (
          <Switch label={t('仅用本机模型', 'Local models only')} value={localOnly} onChange={setLocalOnly} />
        )}
        <Switch label={t('由秘书通知完成', 'Notify via Secretary')} value={notify} onChange={setNotify} />
      </div>
      <p>
        {t(
          '关页后仍可处理已提交的资料并保存结果。兼容更新保留授权，停用后需手动恢复。',
          'Processing and storage continue after closing this page. Compatible updates keep this grant. Resume manually after disabling the plugin.',
        )}
      </p>
      {task.service && (
        <p>
          {t(
            '同包服务可以自行联网或写入插件数据，本机模型设置仅约束宿主。',
            'The bundled service can use the network or write plugin data. The local model setting applies to the host.',
          )}
        </p>
      )}
      <button className="hbs-bg-primary" disabled={!allowed.length} type="submit">
        {t('授权所选方式', 'Allow selected triggers')}
      </button>
    </form>
  )
}

function Task({
  task,
  t,
  act,
  leave,
}: {
  task: BackgroundTaskInfo
  t: Text
  act: (command: BackgroundCommand) => void
  leave?: () => void
}) {
  const names = labels(t)
  const { locale } = useI18n()
  const text = useAuxiliaryText()
  const navigate = useNavigate()
  const confirm = useScopedConfirmation(task)
  const [open, setOpen] = useState(false)
  const [history, setHistory] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const base = {
    installationId: task.installationId,
    taskId: task.id,
    binding: task.binding,
    version: task.version,
    expectedRevision: task.revision,
  }
  const time = (ms: number) =>
    new Date(ms).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const go = (url: string) => {
    leave?.()
    navigate(url)
  }
  const destructive = async (action: 'clear' | 'revoke' | 'erase') => {
    const revoke = action === 'revoke'
    const erase = action === 'erase'
    if (
      await confirm(
        action,
        {
          title: erase ? t('永久删除旧任务？', 'Delete this archived task?')
            : revoke ? t('撤销此任务的授权？', 'Revoke this grant?') : t('清理已结束的记录？', 'Clear finished runs?'),
          body: erase ? t('将删除旧计划、资料和未领取的结果。此操作无法撤销。',
            'Removes the old schedule, data and unclaimed results. This cannot be undone.') : revoke
            ? t(
                '停止后续处理，删除宿主暂存的资料和结果。外部服务已受理的操作可能继续。',
                'Stops future work and removes host copies and results. Already submitted work may continue externally.',
              )
            : t(
                '删除已结束任务的资料和结果，保留用量记录与未领取的结果。',
                'Deletes finished runs and their data. Usage and unclaimed results are kept.',
              ),
          tone: 'danger',
        },
        (next) => next.binding === task.binding && next.revision === task.revision,
      )
    )
      act({ ...base, action })
  }
  const latest = task.runs[0]
  const status = task.archived ? t('已隔离', 'Isolated') : task.suspension ? t('已暂停', 'Paused') : !task.enabled
    ? t('不可用', 'Unavailable')
    : !task.authorized
      ? t('未授权', 'Not granted')
      : task.paused
        ? t('已暂停', 'Paused')
        : latest
          ? names[latest.status]
          : t('等待资料', 'Waiting for data')
  const capabilities = {
    'text.generate': t('生成文本', 'Text generation'),
    'text.extract': t('结构化提取', 'Structured extraction'),
    'media.understand': t('多媒体理解', 'Media analysis'),
    'document.ocr': t('文字识别', 'OCR'),
    'image.generate': t('生成图片', 'Image generation'),
    'image.edit': t('编辑图片', 'Image editing'),
    'model3d.generate': t('生成 3D 模型', 'Generate 3D model'),
    'video.generate': t('生成视频', 'Video generation'),
    'speech.synthesize': t('合成语音', 'Speech synthesis'),
    'speech.transcribe': t('转写语音', 'Transcription'),
  }
  const reasons: Record<string, string> = {
    awaiting_progress: t('进度未变，已暂停轮询，可手动核对', 'Progress unchanged. Polling paused. Check manually.'),
    budget: t('已达到后台预算', 'Background budget reached'),
    route_changed: t('路由已变更', 'Route changed'),
    invalid_output: t('输出不符合约定', 'Invalid output'),
    execution_failed: t('任务执行失败', 'Execution failed'),
    delivery_failed: t('结果已保存，交付失败', 'Result saved. Delivery failed.'),
    completion_unknown: t('服务未确认结果，请先核对', 'Unconfirmed. Check before retrying.'),
    source_changed: t('资料已更新', 'Source updated'),
    blocked: t('授权或配置不可用', 'Access or configuration unavailable'),
    missing_transcription_timeline: t('未返回所需的时间轴', 'Required timeline missing'),
    invalid_transcription_time: t('转写时间无效', 'Invalid transcript times'),
    needs_auth: t('请在插件管理授权提供方', 'Grant access in Plugins'),
    revoked: t('提供方授权已撤销', 'Provider grant revoked'),
    binding_expired: t('提供方授权已变更，请重新提交资料。', 'Provider access changed. Submit the input again.'),
    missing_provider: t('缺少满足要求的提供方', 'No provider meets the requirements'),
    missing_target: t('缺少目标插件', 'Target plugin missing'),
    provider_changed: t('提供方已变更，请重新绑定', 'Provider changed. Review the binding.'),
    choose_provider: t('请选择提供方', 'Select a provider'),
    target_changed: t('服务身份已变更，请重新检查', 'Service changed. Check it again.'),
    local_unverified: t('无法确认服务仅在本机执行', 'Local execution could not be verified'),
    cancelled: names.cancelled,
  }
  const suspension = {
    disabled: task.enabled
      ? t('插件已重新启用。恢复授权后沿用原计划和手动暂停状态。', 'Re-enabled. Restore access to keep the schedule and any manual pause.')
      : t('插件已停用，计划和结果已保留。', 'Plugin disabled. Schedule and results retained.'),
    dependency: t('依赖未就绪。修复后可恢复原授权。', 'Repair missing dependencies before restoring access.'),
    changed: t('实现、权限或任务约定已变更。新版本需单独授权，不能领取旧结果。', 'Code, permissions or contract changed. The new version needs a separate grant and cannot claim old results.'),
    removed: t('此任务已移除。旧计划已暂停，结果仅供查看。', 'Task removed. The schedule is paused and results are read-only.'),
    uninstalled: t('插件已卸载。重装后不能领取这些结果。', 'Uninstalled. A new installation cannot claim these results.'),
    unverified: t('无法核实原授权，请检查插件来源并重新授权。', 'Original grant unverified. Review the plugin source before granting access.'),
  }
  const row = (run: Run) => (
    <li key={run.id}>
      <div className="hbs-bg-row">
        <strong>{names[run.status]}</strong>
        <span>
          {names[run.trigger]} · {time(run.createdAt)}
        </span>
        {run.progress !== undefined && active.has(run.status) && <progress value={run.progress} max={1} />}
      </div>
      <p>
        {[
          run.objectId + ' · v' + run.sourceRevision,
          run.provider,
          run.model,
          run.requests !== undefined ? t(run.requests + ' 次请求', run.requests + ' requests') : '',
          run.tokens !== undefined ? run.tokens.toLocaleString(locale) + ' tokens' : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {(run.jobId || run.stepId || run.deliveryId || run.adapter) && (
        <details>
          <summary>{t('运行与回执', 'Run and receipt')}</summary>
          <dl>
            {[
              [t('运行', 'Run'), run.id], [t('适配', 'Adapter'), run.adapter],
              [t('作业', 'Job'), run.jobId], [t('步骤', 'Step'), run.stepId],
              [t('交付', 'Delivery'), run.deliveryId],
            ].map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
        </details>
      )}
      {run.reason && run.reason !== run.status && <p>{reasons[run.reason] ?? text(auxiliaryIssueLabel(run.reason))}</p>}
      {run.result !== undefined && (
        <details>
          <summary>{t('查看结果', 'View result')}</summary>
          <Result value={run.result} />
          <button type="button" onClick={() => exportResult(run)}>{t('导出结果 JSON', 'Export result JSON')}</button>
        </details>
      )}
      {task.authorized && <div className="hbs-bg-row">
        {((active.has(run.status) && run.status !== 'stopping') || run.status === 'blocked' || run.status === 'failed') && (
          <button type="button" onClick={() => act({ ...base, action: 'cancel', runId: run.id, runRevision: run.revision })}>
            {t('停止本次', 'Stop run')}
          </button>
        )}
        {task.service?.query && ['waiting', 'unknown'].includes(run.status) && !task.paused && (
          <button type="button" onClick={() => act({ ...base, action: 'check', runId: run.id, runRevision: run.revision })}>
            {t('核对状态', 'Check status')}
          </button>
        )}
        {!task.paused && ['failed', 'blocked'].includes(run.status) && (
          <button type="button" onClick={() => act({ ...base, action: 'retry', runId: run.id, runRevision: run.revision })}>
            {run.reason === 'delivery_failed' ? t('重试交付', 'Retry delivery') : t('重试', 'Retry')}
          </button>
        )}
      </div>}
    </li>
  )
  return (
    <article
      className="hbs-bg-task"
      data-task={task.id}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
          e.stopPropagation()
          e.preventDefault()
          setOpen(false)
          anchor.current?.focus()
        }
      }}
    >
      <button type="button" ref={anchor} className="hbs-bg-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} />
        <span>
          <strong>{task.title}</strong>
          <small>
            {!leave && task.pluginTitle}
            {latest ? (leave ? '' : ' · ') + time(latest.updatedAt) : ''}
          </small>
        </span>
        <span data-active={!!latest && active.has(latest.status) && !task.paused}>{status}</span>
      </button>
      {open && (
        <div className="hbs-bg-body">
          {task.description && <p>{task.description}</p>}
          {task.suspension && <p role="status">{suspension[task.suspension]}</p>}
          <p>
            {[
              task.customCapability && task.packageId + '.' + task.customCapability,
              task.publicCapability,
              task.capability && capabilities[task.capability],
              task.service?.server,
              task.mediaTypes?.join(', '),
              task.route?.provider,
              task.route?.model,
              task.route?.reason && (reasons[task.route.reason] ?? text(auxiliaryIssueLabel(task.route.reason))),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {!!task.allowed.length && (
            <p>
              {[
                ...task.allowed.map((a) => names[a]),
                (task.localOnly || task.route?.localOnly) && t('仅本机模型', 'Local models only'),
                task.notify && t('秘书通知', 'Secretary alerts'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {task.nextRunAt && (
            <p>
              <Clock3 size={12} /> {t('下次', 'Next')} {time(task.nextRunAt)}
            </p>
          )}
          {task.enabled && !task.authorized && !task.suspension && <Grant task={task} t={t} submit={act} />}
          <div className="hbs-bg-row">
            {task.archived ? (
              <button type="button" onClick={() => void destructive('erase')}>{t('清理旧任务', 'Delete archived task')}</button>
            ) : task.suspension && (
              <>
                {task.enabled && <button type="button" onClick={() => act({ ...base, action: 'restore' })}>
                  {t('恢复原授权', 'Restore access')}
                </button>}
                <button type="button" onClick={() => void destructive('revoke')}>{t('撤销授权', 'Revoke')}</button>
              </>
            )}
            {(task.publicCapability || task.suspension) && (
              <button type="button" onClick={() => go('/plugins?plugin=' + encodeURIComponent(task.installationId))}>
                {t('管理插件', 'Manage plugin')}
              </button>
            )}
            {task.authorized && (
              <>
                {task.allowed.includes('manual') && !task.paused && (
                  <button
                    type="button"
                    disabled={!task.sourceCount || task.route?.available === false}
                    onClick={() => act({ ...base, action: 'run' })}
                  >
                    {t('运行新资料', 'Run new inputs')}{task.sourceCount > 0 ? ' · ' + task.sourceCount : ''}
                  </button>
                )}
                <button type="button" onClick={() => act({ ...base, action: task.paused ? 'resume' : 'pause' })}>
                  {task.paused ? t('恢复', 'Resume') : t('暂停计划', 'Pause')}
                </button>
                <button type="button" onClick={() => void destructive('revoke')}>
                  {t('撤销授权', 'Revoke')}
                </button>
              </>
            )}
            {task.enabled && (
              <button type="button" onClick={() => go(extensionAppPath(task.installationId, task.appId))}>
                {t('打开插件', 'Open plugin')}
              </button>
            )}
            {task.capability && (
              <button
                type="button"
                onClick={() =>
                  go(
                    '/agent?section=route&tab=plugins&installationId=' +
                      encodeURIComponent(task.installationId) +
                      '&taskId=' +
                      encodeURIComponent(task.id),
                  )
                }
              >
                {t('能力路由', 'Routing')}
              </button>
            )}
          </div>
          {latest && (
            <>
              <ul>{(history ? task.runs : [latest]).map(row)}</ul>
              <div className="hbs-bg-row">
                {task.runs.length > 1 && (
                  <button type="button" aria-expanded={history} onClick={() => setHistory(!history)}>
                    {history ? t('收起历史', 'Collapse') : t('全部记录', 'All runs') + ' · ' + task.runs.length}
                  </button>
                )}
                {task.authorized && task.runs.some((r) => ['completed', 'cancelled', 'unchanged', 'superseded'].includes(r.status)) && (
                  <button type="button" onClick={() => void destructive('clear')}>
                    {t('清理历史', 'Clear history')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </article>
  )
}

export function BackgroundTasks({
  visible,
  installationId,
  leave,
  children,
}: {
  visible: boolean
  installationId?: string
  leave?: () => void
  children?: ReactNode
}) {
  const { locale } = useI18n()
  const t: Text = (zh, en) => (locale === 'en-US' ? en : zh)
  const [tab, setTab] = useState(!!installationId)
  const [filter, setFilter] = useState('')
  const [items, setItems] = useState<BackgroundTaskInfo[]>([])
  const [error, setError] = useState(false)
  const epoch = useRef(0)
  const refresh = useCallback(async (command: BackgroundCommand = { action: 'list' }) => {
    const n = ++epoch.current
    try {
      const tasks = await readBackgroundTasks(command)
      if (n === epoch.current) {
        setItems(tasks)
        setError(false)
      }
    } catch {
      if (n === epoch.current) setError(true)
    }
  }, [])
  useEffect(() => {
    if (!visible || !window.workbench?.extensionsBackgroundTasks) return
    const load = () => void refresh({ action: tab ? 'list' : 'catalog' })
    load()
    const off = window.workbench.onBackgroundTasksChanged?.(load)
    const stop = window.workbench.onExtensionsChanged?.(load)
    return () => {
      epoch.current++
      off?.()
      stop?.()
    }
  }, [visible, tab, refresh])
  const tasks = items.filter((item) => !installationId || item.installationId === installationId)
  if (!tasks.length && !error) return children ?? null
  const plugins = new Map(tasks.map((task) => [task.installationId, task.pluginTitle]))
  const selected = plugins.has(filter) ? filter : ''
  return (
    <>
      {!installationId && (
        <div className="hbs-bg-tabs" role="group" aria-label={t('任务范围', 'Task scope')}>
          <button type="button" aria-pressed={!tab} onClick={() => setTab(false)}>
            {t('当前会话', 'Session')}
          </button>
          <button type="button" aria-pressed={tab} onClick={() => setTab(true)}>
            {t('后台任务', 'Background')}
          </button>
        </div>
      )}
      {!tab ? (
        children
      ) : (
        <section className="hbs-bg" aria-label={t('后台任务', 'Background tasks')}>
          <div className="hbs-bg-toolbar">
            <strong>{installationId ? t('后台任务', 'Background tasks') : t('所有工作区', 'All workspaces')}</strong>
            {!installationId && plugins.size > 1 && (
              <ThemedSelect
                aria-label={t('筛选插件', 'Filter plugins')}
                value={selected}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">{t('所有插件', 'All plugins')}</option>
                {[...plugins].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </ThemedSelect>
            )}
            <button type="button" aria-label={t('刷新任务', 'Refresh tasks')} onClick={() => void refresh()}>
              <RefreshCw size={14} />
            </button>
          </div>
          {error && (
            <p role="alert">{t('任务或授权已变化，请刷新后重试。', 'Task or access changed. Refresh and try again.')}</p>
          )}
          {tasks
            .filter((task) => !selected || task.installationId === selected)
            .map((task) => (
              <Task key={task.binding} task={task} t={t} act={refresh} leave={leave} />
            ))}
        </section>
      )}
    </>
  )
}
