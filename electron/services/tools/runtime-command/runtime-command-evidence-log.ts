// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Worker } from 'node:worker_threads'
import { RUNTIME_COMMAND_HARD_MAX_OUTPUT_BYTES } from './runtime-command-broker-protocol'

const RUNTIME_COMMAND_EVIDENCE_RELATIVE_DIRECTORY = path.join(
  'HongBaoShu',
  'runtime',
  'command-evidence',
)
const RUNTIME_COMMAND_EVIDENCE_BATCH_BYTES = 256 * 1024
const RUNTIME_COMMAND_EVIDENCE_DRAIN_HIGH_WATER_BYTES = 1024 * 1024
const RUNTIME_COMMAND_EVIDENCE_DRAIN_LOW_WATER_BYTES = 512 * 1024
const RUNTIME_COMMAND_EVIDENCE_GLOBAL_DRAIN_HIGH_WATER_BYTES = 8 * 1024 * 1024
const RUNTIME_COMMAND_EVIDENCE_GLOBAL_DRAIN_LOW_WATER_BYTES = 4 * 1024 * 1024
// Emergency pending-queue bounds sit far above normal backpressure watermarks.
// They guard a broken stream owner; they are not accumulated-output limits and
// do not authorize terminating a healthy command.
const RUNTIME_COMMAND_EVIDENCE_MAX_PENDING_BYTES = RUNTIME_COMMAND_HARD_MAX_OUTPUT_BYTES + 1024 * 1024
// The current Host projection admits at most 100 active/unsettled Command
// tasks. Each native frame contains at most 16 KiB and each source is paused
// once the shared 8 MiB high-water mark is crossed. 128 MiB is an emergency
// invariant guard, not the normal flow-control threshold.
const RUNTIME_COMMAND_EVIDENCE_GLOBAL_MAX_PENDING_BYTES = 128 * 1024 * 1024
const RUNTIME_COMMAND_EVIDENCE_BARRIER_TIMEOUT_MS = 30_000
const RUNTIME_COMMAND_EVIDENCE_ACL_REQUEST_TIMEOUT_MS = 15_000
// process.platform is immutable in production but is deliberately mocked by
// cross-platform termination tests. Capture the real Host once so evidence
// permissions can never be redirected by an execution-path test seam.
const RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM = process.platform

type RuntimeCommandEvidenceFailureListener = (error: Error) => void

interface RuntimeCommandEvidenceDrainWaiter {
  writer: RuntimeCommandEvidenceWriter
  waitForWriterDrain: boolean
  waitForGlobalDrain: boolean
  resolve: () => void
  reject: (error: Error) => void
}

interface RuntimeCommandEvidenceWriter {
  worker: Worker
  staged: Buffer[]
  stagedBytes: number
  pendingBytes: number
  pendingBatches: Map<number, number>
  nextBatchId: number
  nextOperationId: number
  pendingOperations: Map<number, RuntimeCommandEvidenceWorkerOperation>
  logicalSize: number
  durableSize: number
  flushScheduled?: ReturnType<typeof setImmediate>
  failure?: Error
  closed: boolean
  failureListeners: Set<RuntimeCommandEvidenceFailureListener>
  drainWaiters: Set<RuntimeCommandEvidenceDrainWaiter>
  closePromise?: Promise<void>
}

interface RuntimeCommandEvidenceWorkerOperation {
  operation: 'barrier' | 'shutdown'
  batchWatermark: number
  durableSizeWatermark: number
  resolve: (result: RuntimeCommandEvidenceWorkerOperationResult) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

interface RuntimeCommandEvidenceWorkerOperationResult {
  confirmed: boolean
  durableSizeWatermark: number
}

interface RuntimeCommandEvidenceAclPendingRequest {
  resolve: (sddl: string) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

interface RuntimeCommandEvidenceAclWorkerState {
  worker: Worker
  nextRequestId: number
  pending: Map<number, RuntimeCommandEvidenceAclPendingRequest>
  failure?: Error
}

interface RuntimeCommandEvidenceLogIdentity {
  device: string
  inode: string
  birthtimeMs: number
  linkCount: number
}

interface RuntimeCommandEvidenceRootIdentity {
  device: string
  inode: string
  birthtimeMs: number
}

interface RuntimeCommandEvidenceWindowsAclProof {
  rootSddl: string
  fileSddl?: string
}

export interface RuntimeCommandHostPrivatePathProof {
  absolutePath: string
  kind: 'directory' | 'file'
  identity: {
    device: string
    inode: string
    birthtimeMs: number
    linkCount: number
  }
  windowsAcl?: string
}

export interface RuntimeCommandEvidenceLogTarget {
  taskId: string
  reference: string
  rootPath: string
  rootIdentity: RuntimeCommandEvidenceRootIdentity
  absolutePath: string
  identity: RuntimeCommandEvidenceLogIdentity
  authorityPrepared: boolean
  windowsAcl?: RuntimeCommandEvidenceWindowsAclProof
  fd?: number
  writer?: RuntimeCommandEvidenceWriter
}

let testRootOverride: string | undefined
let testEvidenceBarrierDelayMs = 0
let testEvidenceBarrierObserver: ((operation: 'barrier' | 'shutdown') => void) | undefined
let globalPendingEvidenceBytes = 0
const globalEvidenceDrainWaiters = new Set<RuntimeCommandEvidenceDrainWaiter>()
const productionEvidenceRootAclProofs = new Map<string, {
  identity: RuntimeCommandEvidenceRootIdentity
  sddl: string
}>()
let evidenceAclWorkerState: RuntimeCommandEvidenceAclWorkerState | undefined

export function runtimeCommandEvidenceRef(taskId: string): string {
  assertRuntimeCommandEvidenceTaskId(taskId)
  return `runtime-command-log:${taskId}`
}

/**
 * Runtime Command output is Host-owned evidence, not workspace state. This
 * root is deliberately independent from command cwd/workspace/write leases.
 */
export function resolveRuntimeCommandEvidenceRoot(): string {
  const override = testRootOverride
  if (override) return ensurePrivateEvidenceRoot(override)

  const electronApp = (app ?? {}) as unknown as {
    getPath?: (name: string) => string
  }
  let userData: string | undefined
  try {
    userData = electronApp.getPath?.('userData')
  } catch {
    // Unit/early-start contexts use the same per-user fallback below.
  }
  const base = userData?.trim()
    ? path.resolve(userData)
    : resolvePerUserDataFallback()
  return ensurePrivateEvidenceRoot(path.join(base, RUNTIME_COMMAND_EVIDENCE_RELATIVE_DIRECTORY), {
    trustedAncestor: base,
  })
}

/**
 * Reuses the Command evidence store's exact per-user/SYSTEM Windows DACL
 * worker (and 0700/0600 POSIX modes) for other Host-private Command state.
 * Callers retain the returned identity/ACL proof and must verify it again
 * before trusting or mutating the path.
 */
export async function prepareRuntimeCommandHostPrivatePath(input: {
  absolutePath: string
  kind: 'directory' | 'file'
  newlyCreatedDirectory?: boolean
}): Promise<RuntimeCommandHostPrivatePathProof> {
  const absolutePath = path.resolve(input.absolutePath)
  const before = captureRuntimeCommandHostPrivatePathIdentity(absolutePath, input.kind)
  if (!before) throw new Error('Runtime Command Host-private path identity is unavailable.')
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32') {
    const windowsAcl = await requestRuntimeCommandEvidenceWindowsAcl({
      absolutePath,
      kind: input.kind,
      action: input.kind === 'directory' && input.newlyCreatedDirectory ? 'initialize-directory' : 'harden',
    })
    const after = captureRuntimeCommandHostPrivatePathIdentity(absolutePath, input.kind)
    if (!after || !sameRuntimeCommandHostPrivatePathIdentity(before, after)) {
      throw new Error('Runtime Command Host-private path changed during ACL preparation.')
    }
    return Object.freeze({ absolutePath, kind: input.kind, identity: after, windowsAcl })
  }
  fs.chmodSync(absolutePath, input.kind === 'directory' ? 0o700 : 0o600)
  assertPrivatePosixMode(
    fs.lstatSync(absolutePath).mode,
    input.kind === 'directory' ? 0o700 : 0o600,
    input.kind,
  )
  const after = captureRuntimeCommandHostPrivatePathIdentity(absolutePath, input.kind)
  if (!after || !sameRuntimeCommandHostPrivatePathIdentity(before, after)) {
    throw new Error('Runtime Command Host-private path changed during mode preparation.')
  }
  return Object.freeze({ absolutePath, kind: input.kind, identity: after })
}

export async function verifyRuntimeCommandHostPrivatePath(
  proof: RuntimeCommandHostPrivatePathProof,
): Promise<void> {
  const observed = captureRuntimeCommandHostPrivatePathIdentity(proof.absolutePath, proof.kind)
  if (!observed || !sameRuntimeCommandHostPrivatePathIdentity(proof.identity, observed)) {
    throw new Error('Runtime Command Host-private path identity changed.')
  }
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32') {
    if (!proof.windowsAcl) throw new Error('Runtime Command Host-private path ACL proof is missing.')
    const windowsAcl = await requestRuntimeCommandEvidenceWindowsAcl({
      absolutePath: proof.absolutePath,
      kind: proof.kind,
      action: 'verify',
    })
    if (windowsAcl !== proof.windowsAcl) {
      throw new Error('Runtime Command Host-private path ACL authority changed.')
    }
  } else {
    assertPrivatePosixMode(
      fs.lstatSync(proof.absolutePath).mode,
      proof.kind === 'directory' ? 0o700 : 0o600,
      proof.kind,
    )
  }
  const after = captureRuntimeCommandHostPrivatePathIdentity(proof.absolutePath, proof.kind)
  if (!after || !sameRuntimeCommandHostPrivatePathIdentity(proof.identity, after)) {
    throw new Error('Runtime Command Host-private path changed during verification.')
  }
}

