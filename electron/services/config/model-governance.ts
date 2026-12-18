// SPDX-License-Identifier: MPL-2.0
import { readModelGovernanceRequest, readProbePolicy, type ModelGovernanceRequest,
  type ModelCapabilitySnapshot, type ModelProbe } from '@shared/providers/providerModelGovernance'
import { removeContextWindowOverflowObservation } from '../providers/capabilities/context-window-overflow-observation-store'
import { verifyProviderModel } from '../providers/auth/provider-verification'
import { capabilityDatabase, changeModelObservations, readModelObservations } from '../providers/capabilities/model-observations'
import { modelSnapshot, resolveModelTarget, saveModelOverrides, type Target } from './model-governance-target'
import { registerRuntimeConfigurationListener } from './config-store'

interface PolicyRecord extends Target {
  scope: string
  policy: string
  spent: number
  revision: string
  present: number
  issue?: string
}

const active = new Map<string, { controller: AbortController; item: ModelProbe; automatic: boolean; task: ReturnType<typeof verifyProviderModel> }>()
const readPolicy = (scope: string) => capabilityDatabase().prepare('SELECT * FROM model_test_policies WHERE scope=?').get(scope) as PolicyRecord | undefined

function execute(input: Target, target: ReturnType<typeof resolveModelTarget>, item: ModelProbe, automatic: boolean, signal?: AbortSignal) {
  const { config, revision, scope } = target
  const existing = active.get(scope)
  if (existing) {
    if (existing.item === item && existing.automatic === automatic) return existing.task
    throw new Error('provider_test_in_progress')
  }
  const db = capabilityDatabase()
  const controller = new AbortController()
  const cancel = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  const task = verifyProviderModel(config, cancel, { item, automatic, authorize() {
    cancel.throwIfAborted()
    const current = resolveModelTarget(input)
    if (revision !== current.revision || !db.open) throw new Error('provider_changed_since_review')
    if (!automatic) return
    const row = readPolicy(scope)
    if (!row || row.revision !== revision || !current.present) throw new Error('provider_test_disabled')
    const policy = readProbePolicy(JSON.parse(row.policy))
    if (policy.item !== item || policy.localOnly && !current.local) throw new Error('provider_test_out_of_scope')
    const reserved = db.prepare('UPDATE model_test_policies SET spent=spent+1 WHERE scope=? AND revision=? AND spent<?')
      .run(scope, revision, policy.requests)
    if (!reserved.changes) throw new Error('usage_budget')
  } }).finally(() => { if (active.get(scope)?.controller === controller) active.delete(scope) })
  active.set(scope, { controller, item, automatic, task })
  return task
}

export function verifySavedModel(input: Target, signal?: AbortSignal, item: ModelProbe = 'tools') {
  return execute(input, resolveModelTarget(input), item, false, signal)
}

async function checkPolicy(row: PolicyRecord) {
  const db = capabilityDatabase()
  const issue = (reason: string | null) => {
    if (db.open) db.prepare('UPDATE model_test_policies SET issue=? WHERE scope=? AND revision=?').run(reason, row.scope, row.revision)
  }
  try {
    const policy = readProbePolicy(JSON.parse(row.policy))
    const current = resolveModelTarget(row)
    if (current.scope !== row.scope) { issue('target_changed'); return }
    if (row.revision === current.revision) return
    const claimed = db.prepare('UPDATE model_test_policies SET revision=?,present=?,issue=NULL WHERE scope=? AND revision=?')
      .run(current.revision, Number(current.present), row.scope, row.revision)
    if (!claimed.changes) return
    row.revision = current.revision
    if (!current.present || policy.trigger === 'added' && row.present) return
    if (policy.localOnly && !current.local) { issue('local_only'); return }
    if (row.spent + (policy.item === 'tools' ? 2 : 1) > policy.requests) { issue('usage_budget'); return }
    if (active.has(row.scope)) { issue('provider_test_in_progress'); return }
    // The loopback service can itself route a tag to the cloud. Keep the test's
    // restriction until the actual model request, including a later tool reply.
    const target = policy.localOnly ? { ...current, config: { ...current.config, localOnly: true } } : current
    const result = await execute(row, target, policy.item, true)
    if (!result.ok) issue('unconfirmed')
  } catch { issue('unavailable') }
}

/** Only explicit saved channel changes can trigger an authorized test. Reading the UI or starting the app never does. */
export function observeModelPolicyChanges() {
  const detach = registerRuntimeConfigurationListener(change => {
    if (!change.providers?.length) return
    const db = capabilityDatabase()
    for (const provider of change.providers) {
      const rows = db.prepare('SELECT * FROM model_test_policies WHERE provider=?').all(provider) as PolicyRecord[]
      for (const row of rows) void checkPolicy(row)
    }
  })
  return () => {
    detach()
    for (const test of active.values()) test.controller.abort()
  }
}

function inspect(input: Target): ModelCapabilitySnapshot {
  const target = resolveModelTarget(input)
  const row = readPolicy(target.scope)
  return { ...modelSnapshot(target), ...readModelObservations(target.scope), testing: active.has(target.scope),
    policy: row && readProbePolicy(JSON.parse(row.policy)), spent: row?.spent ?? 0, blocked: row?.issue ?? undefined }
}

function changePolicy(input: Extract<ModelGovernanceRequest, { action: 'schedule' }>, target: ReturnType<typeof resolveModelTarget>) {
  const { scope, account, present, local, revision } = target
  const db = capabilityDatabase()
  const { policy } = input
  if (policy?.localOnly && !local) throw new Error('provider_test_out_of_scope')
  if (active.get(scope)?.automatic) active.get(scope)?.controller.abort()
  if (!policy) {
    db.prepare('DELETE FROM model_test_policies WHERE scope=?').run(scope)
    return
  }
  db.prepare(`INSERT INTO model_test_policies(scope,provider,model,keyId,policy,spent,revision,present)
      VALUES(?,?,?,?,?,0,?,?) ON CONFLICT(scope) DO UPDATE SET policy=excluded.policy,revision=excluded.revision,present=excluded.present,issue=NULL`)
    .run(scope, input.provider, input.model, account ?? null, JSON.stringify(policy), revision, Number(present))
}

export async function governProviderModel(raw: unknown, signal?: AbortSignal) {
  const input = readModelGovernanceRequest(raw)
  if (input.action === 'inspect') return inspect(input)
  const target = resolveModelTarget(input)
  if (input.revision !== target.revision) throw new Error('provider_changed_since_review')
  switch (input.action) {
    case 'save': saveModelOverrides(input, target); break
    case 'clear': changeModelObservations(target.identity); removeContextWindowOverflowObservation(target.context.identity); break
    case 'observe': changeModelObservations(target.identity, input.enabled); break
    case 'stop': active.get(target.scope)?.controller.abort(); break
    case 'schedule': changePolicy(input, target); break
    case 'verify': await execute(input, target, input.item, false, signal); break
  }
  return inspect(input)
}
