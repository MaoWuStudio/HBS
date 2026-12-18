// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, Info, Plus, Trash2, X } from 'lucide-react'
import { SharedCapabilityPanel } from '@/features/extensions/SharedCapabilityPanel'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { SectionDraftContext, usePageDrafts } from '@/features/configuration/sectionDrafts'
import {
  resolveAuxiliaryPlan, routedCapabilities, type AuxiliaryChoice, type AuxiliaryGroup, type AuxiliaryModel,
  type AuxiliarySettings, type AuxiliarySnapshot, type AuxiliaryTask, type AuxiliaryTarget,
} from '@shared/providers/auxiliaryRouting'
import { useAuxiliarySettings } from './useAuxiliarySettings'
import { auxiliaryTaskNames as names, capabilityNames, useAuxiliaryText } from './auxiliaryRoutingText'
import {
  AuxiliaryModelRow, IconButton, ModelOptions, TargetStatus, TierPicker, entryLabel, findModel, groupId, locateAuxiliaryRow,
  missing, modelLabel, problem, targetId, toTarget, channelUrl,
} from './AuxiliaryModelRow'
import { PluginModelRoutes, PluginTierSettings, type PluginRouteTarget } from './PluginModelRoutes'
import './AuxiliaryRouting.css'

type Task = AuxiliaryTask | 'default'
const tasks = Object.keys(names) as Task[]
const getChoice = (settings: AuxiliarySettings, task: Task) => task === 'default' ? settings.default : settings.tasks[task]

function TaskRow({ task, settings, models, update, locate }: {
  task: Task; settings: AuxiliarySettings; models: AuxiliaryModel[]; update: (choice: AuxiliaryChoice) => void
  locate(): void
}) {
  const t = useAuxiliaryText()
  const name = t(names[task])
  const global = task === 'default'
  const primaryOnly = task === 'compaction' || task === 'prediction'
  const choice = getChoice(settings, task)
  const inherited = choice.mode === 'inherit'
  const plan = resolveAuxiliaryPlan(settings, task)
  const localOnly = !!plan?.localOnly
  const forcedLocal = inherited && settings.default.localOnly
  const targets = plan?.targets ?? []
  const primary = targets[0]
  const catalog = targets.map(target => findModel(models, target))
  const allowed = [...new Set(catalog.flatMap(model => model?.supportedTiers ?? []))]
  const value = choice.mode === 'group' && choice.groupId ? groupId(choice.groupId)
    : choice.mode === 'model' && choice.target ? targetId(choice.target)
      : primaryOnly && choice.mode === 'original' ? 'session' : choice.mode
  const choose = (id: string) => {
    const model = models.find(candidate => targetId(candidate) === id)
    const group = settings.groups.find(candidate => groupId(candidate.id) === id)
    const next: AuxiliaryChoice = model ? { mode: 'model', target: toTarget(model) }
      : group ? { mode: 'group', groupId: group.id } : { mode: id === 'inherit' || id === 'session' ? id : 'original' }
    if (next.mode !== 'original' && choice.localOnly) next.localOnly = true
    update(next)
  }
  const blocked = plan && !primary && value !== 'session' ? inherited && settings.default.mode === 'original'
    ? '尚未选择本机模型' : '组合已移除，请重新选择' : ''
  const invalidIndex = targets.findIndex((target, i) => !!problem(catalog[i], target, localOnly))
  const invalid = blocked ? t(blocked) : invalidIndex >= 0 ? entryLabel(t, invalidIndex) + ' · ' + t(problem(catalog[invalidIndex], targets[invalidIndex], localOnly)) : ''
  const actual = primary && (catalog[0] ? modelLabel(catalog[0]) : missing(primary))
  const summary = [actual, primaryOnly && inherited && t('保留原推理，仅用首选'),
    targets.length > 1 && t('另有 {{n}} 项备用', { n: targets.length - 1 }),
    !primary && task === 'discovery' && t('未选择辅助模型时不分析消息'),
  ].filter(Boolean).join(' · ')
  const details = (!!plan && (!primaryOnly || !!primary)) || (task === 'discovery' && inherited)
  const reset = primaryOnly ? 'session' : 'inherit'
  const selected = choice.target && findModel(models, choice.target)
  const source = inherited ? t('默认辅助模型') : choice.mode === 'model' ? selected?.channel : undefined
  const resolved = inherited ? primary ? catalog[0]?.name || primary.modelId : primaryOnly ? t('跟随会话模型')
    : t(task === 'discovery' ? '未配置' : '沿用秘书设置') : selected?.name
  return <AuxiliaryModelRow task={task} rowId={task} label={name} source={source} locate={inherited ? locate : undefined}
    summary={summary} applied={invalid && !primary ? undefined : resolved} warning={invalid} localOnly={localOnly}
    value={value} onChange={choose} reset={!global && value !== reset ? () => choose(reset) : undefined}
    resetLabel={t('恢复跟随{{source}}', { source: t(primaryOnly ? '会话模型' : '默认辅助模型') })}
    details={details && <>
      {!primaryOnly && <div className="aux-flex">
        <button type="button" role="switch" aria-checked={localOnly} aria-label={name + ' · ' + t('仅本机处理')}
          className="aux-local" disabled={forcedLocal} onClick={() => update({ ...choice, localOnly: !localOnly })}>
          <span />{t(forcedLocal ? '全局已限定本机' : '仅本机处理')}
        </button>
        <TierPicker name={name} inherited={inherited || choice.mode === 'group'} levelsAllowed={allowed}
          value={choice.thinkingTier} change={thinkingTier => update({ ...choice, thinkingTier })} />
      </div>}
      {targets.map((target, i) => <div key={targetId(target)} className="aux-target">
        <span>{entryLabel(t, i)} · {catalog[i] ? modelLabel(catalog[i]) : missing(target)}</span>
        <TargetStatus key={JSON.stringify([target, localOnly, catalog[i]])} model={catalog[i]} target={target} localOnly={localOnly} showTier={!primaryOnly} />
      </div>)}
    </>}>
    {primaryOnly ? <option value="session">{t('跟随会话模型')}</option>
      : <option value="original">{t(global || task === 'discovery' ? '未配置' : '沿用秘书设置')}</option>}
    {!global && <option value="inherit">{t('跟随默认辅助模型')}</option>}
    {choice.mode === 'group' && !settings.groups.some(group => group.id === choice.groupId)
      && <option value={value} disabled>{t('配置失效')} · {choice.groupId}</option>}
    {choice.mode === 'model' && choice.target && (!selected || selected.hidden)
      && <option value={value} disabled>{selected ? modelLabel(selected) : t('配置失效') + ' · ' + missing(choice.target)}</option>}
    {!primaryOnly && settings.groups.length > 0 && <optgroup label={t('模型组合')}>
      {settings.groups.map(group => <option key={JSON.stringify([group.id, group.name])} value={groupId(group.id)}>{group.name || t('组合名称')}</option>)}
    </optgroup>}
    {!!models.length && <optgroup label={t('直连模型')}><ModelOptions models={models} localOnly={!!choice.localOnly} /></optgroup>}
  </AuxiliaryModelRow>
}

