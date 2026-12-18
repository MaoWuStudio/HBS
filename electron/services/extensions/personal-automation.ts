// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { randomUUID } from 'node:crypto'
import { parsePersonalCommand, type PersonalCommandAsset } from '@shared/commands/personalCommands'
import type { PersonalAutomationInfo } from '@shared/commands/personalAutomation'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { onPersonalCommandChanged, readPersonalCommand } from '../assets/personal-command-store'
import { onDatabaseClosing } from '../persistence/database/app-database'
import { loadConfig, onCustomizationSafeModeChanged } from '../config/config-store'
import { getExtensionManager } from './extension-manager-instance'
import { scheduler } from './background-continuity'
import { digest } from './background-store'
import { field } from './background-manifest'
import { ensure } from './capability-contract'
import { capabilityStore } from './capability-store'
import { personalTarget, semantics, type Target } from './personal-target'
import {
  personalPrefix,
  personalKey,
  parsePolicy,
  publicReceipt,
  type Attempt,
  type Binding,
  type PersonalStore,
  type CommandOwner,
} from './personal-automation-store'
import { inPersonalScope, pauseBinding, personalStore, updateClock } from './personal-runtime'

const watched = new WeakSet<PersonalStore>()
const safeMode = () => loadConfig(['appearance']).appearance?.customizationSafeMode === true

function dropBinding(s: PersonalStore, b: Binding) {
  const key = personalKey(b)
  s.withdraw(key)
  if (b.grant) {
    const id: unknown = JSON.parse(b.grant)
    ensure(Array.isArray(id) && id[0] === '@personal:' + key && id[1] === '@personal')
    capabilityStore().put('grant', b.grant, undefined)
  }
  updateClock(s, b, 'delete')
  s.put(key)
}

function sameTarget(b: Binding, asset: PersonalCommandAsset, target: Target) {
  return (
    asset.enabled &&
    b.semantics === semantics(asset) &&
    b.target === target.key &&
    !target.reason &&
    target.authorized(b)
  )
}

async function recheck(s: PersonalStore, b: Binding) {
  const key = personalKey(b)
  try {
    const asset = await readPersonalCommand(b.id, b.workspacePath)
    if (!s.db.open || s.get(key)?.nonce !== b.nonce) return
    ensure(!safeMode() && asset && sameTarget(b, asset, personalTarget(asset, key, b.policy)))
  } catch {
    pauseBinding(s, b, '来源、参数或授权已变化，请重新检查并绑定')
  }
}

export function watchPersonalCommands(s: PersonalStore) {
  if (watched.has(s)) return
  const manager = getExtensionManager()
  const changed = onPersonalCommandChanged((id, workspacePath, asset) => {
    const key = personalKey({ id, workspacePath })
    const b = s.get(key)
    if (!b) return
    if (!asset) s.db.transaction(() => dropBinding(s, b))()
    else if (!asset.enabled || semantics(asset) !== b.semantics)
      pauseBinding(s, b, '命令已停用或执行内容已变化，请重新核对')
  })
  const safe = onCustomizationSafeModeChanged(() => {
    if (safeMode()) for (const b of s.bindings()) pauseBinding(s, b, '安全模式已暂停自动执行')
  })
  const installations = manager.onInstallationsChanged(() => {
    if (!s.db.open) return
    const entries = manager.readWorkbenchInstallations()
    for (const b of s.bindings()) {
      if (b.suspended) continue
      const installs = b.installations.map((id) => entries.find((i) => i.id === id))
      if (installs.some((i) => !i?.installed || !i.configuredEnabled)) {
        pauseBinding(s, b, '依赖的插件已停用或移除，请重新授权')
      } else if (!installs.some((i) => i?.transitioning)) void recheck(s, b)
    }
  })
  onDatabaseClosing(s.db, () => {
    changed()
    safe()
    installations()
  })
  watched.add(s)
}

