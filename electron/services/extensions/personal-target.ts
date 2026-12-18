// SPDX-License-Identifier: MPL-2.0
import type { PersonalCommandAsset } from '@shared/commands/personalCommands'
import type { PersonalAutomationInfo, PersonalPolicy } from '@shared/commands/personalAutomation'
import { capabilityPlan } from '@shared/providers/auxiliaryRouting'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { loadConfig } from '../config/config-store'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { originalPluginTarget, routeStamp } from '../providers/auxiliary-models'
import { taskAuthority } from '../secretary/task-authority'
import { scheduler, scheduled } from './background-continuity'
import { backgroundStore, enqueue } from './background-runtime'
import { digest, registrations } from './background-store'
import { capabilityView } from './capability-registry'
import { grant } from './capability-management'
import { capabilityStore } from './capability-store'
import { publicData } from './capability-service'
import { ensure, validateShape } from './capability-contract'
import { getExtensionManager } from './extension-manager-instance'
import { automationStore } from './plugin-automation-store'
import { automationRequest, deliverPluginAutomation } from './plugin-automations'
import {
  executePublicCapability,
  inspectPublicCapability,
  publicGrantIdentity,
  publicUsage,
} from './public-capabilities'
import type { Attempt, Binding } from './personal-automation-store'

export function semantics(asset: PersonalCommandAsset) {
  return digest([
    asset.scope,
    asset.source,
    asset.id,
    asset.version,
    asset.action,
    asset.input,
    asset.output,
    asset.parameters,
    [...asset.triggers].sort(),
  ])
}

interface Operation {
  attempt: Attempt
  input: string
  signal: AbortSignal
  current(): void
  submitted(): void
  workspacePath: string | null
}
export interface Target {
  key: string
  installations: string[]
  objectRevision?: number
  effect: string
  options: PersonalAutomationInfo['options']
  reason?: string
  nextAt?: number
  authorized(binding: Binding): boolean
  bind?(): string
  run(request: Operation): Promise<unknown>
}

function modelRoute(installationId: string, taskId: string, capability: string, localOnly: boolean) {
  const cfg = loadConfig()
  const route = capabilityPlan(
    storedAuxiliarySettings(cfg.auxiliaryRouting),
    { installationId, taskId, capability },
    originalPluginTarget(cfg),
    localOnly,
  )
  return { route, stamps: route.targets.map((t) => routeStamp(cfg, t.provider, t.modelId)) }
}

function dataFor(input: string) {
  const data: unknown = input.trim().startsWith('{') ? JSON.parse(input) : input ? { text: input } : {}
  ensure(isJsonObject(data), 'invalid_input')
  publicData(data)
  return data
}

