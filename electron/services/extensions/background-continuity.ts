// SPDX-License-Identifier: MPL-2.0
import { currentScheduledTaskService } from '../harness/schedules/scheduled-task-service'
import { abortBinding } from './background-activity'
import { grantOwner, type BackgroundStore, type Plan, type Registration } from './background-store'

export const prefix = 'plugin-background:'

export function scheduler() {
  const service = currentScheduledTaskService()
  if (!service) throw new Error('schedule_unavailable')
  return service
}

export function scheduled(plan?: Plan) {
  if (!plan?.scheduleId) return
  return scheduler().get(prefix + plan.binding, plan.scheduleId)
}

export function scheduleControl(plan: Plan, action: 'pause' | 'resume' | 'delete') {
  const task = scheduled(plan)
  if (!task || (action !== 'delete' && task.status !== (action === 'pause' ? 'active' : 'paused'))) return
  scheduler().update(task.sessionId, { id: task.id, action, expected_revision: task.revision })
}

export function archived(plan: Plan) {
  return !!plan.suspension && plan.suspension !== 'disabled' && plan.suspension !== 'dependency'
}

function compatible(plan: Plan, reg: Registration) {
  const owner = plan.owner
  if (!owner) return false
  return owner.lineage === reg.lineage && owner.packageId === reg.packageId && owner.contract === reg.contract
    && (owner.authority === reg.authority || owner.authority === reg.predecessor
      || (!!owner.executionDigest && owner.executionDigest === reg.executionDigest))
}

export function reconcileGrant(db: BackgroundStore, plan: Plan, reg: Registration | undefined, removed: boolean) {
  if (archived(plan) || !plan.allowed.length) return
  if (reg?.transitioning) {
    abortBinding(db, plan.binding)
    return
  }
  const verified = reg && compatible(plan, reg) ? reg : undefined
  const suspension: Plan['suspension'] = !verified
    ? removed ? 'uninstalled' : !plan.owner ? 'unverified' : reg ? 'changed' : 'removed'
    : !verified.configuredEnabled || plan.suspension === 'disabled' ? 'disabled'
    : !verified.enabled || plan.suspension === 'dependency' ? 'dependency' : undefined
  const renew = verified && plan.owner?.authority !== verified.authority
  if (suspension !== plan.suspension || renew) {
    abortBinding(db, plan.binding)
    db.db.transaction(() => {
      if (suspension) scheduleControl(plan, 'pause')
      db.savePlan({
        ...plan, suspension, revision: plan.revision + 1,
        ...(verified && { owner: grantOwner(verified) }),
      })
    })()
  }
  if (!verified || suspension || plan.paused) return
  return { reg: { ...verified, binding: plan.binding }, renew }
}

/** Explicit full deletion includes unclaimed results, media and legacy timers.
 * Removing package files alone leaves the task store available to its owner. */
export function taskStorage(db: BackgroundStore) {
  const legacy = () => db.db.prepare("SELECT 1 FROM sqlite_master WHERE name='plugin_automations'").get()
  return {
    hasData(id: string) {
      return db.db.open && !!(db.db.prepare('SELECT 1 FROM background_plans WHERE installation=?').get(id)
        || (legacy() && db.db.prepare('SELECT 1 FROM plugin_automations WHERE installation=?').get(id)))
    },
    clear: db.db.transaction((id: string) => {
      const schedules = db.db.prepare("SELECT 1 FROM sqlite_master WHERE name='scheduled_tasks'").get()
      for (const key of db.db.prepare('SELECT binding FROM background_plans WHERE installation=?').pluck().all(id)) {
        if (typeof key !== 'string') continue
        abortBinding(db, key)
        if (schedules) db.db.prepare('DELETE FROM scheduled_tasks WHERE session_id=?').run(prefix + key)
        db.forget(key)
      }
      if (legacy()) {
        if (schedules) db.db.prepare('DELETE FROM scheduled_tasks WHERE session_id=?').run('plugin-automation:' + id)
        db.db.prepare('DELETE FROM plugin_automations WHERE installation=?').run(id)
      }
    }),
  }
}
