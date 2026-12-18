// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { ArrowUpRight, Info } from 'lucide-react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { readBackgroundTasks } from '@/features/extensions/backgroundTasks'
import type { BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import {
  auxiliaryTargetIssue, capabilityPlan, inferenceCapabilities, modelTiers, routedCapabilities,
  sameCapabilityScope, updateCapabilityBinding, type AuxiliarySettings, type AuxiliarySnapshot,
  type AuxiliaryTarget, type CapabilityBinding, type CapabilityScope, type ModelTier,
} from '@shared/providers/auxiliaryRouting'
import {
  AuxiliaryModelRow, ModelOptions, TargetStatus, TierPicker, channelUrl, entryLabel, findModel, groupId,
  locateAuxiliaryRow, missing, modelLabel, targetId, toTarget,
} from './AuxiliaryModelRow'
import { auxiliaryIssueLabel, capabilityNames, useAuxiliaryText } from './auxiliaryRoutingText'

type Capability = typeof routedCapabilities[number]
type RouteProps = AuxiliarySnapshot & {
  disabled: boolean
  edit: (next: AuxiliarySettings) => void
  mediaLabel?: ((target: AuxiliaryTarget) => string) | undefined
}
type Entry = {
  scope: CapabilityScope
  title: string
  eligible?: AuxiliaryTarget[]
  localOnly?: boolean
  info?: BackgroundTaskInfo
  orphan?: boolean
}
type PluginSection = { name: string; kinds: Map<Capability, Map<string, Entry>> }
const tiers = { fast: '快速', balanced: '均衡', deep: '深入' }
const rowId = ({ capability, installationId, taskId, purposeId }: CapabilityScope) =>
  JSON.stringify([capability, installationId, taskId, purposeId])
const pluginURL = '/agent?section=route&tab=plugins'
const defaultsByKind = {
  'image.generate': ['生图设置', 'image'], 'image.edit': ['生图设置', 'image'],
  'video.generate': ['视频设置', 'video'], 'model3d.generate': ['3D 设置', 'model3d'],
  'speech.synthesize': ['朗读设置', 'voice'], 'speech.transcribe': ['识别设置', 'voice'],
  'document.ocr': ['本机识别工具', undefined],
  'text.generate': ['默认辅助模型', 'auxiliary'], 'text.extract': ['默认辅助模型', 'auxiliary'],
  'media.understand': ['默认辅助模型', 'auxiliary'],
} as const
export type PluginRouteTarget = NonNullable<typeof defaultsByKind[Capability][1]>

export function PluginTierSettings({ settings, models, edit, disabled }: RouteProps) {
  const t = useAuxiliaryText()
  const hint = t('仅在插件请求该档位时使用，推理强度单独设置。')
  return <>
    <div className="aux-flex aux-section-heading">
      <h2>{t('插件模型档位')}</h2>
      <button type="button" className="aux-icon" aria-label={hint} data-hbs-tooltip={hint}><Info size={15} /></button>
    </div>
    <fieldset disabled={disabled}>
      {modelTiers.map(tier => {
        const target = settings.modelTiers?.[tier]
        const selected = target && findModel(models, target)
        const change = (value: string) => {
          const model = models.find(row => targetId(row) === value)
          const modelTiers = { ...settings.modelTiers }
          if (model) modelTiers[tier] = toTarget(model)
          else delete modelTiers[tier]
          edit({ ...settings, modelTiers })
        }
        const title = t(tiers[tier])
        const issue = target && auxiliaryIssueLabel(auxiliaryTargetIssue(selected, target, false))
        return <AuxiliaryModelRow key={tier} rowId={tier} label={title} name={t('插件模型档位') + ' · ' + title}
          value={target ? targetId(target) : ''} source={selected?.channel} applied={selected?.name}
          summary={selected && modelLabel(selected)} warning={issue && t(issue)} onChange={change}
          reset={target ? () => change('') : undefined}>
          <option value="">{t('未指定')}</option>
          {target && (!selected || selected.hidden) &&
            <option disabled value={targetId(target)}>{missing(target)} · {t('待重选')}</option>}
          <ModelOptions models={models} />
        </AuxiliaryModelRow>
      })}
    </fieldset>
  </>
}

// Keep one plugin default per capability. Different installed copies, tasks and
// declared purposes must never share a binding just because their labels match.
function sections(data: AuxiliarySnapshot, rows: BackgroundTaskInfo[]) {
  const plugins = new Map<string, PluginSection>()
  for (const capability of routedCapabilities) {
    const section = (id: string, name: string) => {
      let plugin = plugins.get(id)
      if (!plugin) {
        plugin = { name, kinds: new Map() }
        plugins.set(id, plugin)
      }
      let members = plugin.kinds.get(capability)
      if (!members) {
        members = new Map()
        plugin.kinds.set(capability, members)
      }
      return members
    }
    for (const item of data.modalities?.[capability]?.installations ?? []) {
      const { installationId, purposeId, label, localOnly, eligible } = item
      const members = section(installationId, label)
      if (!purposeId) continue
      const scope = { capability, installationId, purposeId }
      members.set(rowId(scope), { scope, title: label, localOnly, eligible })
    }
    for (const info of rows) {
      if (info.capability !== capability || info.archived) continue
      const { installationId, pluginTitle, id: taskId, title } = info
      const scope = { capability, installationId, taskId }
      section(installationId, pluginTitle).set(rowId(scope), { scope, title, info, localOnly: info.localOnly })
    }
    for (const binding of data.settings.routes ?? []) {
      const { installationId, taskId, purposeId } = binding
      if (binding.capability !== capability || !installationId) continue
      const members = section(installationId, installationId)
      const title = taskId || purposeId
      if (!title || members.has(rowId(binding))) continue
      const scope = { capability, installationId, taskId, purposeId }
      members.set(rowId(scope), { scope, title, orphan: true })
    }
  }
  return plugins
}

function RouteRow({ data, entry, label, name, inheritedName, locate, showTiers }: {
  data: RouteProps; entry: Entry; label: string; name: string; inheritedName: string
  locate?: () => void; showTiers: () => void
}) {
  const { settings, models, original, modalities, edit, mediaLabel = missing } = data
  const { scope, info, eligible, localOnly } = entry
  const kind = scope.capability
  const t = useAuxiliaryText()
  const inference = inferenceCapabilities.some(cap => cap === kind)
  const choice: CapabilityBinding = settings.routes?.find(row => sameCapabilityScope(row, scope)) ?? { ...scope, mode: 'inherit' }
  const defaults = modalities?.[kind]
  const update = (binding: CapabilityBinding) => edit(updateCapabilityBinding(settings, binding))
  const plan = capabilityPlan(settings, scope, inference ? original : undefined, localOnly)
  const parent = capabilityPlan(updateCapabilityBinding(settings, { ...scope, mode: 'inherit' }), scope, undefined, localOnly)
  const blocked = parent.reason === 'disabled' || (!inference && defaults?.reason === 'disabled')
  const allowed = (target: AuxiliaryTarget) => !eligible || eligible.some(row => targetId(row) === targetId(target))
  const scopedModels = models.filter(allowed)
  const media = defaults?.candidates.filter(allowed) ?? []
  const candidates = inference ? scopedModels : media
  const selected = plan.targets.find(target => !auxiliaryTargetIssue(findModel(scopedModels, target), target, plan.localOnly)) ?? plan.targets[0]
  const model = selected && findModel(scopedModels, selected)
  const candidate = selected && media.find(row => targetId(row) === targetId(selected))
  const disabled = blocked || choice.mode === 'off'
  const inherited = choice.mode === 'inherit'
  // No automatic candidate is a catalog snapshot, not evidence of a failed request.
  const issue = entry.orphan ? '配置失效' : blocked ? '上级已关闭此能力' : disabled ? undefined
    : choice.tier && !settings.modelTiers?.[choice.tier] ? '未指定档位模型'
      : auxiliaryIssueLabel(inference && selected ? auxiliaryTargetIssue(model, selected, plan.localOnly)
        : selected ? !candidate && !inherited ? 'missing_model' : plan.localOnly && candidate && !candidate.local ? 'local_only' : undefined
          : plan.localOnly && defaults?.provider && !defaults.local ? 'local_only' : plan.reason === 'missing_group' ? plan.reason : undefined)
  const warnings = [issue && t(issue), info && (!info.enabled || !info.authorized) && t(info.enabled ? '未获执行授权' : '插件已停用')].filter(Boolean).join(' · ')
  const configured = choice.target && findModel(models, choice.target)
  const group = settings.groups.find(g => g.id === choice.groupId)
  const inheritedMedia = defaults?.provider && defaults?.model
    ? mediaLabel({ provider: defaults.provider, modelId: defaults.model })
    : defaults?.provider || defaults?.model
  const effective = disabled ? t('已关闭') : kind === 'document.ocr' ? t('本机识别工具')
    : !inference ? selected ? mediaLabel(selected) : inheritedMedia
      : model ? modelLabel(model) : selected ? missing(selected) : undefined
  const applied = disabled ? t('已关闭') : group?.name || (inference && model?.name) || effective ||
    (!inference && inherited ? t('自动匹配') : undefined)
  const summary = [effective, plan.targets.length > 1 && t('另有 {{n}} 项备用', { n: plan.targets.length - 1 }), warnings].filter(Boolean).join(' · ')
  const source = blocked || inherited ? inheritedName : choice.tier ? t(tiers[choice.tier]) : inference ? configured?.channel : undefined
  const value = choice.target ? targetId(choice.target) : choice.groupId ? groupId(choice.groupId)
    : choice.tier ? 'tier:' + choice.tier : choice.mode
  const choose = (value: string) => {
    const target = candidates.find(item => targetId(item) === value)
    const group = settings.groups.find(item => groupId(item.id) === value)
    const tier = modelTiers.find(id => 'tier:' + id === value)
    const base = { ...scope, ...(choice.localOnly && { localOnly: true }), ...(choice.thinkingTier && { thinkingTier: choice.thinkingTier }) }
    update(target ? { ...base, mode: 'model', target: toTarget(target) }
      : group ? { ...base, mode: 'group', groupId: group.id }
        : tier ? { ...base, mode: 'tier', tier } : { ...base, mode: value === 'off' ? 'off' : 'inherit' })
  }
  const tierLabel = (tier: ModelTier) => {
    const target = settings.modelTiers?.[tier]
    const model = target && findModel(scopedModels, target)
    return <option key={tier} disabled={!model || !!model.unavailable || plan.localOnly && !model.local}
      value={'tier:' + tier}>{t(tiers[tier])} · {target ? model ? modelLabel(model) : missing(target) : t('未指定')}</option>
  }
  const levels = [...new Set(plan.targets.flatMap(target => findModel(scopedModels, target)?.supportedTiers ?? []))]
  return <AuxiliaryModelRow rowId={rowId(scope)} label={label} name={name} source={source}
    locate={blocked || inherited ? locate : choice.tier ? showTiers : undefined} applied={applied} summary={summary}
    warning={warnings} value={value} onChange={choose} localOnly={plan.localOnly} disabled={blocked}
    reset={!inherited && !blocked ? () => choose('inherit') : undefined}
    resetLabel={t('恢复跟随{{source}}', { source: inheritedName })}
    details={!disabled && kind !== 'document.ocr' && <>
      <div className="aux-flex">
        <button type="button" className="aux-local" role="switch" aria-checked={plan.localOnly}
          disabled={parent.localOnly} aria-label={name + ' · ' + t('仅本机处理')} onClick={() => update({ ...choice, localOnly: !plan.localOnly })}>
          <span />{t(parent.localOnly ? '仅本机处理受上级限制' : '仅本机处理')}
        </button>
        {inference && !!plan.targets.length && <TierPicker name={name} levelsAllowed={levels} value={choice.thinkingTier}
          inherited={choice.mode !== 'model'} change={thinkingTier => update({ ...choice, thinkingTier })} />}
        {issue && <a href={'#' + channelUrl(model)}>{t('管理渠道')}</a>}
      </div>
      {inference && plan.targets.map((target, index) => <div key={targetId(target)} className="aux-target">
        <span>{entryLabel(t, index)} · {missing(target)}</span>
        <TargetStatus key={JSON.stringify([target, plan.localOnly, findModel(scopedModels, target)])} target={target}
          model={findModel(scopedModels, target)} localOnly={plan.localOnly} showTier />
      </div>)}
    </>}>
    <option value="inherit">{t('跟随{{source}}', { source: inheritedName })}</option>
    <option value="off">{t('已关闭')}</option>
    {choice.target && (!candidates.some(item => targetId(item) === value) || inference && configured?.hidden)
      && <option value={value} disabled>{t('配置失效')} · {missing(choice.target)}</option>}
    {choice.groupId && !group && <option value={value} disabled>{t('配置失效')} · {choice.groupId}</option>}
    {inference && <optgroup label={t('模型档位')}>{modelTiers.map(tierLabel)}</optgroup>}
    {inference && !!settings.groups.length && <optgroup label={t('模型组合')}>{settings.groups.map(item =>
      <option key={item.id} value={groupId(item.id)}>{item.name || t('组合名称')}</option>)}</optgroup>}
    {!!candidates.length && <optgroup label={t('直连模型')}>
      {inference ? <ModelOptions models={scopedModels} localOnly={plan.localOnly} /> : media.map(target =>
        <option key={targetId(target)} disabled={plan.localOnly && !target.local} value={targetId(target)}>{mediaLabel(target)}</option>)}
    </optgroup>}
  </AuxiliaryModelRow>
}

type PluginProps = RouteProps & { installationId?: string; jump(url: string): void; showTiers(): void; onOpenSource?: ((tab: PluginRouteTarget) => void) | undefined }

export function PluginModelRoutes(props: PluginProps) {
  const t = useAuxiliaryText()
  const { search } = useLocation()
  const { installationId: filter, settings, disabled, jump, showTiers } = props
  const root = useRef<HTMLDivElement>(null)
  const [registered, setRegistered] = useState<BackgroundTaskInfo[]>()
  const [error, setError] = useState(false)
  const [extra, setExtra] = useState<Capability[]>([])
  useEffect(() => {
    let revision = 0
    const refresh = () => {
      const request = ++revision
      void readBackgroundTasks().then(rows => {
        if (request !== revision) return
        setError(false)
        setRegistered(rows)
      }).catch(() => { if (request === revision) setError(true) })
    }
    refresh()
    const stop = window.workbench.onBackgroundTasksChanged?.(refresh)
    const detach = window.workbench.onExtensionsChanged?.(refresh)
    return () => { revision++; stop?.(); detach?.() }
  }, [])
  const plugins = sections(props, registered ?? [])
  const shown = [...plugins].filter(([id]) => !filter || id === filter)
  const active = routedCapabilities.filter(kind => inferenceCapabilities.some(k => k === kind)
    || extra.includes(kind) || settings.routes?.some(row => !row.installationId && row.capability === kind))
  const others = routedCapabilities.filter(kind => !active.includes(kind))
  const query = new URLSearchParams(search)
  const requested = query.get('installationId')
  const taskId = query.get('taskId')
  const requestedKind = query.get('capability')
  const focusKind = requestedKind || registered?.find(row => row.installationId === requested && row.id === taskId)?.capability
    || requested && plugins.get(requested)?.kinds.keys().next().value
  const requestedRow = focusKind && rowId({ capability: focusKind, installationId: requested ?? undefined, taskId: taskId ?? undefined })
  const ready = registered !== undefined
  useEffect(() => {
    if (!filter && requestedRow && ready) locateAuxiliaryRow(root.current, requestedRow)
  }, [filter, requestedRow, ready])
  const locate = (scope: CapabilityScope) => {
    if (filter && !scope.installationId) jump(pluginURL + '&capability=' + encodeURIComponent(scope.capability))
    else locateAuxiliaryRow(root.current, rowId(scope))
  }
  const source = (kind: Capability) => {
    const [text, tab] = defaultsByKind[kind]
    const open = () => {
      if (!tab) return
      if (props.onOpenSource) props.onOpenSource(tab)
      else jump('/agent?section=route&tab=' + tab)
    }
    return { inheritedName: t(text), ...(tab && { locate: open }) }
  }
  const hint = t('能力路由中的模型按用途分配，插件未单独指定时跟随这里。')
  return <div ref={root}>
    {error && <p role="alert" className="aux-error">{t('无法读取插件任务')}</p>}
    {!filter && <>
      <div className="aux-flex aux-section-heading">
        <h2>{t('插件通用设置')}</h2>
        {!!others.length && <ThemedSelect className="aux-kind" value="" aria-label={t('添加用途')} onChange={event => {
          const kind = others.find(item => item === event.currentTarget.value)
          if (kind) setExtra([...extra, kind])
        }}>
          <option value="" disabled>{t('添加用途')}</option>
          {others.map(id => <option key={id} value={id}>{t(capabilityNames[id])}</option>)}
        </ThemedSelect>}
        <button type="button" className="aux-icon" aria-label={hint} data-hbs-tooltip={hint}><Info size={15} /></button>
      </div>
      <fieldset className="aux-route" disabled={disabled}>{active.map(kind => {
        const label = t(capabilityNames[kind])
        return <RouteRow key={kind} entry={{ title: label, scope: { capability: kind } }} data={props}
          label={label} name={label} {...source(kind)} showTiers={showTiers} />
      })}</fieldset>
    </>}
    {registered && !shown.length && <p>{t('暂无可用的插件任务')}</p>}
    {shown.map(([installationId, plugin]) => <div key={installationId}>
      {!filter && <div className="aux-section-heading aux-flex"><h2>{plugin.name}</h2>
        <button type="button" className="aux-new" onClick={() => jump('/plugins?tab=installed&plugin=' + encodeURIComponent(installationId))}>
          {t('插件设置')} <ArrowUpRight size={14} />
        </button>
      </div>}
      {[...plugin.kinds].map(([kind, entries]) => {
        const caption = t(capabilityNames[kind])
        const label = entries.size ? t('插件默认') : caption
        const scope = { capability: kind, installationId }
        const name = [plugin.name, caption]
        return <fieldset key={kind} className="aux-route" disabled={disabled}>
          {plugin.kinds.size > 1 && !!entries.size && <legend>{caption}</legend>}
          <RouteRow entry={{ title: label, scope }} data={props} label={label} name={(label === caption ? name : [...name, label]).join(' · ')}
            {...(active.includes(kind)
              ? { inheritedName: t('通用 · {{purpose}}', { purpose: caption }), locate: () => locate({ capability: kind }) }
              : source(kind))} showTiers={showTiers} />
          {[...entries].map(([key, entry]) => {
            const prefix = plugin.name + ' · '
            const title = entry.title.startsWith(prefix) ? entry.title.slice(prefix.length) : entry.title
            return <RouteRow key={key} entry={entry} data={props} label={title} name={[...name, title].join(' · ')}
              inheritedName={t('插件默认')} locate={() => locate(scope)} showTiers={showTiers} />
          })}
        </fieldset>
      })}
    </div>)}
  </div>
}
