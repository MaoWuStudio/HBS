// SPDX-License-Identifier: MPL-2.0
import type { DashboardModelRates, SessionDashboardRates } from '@shared/providers/providerRateLimits'
import { DashboardRateError, type DashboardBinding, type DashboardObservationSet } from './dashboard-rate-types'
import type { ProviderDashboardRateCache } from './provider-dashboard-rate-cache'
import { stripGoogleModelPrefix } from '../google-generate-content/endpoint'

type Route = Pick<SessionDashboardRates, 'credentialId' | 'model' | 'endpointFingerprint'>
type Group = {
  binding: DashboardBinding
  models: Map<string, DashboardModelRates>
  status: SessionDashboardRates['status']
  accessIssue?: SessionDashboardRates['accessIssue']
  nextAt: number
  checkedAt?: number
  truncated: boolean
  controller?: AbortController
  timer?: ReturnType<typeof setTimeout>
}
const interval = 15 * 60_000
const groupKey = (binding: DashboardBinding) => JSON.stringify([binding.organizationId, binding.projectId])

/** One read and one refresh timer for all admitted sessions in an explicitly bound
 * organization/project. A successful refresh may have no new metric observations. */
export class ProviderDashboardRateService {
  private readonly routes = new Map<string, { route: Route; group?: string }>()
  private readonly detached = new Set<string>()
  private readonly groups = new Map<string, Group>()
  private readonly cooldowns = new Map<string, number>()
  private scheduled = false
  private stopped = false
  constructor(
    private readonly binding: (keyId: string, endpointFingerprint: string) => DashboardBinding | undefined,
    private readonly collect: (binding: DashboardBinding, signal: AbortSignal, models?: readonly string[]) => Promise<DashboardObservationSet>,
    private readonly changed: (sessionId: string) => void,
    private readonly recovery: {
      cache?: Pick<ProviderDashboardRateCache, 'read' | 'write' | 'invalidate'>
      restoreRoute?: (sessionId: string) => Route | undefined
      provider?: SessionDashboardRates['provider']
    } = {},
  ) {}

  track(sessionId: string, route?: Route) {
    if (this.stopped) return
    const previous = this.routes.get(sessionId)
    if (route) {
      this.detached.delete(sessionId)
      if (!previous || route.credentialId !== previous.route.credentialId || route.endpointFingerprint !== previous.route.endpointFingerprint) {
        this.routes.set(sessionId, { route })
        if (previous) this.changed(sessionId)
      } else if (previous.route.model !== route.model) { previous.route = route; this.changed(sessionId) }
    } else {
      if (!this.routes.delete(sessionId)) return
      if (this.recovery.restoreRoute) this.detached.add(sessionId)
      this.changed(sessionId)
    }
    this.refreshBindings()
  }