function groupProblem(group: AuxiliaryGroup, groups: AuxiliaryGroup[]) {
  if (!group.name.trim() || !group.targets.length) return '请填写名称并添加模型'
  return groups.some(other => other.id !== group.id && group.name.trim() === other.name.trim()) ? '请区分同名组合' : ''
}

function GroupRow({ group, settings, models, update, expand, remove }: {
  group: AuxiliaryGroup; settings: AuxiliarySettings; models: AuxiliaryModel[]
  update: (group: AuxiliaryGroup) => void; expand: boolean; remove: () => void
}) {
  const t = useAuxiliaryText()
  const [open, setOpen] = useState(expand)
  const refs = tasks.filter(task => {
    const selected = getChoice(settings, task)
    const source = selected.mode === 'inherit' ? settings.default : selected
    return source.mode === 'group' && source.groupId === group.id
  }).map(task => t(names[task]))
  for (const binding of settings.routes ?? []) {
    if (binding.mode !== 'group' || binding.groupId !== group.id) continue
    const capability = routedCapabilities.find(id => id === binding.capability)
    refs.push([capability && t(capabilityNames[capability]), binding.taskId ?? (binding.installationId && t('插件默认'))].filter(Boolean).join(' · '))
  }
  const issue = groupProblem(group, settings.groups)
  const available = models.filter(model => !group.targets.some(target => targetId(target) === targetId(model)))
  const move = (index: number, delta: number) => {
    const targets = [...group.targets]
    targets.splice(index + delta, 0, ...targets.splice(index, 1))
    update({ ...group, targets })
  }
  return <div className="aux-row">
    <div className="aux-flex">
      <button type="button" className="aux-group" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronDown size={15} />
        <div className="aux-summary">
          <strong>{group.name || t('组合名称')}</strong>
          <span data-hbs-tooltip={refs.length ? t('用于 {{tasks}}', { tasks: refs.join(' · ') }) : t('未被引用')}
            className={issue ? 'aux-error' : undefined}>{issue ? t(issue) : group.targets.map(target =>
              findModel(models, target)?.name || target.modelId).join(' → ')}</span>
        </div>
      </button>
      <IconButton label={t('删除组合') + ' · ' + group.name} icon={<Trash2 size={14} />} onClick={remove} />
    </div>
    {open && <div className="aux-details">
      <input aria-label={t('组合名称')} className="hbs-input" type="text" value={group.name} placeholder={t('组合名称')}
        ref={node => { if (node && expand && !node.dataset.focused) { node.dataset.focused = 'true'; node.select() } }}
        onChange={event => update({ ...group, name: event.currentTarget.value })} />
      {group.targets.map((target, i) => {
        const model = findModel(models, target)
        const label = model ? modelLabel(model) : missing(target)
        return <div className="aux-target" key={targetId(target)}>
          <div className="aux-flex">
            <span className="aux-id" data-hbs-tooltip={missing(target)}>{entryLabel(t, i)} · {label}</span>
            <TierPicker name={label} levelsAllowed={model?.supportedTiers ?? []} value={target.thinkingTier}
              change={thinkingTier => update({ ...group, targets: group.targets.map(row => row === target ? { ...row, thinkingTier } : row) })} />
            <div className="aux-actions">
              <IconButton label={t('上移') + ' · ' + label} icon={<ArrowUp size={14} />} disabled={!i} onClick={() => move(i, -1)} />
              <IconButton label={t('下移') + ' · ' + label} icon={<ArrowDown size={14} />} disabled={i === group.targets.length - 1} onClick={() => move(i, 1)} />
              <IconButton label={t('移除') + ' · ' + label} icon={<X size={14} />}
                onClick={() => update({ ...group, targets: group.targets.filter(row => row !== target) })} />
            </div>
          </div>
          <TargetStatus key={JSON.stringify([target, model])} target={target} model={model} localOnly={false} />
        </div>
      })}
      {!!available.length && <ThemedSelect key={t('添加候选模型')} className="aux-add" aria-label={t('添加候选模型')} value="" onChange={event => {
        const model = available.find(candidate => targetId(candidate) === event.currentTarget.value)
        if (model) update({ ...group, targets: [...group.targets, toTarget(model)] })
      }}>
        <option value="" disabled>{t('添加候选模型')}</option>
        <ModelOptions models={available} />
      </ThemedSelect>}
    </div>}
  </div>
}


