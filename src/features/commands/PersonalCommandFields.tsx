// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useStageWorkflows } from '@/features/agent/useStageWorkflows'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import {
  personalHosts,
  personalPlacements,
  type PersonalCommandAction,
  type PersonalCommandAsset,
} from '@shared/commands/personalCommands'

type Kind = PersonalCommandAction['kind']
export const kinds: Record<Kind, string> = {
  template: '文本模板',
  skill: '技能',
  host: '宿主动作',
  extension: '插件动作',
  workflow: '工作流',
  capability: '共享能力',
  background: '后台任务',
  automation: '巡检',
}
const placeLabels = {
  slash: '斜杠',
  shortcut: '快捷键',
  'composer-bar': '输入器',
  'composer-menu': '加号菜单',
  'context-bar': '上下文栏',
}
const inputLabels = { none: '无需输入', selection: '选区', draft: '草稿', arguments: '命令参数' }
const workflowLabels = { rerun: '重新运行', resume: '继续', pause: '暂停', cancel: '取消' }
const hostLabels = {
  predict: '预测',
  compact: '压缩',
  model: '模型',
  context: '上下文',
  usage: '用量',
  config: '设置',
  help: '帮助',
  goal: '目标',
  mcp: 'MCP',
}
const keyed = <T extends string>(record: Record<T, string>) => Object.keys(record) as T[]
function replacement(kind: Kind): Partial<PersonalCommandAsset> {
  const defaults: Record<Kind, PersonalCommandAction> = {
    template: { kind: 'template', template: '$ARGUMENTS' },
    skill: { kind: 'skill', scope: 'profile', skillId: '', template: '$ARGUMENTS' },
    host: { kind: 'host', id: 'model' },
    extension: { kind: 'extension', packageId: '', actionId: '' },
    workflow: { kind: 'workflow', workflowId: '', operation: 'rerun' },
    capability: { kind: 'capability', name: '', version: 1 },
    background: { kind: 'background', packageId: '', taskId: '' },
    automation: { kind: 'automation', packageId: '', taskId: '' },
  }
  const template = kind === 'template' || kind === 'skill'
  return {
    action: defaults[kind],
    parameters: [],
    triggers: ['manual'],
    shareable: false,
    input: template || kind === 'capability' ? 'arguments' : 'none',
    output: template ? 'draft' : 'owner',
  }
}
export function newPersonalCommand(scope: PersonalCommandAsset['scope']): PersonalCommandAsset {
  return {
    id: crypto.randomUUID(),
    kind: 'personal-command',
    schemaVersion: 1,
    version: '1.0.0',
    name: '',
    source: 'local',
    enabled: true,
    aliases: [],
    parameters: [],
    placements: ['slash', 'shortcut', 'composer-menu', 'composer-bar'],
    triggers: ['manual'],
    scope,
    input: 'arguments',
    output: 'draft',
    action: { kind: 'template', template: '$ARGUMENTS' },
  }
}

export function CommandToggle({
  value,
  change,
  children,
}: {
  value: boolean
  change(value: boolean): void
  children: ReactNode
}) {
  return (
    <button type="button" className="pc-toggle" role="switch" aria-checked={value} onClick={() => change(!value)}>
      {children}
    </button>
  )
}
function nextParameterName(parameters: PersonalCommandAsset['parameters']) {
  const names = new Set(parameters.map(parameter => parameter.name))
  let index = 1
  while (names.has(`arg${index}`)) index++
  return `arg${index}`
}

function toggle<T>(list: T[], item: T) {
  return list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item]
}

