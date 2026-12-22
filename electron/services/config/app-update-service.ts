// SPDX-License-Identifier: MPL-2.0

import type { AllPublishOptions, ProgressInfo, PublishConfiguration, UpdateInfo } from 'builder-util-runtime'
import type { AppUpdater, UpdateCheckResult, UpdateDownloadedEvent } from 'electron-updater'
import type { KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import {
  clampUpdatePercent,
  type AppUpdateSnapshotDto,
} from '@shared/app/appUpdates'
import { readWindowsUpdateKey, verifyWindowsUpdate } from './windows-update-manifest.mts'
import type { PreparedWindowsUpdate } from './windows-version-update'

export interface AppUpdaterDriver {
  isUpdateSupported: AppUpdater['isUpdateSupported']
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  autoRunAppAfterInstall: boolean
  allowPrerelease: boolean
  disableWebInstaller: boolean
  forceDevUpdateConfig: boolean
  logger: {
    info(message?: unknown): void
    warn(message?: unknown): void
    error(message?: unknown): void
    debug?(message?: unknown): void
  } | null
  on(event: 'checking-for-update', listener: () => void): this
  on(event: 'update-available', listener: (info: UpdateInfo) => void): this
  on(event: 'update-not-available', listener: (info: UpdateInfo) => void): this
  on(event: 'download-progress', listener: (info: ProgressInfo) => void): this
  on(event: 'update-downloaded', listener: (event: UpdateDownloadedEvent) => void): this
  on(event: 'error', listener: (error: Error, message?: string) => void): this
  removeAllListeners(): this
  setFeedURL(options: PublishConfiguration | AllPublishOptions | string): void
  checkForUpdates(): Promise<UpdateCheckResult | null>
  downloadUpdate?(): Promise<string[]>
  install?(isSilent?: boolean, isForceRunAfter?: boolean): boolean
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

export type AppUpdateTriggerReason =
  | 'window_active'
  | 'system_resume'
  | 'screen_unlock'
  | 'network_online'

export interface AppUpdateServiceOptions {
  readonly currentVersion: string
  readonly isPackaged: boolean
  readonly initialAllowPrerelease?: boolean
  readonly onAllowPrereleaseChanged?: (allowPrerelease: boolean) => void
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly random?: () => number
  readonly loadUpdater?: () => Promise<AppUpdaterDriver>
  readonly prepareWindowsUpdate?: (event: UpdateDownloadedEvent) => Promise<PreparedWindowsUpdate>
  readonly readUpdateConfig?: () => unknown
  readonly requestApplicationQuit: () => void
  readonly startupCheckDelayMs?: number
  readonly periodicCheckIntervalMs?: number
  readonly activeCheckIntervalMs?: number
  readonly backgroundCheckIntervalMs?: number
  readonly triggerCooldownMs?: number
  readonly networkOnlineSettleDelayMs?: number
  readonly errorRetryDelaysMs?: readonly number[]
  readonly jitterRatio?: number
}

type FeedOverride =
  | Readonly<{ kind: 'generic'; url: string }>
  | Readonly<{ kind: 'github'; owner: string; repo: string }>

type ScheduledCheckKind = 'startup' | 'periodic' | 'retry' | 'online_settle'

const DEFAULT_STARTUP_CHECK_DELAY_MS = 8_000
const DEFAULT_ACTIVE_CHECK_INTERVAL_MS = 30 * 60 * 1000
const DEFAULT_BACKGROUND_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000
const DEFAULT_TRIGGER_COOLDOWN_MS = 15 * 60 * 1000
const DEFAULT_NETWORK_ONLINE_SETTLE_DELAY_MS = 2_000
const DEFAULT_ERROR_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
])
const DEFAULT_JITTER_RATIO = 0.15
const GITHUB_REPO_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u

function parseFeedOverride(env: NodeJS.ProcessEnv): FeedOverride | null {
  const genericUrl = env.HBS_UPDATE_FEED_URL?.trim()
  if (genericUrl) {
    try {
      const parsed = new URL(genericUrl)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return { kind: 'generic', url: parsed.toString() }
      }
    } catch {
      // Ignore malformed env override and fall back to packaged configuration.
    }
  }

  const githubRepo = env.HBS_UPDATE_GITHUB_REPO?.trim()
  if (githubRepo) {
    const match = GITHUB_REPO_PATTERN.exec(githubRepo)
    if (match?.[1] && match[2]) {
      return { kind: 'github', owner: match[1], repo: match[2] }
    }
  }

  return null
}

