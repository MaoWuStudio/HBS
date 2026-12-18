// SPDX-License-Identifier: MPL-2.0
import { marketplaceModeration } from './marketplace-moderation'

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type {
  ExtensionAutoUpdatedNotice,
  ExtensionRemoteUpdateCheckResult,
  ExtensionRemoteUpdatePhase,
  ExtensionRemoteUpdatesSnapshot,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import type { ExtensionManager } from './extension-manager'
import type {
  PluginManagementService,
  RemoteUpdateObservedProbe,
  RemoteUpdateProbeHint,
} from './plugin-management'

export const EXTENSION_REMOTE_UPDATES_CACHE_FILENAME = 'extension-remote-updates.v1.json'
export const EXTENSION_REMOTE_UPDATE_DEFAULT_STARTUP_DELAY_MS = 20_000
export const EXTENSION_REMOTE_UPDATE_DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000
export const EXTENSION_REMOTE_UPDATE_DEFAULT_TRIGGER_COOLDOWN_MS = 30 * 60 * 1000
export const EXTENSION_REMOTE_UPDATE_DEFAULT_CONCURRENCY = 2

const CACHE_SCHEMA_VERSION = 1 as const
const MAX_CACHE_BYTES = 2 * 1024 * 1024
const MAX_RECENT_AUTO_UPDATES = 10
const RECENT_AUTO_UPDATE_TTL_MS = 24 * 60 * 60 * 1000

export type ExtensionRemoteUpdateTriggerReason =
  | 'window_active'
  | 'system_resume'
  | 'screen_unlock'
  | 'network_online'

interface StoredExtensionProbeState {
  readonly extensionId: string
  readonly commitSha?: string
  readonly etag?: string
  readonly installedDigest?: string
  readonly installedGeneration?: number
  readonly lastResult?: ExtensionRemoteUpdateCheckResult
  readonly checkedAt: number
}

interface StoredRemoteUpdatesCache {
  readonly schemaVersion: typeof CACHE_SCHEMA_VERSION
  readonly lastCheckedAt: number | null
  readonly entries: readonly StoredExtensionProbeState[]
  readonly recentAutoUpdates: readonly ExtensionAutoUpdatedNotice[]
}

export interface ExtensionRemoteUpdateSchedulerOptions {
  readonly manager: () => ExtensionManager
  readonly pluginManagement: () => PluginManagementService | undefined
  readonly cacheBaseDirectory?: string
  readonly disableDiskCache?: boolean
  readonly now?: () => number
  readonly startupDelayMs?: number
  readonly checkIntervalMs?: number
  readonly triggerCooldownMs?: number
  readonly concurrency?: number
  readonly onAutoUpdated?: (notices: readonly ExtensionAutoUpdatedNotice[]) => void
  readonly onError?: (extensionId: string, error: unknown) => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isRemoteCheckableExtension(ext: InstalledExtension): boolean {
  if (ext.skillOrigin || ext.bundledPackage) return false
  const src = ext.pluginOrigin?.source
  return Boolean(src && src.kind !== 'local')
}

function parseStoredResult(raw: unknown): ExtensionRemoteUpdateCheckResult | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (
    typeof raw.extensionId !== 'string'
    || (raw.status !== 'up-to-date' && raw.status !== 'update-available' && raw.status !== 'pinned')
    || typeof raw.currentVersion !== 'string'
    || typeof raw.latestVersion !== 'string'
    || typeof raw.localModified !== 'boolean'
    || typeof raw.breaking !== 'boolean'
    || typeof raw.permissionChanged !== 'boolean'
    || typeof raw.hostIncompatible !== 'boolean'
  ) {
    return undefined
  }
  return {
    extensionId: raw.extensionId,
    status: raw.status,
    currentVersion: raw.currentVersion,
    latestVersion: raw.latestVersion,
    ...(typeof raw.currentDigest === 'string' ? { currentDigest: raw.currentDigest } : {}),
    ...(typeof raw.latestDigest === 'string' ? { latestDigest: raw.latestDigest } : {}),
    ...(typeof raw.resolvedRevision === 'string' ? { resolvedRevision: raw.resolvedRevision } : {}),
    localModified: raw.localModified,
    breaking: raw.breaking,
    permissionChanged: raw.permissionChanged,
    hostIncompatible: raw.hostIncompatible,
    ...(typeof raw.requiredHostVersion === 'string' ? { requiredHostVersion: raw.requiredHostVersion } : {}),
    ...(typeof raw.currentHostVersion === 'string' ? { currentHostVersion: raw.currentHostVersion } : {}),
    ...(raw.autoApplied === true ? { autoApplied: true } : {}),
  }
}

function parseStoredAutoUpdateNotice(raw: unknown): ExtensionAutoUpdatedNotice | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (
    typeof raw.extensionId !== 'string'
    || typeof raw.name !== 'string'
    || typeof raw.previousVersion !== 'string'
    || typeof raw.version !== 'string'
    || typeof raw.updatedAt !== 'number'
    || !Number.isSafeInteger(raw.updatedAt)
  ) {
    return undefined
  }
  return {
    extensionId: raw.extensionId,
    name: raw.name,
    previousVersion: raw.previousVersion,
    version: raw.version,
    updatedAt: raw.updatedAt,
  }
}

