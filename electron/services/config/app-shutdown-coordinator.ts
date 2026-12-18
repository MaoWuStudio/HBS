// SPDX-License-Identifier: MPL-2.0
import type { AppShutdownAction, AppShutdownSnapshot } from '@shared/app/appShutdown'

type Intent = AppShutdownSnapshot['intent']
type Activity = { readonly ids: readonly string[]; readonly approvals: number }
type Conditions = Activity & { readonly version: string | null }

interface ShutdownPorts {
  activity(): Activity
  downloadedVersion(): string | null
  recheckUpdate(intent: Intent): Promise<boolean>
  updateError(reason: 'unavailable' | 'recheckFailed'): string
  saveDrafts(): Promise<void>
  resumeEditing(): void
  changed(snapshot: AppShutdownSnapshot): void
  /** Synchronously stop accepting new work before any asynchronous teardown. */
  commit(intent: Intent, updateReady: boolean): boolean
}

function sameConditions(a: Conditions, b: Conditions, skipUpdate = false) {
  return (skipUpdate || a.version === b.version) && a.approvals === b.approvals &&
    a.ids.length === b.ids.length && a.ids.every((id, index) => id === b.ids[index])
}

const empty: Conditions = { ids: [], approvals: 0, version: null }

/** One process-wide decision. No approval or queued operation survives a restart. */
export class AppShutdownCoordinator {
  private current: AppShutdownSnapshot = Object.freeze({
    revision: 0, phase: 'idle', intent: 'quit', taskCount: 0, approvals: 0, updateReady: false,
  })
  private conditions = empty
  private poll?: ReturnType<typeof setInterval>
  private phaseRevision = 0
  private disposed = false

  constructor(private readonly ports: ShutdownPorts) {}

  getState(): AppShutdownSnapshot { return this.current }

  dispose(): void {
    this.disposed = true
    clearInterval(this.poll)
    this.poll = undefined
  }

  private publish(phase: AppShutdownSnapshot['phase'], facts = this.conditions, intent = this.current.intent,
    failure?: { error: string; draftFailed?: boolean }): void {
    const revision = this.current.revision + 1
    if (this.current.phase !== phase || this.current.intent !== intent) this.phaseRevision = revision
    this.conditions = facts
    this.current = Object.freeze({
      revision, phase, intent, taskCount: facts.ids.length, approvals: facts.approvals,
      updateReady: facts.version !== null, ...failure,
    })
    // Poll only for an outstanding decision. Authorization never relies on a sampled count.
    if (phase === 'waiting' || phase === 'confirm') {
      this.poll ??= setInterval(() => this.refresh(), 500)
    } else {
      clearInterval(this.poll)
      this.poll = undefined
    }
    this.ports.changed(this.current)
  }

  private fail(error: string, draftFailed = false, intent = this.current.intent, facts = this.conditions) {
    if (this.current.phase === 'saving') this.ports.resumeEditing()
    this.publish('failed', facts, intent, { error, draftFailed })
  }

  private read(intent: Intent): Conditions | null {
    try {
      const version = this.ports.downloadedVersion()
      if (intent === 'update' && version === null) {
        if (this.current.phase !== 'idle') {
          this.fail(this.ports.updateError('unavailable'), false, intent, { ...this.conditions, version: null })
        }
        return null
      }
      const { ids, approvals } = this.ports.activity()
      return { ids: [...ids].sort(), approvals, version }
    } catch (error) {
      console.error('[Shutdown] Unable to read activity:', error)
      this.fail('无法确认活动任务，请重试。', false, intent)
      return null
    }
  }

  request(intent: Intent): AppShutdownSnapshot {
    if (this.disposed) return this.current
    if (this.current.phase === 'waiting') {
      // Another entry point must not silently replace a scheduled restart with a quit.
      this.publish('confirm')
      this.refresh()
    } else if (this.current.phase === 'idle') {
      const facts = this.read(intent)
      if (facts) {
        if (intent === 'quit' && facts.ids.length === 0 && facts.version === null) {
          void this.prepare(facts, false)
        } else {
          this.publish('confirm', facts, intent)
        }
      }
    }
    return this.current
  }