async function readLive(s: PersonalStore, owner: CommandOwner) {
  const asset = await readPersonalCommand(owner.id, owner.workspacePath)
  ensure(s.db.open && asset, '命令不存在，请刷新列表')
  return asset
}

/** A preview has no permission side effects. A grant always references this machine's resolved target. */
function preview(s: PersonalStore, owner: CommandOwner, asset: PersonalCommandAsset, raw: Record<string, unknown>) {
  const key = personalKey(owner)
  const binding = s.get(key)
  const policy = parsePolicy(raw.policy ?? binding?.policy ?? {})
  let target: Target | undefined
  let reason: string | undefined
  try {
    target = personalTarget(asset, key, policy)
    reason = target.reason
  } catch (error) {
    reason = error instanceof Error ? error.message : '操作暂不可用'
  }
  const bound = !!binding && !!target && sameTarget(binding, asset, target)
  let scheduledAt: number | undefined
  if (binding?.schedule) {
    try {
      const clock = scheduler().get(personalPrefix + key, binding.schedule)
      if (clock?.status === 'active') scheduledAt = clock.nextRunAt
    } catch {
      reason = '无法读取定时计划，请检查任务记录'
    }
  }
  const revision = digest([
    key,
    semantics(asset),
    asset.enabled,
    binding,
    target?.key,
    target?.objectRevision,
    reason,
    policy,
  ])
  const info: PersonalAutomationInfo = {
    revision,
    policy,
    reason:
      reason || (!asset.enabled ? '请启用命令' : binding && !bound ? '绑定已变化，请重新确认' : binding?.suspended),
    effect: target?.effect ?? '',
    options: target?.options ?? [],
    nextAt: scheduledAt ?? target?.nextAt,
    paused: !!binding?.suspended,
    linked: !!binding,
    canResume: bound && binding?.suspended === '已暂停',
    canBind: !!target && !target.reason && asset.enabled,
    bound,
    receipts: binding && bound ? s.receipts(key, binding.nonce) : [],
  }
  return { key, binding, info, target }
}

export async function managePersonalAutomation(
  value: unknown,
  guard: () => void = () => {},
): Promise<PersonalAutomationInfo> {
  ensure(isJsonObject(value) && (value.workspacePath === null || typeof value.workspacePath === 'string'))
  const declared = parsePersonalCommand(value.asset)
  const owner = { id: declared.id, workspacePath: value.workspacePath }
  const s = personalStore()
  watchPersonalCommands(s)
  const asset = await readLive(s, owner)
  guard()
  ensure(semantics(asset) === semantics(declared), '命令已变化，请重新打开')
  const { key, binding: b, info, target } = preview(s, owner, asset, value)
  const { action } = value
  if (action === 'inspect') return info
  ensure(info.revision === value.revision, '操作已变化，请重新预览')
  if (action === 'revoke' && b) {
    s.db.transaction(() => dropBinding(s, b))()
  } else if (action === 'pause' && b) {
    pauseBinding(s, b, '已暂停')
  } else {
    ensure(!safeMode() && asset.enabled && target && !target.reason, info.reason ?? '操作不可用')
    if (action === 'bind') {
      ensure(!info.bound || info.paused, '该绑定已经生效')
      const nonce = randomUUID()
      s.db.transaction(() => {
        if (b) dropBinding(s, b)
        const policy = info.policy
        const grant = target.bind?.()
        const schedule =
          policy.schedule &&
          scheduler().create(personalPrefix + key, nonce, {
            ...policy.schedule,
            prompt: nonce,
            title: asset.name,
          }).id
        s.put(key, {
          ...owner,
          policy,
          nonce,
          target: target.key,
          installations: target.installations,
          semantics: semantics(asset),
          grant,
          schedule,
        })
      })()
    } else {
      ensure(b && info.bound, '请先在方法与流程中绑定命令')
      if (action === 'resume') {
        ensure(b.suspended === '已暂停', '操作已变化，请重新绑定')
        const next = { ...b, suspended: undefined }
        s.db.transaction(() => {
          updateClock(s, b, 'resume')
          s.put(key, next)
        })()
      } else {
        ensure((action === 'run' || action === 'trial') && !b.suspended, '请检查执行资格')
        const input = typeof value.input === 'string' ? value.input : ''
        ensure(asset.input !== 'none' || !input)
        ensure(asset.input !== 'selection' || !!input)
        const { created, entry } = s.claim(
          key,
          b.nonce,
          'manual:' + field(value.requestId),
          action === 'run' ? 'manual' : 'trial',
          input,
        )
        if (created) await performAttempt(s, entry, input, guard, target.objectRevision)
        guard()
        ensure(s.db.open && s.get(key)?.nonce === b.nonce, '绑定已失效')
        const fresh = preview(s, owner, asset, {}).info
        ensure(fresh.bound, '绑定需要重新核对')
        return { ...fresh, result: publicReceipt(s.getAttempt(entry.id)) }
      }
    }
  }
  return preview(s, owner, asset, {}).info
}