export function resolveRuntimeCommandEvidenceLogTarget(
  taskId: string,
): RuntimeCommandEvidenceLogTarget {
  assertRuntimeCommandEvidenceTaskId(taskId)
  const rootPath = resolveRuntimeCommandEvidenceRoot()
  const rootIdentity = readDirectoryIdentity(rootPath)
  if (!rootIdentity) {
    throw new Error('Runtime command evidence root identity is unavailable.')
  }
  const absolutePath = path.join(rootPath, `${taskId}.log`)
  const existing = readRegularFileIdentity(absolutePath)
  if (existing === null && fs.existsSync(absolutePath)) {
    throw new Error('Runtime command evidence target is not a regular non-link file.')
  }
  return {
    taskId,
    reference: runtimeCommandEvidenceRef(taskId),
    rootPath,
    rootIdentity,
    absolutePath,
    authorityPrepared: false,
    identity: existing ?? {
      device: '',
      inode: '',
      birthtimeMs: 0,
      linkCount: 0,
    },
  }
}

/**
 * Establishes the Host evidence authority without blocking Electron's event
 * loop on whoami/icacls. Production Windows DACL work runs only in the bounded
 * ACL worker. Runners must await this function before target dispatch.
 */
export async function prepareRuntimeCommandEvidenceLogTarget(
  taskId: string,
): Promise<RuntimeCommandEvidenceLogTarget> {
  const target = resolveRuntimeCommandEvidenceLogTarget(taskId)
  const enforceWindowsAcl = RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32'
    && testRootOverride === undefined
  try {
    if (enforceWindowsAcl) {
      const rootSddl = await ensureProductionEvidenceRootWindowsAcl(
        target.rootPath,
        target.rootIdentity,
      )
      target.windowsAcl = { rootSddl }
    }
    const fd = openOrRevalidateRuntimeCommandEvidenceLog(target)
    if (enforceWindowsAcl) {
      target.windowsAcl!.fileSddl = await requestRuntimeCommandEvidenceWindowsAcl({
        absolutePath: target.absolutePath,
        kind: 'file',
        action: 'harden',
      })
      revalidateOpenedEvidenceTarget(target, fd)
    } else {
      revalidateOpenedEvidenceTarget(target, fd)
    }
    target.authorityPrepared = true
    return target
  } catch (error) {
    if (target.fd !== undefined) {
      try {
        fs.closeSync(target.fd)
      } catch {
        // Preserve the authority failure that prevented target dispatch.
      }
      delete target.fd
    }
    throw error
  }
}

export function writeRuntimeCommandEvidenceText(
  target: RuntimeCommandEvidenceLogTarget,
  text: string,
): void {
  if (!text) return
  appendRuntimeCommandEvidence(target, Buffer.from(text, 'utf8'))
}

export function writeRuntimeCommandEvidenceBytes(
  target: RuntimeCommandEvidenceLogTarget,
  bytes: Buffer,
): void {
  if (bytes.byteLength === 0) return
  appendRuntimeCommandEvidence(target, bytes)
}

/**
 * Enqueues one owned chunk and resolves once the worker queue drains below its
 * low-water mark. Stream owners must pause their source while awaiting this
 * promise; this provides bounded memory without turning normal fast output
 * into a synthetic output-limit failure.
 */
export function writeRuntimeCommandEvidenceBytesWithBackpressure(
  target: RuntimeCommandEvidenceLogTarget,
  bytes: Buffer,
): Promise<void> {
  if (bytes.byteLength === 0) return Promise.resolve()
  appendRuntimeCommandEvidence(target, bytes)
  return waitForRuntimeCommandEvidenceDrain(target)
}

export function waitForRuntimeCommandEvidenceDrain(
  target: RuntimeCommandEvidenceLogTarget,
): Promise<void> {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  const waitForWriterDrain = writer.pendingBytes > RUNTIME_COMMAND_EVIDENCE_DRAIN_HIGH_WATER_BYTES
  const waitForGlobalDrain = globalPendingEvidenceBytes
    > RUNTIME_COMMAND_EVIDENCE_GLOBAL_DRAIN_HIGH_WATER_BYTES
  if (!waitForWriterDrain && !waitForGlobalDrain) {
    return Promise.resolve()
  }
  dispatchRuntimeCommandEvidenceBatch(writer)
  return new Promise<void>((resolve, reject) => {
    const waiter = {
      writer,
      waitForWriterDrain,
      waitForGlobalDrain,
      resolve,
      reject,
    }
    writer.drainWaiters.add(waiter)
    globalEvidenceDrainWaiters.add(waiter)
    if (writer.failure) {
      writer.drainWaiters.delete(waiter)
      globalEvidenceDrainWaiters.delete(waiter)
      reject(writer.failure)
      return
    }
    resolveRuntimeCommandEvidenceDrainWaiters(writer)
  })
}

/**
 * Cheap Host-side flow-control probe for stream owners. A true result means
 * the owner must pause every producer feeding this evidence sink and await
 * waitForRuntimeCommandEvidenceDrain() before resuming them. This is separate
 * from the much larger emergency queue ceiling: normal output must be slowed,
 * not reclassified as runaway output merely because storage is briefly behind.
 */
export function runtimeCommandEvidenceBackpressureRequired(
  target: RuntimeCommandEvidenceLogTarget,
): boolean {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  return writer.pendingBytes > RUNTIME_COMMAND_EVIDENCE_DRAIN_HIGH_WATER_BYTES
    || globalPendingEvidenceBytes > RUNTIME_COMMAND_EVIDENCE_GLOBAL_DRAIN_HIGH_WATER_BYTES
}

export function runtimeCommandEvidenceLogSize(target: RuntimeCommandEvidenceLogTarget): number {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  return writer.logicalSize
}

export async function syncRuntimeCommandEvidenceLog(target: RuntimeCommandEvidenceLogTarget): Promise<void> {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  dispatchRuntimeCommandEvidenceBatch(writer)
  const operation = await waitForRuntimeCommandEvidenceWorker(writer, 'barrier')
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  const fd = requireRuntimeCommandEvidenceDescriptor(target)
  try {
    revalidateOpenedEvidenceTarget(target, fd)
    await verifyRuntimeCommandEvidenceAuthority(target, fd)
    writer.durableSize = Math.max(writer.durableSize, operation.durableSizeWatermark)
  } catch (error) {
    const failure = asError(error)
    markRuntimeCommandEvidenceWriterFailure(writer, failure)
    throw failure
  }
}

