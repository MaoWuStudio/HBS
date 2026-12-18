// SPDX-License-Identifier: MPL-2.0
import type { AssetEnvelope, AssetStoreScope } from '../assets/assetContracts'
import { formatChatSkillCommand } from '../assets/chatSkillCommand'
import { expandComposerCommandTemplate } from './composerCommandMatching'
import { parsePersonalAutomationAction, type PersonalAutomationAction } from './personalAutomation'

export const personalHosts = [
  'predict',
  'compact',
  'model',
  'context',
  'usage',
  'config',
  'help',
  'goal',
  'mcp',
] as const
export const personalPlacements = ['slash', 'shortcut', 'composer-bar', 'composer-menu', 'context-bar'] as const
export type PersonalCommandAction =
  | { kind: 'template'; template: string }
  | { kind: 'skill'; scope: AssetStoreScope; skillId: string; template: string }
  | { kind: 'host'; id: (typeof personalHosts)[number] }
  | { kind: 'extension'; packageId: string; actionId: string }
  | { kind: 'workflow'; workflowId: string; operation: 'pause' | 'resume' | 'cancel' | 'rerun' }
  | PersonalAutomationAction

export interface PersonalCommandAsset extends AssetEnvelope {
  kind: 'personal-command'
  scope: 'workspace' | 'global'
  source: 'local' | 'imported'
  aliases: string[]
  parameters: { name: string; required?: boolean; default?: string }[]
  input: 'draft' | 'selection' | 'arguments' | 'none'
  output: 'draft' | 'submit' | 'owner'
  triggers: ('manual' | 'schedule' | 'event')[]
  placements: (typeof personalPlacements)[number][]
  shareable?: boolean
  action: PersonalCommandAction
}
export type PersonalCommandItem = { asset: PersonalCommandAsset; revision: string }
export type PersonalCommandList = { items: PersonalCommandItem[]; errors: string[] }
export type PersonalQuery = { workspacePath: string | null; sessionId?: string | null }
export type PersonalEdit = {
  workspacePath: string | null
  id: string
  expectedRevision: string | null
  asset: PersonalCommandAsset | null
}

function check(value: unknown, message = '个人命令声明无效'): asserts value {
  if (!value) throw new Error(message)
}
function object(value: unknown, fields?: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  if (fields) for (const key of Object.keys(value)) check(fields.includes(key), '不支持字段 ' + key)
}
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !/[\r\n]/u.test(value)
function list<T extends string>(value: unknown, options?: readonly T[]): T[] {
  check(
    Array.isArray(value) &&
      value.every((item) => text(item) && (!options || options.includes(item as T))) &&
      new Set(value).size === value.length,
  )
  return value
}
export function personalAssetId(value: unknown): string {
  check(text(value) && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*[a-zA-Z0-9_]$|^[a-zA-Z0-9_]$/u.test(value), '命令 ID 无效')
  return value
}
function parseAction(value: unknown): PersonalCommandAction {
  object(value)
  switch (value.kind) {
    case 'template':
      object(value, ['kind', 'template'])
      check(typeof value.template === 'string' && value.template.trim(), '请填写模板')
      return { kind: 'template', template: value.template }
    case 'skill':
      object(value, ['kind', 'scope', 'skillId', 'template'])
      check(
        text(value.skillId) &&
          ['workspace', 'profile', 'system'].includes(String(value.scope)) &&
          typeof value.scope === 'string' &&
          typeof value.template === 'string',
      )
      return { kind: 'skill', skillId: value.skillId, scope: value.scope as AssetStoreScope, template: value.template }
    case 'host':
      object(value, ['kind', 'id'])
      check(
        personalHosts.some((id) => id === value.id),
        '宿主动作不可用',
      )
      return { kind: 'host', id: value.id as (typeof personalHosts)[number] }
    case 'extension':
      object(value, ['kind', 'packageId', 'actionId'])
      check(text(value.packageId) && text(value.actionId), '请指定插件与动作')
      return { kind: 'extension', packageId: value.packageId, actionId: value.actionId }
    case 'workflow':
      object(value, ['kind', 'workflowId', 'operation'])
      check(
        typeof value.workflowId === 'string' &&
          (value.operation === 'pause' ||
            value.operation === 'resume' ||
            value.operation === 'cancel' ||
            value.operation === 'rerun'),
        '请指定当前会话内已有的工作流',
      )
      return { kind: 'workflow', workflowId: value.workflowId, operation: value.operation }
    default:
      return parsePersonalAutomationAction(value)
  }
}

