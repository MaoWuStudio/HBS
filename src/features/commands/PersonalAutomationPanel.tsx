// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useState } from 'react'
import {
  personalEvents,
  type PersonalAutomationCommand,
  type PersonalAutomationInfo,
  type PersonalPolicy,
} from '@shared/commands/personalAutomation'
import type { PersonalCommandAsset } from '@shared/commands/personalCommands'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import type { WorkbenchUi } from '@/components/ui/workbenchUi'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { useI18n } from '@/i18n/I18nProvider'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import { CommandToggle } from './PersonalCommandFields'

type Scope = { asset: PersonalCommandAsset; workspacePath: string | null }

async function request(params: PersonalAutomationCommand) {
  const host = window.workbench.extensionsPersonalAutomation
  if (!host) throw new Error('当前宿主不支持个人命令自动化')
  const res = await host(JSON.parse(JSON.stringify(params)))
  if (!res.ok) throw new Error(res.error.message)
  return res.value
}

export async function runPersonalAutomation(
  asset: PersonalCommandAsset,
  workspacePath: string | null,
  input: string,
  current: () => boolean,
  ui: WorkbenchUi,
) {
  const scope = { asset, workspacePath }
  const { effect, revision, bound, paused, reason } = await request({ ...scope, action: 'inspect' })
  if (!current()) return false
  if (!bound || paused) throw new Error(reason ?? '请先在方法与流程中授权此命令')
  if (
    !(await ui.confirm({ title: asset.name, body: [effect, input].filter(Boolean).join('\n'), label: '执行' })) ||
    !current()
  )
    return false
  const { result } = await request({ ...scope, action: 'run', input, requestId: crypto.randomUUID(), revision })
  if (!current()) return false
  if (!result || !['ready', 'submitted'].includes(result.status)) throw new Error(result?.reason ?? '请核对执行回执')
  ui.notify(
    asset.name + (result.status === 'submitted' ? '已交给原任务处理' : '已完成，结果可在方法与流程中查看'),
    'success',
  )
  return true
}