export async function closeRuntimeCommandEvidenceLog(
  target: RuntimeCommandEvidenceLogTarget,
): Promise<void> {
  const writer = target.writer
  if (!writer) {
    if (target.fd === undefined) return
    try {
      fs.closeSync(target.fd)
    } finally {
      delete target.fd
    }
    return
  }
  if (writer.closePromise) return writer.closePromise
  if (writer.closed) return
  if (writer.flushScheduled) {
    clearImmediate(writer.flushScheduled)
    delete writer.flushScheduled
  }
  if (!writer.failure) {
    try {
      dispatchRuntimeCommandEvidenceBatch(writer)
    } catch {
      // The sticky failure below still drives an ordered worker shutdown.
    }
  }
  writer.closed = true
  writer.closePromise = (async () => {
    let shutdownConfirmed = false
    try {
      shutdownConfirmed = (await waitForRuntimeCommandEvidenceWorker(writer, 'shutdown', true)).confirmed
    } finally {
      clearRuntimeCommandEvidencePendingBytes(writer)
      const fd = target.fd
      delete target.fd
      writer.failureListeners.clear()
      if (shutdownConfirmed) {
        writer.worker.removeAllListeners()
        if (fd !== undefined) {
          try {
            revalidateOpenedEvidenceTarget(target, fd)
          } finally {
            fs.closeSync(fd)
          }
        }
      } else {
        // A non-responsive worker may still be inside a descriptor operation.
        // Close only after terminate() confirms that no worker code can touch it.
        void writer.worker.terminate().finally(() => {
          if (fd === undefined) return
          try {
            fs.closeSync(fd)
          } catch {
            // The descriptor is already outside the live task authority.
          }
        })
      }
    }
  })()
  return writer.closePromise
}

/**
 * Registers the live execution owner for asynchronous evidence authority loss.
 * The callback is Host-only and must revoke/terminate the corresponding target.
 */
export function subscribeRuntimeCommandEvidenceLogFailure(
  target: RuntimeCommandEvidenceLogTarget,
  listener: RuntimeCommandEvidenceFailureListener,
): () => void {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  writer.failureListeners.add(listener)
  if (writer.failure) {
    queueMicrotask(() => {
      if (writer.failure && writer.failureListeners.has(listener)) listener(writer.failure)
    })
  }
  return () => {
    writer.failureListeners.delete(listener)
  }
}

export type RuntimeCommandScopedEvidenceStream = 'stdout' | 'stderr'

export type RuntimeCommandScopedEvidenceSecretHandling =
  | { mode: 'secret-incapable' }
  | {
      mode: 'redacted'
      redact: (stream: RuntimeCommandScopedEvidenceStream, chunk: Buffer) => Buffer
      flush: () => Buffer
      dispose?: () => void
    }

export interface RuntimeCommandScopedEvidenceSink {
  readonly evidenceRef: string
  readonly signal: AbortSignal
  /** Caller must pause the source while this promise is pending. */
  onOutputChunk: (stream: RuntimeCommandScopedEvidenceStream, chunk: Buffer) => Promise<void>
  /** Content-free terminal metadata plus a durable worker/fsync barrier. */
  prepareTerminal: (input: { status: string; reasonCode?: string }) => Promise<void>
  close: () => Promise<void>
}

/**
 * Host-owned evidence sink for Command runners that do not have the richer
 * runtime task controller. Header/terminal records intentionally contain no
 * Provider command, argv, cwd, environment, message, or secret value.
 */
export async function createRuntimeCommandScopedEvidenceSink(input: {
  commandId: string
  runnerKind: string
  signal?: AbortSignal
  secretHandling: RuntimeCommandScopedEvidenceSecretHandling
  onFailure?: (error: Error) => void
}): Promise<RuntimeCommandScopedEvidenceSink> {
  const target = await prepareRuntimeCommandEvidenceLogTarget(input.commandId)
  const evidenceAbort = new AbortController()
  let closed = false
  let terminalPrepared = false
  let failureObserved = false
  const fail = (error: Error) => {
    if (failureObserved) return
    failureObserved = true
    evidenceAbort.abort(error)
    try {
      input.onFailure?.(error)
    } catch {
      // The sticky evidence failure and AbortSignal remain authoritative.
    }
  }
  const forwardExternalAbort = () => evidenceAbort.abort(input.signal?.reason)
  if (input.signal?.aborted) {
    forwardExternalAbort()
  } else {
    input.signal?.addEventListener('abort', forwardExternalAbort, { once: true })
  }
  let disposeFailureListener: () => void = () => undefined
  try {
    disposeFailureListener = subscribeRuntimeCommandEvidenceLogFailure(target, fail)
    writeRuntimeCommandEvidenceText(target, `${JSON.stringify({
      schemaVersion: 1,
      event: 'started',
      runnerKind: input.runnerKind,
    })}\n`)
    await syncRuntimeCommandEvidenceLog(target)
  } catch (error) {
    const failure = asError(error)
    fail(failure)
    disposeFailureListener()
    input.signal?.removeEventListener('abort', forwardExternalAbort)
    try {
      await closeRuntimeCommandEvidenceLog(target)
    } catch {
      // Preserve the original initialization failure.
    }
    input.secretHandling.mode === 'redacted' && input.secretHandling.dispose?.()
    throw failure
  }

  return {
    evidenceRef: target.reference,
    signal: evidenceAbort.signal,
    async onOutputChunk(stream, chunk) {
      if (closed) throw new Error('Runtime command scoped evidence sink is closed.')
      try {
        const output = input.secretHandling.mode === 'redacted'
          ? input.secretHandling.redact(stream, Buffer.from(chunk))
          : chunk
        await writeRuntimeCommandEvidenceBytesWithBackpressure(target, output)
      } catch (error) {
        const failure = asError(error)
        fail(failure)
        throw failure
      }
    },
    async prepareTerminal(terminal) {
      if (closed) throw new Error('Runtime command scoped evidence sink is closed.')
      if (terminalPrepared) return
      try {
        if (input.secretHandling.mode === 'redacted') {
          writeRuntimeCommandEvidenceBytes(target, input.secretHandling.flush())
        }
        writeRuntimeCommandEvidenceText(target, `\n${JSON.stringify({
          schemaVersion: 1,
          event: 'terminal',
          runnerKind: input.runnerKind,
          status: terminal.status,
          ...(terminal.reasonCode ? { reasonCode: terminal.reasonCode } : {}),
        })}\n`)
        await syncRuntimeCommandEvidenceLog(target)
        terminalPrepared = true
      } catch (error) {
        const failure = asError(error)
        fail(failure)
        throw failure
      }
    },
    async close() {
      if (closed) return
      closed = true
      disposeFailureListener()
      input.signal?.removeEventListener('abort', forwardExternalAbort)
      try {
        await closeRuntimeCommandEvidenceLog(target)
      } finally {
        input.secretHandling.mode === 'redacted' && input.secretHandling.dispose?.()
      }
    },
  }
}

/** Test seam: production callers must never choose a Provider/workspace path. */
export function setRuntimeCommandEvidenceRootForTests(root?: string): void {
  testRootOverride = root ? path.resolve(root) : undefined
}

/** Test seam for proving that the Electron event loop remains live during a worker barrier. */
export function setRuntimeCommandEvidenceBarrierDelayForTests(delayMs = 0): void {
  testEvidenceBarrierDelayMs = Math.max(0, Math.min(2_000, Math.trunc(delayMs)))
}

/** Test seam for asserting durable worker-barrier ordering without spying on Main fsync. */
export function setRuntimeCommandEvidenceBarrierObserverForTests(
  observer?: (operation: 'barrier' | 'shutdown') => void,
): void {
  testEvidenceBarrierObserver = observer
}

function consumeRuntimeCommandEvidenceBarrierDelayForTests(): number {
  const delayMs = testEvidenceBarrierDelayMs
  testEvidenceBarrierDelayMs = 0
  return delayMs
}

/** Host-only test/audit helper; this absolute path is never renderer-facing. */
export function resolveRuntimeCommandEvidenceLogPathForTests(taskId: string): string {
  assertRuntimeCommandEvidenceTaskId(taskId)
  return path.join(resolveRuntimeCommandEvidenceRoot(), `${taskId}.log`)
}

/** Windows-only security test seam; production callers use the automatic root/file path. */
export function hardenRuntimeCommandEvidenceWindowsAclForTests(
  absolutePath: string,
  kind: 'directory' | 'file',
): Promise<string> {
  return requestRuntimeCommandEvidenceWindowsAcl({
    absolutePath: path.resolve(absolutePath),
    kind,
    action: 'harden',
  })
}

/** Windows-only security test seam that must fail on any extra/inherited ACE. */
export function verifyRuntimeCommandEvidenceWindowsAclForTests(
  absolutePath: string,
  kind: 'directory' | 'file',
  expectedSddl: string,
): Promise<string> {
  return requestRuntimeCommandEvidenceWindowsAcl({
    absolutePath: path.resolve(absolutePath),
    kind,
    action: 'verify',
  }).then((actual) => {
    if (actual !== expectedSddl) {
      throw new Error('Runtime command evidence Windows ACL proof changed.')
    }
    return actual
  })
}

