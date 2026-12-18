// SPDX-License-Identifier: MPL-2.0
import { validateGeneratedGlb } from '@shared/workspace/scenePreview'
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { randomUUID } from 'node:crypto'
import type { HbsPluginJson } from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { beginUsageOperation, type UsageContext } from '../persistence/agent-usage-observer'
import { usageBudgetBlocked } from '../persistence/agent-usage-budget'
import { pluginMcpId } from './extension-mcp'
import { callPluginService, validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { field, validateData } from './background-manifest'
import { registrations, type BackgroundStore, type Plan, type Registration, type Run } from './background-store'
import { running, waiting, stop } from './background-activity'
export { abortBinding } from './background-activity'

const uncertain = (run: Run) =>
  !!run.jobId || run.status === 'submitting' || run.status === 'delivering' || run.next === 'query'
const terminal = new Set(['cancelled', 'superseded', 'completed', 'unchanged'])
export function canStop(run: Run) {
  return !terminal.has(run.status) && run.status !== 'stopping' && run.status !== 'unknown'
}

function currentPlan(db: BackgroundStore, reg: Registration, run: Run) {
  const plan = db.plan(reg.binding)
  if (
    !plan?.allowed.includes(run.trigger) ||
    plan.paused || plan.suspension ||
    plan.owner?.authority !== reg.authority || plan.owner.lineage !== reg.lineage ||
    !registrations().some((r) => r.enabled && r.authority === reg.authority && r.lineage === reg.lineage)
  )
    throw new Error('background_not_authorized')
  return plan
}

function usage(db: BackgroundStore, reg: Registration, run: Run, stepId: string): UsageContext {
  return {
    database: db.db,
    installationId: reg.installationId,
    packageId: reg.packageId,
    taskId: reg.definition.id,
    appId: reg.definition.appId,
    operation: 'plugin_task',
    capability: reg.definition.capability ?? reg.definition.publicCapability,
    stepId,
    rootRunId: run.id,
    runId: randomUUID(),
    executor: 'plugin',
    origin: 'plugin',
    trigger: run.trigger === 'event' ? 'plugin_event' : run.trigger,
    mode: 'background',
    workspacePath: null,
  }
}

async function call(
  db: BackgroundStore,
  reg: Registration,
  run: Run,
  op: 'start' | 'query' | 'resume' | 'cancel',
  data: HbsPluginJson,
  signal: AbortSignal,
  assertCurrent: () => void,
) {
  const service = reg.definition.service
  if (!service || !service[op]) throw new Error('background_unsupported_step')
  const taskId = reg.definition.id
  const context = usage(db, reg, run, op)
  const finish = beginUsageOperation(context)
  const args = {
    runId: run.id,
    taskId,
    objectId: run.objectId,
    sourceRevision: run.sourceRevision,
    ...(op !== 'cancel' && { data }),
    ...(run.jobId && { jobId: run.jobId }),
    ...(run.stepId && { stepId: run.stepId }),
    ...(op === 'resume' && { result: run.computed, deliveryId: run.deliveryId }),
  }
  try {
    assertCurrent()
    const response = await callPluginService({
      installationId: reg.installationId,
      server: service.server,
      serverId: pluginMcpId(reg.installationId, service.server),
      tool: service[op],
      args,
      readOnly: false,
      signal,
      assertCurrent,
      background: { runId: run.id, taskId },
      publish: () => {},
    })
    assertCurrent()
    if (!isJsonObject(response) || response.isError || !isJsonObject(response.structuredContent))
      throw new Error('invalid_background_step')
    finish?.('completed')
    return response.structuredContent
  } catch (error) {
    finish?.('failed')
    throw error
  }
}

export function interrupt(db: BackgroundStore, reg: Registration, run: Run, reason: string) {
  if (!canStop(run)) return
  stop(run.id)
  const dangerous =
    uncertain(run) ||
    (run.status === 'computing' && (!!reg.definition.publicCapability ||
      ['image.generate', 'image.edit', 'video.generate', 'model3d.generate', 'speech.synthesize'].includes(reg.definition.capability ?? '')))
  const cancel = dangerous && reg.definition.service?.cancel && reason === 'cancelled'
  db.update(run, {
    status: cancel ? 'stopping' : dangerous ? 'unknown' : reason === 'source_changed' ? 'superseded' : 'cancelled',
    reason: dangerous && !cancel ? 'completion_unknown' : reason,
    input: undefined,
    computed: undefined,
    result: undefined,
    files: undefined,
  })
  db.clearMedia(run.id)
  db.releaseSource(run)
  if (cancel) {
    const current = () => {
      if (
        !db.db.open ||
        db.run(reg.binding, run.id)?.revision !== run.revision ||
        !registrations(db).some((r) => r.enabled && r.binding === reg.binding && r.authority === reg.authority)
      )
        throw new Error('background_not_authorized')
    }
    void call(db, reg, run, 'cancel', null, new AbortController().signal, current)
      .then((step) => {
        current()
        const stopped = step.status === 'cancelled' && (!step.jobId || step.jobId === run.jobId)
        db.update(run, { status: stopped ? 'cancelled' : 'unknown', reason: stopped ? 'cancelled' : 'completion_unknown' })
      })
      .catch(() => {
        if (db.db.open && db.run(reg.binding, run.id)?.revision === run.revision)
          db.update(run, { status: 'unknown', reason: 'completion_unknown' })
      })
  }
}

function later(db: BackgroundStore, reg: Registration, run: Run) {
  if (waiting.has(run.id)) return
  const timer = setTimeout(
    () => {
      waiting.delete(run.id)
      if (db.db.open) void execute(db, reg, run.id).catch(() => console.warn('[Background] Waiting job interrupted.'))
    },
    Math.min(2_147_483_647, Math.max(0, (run.pollAt ?? 0) - Date.now())),
  )
  timer.unref()
  waiting.set(run.id, { db, binding: reg.binding, timer })
}

async function notify(db: BackgroundStore, reg: Registration, run: Run, plan: Plan) {
  if (!plan.notify || run.notified || !['ready', 'completed'].includes(run.status)) return
  const { reportBackgroundResult } = await import('../secretary/secretary-runtime')
  const current = db.run(reg.binding, run.id)
  if (
    !current ||
    current.notified ||
    !['ready', 'completed'].includes(current.status) ||
    !currentPlan(db, reg, current).notify
  )
    return
  const label = [reg.pluginTitle, reg.definition.title].join(' · ').replace(/[\r\n\[\]()<>*_~!`\\]/gu, ' ')
  await reportBackgroundResult(run.id, label + ' 已完成，可在工作台任务中心查看。')
  if (db.db.open) {
    const received = db.run(reg.binding, run.id)
    if (received && !received.notified && currentPlan(db, reg, received).revision === plan.revision)
      db.update(received, { notified: true })
  }
}

function saveOutput(db: BackgroundStore, run: Run, value: unknown): HbsPluginJson {
  if (
    typeof value === 'object' &&
    value &&
    'files' in value &&
    Array.isArray(value.files) &&
    value.files.some((f) => Buffer.isBuffer(f?.bytes))
  ) {
    const files = value.files.map((file) => {
      if (!Buffer.isBuffer(file.bytes) || file.mimeType !== 'model/gltf-binary' && !/^(?:image|video|audio)\/[\w.+-]+$/u.test(file.mimeType))
        throw new Error('invalid_background_media')
      validateKnownMediaBytes(file.bytes, file.mimeType)
      if (file.mimeType === 'model/gltf-binary') validateGeneratedGlb(file.bytes)
      const id = randomUUID()
      db.db.prepare('INSERT INTO background_media VALUES (?,?,?)').run(id, run.id, file.bytes)
      return { id, mimeType: String(file.mimeType) }
    })
    run.files = files
    return { files }
  }
  validateData(undefined, value)
  return value as HbsPluginJson
}
/** A persisted boundary precedes every external dispatch. Re-entry queries an accepted
 * job or resends only a previously computed result under its stable delivery id. */
export async function execute(
  db: BackgroundStore,
  reg: Registration,
  id: string,
  mode: 'auto' | 'resume' | 'check' | 'retry' = 'auto',
) {
  if (isAppShutdownCommitted() || !db.db.open || running.has(id)) return
  const run = db.run(reg.binding, id)
  const automatic = mode === 'auto' || mode === 'resume'
  if (!automatic && waiting.get(id)?.db === db) {
    clearTimeout(waiting.get(id)?.timer)
    waiting.delete(id)
  }
  if (!run || run.status === 'cancelled' || run.status === 'superseded' || run.status === 'unchanged') return
  const def = reg.definition
  const plan = currentPlan(db, reg, run)
  if (run.status === 'ready' || run.status === 'completed') {
    await notify(db, reg, run, plan).catch(() => {})
    return
  }
  if (['failed', 'blocked', 'unknown'].includes(run.status) && automatic) return
  if (run.status === 'waiting' && automatic && (run.pollAt ?? 0) > Date.now()) return later(db, reg, run)
  const externalModel = !!def.publicCapability ||
    def.capability && ['image.generate', 'image.edit', 'video.generate', 'model3d.generate', 'speech.synthesize'].includes(def.capability)
  if (run.status === 'stopping' || (run.status === 'computing' && (externalModel || mode === 'auto'))) {
    db.update(run, { status: 'unknown', reason: 'completion_unknown' })
    return
  }
  if (run.status === 'waiting' && run.reason === 'awaiting_progress' && automatic) return
  const source = db.sources(reg.binding, run.objectId)[0]
  if (!source || source.revision !== run.sourceRevision) return interrupt(db, reg, run, 'source_changed')
  const controller = new AbortController()
  const signal = controller.signal
  running.set(id, { db, binding: reg.binding, controller })
  const releaseActivity = registerAppShutdownActivity(sink => sink.operation(controller))
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (
      !db.db.open ||
      db.run(reg.binding, id)?.revision !== run.revision ||
      currentPlan(db, reg, run).revision !== plan.revision
    )
      throw new Error('background_not_authorized')
  }
  try {
    const { inspectBackgroundCapability, executeBackgroundCapability } = await import('./background-capabilities')
    assertCurrent()
    const scope = {
      installationId: reg.installationId,
      taskId: def.id,
      capability: def.capability ?? '',
      localOnly: plan.localOnly,
      mediaTypes: source.media.map((m) => m.mimeType),
    }
    const consumer = def.publicCapability
      ? { ...scope, appId: def.appId, publicCapability: def.publicCapability } : undefined
    const catalog = consumer && await import('./public-capabilities')
    if (consumer && catalog && (!run.publicGrant || run.publicGrant !== catalog.publicGrantIdentity(consumer))) {
      assertCurrent()
      db.update(run, { status: 'blocked', reason: 'binding_expired' })
      return
    }
    const inspect = () => consumer && catalog
      ? catalog.inspectPublicCapability(consumer) : inspectBackgroundCapability(scope)
    const route = def.capability || consumer ? await inspect() : undefined
    assertCurrent()
    if (route && ((run.routeRevision && run.routeRevision !== route.revision) || !route.available)) {
      db.update(run, { status: 'blocked', reason: route.reason ?? 'route_changed' })
      return
    }
    const context = usage(db, reg, run, 'compute')
    const finish = (result: HbsPluginJson) =>
      db.db.transaction(() => {
        db.update(run, {
          status: def.service ? 'completed' : 'ready',
          next: undefined,
          progress: 1,
          reason: undefined,
          result,
          computed: undefined,
          input: undefined,
          deliveryId: run.deliveryId ?? randomUUID(),
        })
        db.releaseSource(run)
      })()
    let action: 'start' | 'query' | 'resume' | 'compute' =
      mode === 'check'
        ? 'query'
        : (run.next ??
          (run.status === 'submitting' || run.status === 'waiting'
            ? 'query'
            : run.computed !== undefined
              ? 'resume'
              : def.service && !run.stepId
                ? 'start'
                : 'compute'))
    for (;;) {
      assertCurrent()
      if (action === 'compute') {
        if (!route || (!consumer && (!def.capability || !def.instruction))) throw new Error('invalid_background_step')
        if (def.capability && def.capability !== 'document.ocr' && usageBudgetBlocked(context)) {
          db.update(run, { status: 'blocked', reason: 'budget' })
          return
        }
        const checked = await inspect()
        assertCurrent()
        if (!checked.available || checked.revision !== route.revision) {
          db.update(run, { status: 'blocked', reason: checked.reason ?? 'route_changed' })
          return
        }
        db.update(run, { status: 'computing', next: 'compute', routeRevision: route.revision, reason: undefined })
        const execution = {
          data: run.input === undefined ? source.data : run.input,
          signal,
          usage: context,
          assertCurrent,
          media: source.media.map((m) => ({ name: m.name, mimeType: m.mimeType, bytes: Buffer.from(m.base64, 'base64') })),
          select: (target: { provider: string; modelId: string; adapter?: string }) => {
            assertCurrent()
            db.update(run, { provider: target.provider, model: target.modelId, adapter: target.adapter })
          },
        }
        const value = consumer && catalog
          ? await catalog.executePublicCapability({ ...consumer, ...execution })
          : await executeBackgroundCapability({ ...scope, instruction: def.instruction!, schema: def.outputSchema, ...execution })
        assertCurrent()
        db.db.transaction(() => {
          const result = saveOutput(db, run, value)
          validateData(def.outputSchema, result)
          if (def.service)
            db.update(run, {
              computed: result,
              next: 'resume',
              deliveryId: randomUUID(),
              input: undefined,
              status: 'delivering',
            })
          else finish(result)
        })()
        if (!def.service) break
        action = 'resume'
        continue
      }
      if (action === 'start') {
        if (def.capability && def.capability !== 'document.ocr' && usageBudgetBlocked(context)) {
          db.update(run, { status: 'blocked', reason: 'budget' })
          return
        }
        db.update(run, { status: 'submitting', next: 'query', routeRevision: route?.revision, reason: undefined })
      }
      if (action === 'resume') db.update(run, { status: 'delivering', reason: undefined })
      if (action === 'query') {
        if (!def.service?.query) {
          db.update(run, { status: 'unknown', reason: 'completion_unknown' })
          return
        }
        db.update(run, { status: 'waiting', next: 'query', reason: undefined })
      }
      const step = await call(db, reg, run, action, source.data, signal, assertCurrent)
      assertCurrent()
      if (
        ['tool', 'server', 'model', 'provider', 'installationId', 'path', 'credentials'].some((key) =>
          Object.hasOwn(step, key),
        )
      )
        throw new Error('invalid_background_step')
      if (run.jobId && step.jobId !== undefined && step.jobId !== run.jobId) throw new Error('invalid_background_step')
      if (step.status === 'completed') {
        if (run.deliveryId && step.deliveryId !== run.deliveryId) throw new Error('invalid_background_receipt')
        validateData(def.capability ? undefined : def.outputSchema, step.result)
        finish(step.result as HbsPluginJson)
        break
      }
      if (step.status === 'cancelled' || (step.status === 'unchanged' && !run.stepId)) {
        db.update(run, { status: step.status, reason: undefined, input: undefined, computed: undefined, next: undefined })
        db.releaseSource(run)
        return
      }
      if (
        step.status === 'running' &&
        def.service?.query &&
        typeof step.progress === 'number' &&
        step.progress >= 0 &&
        step.progress <= 1 &&
        typeof step.pollAfterMs === 'number' &&
        Number.isSafeInteger(step.pollAfterMs) &&
        step.pollAfterMs > 0 &&
        (run.progress === undefined || step.progress >= run.progress)
      ) {
        const stalled = run.progress === step.progress
        db.update(run, {
          status: 'waiting',
          next: 'query',
          jobId: field(step.jobId),
          progress: step.progress,
          reason: stalled ? 'awaiting_progress' : undefined,
          pollAt: Date.now() + step.pollAfterMs,
        })
        if (!stalled) later(db, reg, run)
        return
      }
      if (step.status !== 'needs_inference' || !def.service?.resume || !def.capability || run.stepId || action === 'resume')
        throw new Error('invalid_background_step')
      validateData(def.inputSchema, step.data)
      db.update(run, {
        status: 'queued',
        next: 'compute',
        jobId: field(step.jobId),
        stepId: field(step.stepId),
        input: step.data as HbsPluginJson,
      })
      action = 'compute'
    }
    await notify(db, reg, run, plan).catch(() => {})
  } catch (error) {
    if (signal.aborted || !db.db.open || db.run(reg.binding, id)?.revision !== run.revision) return
    try { assertCurrent() } catch { return }
    const message = error instanceof Error ? error.message : ''
    const budget = /budget/iu.test(message)
    const timeline = /^(?:missing_transcription_timeline|invalid_transcription_\w+)$/u.test(message)
    const unknown =
      run.next === 'query' ||
      run.status === 'submitting' ||
      run.status === 'waiting' ||
      (run.status === 'computing' && externalModel && !budget && !timeline)
    db.update(run, {
      status: unknown ? 'unknown' : budget ? 'blocked' : 'failed',
      reason: unknown
        ? 'completion_unknown'
        : timeline ? message : budget
          ? 'budget'
          : run.computed !== undefined
            ? 'delivery_failed'
            : error instanceof Error && error.message === 'invalid_background_data'
              ? 'invalid_output'
              : 'execution_failed',
    })
  } finally {
    releaseActivity()
    if (running.get(id)?.controller === controller) running.delete(id)
  }
}