  refreshBindings() {
    if (this.scheduled || this.stopped || !this.routes.size && !this.groups.size) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; if (!this.stopped) this.reconcile() })
  }

  private resolve(route: Route) {
    try { return this.binding(route.credentialId, route.endpointFingerprint) } catch { return undefined }
  }
  private reconcile() {
    const keys = new Map<string, DashboardBinding | undefined>()
    const members = new Map<string, DashboardBinding[]>()
    for (const [id, session] of this.routes) {
      const key = JSON.stringify([session.route.credentialId, session.route.endpointFingerprint])
      if (!keys.has(key)) keys.set(key, this.resolve(session.route))
      const bound = keys.get(key), group = bound && groupKey(bound)
      if (group && bound) {
        const logins = members.get(group) ?? []
        if (!logins.some(login => login.connectionId === bound.connectionId)) logins.push(bound)
        members.set(group, logins)
      }
      if (session.group !== group) { session.group = group; this.changed(id) }
    }
    for (const [key, group] of this.groups) {
      const bindings = members.get(key)
      if (!bindings) {
        group.controller?.abort()
        group.controller = undefined
        // Retain a fresh verified result until its normal expiry. Switching chats
        // or deleting the last session must not turn the next send into a new poll.
        if (group.status !== 'ready' || group.nextAt <= Date.now()) {
          this.dispose(group); this.groups.delete(key)
        }
      } else if (!bindings.some(b => b.connectionId === group.binding.connectionId)) {
        group.binding = bindings[0]
        if (group.controller) this.start(key, group)
      }
    }
    for (const [key, bindings] of members) {
      if (this.groups.has(key)) continue
      const cached = this.recovery.cache?.read(bindings[0])
      const group: Group = { binding: bindings[0], models: cached?.models ?? new Map(), status: cached ? 'ready' : 'loading', nextAt: 0, checkedAt: cached?.checkedAt, truncated: cached?.truncated ?? false }
      this.groups.set(key, group)
      const age = cached ? Date.now() - cached.checkedAt : Infinity
      if (age >= 0 && age < interval) this.schedule(key, group, interval - age)
      else this.start(key, group)
      if (cached) this.notify(key)
    }
  }
  private notify(key: string) {
    for (const [id, session] of this.routes) if (session.group === key) this.changed(id)
  }
  private dispose(group: Group) {
    clearTimeout(group.timer)
    group.controller?.abort()
  }
  private schedule(key: string, group: Group, delay: number) {
    clearTimeout(group.timer)
    group.nextAt = Date.now() + delay
    const timer = setTimeout(() => {
      this.reconcile()
      if (this.groups.get(key) === group && group.timer === timer) this.start(key, group)
    }, delay)
    group.timer = timer
    timer.unref?.()
  }
  private start(key: string, group: Group) {
    if (group.controller && group.status === 'loading' && group.nextAt <= Date.now()) {
      group.status = 'unavailable'
      this.notify(key)
    }
    group.controller?.abort()
    const organization = group.binding.organizationId
    const delay = (this.cooldowns.get(organization) ?? 0) - Date.now()
    if (delay > 0) {
      group.status = 'rate_limited'; this.schedule(key, group, Math.min(delay, interval)); this.notify(key)
      return
    }
    this.cooldowns.delete(organization)
    const controller = new AbortController()
    group.controller = controller
    this.schedule(key, group, interval)
    // If the website explicitly truncated its project-wide summary, ask for the
    // active models together on the next scheduled read instead of polling per chat.
    const focused = group.truncated ? [...new Set([...this.routes.values()].filter(session => session.group === key)
      .map(session => session.route.model))].sort((a, b) => Number(group.models.has(a.toLowerCase())) - Number(group.models.has(b.toLowerCase()))) : []
    const current = () => !controller.signal.aborted && this.groups.get(key) === group
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return this.collect(group.binding, controller.signal, focused)
    }).then(snapshot => {
      if (!current()) return
      this.reconcile()
      if (!current()) return
      if (focused.length) {
        for (const model of focused) group.models.delete(model.toLowerCase())
        for (const [model, readings] of snapshot.models) group.models.set(model, readings)
      } else {
        group.models = snapshot.models
        group.truncated = snapshot.truncated
      }
      group.checkedAt = Date.now()
      group.accessIssue = undefined
      group.status = 'ready'; this.notify(key)
      try {
        this.recovery.cache?.write(group.binding, { models: group.models, truncated: group.truncated, checkedAt: group.checkedAt })
      } catch { /* A cache write cannot discard an official response. */ }
    }).catch(error => {
      if (!current()) return
      group.status = error instanceof DashboardRateError ? error.status : 'unavailable'
      group.accessIssue = error instanceof DashboardRateError ? error.accessIssue : undefined
      if (group.status === 'authorization_required') {
        group.models = new Map()
        group.checkedAt = undefined
        try { this.recovery.cache?.invalidate(group.binding) } catch { /* Keep access blocked in this process. */ }
      }
      if (error instanceof DashboardRateError && error.status === 'rate_limited') {
        const retryAt = Date.now() + Math.max(interval, error.retryAfterMs ?? 0)
        this.cooldowns.set(organization, Math.max(retryAt, this.cooldowns.get(organization) ?? 0))
        this.schedule(key, group, interval)
      }
      this.notify(key)
    }).finally(() => {
      if (group.controller === controller) group.controller = undefined
    })
  }
  read(sessionId: string, selectedModel?: string): SessionDashboardRates | undefined {
    if (!this.stopped && selectedModel && !this.routes.has(sessionId) && !this.detached.has(sessionId) && this.recovery.restoreRoute) {
      try {
        const route = this.recovery.restoreRoute(sessionId)
        if (route) { this.routes.set(sessionId, { route }); this.reconcile() }
      } catch { /* Incomplete or legacy history cannot establish an account binding. */ }
    }
    const session = this.routes.get(sessionId)
    if (!session?.group) return
    const bound = this.resolve(session.route)
    if (!bound || groupKey(bound) !== session.group) { this.refreshBindings(); return }
    const group = this.groups.get(session.group)
    if (!group) return
    const model = selectedModel || session.route.model
    const provider = this.recovery.provider ?? 'openai'
    const modelKey = provider === 'openai' ? model : stripGoogleModelPrefix(model)
    return { provider, ...session.route, model, status: group.status, checkedAt: group.checkedAt,
      ...(group.accessIssue && (group.status === 'authorization_required' || group.status === 'unavailable') ? { accessIssue: group.accessIssue } : {}),
      ...group.models.get(modelKey.toLowerCase()) }
  }
  stop() {
    this.stopped = true
    for (const group of this.groups.values()) this.dispose(group)
    this.groups.clear(); this.routes.clear(); this.detached.clear(); this.cooldowns.clear()
  }
}