const RUNTIME_COMMAND_EVIDENCE_WORKER_SOURCE = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { parentPort, workerData } = require('node:worker_threads')

let failedMessage

function normalizePath(value) {
  const normalized = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function sameIdentity(stat, expected) {
  return stat.isFile()
    && !stat.isSymbolicLink()
    && stat.nlink === 1
    && String(stat.dev) === expected.device
    && String(stat.ino) === expected.inode
    && stat.birthtimeMs === expected.birthtimeMs
}

function validateAuthority() {
  const rootStat = fs.lstatSync(workerData.rootPath)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Runtime command evidence root is not a stable directory.')
  }
  const canonicalRoot = fs.realpathSync.native(workerData.rootPath)
  if (normalizePath(canonicalRoot) !== normalizePath(workerData.rootPath)
    || String(rootStat.dev) !== workerData.rootIdentity.device
    || String(rootStat.ino) !== workerData.rootIdentity.inode
    || rootStat.birthtimeMs !== workerData.rootIdentity.birthtimeMs) {
    throw new Error('Runtime command evidence root identity changed.')
  }
  if (normalizePath(path.dirname(workerData.absolutePath)) !== normalizePath(workerData.rootPath)) {
    throw new Error('Runtime command evidence path escaped its Host root.')
  }
  const pathStat = fs.lstatSync(workerData.absolutePath)
  const descriptorStat = fs.fstatSync(workerData.fd)
  if (!sameIdentity(pathStat, workerData.identity)
    || !sameIdentity(descriptorStat, workerData.identity)) {
    throw new Error('Runtime command evidence pathname no longer identifies the open descriptor.')
  }
}

function fail(error) {
  if (failedMessage) return
  failedMessage = error instanceof Error ? error.message : String(error)
  parentPort.postMessage({ type: 'failed', message: failedMessage })
}

let operationQueue = Promise.resolve()
let nextBarrierDelayMs = workerData.initialBarrierDelayMs || 0

async function handleMessage(message) {
  if (!message || typeof message !== 'object') return
  if (message.type === 'append') {
    if (failedMessage) return
    try {
      validateAuthority()
      const bytes = Buffer.from(message.bytes)
      let offset = 0
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(workerData.fd, bytes, offset, bytes.byteLength - offset, null)
        if (written <= 0) throw new Error('Runtime command evidence append made no progress.')
        offset += written
      }
      validateAuthority()
      parentPort.postMessage({
        type: 'ack',
        batchId: message.batchId,
        bytes: bytes.byteLength,
      })
    } catch (error) {
      fail(error)
    }
    return
  }
  if (message.type === 'barrier') {
    if (nextBarrierDelayMs > 0) {
      const delayMs = nextBarrierDelayMs
      nextBarrierDelayMs = 0
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
    if (!failedMessage) {
      validateAuthority()
      fs.fsyncSync(workerData.fd)
      validateAuthority()
    }
    parentPort.postMessage({
      type: 'operation',
      operationId: message.operationId,
      ok: !failedMessage,
      ...(failedMessage ? { message: failedMessage } : {}),
    })
    return
  }
  if (message.type === 'shutdown') {
    if (!failedMessage) {
      validateAuthority()
      fs.fsyncSync(workerData.fd)
      validateAuthority()
    }
    parentPort.postMessage({
      type: 'operation',
      operationId: message.operationId,
      ok: !failedMessage,
      ...(failedMessage ? { message: failedMessage } : {}),
    })
    parentPort.close()
  }
}