/**
 * Deterministic, zero-AI background update scheduler for installed remote plugins (GitHub / HTTPS).
 * Uses lightweight Git Smart HTTP commit-SHA probes and HTTP ETag checks to skip unchanged archives,
 * then delegates all safety gates and atomic switches to `PluginManagementService.checkRemoteUpdate`.
 */
export class ExtensionRemoteUpdateScheduler {
  private readonly manager: () => ExtensionManager
  private readonly pluginManagement: () => PluginManagementService | undefined
  private readonly cachePath: string | null
  private readonly now: () => number
  private readonly startupDelayMs: number
  private readonly checkIntervalMs: number
  private readonly triggerCooldownMs: number
  private readonly concurrency: number
  private readonly onAutoUpdated?: (notices: readonly ExtensionAutoUpdatedNotice[]) => void
  private readonly onError?: (extensionId: string, error: unknown) => void
  private readonly listeners = new Set<(snapshot: ExtensionRemoteUpdatesSnapshot) => void>()

  private readonly activeUpdates = new Map<string, ExtensionRemoteUpdatePhase>()
  private readonly entries = new Map<string, StoredExtensionProbeState>()
  private recentAutoUpdates: ExtensionAutoUpdatedNotice[] = []
  private lastCheckedAt: number | null = null
  private checking = false
  private cacheLoaded = false
  private automaticChecksStarted = false
  private disposed = false
  private inflight: Promise<ExtensionRemoteUpdatesSnapshot> | null = null
  private activeAbortController: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastTriggerAt = 0

  constructor(options: ExtensionRemoteUpdateSchedulerOptions) {
    this.manager = options.manager
    this.pluginManagement = options.pluginManagement
    this.cachePath = options.disableDiskCache
      ? null
      : path.join(options.cacheBaseDirectory ?? resolveAppStorageBaseDir(), '.config', EXTENSION_REMOTE_UPDATES_CACHE_FILENAME)
    this.now = options.now ?? Date.now
    this.startupDelayMs = options.startupDelayMs ?? EXTENSION_REMOTE_UPDATE_DEFAULT_STARTUP_DELAY_MS
    this.checkIntervalMs = options.checkIntervalMs ?? EXTENSION_REMOTE_UPDATE_DEFAULT_INTERVAL_MS
    this.triggerCooldownMs = options.triggerCooldownMs ?? EXTENSION_REMOTE_UPDATE_DEFAULT_TRIGGER_COOLDOWN_MS
    this.concurrency = Math.max(1, Math.trunc(options.concurrency ?? EXTENSION_REMOTE_UPDATE_DEFAULT_CONCURRENCY))
    this.onAutoUpdated = options.onAutoUpdated
    this.onError = options.onError
  }