export async function performAttempt(
  s: PersonalStore,
  attempt: Attempt,
  manual?: string,
  guard: () => void = () => {},
  objectRevision?: number,
) {
  if (isAppShutdownCommitted() || !s.db.open || s.active.has(attempt.id) || s.getAttempt(attempt.id).status !== 'queued') return
  const { key, id, trigger } = attempt
  const b = s.get(key)
  if (!b || b.suspended || b.nonce !== attempt.nonce) return s.settle(attempt, 'cancelled', '执行授权已失效')
  watchPersonalCommands(s)
  const stop = new AbortController()
  const current = () => {
    stop.signal.throwIfAborted()
    guard()
    ensure(s.db.open && !safeMode() && s.get(key)?.nonce === attempt.nonce && !s.get(key)?.suspended, '授权已失效')
  }
  let submitted = false
  let dispatched = false
  const releaseActivity = registerAppShutdownActivity(sink => sink.operation(stop))
  try {
    s.active.set(id, { key, stop })
    const asset = await readLive(s, b)
    const target = personalTarget(asset, key, b.policy)
    const input = manual ?? b.policy.data ?? ''
    current()
    ensure(sameTarget(b, asset, target), '目标或授权已变化')
    ensure(manual === undefined || objectRevision === target.objectRevision, '对象已更新，请重新确认')
    ensure(asset.triggers.includes(trigger === 'trial' ? 'manual' : trigger), '触发方式已停用')
    ensure(attempt.fingerprint === digest([b.nonce, trigger, input]))
    s.start(attempt)
    dispatched = true
    const result = await inPersonalScope(key, () =>
      target.run({
        attempt,
        input,
        current,
        signal: stop.signal,
        workspacePath: b.workspacePath,
        submitted() {
          submitted = true
        },
      }),
    )
    current()
    const accepted = asset.action.kind === 'background' || (asset.action.kind === 'automation' && trigger !== 'trial')
    s.settle(attempt, accepted ? 'submitted' : 'ready', undefined, result)
  } catch (error) {
    if (!s.db.open) return
    const message = error instanceof Error ? error.message : '操作未完成'
    const unknown = submitted || /completion_unknown|结果未知/u.test(message)
    s.settle(attempt, unknown ? 'unknown' : 'failed', unknown ? '结果待核对，请勿自动重试' : message)
    if (
      !dispatched ||
      unknown ||
      /usage_budget|target_changed|consumer_changed|revoked|binding_expired|service_changed|not_authorized/u.test(
        message,
      )
    ) {
      pauseBinding(s, b, unknown ? '执行结果待核对，请重新确认' : '命令或执行权限需要复核')
    }
  } finally {
    releaseActivity()
    s.active.delete(id)
  }
}