type ConversationPanel = { render?: (data: AuxiliarySnapshot) => ReactNode; children?: ReactNode }
type EditorProps = ConversationPanel & {
  view: 'models' | 'conversation' | 'plugins' | 'detail'
  installationId?: string
  leave?: () => void
  inline?: boolean
  onOpenSource?: ((tab: PluginRouteTarget) => void) | undefined
  mediaLabel?: ((target: AuxiliaryTarget) => string) | undefined
}
const globalURL = '/agent?section=exec&tab=auxiliary'
const pluginURL = '/agent?section=route&tab=plugins'

function AuxiliaryEditor({ view, render, children, installationId, leave, inline, onOpenSource, mediaLabel }: EditorProps) {
  const t = useAuxiliaryText()
  const navigate = useNavigate()
  const root = useRef<HTMLElement>(null)
  const { search } = useLocation()
  const pane = new URLSearchParams(search).get('pane')
  const [tab, setTab] = useState<'tasks' | 'tiers' | 'shared'>('tasks')
  useEffect(() => { setTab(pane === 'tiers' || pane === 'shared' ? pane : 'tasks') }, [search, pane])
  const { settings, models, modalities, original, conflict, dirty, saving, saved, loading, error, edit, save, discard, refresh } =
    useAuxiliarySettings(view, installationId)
  const confirm = useScopedConfirmation(settings)
  if (!settings) return <div role="status">{loading ? t('正在读取…') : <>{t(error)} <button type="button" onClick={refresh}>{t('重新读取')}</button></>}</div>
  const invalid = view === 'models' && settings.groups.some(group => groupProblem(group, settings.groups))
  const add = () => {
    let i = settings.groups.length + 1
    while (settings.groups.some(group => group.name === t('组合 {{n}}', { n: i }))) i++
    const group: AuxiliaryGroup = { id: crypto.randomUUID(), name: t('组合 {{n}}', { n: i }), targets: [] }
    edit({ ...settings, groups: [group, ...settings.groups] })
  }
  const remove = async (group: AuxiliaryGroup) => {
    if (await confirm('delete:' + group.id, {
      title: t('删除组合'), tone: 'danger', label: t('删除组合'),
      body: t('删除“{{name}}”后，引用它的任务将无法使用此组合。保存后生效。', { name: group.name }),
    }, current => current === settings)) {
      edit({ ...settings, groups: settings.groups.filter(row => row !== group) })
    }
  }

  const snapshot = { settings, models, modalities, original }
  const title = t(view === 'conversation' ? '全局预测与压缩' : view === 'models' ? '辅助模型' : '插件能力路由')
  const jump = (url: string) => { leave?.(); navigate(url) }
  const link = (name: string, url: string) => <button type="button" className="aux-new" onClick={() => jump(url)}>
    {t(name)} <ArrowUpRight size={14} />
  </button>
  const rows = (keys: Task[]) => <fieldset disabled={saving}>
    {keys.map(task => <TaskRow key={task} task={task} settings={settings} models={models}
      locate={() => view === 'models' ? locateAuxiliaryRow(root.current, 'default') : jump(globalURL)}
      update={choice => edit(task === 'default' ? { ...settings, default: choice }
        : { ...settings, tasks: { ...settings.tasks, [task]: choice } })} />)}
  </fieldset>
  const tabs = { tasks: '任务分配', tiers: '模型档位', shared: '共享能力与适配' } as const
  return <section ref={root} className="hbs-aux" aria-label={title}>
    <header className="aux-flex">
      <h2>{title}</h2>
      {view === 'conversation' && link('辅助模型', globalURL)}
      {view === 'detail' && link('能力路由', pluginURL + '&installationId=' + encodeURIComponent(installationId!))}
      {!dirty && view === 'models' && <button type="button" className="aux-icon" aria-label={t('选择模型不会开启后台任务，也不会更改主聊天。')}
        data-hbs-tooltip={t('选择模型不会开启后台任务，也不会更改主聊天。')}><Info size={14} /></button>}
      <span role="status">{saving ? t('保存中…') : dirty ? t('未保存') : saved ? t('已保存') : ''}</span>
      {(dirty || saving) && <><button type="button" className="hbs-button" onClick={discard} disabled={!dirty || saving}>{t('取消更改')}</button>
      <button type="button" className="hbs-button" data-variant="primary" disabled={!dirty || saving || invalid || conflict || loading}
        onClick={() => void save()}>{t('保存更改')}</button></>}
    </header>
    {(conflict || error) && <div role="alert" className="aux-error">{t(conflict ? '设置已在别处更新。取消更改后查看最新设置。' : error)}
      {error && <button type="button" onClick={refresh}>{t('重新读取')}</button>}
    </div>}
    {!models.length && <p>{t('暂无直连模型')} · <a href={'#' + channelUrl()}>{t('模型与渠道')}</a></p>}
    {view === 'models' && <>
      {rows(['default', 'dream', 'research', 'discovery'])}
      <div className="aux-flex aux-section-heading"><h2>{t('会话任务')}</h2>{!inline && link('会话与发送', '/settings?section=conversation')}</div>
      {rows(['compaction', 'prediction'])}
      <div className="aux-flex aux-section-heading">
        <h2>{t('模型组合')}</h2>
        <button type="button" className="aux-new" onClick={add} disabled={saving}><Plus size={14} />{t('新建组合')}</button>
      </div>
      {!!settings.groups.length && <fieldset disabled={saving}>
        {settings.groups.map(group => <GroupRow key={group.id} group={group} settings={settings} models={models}
          expand={!group.targets.length} remove={() => void remove(group)}
          update={next => edit({ ...settings, groups: settings.groups.map(row => row === group ? next : row) })} />)}
      </fieldset>}
    </>}
    {view === 'conversation' && <>{rows(['compaction', 'prediction'])}{render?.(snapshot)}{children}</>}
    {view === 'plugins' && <div className="aux-tabs" role="group" aria-label={title}>
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(id => <button key={id} type="button"
        aria-pressed={tab === id} onClick={() => setTab(id)}>{t(tabs[id])}</button>)}
    </div>}
    {view === 'plugins' && tab === 'tiers' && <PluginTierSettings {...snapshot} disabled={saving} edit={edit} />}
    {view === 'plugins' && tab === 'shared' && <SharedCapabilityPanel standalone />}
    {(view === 'detail' || view === 'plugins' && tab === 'tasks') && <PluginModelRoutes {...snapshot}
      installationId={installationId} showTiers={() => { if (view === 'plugins') setTab('tiers'); else jump(pluginURL + '&pane=tiers') }}
      disabled={saving} edit={edit} jump={jump} onOpenSource={onOpenSource} mediaLabel={mediaLabel} />}
  </section>
}

function EditorScope(props: EditorProps) {
  const page = usePageDrafts('agent')
  return <SectionDraftContext.Provider value={page}><AuxiliaryEditor {...props} /></SectionDraftContext.Provider>
}

export function AuxiliaryRouting({ plugins = false, ...props }: Pick<EditorProps, 'inline' | 'onOpenSource' | 'mediaLabel'> & { plugins?: boolean }) {
  return <EditorScope view={plugins ? 'plugins' : 'models'} {...props} />
}

export function AuxiliaryGlobalTasks(props: ConversationPanel) {
  return <EditorScope view="conversation" {...props} />
}

export function PluginTaskRoutes({ installationId, leave }: { installationId: string; leave(): void }) {
  return <EditorScope view="detail" installationId={installationId} leave={leave} />
}