function capabilityTarget(asset: PersonalCommandAsset, key: string, policy: PersonalPolicy): Target {
  const action = asset.action
  ensure(action.kind === 'capability' && !policy.objectId)
  const personal = { key, name: asset.name, semantics: semantics(asset), capability: action.name }
  const scope = {
    personal,
    installationId: '@personal:' + key,
    taskId: '',
    appId: '@personal',
    publicCapability: action.name,
  }
  const view = capabilityView(personal)
  const c = view.consumers.find((c) => c.installationId === scope.installationId)
  ensure(c)
  const options = view.options.filter((o) => c.options.includes(o.key))
  const selected = options.find((o) => o.key === policy.option)
  const p = selected?.provider
  const model =
    p && 'inference' in p.target && selected?.targetId
      ? modelRoute(selected.targetId, p.id, p.target.inference, !!policy.localOnly)
      : undefined
  const targetKey = digest([key, personal.semantics, selected?.key, selected?.revision, model, policy])
  const effects = { read: '读取', write: '写入', network: '联网', metered: '可能计费' }
  const effect = p
    ? [
        selected?.targetName,
        p.title,
        p.capability,
        p.version,
        p.effects.map((e) => effects[e]).join('、'),
        model?.route.targets.map((t) => t.provider + '/' + t.modelId).join(' → '),
        (policy.event || policy.schedule) && '仅使用已确认的固定参数',
      ]
        .filter(Boolean)
        .join(' · ')
    : action.name
  let reason = !selected
    ? options.length
      ? '请选择提供方'
      : '缺少可用的提供方'
    : (selected.reason ??
      model?.route.reason ??
      (policy.localOnly && p && 'server' in p.target ? '本机限制不允许未验证的服务' : undefined))
  if (p && (policy.event || policy.schedule)) {
    try {
      validateShape(p.inputSchema, dataFor(policy.data ?? ''))
    } catch {
      reason = '固定参数与提供方要求不符'
    }
  }
  return {
    key: targetKey,
    installations: [selected?.installationId, selected?.targetId].filter(
      (id): id is string => !!id && id !== '@profile',
    ),
    effect,
    reason,
    options: options.map((o) => ({ key: o.key, title: o.provider.title + ' · ' + o.targetName, reason: o.reason })),
    bind() {
      ensure(selected && !reason, reason)
      grant(view, {
        client: c.key,
        caller: c.revision,
        previous: c.selected,
        key: selected.key,
        revision: selected.revision,
        local: !!policy.localOnly,
        action: 'grant',
      })
      const route = inspectPublicCapability(scope)
      ensure(route.available, route.reason)
      return c.key
    },
    authorized(binding) {
      return (
        c.selected === selected?.key &&
        binding.grant === c.key &&
        !c.reason &&
        capabilityStore().get('grant', c.key)?.local === !!policy.localOnly &&
        inspectPublicCapability(scope).available
      )
    },
    async run({ attempt, input, signal, current, submitted, workspacePath }) {
      ensure(p)
      const data = dataFor(input)
      validateShape(p.inputSchema, data)
      const { trigger } = attempt
      const automated = trigger === 'event' || trigger === 'schedule'
      current()
      return executePublicCapability({
        ...scope,
        data,
        signal,
        assertCurrent: current,
        beforeWrite: submitted,
        usage: {
          ...publicUsage(scope),
          workspacePath,
          rootRunId: attempt.id,
          mode: automated ? 'background' : 'foreground',
          trigger: trigger === 'event' ? 'plugin_event' : trigger === 'trial' ? 'manual' : trigger,
        },
      })
    },
  }
}

function backgroundTarget(asset: PersonalCommandAsset, policy: PersonalPolicy): Target {
  const action = asset.action
  ensure(action.kind === 'background')
  const db = backgroundStore()
  const matches = registrations(db).filter((r) => r.packageId === action.packageId && r.definition.id === action.taskId)
  const reg = matches[0]
  ensure(matches.length === 1 && reg?.enabled && !reg.transitioning, '后台任务不可用，请检查安装和启用状态')
  const plan = db.plan(reg.binding)
  ensure(
    plan?.owner && !plan.suspension && !plan.paused && plan.owner.authority === reg.authority,
    '后台任务尚未授权或已暂停',
  )
  const d = reg.definition
  const grant = d.publicCapability
    ? publicGrantIdentity({
        installationId: reg.installationId,
        appId: d.appId,
        taskId: d.id,
        publicCapability: d.publicCapability,
        localOnly: plan.localOnly,
      })
    : undefined
  ensure(!d.publicCapability || grant, '任务的业务能力授权已变化')
  const schedule = asset.triggers.includes('schedule') ? scheduled(plan) : undefined
  const model = d.capability && modelRoute(reg.installationId, d.id, d.capability, plan.localOnly)
  const key = digest([
    reg.binding,
    reg.contract,
    reg.lineage,
    reg.executionDigest,
    plan.allowed,
    plan.localOnly,
    plan.notify,
    plan.scheduleId,
    plan.grantId,
    grant,
    model,
    policy,
  ])
  const source = policy.objectId && db.sources(reg.binding, policy.objectId)[0]
  const reason =
    !plan.allowed.includes('manual') ||
    (policy.event && !plan.allowed.includes('event')) ||
    (asset.triggers.includes('schedule') && !schedule)
      ? '需要先在后台任务中授权所选触发方式'
      : !source
        ? '请输入插件已登记的对象 ID'
        : undefined
  const effect = [
    reg.pluginTitle,
    d.title,
    d.version,
    policy.objectId && '对象 ' + policy.objectId,
    plan.localOnly ? '宿主仅用本机模型' : '可能联网或计费',
    d.service && '同包服务可能联网或写入',
    schedule && '沿用原任务计划',
    policy.event && '处理该对象的新修订',
  ]
    .filter(Boolean)
    .join(' · ')
  return {
    key,
    effect,
    installations: [reg.installationId],
    objectRevision: source ? source.revision : undefined,
    options: [],
    reason,
    nextAt: schedule?.nextRunAt,
    authorized: () => !reason,
    async run({ attempt, current }) {
      current()
      const runIds = enqueue(reg, attempt.trigger === 'event' ? 'event' : 'manual', policy.objectId)
      return {
        runIds,
        owner: reg.binding,
        message: runIds.length ? '已交给后台任务，结果与取消由原任务管理' : '该对象没有待处理的新修订',
      }
    },
  }
}

