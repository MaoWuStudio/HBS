// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

export type HbsHeadlessLifecyclePhase =
  | 'turn_completed'
  | 'failed'
  | 'cancelled'
  | 'host_closed'

export interface HbsHeadlessCompletionReceipt {
  readonly schemaVersion: 1
  readonly agent: 'hbs-harness'
  readonly runId?: string
  readonly phase: HbsHeadlessLifecyclePhase
  readonly ok: boolean
  readonly turnOk: boolean
  readonly retained: boolean
  readonly pid: number
  readonly sessionId?: string
  readonly trajectoryPath: string
  readonly trajectorySha256?: string
  readonly shutdownControlFile?: string
  readonly hostStateFile: string
  readonly startedAt: string
  readonly completedAt: string
  readonly closedAt?: string
  readonly failure?: string
  readonly interruption?: string
}

export interface HeadlessRuntimePathOptions {
  readonly workdir: string
  readonly stateDir: string
  readonly outputTrajectoryPath: string
  readonly retainHostUntilShutdown?: boolean
  readonly completionReceiptPath?: string
  readonly shutdownControlFilePath?: string
}

export interface ResolvedHeadlessRuntimePaths {
  readonly workdir: string
  readonly stateDir: string
  readonly runDir: string
  readonly hostStateFile: string
  readonly pidFile: string
  readonly outputTrajectoryPath: string
  readonly completionReceiptPath?: string
  readonly shutdownControlFilePath?: string
}

export interface HeadlessManagedHost {
  readonly sessionId: string
  run(prompt: string): Promise<unknown>
  prepareRecovery?(): HeadlessTurnRecovery | undefined
  stop(): Promise<void>
  close(): Promise<void>
}

export type HeadlessTurnRecovery =
  | { readonly kind: 'resume'; readonly run: () => Promise<unknown> }
  | { readonly kind: 'exhausted' }

export interface HeadlessLifecycleController {
  requestShutdown(reason?: string): Promise<void>
}

export interface HeadlessTrajectoryWriteState<TEvidence = unknown> {
  readonly startedAt: string
  readonly status: 'running' | 'finished'
  readonly result: unknown
  readonly failure: string | undefined
  readonly interruption: string | undefined
  readonly workspaceBefore: TEvidence
  readonly workspaceAfter?: TEvidence
}