/** A command stores intent. It never carries an authorization, raw invocation or callback. */
export function parsePersonalCommand(raw: unknown): PersonalCommandAsset {
  object(raw, [
    'id',
    'kind',
    'version',
    'schemaVersion',
    'scope',
    'name',
    'description',
    'enabled',
    'source',
    'aliases',
    'parameters',
    'action',
    'input',
    'output',
    'triggers',
    'placements',
    'shareable',
    'updatedAt',
  ])
  check(raw.kind === 'personal-command' && raw.schemaVersion === 1 && text(raw.version))
  const id = personalAssetId(raw.id)
  check(raw.scope === 'workspace' || raw.scope === 'global')
  check(raw.source === 'local' || raw.source === 'imported')
  check(typeof raw.enabled === 'boolean' && (raw.shareable === undefined || typeof raw.shareable === 'boolean'))
  check(raw.updatedAt === undefined || text(raw.updatedAt))
  check(text(raw.name) && (raw.description === undefined || typeof raw.description === 'string'), '请填写名称')
  const aliases = list(raw.aliases)
  check(
    aliases.every((alias) => !/[\s:：/／]/u.test(alias.normalize('NFKC'))),
    '短命令不能包含空格、冒号或斜杠',
  )
  const action = parseAction(raw.action)
  if (action.kind === 'workflow' && raw.enabled) check(text(action.workflowId), '请先绑定当前会话工作流')
  if (action.kind === 'automation' && raw.enabled) check(text(action.taskId), '请先绑定本机巡检计划')
  check(Array.isArray(raw.parameters))
  const parameters = raw.parameters.map((value: unknown) => {
    object(value, ['name', 'required', 'default'])
    check(
      text(value.name) &&
        !/[\s{}]/u.test(value.name) &&
        (value.required === undefined || typeof value.required === 'boolean') &&
        (value.default === undefined || typeof value.default === 'string'),
      '参数格式无效',
    )
    return {
      name: value.name,
      ...(value.required !== undefined && { required: value.required }),
      ...(value.default !== undefined && { default: value.default }),
    }
  })
  check(new Set(parameters.map((p) => p.name)).size === parameters.length, '参数名称重复')
  const { input, output } = raw
  const writesText = action.kind === 'template' || action.kind === 'skill'
  check(input === 'none' || input === 'draft' || input === 'selection' || input === 'arguments')
  check(output === 'owner' || output === 'draft' || output === 'submit')
  check(writesText ? output !== 'owner' : output === 'owner')
  check(
    (writesText || action.kind === 'capability' || input === 'none') &&
      (!parameters.length || (writesText && input === 'arguments')),
    '请核对输入来源及参数',
  )
  const triggers = list(raw.triggers, ['manual', 'schedule', 'event'] as const)
  check(triggers.includes('manual'))
  if (triggers.length > 1) {
    check(input !== 'draft' && input !== 'selection', '自动执行不能依赖当前输入框')
    check(
      action.kind === 'background' ||
        action.kind === 'capability' ||
        (action.kind === 'automation' && !triggers.includes('event')),
      '此操作不支持所选触发方式',
    )
  }
  const placements = list(raw.placements, personalPlacements)
  check(placements.length, '请至少保留一个入口')
  const result: PersonalCommandAsset = {
    id,
    name: raw.name,
    description: raw.description ?? '',
    version: raw.version,
    scope: raw.scope,
    source: raw.source,
    kind: 'personal-command',
    schemaVersion: 1,
    enabled: raw.enabled,
    aliases,
    parameters,
    input,
    output,
    placements,
    triggers,
    action,
    ...(raw.updatedAt !== undefined && { updatedAt: raw.updatedAt }),
    ...(raw.shareable === true && { shareable: true }),
  }
  if (raw.shareable) {
    check(
      action.kind === 'template' &&
        output === 'draft' &&
        (input === 'none' || input === 'arguments') &&
        result.scope === 'global',
      '仅个人范围的不读取草稿或选区的纯文本模板可共享',
    )
    assertShareable(result)
  }
  return result
}

