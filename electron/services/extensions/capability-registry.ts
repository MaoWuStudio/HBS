// SPDX-License-Identifier: MPL-2.0
import type {
  HbsCapabilityProvider as Provider,
  HbsCapabilityRequirement as Requirement,
} from '@hongbaoshu/frontend-api/plugin'
import type { CapabilityClient, CapabilityOption, CapabilityView } from '@shared/extensions/businessCapabilities'
import { getExtensionManager } from './extension-manager-instance'
import { digest } from './background-store'
import { capabilityStore, mergeProvider } from './capability-store'
import { ensure } from './capability-contract'

type Installation = ReturnType<ReturnType<typeof getExtensionManager>['readWorkbenchInstallations']>[number]
function identity(i?: Installation) {
  return i && [i.id, i.lineage, i.executionDigest ?? i.contentDigest]
}
function meaning(p: Provider) {
  const { title, aliases, ...rest } = p
  void title
  void aliases
  return rest
}

// Only the Host invokes this projection, after resolving a saved personal command.
// Do not add personal consumers to discovery, plugin management or Chat.
export interface PersonalConsumer {
  key: string
  semantics: string
  name: string
  capability: string
}

export function capabilityView(personal?: PersonalConsumer): CapabilityView {
  const manager = getExtensionManager()
  const installed = manager.readWorkbenchInstallations().filter((i) => i.installed)
  const db = capabilityStore()
  const options: CapabilityOption[] = [],
    consumers: CapabilityClient[] = []
  const services = installed.flatMap((i) => {
    if (!i.enabled) return []
    try {
      return manager
        .ownedServiceKeys(i.id)
        .map((server) => ({ server, packageId: i.manifest.id, version: i.manifest.version }))
    } catch {
      return []
    }
  })
  const drafts = db.all('draft')
  function add(key: string, provider: Provider, owner?: Installation, review?: string[], upstream?: string) {
    const t = provider.target
    const pkg = 'server' in t ? (t.packageId ?? owner?.manifest.id) : owner?.manifest.id
    const profile = pkg === '@profile' && 'server' in t
    const targets = pkg === owner?.manifest.id && owner ? [owner] : installed.filter((i) => i.manifest.id === pkg)
    const target = targets.length === 1 ? targets[0] : undefined
    const revision = digest([key, meaning(provider), identity(owner), identity(target)])
    const last = db.get('evidence', key)
    const evidence = last?.revision === revision ? last : undefined
    const namespace = provider.capability.split(':')
    let reason: string | undefined
    if (owner && !owner.enabled) reason = 'disabled'
    else if (review?.length) reason = 'conflict'
    else if (
      namespace.length > 1 &&
      namespace[0] !== owner?.manifest.id &&
      !(
        namespace[0] === pkg &&
        target?.manifest.contributes.capabilityProviders?.some(
          (entry) => entry.capability === provider.capability && entry.contractVersion === provider.contractVersion,
        )
      )
    )
      reason = 'invalid_namespace'
    else if (profile)
      reason = evidence?.reason ?? (!evidence?.checked ? 'needs_check' : !evidence.verified ? 'needs_example' : undefined)
    else if (!target) reason = targets.length ? 'ambiguous_target' : 'missing_target'
    else if (!target.enabled) reason = 'target_disabled'
    else if ('server' in t) {
      if (t.version && t.version !== target.manifest.version) reason = 'target_version'
      else if (!services.some((s) => s.packageId === pkg && s.server === t.server)) reason = 'missing_service'
      else if (
        target.manifest.contributes.backgroundTasks?.some(
          ({ service: s }) => s?.server === t.server && [s.start, s.query, s.resume, s.cancel].includes(t.tool),
        )
      )
        reason = 'private_operation'
      else if (evidence?.reason) reason = evidence.reason
      else if (!evidence?.checked) reason = 'needs_check'
      else if ((provider.input || provider.output || provider.features?.length) && !evidence.verified)
        reason = 'needs_example'
    }
    options.push({
      key,
      revision,
      provider,
      installationId: owner?.id,
      targetId: profile ? '@profile' : target?.id,
      targetName: profile ? '@profile/' + t.server : (pkg ?? ''),
      packageId: owner?.manifest.id,
      reason,
      review,
      upstream,
      repaired: !!evidence?.previousTool,
      checked: evidence?.checked,
      verified: evidence?.verified,
      observed: evidence?.observed,
    })
  }
  for (const i of installed)
    for (const provider of i.manifest.contributes.capabilityProviders ?? []) {
      add(i.id + '/' + provider.id, provider, i)
    }
  for (const [id, draft] of drafts) {
    if (!draft.provider) continue
    const upstream = options.find((o) => o.key === draft.source)
    if (draft.source && draft.base && upstream) {
      const merged = mergeProvider(draft.base, draft.provider, upstream.provider)
      add('local/' + id, merged.provider, undefined, merged.conflicts, draft.source)
    } else add('local/' + id, draft.provider, undefined, draft.source ? ['upstream'] : undefined)
  }
  function consume(r: Requirement, i?: Installation, taskId?: string, owner?: PersonalConsumer) {
    const installationId = i?.id ?? (owner ? '@personal:' + owner.key : '@chat')
    const key = JSON.stringify([installationId, r.appId, r.id, taskId ?? null])
    const revision = digest([
      owner ? [installationId, owner.semantics] : identity(i),
      r,
      taskId,
      taskId && i?.manifest.contributes.backgroundTasks?.find((t) => t.id === taskId),
    ])
    const grant = db.get('grant', key)
    const compatible = options.filter(
      (o) =>
        o.provider.capability === r.capability &&
        o.provider.contractVersion === r.contractVersion &&
        (r.features ?? []).every((f) => o.provider.features?.includes(f)) &&
        (r.mediaTypes ?? []).every((f) => o.provider.mediaTypes?.includes(f)),
    )
    const selected = compatible.find((o) => o.key === grant?.option)
    const app = i?.manifest.contributes.apps.find((app) => app.id === r.appId)
    const reason =
      i && (!i.enabled || !app || (!taskId && app.capabilities?.businessCapabilitiesV1 !== 'read-write'))
        ? 'consumer_disabled'
        : !grant
          ? !compatible.length
            ? 'missing_provider'
            : compatible.length > 1
              ? 'choose_provider'
              : 'needs_auth'
          : grant.caller !== revision
            ? 'consumer_changed'
            : !selected
              ? 'provider_missing'
              : grant.revision !== selected.revision
                ? 'provider_changed'
                : grant.suspended
                  ? 'revoked'
                  : selected.reason
    consumers.push({
      ...r,
      key,
      revision,
      installationId,
      taskId,
      label: i?.manifest.name ?? owner?.name ?? 'Chat',
      reason,
      selected: grant?.option,
      options: compatible.map((o) => o.key),
      local: grant?.local,
      automatic: grant?.automatic,
    })
  }
  for (const i of installed)
    for (const req of i.manifest.contributes.consumesCapabilities ?? []) {
      consume(req, i)
      for (const task of i.manifest.contributes.backgroundTasks ?? [])
        if (task.appId === req.appId && task.publicCapability === req.id) consume(req, i, task.id)
    }
  if (personal) consume({ id: personal.capability, appId: '@personal', contractVersion: 1, capability: personal.capability },
    undefined, undefined, personal)
  const chatIds = new Set([
    ...options.map((o) => o.provider.capability),
    ...db.all('grant').flatMap(([k]) => {
      try {
        const [id, , name] = JSON.parse(k)
        return id === '@chat' && typeof name === 'string' ? [name] : []
      } catch {
        return []
      }
    }),
  ])
  for (const id of chatIds) consume({ id, appId: '@chat', contractVersion: 1, capability: id })
  return {
    options,
    consumers,
    services,
    drafts: drafts.flatMap(([, d]) => (d.provider ? [d.provider] : [])),
    previous: drafts.filter(([, d]) => d.previous).map(([id]) => id),
    revisions: Object.fromEntries(drafts.map(([id, d]) => [id, digest(d)])),
  }
}

export function checkDependency(view: CapabilityView, client: CapabilityClient, option: CapabilityOption) {
  ensure(client.options.includes(option.key), 'incompatible_features')
  ensure(!option.reason, option.reason)
  // Only follow active dependencies. A pure provider need not depend on a different operation it offers.
  const visit = (id: string | undefined, seen: Set<string>) => {
    if (!id || seen.has(id)) return
    ensure(id !== client.installationId, 'dependency_cycle')
    seen.add(id)
    for (const next of view.consumers.filter((c) => c.installationId === id && !c.reason)) {
      visit(view.options.find((o) => o.key === next.selected)?.targetId, seen)
    }
  }
  if (client.installationId !== option.targetId) visit(option.targetId, new Set())
}