parentPort.on('message', (message) => {
  operationQueue = operationQueue.then(() => handleMessage(message)).catch((error) => {
    fail(error)
    if (message && (message.type === 'barrier' || message.type === 'shutdown')) {
      parentPort.postMessage({
        type: 'operation',
        operationId: message.operationId,
        ok: false,
        message: failedMessage,
      })
    }
  })
})
`

function appendRuntimeCommandEvidence(
  target: RuntimeCommandEvidenceLogTarget,
  bytes: Buffer,
): void {
  const writer = ensureRuntimeCommandEvidenceWriter(target)
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  if (
    writer.pendingBytes + bytes.byteLength > RUNTIME_COMMAND_EVIDENCE_MAX_PENDING_BYTES
    || globalPendingEvidenceBytes + bytes.byteLength > RUNTIME_COMMAND_EVIDENCE_GLOBAL_MAX_PENDING_BYTES
  ) {
    const error = new Error('Runtime command evidence append queue exceeded its Host backpressure limit.')
    markRuntimeCommandEvidenceWriterFailure(writer, error)
    throw error
  }

  // Copy before returning to the caller. Provider/native buffers and secret
  // material have independent lifetimes and may be reused or zeroed promptly.
  const owned = Buffer.from(bytes)
  writer.staged.push(owned)
  writer.stagedBytes += owned.byteLength
  writer.pendingBytes += owned.byteLength
  globalPendingEvidenceBytes += owned.byteLength
  writer.logicalSize += owned.byteLength
  if (writer.stagedBytes >= RUNTIME_COMMAND_EVIDENCE_BATCH_BYTES) {
    dispatchRuntimeCommandEvidenceBatch(writer)
  } else if (!writer.flushScheduled) {
    writer.flushScheduled = setImmediate(() => {
      delete writer.flushScheduled
      try {
        dispatchRuntimeCommandEvidenceBatch(writer)
      } catch (error) {
        markRuntimeCommandEvidenceWriterFailure(writer, asError(error))
      }
    })
    writer.flushScheduled.unref?.()
  }
}

function ensureRuntimeCommandEvidenceWriter(
  target: RuntimeCommandEvidenceLogTarget,
): RuntimeCommandEvidenceWriter {
  if (target.writer) {
    if (target.writer.closed) {
      throw new Error('Runtime command evidence writer is closed.')
    }
    return target.writer
  }
  if (!target.authorityPrepared) {
    throw new Error('Runtime command evidence authority was not prepared before use.')
  }
  const fd = openOrRevalidateRuntimeCommandEvidenceLog(target)
  const initialSize = fs.fstatSync(fd).size
  const writer: RuntimeCommandEvidenceWriter = {
    worker: undefined as unknown as Worker,
    staged: [],
    stagedBytes: 0,
    pendingBytes: 0,
    pendingBatches: new Map(),
    nextBatchId: 1,
    nextOperationId: 1,
    pendingOperations: new Map(),
    logicalSize: initialSize,
    durableSize: initialSize,
    closed: false,
    failureListeners: new Set(),
    drainWaiters: new Set(),
  }
  const worker = new Worker(RUNTIME_COMMAND_EVIDENCE_WORKER_SOURCE, {
    eval: true,
    workerData: {
      fd,
      rootPath: target.rootPath,
      rootIdentity: target.rootIdentity,
      absolutePath: target.absolutePath,
      identity: target.identity,
      initialBarrierDelayMs: consumeRuntimeCommandEvidenceBarrierDelayForTests(),
    },
  })
  writer.worker = worker
  target.writer = writer
  worker.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return
    const record = message as Record<string, unknown>
    if (record.type === 'ack') {
      const batchId = typeof record.batchId === 'number' ? record.batchId : undefined
      if (batchId === undefined) return
      const pending = writer.pendingBatches.get(batchId)
      if (pending === undefined) return
      writer.pendingBatches.delete(batchId)
      releaseRuntimeCommandEvidencePendingBytes(writer, pending)
      return
    }
    if (record.type === 'failed') {
      markRuntimeCommandEvidenceWriterFailure(
        writer,
        new Error(typeof record.message === 'string'
          ? record.message
          : 'Runtime command evidence worker lost its write authority.'),
      )
      return
    }
    if (record.type === 'operation') {
      const operationId = typeof record.operationId === 'number' ? record.operationId : undefined
      if (operationId === undefined) return
      const pending = writer.pendingOperations.get(operationId)
      if (!pending) return
      writer.pendingOperations.delete(operationId)
      clearTimeout(pending.timeout)
      if (record.ok === true) {
        testEvidenceBarrierObserver?.(pending.operation)
        releaseRuntimeCommandEvidenceBatchesThrough(writer, pending.batchWatermark)
        pending.resolve({
          confirmed: true,
          durableSizeWatermark: pending.durableSizeWatermark,
        })
      } else {
        const error = new Error(typeof record.message === 'string'
          ? record.message
          : `Runtime command evidence ${pending.operation} failed in the Host writer.`)
        markRuntimeCommandEvidenceWriterFailure(writer, error)
        pending.reject(error)
      }
    }
  })
  worker.on('error', (error) => {
    markRuntimeCommandEvidenceWriterFailure(writer, error)
  })
  worker.on('exit', (code) => {
    if (writer.closed) return
    markRuntimeCommandEvidenceWriterFailure(
      writer,
      new Error(`Runtime command evidence worker exited before close (${code}).`),
    )
  })
  worker.unref()
  return writer
}

function dispatchRuntimeCommandEvidenceBatch(writer: RuntimeCommandEvidenceWriter): void {
  if (writer.flushScheduled) {
    clearImmediate(writer.flushScheduled)
    delete writer.flushScheduled
  }
  if (writer.stagedBytes === 0) return
  assertRuntimeCommandEvidenceWriterHealthy(writer)
  if (writer.closed) throw new Error('Runtime command evidence writer is closed.')
  const bytes = writer.staged.length === 1
    ? writer.staged[0]!
    : Buffer.concat(writer.staged, writer.stagedBytes)
  writer.staged = []
  writer.stagedBytes = 0
  const batchId = writer.nextBatchId++
  writer.pendingBatches.set(batchId, bytes.byteLength)
  try {
    writer.worker.postMessage({ type: 'append', batchId, bytes })
  } catch (error) {
    writer.pendingBatches.delete(batchId)
    markRuntimeCommandEvidenceWriterFailure(writer, asError(error))
    throw error
  }
}

function waitForRuntimeCommandEvidenceWorker(
  writer: RuntimeCommandEvidenceWriter,
  operation: 'barrier' | 'shutdown',
  allowFailed = false,
): Promise<RuntimeCommandEvidenceWorkerOperationResult> {
  if (!allowFailed) assertRuntimeCommandEvidenceWriterHealthy(writer)
  const operationId = writer.nextOperationId++
  const batchWatermark = writer.nextBatchId - 1
  const durableSizeWatermark = writer.logicalSize
  const awaited = new Promise<RuntimeCommandEvidenceWorkerOperationResult>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const pending = writer.pendingOperations.get(operationId)
      if (!pending) return
      writer.pendingOperations.delete(operationId)
      const error = new Error(`Runtime command evidence ${operation} timed out.`)
      markRuntimeCommandEvidenceWriterFailure(writer, error)
      pending.reject(error)
    }, RUNTIME_COMMAND_EVIDENCE_BARRIER_TIMEOUT_MS)
    timeout.unref?.()
    writer.pendingOperations.set(operationId, {
      operation,
      batchWatermark,
      durableSizeWatermark,
      resolve,
      reject,
      timeout,
    })
    try {
      writer.worker.postMessage({ type: operation, operationId })
    } catch (error) {
      clearTimeout(timeout)
      writer.pendingOperations.delete(operationId)
      const failure = asError(error)
      markRuntimeCommandEvidenceWriterFailure(writer, failure)
      reject(failure)
    }
  })
  return allowFailed
    ? awaited.catch(() => ({ confirmed: false, durableSizeWatermark: writer.durableSize }))
    : awaited
}

function markRuntimeCommandEvidenceWriterFailure(
  writer: RuntimeCommandEvidenceWriter,
  error: Error,
): void {
  if (writer.failure) return
  writer.failure = error
  for (const pending of writer.pendingOperations.values()) {
    clearTimeout(pending.timeout)
    pending.reject(error)
  }
  writer.pendingOperations.clear()
  for (const waiter of writer.drainWaiters) {
    globalEvidenceDrainWaiters.delete(waiter)
    waiter.reject(error)
  }
  writer.drainWaiters.clear()
  for (const listener of writer.failureListeners) {
    try {
      listener(error)
    } catch {
      // The failure remains sticky even if an advisory owner callback fails.
    }
  }
}

function assertRuntimeCommandEvidenceWriterHealthy(
  writer: RuntimeCommandEvidenceWriter,
): void {
  if (writer.failure) throw writer.failure
  if (writer.closed) throw new Error('Runtime command evidence writer is closed.')
}

function releaseRuntimeCommandEvidencePendingBytes(
  writer: RuntimeCommandEvidenceWriter,
  bytes: number,
): void {
  const released = Math.min(writer.pendingBytes, Math.max(0, bytes))
  writer.pendingBytes -= released
  globalPendingEvidenceBytes = Math.max(0, globalPendingEvidenceBytes - released)
  resolveRuntimeCommandEvidenceDrainWaiters(writer)
}

function resolveRuntimeCommandEvidenceDrainWaiters(writer: RuntimeCommandEvidenceWriter): void {
  if (writer.failure) return
  for (const waiter of globalEvidenceDrainWaiters) {
    if (waiter.writer.failure) {
      waiter.writer.drainWaiters.delete(waiter)
      globalEvidenceDrainWaiters.delete(waiter)
      waiter.reject(waiter.writer.failure)
      continue
    }
    const writerDrained = !waiter.waitForWriterDrain
      || waiter.writer.pendingBytes <= RUNTIME_COMMAND_EVIDENCE_DRAIN_LOW_WATER_BYTES
    const globalDrained = !waiter.waitForGlobalDrain
      || globalPendingEvidenceBytes <= RUNTIME_COMMAND_EVIDENCE_GLOBAL_DRAIN_LOW_WATER_BYTES
    if (!writerDrained || !globalDrained) continue
    waiter.writer.drainWaiters.delete(waiter)
    globalEvidenceDrainWaiters.delete(waiter)
    waiter.resolve()
  }
}

function clearRuntimeCommandEvidencePendingBytes(writer: RuntimeCommandEvidenceWriter): void {
  releaseRuntimeCommandEvidencePendingBytes(writer, writer.pendingBytes)
  writer.pendingBatches.clear()
  writer.staged = []
  writer.stagedBytes = 0
}

function releaseRuntimeCommandEvidenceBatchesThrough(
  writer: RuntimeCommandEvidenceWriter,
  batchWatermark: number,
): void {
  let releasedBytes = 0
  for (const [batchId, bytes] of writer.pendingBatches) {
    if (batchId > batchWatermark) continue
    writer.pendingBatches.delete(batchId)
    releasedBytes += bytes
  }
  releaseRuntimeCommandEvidencePendingBytes(writer, releasedBytes)
}

function requireRuntimeCommandEvidenceDescriptor(
  target: RuntimeCommandEvidenceLogTarget,
): number {
  if (target.fd === undefined) {
    throw new Error('Runtime command evidence descriptor is unavailable.')
  }
  return target.fd
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function openOrRevalidateRuntimeCommandEvidenceLog(
  target: RuntimeCommandEvidenceLogTarget,
): number {
  revalidateEvidenceRoot(target.rootPath, target.rootIdentity)
  if (target.fd !== undefined) {
    revalidateOpenedEvidenceTarget(target, target.fd)
    return target.fd
  }

  const existed = target.identity.linkCount > 0
  const current = readRegularFileIdentity(target.absolutePath)
  if (existed ? !current || !sameIdentity(current, target.identity) : current !== null) {
    throw new Error('Runtime command evidence path identity changed before open.')
  }
  const fd = fs.openSync(target.absolutePath, existed ? 'a' : 'ax', 0o600)
  try {
    const opened = readRegularFileIdentity(target.absolutePath)
    if (!opened || !descriptorMatchesIdentity(fd, opened)) {
      throw new Error('Runtime command evidence path changed after open.')
    }
    target.identity = opened
    target.fd = fd
    if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM !== 'win32') {
      fs.fchmodSync(fd, 0o600)
      assertPrivatePosixMode(fs.fstatSync(fd).mode, 0o600, 'file')
    }
    revalidateOpenedEvidenceTarget(target, fd)
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function revalidateOpenedEvidenceTarget(
  target: RuntimeCommandEvidenceLogTarget,
  fd: number,
): void {
  if (!samePath(path.dirname(target.absolutePath), target.rootPath)) {
    throw new Error('Runtime command evidence path escaped its Host root.')
  }
  revalidateEvidenceRoot(target.rootPath, target.rootIdentity)
  const pathnameIdentity = readRegularFileIdentity(target.absolutePath)
  if (
    !pathnameIdentity
    || !sameIdentity(pathnameIdentity, target.identity)
    || !descriptorMatchesIdentity(fd, target.identity)
  ) {
    throw new Error('Runtime command evidence pathname no longer identifies the open descriptor.')
  }
  revalidateEvidenceRoot(target.rootPath, target.rootIdentity)
}

function ensurePrivateEvidenceRoot(requestedRoot: string, input: {
  trustedAncestor?: string
} = {}): string {
  const normalized = path.resolve(requestedRoot)
  const filesystemRoot = path.parse(normalized).root
  if (samePath(normalized, filesystemRoot)) {
    throw new Error('Runtime command evidence root cannot be a filesystem root.')
  }
  fs.mkdirSync(normalized, { recursive: true, mode: 0o700 })
  const canonical = fs.realpathSync.native(normalized)
  if (!samePath(canonical, normalized)) {
    throw new Error('Runtime command evidence root cannot be an aliased path.')
  }
  if (input.trustedAncestor) {
    assertStableCanonicalEvidenceAncestry(input.trustedAncestor, canonical)
  }
  revalidateEvidenceRoot(canonical)
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM !== 'win32') {
    fs.chmodSync(canonical, 0o700)
    assertPrivatePosixMode(fs.lstatSync(canonical).mode, 0o700, 'directory')
  }
  return canonical
}

function revalidateEvidenceRoot(
  rootPath: string,
  expectedIdentity?: RuntimeCommandEvidenceRootIdentity,
): void {
  const stat = fs.lstatSync(rootPath)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Runtime command evidence root is not a stable directory.')
  }
  const canonical = fs.realpathSync.native(rootPath)
  if (!samePath(canonical, rootPath)) {
    throw new Error('Runtime command evidence root identity changed.')
  }
  if (expectedIdentity) {
    const current = readDirectoryIdentity(rootPath)
    if (!current || !sameRootIdentity(current, expectedIdentity)) {
      throw new Error('Runtime command evidence root directory was replaced.')
    }
  }
}

function readDirectoryIdentity(absolutePath: string): RuntimeCommandEvidenceRootIdentity | null {
  try {
    const stat = fs.lstatSync(absolutePath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    return {
      device: String(stat.dev),
      inode: String(stat.ino),
      birthtimeMs: stat.birthtimeMs,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function readRegularFileIdentity(absolutePath: string): RuntimeCommandEvidenceLogIdentity | null {
  try {
    const stat = fs.lstatSync(absolutePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null
    return {
      device: String(stat.dev),
      inode: String(stat.ino),
      birthtimeMs: stat.birthtimeMs,
      linkCount: stat.nlink,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function descriptorMatchesIdentity(fd: number, identity: RuntimeCommandEvidenceLogIdentity): boolean {
  const stat = fs.fstatSync(fd)
  return stat.isFile()
    && stat.nlink === 1
    && String(stat.dev) === identity.device
    && String(stat.ino) === identity.inode
    && stat.birthtimeMs === identity.birthtimeMs
}

function sameIdentity(
  left: RuntimeCommandEvidenceLogIdentity,
  right: RuntimeCommandEvidenceLogIdentity,
): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
}

function sameRootIdentity(
  left: RuntimeCommandEvidenceRootIdentity,
  right: RuntimeCommandEvidenceRootIdentity,
): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
}

function captureRuntimeCommandHostPrivatePathIdentity(
  absolutePath: string,
  kind: 'directory' | 'file',
): RuntimeCommandHostPrivatePathProof['identity'] | undefined {
  try {
    const normalized = path.resolve(absolutePath)
    const canonical = fs.realpathSync.native(normalized)
    if (!samePath(normalized, canonical)) return undefined
    const stat = fs.lstatSync(normalized)
    if (stat.isSymbolicLink()) return undefined
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) return undefined
    if (kind === 'file' && stat.nlink !== 1) return undefined
    if (stat.dev <= 0 || stat.ino <= 0 || stat.nlink <= 0) return undefined
    return {
      device: String(stat.dev),
      inode: String(stat.ino),
      birthtimeMs: stat.birthtimeMs,
      linkCount: stat.nlink,
    }
  } catch {
    return undefined
  }
}

function sameRuntimeCommandHostPrivatePathIdentity(
  left: RuntimeCommandHostPrivatePathProof['identity'],
  right: RuntimeCommandHostPrivatePathProof['identity'],
): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
}

async function ensureProductionEvidenceRootWindowsAcl(
  rootPath: string,
  identity: RuntimeCommandEvidenceRootIdentity,
): Promise<string> {
  revalidateEvidenceRoot(rootPath, identity)
  const cacheKey = normalizeComparablePath(rootPath)
  const cached = productionEvidenceRootAclProofs.get(cacheKey)
  if (cached && !sameRootIdentity(cached.identity, identity)) {
    throw new Error('Runtime command evidence root was replaced after ACL initialization.')
  }
  const sddl = await requestRuntimeCommandEvidenceWindowsAcl({
    absolutePath: rootPath,
    kind: 'directory',
    action: cached ? 'verify' : 'harden',
  })
  revalidateEvidenceRoot(rootPath, identity)
  if (cached && sddl !== cached.sddl) {
    throw new Error('Runtime command evidence root ACL authority changed.')
  }
  if (!cached) productionEvidenceRootAclProofs.set(cacheKey, { identity, sddl })
  return sddl
}

async function verifyRuntimeCommandEvidenceAuthority(
  target: RuntimeCommandEvidenceLogTarget,
  fd = requireRuntimeCommandEvidenceDescriptor(target),
): Promise<void> {
  revalidateOpenedEvidenceTarget(target, fd)
  if (!target.windowsAcl?.fileSddl) return
  const [rootSddl, fileSddl] = await Promise.all([
    requestRuntimeCommandEvidenceWindowsAcl({
      absolutePath: target.rootPath,
      kind: 'directory',
      action: 'verify',
    }),
    requestRuntimeCommandEvidenceWindowsAcl({
      absolutePath: target.absolutePath,
      kind: 'file',
      action: 'verify',
    }),
  ])
  revalidateOpenedEvidenceTarget(target, fd)
  if (rootSddl !== target.windowsAcl.rootSddl || fileSddl !== target.windowsAcl.fileSddl) {
    throw new Error('Runtime command evidence ACL authority changed.')
  }
}

type RuntimeCommandEvidenceAclRequest =
  | {
      type?: 'acl'
      absolutePath: string
      kind: 'directory' | 'file'
      action: 'initialize-directory' | 'harden' | 'verify'
    }
  | {
      type: 'delay'
      delayMs: number
    }

function requestRuntimeCommandEvidenceWindowsAcl(
  input: Extract<RuntimeCommandEvidenceAclRequest, { absolutePath: string }>,
): Promise<string> {
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM !== 'win32') {
    return Promise.reject(new Error('Windows evidence ACL proof is unavailable on this platform.'))
  }
  return requestRuntimeCommandEvidenceAclWorker({ ...input, type: 'acl' })
}

function requestRuntimeCommandEvidenceAclWorker(
  request: RuntimeCommandEvidenceAclRequest,
): Promise<string> {
  const state = ensureRuntimeCommandEvidenceAclWorker()
  if (state.failure) return Promise.reject(state.failure)
  const requestId = state.nextRequestId++
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const pending = state.pending.get(requestId)
      if (!pending) return
      state.pending.delete(requestId)
      const error = new Error('Runtime command evidence ACL worker request timed out.')
      pending.reject(error)
      failRuntimeCommandEvidenceAclWorker(state, error)
    }, RUNTIME_COMMAND_EVIDENCE_ACL_REQUEST_TIMEOUT_MS)
    timeout.unref?.()
    state.pending.set(requestId, { resolve, reject, timeout })
    try {
      state.worker.postMessage({ requestId, ...request })
    } catch (error) {
      clearTimeout(timeout)
      state.pending.delete(requestId)
      const failure = asError(error)
      reject(failure)
      failRuntimeCommandEvidenceAclWorker(state, failure)
    }
  })
}

function ensureRuntimeCommandEvidenceAclWorker(): RuntimeCommandEvidenceAclWorkerState {
  if (evidenceAclWorkerState && !evidenceAclWorkerState.failure) return evidenceAclWorkerState
  const systemRoot = resolveRuntimeCommandEvidenceCanonicalWindowsRoot(process.env)
  const worker = new Worker(RUNTIME_COMMAND_EVIDENCE_ACL_WORKER_SOURCE, {
    eval: true,
    workerData: { systemRoot: path.win32.normalize(systemRoot) },
  })
  const state: RuntimeCommandEvidenceAclWorkerState = {
    worker,
    nextRequestId: 1,
    pending: new Map(),
  }
  evidenceAclWorkerState = state
  worker.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return
    const record = message as Record<string, unknown>
    const requestId = typeof record.requestId === 'number' ? record.requestId : undefined
    if (requestId === undefined) return
    const pending = state.pending.get(requestId)
    if (!pending) return
    state.pending.delete(requestId)
    clearTimeout(pending.timeout)
    if (record.ok === true && typeof record.sddl === 'string') {
      pending.resolve(record.sddl)
    } else {
      pending.reject(new Error(typeof record.message === 'string'
        ? record.message
        : 'Runtime command evidence ACL worker failed.'))
    }
  })
  worker.on('error', (error) => failRuntimeCommandEvidenceAclWorker(state, error))
  worker.on('exit', (code) => {
    if (!state.failure) {
      failRuntimeCommandEvidenceAclWorker(
        state,
        new Error(`Runtime command evidence ACL worker exited unexpectedly (${code}).`),
      )
    }
  })
  worker.unref()
  return state
}

function resolveRuntimeCommandEvidenceCanonicalWindowsRoot(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const systemRoot = environment.SystemRoot?.trim()
  const windir = environment.WINDIR?.trim()
  if (!systemRoot || !windir) {
    throw new Error('Runtime command evidence trusted Windows root is unavailable.')
  }
  const normalizedSystemRoot = path.win32.normalize(systemRoot).replace(/[\\/]+$/g, '')
  const normalizedWindir = path.win32.normalize(windir).replace(/[\\/]+$/g, '')
  if (
    !/^[A-Za-z]:\\Windows$/i.test(normalizedSystemRoot)
    || normalizedSystemRoot.toLowerCase() !== normalizedWindir.toLowerCase()
  ) {
    throw new Error('Runtime command evidence trusted Windows root is invalid.')
  }
  const stat = fs.lstatSync(normalizedSystemRoot)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Runtime command evidence trusted Windows root is not a stable directory.')
  }
  const canonical = fs.realpathSync.native(normalizedSystemRoot)
  if (path.win32.normalize(canonical).toLowerCase() !== normalizedSystemRoot.toLowerCase()) {
    throw new Error('Runtime command evidence trusted Windows root is aliased.')
  }
  return canonical
}

/** Windows-only test seam for hostile SystemRoot/WINDIR fail-closed coverage. */
export function resolveRuntimeCommandEvidenceCanonicalWindowsRootForTests(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  return resolveRuntimeCommandEvidenceCanonicalWindowsRoot(environment)
}

function failRuntimeCommandEvidenceAclWorker(
  state: RuntimeCommandEvidenceAclWorkerState,
  error: Error,
): void {
  if (state.failure) return
  state.failure = error
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timeout)
    pending.reject(error)
  }
  state.pending.clear()
  if (evidenceAclWorkerState === state) evidenceAclWorkerState = undefined
  void state.worker.terminate()
}

/** Test-only proof that a bounded ACL-worker request does not block the Host event loop. */
export function exerciseRuntimeCommandEvidenceAclWorkerDelayForTests(delayMs: number): Promise<void> {
  return requestRuntimeCommandEvidenceAclWorker({
    type: 'delay',
    delayMs: Math.max(0, Math.min(2_000, Math.trunc(delayMs))),
  }).then(() => undefined)
}

const RUNTIME_COMMAND_EVIDENCE_ACL_WORKER_SOURCE = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawn } = require('node:child_process')
const { parentPort, workerData } = require('node:worker_threads')

let currentUserSidPromise

function normalize(value) {
  return path.win32.resolve(value).replace(/[\\/]+$/g, '').toLowerCase()
}

function samePath(left, right) {
  return normalize(left) === normalize(right)
}

function readRegularFileIdentity(absolutePath) {
  try {
    const stat = fs.lstatSync(absolutePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null
    return { device: String(stat.dev), inode: String(stat.ino), birthtimeMs: stat.birthtimeMs, linkCount: stat.nlink }
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

function descriptorMatchesIdentity(fd, identity) {
  const stat = fs.fstatSync(fd)
  return stat.isFile() && stat.nlink === 1 && String(stat.dev) === identity.device
    && String(stat.ino) === identity.inode && stat.birthtimeMs === identity.birthtimeMs
}

function sameIdentity(left, right) {
  return left.device === right.device && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs && left.linkCount === right.linkCount
}

function resolveTrustedWindowsSystemExecutable(name) {
  const normalizedSystemRoot = path.win32.normalize(workerData.systemRoot).replace(/[\\/]+$/g, '')
  if (!/^[A-Za-z]:\\Windows$/i.test(normalizedSystemRoot)) {
    throw new Error('Runtime command evidence trusted Windows root is unavailable.')
  }
  const systemRootStat = fs.lstatSync(normalizedSystemRoot)
  const canonicalSystemRoot = fs.realpathSync.native(normalizedSystemRoot)
  if (!systemRootStat.isDirectory() || systemRootStat.isSymbolicLink()
    || !samePath(canonicalSystemRoot, normalizedSystemRoot)) {
    throw new Error('Runtime command evidence trusted Windows root is aliased.')
  }
  const candidate = path.win32.join(canonicalSystemRoot, 'System32', name)
  const stat = fs.lstatSync(candidate)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Runtime command evidence Windows utility is not a trusted file.')
  }
  const canonical = fs.realpathSync.native(candidate)
  if (!samePath(canonical, candidate)) {
    throw new Error('Runtime command evidence Windows utility path is aliased.')
  }
  return canonical
}

function runTrustedWindowsUtility(executablePath, argv, failureMessage) {
  const system32 = path.win32.dirname(executablePath)
  const executableName = path.win32.basename(executablePath).toLowerCase()
  if (!path.win32.isAbsolute(executablePath)
    || path.win32.basename(system32).toLowerCase() !== 'system32'
    || (executableName !== 'icacls.exe' && executableName !== 'whoami.exe' && executableName !== 'cacls.exe')) {
    return Promise.reject(new Error(failureMessage))
  }
  const systemRoot = path.win32.dirname(system32)
  return new Promise((resolve, reject) => {
    let settled = false
    let outputBytes = 0
    const stdout = []
    const child = spawn(executablePath, argv, {
      cwd: system32,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot },
      windowsHide: true,
      shell: false,
      stdio: [executableName === 'cacls.exe' ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    })
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) reject(error)
      else resolve(value)
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish(new Error(failureMessage))
    }, 10_000)
    child.stdout.on('data', (chunk) => {
      const bytes = Buffer.from(chunk)
      outputBytes += bytes.byteLength
      if (outputBytes > 256 * 1024) {
        child.kill()
        finish(new Error(failureMessage))
        return
      }
      stdout.push(bytes)
    })
    child.on('error', () => finish(new Error(failureMessage)))
    if (child.stdin) {
      child.stdin.on('error', () => finish(new Error(failureMessage)))
      child.stdin.end('Y\r\n')
    }
    child.on('close', (code) => {
      if (code !== 0) finish(new Error(failureMessage))
      else finish(undefined, Buffer.concat(stdout, outputBytes).toString('utf8'))
    })
  })
}

async function resolveWindowsCurrentUserSid() {
  if (!currentUserSidPromise) {
    currentUserSidPromise = runTrustedWindowsUtility(
      resolveTrustedWindowsSystemExecutable('whoami.exe'),
      ['/user', '/fo', 'csv', '/nh'],
      'Runtime command evidence current-user SID proof failed.',
    ).then((output) => {
      const match = output.match(/"(S-1-(?:\d+-)+\d+)"\s*$/im)
      if (!match || !match[1]) throw new Error('Runtime command evidence current-user SID proof failed.')
      const sid = match[1]
      // Windows can serialize the machine's built-in administrator as LA.
      // A domain administrator can also have RID 500, so require the local authority.
      const authority = /^"([^"\\]+)\\/.exec(output)?.[1]
      const localAdmin = /^S-1-5-21-\d+-\d+-\d+-500$/.test(sid)
        && authority?.toUpperCase() === require('node:os').hostname().toUpperCase()
      return { sid, localAdmin }
    })
  }
  return currentUserSidPromise
}

async function snapshotWindowsEvidenceDacl(absolutePath, kind) {
  const proofRoot = kind === 'directory' ? absolutePath : path.dirname(absolutePath)
  const proofPath = path.join(proofRoot, '.hbs-acl-proof-' + randomUUID() + '.tmp')
  if (fs.existsSync(proofPath)) throw new Error('Runtime command evidence ACL proof path already exists.')
  try {
    await runTrustedWindowsUtility(
      resolveTrustedWindowsSystemExecutable('icacls.exe'),
      [path.win32.toNamespacedPath(absolutePath), '/save', path.win32.toNamespacedPath(proofPath)],
      'Runtime command evidence Windows ACL snapshot failed.',
    )
    const identity = readRegularFileIdentity(proofPath)
    if (!identity) throw new Error('Runtime command evidence ACL proof file is not a single-link regular file.')
    const fd = fs.openSync(proofPath, 'r')
    try {
      if (!descriptorMatchesIdentity(fd, identity)) throw new Error('Runtime command evidence ACL proof descriptor identity changed.')
      const stat = fs.fstatSync(fd)
      if (stat.size <= 0 || stat.size > 64 * 1024 || stat.size % 2 !== 0) {
        throw new Error('Runtime command evidence ACL proof file size is invalid.')
      }
      const bytes = fs.readFileSync(fd)
      const afterRead = readRegularFileIdentity(proofPath)
      if (!afterRead || !sameIdentity(afterRead, identity) || !descriptorMatchesIdentity(fd, identity)) {
        throw new Error('Runtime command evidence ACL proof file identity changed.')
      }
      const lines = bytes.toString('utf16le').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
      if (lines.length !== 2 || path.win32.basename(lines[0]).toLowerCase() !== path.win32.basename(absolutePath).toLowerCase()) {
        throw new Error('Runtime command evidence ACL proof record is malformed.')
      }
      return lines[1]
    } finally {
      fs.closeSync(fd)
    }
  } finally {
    try { fs.unlinkSync(proofPath) } catch (error) { if (!error || error.code !== 'ENOENT') throw error }
  }
}

function assertExactWindowsEvidenceDacl(sddl, kind, currentSid, localAdmin) {
  const firstAce = sddl.indexOf('(')
  if (!sddl.startsWith('D:') || firstAce < 0) throw new Error('Runtime command evidence Windows DACL proof is malformed.')
  const controlFlags = sddl.slice(2, firstAce)
  if (!controlFlags.includes('P') || !/^(?:P|AI|AR)+$/.test(controlFlags)) {
    throw new Error('Runtime command evidence Windows DACL is not protected.')
  }
  const aceRecords = [...sddl.matchAll(/\(([^()]*)\)/g)]
  if (aceRecords.length !== 2 || sddl.slice(firstAce) !== aceRecords.map((entry) => entry[0]).join('')) {
    throw new Error('Runtime command evidence Windows DACL contains unexpected ACEs (count: ' + aceRecords.length + ').')
  }
  const expectedTrustees = new Set(['S-1-5-18', currentSid.toUpperCase()])
  for (const record of aceRecords) {
    const fields = record[1].split(';')
    if (fields.length !== 6) throw new Error('Runtime command evidence Windows DACL ACE is malformed.')
    const [type, flags, rights, objectGuid, inheritObjectGuid, rawTrustee] = fields
    const trustee = rawTrustee === 'SY' ? 'S-1-5-18'
      : rawTrustee === 'LA' && localAdmin ? currentSid : rawTrustee.toUpperCase()
    const expectedFlags = kind === 'directory' ? new Set(['OI', 'CI']) : new Set()
    const actualFlags = new Set((flags && flags.match(/[A-Z]{2}/g)) || [])
    if (type !== 'A' || rights !== 'FA' || objectGuid !== '' || inheritObjectGuid !== ''
      || !trustee || !expectedTrustees.delete(trustee) || actualFlags.size !== expectedFlags.size
      || [...actualFlags].some((flag) => !expectedFlags.has(flag))) {
      throw new Error('Runtime command evidence Windows DACL is not exact current-user/SYSTEM full control.')
    }
  }
  if (expectedTrustees.size !== 0) throw new Error('Runtime command evidence Windows DACL is missing an authoritative principal.')
}

async function applyAndVerifyWindowsEvidenceAcl(absolutePath, kind, action) {
  const normalizedPath = path.win32.resolve(absolutePath)
  const { sid: currentSid, localAdmin } = await resolveWindowsCurrentUserSid()
  const icaclsPath = resolveTrustedWindowsSystemExecutable('icacls.exe')
  if (action === 'initialize-directory') {
    // /grant:r leaves unrelated explicit entries in place. Set the exact
    // protected DACL only for a fresh directory, then verify it independently.
    if (kind !== 'directory' || /[?*]/.test(normalizedPath)) {
      throw new Error('Invalid private directory path.')
    }
    await runTrustedWindowsUtility(resolveTrustedWindowsSystemExecutable('cacls.exe'), [
      path.win32.toNamespacedPath(normalizedPath), '/L',
      '/S:D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;' + currentSid + ')',
    ], 'Runtime command private directory initialization failed.')
  } else if (action === 'harden') {
    const rights = kind === 'directory' ? '(OI)(CI)(F)' : '(F)'
    await runTrustedWindowsUtility(icaclsPath, [
      path.win32.toNamespacedPath(normalizedPath),
      '/inheritance:r',
      '/grant:r',
      '*' + currentSid + ':' + rights,
      '/grant:r',
      '*S-1-5-18:' + rights,
    ], 'Runtime command evidence Windows ACL harden failed.')
  }
  const sddl = await snapshotWindowsEvidenceDacl(normalizedPath, kind)
  assertExactWindowsEvidenceDacl(sddl, kind, currentSid, localAdmin)
  return sddl
}

async function handleAclRequest(message) {
  if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.requestId)) return
  try {
    if (message.type === 'delay') {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(2000, message.delayMs || 0))))
      parentPort.postMessage({ requestId: message.requestId, ok: true, sddl: 'delay-complete' })
      return
    }
    if (message.type !== 'acl'
      || (message.kind !== 'directory' && message.kind !== 'file')
      || (message.action !== 'initialize-directory' && message.action !== 'harden' && message.action !== 'verify')
      || typeof message.absolutePath !== 'string'
      || !path.win32.isAbsolute(message.absolutePath)) {
      throw new Error('Runtime command evidence ACL worker request is invalid.')
    }
    const sddl = await applyAndVerifyWindowsEvidenceAcl(message.absolutePath, message.kind, message.action)
    parentPort.postMessage({ requestId: message.requestId, ok: true, sddl })
  } catch (error) {
    parentPort.postMessage({
      requestId: message.requestId,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

// One trusted utility at a time: lifecycle verification is bounded and cannot
// fan out into 2N concurrent icacls processes when several Commands settle.
let aclRequestQueue = Promise.resolve()
parentPort.on('message', (message) => {
  aclRequestQueue = aclRequestQueue.then(() => handleAclRequest(message))
})
`