  getSnapshot(): ExtensionRemoteUpdatesSnapshot {
    this.ensureCacheLoaded()
    this.pruneExpiredNotices()
    const updates: ExtensionRemoteUpdateCheckResult[] = []
    for (const item of this.entries.values()) {
      if (item.lastResult) updates.push(item.lastResult)
    }
    return {
      checking: this.checking,
      activeUpdates: Array.from(this.activeUpdates, ([extensionId, phase]) => ({ extensionId, phase })),
      lastCheckedAt: this.lastCheckedAt,
      updates,
      recentAutoUpdates: [...this.recentAutoUpdates],
    }
  }

  getProbeHint(
    extensionId: string,
    refProbeCache?: Map<string, Promise<string | null>>,
  ): RemoteUpdateProbeHint {
    this.ensureCacheLoaded()
    const stored = this.entries.get(extensionId)
    return {
      ...(stored?.commitSha ? { commitSha: stored.commitSha } : {}),
      ...(stored?.etag ? { etag: stored.etag } : {}),
      ...(stored?.installedDigest !== undefined ? { installedDigest: stored.installedDigest } : {}),
      ...(stored?.installedGeneration !== undefined ? { installedGeneration: stored.installedGeneration } : {}),
      ...(stored?.lastResult ? { lastResult: stored.lastResult } : {}),
      ...(refProbeCache ? { refProbeCache } : {}),
    }
  }