  private refresh(): void {
    const { phase, intent } = this.current
    if (this.disposed || (phase !== 'confirm' && phase !== 'waiting')) return
    const next = this.read(intent)
    if (!next) return
    if (this.conditions.version !== next.version) this.publish('confirm', next)
    else if (phase === 'waiting' && !next.ids.length) void this.prepare(next, true)
    else if (!sameConditions(this.conditions, next)) this.publish(phase, next)
  }

  action(action: AppShutdownAction, revision: number): AppShutdownSnapshot {
    const { phase, intent, draftFailed } = this.current
    if (this.disposed || phase === 'idle' || phase === 'saving' || phase === 'preparing' ||
        revision < this.phaseRevision || revision > this.current.revision) return this.current
    // Always allow revoking this plan, including during a count change.
    if (action === 'cancel') {
      this.publish('idle', empty, 'quit')
    } else if (phase === 'checking' && intent === 'quit' && action === 'now' && revision === this.current.revision) {
      // A slow feed must never trap someone who just wants to quit.
      void this.save(this.conditions, false, true)
    } else if (action === 'change' && phase === 'waiting') {
      this.request(intent)
    } else if (revision === this.current.revision && (
      (phase === 'confirm' && (action === 'now' || action === 'after-tasks')) ||
      (phase === 'failed' && (action === 'retry' || (action === 'discard' && intent === 'quit' && draftFailed)))
    )) {
      const next = this.read(intent)
      if (!next) return this.current
      if (!sameConditions(this.conditions, next) || (phase === 'failed' && !draftFailed)) {
        this.publish('confirm', next)
      } else if (action === 'after-tasks' && next.ids.length) {
        this.publish('waiting', next)
      } else if (action === 'discard') {
        this.commit({ ...next, version: null })
      } else {
        void this.prepare(next, action === 'after-tasks')
      }
    }
    return this.current
  }

  private async prepare(authorized: Conditions, wait: boolean): Promise<void> {
    if (authorized.version === null) return this.save(authorized, wait)
    const { intent } = this.current
    this.publish('checking', authorized)
    const check = this.current
    let current = false
    try {
      current = await this.ports.recheckUpdate(intent)
    } catch (error) {
      if (this.disposed || this.current !== check) return
      console.warn('[Shutdown] Unable to recheck downloaded update:', error)
      if (intent === 'update') {
        this.fail(this.ports.updateError('recheckFailed'))
        return
      }
    }
    if (this.disposed || this.current !== check) return
    const next = this.read(intent)
    if (!next) return
    // A replacement needs its own decision, even if it reused the version.
    // Ordinary quit can continue without installing or waiting for a download.
    const skip = !current && intent === 'quit'
    if (!current && intent === 'update') {
      this.publish('confirm', next)
      return
    }
    if (!sameConditions(authorized, next, skip)) {
      this.publish(wait && next.version === authorized.version && next.ids.length ? 'waiting' : 'confirm', next)
      return
    }
    await this.save(next, wait, skip)
  }

  private async save(authorized: Conditions, wait: boolean, skipUpdate = false): Promise<void> {
    const { intent } = this.current
    this.publish('saving', authorized)
    try {
      await this.ports.saveDrafts()
    } catch (error) {
      if (!this.disposed) this.fail(error instanceof Error && error.message ? error.message : '草稿保存失败。', true)
      return
    }
    if (this.disposed) return
    const latest = this.read(intent)
    if (!latest) return
    if (!sameConditions(authorized, latest, skipUpdate)) {
      this.ports.resumeEditing()
      this.publish(wait && latest.version === authorized.version && latest.ids.length ? 'waiting' : 'confirm', latest)
      return
    }
    this.commit(skipUpdate ? { ...latest, version: null } : latest)
  }

  private commit(facts: Conditions): void {
    try {
      if (this.ports.commit(this.current.intent, facts.version !== null)) {
        this.publish('preparing', facts)
        return
      }
    } catch (error) {
      console.error('[Shutdown] Could not start shutdown:', error)
    }
    this.fail('无法开始退出，请重试。')
  }
}