function summarizeUpdaterError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('Headers:'))
    ?? '未知更新错误'
  return firstLine.length > 240 ? `${firstLine.slice(0, 239)}…` : firstLine
}

function readPackagedUpdateConfig(): unknown {
  return parse(readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8'))
}

// Trust only the installed configuration. A runtime feed override cannot opt
// into updates or replace the key, including during the transition to Authenticode.
function packagedUpdateSource(platform: NodeJS.Platform, readConfig = readPackagedUpdateConfig): { key?: KeyObject } | null {
  try {
    const config = readConfig()
    if (!config || typeof config !== 'object') return null
    if (platform !== 'win32') {
      return 'provider' in config && typeof config.provider === 'string' && config.provider.trim() ? {} : null
    }
    if ('publisherName' in config) {
      const names: unknown[] = Array.isArray(config.publisherName) ? config.publisherName : [config.publisherName]
      if (!names.length || !names.every(name => typeof name === 'string' && name.trim())) return null
    }
    if ('hbsUpdatePublicKey' in config) {
      if (!('provider' in config) || config.provider !== 'github'
        || !('owner' in config) || typeof config.owner !== 'string'
        || !('repo' in config) || typeof config.repo !== 'string'
        || !GITHUB_REPO_PATTERN.test(`${config.owner}/${config.repo}`)) return null
      return { key: readWindowsUpdateKey(config.hbsUpdatePublicKey) }
    }
    return 'publisherName' in config ? {} : null
  } catch {
    return null
  }
}

async function loadDefaultElectronUpdater(): Promise<AppUpdaterDriver> {
  // Node exposes electron-updater's CommonJS getter on the default export.
  const { default: updaterModule } = await import('electron-updater')
  return updaterModule.autoUpdater as unknown as AppUpdaterDriver
}

// A release can be republished under the same version. Ignore mutable GitHub
// release notes, but never transfer confirmation to different installer bytes.
function installerIdentity(info: UpdateInfo): string {
  return JSON.stringify([info.version, info.files?.map(file => [file.url, file.sha512, file.size]), info.path, info.sha512])
}

export class AppUpdateService {
  private readonly currentVersion: string
  private readonly isPackaged: boolean
  private readonly platform: NodeJS.Platform
  private readonly feedOverride: FeedOverride | null
  private readonly updateKey?: KeyObject
  private readonly now: () => number
  private readonly random: () => number
  private readonly loadUpdater: () => Promise<AppUpdaterDriver>
  private readonly requestApplicationQuit: () => void
  private readonly startupCheckDelayMs: number
  private readonly activeCheckIntervalMs: number
  private readonly backgroundCheckIntervalMs: number
  private readonly triggerCooldownMs: number
  private readonly networkOnlineSettleDelayMs: number
  private readonly errorRetryDelaysMs: readonly number[]
  private readonly jitterRatio: number
  private readonly onAllowPrereleaseChanged?: (allowPrerelease: boolean) => void
  private readonly listeners = new Set<(snapshot: AppUpdateSnapshotDto) => void>()

  private snapshot: AppUpdateSnapshotDto
  private allowPrerelease: boolean
  private updaterPromise: Promise<AppUpdaterDriver> | null = null
  private updaterInstance: AppUpdaterDriver | null = null
  private activeCheckPromise: Promise<AppUpdateSnapshotDto> | null = null
  private autoDownloadPromise: UpdateCheckResult['downloadPromise']
  private activeDownloadPromise: Promise<AppUpdateSnapshotDto> | null = null
  private installCheck: Promise<boolean> | null = null
  private downloadedIdentity?: string
  private readonly prepareWindowsUpdate?: AppUpdateServiceOptions['prepareWindowsUpdate']
  private prepared?: PreparedWindowsUpdate
  private installerSize?: number
  private verifiedDownload?: AppUpdateSnapshotDto
  private pendingRestartInstall = false
  private installationAttempted = false
  private disposed = false
  private automaticChecksStarted = false
  private isWindowActive = true
  private lastAttemptAt: number | null = null
  private consecutiveFailures = 0
  private attemptErrorCounted = false
  private scheduledTimer: ReturnType<typeof setTimeout> | undefined
  private scheduledDueAt: number | null = null
  private scheduledKind: ScheduledCheckKind | null = null

  constructor(options: AppUpdateServiceOptions) {
    this.currentVersion = options.currentVersion
    this.isPackaged = options.isPackaged
    this.platform = options.platform ?? process.platform
    if (this.platform === 'win32' && this.isPackaged) this.prepareWindowsUpdate = options.prepareWindowsUpdate
    this.feedOverride = parseFeedOverride(options.env ?? process.env)
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
    this.loadUpdater = options.loadUpdater ?? loadDefaultElectronUpdater
    this.requestApplicationQuit = options.requestApplicationQuit
    this.startupCheckDelayMs = options.startupCheckDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS
    this.activeCheckIntervalMs = options.activeCheckIntervalMs
      ?? options.periodicCheckIntervalMs
      ?? DEFAULT_ACTIVE_CHECK_INTERVAL_MS
    this.backgroundCheckIntervalMs = options.backgroundCheckIntervalMs
      ?? (options.periodicCheckIntervalMs === 0 ? 0 : DEFAULT_BACKGROUND_CHECK_INTERVAL_MS)
    this.triggerCooldownMs = options.triggerCooldownMs ?? DEFAULT_TRIGGER_COOLDOWN_MS
    this.networkOnlineSettleDelayMs = options.networkOnlineSettleDelayMs ?? DEFAULT_NETWORK_ONLINE_SETTLE_DELAY_MS
    this.errorRetryDelaysMs = options.errorRetryDelaysMs ?? DEFAULT_ERROR_RETRY_DELAYS_MS
    const rawJitter = options.jitterRatio ?? DEFAULT_JITTER_RATIO
    this.jitterRatio = Number.isFinite(rawJitter) ? Math.min(0.5, Math.max(0, rawJitter)) : DEFAULT_JITTER_RATIO
    this.allowPrerelease = Boolean(options.initialAllowPrerelease)
    this.onAllowPrereleaseChanged = options.onAllowPrereleaseChanged

    const platformSupported = this.platform === 'win32' || this.platform === 'darwin' || this.platform === 'linux'
    const source = platformSupported && this.isPackaged && (this.platform === 'win32' || !this.feedOverride)
      ? packagedUpdateSource(this.platform, options.readUpdateConfig)
      : {}
    this.updateKey = source?.key
    if (!platformSupported) {
      this.snapshot = Object.freeze({
        currentVersion: this.currentVersion,
        status: 'unsupported',
        allowPrerelease: this.allowPrerelease,
        unsupportedReason: 'platform_not_supported',
      })
    } else if (!source) {
      this.snapshot = Object.freeze({
        currentVersion: this.currentVersion,
        status: 'unsupported',
        allowPrerelease: this.allowPrerelease,
      })
    } else if (!this.isPackaged && !this.feedOverride) {
      this.snapshot = Object.freeze({
        currentVersion: this.currentVersion,
        status: 'unsupported',
        allowPrerelease: this.allowPrerelease,
        unsupportedReason: 'unpackaged',
      })
    } else {
      this.snapshot = Object.freeze({
        currentVersion: this.currentVersion,
        status: 'idle',
        allowPrerelease: this.allowPrerelease,
      })
    }
  }

  getState(): AppUpdateSnapshotDto {
    return this.snapshot
  }

  async setAllowPrerelease(enabled: boolean): Promise<AppUpdateSnapshotDto> {
    if (this.disposed) return this.snapshot
    const next = Boolean(enabled)
    if (next === this.allowPrerelease) {
      return this.snapshot
    }
    this.onAllowPrereleaseChanged?.(next)
    this.allowPrerelease = next
    if (this.updaterInstance) {
      this.updaterInstance.allowPrerelease = next
    }
    this.publish({
      ...this.snapshot,
      allowPrerelease: next,
    })
    if (
      next
      && (this.snapshot.status === 'idle' || this.snapshot.status === 'up_to_date' || this.snapshot.status === 'error')
    ) {
      return this.checkForUpdates()
    }
    return this.snapshot
  }

  subscribe(listener: (snapshot: AppUpdateSnapshotDto) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  startAutomaticChecks(): void {
    if (this.disposed || this.snapshot.status === 'unsupported') return
    if (this.automaticChecksStarted) return
    this.automaticChecksStarted = true
    this.scheduleCheck(this.startupCheckDelayMs, 'startup', 'check')
  }

  setWindowActive(active: boolean): void {
    const wasActive = this.isWindowActive
    this.isWindowActive = active
    if (this.disposed || !this.automaticChecksStarted || this.snapshot.status === 'unsupported') {
      return
    }
    if (active) {
      this.notifyTrigger('window_active')
      return
    }
    if (wasActive && this.scheduledKind === 'periodic' && this.lastAttemptAt !== null) {
      if (this.backgroundCheckIntervalMs <= 0) {
        this.clearScheduledTimer()
        return
      }
      const backgroundDue = this.lastAttemptAt + this.applyJitter(this.backgroundCheckIntervalMs)
      if (this.scheduledDueAt === null || backgroundDue > this.scheduledDueAt) {
        this.scheduleCheck(Math.max(0, backgroundDue - this.now()), 'periodic', 'check')
      }
    }
  }

  notifyTrigger(reason: AppUpdateTriggerReason): void {
    if (this.disposed || !this.automaticChecksStarted || this.snapshot.status === 'unsupported') {
      return
    }
    if (
      this.activeCheckPromise
      || this.activeDownloadPromise
      || this.snapshot.status === 'checking'
      || this.snapshot.status === 'downloading'
      || this.snapshot.status === 'downloaded'
      || this.snapshot.status === 'installing'
    ) {
      return
    }
    if (this.scheduledKind === 'startup') {
      return
    }

    if (reason === 'network_online' && this.snapshot.status === 'error') {
      if (this.scheduledKind !== 'online_settle') {
        this.scheduleCheck(this.networkOnlineSettleDelayMs, 'online_settle', 'retry')
      }
      return
    }

    const now = this.now()
    const elapsed = this.lastAttemptAt === null ? Infinity : Math.max(0, now - this.lastAttemptAt)
    const firstRetryDelay = this.errorRetryDelaysMs[0]
    const cooldownMs = this.snapshot.status === 'error' && firstRetryDelay !== undefined
      ? Math.min(this.triggerCooldownMs, firstRetryDelay)
      : this.triggerCooldownMs

    if (elapsed >= cooldownMs) {
      if (reason === 'network_online' && this.networkOnlineSettleDelayMs > 0) {
        if (this.scheduledKind !== 'online_settle') {
          this.scheduleCheck(this.networkOnlineSettleDelayMs, 'online_settle', 'check')
        }
        return
      }
      if (this.snapshot.status === 'error') {
        void this.runRetryAttempt()
      } else {
        void this.checkForUpdates()
      }
      return
    }

    if (
      reason === 'window_active'
      && this.scheduledKind === 'periodic'
      && this.activeCheckIntervalMs > 0
      && this.lastAttemptAt !== null
    ) {
      const targetDue = this.lastAttemptAt + this.activeCheckIntervalMs
      if (this.scheduledDueAt === null || this.scheduledDueAt > targetDue) {
        this.scheduleCheck(Math.max(0, targetDue - now), 'periodic', 'check')
      }
    }
  }

  async checkForUpdates(): Promise<AppUpdateSnapshotDto> {
    if (this.disposed || this.snapshot.status === 'unsupported') {
      return this.snapshot
    }
    if (
      this.snapshot.status === 'downloading'
      || this.snapshot.status === 'downloaded'
      || this.snapshot.status === 'installing'
    ) {
      return this.snapshot
    }
    if (this.activeCheckPromise) {
      return this.activeCheckPromise
    }

    const run = (async (): Promise<AppUpdateSnapshotDto> => {
      this.clearScheduledTimer()
      this.lastAttemptAt = this.now()
      this.attemptErrorCounted = false
      try {
        const updater = await this.ensureUpdater()
        this.publish({
          currentVersion: this.currentVersion,
          status: 'checking',
          checkedAt: this.snapshot.checkedAt,
        })
        const result = await updater.checkForUpdates()
        const download = result?.downloadPromise
        this.autoDownloadPromise = download
        // electron-updater emits 'error' and also rejects the background download.
        // The listener owns retry scheduling, so don't count the same failure twice.
        void download?.catch(error => {
          if (!this.disposed && (this.snapshot.status === 'available' || this.snapshot.status === 'downloading')) {
            this.recordError(error)
          }
        }).finally(() => {
          if (this.autoDownloadPromise === download) this.autoDownloadPromise = null
        })
      } catch (error) {
        this.recordError(error)
      } finally {
        this.activeCheckPromise = null
        this.attemptErrorCounted = false
        this.scheduleNextFromCurrentState()
      }
      return this.snapshot
    })()

    this.activeCheckPromise = run
    return run
  }

  async downloadUpdate(): Promise<AppUpdateSnapshotDto> {
    if (this.disposed || this.snapshot.status === 'unsupported') {
      return this.snapshot
    }
    if (this.snapshot.status === 'downloaded' || this.snapshot.status === 'installing' || this.snapshot.status === 'downloading') {
      return this.snapshot
    }
    if (this.activeDownloadPromise) {
      return this.activeDownloadPromise
    }
    if (!this.snapshot.availableVersion) {
      return this.checkForUpdates()
    }

    const run = (async (): Promise<AppUpdateSnapshotDto> => {
      this.clearScheduledTimer()
      this.lastAttemptAt = this.now()
      this.attemptErrorCounted = false
      try {
        const updater = await this.ensureUpdater()
        if (typeof updater.downloadUpdate === 'function') {
          this.publish({
            ...this.snapshot,
            status: 'downloading',
            errorMessage: undefined,
          })
          await updater.downloadUpdate()
          return this.snapshot
        }
        return await this.checkForUpdates()
      } catch (error) {
        this.recordError(error)
        return this.snapshot
      } finally {
        this.activeDownloadPromise = null
        this.attemptErrorCounted = false
        this.scheduleNextFromCurrentState()
      }
    })()

    this.activeDownloadPromise = run
    return run
  }

  /** True only when the exact download that prompted this decision is still current. */
  recheckForInstall(intent: 'quit' | 'update'): Promise<boolean> {
    if (this.installCheck) return this.installCheck
    const updater = this.updaterInstance
    const pending = this.snapshot
    this.verifiedDownload = undefined
    if (this.disposed || !updater || pending.status !== 'downloaded') return Promise.resolve(false)

    this.installCheck = (async () => {
      // electron-updater emits update-downloaded before finishing the blockmap
      // cache. Until then a replacement download would reuse the old promise.
      // A cached file can also emit the event before the check returns its promise.
      if (this.activeCheckPromise) await this.activeCheckPromise
      if (this.autoDownloadPromise) await this.autoDownloadPromise
      if (this.activeDownloadPromise) await this.activeDownloadPromise
      if (this.disposed || this.snapshot !== pending) return false

      // Keep the installed key, OS and rollout checks, without letting the
      // driver replace the pending file during the metadata request.
      const autoDownload = updater.autoDownload
      let result: UpdateCheckResult | null
      try {
        updater.autoDownload = false
        result = await updater.checkForUpdates()
      } finally {
        updater.autoDownload = autoDownload
      }
      if (this.disposed || this.snapshot !== pending) return false
      if (!result) throw new Error('更新源未返回检查结果。')
      const info = result.updateInfo
      if (result.isUpdateAvailable && installerIdentity(info) === this.downloadedIdentity) {
        if (this.prepareWindowsUpdate) {
          try {
            if (!this.prepared) throw new Error('新版本尚未准备完成。')
            await this.prepared.verify()
          } catch (error) {
            if (!this.disposed && this.snapshot === pending) {
              this.prepared = undefined
              this.publish({ ...pending, status: 'error', errorMessage: summarizeUpdaterError(error) })
            }
            throw error
          }
          if (this.disposed || this.snapshot !== pending) return false
        }
        this.verifiedDownload = pending
        return true
      }
      this.consecutiveFailures = 0
      const base = { currentVersion: this.currentVersion, checkedAt: this.now() }
      this.prepared = undefined
      this.installerSize = info.files?.[0]?.size
      if (result.isUpdateAvailable && intent === 'update') {
        this.publish({ ...base, status: 'available', availableVersion: info.version, releaseDate: info.releaseDate })
        await this.downloadUpdate()
      } else {
        // Don't start a large download on the way out. Resume normal checks
        // if the user returns to the app, e.g. after a draft save failure.
        this.publish({ ...base, status: result.isUpdateAvailable ? 'idle' : 'up_to_date' })
        this.scheduleNextFromCurrentState()
      }
      return false
    })().finally(() => {
      this.installCheck = null
    })
    return this.installCheck
  }

  restartAndInstall(): AppUpdateSnapshotDto {
    if (this.disposed || this.snapshot !== this.verifiedDownload || !this.updaterInstance) {
      return this.snapshot
    }
    this.pendingRestartInstall = true
    this.publish({
      ...this.snapshot,
      status: 'installing',
      errorMessage: undefined,
    })
    try {
      this.requestApplicationQuit()
    } catch (error) {
      this.cancelPendingRestartInstall()
      throw error
    }
    return this.snapshot
  }

  private cancelPendingRestartInstall(): void {
    if (!this.pendingRestartInstall) return
    this.pendingRestartInstall = false
    if (this.snapshot.status === 'installing') {
      this.publish({
        ...this.snapshot,
        status: 'downloaded',
      })
    }
  }

  /**
   * Invoked synchronously on final quit after the draft checkpoint, service
   * shutdown and SQLite close. A late download is for the next launch.
   */
  handleAppQuit(exitCode: number, installOnExit = true): boolean {
    if (exitCode !== 0 || !this.updaterInstance || this.disposed || this.installationAttempted) {
      this.pendingRestartInstall = false
      return false
    }
    const forceRunAfter = this.pendingRestartInstall
    const shouldInstall = installOnExit && (forceRunAfter
      ? this.snapshot.status === 'installing'
      : this.snapshot === this.verifiedDownload)
    this.pendingRestartInstall = false
    if (!shouldInstall) {
      return false
    }

    this.installationAttempted = true
    try {
      if (this.prepareWindowsUpdate) {
        console.info('[AppUpdate] Activating prepared version:', this.snapshot.availableVersion)
        return this.prepared?.activate(forceRunAfter) ?? false
      }
      if (typeof this.updaterInstance.install === 'function') {
        return this.updaterInstance.install(true, forceRunAfter)
      }
      this.updaterInstance.quitAndInstall(true, forceRunAfter)
      return true
    } catch (error) {
      console.error('[AppUpdate] Failed to launch update installer on quit:', error)
      return false
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearScheduledTimer()
    this.updaterInstance?.removeAllListeners()
    this.listeners.clear()
  }

  private clearScheduledTimer(): void {
    if (this.scheduledTimer) {
      clearTimeout(this.scheduledTimer)
      this.scheduledTimer = undefined
    }
    this.scheduledDueAt = null
    this.scheduledKind = null
  }

  private applyJitter(delayMs: number): number {
    if (delayMs <= 0) return 0
    if (this.jitterRatio <= 0) return Math.round(delayMs)
    const offset = (this.random() * 2 - 1) * this.jitterRatio
    return Math.max(0, Math.round(delayMs * (1 + offset)))
  }

  private scheduleCheck(delayMs: number, kind: ScheduledCheckKind, action: 'check' | 'retry'): void {
    if (this.disposed || this.snapshot.status === 'unsupported') return
    this.clearScheduledTimer()
    const clampedDelay = Math.max(0, Math.round(delayMs))
    this.scheduledKind = kind
    this.scheduledDueAt = this.now() + clampedDelay
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = undefined
      this.scheduledDueAt = null
      this.scheduledKind = null
      if (this.disposed) return
      if (action === 'retry') {
        void this.runRetryAttempt()
      } else {
        void this.checkForUpdates()
      }
    }, clampedDelay)
    this.scheduledTimer.unref?.()
  }

  private runRetryAttempt(): Promise<AppUpdateSnapshotDto> {
    if (this.snapshot.status === 'error' && this.snapshot.availableVersion && this.consecutiveFailures === 1) {
      return this.downloadUpdate()
    }
    return this.checkForUpdates()
  }

  private scheduleNextFromCurrentState(): void {
    if (this.disposed || !this.automaticChecksStarted || this.snapshot.status === 'unsupported') {
      return
    }
    if (
      this.activeCheckPromise
      || this.activeDownloadPromise
      || this.snapshot.status === 'downloading'
      || this.snapshot.status === 'downloaded'
      || this.snapshot.status === 'installing'
    ) {
      this.clearScheduledTimer()
      return
    }
    if (
      this.snapshot.status === 'error'
      && this.consecutiveFailures > 0
      && this.consecutiveFailures <= this.errorRetryDelaysMs.length
    ) {
      const retryDelay = this.errorRetryDelaysMs[this.consecutiveFailures - 1]
      if (retryDelay !== undefined && retryDelay >= 0) {
        this.scheduleCheck(this.applyJitter(retryDelay), 'retry', 'retry')
        return
      }
    }

    const baseInterval = this.isWindowActive ? this.activeCheckIntervalMs : this.backgroundCheckIntervalMs
    if (baseInterval <= 0) {
      this.clearScheduledTimer()
      return
    }
    this.scheduleCheck(this.applyJitter(baseInterval), 'periodic', 'check')
  }

  private async ensureUpdater(): Promise<AppUpdaterDriver> {
    if (this.updaterInstance) return this.updaterInstance
    if (!this.updaterPromise) {
      this.updaterPromise = this.loadUpdater().then((updater) => {
        updater.logger = {
          info: (message) => console.info('[AppUpdate]', message),
          warn: (message) => console.warn('[AppUpdate]', message),
          error: (message) => {
            console.error('[AppUpdate]', message)
            // electron-updater exposes the fallback reason only through its logger.
            if (typeof message === 'string' && message.startsWith('Cannot download differentially, fallback to full download')
              && (this.snapshot.status === 'available' || this.snapshot.status === 'downloading')) {
              this.publish({ ...this.snapshot, transfer: 'fallback', progress: undefined })
            }
          },
        }
        updater.autoDownload = true
        // Staging can run while editing. Only Main may activate on final quit.
        updater.autoInstallOnAppQuit = false
        updater.autoRunAppAfterInstall = true
        updater.allowPrerelease = this.allowPrerelease
        updater.disableWebInstaller = true
        const key = this.updateKey
        if (key) {
          // Runs before electron-updater caches a candidate or starts autoDownload.
          const supports = updater.isUpdateSupported.bind(updater)
          updater.isUpdateSupported = info => {
            verifyWindowsUpdate(info, key)
            return supports(info)
          }
        }

        if (this.feedOverride) {
          if (!this.isPackaged) {
            updater.forceDevUpdateConfig = true
          }
          if (this.feedOverride.kind === 'generic') {
            updater.setFeedURL({ provider: 'generic', url: this.feedOverride.url })
          } else {
            updater.setFeedURL({
              provider: 'github',
              owner: this.feedOverride.owner,
              repo: this.feedOverride.repo,
              releaseType: 'release',
            })
          }
        }

        this.attachUpdaterListeners(updater)
        this.updaterInstance = updater
        return updater
      }).catch((error: unknown) => {
        this.updaterPromise = null
        throw error
      })
    }
    return this.updaterPromise
  }

  private attachUpdaterListeners(updater: AppUpdaterDriver): void {
    updater.on('checking-for-update', () => {
      if (
        this.snapshot.status === 'downloading'
        || this.snapshot.status === 'downloaded'
        || this.snapshot.status === 'installing'
      ) {
        return
      }
      this.publish({
        currentVersion: this.currentVersion,
        status: 'checking',
        checkedAt: this.snapshot.checkedAt,
      })
    })

    updater.on('update-available', (info) => {
      if (this.snapshot.status === 'downloaded' || this.snapshot.status === 'installing') return
      this.installerSize = info.files?.[0]?.size
      this.prepared = undefined
      this.consecutiveFailures = 0
      this.publish({
        currentVersion: this.currentVersion,
        status: 'available',
        availableVersion: info.version,
        ...(typeof info.releaseDate === 'string' ? { releaseDate: info.releaseDate } : {}),
        checkedAt: this.now(),
      })
    })

    updater.on('update-not-available', () => {
      if (this.snapshot.status === 'downloaded' || this.snapshot.status === 'installing') return
      this.consecutiveFailures = 0
      this.publish({
        currentVersion: this.currentVersion,
        status: 'up_to_date',
        checkedAt: this.now(),
      })
      this.scheduleNextFromCurrentState()
    })

    updater.on('download-progress', (progress) => {
      if (this.snapshot.status === 'downloaded' || this.snapshot.status === 'installing' || this.snapshot.preparing) return
      this.consecutiveFailures = 0
      this.clearScheduledTimer()
      this.publish({
        ...this.snapshot,
        currentVersion: this.currentVersion,
        status: 'downloading',
        transfer: this.snapshot.transfer === 'fallback' ? 'fallback'
          : this.installerSize && progress.total > 0 ? (progress.total < this.installerSize ? 'differential' : 'full') : undefined,
        progress: Object.freeze({
          percent: clampUpdatePercent(progress.percent),
          transferredBytes: Math.max(0, Math.round(progress.transferred || 0)),
          totalBytes: Math.max(0, Math.round(progress.total || 0)),
          bytesPerSecond: Math.max(0, Math.round(progress.bytesPerSecond || 0)),
        }),
        errorMessage: undefined,
      })
    })

    updater.on('update-downloaded', (event) => {
      if (this.disposed || this.snapshot.status === 'installing') return
      // A versioned install runs the downloaded binary for extraction before
      // the quit-time feed recheck. Authenticate the event used by that handoff.
      if (this.prepareWindowsUpdate && this.updateKey) {
        try { verifyWindowsUpdate(event, this.updateKey) }
        catch (error) { this.recordError(error); return }
      }
      this.consecutiveFailures = 0
      this.clearScheduledTimer()
      const ready: AppUpdateSnapshotDto = {
        currentVersion: this.currentVersion,
        status: 'downloaded',
        transfer: this.snapshot.transfer ?? (this.snapshot.progress ? undefined : 'cached'),
        availableVersion: event.version || this.snapshot.availableVersion,
        ...(typeof event.releaseDate === 'string'
          ? { releaseDate: event.releaseDate }
          : this.snapshot.releaseDate
            ? { releaseDate: this.snapshot.releaseDate }
            : {}),
        progress: Object.freeze({
          percent: 100,
          transferredBytes: this.snapshot.progress?.totalBytes ?? this.snapshot.progress?.transferredBytes ?? 0,
          totalBytes: this.snapshot.progress?.totalBytes ?? 0,
          bytesPerSecond: 0,
        }),
        checkedAt: this.snapshot.checkedAt ?? this.now(),
      }
      console.info('[AppUpdate] Download complete:', event.version, ready.transfer, ready.progress?.transferredBytes)
      this.downloadedIdentity = installerIdentity(event)
      if (!this.prepareWindowsUpdate) {
        this.publish(ready)
        return
      }
      this.prepared = undefined
      this.publish({ ...ready, status: 'downloading', preparing: true })
      const pending = this.snapshot
      void this.prepareWindowsUpdate(event).then(prepared => {
        if (this.disposed || this.snapshot !== pending) return
        this.prepared = prepared
        this.publish(ready)
      }).catch(error => {
        if (this.disposed || this.snapshot !== pending) return
        console.error('[AppUpdate] Preparation failed:', error)
        this.recordError(error)
      })
    })

    updater.on('error', (error) => {
      this.recordError(error)
    })
  }

  private recordError(error: unknown): void {
    if (this.snapshot.status === 'downloaded') {
      return
    }
    this.pendingRestartInstall = false
    if (!this.attemptErrorCounted) {
      this.consecutiveFailures += 1
      if (this.activeCheckPromise || this.activeDownloadPromise) {
        this.attemptErrorCounted = true
      }
    }
    const message = summarizeUpdaterError(error)
    this.publish({
      currentVersion: this.currentVersion,
      status: 'error',
      ...(this.snapshot.availableVersion ? { availableVersion: this.snapshot.availableVersion } : {}),
      ...(this.snapshot.releaseDate ? { releaseDate: this.snapshot.releaseDate } : {}),
      checkedAt: this.now(),
      errorMessage: message,
    })
    this.scheduleNextFromCurrentState()
  }

  private publish(next: AppUpdateSnapshotDto): void {
    const normalized: AppUpdateSnapshotDto = Object.freeze({
      currentVersion: next.currentVersion,
      status: next.status,
      allowPrerelease: next.allowPrerelease ?? this.allowPrerelease,
      ...(next.availableVersion !== undefined ? { availableVersion: next.availableVersion } : {}),
      ...(next.releaseDate !== undefined ? { releaseDate: next.releaseDate } : {}),
      ...(next.progress !== undefined ? { progress: next.progress } : {}),
      ...(next.transfer !== undefined ? { transfer: next.transfer } : {}),
      ...(next.preparing ? { preparing: true } : {}),
      ...(next.checkedAt !== undefined ? { checkedAt: next.checkedAt } : {}),
      ...(next.errorMessage !== undefined ? { errorMessage: next.errorMessage } : {}),
      ...(next.unsupportedReason !== undefined ? { unsupportedReason: next.unsupportedReason } : {}),
    })
    this.snapshot = normalized
    for (const listener of this.listeners) {
      try {
        listener(normalized)
      } catch (error) {
        console.error('[AppUpdate] Listener failed:', error)
      }
    }
  }
}

export type { AppUpdater }