export function PersonalCommandFields({
  asset,
  patch,
  skills,
  sessionId,
}: {
  asset: PersonalCommandAsset
  patch(update: Partial<PersonalCommandAsset>): void
  skills: readonly AssetInventoryEntry<SkillAsset>[]
  sessionId: string | null
}) {
  const t = useAgentToolsText()
  const { action } = asset
  const { extensions } = useInstalledExtensions()
  const workflows = useStageWorkflows(sessionId, action.kind === 'workflow')
  const choices = extensions
    .filter((e) => e.enabled)
    .flatMap((ext) =>
      ext.contributes.actions.map((item) => ({
        label: ext.name + ' · ' + item.label,
        value: JSON.stringify([ext.packageId, item.id]),
        packageId: ext.packageId,
        actionId: item.id,
      })),
    )
  const template = action.kind === 'skill' || action.kind === 'template'
  const automatable = action.kind === 'capability' || action.kind === 'background' || action.kind === 'automation'
  const aliases = asset.aliases.join(' ')
  return (
    <>
      <div className="pc-grid">
        <label>
          {t('名称')}
          <input value={asset.name} onChange={(e) => patch({ name: e.target.value })} />
        </label>
        <label>
          {t('短命令')}
          <input
            placeholder={t('多个名称用空格隔开')}
            value={aliases}
            onChange={(e) => patch({ aliases: e.target.value.split(/[\s,，]+/u) })}
            onBlur={() => patch({ aliases: asset.aliases.filter(Boolean) })}
          />
        </label>
        <label>
          {t('操作类型')}
          <ThemedSelect value={action.kind} onChange={(e) => patch(replacement(e.target.value as Kind))}>
            {keyed(kinds).map((k) => (
              <option key={k} value={k}>
                {t(kinds[k])}
              </option>
            ))}
          </ThemedSelect>
        </label>
        {action.kind === 'host' && (
          <label>
            {t('宿主动作')}
            <ThemedSelect
              value={action.id}
              onChange={(e) => patch({ action: { ...action, id: e.target.value as typeof action.id } })}
            >
              {personalHosts.map((id) => (
                <option key={id} value={id}>
                  {t(hostLabels[id])}
                </option>
              ))}
            </ThemedSelect>
          </label>
        )}
        {action.kind === 'skill' && (
          <label>
            {t('指定技能')}
            <ThemedSelect
              value={JSON.stringify([action.scope, action.skillId])}
              onChange={(e) => {
                const choice = skills.find((item) => JSON.stringify([item.scope, item.asset.id]) === e.target.value)
                if (choice) patch({ action: { ...action, scope: choice.scope, skillId: choice.asset.id } })
              }}
            >
              <option value="">{t('请选择')}</option>
              {skills
                .filter((item) => item.asset.enabled && !item.availabilityError)
                .map(({ scope, asset: item }) => (
                  <option key={scope + item.id} value={JSON.stringify([scope, item.id])}>
                    {item.name} · {scope} / {item.id}
                  </option>
                ))}
            </ThemedSelect>
          </label>
        )}
        {action.kind === 'extension' && (
          <label>
            {t('插件动作')}
            <ThemedSelect
              value={JSON.stringify([action.packageId, action.actionId])}
              onChange={(e) => {
                const choice = choices.find((item) => item.value === e.target.value)
                if (choice) patch({ action: { ...action, packageId: choice.packageId, actionId: choice.actionId } })
              }}
            >
              <option value="">{t('请选择')}</option>
              {choices.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </ThemedSelect>
          </label>
        )}
        {action.kind === 'workflow' && (
          <>
            <label>
              {t('会话工作流')}
              <ThemedSelect
                value={action.workflowId}
                onChange={(e) => patch({ action: { ...action, workflowId: e.target.value } })}
              >
                <option value="">{t('请选择')}</option>
                {workflows.workflows
                  .filter((w) => w.parentSessionId === sessionId && w.parentTurnId)
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.definition.title} · {w.status}
                    </option>
                  ))}
              </ThemedSelect>
            </label>
            <label>
              {t('操作')}
              <ThemedSelect
                value={action.operation}
                onChange={(e) => patch({ action: { ...action, operation: e.target.value as typeof action.operation } })}
              >
                {keyed(workflowLabels).map((k) => (
                  <option key={k} value={k}>
                    {t(workflowLabels[k])}
                  </option>
                ))}
              </ThemedSelect>
            </label>
            {!workflows.workflows.some(
              (w) => w.id === action.workflowId && w.parentSessionId === sessionId && w.parentTurnId,
            ) && <small>{workflows.error || t('请绑定此会话已有的工作流')}</small>}
          </>
        )}
        {action.kind === 'capability' && (
          <label>
            {t('能力名称')}
            <input
              value={action.name}
              placeholder="text.extract"
              onChange={(e) => patch({ action: { ...action, name: e.target.value } })}
            />
          </label>
        )}
        {(action.kind === 'background' || action.kind === 'automation') && (
          <>
            <label>
              {t('插件包 ID')}
              <input
                value={action.packageId}
                onChange={(e) => patch({ action: { ...action, packageId: e.target.value } })}
              />
            </label>
            <label>
              {t('任务 ID')}
              <input value={action.taskId} onChange={(e) => patch({ action: { ...action, taskId: e.target.value } })} />
            </label>
          </>
        )}
        {(template || action.kind === 'capability') && (
          <label>
            {t('输入来源')}
            <ThemedSelect
              value={asset.input}
              onChange={(e) => {
                const input = e.target.value as PersonalCommandAsset['input']
                patch({
                  input,
                  ...(input !== 'arguments' && { parameters: [] }),
                  ...(input === 'selection' || input === 'draft' ? { triggers: ['manual'], shareable: false } : {}),
                })
              }}
            >
              {keyed(inputLabels).map((k) => (
                <option key={k} value={k}>
                  {t(inputLabels[k])}
                </option>
              ))}
            </ThemedSelect>
          </label>
        )}
      </div>
      {template && (
        <label>
          {t('模板')}
          <textarea
            rows={4}
            value={action.template}
            onChange={(e) => patch({ action: { ...action, template: e.target.value } })}
          />
          <small>{t('$ARGUMENTS 保留原文，$1 到 $9 引用位置参数。')}</small>
        </label>
      )}
      <div className="pc-row">
        <CommandToggle value={asset.enabled} change={(enabled) => patch({ enabled })}>
          {t('启用')}
        </CommandToggle>
        {template && (
          <CommandToggle
            value={asset.output === 'submit'}
            change={(submit) => patch({ output: submit ? 'submit' : 'draft', shareable: false })}
          >
            {t('执行时立即发送')}
          </CommandToggle>
        )}
        {action.kind === 'template' &&
          asset.scope === 'global' &&
          asset.output === 'draft' &&
          (asset.input === 'arguments' || asset.input === 'none') && (
            <CommandToggle value={!!asset.shareable} change={(shareable) => patch({ shareable })}>
              {t('允许插件与秘书选用此模板')}
            </CommandToggle>
          )}
      </div>
      {asset.shareable && <small>{t('共享前请检查名称、模板和参数中是否包含个人信息。')}</small>}
      {template && asset.input === 'arguments' && (
        <details open={!!asset.parameters.length}>
          <summary>{t('参数与默认值')}</summary>
          {asset.parameters.map((item, index) => {
            const update = (delta: Partial<typeof item>) =>
              patch({ parameters: asset.parameters.map((value, i) => (i === index ? { ...item, ...delta } : value)) })
            return (
              <div key={index} className="pc-row">
                <input
                  aria-label={t('参数名称')}
                  placeholder={t('参数名称')}
                  value={item.name}
                  onChange={(e) => update({ name: e.target.value })}
                />
                <input
                  aria-label={t('默认值')}
                  placeholder={t('默认值')}
                  value={item.default ?? ''}
                  onChange={(e) => update({ default: e.target.value })}
                />
                <CommandToggle value={!!item.required} change={(required) => update({ required })}>
                  {t('必填')}
                </CommandToggle>
                <button
                  type="button"
                  onClick={() => patch({ parameters: asset.parameters.filter((_, i) => i !== index) })}
                >
                  {t('移除')}
                </button>
              </div>
            )
          })}
          <button
            type="button"
            onClick={() =>
              patch({ parameters: [...asset.parameters, { name: nextParameterName(asset.parameters) }] })
            }
          >
            {t('添加参数')}
          </button>
        </details>
      )}
      <details>
        <summary>{t('说明与允许入口')}</summary>
        <label>
          {t('说明')}
          <input value={asset.description ?? ''} onChange={(e) => patch({ description: e.target.value })} />
        </label>
        <div className="pc-row">
          {personalPlacements.map((item) => (
            <CommandToggle
              key={item}
              value={asset.placements.includes(item)}
              change={() => patch({ placements: toggle(asset.placements, item) })}
            >
              {t(placeLabels[item])}
            </CommandToggle>
          ))}
        </div>
      </details>
      {automatable && asset.input !== 'draft' && asset.input !== 'selection' && (
        <div className="pc-row">
          <CommandToggle
            value={asset.triggers.includes('schedule')}
            change={() => patch({ triggers: toggle(asset.triggers, 'schedule') })}
          >
            {t('允许绑定定时')}
          </CommandToggle>
          {action.kind !== 'automation' && (
            <CommandToggle
              value={asset.triggers.includes('event')}
              change={() => patch({ triggers: toggle(asset.triggers, 'event') })}
            >
              {t('允许绑定事件')}
            </CommandToggle>
          )}
        </div>
      )}
    </>
  )
}