export function personalCommandId(asset: PersonalCommandAsset) {
  return 'personal:' + (asset.scope === 'global' ? 'profile' : 'workspace') + ':' + asset.id
}
export function expandPersonalCommand(
  asset: PersonalCommandAsset,
  args: string,
  context: { draft: string; selection: string },
) {
  const input = asset.input === 'none' ? '' : asset.input === 'arguments' ? args : context[asset.input]
  if (asset.input === 'selection' && !input) throw new Error('请先选择文本')
  const { action } = asset
  if (action.kind !== 'skill' && action.kind !== 'template') return input
  const text = expandComposerCommandTemplate(action.template, input, asset.parameters)
  return action.kind === 'skill' ? formatChatSkillCommand(action.skillId, action.scope) + text : text
}

// Only the declared template and public symbols are transferable. Private bindings are rebuilt locally.
const privateLocation =
  /(?:[a-z]:[\\/]|[\\/]{2}|\b(?:file|data|hbs[-\w]*):|(?:^|[\s"'(])(?:~?\/[^\s/]+\/|~\\)|%(?:appdata|userprofile|localappdata)%|\$HOME[\\/])/iu
const privateAssignment =
  /(?:api[-_ ]?key|(?:access|refresh|auth|id)[-_ ]?token|token|password|authorization|oauth|cookie|secret|private[-_ ]?key|account(?:Id)?|sessionId|leaseId|runId|installationId|账号|账户|密钥|令牌|密码)["']?\s*[:=]/iu
const privateLiteral =
  /(?:[\w.+-]+@[\w.-]+\.\w+|\bbearer\s+|\b(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|xox[baprs]-|(?:AKIA|ASIA)[A-Z0-9]{12}|eyJ[\w-]{6,}\.)[\w.-]+|-----BEGIN [^-]*PRIVATE KEY)/iu
function assertShareable(value: unknown) {
  if (typeof value === 'string') {
    const plain = value.normalize('NFKC')
    check(
      !privateLocation.test(plain) && !privateAssignment.test(plain) && !privateLiteral.test(plain),
      '分享前请移除账号、凭据和本地路径',
    )
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) assertShareable(item)
  }
}
export function sharedPersonalTemplate(asset: PersonalCommandAsset, args: string): string {
  const item = parsePersonalCommand(asset)
  check(item.enabled && item.shareable, '模板未共享或已停用')
  const text = expandPersonalCommand(item, args, { draft: '', selection: '' })
  assertShareable(text)
  return text
}
export function exportPersonalCommand(asset: PersonalCommandAsset): string {
  const {
    id: _id,
    updatedAt: _time,
    shareable: _share,
    source: _source,
    enabled: _enabled,
    scope: _scope,
    ...value
  } = parsePersonalCommand(asset)
  const action = value.action
  const portable = {
    ...value,
    triggers: ['manual'],
    output: value.output === 'submit' ? 'draft' : value.output,
    action:
      action.kind === 'workflow'
        ? { ...action, workflowId: '' }
        : action.kind === 'automation'
          ? { ...action, taskId: '' }
          : action,
  }
  assertShareable(portable)
  return JSON.stringify(portable, null, 2)
}
export function importPersonalCommand(
  raw: string,
  id: string,
  scope: PersonalCommandAsset['scope'],
): PersonalCommandAsset {
  const value: unknown = JSON.parse(raw)
  object(value, [
    'kind',
    'schemaVersion',
    'version',
    'name',
    'description',
    'aliases',
    'parameters',
    'action',
    'input',
    'output',
    'placements',
    'triggers',
  ])
  assertShareable(value)
  const item = parsePersonalCommand({
    ...value,
    id,
    scope,
    source: 'imported',
    enabled: false,
    triggers: ['manual'],
    ...(value.output === 'submit' && { output: 'draft' }),
  })
  if (item.action.kind === 'workflow') item.action.workflowId = ''
  if (item.action.kind === 'automation') item.action.taskId = ''
  return item
}