  subscribe(listener: (snapshot: ExtensionRemoteUpdatesSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  startAutomaticChecks(): void {
    if (this.disposed || this.automaticChecksStarted) return
    this.automaticChecksStarted = true
    this.ensureCacheLoaded()
    this.scheduleNext(this.startupDelayMs)
  }

  notifyTrigger(reason: ExtensionRemoteUpdateTriggerReason): void {
    if (this.disposed || !this.automaticChecksStarted) return
    this.ensureCacheLoaded()
    const current = this.now()
    if (reason !== 'network_online' && current - this.lastTriggerAt < this.triggerCooldownMs) {
      return
    }
    this.lastTriggerAt = current
    if (this.lastCheckedAt !== null && current - this.lastCheckedAt < this.checkIntervalMs) {
      return
    }
    void this.checkAll({ force: false, trigger: 'auto' })
  }

  // Manual actions and scheduled checks can both install a package. Claim
  // the installation before the first await, and never persist in-flight work.
  beginUpdate(extensionId: string, phase: 'checking' | 'preparing') {
    if (this.disposed || this.activeUpdates.has(extensionId)) return
    this.activeUpdates.set(extensionId, phase)
    this.emit()
    let finished = false
    return {
      installing: () => {
        if (finished) return
        this.activeUpdates.set(extensionId, 'installing')
        this.emit()
      },
      finish: (invalidate = false) => {
        if (finished) return
        finished = true
        this.activeUpdates.delete(extensionId)
        if (invalidate && this.entries.delete(extensionId)) this.saveDiskCacheSafely()
        this.emit()
      },
    }
  }

  recordManualCheck(
    result: ExtensionRemoteUpdateCheckResult,
    observed?: RemoteUpdateObservedProbe,
    extensionName?: string,
    previousVersion?: string,
  ): void {
    this.ensureCacheLoaded()
    const checkedAt = this.now()
    const existing = this.entries.get(result.extensionId)
    this.entries.set(result.extensionId, {
      extensionId: result.extensionId,
      ...(observed?.commitSha ?? existing?.commitSha ? { commitSha: observed?.commitSha ?? existing?.commitSha } : {}),
      ...(observed?.etag ?? existing?.etag ? { etag: observed?.etag ?? existing?.etag } : {}),
      ...(observed?.installedDigest !== undefined
        ? { installedDigest: observed.installedDigest }
        : existing?.installedDigest !== undefined
          ? { installedDigest: existing.installedDigest }
          : {}),
      ...(observed?.installedGeneration !== undefined
        ? { installedGeneration: observed.installedGeneration }
        : existing?.installedGeneration !== undefined
          ? { installedGeneration: existing.installedGeneration }
          : {}),
      lastResult: result,
      checkedAt,
    })
    if (result.autoApplied && extensionName) {
      this.pushAutoUpdateNotice({
        extensionId: result.extensionId,
        name: extensionName,
        previousVersion: previousVersion ?? result.currentVersion,
        version: result.latestVersion,
        updatedAt: checkedAt,
      })
    }
    this.saveDiskCacheSafely()
    this.emit()
  }

  reconcileInstalled(extensions: readonly InstalledExtension[]): void {
    this.ensureCacheLoaded()
    const byId = new Map(extensions.map(ext => [ext.id, ext]))
    let changed = false
    for (const [id, entry] of [...this.entries]) {
      const ext = byId.get(id)
      if (!ext || !isRemoteCheckableExtension(ext)) {
        this.entries.delete(id)
        changed = true
        continue
      }
      if (ext.updatePolicy === 'pinned' && entry.lastResult && entry.lastResult.status !== 'pinned') {
        this.entries.set(id, {
          ...entry,
          lastResult: { ...entry.lastResult, status: 'pinned' },
        })
        changed = true
        continue
      }
      if (
        entry.installedDigest !== undefined
        && (entry.installedDigest !== ext.contentDigest || entry.installedGeneration !== ext.generation)
      ) {
        // Extension was updated/reinstalled outside this check; clear stale update-available status.
        this.entries.set(id, {
          extensionId: id,
          ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
          ...(entry.etag ? { etag: entry.etag } : {}),
          ...(ext.contentDigest !== undefined ? { installedDigest: ext.contentDigest } : {}),
          ...(ext.generation !== undefined ? { installedGeneration: ext.generation } : {}),
          checkedAt: entry.checkedAt,
        })
        changed = true
      }
    }
    if (changed) {
      this.saveDiskCacheSafely()
      this.emit()
    }
  }

  async checkAll(
    options: Readonly<{ force?: boolean; trigger?: 'auto' | 'manual' }> = {},
  ): Promise<ExtensionRemoteUpdatesSnapshot> {
    this.ensureCacheLoaded()
    if (this.disposed) return this.getSnapshot()
    const current = this.now()
    if (
      !options.force
      && this.lastCheckedAt !== null
      && this.lastCheckedAt <= current
      && current - this.lastCheckedAt < this.checkIntervalMs
    ) {
      return this.getSnapshot()
    }
    if (this.inflight) return this.inflight

    this.inflight = this.performSweep(options.trigger ?? 'auto')
      .then(() => this.getSnapshot())
      .finally(() => {
        this.inflight = null
        if (this.automaticChecksStarted && !this.disposed) {
          this.scheduleNext(this.checkIntervalMs)
        }
      })
    return this.inflight
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.activeAbortController?.abort()
    this.activeAbortController = null
    this.listeners.clear()
  }

  private scheduleNext(delayMs: number): void {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    const bounded = Math.max(1_000, Math.trunc(delayMs))
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.disposed) return
      void this.checkAll({ force: false, trigger: 'auto' })
    }, bounded)
    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  private emit(): void {
    const snapshot = this.getSnapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private pruneExpiredNotices(): void {
    const cutoff = this.now() - RECENT_AUTO_UPDATE_TTL_MS
    if (this.recentAutoUpdates.some(item => item.updatedAt < cutoff)) {
      this.recentAutoUpdates = this.recentAutoUpdates.filter(item => item.updatedAt >= cutoff)
    }
  }

  private pushAutoUpdateNotice(notice: ExtensionAutoUpdatedNotice): void {
    this.recentAutoUpdates = [
      notice,
      ...this.recentAutoUpdates.filter(item => item.extensionId !== notice.extensionId),
    ].slice(0, MAX_RECENT_AUTO_UPDATES)
  }

  private async performSweep(trigger: 'auto' | 'manual'): Promise<void> {
    const service = this.pluginManagement()
    if (!service || this.disposed) return

    const controller = new AbortController()
    this.activeAbortController = controller
    this.checking = true
    this.emit()

    const newlyAutoUpdated: ExtensionAutoUpdatedNotice[] = []
    try {
      if (trigger === 'manual') await marketplaceModeration.refresh()
      else await marketplaceModeration.wake()
      if (this.disposed || controller.signal.aborted) return
      const installedSnapshot = await this.manager().list()
      if (this.disposed || controller.signal.aborted) return

      this.reconcileInstalled(installedSnapshot.extensions)
      const candidates = installedSnapshot.extensions.filter(
        ext => isRemoteCheckableExtension(ext) && ext.updatePolicy !== 'pinned',
      )

      const refProbeCache = new Map<string, Promise<string | null>>()
      let cursor = 0
      const worker = async () => {
        while (!this.disposed && !controller.signal.aborted) {
          const index = cursor++
          if (index >= candidates.length) return
          const ext = candidates[index]!
          const src = ext.pluginOrigin?.source
          if (!src || src.kind === 'local') continue
          const operation = this.beginUpdate(ext.id, 'checking')
          if (!operation) continue
          let observed: RemoteUpdateObservedProbe | undefined
          try {
            const result = await service.checkRemoteUpdate(
              {
                installationId: ext.id,
                ...(src.kind === 'github' && src.ref ? { ref: src.ref } : {}),
                allowAutoApply: ext.updatePolicy === 'auto-compatible',
                probe: this.getProbeHint(ext.id, refProbeCache),
                onApplying: operation.installing,
                onProbeObserved: meta => {
                  observed = meta
                },
              },
              {
                sessionId: '',
                invocationId: randomUUID(),
                signal: controller.signal,
                assertCurrent: () => {
                  if (this.disposed || controller.signal.aborted) {
                    throw new Error('extension_remote_update_check_aborted')
                  }
                },
                approve: async () => ({ approved: true }),
                assertLocalRead: () => {
                  throw new Error('remote_update_local_source_unavailable')
                },
              },
            )
            const checkedAt = this.now()
            const existing = this.entries.get(ext.id)
            this.entries.set(ext.id, {
              extensionId: ext.id,
              ...(observed?.commitSha ?? existing?.commitSha
                ? { commitSha: observed?.commitSha ?? existing?.commitSha }
                : {}),
              ...(observed?.etag ?? existing?.etag
                ? { etag: observed?.etag ?? existing?.etag }
                : {}),
              ...(observed?.installedDigest !== undefined
                ? { installedDigest: observed.installedDigest }
                : ext.contentDigest !== undefined
                  ? { installedDigest: ext.contentDigest }
                  : {}),
              ...(observed?.installedGeneration !== undefined
                ? { installedGeneration: observed.installedGeneration }
                : ext.generation !== undefined
                  ? { installedGeneration: ext.generation }
                  : {}),
              lastResult: result,
              checkedAt,
            })
            if (result.autoApplied) {
              const notice: ExtensionAutoUpdatedNotice = {
                extensionId: ext.id,
                name: ext.name,
                previousVersion: ext.version,
                version: result.latestVersion,
                updatedAt: checkedAt,
              }
              this.pushAutoUpdateNotice(notice)
              newlyAutoUpdated.push(notice)
            }
          } catch (error) {
            if (!this.disposed && !controller.signal.aborted) {
              this.onError?.(ext.id, error)
            }
          } finally {
            operation.finish()
          }
        }
      }

      const workerCount = Math.min(this.concurrency, Math.max(1, candidates.length))
      await Promise.all(Array.from({ length: workerCount }, () => worker()))

      if (!this.disposed && !controller.signal.aborted) {
        this.lastCheckedAt = this.now()
        this.pruneExpiredNotices()
        this.saveDiskCacheSafely()
        if (newlyAutoUpdated.length > 0 && trigger === 'auto') {
          try {
            this.onAutoUpdated?.(newlyAutoUpdated)
          } catch {
            // Isolate callback errors.
          }
        }
      }
    } finally {
      this.checking = false
      if (this.activeAbortController === controller) {
        this.activeAbortController = null
      }
      if (!this.disposed) {
        this.emit()
      }
    }
  }

  private ensureCacheLoaded(): void {
    if (this.cacheLoaded) return
    this.cacheLoaded = true
    if (!this.cachePath || !existsSync(this.cachePath)) return
    try {
      const stat = lstatSync(this.cachePath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_BYTES) return
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as unknown
      if (!isPlainRecord(raw) || raw.schemaVersion !== CACHE_SCHEMA_VERSION) return
      if (raw.lastCheckedAt === null) {
        this.lastCheckedAt = null
      } else if (typeof raw.lastCheckedAt === 'number' && Number.isSafeInteger(raw.lastCheckedAt) && raw.lastCheckedAt >= 0) {
        this.lastCheckedAt = raw.lastCheckedAt
      }
      if (Array.isArray(raw.entries)) {
        for (const item of raw.entries) {
          if (!isPlainRecord(item) || typeof item.extensionId !== 'string' || !item.extensionId.trim()) continue
          if (typeof item.checkedAt !== 'number' || !Number.isSafeInteger(item.checkedAt) || item.checkedAt < 0) continue
          const lastResult = item.lastResult !== undefined ? parseStoredResult(item.lastResult) : undefined
          this.entries.set(item.extensionId, {
            extensionId: item.extensionId,
            ...(typeof item.commitSha === 'string' ? { commitSha: item.commitSha } : {}),
            ...(typeof item.etag === 'string' ? { etag: item.etag } : {}),
            ...(typeof item.installedDigest === 'string' ? { installedDigest: item.installedDigest } : {}),
            ...(typeof item.installedGeneration === 'number' && Number.isSafeInteger(item.installedGeneration)
              ? { installedGeneration: item.installedGeneration }
              : {}),
            ...(lastResult ? { lastResult } : {}),
            checkedAt: item.checkedAt,
          })
        }
      }
      if (Array.isArray(raw.recentAutoUpdates)) {
        const parsed: ExtensionAutoUpdatedNotice[] = []
        for (const item of raw.recentAutoUpdates) {
          const notice = parseStoredAutoUpdateNotice(item)
          if (notice) parsed.push(notice)
        }
        this.recentAutoUpdates = parsed.slice(0, MAX_RECENT_AUTO_UPDATES)
      }
      this.pruneExpiredNotices()
    } catch {
      // Ignore corrupt cache and start clean.
    }
  }

  private saveDiskCacheSafely(): void {
    if (!this.cachePath) return
    const payload: StoredRemoteUpdatesCache = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastCheckedAt: this.lastCheckedAt,
      entries: [...this.entries.values()],
      recentAutoUpdates: [...this.recentAutoUpdates],
    }
    const dir = path.dirname(this.cachePath)
    const tmpPath = path.join(dir, `.${EXTENSION_REMOTE_UPDATES_CACHE_FILENAME}.${randomUUID()}.tmp`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8')
      const fd = openSync(tmpPath, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmpPath, this.cachePath)
    } catch {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}

let currentScheduler: ExtensionRemoteUpdateScheduler | undefined

export function installExtensionRemoteUpdateScheduler(
  scheduler: ExtensionRemoteUpdateScheduler,
): () => void {
  currentScheduler?.dispose()
  currentScheduler = scheduler
  return () => {
    if (currentScheduler === scheduler) {
      scheduler.dispose()
      currentScheduler = undefined
    }
  }
}

export function currentExtensionRemoteUpdateScheduler(): ExtensionRemoteUpdateScheduler | undefined {
  return currentScheduler
}