function automationTarget(asset: PersonalCommandAsset): Target {
  const action = asset.action
  ensure(action.kind === 'automation')
  const installed = getExtensionManager()
    .readWorkbenchInstallations()
    .filter((i) => i.installed && i.enabled && i.manifest.id === action.packageId)
  const i = installed[0]
  ensure(installed.length === 1 && !i.transitioning, '找不到唯一启用的插件')
  const store = automationStore()
  const task = scheduler().get('plugin-automation:' + i.id, action.taskId)
  ensure(task && task.status === 'active' && store.checkOwner(action.taskId, i), '巡检任务已暂停、不可用或需要重新授权')
  const stored = store.db
    .prepare('SELECT rule FROM plugin_automations WHERE installation=? AND id=?')
    .pluck()
    .get(i.id, task.id)
  ensure(stored === task.prompt)
  const rule: unknown = JSON.parse(task.prompt)
  ensure(isJsonObject(rule) && isJsonObject(rule.intent))
  const app = i.manifest.contributes.apps.find((a) => a.id === rule.appId)
  ensure(app?.capabilities?.automationsV1 === 'read-write', '巡检权限已变更')
  const req = app.serviceRequirements?.find((r) => r.capability === 'connectionsV1')
  const providers =
    req?.capability === 'connectionsV1'
      ? (req.providers ?? (['google', 'microsoft', 'github', 'email', 'mcp'] as const)).filter(
          (p) => Array.isArray(rule.providers) && rule.providers.includes(p),
        )
      : []
  const authority = taskAuthority(rule.authority, true)
  const effect = [
    i.manifest.name,
    task.title,
    String(rule.intent.source),
    JSON.stringify(authority),
    '真实读取授权资料，可能联网',
    asset.triggers.includes('schedule') && '沿用原计划',
  ]
    .filter(Boolean)
    .join(' · ')
  const key = digest([i.lineage, i.executionDigest, task.id, task.prompt, task.timing, providers])
  return {
    key,
    effect,
    installations: [i.id],
    options: [],
    nextAt: task.nextRunAt,
    authorized: () => true,
    async run({ attempt, signal, current }) {
      current()
      const assertCurrent = () => {
        current()
        const source = getExtensionManager()
          .readWorkbenchInstallations()
          .find((entry) => entry.id === i.id)
        ensure(
          source?.enabled &&
            source.generation === i.generation &&
            store.checkOwner(task.id, source) &&
            scheduler().get(task.sessionId, task.id)?.revision === task.revision,
          'target_changed',
        )
      }
      assertCurrent()
      if (attempt.trigger === 'trial') {
        const receipt = await automationRequest(
          {
            installationId: i.id,
            appId: app.id,
            signal,
            assertCurrent,
            browserAccess: rule.browserAccess === true && !!app.capabilities?.browserV1,
          },
          'read-write',
          { type: 'automations:dry-run', intent: rule.intent, authority },
          providers,
        )
        assertCurrent()
        return receipt
      }
      const run = 'personal:' + attempt.id
      ensure(deliverPluginAutomation(task, run, Date.now()))
      return { task: task.id, run, message: '已交给原巡检计划，结果以巡检回执为准' }
    },
  }
}

export function personalTarget(asset: PersonalCommandAsset, key: string, policy: PersonalPolicy): Target {
  ensure(!policy.event || asset.triggers.includes('event'), '该命令未声明事件触发')
  ensure(
    !policy.schedule || (asset.triggers.includes('schedule') && asset.action.kind === 'capability'),
    '请使用原任务的计划',
  )
  ensure(
    !policy.data ||
      (asset.action.kind === 'capability' && (policy.schedule || policy.event) && asset.input === 'arguments'),
    '自动参数需要明确的参数输入来源',
  )
  if (asset.action.kind === 'capability') return capabilityTarget(asset, key, policy)
  ensure(!policy.option && !policy.localOnly)
  if (asset.action.kind === 'background') return backgroundTarget(asset, policy)
  ensure(!policy.objectId && !policy.event)
  return automationTarget(asset)
}
