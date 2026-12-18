// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { randomUUID } from 'node:crypto'
import type { BackgroundRoute } from '@shared/extensions/backgroundTasks'
import { capabilityPlan } from '@shared/providers/auxiliaryRouting'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { loadConfig } from '../config/config-store'
import { beginUsageOperation, type UsageContext } from '../persistence/agent-usage-observer'
import { usageBudgetBlocked } from '../persistence/agent-usage-budget'
import { validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { field } from './background-manifest'
import { digest } from './background-store'
import { capabilityStore, grantIdentity, type Delivery } from './capability-store'
import { onDatabaseClosing } from '../persistence/database/app-database'
import { capabilityView, type PersonalConsumer } from './capability-registry'
import { ensure, transform, validateShape } from './capability-contract'
import { callService, publicData, resolveService } from './capability-service'
import { getExtensionManager } from './extension-manager-instance'
import type { ExtensionFileLeases } from './extension-file-leases'

interface Caller {
  personal?: PersonalConsumer
  installationId: string
  appId: string
  taskId: string
  publicCapability: string
  localOnly?: boolean
  mediaTypes?: readonly string[]
}
interface Execute extends Caller {
  data: unknown
  signal: AbortSignal
  assertCurrent(): void
  usage?: UsageContext
  media?: { name: string; mimeType: string; bytes: Buffer }[]
  select?: (target: { provider: string; modelId: string; adapter?: string }) => void
  checkFiles?: () => Promise<void>
  beforeWrite?: () => void
}

function selection(input: Caller, view = capabilityView(input.personal)) {
  const client = view.consumers.find(
    (c) =>
      c.installationId === input.installationId &&
      c.appId === input.appId &&
      c.id === input.publicCapability &&
      (input.installationId === '@chat' || (c.taskId ?? '') === input.taskId),
  )
  const option = view.options.find((o) => o.key === client?.selected)
  const grant = client && capabilityStore().get('grant', client.key)
  const selected = option?.provider
  const policy = capabilityPlan(storedAuxiliarySettings(loadConfig().auxiliaryRouting), {
    installationId: input.installationId,
    taskId: input.taskId,
    capability: client?.capability ?? input.publicCapability,
  })
  const localOnly = !!(policy.localOnly || input.localOnly || client?.localOnly || grant?.local)
  let reason: string | undefined =
    !grant && input.installationId === '@chat' ? 'unbound' : !client ? 'unknown_consumer' : client.reason
  if (!reason && selected && option) {
    if (policy.reason === 'disabled') reason = 'disabled'
    else if (
      input.mediaTypes?.some(
        (t) => !selected.mediaTypes?.includes(t) || (input.installationId !== '@chat' && !client?.mediaTypes?.includes(t)),
      )
    )
      reason = 'unsupported_input'
    else if (localOnly && 'server' in selected.target) reason = 'local_unverified'
    else if ('server' in selected.target) {
      try {
        if (resolveService(option).identity !== capabilityStore().get('evidence', option.key)?.target)
          reason = 'target_changed'
      } catch {
        reason = 'target_changed'
      }
    }
  }
  const generation = getExtensionManager()
    .readWorkbenchInstallations()
    .filter((i) => i.id === input.installationId || i.id === option?.targetId || i.id === option?.installationId)
    .map((i) => [i.id, i.generation])
  const revision = digest([client?.revision, option?.revision, generation, grant?.nonce, localOnly, reason, policy])
  const route: BackgroundRoute = {
    revision,
    localOnly,
    available: !!grant && !!option && !reason,
    reason,
    source: 'adapter',
    provider: option?.targetName,
    model: option?.provider.id,
  }
  return { route, client, option, grant }
}

export function publicGrantIdentity(input: Caller) {
  const { route, grant } = selection(input)
  return route.available && grant ? grantIdentity(grant) : undefined
}

export function inspectPublicCapability(input: Caller): BackgroundRoute {
  try {
    return selection(input).route
  } catch {
    return { available: false, revision: '', reason: 'unavailable' }
  }
}

let cached: { store: ReturnType<typeof capabilityStore>; revision: number; items: ReturnType<typeof discover> } | undefined
function discover() {
  try {
    const view = capabilityView()
    return view.consumers.flatMap((c) => {
      if (c.installationId !== '@chat' || c.reason === 'revoked') return []
      const visible = view.options.filter(
        (o) =>
          c.options.includes(o.key) &&
          !['disabled', 'target_disabled', 'private_operation', 'invalid_namespace'].includes(o.reason ?? ''),
      )
      const o = c.selected ? visible.find((o) => o.key === c.selected) : (visible.find((o) => !o.reason) ?? visible[0])
      if (!o) return []
      return [
        {
          id: c.id,
          title: o.provider.title,
          aliases: o.provider.aliases,
          status: !c.reason ? ('available' as const) : o.reason ? ('needs_config' as const) : ('needs_auth' as const),
        },
      ]
    })
  } catch {
    return []
  }
}

export function listDiscoverableCapabilities() {
  try {
    const db = capabilityStore()
    if (cached?.store !== db) {
      const release = getExtensionManager().onInstallationsChanged(() => {
        db.revision++
      })
      onDatabaseClosing(db.db, release)
    }
    if (cached?.store !== db || cached.revision !== db.revision)
      cached = { store: db, revision: db.revision, items: discover() }
    return cached.items
  } catch {
    return []
  }
}

export function publicUsage(c: Caller, operation = 'capability_call'): UsageContext {
  const runId = randomUUID()
  return {
    database: capabilityStore().db,
    installationId: c.installationId,
    appId: c.appId,
    taskId: c.taskId,
    capability: c.publicCapability,
    operation,
    rootRunId: runId,
    runId,
    executor: 'plugin',
    origin: c.installationId === '@chat' ? 'chat' : 'plugin',
    mode: 'foreground',
    trigger: 'manual',
    workspacePath: null,
  }
}

export async function executePublicCapability(input: Execute) {
  const db = capabilityStore()
  const scope = { ...input, mediaTypes: input.media?.map((m) => m.mimeType) ?? [] }
  const { route, client, option, grant } = selection(scope)
  ensure(route.available && client && option && option.targetId && grant, route.reason ?? 'not_authorized')
  const p = option.provider
  const stop = new AbortController()
  const signal = AbortSignal.any([input.signal, stop.signal])
  function current() {
    signal.throwIfAborted()
    input.assertCurrent()
    ensure(db.db.open && db === capabilityStore() && selection(scope).route.revision === route.revision, 'binding_expired')
  }
  current()
  ensure(isJsonObject(input.data), 'invalid_input')
  publicData(input.data)
  ensure(
    !['audio', 'media', 'files'].some((k) => Object.hasOwn(input.data as object, k)) || !p.mediaTypes?.length,
    'private_reference',
  )
  const media = input.media ?? []
  for (const m of media) validateKnownMediaBytes(m.bytes, m.mimeType)
  const speech = p.capability === 'speech.transcribe'
  if (speech) ensure(media.length === 1 && /^(audio|video)\//u.test(media[0].mimeType), 'media_required')
  const data =
    'server' in p.target && media.length
      ? {
          ...input.data,
          ...(speech
            ? { audio: media[0].bytes.toString('base64') }
            : { media: media.map((m) => ({ mimeType: m.mimeType, base64: m.bytes.toString('base64') })) }),
        }
      : input.data
  validateShape(p.inputSchema, data)
  const usage = {
    ...(input.usage ?? publicUsage(input)),
    providerInstallationId: option.targetId,
    adapterId: option.key,
    capability: p.capability,
  }
  if (usageBudgetBlocked(usage) || usageBudgetBlocked({ ...usage, installationId: option.targetId }))
    throw new Error('usage_budget')
  const operation =
    'inference' in p.target
      ? undefined
      : beginUsageOperation(usage, [{ provider: option.targetName, model: p.target.tool, attempts: 1 }])
  operation?.('running')
  const untrack = db.track(grant.nonce, stop)
  const detach = getExtensionManager().onInstallationsChanged(() => {
    try {
      current()
    } catch {
      stop.abort()
    }
  })
  try {
    let result: unknown
    if ('inference' in p.target) {
      const { executeBackgroundCapability } = await import('./background-capabilities')
      await input.checkFiles?.()
      current()
      result = await executeBackgroundCapability({
        installationId: option.targetId,
        taskId: p.id,
        capability: p.target.inference,
        localOnly: route.localOnly,
        signal,
        assertCurrent: current,
        usage,
        media,
        instruction: p.target.instruction,
        schema: p.outputSchema,
        data: transform(p.input, data),
        select: (t) => input.select?.({ ...t, adapter: option.key }),
      })
      result = transform(p.output, result)
    } else {
      input.select?.({ provider: option.targetName, modelId: p.target.tool, adapter: option.key })
      result = await callService(
        option,
        data,
        usage,
        signal,
        current,
        input.checkFiles,
        () => {
          current()
          if (p.effects.includes('write')) input.beforeWrite?.()
        },
        grant.automatic,
      )
    }
    current()
    publicData(result)
    validateShape(p.outputSchema, result)
    if (speech) {
      const { parseTranscription } = await import('../voice/transcription-contract')
      result = parseTranscription(result, input.data.timestamps)
      for (const f of client.features ?? []) if (f === 'word' || f === 'segment') parseTranscription(result, f)
    }
    await input.checkFiles?.()
    current()
    const evidence = db.get('evidence', option.key)
    if (evidence) db.put('evidence', option.key, { ...evidence, observed: Date.now() })
    operation?.('completed')
    return result
  } catch (error) {
    operation?.(signal.aborted ? 'cancelled' : 'failed')
    throw error
  } finally {
    detach()
    untrack()
  }
}

interface Page {
  installationId: string
  appId: string
  access: 'read' | 'read-write'
  signal: AbortSignal
  leases?: ExtensionFileLeases
  assertCurrent(): void
}

const running = new Map<string, AbortController>()
registerAppShutdownActivity(sink => {
  for (const delivery of running.values()) sink.operation(delivery)
})
async function processDelivery(
  page: Page,
  scope: Caller,
  id: string,
  initial: Delivery,
  data: unknown,
  leases: string[],
  revision: string,
) {
  const db = capabilityStore()
  const controller = new AbortController()
  running.set(initial.attempt, controller)
  const untrack = db.track(initial.binding, controller)
  const files: Awaited<ReturnType<ExtensionFileLeases['open']>>[] = []
  const active = () => {
    if (!db.db.open || db.closing) return false
    const row = db.get('delivery', id)
    return row?.status === 'running' && row.attempt === initial.attempt && row.binding === initial.binding
  }
  const current = () => {
    controller.signal.throwIfAborted()
    page.signal.throwIfAborted()
    page.assertCurrent()
    ensure(active() && selection(scope).route.revision === revision, 'binding_expired')
  }
  const finish = (record: Delivery) => {
    if (active()) db.put('delivery', id, record)
  }
  try {
    const media = []
    for (const key of leases) {
      current()
      ensure(page.leases, 'invalid_lease')
      const file = await page.leases.open(key).catch(() => {
        throw new Error('lease_expired')
      })
      files.push(file)
      ensure(file.mime, 'unsupported_input')
      current()
      media.push({
        name: 'media',
        mimeType: file.mime,
        bytes: await file.handle.readFile({
          signal: AbortSignal.any([controller.signal, page.signal, file.signal]),
        }),
      })
    }
    const signal = AbortSignal.any([controller.signal, page.signal, ...files.map((f) => f.signal)])
    const checkFiles = async () => {
      for (const file of files)
        await file.check().catch(() => {
          throw new Error('lease_expired')
        })
    }
    await checkFiles()
    current()
    const value = await executePublicCapability({
      ...scope,
      data,
      media,
      signal,
      assertCurrent: current,
      checkFiles,
      beforeWrite() {
        current()
        initial.submittedWrite = true
        db.put('delivery', id, initial)
      },
    })
    signal.throwIfAborted()
    current()
    finish({ ...initial, status: 'ready', value })
  } catch (error) {
    const cancelled = controller.signal.aborted || page.signal.aborted
    const reason = initial.submittedWrite
      ? 'completion_unknown'
      : cancelled
        ? 'cancelled'
        : error instanceof Error && /^[a-z_]+$/u.test(error.message)
          ? error.message
          : 'execution_failed'
    finish({ ...initial, status: reason === 'completion_unknown' ? 'unknown' : cancelled ? 'cancelled' : 'failed', reason })
  } finally {
    running.delete(initial.attempt)
    untrack()
    for (const f of files) await f.handle.close().catch(() => {})
  }
}

export async function capabilityPageRequest(page: Page, raw: Record<string, unknown>) {
  page.assertCurrent()
  ensure(
    ![
      'installationId',
      'appId',
      'server',
      'tool',
      'path',
      'provider',
      'target',
      'owner',
      'binding',
      'caller',
      'credentials',
    ].some((k) => Object.hasOwn(raw, k)),
    'not_authorized',
  )
  const db = capabilityStore()
  const view = capabilityView()
  const clients = view.consumers.filter(
    (c) => c.installationId === page.installationId && c.appId === page.appId && !c.taskId,
  )
  const scope = (publicCapability: string) => ({
    installationId: page.installationId,
    appId: page.appId,
    taskId: '',
    publicCapability,
  })
  const inspect = (c: (typeof clients)[number]) => {
    const { route } = selection(scope(c.id), view)
    return {
      id: c.id,
      capability: c.capability,
      contractVersion: c.contractVersion,
      reason: route.reason,
      available: route.available,
    }
  }
  if (raw.type === 'capability:list') return { items: clients.map(inspect) }
  if (raw.type === 'capability:inspect') {
    const client = clients.find((c) => c.id === raw.id)
    ensure(client, 'unknown_consumer')
    const p = view.options.find((o) => o.key === client.selected)?.provider
    const item = inspect(client)
    return {
      ...item,
      ...(item.available && p && { inputSchema: p.inputSchema, outputSchema: p.outputSchema, features: p.features }),
    }
  }
  ensure(page.access === 'read-write', 'not_authorized')
  const operationId = field(raw.operationId)
  const installation = getExtensionManager()
    .readWorkbenchInstallations()
    .find((i) => i.id === page.installationId && i.installed && i.enabled)
  ensure(installation, 'disabled')
  const owner = digest([installation.id, installation.lineage, page.appId])
  const id = digest([owner, operationId])
  let record = db.get('delivery', id)
  if (raw.type === 'capability:run') {
    const client = clients.find((c) => c.id === raw.id)
    ensure(client && !client.reason, client?.reason ?? 'unknown_consumer')
    const { route, grant, option } = selection(scope(client.id), view)
    ensure(grant && option?.targetId && route.available, route.reason ?? 'not_authorized')
    const leaseIds = raw.leaseIds ?? []
    ensure(
      Array.isArray(leaseIds) && leaseIds.every((l) => typeof l === 'string') && new Set(leaseIds).size === leaseIds.length,
      'invalid_lease',
    )
    ensure(isJsonObject(raw.data), 'invalid_input')
    publicData(raw.data)
    const fingerprint = digest([client.key, raw.data, leaseIds])
    if (record) ensure(record.fingerprint === fingerprint, 'request_conflict')
    else {
      ensure(!isAppShutdownCommitted(), 'host_shutting_down')
      record = {
        owner,
        binding: grant.nonce,
        status: 'running',
        fingerprint,
        attempt: randomUUID(),
        installationId: page.installationId,
        providerId: option.installationId,
        targetId: option.targetId,
      }
      ensure(db.claim(id, record), 'request_conflict')
      void processDelivery(page, scope(client.id), id, record, raw.data, leaseIds, route.revision)
    }
  }
  ensure(
    record &&
      record.owner === owner &&
      record.installationId === page.installationId &&
      clients.some(
        (c) =>
          (raw.id === undefined || raw.id === c.id) &&
          !c.reason &&
          db.get('grant', c.key)?.nonce === record?.binding &&
          inspect(c).available,
      ),
    'unknown_request',
  )
  if (raw.type === 'capability:cancel' && record.status === 'running') {
    running.get(record.attempt)?.abort()
    record = {
      ...record,
      status: record.submittedWrite ? 'unknown' : 'cancelled',
      reason: record.submittedWrite ? 'completion_unknown' : 'cancelled',
    }
    db.put('delivery', id, record)
  }
  if (raw.type === 'capability:ack' && record.status === 'ready') {
    record = { ...record, status: 'delivered', value: undefined }
    db.put('delivery', id, record)
  }
  return { operationId, status: record.status, reason: record.reason, value: record.value }
}