function assertStableCanonicalEvidenceAncestry(
  requestedAncestor: string,
  canonicalRoot: string,
): void {
  const ancestor = path.resolve(requestedAncestor)
  const canonicalAncestor = fs.realpathSync.native(ancestor)
  if (!samePath(ancestor, canonicalAncestor)) {
    throw new Error('Runtime command evidence trusted ancestor is aliased.')
  }
  const relative = path.relative(canonicalAncestor, canonicalRoot)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Runtime command evidence root escaped its trusted ancestor.')
  }
  let current = canonicalAncestor
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment)
    const stat = fs.lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Runtime command evidence ancestry contains a reparse/link component.')
    }
    const canonical = fs.realpathSync.native(current)
    if (!samePath(canonical, current)) {
      throw new Error('Runtime command evidence ancestry changed identity.')
    }
  }
}

function assertPrivatePosixMode(
  actualMode: number,
  expectedMode: 0o600 | 0o700,
  kind: 'file' | 'directory',
): void {
  if ((actualMode & 0o777) !== expectedMode) {
    throw new Error(`Runtime command evidence ${kind} POSIX mode is not private.`)
  }
}

function normalizeComparablePath(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/g, '')
  return RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32' ? normalized.toLowerCase() : normalized
}

function resolvePerUserDataFallback(): string {
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim()
    if (localAppData && path.win32.isAbsolute(localAppData)) return path.win32.resolve(localAppData)
  }
  if (RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support')
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim()
  return xdgDataHome && path.posix.isAbsolute(xdgDataHome)
    ? path.posix.resolve(xdgDataHome)
    : path.join(os.homedir(), '.local', 'share')
}

function assertRuntimeCommandEvidenceTaskId(taskId: string): void {
  if (
    taskId.length > 128
    || !/^runtime-command-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)
  ) {
    throw new Error('Runtime command evidence task id is not path-safe.')
  }
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => path.resolve(value).replace(/[\\/]+$/g, '')
  const normalizedLeft = normalize(left)
  const normalizedRight = normalize(right)
  return RUNTIME_COMMAND_EVIDENCE_HOST_PLATFORM === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}