export interface HeadlessSignalSource {
  on(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
  off(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
}

export interface RunHeadlessLifecycleOptions<
  THost extends HeadlessManagedHost = HeadlessManagedHost,
  TEvidence = unknown,
> extends HeadlessRuntimePathOptions {
  readonly runId?: string
  readonly inspectOnly?: boolean
  readonly readPrompt?: () => string
  readonly createHost: () => Promise<THost>
  readonly captureWorkspaceEvidence: () => TEvidence
  readonly installObserver?: (host: THost) => () => void
  readonly writeTrajectory: (
    host: THost,
    state: HeadlessTrajectoryWriteState<TEvidence>,
  ) => void
  /** The external receipt stores the digest after the native result is finalized. */
  readonly writeResultReceipt?: (receipt: Omit<HbsHeadlessCompletionReceipt, 'trajectorySha256'>) => void
  readonly onRetainedReady?: (
    receipt: HbsHeadlessCompletionReceipt,
    controller: HeadlessLifecycleController,
  ) => void
  readonly pollIntervalMs?: number
  readonly signalSource?: HeadlessSignalSource | null
  readonly pid?: number
  readonly now?: () => string
}

export interface HeadlessLifecycleOutcome {
  readonly ok: boolean
  readonly exitCode: 0 | 1
  readonly receipt: HbsHeadlessCompletionReceipt
}

let atomicWriteCounter = 0

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractTurnResultFailure(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const record = result as Record<string, unknown>
  for (const key of ['error', 'reasonCode', 'message', 'errorMessage', 'errorCode']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function isTurnResultOk(result: unknown): boolean {
  return Boolean(
    result
    && typeof result === 'object'
    && 'ok' in result
    && (result as { ok?: unknown }).ok === true,
  )
}

export function canonicalPlannedPath(value: string, links = new Set<string>()): string {
  const resolved = path.resolve(value)
  const remaining: string[] = []
  let current = resolved
  for (;;) {
    const entry = fs.lstatSync(current, { throwIfNoEntry: false })
    if (entry?.isSymbolicLink()) {
      if (links.has(current)) throw new Error('Headless path contains a symbolic link cycle')
      links.add(current)
      const target = path.resolve(path.dirname(current), fs.readlinkSync(current))
      return path.join(canonicalPlannedPath(target, links), ...remaining)
    }
    if (entry) return path.join(fs.realpathSync(current), ...remaining)
    const parent = path.dirname(current)
    if (parent === current) return path.join(current, ...remaining)
    remaining.unshift(path.basename(current))
    current = parent
  }
}

function normalizeHostPath(candidate: string): string {
  const resolved = path.resolve(candidate)
  const { root } = path.parse(resolved)
  const trimmed = resolved === root ? root : resolved.replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

export function isPathWithinDirectory(parentDir: string, targetPath: string): boolean {
  const normalizedParent = normalizeHostPath(parentDir)
  const normalizedTarget = normalizeHostPath(targetPath)
  if (normalizedParent === normalizedTarget) return true
  const relative = path.relative(normalizedParent, normalizedTarget)
  return (
    relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

export function resolveHeadlessRuntimePaths(
  options: HeadlessRuntimePathOptions,
): ResolvedHeadlessRuntimePaths {
  const workdir = fs.realpathSync(options.workdir)
  const stateDir = path.resolve(options.stateDir)
  const runDir = path.join(stateDir, 'run')
  const hostStateFile = path.join(runDir, 'host-state.json')
  const pidFile = path.join(runDir, 'host.pid')
  const outputTrajectoryPath = path.resolve(options.outputTrajectoryPath)
  const retain = options.retainHostUntilShutdown === true
  const completionReceiptPath = options.completionReceiptPath
    ? path.resolve(options.completionReceiptPath)
    : (retain ? path.join(path.dirname(outputTrajectoryPath), 'hbs-completion-receipt.json') : undefined)
  const shutdownControlFilePath = options.shutdownControlFilePath
    ? path.resolve(options.shutdownControlFilePath)
    : (retain ? path.join(runDir, 'host-shutdown.ctl') : undefined)

  const eventsPath = path.join(path.dirname(outputTrajectoryPath), 'native-events.jsonl')
  // An explicit completion receipt may name the canonical host state (the same payload).
  const separateReceipt = completionReceiptPath && normalizeHostPath(canonicalPlannedPath(completionReceiptPath))
    !== normalizeHostPath(canonicalPlannedPath(hostStateFile)) ? completionReceiptPath : undefined
  const outputFiles = [outputTrajectoryPath, eventsPath, hostStateFile, pidFile, separateReceipt, shutdownControlFilePath]
    .filter((file): file is string => Boolean(file))
  const canonicalFiles = outputFiles.map(file => normalizeHostPath(canonicalPlannedPath(file)))
  if (new Set(canonicalFiles).size !== canonicalFiles.length) throw new Error('Headless output and control files must have distinct paths')
  const guardedTargets = [
    eventsPath,
    stateDir,
    runDir,
    outputTrajectoryPath,
    ...(completionReceiptPath ? [completionReceiptPath] : []),
    ...(shutdownControlFilePath ? [shutdownControlFilePath] : []),
  ]
  for (const target of guardedTargets) {
    if (isPathWithinDirectory(workdir, canonicalPlannedPath(target))) {
      throw new Error('HBS state, trajectory, and control files must be outside the task workspace')
    }
  }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.dirname(outputTrajectoryPath), { recursive: true })
  if (completionReceiptPath) {
    fs.mkdirSync(path.dirname(completionReceiptPath), { recursive: true })
  }
  if (shutdownControlFilePath) {
    fs.mkdirSync(path.dirname(shutdownControlFilePath), { recursive: true })
  }

  return {
    workdir,
    stateDir,
    runDir,
    hostStateFile,
    pidFile,
    outputTrajectoryPath,
    ...(completionReceiptPath ? { completionReceiptPath } : {}),
    ...(shutdownControlFilePath ? { shutdownControlFilePath } : {}),
  }
}

export function writeJsonFileAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporaryPath = `${filePath}.tmp.${process.pid}.${++atomicWriteCounter}`
  fs.writeFileSync(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temporaryPath, filePath)
}

function writeTextFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporaryPath = `${filePath}.tmp.${process.pid}.${++atomicWriteCounter}`
  fs.writeFileSync(temporaryPath, content, { mode: 0o600 })
  fs.renameSync(temporaryPath, filePath)
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function safeRemoveFile(filePath: string | undefined): void {
  if (!filePath) return
  try {
    fs.rmSync(filePath, { force: true })
  } catch {
    // Best-effort cleanup of transient control/pid artifacts.
  }
}

export async function runHeadlessLifecycle<
  THost extends HeadlessManagedHost = HeadlessManagedHost,
  TEvidence = unknown,
>(
  options: RunHeadlessLifecycleOptions<THost, TEvidence>,
): Promise<HeadlessLifecycleOutcome> {
  const paths = resolveHeadlessRuntimePaths(options)
  const retain = options.retainHostUntilShutdown === true
  const runId = options.runId?.trim() || undefined
  const pid = options.pid ?? process.pid
  const now = options.now ?? (() => new Date().toISOString())
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 100)
  const signalSource = options.signalSource === undefined ? process : options.signalSource

  safeRemoveFile(paths.hostStateFile)
  safeRemoveFile(paths.pidFile)
  safeRemoveFile(paths.completionReceiptPath)
  safeRemoveFile(paths.shutdownControlFilePath)
  writeTextFileAtomic(paths.pidFile, `${pid}\n`)

  const startedAt = now()
  let stage: 'starting_or_running_turn' | 'finalizing_turn' | 'retained' | 'closing' | 'closed' =
    'starting_or_running_turn'
  let host: THost | undefined
  let releaseObserver: (() => void) | undefined
  let result: unknown
  let failure: string | undefined
  let interruption: string | undefined
  let postTurnShutdownRequested = false
  let retainedShutdownTrigger: (() => Promise<HeadlessLifecycleOutcome>) | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined

  const triggerSignalOrControl = (reason: string): Promise<void> => {
    if (stage === 'starting_or_running_turn') {
      interruption ??= reason
      if (host) {
        void host.stop().catch(() => {
          failure ??= 'native_host_shutdown_failed'
        })
      }
      return Promise.resolve()
    }
    if (stage === 'finalizing_turn') {
      postTurnShutdownRequested = true
      return Promise.resolve()
    }
    if (retainedShutdownTrigger) {
      return retainedShutdownTrigger().then(() => undefined)
    }
    return Promise.resolve()
  }

  const onSigTerm = () => { void triggerSignalOrControl('SIGTERM') }
  const onSigInt = () => { void triggerSignalOrControl('SIGINT') }
  const turnWasInterrupted = (): boolean => {
    if (!interruption && paths.shutdownControlFilePath && fs.existsSync(paths.shutdownControlFilePath)) {
      void triggerSignalOrControl('shutdown_control_file')
    }
    return interruption !== undefined
  }

  if (signalSource) {
    signalSource.on('SIGTERM', onSigTerm)
    signalSource.on('SIGINT', onSigInt)
  }
  if (paths.shutdownControlFilePath) {
    const controlPath = paths.shutdownControlFilePath
    pollTimer = setInterval(() => {
      try {
        if (fs.existsSync(controlPath)) {
          void triggerSignalOrControl('shutdown_control_file')
        }
      } catch {
        // Ignore transient filesystem stat errors during teardown.
      }
    }, pollIntervalMs)
  }

  let watchersStopped = false
  const stopWatchers = () => {
    if (watchersStopped) return
    watchersStopped = true
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (signalSource) {
      signalSource.off('SIGTERM', onSigTerm)
      signalSource.off('SIGINT', onSigInt)
    }
  }

  let workspaceBefore: TEvidence | undefined
  let turnCompletedTruthfully = false

  try {
    workspaceBefore = options.captureWorkspaceEvidence()
    if (!turnWasInterrupted()) {
      host = await options.createHost()
    }
    if (host && !turnWasInterrupted()) {
      releaseObserver = options.installObserver?.(host)
      options.writeTrajectory(host, {
        startedAt,
        status: 'running',
        result: undefined,
        failure: undefined,
        interruption: undefined,
        workspaceBefore,
      })
      if (!options.inspectOnly && !turnWasInterrupted()) {
        const prompt = options.readPrompt?.() ?? ''
        if (!prompt) throw new Error('Provide --prompt or --prompt-file')
        if (!turnWasInterrupted()) result = await host.run(prompt)
        while (!interruption && !isTurnResultOk(result) && host.prepareRecovery) {
          // A settled dispatch can resume in a microtask before pending stop signals are delivered.
          await yieldToHost()
          if (turnWasInterrupted()) break
          const recovery = host.prepareRecovery()
          if (!recovery || turnWasInterrupted()) break
          if (recovery.kind === 'exhausted') {
            failure = ['headless_recovery_exhausted', extractTurnResultFailure(result)].filter(Boolean).join(': ')
            break
          }
          result = await recovery.run()
        }
      }
      turnCompletedTruthfully = !turnWasInterrupted() && (
        Boolean(options.inspectOnly)
        || isTurnResultOk(result)
      )
      if (!turnCompletedTruthfully && !interruption && !failure) {
        failure = extractTurnResultFailure(result) ?? 'headless_turn_failed'
      }
    }
  } catch (error) {
    if (!turnWasInterrupted()) {
      failure = errorMessage(error)
    }
  }

  stage = 'finalizing_turn'
  let trajectorySha256: string | undefined
  if (host) {
    try {
      await host.stop()
    } catch (error) {
      failure ??= errorMessage(error)
      turnCompletedTruthfully = false
    }
    try {
      releaseObserver?.()
      releaseObserver = undefined
    } catch (error) {
      failure ??= errorMessage(error)
      turnCompletedTruthfully = false
    }
    try {
      const evidenceAfterTurn = options.captureWorkspaceEvidence()
      options.writeTrajectory(host, {
        startedAt,
        status: 'finished',
        result,
        failure,
        interruption,
        workspaceBefore: workspaceBefore ?? evidenceAfterTurn,
        workspaceAfter: evidenceAfterTurn,
      })
      trajectorySha256 = sha256File(paths.outputTrajectoryPath)
    } catch (error) {
      failure ??= errorMessage(error)
      turnCompletedTruthfully = false
    }
  } else {
    releaseObserver?.()
    releaseObserver = undefined
  }

  const finalizeResult = (receipt: HbsHeadlessCompletionReceipt, published = false): HbsHeadlessCompletionReceipt => {
    if (!options.writeResultReceipt) return receipt
    // A file cannot contain its own hash. The external receipt authenticates the final bytes.
    const { trajectorySha256: _previousDigest, ...fields } = receipt
    let replaced = false
    try {
      options.writeResultReceipt(fields)
      replaced = true
      return { ...fields, trajectorySha256: sha256File(paths.outputTrajectoryPath) }
    } catch (error) {
      // Retained consumers can take ownership of the output after turn_completed.
      // The published result still has that receipt; private host state records close.
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (published && !replaced && receipt.trajectorySha256 && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) return receipt
      return { ...fields, ok: false, retained: false, phase: 'failed', failure: errorMessage(error) }
    }
  }

  const turnOk = Boolean(
    turnCompletedTruthfully
    && !failure
    && !interruption
    && host
    && trajectorySha256,
  )

  if (!turnOk) {
    stage = 'closing'
    stopWatchers()
    if (host) {
      try {
        await host.close()
      } catch (error) {
        failure ??= errorMessage(error)
      }
    }
    const completedAt = now()
    const receipt = finalizeResult({
      schemaVersion: 1,
      agent: 'hbs-harness',
      ...(runId ? { runId } : {}),
      phase: interruption ? 'cancelled' : 'failed',
      ok: false,
      turnOk: false,
      retained: false,
      pid,
      ...(host ? { sessionId: host.sessionId } : {}),
      trajectoryPath: paths.outputTrajectoryPath,
      ...(trajectorySha256 ? { trajectorySha256 } : {}),
      ...(paths.shutdownControlFilePath ? { shutdownControlFile: paths.shutdownControlFilePath } : {}),
      hostStateFile: paths.hostStateFile,
      startedAt,
      completedAt,
      closedAt: completedAt,
      ...(failure ? { failure } : {}),
      ...(interruption ? { interruption } : {}),
    })
    writeJsonFileAtomic(paths.hostStateFile, receipt)
    if (paths.completionReceiptPath) {
      writeJsonFileAtomic(paths.completionReceiptPath, receipt)
    }
    safeRemoveFile(paths.pidFile)
    safeRemoveFile(paths.shutdownControlFilePath)
    stage = 'closed'
    return { ok: false, exitCode: 1, receipt }
  }

  const activeHost = host!
  const verifiedSha256 = trajectorySha256!
  const completedAt = now()

  if (!retain) {
    stage = 'closing'
    stopWatchers()
    let closeFailure: string | undefined
    try {
      await activeHost.close()
    } catch (error) {
      closeFailure = errorMessage(error)
    }
    const closedAt = now()
    const receipt = finalizeResult({
      schemaVersion: 1,
      agent: 'hbs-harness',
      ...(runId ? { runId } : {}),
      phase: closeFailure ? 'failed' : 'host_closed',
      ok: !closeFailure,
      turnOk: true,
      retained: false,
      pid,
      sessionId: activeHost.sessionId,
      trajectoryPath: paths.outputTrajectoryPath,
      trajectorySha256: verifiedSha256,
      ...(paths.shutdownControlFilePath ? { shutdownControlFile: paths.shutdownControlFilePath } : {}),
      hostStateFile: paths.hostStateFile,
      startedAt,
      completedAt,
      closedAt,
      ...(closeFailure ? { failure: closeFailure } : {}),
    })
    writeJsonFileAtomic(paths.hostStateFile, receipt)
    if (paths.completionReceiptPath) {
      writeJsonFileAtomic(paths.completionReceiptPath, receipt)
    }
    safeRemoveFile(paths.pidFile)
    safeRemoveFile(paths.shutdownControlFilePath)
    stage = 'closed'
    return {
      ok: receipt.ok,
      exitCode: receipt.ok ? 0 : 1,
      receipt,
    }
  }

  const retainedReceipt = finalizeResult({
    schemaVersion: 1,
    agent: 'hbs-harness',
    ...(runId ? { runId } : {}),
    phase: 'turn_completed',
    ok: true,
    turnOk: true,
    retained: true,
    pid,
    sessionId: activeHost.sessionId,
    trajectoryPath: paths.outputTrajectoryPath,
    trajectorySha256: verifiedSha256,
    ...(paths.shutdownControlFilePath ? { shutdownControlFile: paths.shutdownControlFilePath } : {}),
    hostStateFile: paths.hostStateFile,
    startedAt,
    completedAt,
  })
  if (!retainedReceipt.ok) {
    stopWatchers()
    try { await activeHost.close() } finally {
      safeRemoveFile(paths.pidFile)
      safeRemoveFile(paths.shutdownControlFilePath)
      writeJsonFileAtomic(paths.hostStateFile, retainedReceipt)
      if (paths.completionReceiptPath) writeJsonFileAtomic(paths.completionReceiptPath, retainedReceipt)
    }
    return { ok: false, exitCode: 1, receipt: retainedReceipt }
  }
  writeJsonFileAtomic(paths.hostStateFile, retainedReceipt)
  if (paths.completionReceiptPath) {
    writeJsonFileAtomic(paths.completionReceiptPath, retainedReceipt)
  }

  return await new Promise<HeadlessLifecycleOutcome>((resolve) => {
    let closeOperation: Promise<HeadlessLifecycleOutcome> | undefined
    const shutdownRetainedHost = (): Promise<HeadlessLifecycleOutcome> => {
      closeOperation ??= (async () => {
        stage = 'closing'
        stopWatchers()
        let closeFailure: string | undefined
        try {
          await activeHost.close()
        } catch (error) {
          closeFailure = errorMessage(error)
        }
        const closedAt = now()
        const finalReceipt = finalizeResult({
          ...retainedReceipt,
          phase: closeFailure ? 'failed' : 'host_closed',
          ok: !closeFailure,
          retained: false,
          closedAt,
          ...(closeFailure ? { failure: closeFailure } : {}),
        }, true)
        writeJsonFileAtomic(paths.hostStateFile, finalReceipt)
        if (paths.completionReceiptPath) {
          try {
            writeJsonFileAtomic(paths.completionReceiptPath, finalReceipt)
          } catch {
            // In non-root container environments, the external log directory may be chowned after turn completion.
          }
        }
        safeRemoveFile(paths.pidFile)
        safeRemoveFile(paths.shutdownControlFilePath)
        stage = 'closed'
        const outcome: HeadlessLifecycleOutcome = {
          ok: finalReceipt.ok,
          exitCode: finalReceipt.ok ? 0 : 1,
          receipt: finalReceipt,
        }
        resolve(outcome)
        return outcome
      })()
      return closeOperation
    }

    retainedShutdownTrigger = shutdownRetainedHost
    stage = 'retained'

    const controller: HeadlessLifecycleController = {
      requestShutdown: () => shutdownRetainedHost().then(() => undefined),
    }
    options.onRetainedReady?.(retainedReceipt, controller)

    if (
      postTurnShutdownRequested
      || (paths.shutdownControlFilePath && fs.existsSync(paths.shutdownControlFilePath))
    ) {
      void shutdownRetainedHost()
    }
  })
}
