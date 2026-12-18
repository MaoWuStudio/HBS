// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import type { HbsConnectionProvider } from '@hongbaoshu/frontend-api/plugin'
import { currentScheduledTaskService, type ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { getExtensionManager } from './extension-manager-instance'
import { sampleIntent, readIntent } from '../secretary/intent-sampling'
import { taskAuthority } from '../secretary/task-authority'
import { record, required } from '../secretary/secretary-validation'
import { automationStore, type AutomationStore } from './plugin-automation-store'
import { beginUsageOperation, captureUsageContext } from '../persistence/agent-usage-observer'
import { randomUUID } from 'node:crypto'

const sessionKey = (installation: string) => 'plugin-automation:' + installation
const scheduler = () => {
  const s = currentScheduledTaskService()
  if (!s) throw new Error('调度器不可用。')
  return s
}
const subscribed = new WeakSet<AutomationStore>()
export function bindPluginAutomations() {
  const store = automationStore()
  if (subscribed.has(store)) return
  const manager = getExtensionManager()
  const release = manager.onInstallationsChanged(() => {
    if (store.db.open) reconcilePluginAutomations(store)
    else release()
  })
  subscribed.add(store)
  reconcilePluginAutomations(store)
}
function installed(installation: string) {
  return getExtensionManager().readWorkbenchInstallations().find(i => i.id === installation && i.installed && i.enabled)
}

function isolate<T>(read: () => T) {
  try { return [read()] }
  catch {
    console.warn('[Automations] 已跳过无法读取的任务或回执，原记录保留。')
    return []
  }
}

export async function automationRequest(
  owner: { installationId: string; appId?: string; browserAccess?: boolean; signal?: AbortSignal; assertCurrent(): void },
  access: string,
  raw: unknown,
  providers: readonly HbsConnectionProvider[],
) {
  if (!record(raw)) throw new Error('调度请求无效。')
  owner.assertCurrent()
  const store = automationStore()
  const session = sessionKey(owner.installationId),
    db = store.db
  const owns = (task: string) => {
    const installation = installed(owner.installationId)
    if (!installation || !store.checkOwner(task, installation)) return false
    const row = db.prepare('SELECT rule FROM plugin_automations WHERE installation=? AND id=?').pluck().get(owner.installationId, task)
    if (typeof row !== 'string') return false
    const rule: unknown = JSON.parse(row)
    return record(rule) && rule.appId === owner.appId
  }
  if (raw.type === 'automations:dry-run') {
    const intent = readIntent(raw.intent)
    const authority = taskAuthority(raw.authority, true)
    const runId = randomUUID()
    const operation = beginUsageOperation(captureUsageContext(() => ({
      database: db, rootRunId: runId, runId, origin: 'plugin', executor: 'plugin', workspacePath: null,
      operation: 'automation', installationId: owner.installationId, appId: owner.appId, trigger: 'manual', mode: 'foreground',
      packageId: getExtensionManager().readWorkbenchInstallations().find(i => i.id === owner.installationId)?.manifest.id,
    })))
    try {
      const { preview } = await sampleIntent(store, intent, authority, {
        ...owner,
        providers,
      })
      operation?.(preview.status)
      return preview
    } catch (error) {
      operation?.('failed')
      throw error
    }
  }
  if (raw.type === 'automations:list')
    return {
      items: db.prepare('SELECT id FROM plugin_automations WHERE installation=?').pluck().all(owner.installationId)
        .flatMap(id => isolate(() => {
          if (!owns(required(id))) return
          const task = scheduler().get(session, required(id))
          if (!task) throw new Error('计划不存在。')
          return projectTask(store, owner.installationId, task)
        })).filter(Boolean),
    }
  if (raw.type === 'automations:runs') {
    if (!owns(required(raw.id))) return { items: [] }
    const items = db
      .prepare(
        'SELECT receipt FROM plugin_automation_runs WHERE installation=? AND task=? AND receipt IS NOT NULL ORDER BY scheduledAt DESC',
      )
      .pluck()
      .all(owner.installationId, required(raw.id))
    return { items: items.flatMap(raw => isolate(() => {
      const run: unknown = JSON.parse(required(raw))
      if (!record(run) || typeof run.id !== 'string' || !record(run.preview)) throw new Error('回执无效。')
      return run
    })) }
  }
  if (access !== 'read-write') throw new Error('调度操作需要读写权限。')
  if (raw.type === 'automations:create') {
    bindPluginAutomations()
    const intent = readIntent(raw.intent),
      authority = taskAuthority(raw.authority, true)
    const rule = JSON.stringify({
      intent,
      authority,
      appId: owner.appId,
      browserAccess: owner.browserAccess,
      providers,
    })
    return db.transaction(() => {
      const { task, created } = scheduler().createWithReceipt(session, required(raw.requestId), {
        title: raw.title,
        prompt: rule,
        at: raw.at,
        every_ms: raw.every_ms,
      })
      if (created) {
        db.prepare('INSERT INTO plugin_automations(installation,id,rule) VALUES(?,?,?)')
          .run(owner.installationId, task.id, rule)
        const source = installed(owner.installationId)
        if (!source || !store.checkOwner(task.id, source, 'create')) throw new Error('任务授权已失效。')
      }
      if (!owns(task.id)) throw new Error('任务授权已失效。')
      return projectTask(store, owner.installationId, task)
    })()
  }
  if (raw.type !== 'automations:delete' && raw.type !== 'automations:pause' && raw.type !== 'automations:resume')
    throw new Error('未知调度操作。')
  return db.transaction(() => {
    if (!owns(required(raw.id))) throw new Error('任务授权已失效。')
    const task = scheduler().update(session, {
      id: raw.id,
      expected_revision: raw.expected_revision,
      action: String(raw.type).slice(12),
    })
    if ('deleted' in task) {
      store.stop(task.id)
      db.prepare('DELETE FROM plugin_automations WHERE installation=? AND id=?').run(owner.installationId, task.id)
      return task
    }
    if (raw.type === 'automations:pause') {
      store.withdraw(owner.installationId, task.id, '计划已暂停，本次结果不再采用。')
    } else {
      const source = installed(owner.installationId)
      const rule: unknown = JSON.parse(task.prompt)
      if (!source || !record(rule) || rule.appId !== owner.appId || !store.checkOwner(task.id, source))
        throw new Error('任务授权已失效。')
    }
    return projectTask(store, owner.installationId, task)
  })()
}
function projectTask(store: AutomationStore, installation: string, task: ScheduledTask) {
  const raw = store.db
    .prepare('SELECT rule FROM plugin_automations WHERE installation=? AND id=?')
    .pluck()
    .get(installation, task.id)
  const rule: unknown = JSON.parse(required(raw))
  if (!record(rule) || task.prompt !== raw) throw new Error('无效的任务规则。')
  return {
    id: task.id,
    title: task.title,
    revision: task.revision,
    status: task.status,
    nextRunAt: task.nextRunAt,
    intent: readIntent(rule.intent),
    authority: taskAuthority(rule.authority, true),
  }
}
const inFlight = new WeakMap<AutomationStore, Map<string, { again: boolean }>>()
export function deliverPluginAutomation(task: ScheduledTask, key: string, at: number) {
  if (!task.sessionId.startsWith('plugin-automation:')) return false
  const installation = task.sessionId.slice('plugin-automation:'.length)
  const store = automationStore()
  const current = scheduler().get(task.sessionId, task.id)
  if (!current || current.status !== 'active' || current.revision !== task.revision) return true
  const source = installed(installation)
  if (!source || !store.checkOwner(task.id, source)) throw new Error('schedule_invalid_configuration')
  store.db
    .prepare('INSERT OR IGNORE INTO plugin_automation_runs(installation,task,id,scheduledAt) VALUES(?,?,?,?)')
    .run(installation, task.id, key, at)
  runPending(store, installation, task.id)
  return true
}

function runPending(store: AutomationStore, installation: string, id: string) {
  if (isAppShutdownCommitted()) return
  const running = inFlight.get(store) ?? new Map<string, { again: boolean }>()
  inFlight.set(store, running)
  const active = running.get(id)
  if (active) { active.again = true; return }
  const worker = { again: false }
  running.set(id, worker)
  let currentRun: object = worker
  const releaseActivity = registerAppShutdownActivity(sink => sink.operation(currentRun))
  const work = async () => {
    const db = store.db
    while (!isAppShutdownCommitted()) {
      const row = db
        .prepare(
          'SELECT a.rule,a.cursor,r.id,r.scheduledAt FROM plugin_automations a JOIN plugin_automation_runs r ON a.installation=r.installation AND a.id=r.task WHERE a.installation=? AND a.id=? AND r.receipt IS NULL ORDER BY r.scheduledAt LIMIT 1',
        )
        .get(installation, id)
      if (!record(row)) return
      currentRun = row
      const rule: unknown = JSON.parse(required(row.rule))
      if (!record(rule)) throw new Error('任务规则无效。')
      const runId = required(row.id)
      const manual = runId.startsWith('personal:')
      const admittedGeneration = installed(installation)?.generation
      const assertCurrent = () => {
        const source = installed(installation)
        const app = source?.manifest.contributes.apps.find(a => a.id === rule.appId)
        const task = scheduler().get(sessionKey(installation), id)
        // Normal delivery advances revision and completes a one-shot plan. Explicit
        // pause settles all outstanding receipts, including across a quick resume.
        if (!source || source.generation !== admittedGeneration || !store.checkOwner(id, source) || app?.capabilities?.automationsV1 !== 'read-write'
          || !task || task.status === 'paused' || task.prompt !== row.rule
          || task.status === 'delivered' && task.lastDelivery?.requestId !== runId
          || !db.prepare(`SELECT 1 FROM plugin_automations a JOIN plugin_automation_runs r ON r.task=a.id AND r.installation=a.installation
              WHERE a.installation=? AND a.id=? AND a.rule=? AND a.cursor IS ? AND r.id=? AND r.receipt IS NULL`)
            .get(installation, id, row.rule, row.cursor, runId)) throw new Error('任务授权已失效。')
        return { app, source }
      }
      const { app, source } = assertCurrent()
      const requirement = app.serviceRequirements?.find((r) => r.capability === 'connectionsV1')
      const providers: readonly HbsConnectionProvider[] =
        requirement?.capability === 'connectionsV1'
          ? (requirement.providers ?? ['google', 'microsoft', 'github', 'email', 'mcp'])
          : []
      const previous: unknown = row.cursor ? JSON.parse(required(row.cursor)) : undefined
      const admitted = providers.filter((p) => Array.isArray(rule.providers) && rule.providers.includes(p))
      const operation = beginUsageOperation(captureUsageContext(() => ({
        database: db, rootRunId: runId, runId, origin: 'plugin', executor: 'plugin', workspacePath: null,
        operation: 'automation', installationId: installation, packageId: source.manifest.id,
        appId: app.id, trigger: manual ? 'manual' : 'schedule', mode: 'background',
      })))
      const sample = await store.sample(id, signal => sampleIntent(
        store,
        readIntent(rule.intent),
        taskAuthority(rule.authority, true),
        {
          installationId: installation,
          signal,
          providers: admitted,
          browserAccess: rule.browserAccess === true && !!app.capabilities?.browserV1,
          assertCurrent,
        },
        record(previous) && record(previous.source) ? previous.source : {},
      )).catch(error => { operation?.('failed'); throw error })
      try { assertCurrent() }
      catch { operation?.('cancelled'); return }
      const evidence = sample.preview.unavailableReason ?? sample.preview.totalSampled + ' 条样本'
      const revisions = Object.fromEntries(sample.candidates.map((c) => [c.matterKey, c.revision]))
      const prior = record(previous) && record(previous.revisions) ? previous.revisions : {}
      const changed = sample.candidates.some((c) => prior[c.matterKey] !== c.revision)
      const verificationStatus =
        sample.preview.status === 'unavailable'
          ? 'unavailable'
          : changed
            ? 'verified_changed'
            : 'verified_unchanged'
      const run = {
        id: row.id,
        scheduledAt: row.scheduledAt,
        finishedAt: Date.now(),
        verificationStatus,
        receipt: {
          triggerReason: manual ? '手动执行个人命令' : '定时任务到期',
          checkedScope: sample.preview.checkedScope,
          evidenceSummary: evidence,
          externalEffect: 'none',
        },
        preview: sample.preview,
      }
      db.transaction(() => {
        if (verificationStatus !== 'unavailable')
          db.prepare('UPDATE plugin_automations SET cursor=? WHERE id=? AND installation=?').run(
            JSON.stringify({ ...(record(previous) && previous), source: sample.cursor, revisions: { ...prior, ...revisions } }),
            id,
            installation,
          )
        db.prepare('UPDATE plugin_automation_runs SET receipt=? WHERE installation=? AND id=?').run(
          JSON.stringify(run),
          installation,
          row.id,
        )
      })()
      operation?.(verificationStatus)
    }
  }
  void work().catch(() => {
    if (store.db.open) console.warn('[Automations] 运行未完成，待处理记录已保留。')
  }).finally(() => {
    releaseActivity()
    running.delete(id)
    if (worker.again && store.db.open) runPending(store, installation, id)
  })
}

export function reconcilePluginAutomations(store: AutomationStore) {
  const live = getExtensionManager().readWorkbenchInstallations()
  const service = currentScheduledTaskService()
  if (!service) return
  const { db } = store
  for (const row of db.prepare('SELECT installation,id,rule FROM plugin_automations').all()) {
    if (!record(row) || typeof row.installation !== 'string' || typeof row.id !== 'string') continue
    const { id, installation } = row
    const session = sessionKey(installation)
    const source = live.find(i => i.id === installation)
    isolate(() => {
      if (source?.transitioning && source.configuredEnabled && source.installed) {
        store.stop(id)
        return
      }
      if (!source) {
        if (!getExtensionManager().isInstallationRemoved(installation)) return
        store.stop(id)
        db.transaction(() => {
          db.prepare('DELETE FROM scheduled_tasks WHERE id=? AND session_id=?').run(id, session)
          db.prepare('DELETE FROM plugin_automations WHERE installation=? AND id=?').run(installation, id)
        })()
        return
      }
      const task = service.get(session, id)
      if (!task || task.prompt !== row.rule) return
      const rule: unknown = JSON.parse(required(row.rule))
      if (!record(rule)) return
      const app = source.manifest.contributes.apps.find(a => a.id === rule.appId)
      const authorized = source.installed && source.enabled && app?.capabilities?.automationsV1 === 'read-write'
        && store.checkOwner(id, source, 'refresh')
      if (!authorized || task.status === 'paused') {
        db.transaction(() => {
          if (task.status === 'active') service.update(session, { action: 'pause', id, expected_revision: task.revision })
          store.withdraw(installation, id, authorized ? '计划已暂停，本次结果不再采用。' : '插件或授权已变更，本次结果不再采用。')
        })()
      } else runPending(store, installation, id)
    })
  }
}
