// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type {
  HbsBackgroundInspection,
  HbsBackgroundListing,
  HbsBackgroundRun,
  HbsBackgroundTrigger,
  HbsPluginJson,
} from '@hongbaoshu/frontend-api/plugin'
import type { BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { getDb, onDatabaseClosing } from '../persistence/database/app-database'
import type { ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { getExtensionManager } from './extension-manager-instance'
import type { ExtensionFileLeases } from './extension-file-leases'
import { field, triggers, validateData } from './background-manifest'
import { archived, prefix, reconcileGrant, scheduleControl, scheduled, scheduler, taskStorage } from './background-continuity'
import { abortBinding } from './background-activity'
import { publicGrantIdentity } from './public-capabilities'
import {
  BackgroundStore,
  digest,
  grantOwner,
  registrations,
  type Plan,
  type Registration,
  type Run,
  type Source,
} from './background-store'

let store: BackgroundStore | undefined
let unsubscribe: (() => void) | undefined

export function backgroundStore() {
  const db = getDb()
  if (store?.db !== db) {
    const owner = new BackgroundStore(db)
    onDatabaseClosing(db, () => abortBinding(owner))
    store = owner
  }
  return store
}

function launch(reg: Registration, run: Run, mode: 'auto' | 'resume' = 'auto') {
  const db = backgroundStore()
  void import('./background-executor')
    .then(({ execute }) => execute(db, reg, run.id, mode))
    .catch(() => console.warn('[Background] Task interrupted. Persisted state retained.'))
}

export function enqueue(reg: Registration, trigger: HbsBackgroundTrigger, objectId?: string) {
  const db = backgroundStore()
  const plan = db.plan(reg.binding)
  if (!reg.enabled || !plan?.allowed.includes(trigger) || plan.paused || plan.suspension) throw new Error('background_not_authorized')
  const sources = db.pendingSources(reg.binding, objectId)
  if (!sources.length && objectId && !db.sources(reg.binding, objectId).length) throw new Error('background_no_source')
  const runIds: string[] = []
  for (const source of sources) {
    const run = db.enqueue(reg.binding, source, trigger)
    if (run) {
      runIds.push(run.id)
      launch(reg, run)
    }
  }
  return runIds
}

export function deliverBackgroundTask(task: ScheduledTask, _requestId: string, _at: number) {
  if (!task.sessionId.startsWith(prefix)) return false
  const binding = task.sessionId.slice(prefix.length)
  const db = backgroundStore()
  const reg = registrations(db).find((r) => r.binding === binding)
  const plan = db.plan(binding)
  if (reg?.transitioning) throw new Error('background_updating')
  if (!reg?.enabled || plan?.scheduleId !== task.id || plan.paused || plan.suspension || !plan.allowed.includes('schedule'))
    throw new Error('schedule_invalid_configuration')
  enqueue(reg, 'schedule')
  return true
}

export function startBackgroundTasks() {
  const db = backgroundStore()
  unsubscribe?.()
  getExtensionManager().setTaskStorage(taskStorage(db))
  let secretaryAvailable = false
  const refresh = (startup = false) => {
    if (!db.db.open || db !== store) return
    const plans = db.plans()
    const enabled = getExtensionManager()
      .readWorkbenchInstallations()
      .some((i) => i.installed && i.enabled && i.manifest.id === 'hbs.secretary')
    const wakeNotices = enabled && !secretaryAvailable
    secretaryAvailable = enabled
    if (!plans.length) return
    const live = registrations()
    for (const plan of plans) {
      try {
        const candidate = live.find((r) => r.installationId === plan.installationId && r.definition.id === plan.taskId)
        const grant = reconcileGrant(db, plan, candidate, !candidate && getExtensionManager().isInstallationRemoved(plan.installationId))
        if (grant && (startup || grant.renew || (wakeNotices && plan.notify))) {
          const { reg, renew } = grant
          for (const run of db.runs(plan.binding)) {
            if (run.status === 'completed' || run.status === 'ready') {
              if (plan.notify && !run.notified && enabled) launch(reg, run)
            } else if (
              (startup || renew) &&
              !['superseded', 'cancelled', 'unchanged', 'unknown', 'blocked', 'failed'].includes(run.status)
            )
              launch(reg, run)
          }
        }
      } catch {
        console.warn('[Background] Plan could not be restored.')
      }
    }
  }
  unsubscribe = getExtensionManager().onInstallationsChanged(() => refresh())
  refresh(true)
}
type Page = {
  installationId: string
  appId: string
  access: string
  assertCurrent(): void
  leases?: ExtensionFileLeases
  documentUrl: string
}

function publicRun(run: Run, documentUrl?: string): HbsBackgroundRun {
  const { id, revision, objectId, sourceRevision, trigger, status, createdAt, updatedAt, progress, reason, deliveryId } = run
  const result =
    documentUrl && run.files && (status === 'ready' || status === 'completed')
      ? { ...(run.jobId && run.result !== undefined && { result: run.result }),
          files: run.files.map((f) => ({ ...f, url: new URL('/__background/' + id + '/' + f.id, documentUrl).href })) }
      : run.result
  return {
    id,
    revision,
    objectId,
    sourceRevision,
    trigger,
    status,
    createdAt,
    updatedAt,
    progress,
    reason,
    deliveryId,
    result,
  }
}

function publicGrant(reg: Registration, plan: Plan) {
  if (!reg.definition.publicCapability) return
  return publicGrantIdentity({ installationId: reg.installationId, appId: reg.definition.appId,
    taskId: reg.definition.id, publicCapability: reg.definition.publicCapability, localOnly: plan.localOnly })
}

function listing(page: Page, reg: Registration): HbsBackgroundListing {
  const db = backgroundStore()
  const plan = db.plan(reg.binding)
  const authorized = !!plan?.allowed.length && !plan.suspension && reg.enabled
  const grant = authorized ? publicGrant(reg, plan) : undefined
  return {
    id: reg.definition.id,
    version: reg.definition.version,
    authorized,
    paused: !!plan?.paused,
    triggers: authorized ? plan!.allowed : [],
    runs: authorized ? db.runs(reg.binding).filter(r => !reg.definition.publicCapability ||
      (grant && grant === r.publicGrant)).map((r) => publicRun(r, page.documentUrl)) : [],
  }
}

async function capture(page: Page, reg: Registration, value: unknown): Promise<Source> {
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((k) => !['objectId', 'revision', 'data', 'leaseIds'].includes(k)) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 1
  )
    throw new Error('invalid_background_source')
  const objectId = field(value.objectId)
  validateData(reg.definition.inputSchema, value.data)
  const media: Source['media'] = []
  if (value.leaseIds !== undefined) {
    if (!Array.isArray(value.leaseIds) || !page.leases || !reg.definition.mediaTypes)
      throw new Error('invalid_background_media')
    for (const lease of value.leaseIds) {
      const file = await page.leases.open(field(lease))
      try {
        if (!file.mime || !reg.definition.mediaTypes.includes(file.mime)) throw new Error('invalid_background_media')
        const bytes = await file.handle.readFile()
        await file.check()
        page.assertCurrent()
        media.push({ name: path.basename(file.absolutePath), mimeType: file.mime, base64: bytes.toString('base64') })
      } finally {
        await file.handle.close()
      }
    }
  }
  return {
    objectId,
    revision: Number(value.revision),
    data: value.data as HbsPluginJson,
    media,
    digest: digest([value.data, media]),
  }
}

export async function backgroundPageRequest(page: Page, raw: unknown) {
  page.assertCurrent()
  if (!isJsonObject(raw)) throw new Error('invalid_background_request')
  const all = registrations(backgroundStore()).filter((r) => r.installationId === page.installationId && r.definition.appId === page.appId)
  if (raw.type === 'background:list') return { items: all.map((reg) => listing(page, reg)) }
  if (raw.type === 'background:inspect') {
    const item = all.find((r) => r.definition.id === raw.taskId)
    if (!item) throw new Error('background_registration_changed')
    const task = await info(item, true)
    page.assertCurrent()
    const { id, version, enabled, authorized, paused, capability, publicCapability, customCapability, route } = task
    const reason = !enabled ? 'unavailable' : !authorized ? 'not_granted' : paused ? 'paused' : route?.reason
    return {
      id,
      version,
      enabled,
      authorized,
      paused,
      capability,
      publicCapability,
      available: !reason,
      reason,
      ...(customCapability && { customCapability: task.packageId + '.' + customCapability }),
      ...(route &&
        authorized && {
          route: { source: route.source, provider: route.provider, model: route.model, localOnly: route.localOnly },
        }),
    } satisfies HbsBackgroundInspection
  }
  const reg = all.find((r) => r.definition.id === raw.taskId && r.enabled)
  if (!reg || page.access !== 'read-write') throw new Error('background_not_authorized')
  const db = backgroundStore(),
    binding = reg.binding
  const plan = db.plan(binding)
  if (!plan?.allowed.length || plan.suspension) throw new Error('background_not_authorized')
  const grant = publicGrant(reg, plan)
  if (reg.definition.publicCapability && !grant) throw new Error('background_not_authorized')
  const { interrupt, canStop } = await import('./background-executor')
  const source =
    raw.type === 'background:put' || raw.type === 'background:event' ? await capture(page, reg, raw.source) : undefined
  page.assertCurrent()
  if (
    db !== backgroundStore() ||
    db.plan(binding)?.revision !== plan.revision || grant !== publicGrant(reg, plan) ||
    !registrations(db).some((r) => r.enabled && r.binding === binding && r.authority === reg.authority)
  )
    throw new Error('background_not_authorized')
  if (
    raw.installationId !== undefined ||
    raw.server !== undefined ||
    raw.tool !== undefined ||
    raw.provider !== undefined ||
    raw.path !== undefined
  )
    throw new Error('background_not_authorized')
  if (raw.type === 'background:cancel') {
    const run = db.run(binding, field(raw.runId))
    if (!run || run.publicGrant !== grant || !canStop(run) || run.revision !== raw.expectedRevision) throw new Error('background_revision_changed')
    interrupt(db, reg, run, 'cancelled')
  } else {
    if (plan.paused) throw new Error('background_paused')
    if (source) {
      if (raw.type === 'background:event' && !plan.allowed.includes('event')) throw new Error('background_not_authorized')
      db.db.transaction(() => {
        db.put(binding, { ...source, publicGrant: grant })
        for (const run of db.runs(binding)) {
          if (run.objectId === source.objectId && run.sourceRevision < source.revision)
            interrupt(db, reg, run, 'source_changed')
        }
        if (raw.type === 'background:event') enqueue(reg, 'event', source.objectId)
      })()
    } else if (raw.type === 'background:run') enqueue(reg, 'manual', field(raw.objectId))
    else if (raw.type === 'background:ack') {
      const run = db.runs(binding).find((r) => r.deliveryId === field(raw.deliveryId))
      if (!run || run.publicGrant !== grant || (run.status !== 'ready' && run.status !== 'completed')) throw new Error('invalid_background_receipt')
      if (run.status === 'ready') db.update(run, { status: 'completed' })
    } else throw new Error('invalid_background_request')
  }
  return listing(page, reg)
}

export function backgroundMedia(installationId: string, appId: string, id: string, fileId: string) {
  const db = backgroundStore()
  for (const reg of registrations(db)) {
    if (
      !reg.enabled ||
      reg.installationId !== installationId ||
      reg.definition.appId !== appId ||
      !db.plan(reg.binding)?.allowed.length || db.plan(reg.binding)?.suspension
    )
      continue
    const run = db.run(reg.binding, id)
    if (!run || !['ready', 'completed'].includes(run.status)) continue
    if (reg.definition.publicCapability && (!run.publicGrant || run.publicGrant !== publicGrant(reg, db.plan(reg.binding)!))) continue
    const file = run.files?.find((f) => f.id === fileId)
    if (!file) continue
    const bytes = db.db.prepare('SELECT body FROM background_media WHERE id=? AND run=?').pluck().get(fileId, id)
    if (Buffer.isBuffer(bytes)) return { bytes, mime: file.mimeType }
  }
}

async function info(reg: Registration, catalog: boolean): Promise<BackgroundTaskInfo> {
  const db = backgroundStore()
  const plan = db.plan(reg.binding)
  const { definition, installationId, packageId, pluginTitle, binding, enabled } = reg
  const task = scheduled(plan)
  const allowed = plan?.allowed ?? []
  const localOnly = plan?.localOnly ?? false
  const { readBackgroundUsage } = await import('../persistence/agent-usage-read-model')
  let route: BackgroundTaskInfo['route']
  if (definition.publicCapability && reg.enabled) {
    try {
      const { inspectPublicCapability } = await import('./public-capabilities')
      route = await inspectPublicCapability({ installationId, appId: definition.appId, taskId: definition.id,
        publicCapability: definition.publicCapability, localOnly, mediaTypes: definition.mediaTypes ?? [] })
    } catch {
      route = { available: false, reason: 'unavailable', revision: '' }
    }
  } else if (definition.capability && reg.enabled) {
    try {
      const { inspectBackgroundCapability } = await import('./background-capabilities')
      route = await inspectBackgroundCapability({
        installationId: reg.installationId,
        taskId: definition.id,
        capability: definition.capability,
        localOnly,
        mediaTypes: definition.mediaTypes?.length === 1 ? definition.mediaTypes : undefined,
      })
    } catch {
      // A missing provider must never hide revocation controls.
      route = { available: false, reason: 'unavailable', revision: '' }
    }
  }
  return {
    installationId, packageId, pluginTitle, binding, enabled,
    ...definition,
    revision: plan?.revision ?? 0,
    allowed,
    authorized: !!allowed.length && !plan?.suspension && enabled,
    suspension: plan?.suspension,
    paused: !!plan?.paused,
    localOnly,
    notify: !!plan?.notify,
    nextRunAt: task?.status === 'active' ? task.nextRunAt : undefined,
    route,
    sourceCount: db.pendingSources(reg.binding).length,
    runs: catalog
      ? []
      : db.runs(reg.binding).map((r) => ({
          ...publicRun(r),
          jobId: r.jobId,
          stepId: r.stepId,
          adapter: r.adapter,
          model: r.model,
          provider: r.provider,
          ...readBackgroundUsage(db.db, r.id, reg.installationId, definition.id),
        })),
  }
}

function archiveInfo(db: BackgroundStore, plan: Plan, catalog: boolean): BackgroundTaskInfo {
  const { installationId, owner, taskId, allowed, binding, revision, localOnly, notify, suspension } = plan
  return {
    id: taskId, title: owner?.title ?? taskId, version: owner?.version ?? '', description: '',
    installationId, packageId: owner?.packageId ?? '', appId: owner?.appId ?? '',
    pluginTitle: owner?.pluginTitle ?? installationId, triggers: allowed, inputSchema: {},
    enabled: false, authorized: false, archived: true, suspension, binding, revision, paused: true,
    allowed, localOnly, notify, sourceCount: db.pendingSources(binding).length,
    runs: catalog ? [] : db.runs(binding).map(run => ({
      ...publicRun(run), jobId: run.jobId, stepId: run.stepId,
      provider: run.provider, model: run.model, adapter: run.adapter,
    })),
  }
}

async function manage(raw: Record<string, unknown>) {
  const { execute, interrupt, canStop } = await import('./background-executor')
  const db = backgroundStore()
  if (raw.action === 'erase') {
    const plan = db.plan(field(raw.binding))
    if (!plan || !archived(plan) || raw.installationId !== plan.installationId || raw.taskId !== plan.taskId
      || raw.version !== (plan.owner?.version ?? '') || raw.expectedRevision !== plan.revision)
      throw new Error('background_registration_changed')
    db.db.transaction(() => {
      scheduleControl(plan, 'delete')
      db.forget(plan.binding)
    })()
    return
  }
  const reg = registrations(db).find(
    (r) => r.installationId === raw.installationId && r.definition.id === raw.taskId && r.binding === raw.binding,
  )
  if (!reg || (!reg.enabled && raw.action !== 'revoke') || reg.definition.version !== raw.version)
    throw new Error('background_registration_changed')
  const { binding, definition } = reg
  const plan = db.plan(binding)
  if ((plan?.revision ?? 0) !== raw.expectedRevision) throw new Error('background_revision_changed')
  if (raw.action === 'restore' && plan?.suspension && !archived(plan) && plan.owner?.authority === reg.authority) {
    db.db.transaction(() => {
      if (!plan.paused) scheduleControl(plan, 'resume')
      db.savePlan({ ...plan, revision: plan.revision + 1, suspension: undefined })
    })()
    if (!plan.paused) for (const run of db.runs(binding)) launch(reg, run)
    return
  }
  if (plan?.suspension && raw.action !== 'revoke') throw new Error('background_not_authorized')
  if (raw.action === 'grant') {
    if (
      (raw.localOnly !== undefined && typeof raw.localOnly !== 'boolean') ||
      (raw.notify !== undefined && typeof raw.notify !== 'boolean')
    )
      throw new Error('background_invalid_grant')
    const allowed = triggers(raw.triggers)
    if (!allowed.every((t) => definition.triggers.includes(t)) || plan?.allowed.length)
      throw new Error('background_invalid_grant')
    const next: Plan = {
      installationId: reg.installationId,
      taskId: definition.id,
      owner: grantOwner(reg),
      grantId: randomUUID(),
      binding,
      revision: (plan?.revision ?? 0) + 1,
      allowed,
      paused: false,
      notify: raw.notify === true,
      localOnly: raw.localOnly === true,
    }
    db.db.transaction(() => {
      if (allowed.includes('schedule')) {
        next.scheduleId = scheduler().create(prefix + binding, randomUUID(), {
          title: definition.title,
          prompt: binding,
          at: raw.at,
          every_ms: raw.everyMs,
        }).id
      }
      db.savePlan(next)
    })()
    return
  }
  if (!plan?.allowed.length) throw new Error('background_not_authorized')
  if (raw.action === 'run') return enqueue(reg, 'manual')
  if (raw.action === 'revoke') {
    abortBinding(db, binding)
    db.db.transaction(() => {
      scheduleControl(plan, 'delete')
      db.forget(binding)
      db.savePlan({ ...plan, revision: plan.revision + 1, allowed: [], scheduleId: undefined, suspension: undefined,
        notify: false, paused: false })
    })()
    return
  }
  const runs = db.runs(binding)
  if (raw.action === 'pause' || raw.action === 'resume') {
    const action = raw.action
    if (plan.paused === (action === 'pause')) return
    db.db.transaction(() => {
      scheduleControl(plan, action)
      db.savePlan({ ...plan, paused: action === 'pause', revision: plan.revision + 1 })
    })()
    if (action === 'pause') abortBinding(db, binding)
    else for (const run of runs) launch(reg, run, 'resume')
    return
  }
  if (raw.action === 'clear') {
    db.db.transaction(() => {
      for (const r of runs) {
        if (!['completed', 'cancelled', 'unchanged', 'superseded'].includes(r.status)) continue
        db.clearMedia(r.id)
        db.db.prepare('DELETE FROM background_runs WHERE id=?').run(r.id)
        if (db.sources(binding, r.objectId)[0]?.revision === r.sourceRevision) db.clearSources(binding, r.objectId)
      }
    })()
    return
  }
  const run = runs.find((r) => r.id === raw.runId)
  if (!run || run.revision !== raw.runRevision) throw new Error('background_revision_changed')
  if (raw.action === 'cancel' && canStop(run)) {
    interrupt(db, reg, run, 'cancelled')
    return
  }
  if (
    !plan.paused &&
    ((raw.action === 'retry' && ['failed', 'blocked'].includes(run.status)) ||
      (raw.action === 'check' && definition.service?.query && ['waiting', 'unknown'].includes(run.status)))
  ) {
    void execute(db, reg, run.id, raw.action).catch(() => console.warn('[Background] Request interrupted.'))
    return
  }
  throw new Error('background_unsupported_action')
}

export async function manageBackgroundTasks(raw: unknown): Promise<BackgroundTaskInfo[]> {
  if (!isJsonObject(raw)) throw new Error('invalid_background_request')
  if (raw.action !== 'list' && raw.action !== 'catalog') await manage(raw)
  const db = backgroundStore()
  const rows = await Promise.allSettled(registrations(db).map((reg) => info(reg, raw.action === 'catalog')))
  const tasks = rows.flatMap((row) => (row.status === 'fulfilled' ? [row.value] : []))
  if (rows.length && !tasks.length) throw new Error('background_catalog_unavailable')
  if (tasks.length < rows.length) console.warn('[Background] Some task records could not be read.')
  return [...tasks, ...db.plans().filter(archived).map(plan => archiveInfo(db, plan, raw.action === 'catalog'))]
}