const states = {
  queued: '等待执行',
  running: '运行中',
  ready: '已完成',
  failed: '执行失败',
  unknown: '待核对',
  submitted: '已交给原任务',
  cancelled: '已取消',
}
const triggers = { manual: '手动', trial: '真实试运行', schedule: '定时', event: '事件' }
const events = { TurnEnd: '回合结束', PostToolUse: '工具调用后', PostCompact: '压缩完成后' }
const actions = {
  bind: '确认绑定',
  pause: '暂停',
  resume: '恢复',
  revoke: '撤销绑定',
  trial: '真实试运行',
  run: '正式执行',
}
const message = (error: unknown) => (error instanceof Error ? error.message : '操作失败')
const toLocal = (time: string | number) => {
  const date = new Date(time)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function PersonalAutomationPanel({ asset, workspacePath }: Scope) {
  return (
    <BindingEditor
      key={JSON.stringify([workspacePath, asset])}
      asset={asset}
      workspacePath={asset.scope === 'global' ? null : workspacePath}
    />
  )
}

function BindingEditor({ asset, workspacePath }: Scope) {
  const t = useAgentToolsText()
  const { locale } = useI18n()
  const [info, setInfo] = useState<PersonalAutomationInfo>()
  const [policy, setPolicy] = useState<PersonalPolicy>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sample, setSample] = useState('')
  const [epoch, setEpoch] = useState(0)
  const confirm = useScopedConfirmation(info)
  const enhance = useCallback(
    (node: HTMLInputElement | null) => (node ? enhanceDateField(node, { locale }) : undefined),
    [locale],
  )
  useEffect(() => {
    let stale = false
    void request({ asset, workspacePath, action: 'inspect' }).then(
      (next) => {
        if (stale) return
        setInfo(next)
        setPolicy(next.policy)
        setError('')
      },
      (err) => {
        if (!stale) setError(message(err))
      },
    )
    return () => {
      stale = true
    }
  }, [asset, workspacePath, epoch])
  const change = (patch: Partial<PersonalPolicy>) => {
    const next = { ...policy, ...patch }
    if (!next.schedule && !next.event) delete next.data
    setPolicy(next)
    setError('')
  }
  const dirty = info && JSON.stringify(info.policy) !== JSON.stringify(policy)
  const capability = asset.action.kind === 'capability'
  const schedule = policy.schedule
  const timing = schedule
    ? 'daily' in schedule
      ? schedule.daily.time + ' ' + schedule.daily.time_zone
      : new Date(schedule.at).toLocaleString(locale) +
        (schedule.every_ms ? ' · ' + schedule.every_ms / 60000 + ' ' + t('分钟') : '')
    : ''
  const act = async (action: keyof typeof actions) => {
    if (!info || busy) return
    setBusy(true)
    setError('')
    try {
      const scope = { asset, workspacePath }
      const preview = action === 'bind' ? await request({ ...scope, action: 'inspect', policy }) : info
      if (action === 'bind' && !preview.canBind) throw new Error(preview.reason ?? '请先检查绑定')
      const trial = action === 'trial'
      const data = trial ? sample : action === 'bind' ? policy.data : undefined
      const body = [
        workspacePath ?? t('个人范围'),
        preview.effect,
        action === 'bind' && info.linked && t('将替换原绑定和计划，旧回执不再关联。'),
        action === 'bind' && policy.event && events[policy.event],
        action === 'bind' && timing,
        trial && t('将真实调用服务并保存结果'),
        data,
        action === 'revoke' && t('撤销此命令的授权和计划，原插件任务独立保留'),
      ]
        .filter(Boolean)
        .join('\n')
      if (
        !(await confirm(
          action,
          { title: asset.name, body, label: t(actions[action]), tone: action === 'revoke' ? 'danger' : 'primary' },
          (live) => live === info,
        ))
      )
        return
      const next = await request({
        ...scope,
        action,
        revision: preview.revision,
        ...(action === 'bind' && { policy }),
        ...(trial && { input: sample, requestId: crypto.randomUUID() }),
      })
      setInfo(next)
      setPolicy(next.policy)
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }
  const bound = info?.bound
  const blocked = info?.paused
  return (
    <section className="pc-box pc-automation" aria-label={t('本机绑定')}>
      <div className="pc-row">
        <strong>{t('本机绑定')}</strong>{' '}
        <button type="button" disabled={busy} onClick={() => setEpoch((n) => n + 1)}>
          {t('刷新')}
        </button>
      </div>
      {info && (
        <>
          <div className="pc-grid">
            {capability && (
              <label>
                {t('提供方')}
                <ThemedSelect
                  value={policy.option ?? ''}
                  disabled={busy}
                  onChange={(e) => change({ option: e.target.value || undefined })}
                >
                  <option value="">{t('请选择')}</option>
                  {info.options.map((o) => (
                    <option value={o.key} key={o.key} disabled={!!o.reason}>
                      {o.title}
                      {o.reason ? ' · ' + (o.reason === 'needs_check' ? t('请先在能力路由核验') : o.reason) : ''}
                    </option>
                  ))}
                </ThemedSelect>
              </label>
            )}
            {asset.action.kind === 'background' && (
              <label>
                {t('对象 ID')}
                <input
                  value={policy.objectId ?? ''}
                  disabled={busy}
                  onChange={(e) => change({ objectId: e.target.value || undefined })}
                />
              </label>
            )}
            {asset.triggers.includes('event') && (
              <label>
                {t('事件触发')}
                <ThemedSelect
                  value={policy.event ?? ''}
                  disabled={busy}
                  onChange={(e) => change({ event: personalEvents.find((event) => event === e.target.value) })}
                >
                  <option value="">{t('关闭')}</option>
                  {personalEvents.map((e) => (
                    <option key={e} value={e}>
                      {t(events[e])}
                    </option>
                  ))}
                </ThemedSelect>
              </label>
            )}
            {capability && asset.triggers.includes('schedule') && (
              <label>
                {t('定时执行')}
                <ThemedSelect
                  disabled={busy}
                  value={schedule ? ('daily' in schedule ? 'daily' : 'at') : ''}
                  onChange={(e) =>
                    change({
                      schedule:
                        e.target.value === 'daily'
                          ? { daily: { time: '09:00', time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone } }
                          : e.target.value === 'at'
                            ? { at: new Date(Date.now() + 300000).toISOString() }
                            : undefined,
                    })
                  }
                >
                  <option value="">{t('关闭')}</option>
                  <option value="at">{t('指定时间或间隔')}</option>
                  <option value="daily">{t('每天')}</option>
                </ThemedSelect>
              </label>
            )}
            {schedule &&
              ('daily' in schedule ? (
                <label>
                  {schedule.daily.time_zone}
                  <input
                    ref={enhance}
                    type="time"
                    disabled={busy}
                    value={schedule.daily.time}
                    onChange={(e) => change({ schedule: { daily: { ...schedule.daily, time: e.target.value } } })}
                  />
                </label>
              ) : (
                <>
                  <label>
                    {t('开始时间')}
                    <input
                      type="datetime-local"
                      disabled={busy}
                      ref={enhance}
                      value={toLocal(schedule.at)}
                      onChange={(e) => {
                        if (e.target.value)
                          change({ schedule: { ...schedule, at: new Date(e.target.value).toISOString() } })
                      }}
                    />
                  </label>
                  <label>
                    {t('间隔（分钟）')}
                    <input
                      type="number"
                      disabled={busy}
                      placeholder={t('仅一次')}
                      value={schedule.every_ms ? schedule.every_ms / 60000 : ''}
                      onChange={(e) =>
                        change({
                          schedule: {
                            ...schedule,
                            every_ms: e.target.value ? Number(e.target.value) * 60000 : undefined,
                          },
                        })
                      }
                    />
                  </label>
                </>
              ))}
            {capability && asset.input === 'arguments' && (schedule || policy.event) && (
              <label>
                {t('自动执行的固定参数')}
                <input
                  value={policy.data ?? ''}
                  disabled={busy}
                  onChange={(e) => change({ data: e.target.value || undefined })}
                />
              </label>
            )}
          </div>
          {capability && (
            <CommandToggle
              value={!!policy.localOnly}
              change={(localOnly) => {
                if (!busy) change({ localOnly })
              }}
            >
              {t('仅用本机模型')}
            </CommandToggle>
          )}
          {!dirty && info.effect && <small>{info.effect}</small>}
          {!dirty && info.reason && <small role="status">{info.reason}</small>}
          {dirty && <small role="status">{t('当前选择尚未生效')}</small>}
          {!dirty && info.nextAt && (
            <small>
              {t('下次执行')} · {new Date(info.nextAt).toLocaleString(locale)}
            </small>
          )}
          <div className="pc-row">
            <button
              type="button"
              disabled={
                busy ||
                !asset.enabled ||
                (capability && !policy.option) ||
                (bound && !dirty && (!blocked || info.canResume))
              }
              onClick={() => void act('bind')}
            >
              {t('预览并绑定')}
            </button>
            {bound && !dirty && (!blocked || info.canResume) && (
              <button type="button" disabled={busy} onClick={() => void act(blocked ? 'resume' : 'pause')}>
                {t(blocked ? '恢复' : '暂停')}
              </button>
            )}
            {info.linked && (
              <button type="button" disabled={busy} onClick={() => void act('revoke')}>
                {t('撤销绑定')}
              </button>
            )}
          </div>
          {bound && !dirty && !blocked && (
            <div className="pc-row">
              {asset.input !== 'none' && (
                <label>
                  {t('试运行输入')}
                  <input value={sample} disabled={busy} onChange={(e) => setSample(e.target.value)} />
                </label>
              )}
              <button type="button" disabled={busy} onClick={() => void act('trial')}>
                {t('真实试运行')}
              </button>
            </div>
          )}
          {info.receipts.map((r) => (
            <details key={r.id}>
              <summary>
                {new Date(r.startedAt).toLocaleString(locale)} · {t(triggers[r.trigger])} · {t(states[r.status])}
              </summary>
              <small>{r.id}</small>
              {r.reason && <p>{r.reason}</p>}
              {r.value !== undefined && <pre>{JSON.stringify(r.value, null, 2)}</pre>}
            </details>
          ))}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
