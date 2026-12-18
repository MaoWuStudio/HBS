// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type { CapabilityView } from '@shared/extensions/businessCapabilities'
import type { MarketplaceRepairPlan, MarketplaceRepairResult } from '@shared/extensions/marketplaceRepairs'
import { resolvePluginInstallScope } from '@shared/extensions/pluginInstallScope'
import type { PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'
import type { PluginManagementService } from './plugin-management'

interface RepairPorts {
  view(): CapabilityView
  entries(): readonly PluginMarketplaceCatalogEntry[]
  service(): PluginManagementService | undefined
  permission(revision: string, allowed?: boolean): boolean
}

function sourceLabel(entry: PluginMarketplaceCatalogEntry) {
  const source = entry.source
  if (source.kind === 'mcp-stdio') return [source.command, ...source.args].join(' ')
  return source.kind === 'github' ? source.repository + (source.ref ? '@' + source.ref : '') + '/' + (source.subdirectory ?? '') : source.url
}

/** A review is bound to the exact consumer revisions and catalog declaration. A new source,
 * same-name reinstall or authorization change invalidates it instead of silently retargeting. */
export function createMarketplaceRepairService(ports: RepairPorts) {
  const inFlight = new Map<string, Promise<MarketplaceRepairResult['receipts'][number]>>()
  function plans(): MarketplaceRepairPlan[] {
    const { options, consumers } = ports.view()
    const missing = options.filter(option => option.reason === 'missing_target' && option.targetName)
    const entries = ports.entries()
    return [...new Set(missing.map(option => option.targetName))].map(packageId => {
      const requiredBy = missing.filter(option => option.targetName === packageId)
      const clients = consumers.filter(client => requiredBy.some(option => client.options.includes(option.key)))
      const matching = entries.filter(entry => entry.packageIds.includes(packageId))
      const entry = matching.length === 1 ? matching[0] : undefined
      const blocked = !entry ? (matching.length ? 'ambiguous' : 'missing') : entry.source.kind === 'mcp-http'
        || (entry.source.kind === 'mcp-stdio' && entry.packageIds[0] !== packageId) ? 'incompatible' : undefined
      const revision = createHash('sha256').update(JSON.stringify([packageId, entry, requiredBy.map(o => [o.key, o.revision]),
        clients.map(c => [c.key, c.revision])])).digest('hex')
      // Only a local declaration can be recreated without fetching mutable remote code.
      const canAutomate = !blocked && entry?.source.kind === 'mcp-stdio'
      return { packageId, consumers: [...new Set([...requiredBy.map(o => o.provider.title), ...clients.map(c => c.label)])], revision,
        ...(entry && { catalogId: entry.id, source: sourceLabel(entry) }), blocked, canAutomate,
        automatic: canAutomate && ports.permission(revision) }
    })
  }

  async function install(plan: MarketplaceRepairPlan, automatic: boolean, assertCurrent: () => void): Promise<MarketplaceRepairResult['receipts'][number]> {
    const { packageId, revision, catalogId } = plan
    const live = () => plans().find(item => item.revision === revision && !item.blocked)
    const current = live()
    if (!catalogId || !current || (automatic && !current.automatic)) return { packageId, state: 'changed' }
    try {
      assertCurrent()
      const result = await ports.service()?.execute({
        action: 'install', catalogId, scope: resolvePluginInstallScope('dependency'),
      }, {
        sessionId: '', invocationId: randomUUID(), assertCurrent, dependencyPackageId: packageId,
        approve: async () => {
          assertCurrent()
          const latest = live()
          if (!latest || (automatic && !latest.automatic)) return { approved: false, status: 'denied', message: 'repair_plan_changed' }
          if (latest.automatic) ports.permission(revision, false)
          return { approved: true }
        },
        assertLocalRead: () => { throw new Error('repair_local_source_unavailable') },
      })
      if (result?.status === 'completed' && result.installation?.packageId === packageId) return { packageId, state: 'installed' }
      return { packageId, state: result?.saved || result?.status === 'completion_unknown' ? 'uncertain' : 'failed' }
    } catch { return { packageId, state: 'uncertain' } }
  }

  return async (raw: unknown, assertCurrent: () => void): Promise<MarketplaceRepairResult> => {
    if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error('invalid_repair_request')
    assertCurrent()
    const current = plans()
    if ((raw.action === 'allow' || raw.action === 'revoke') && 'revision' in raw && typeof raw.revision === 'string') {
      const plan = current.find(item => item.revision === raw.revision && item.canAutomate)
      if (!plan) throw new Error('repair_plan_changed')
      ports.permission(plan.revision, raw.action === 'allow')
      return { plans: plans(), receipts: [] }
    }
    const automatic = raw.action === 'review'
    const revisions = automatic ? current.filter(plan => plan.automatic).map(plan => plan.revision)
      : raw.action === 'install' && 'revisions' in raw && Array.isArray(raw.revisions)
        && raw.revisions.every(id => typeof id === 'string') ? [...new Set<string>(raw.revisions)] : undefined
    if (!revisions) throw new Error('invalid_repair_request')
    const selected = revisions.map(revision => {
      const plan = current.find(item => item.revision === revision && !item.blocked)
      if (!plan) throw new Error('repair_plan_changed')
      return plan
    })
    const receipts: MarketplaceRepairResult['receipts'] = []
    for (const plan of selected) {
      const task = inFlight.get(plan.packageId) ?? install(plan, automatic, assertCurrent).finally(() => inFlight.delete(plan.packageId))
      inFlight.set(plan.packageId, task)
      receipts.push(await task)
    }
    return { plans: selected.length ? plans() : current, receipts }
  }
}
