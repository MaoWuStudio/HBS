// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { AssetInventoryEntry, AssetInventoryError, PromptModuleAsset } from '@shared/assets/assetContracts'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { defaultPromptModuleAssets } from '@shared/prompts/defaultPromptModules'
import type {
  AssetScanEntry,
  AssetScanError,
  AssetScannerRestrictedReadAuthority,
} from '../workspace/assets/asset-scanner'
import { getAssetDirectory, listAssetManifestPaths } from './file-asset-store'
import { readPromptModuleFile } from './prompt-module-content'
import promptModuleWorkerSource from './prompt-module-worker.cjs?raw'

export type PromptManifestError = AssetInventoryError & { assetId?: string }

export interface PromptModuleBodyReadResult {
  readonly content?: string
  readonly error?: string
}

export interface SelectedPromptModulesReadResult {
  entries: AssetInventoryEntry<PromptModuleAsset>[]
  errors: PromptManifestError[]
}

export interface SelectedPromptModulesBackgroundReadResult extends SelectedPromptModulesReadResult {
  bodiesByManifestPath: Readonly<Record<string, PromptModuleBodyReadResult>>
}

interface IndexedRawError {
  readonly manifestPath: string
  readonly message: string
  readonly inferredAssetId?: string
  readonly mtimeStamp: string
}

interface ProfilePromptModuleIndexSnapshot {
  readonly canonicalRoot: string
  readonly directoryPath: string
  readonly dirStamp: string | null
  readonly manifestPathsById: Readonly<Record<string, readonly { path: string; stamp: string }[]>>
  readonly rawErrors: readonly IndexedRawError[]
}

interface WorkerScanPayload {
  readonly indexSnapshot: ProfilePromptModuleIndexSnapshot | null
  readonly entries: AssetInventoryEntry<PromptModuleAsset>[]
  readonly allScanAssets: AssetScanEntry[]
  readonly rawErrors: IndexedRawError[]
  readonly bodiesByManifestPath: Record<string, PromptModuleBodyReadResult>
  readonly stats: {
    readonly openedManifestCount: number
    readonly rescanned: boolean
  }
}

type WorkerReply =
  | { readonly id: number; readonly ok: true; readonly result: WorkerScanPayload }
  | { readonly id: number; readonly ok: false; readonly error: string }

interface ActivePromptModuleWorker {
  readonly worker: Worker
  readonly pending: Map<number, {
    resolve: (result: WorkerScanPayload) => void
    reject: (error: Error) => void
  }>
  idleTimer?: ReturnType<typeof setTimeout>
}

const PROFILE_INDEX_CACHE_MAX_ENTRIES = 16
const WORKER_IDLE_TTL_MS = 30_000
const WORKSPACE_SCAN_YIELD_INTERVAL = 16
const CANDIDATE_MANIFEST_NAMES = ['module.json', 'asset.json', 'skill.json', 'server.json', 'pack.json'] as const
const CANDIDATE_MANIFEST_NAME_SET = new Set<string>(CANDIDATE_MANIFEST_NAMES)

const profilePromptModuleIndexCache = new BoundedLruMap<string, {
  readonly generation: number
  readonly snapshot: ProfilePromptModuleIndexSnapshot
}>(PROFILE_INDEX_CACHE_MAX_ENTRIES)

const inflightProfileScans = new Map<string, Promise<WorkerScanPayload>>()
let profilePromptModuleIndexGeneration = 0

let activeWorker: ActivePromptModuleWorker | undefined
let nextWorkerRequestId = 0
const stoppingWorkers = new Set<Promise<void>>()

const diagnostics = {
  mainThreadProfileManifestOpens: 0,
  lastWorkerOpenedManifests: 0,
  workerFullScanCount: 0,
  workerIndexedReadCount: 0,
}

const { absoluteKey: normalizeRootKey, contains: within } = workspacePlatform

function createAbortError(): Error {
  const error = new Error('prompt_module_read_aborted')
  error.name = 'AbortError'
  return error
}

function readDirStampSync(directory: string): string | null {
  try {
    const stats = lstatSync(directory, { bigint: true })
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      return `non-dir:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`
    }
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw error
  }
}

function readFileMtimeStampSync(filePath: string): string {
  try {
    const stats = lstatSync(filePath, { bigint: true })
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch {
    return 'missing'
  }
}

function canProbeDirectIdSubdirSync(directory: string, id: string): boolean {
  if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    return false
  }
  const candidateDir = path.join(directory, id)
  if (!within(directory, candidateDir)) return false
  try {
    const childNames = new Set(readdirSync(candidateDir))
    return CANDIDATE_MANIFEST_NAMES.some((name) => childNames.has(name))
  } catch {
    return false
  }
}

function projectRawErrors(
  rawErrors: readonly IndexedRawError[],
  ids: ReadonlySet<string>,
): PromptManifestError[] {
  return rawErrors.map((err) => ({
    scope: 'profile',
    kind: 'prompt-module',
    manifestPath: err.manifestPath,
    message: err.message,
    assetId: err.inferredAssetId && ids.has(err.inferredAssetId) ? err.inferredAssetId : undefined,
  }))
}

function retireWorker(slot: ActivePromptModuleWorker, error?: Error): void {
  if (activeWorker !== slot) return
  activeWorker = undefined
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer)
    slot.idleTimer = undefined
  }
  if (error) {
    for (const pending of slot.pending.values()) pending.reject(error)
  }
  slot.pending.clear()
  const stopping = slot.worker.terminate().then(() => {})
  stoppingWorkers.add(stopping)
  void stopping.finally(() => {
    stoppingWorkers.delete(stopping)
  })
}

function scheduleWorkerIdleRetire(slot: ActivePromptModuleWorker): void {
  if (activeWorker !== slot || slot.pending.size > 0) return
  if (slot.idleTimer) clearTimeout(slot.idleTimer)
  slot.idleTimer = setTimeout(() => {
    if (activeWorker === slot && slot.pending.size === 0) {
      retireWorker(slot)
    }
  }, WORKER_IDLE_TTL_MS)
  slot.idleTimer.unref()
}

function ensureWorker(): ActivePromptModuleWorker {
  if (activeWorker) {
    if (activeWorker.idleTimer) {
      clearTimeout(activeWorker.idleTimer)
      activeWorker.idleTimer = undefined
    }
    return activeWorker
  }
  const worker = new Worker(promptModuleWorkerSource, { eval: true })
  const slot: ActivePromptModuleWorker = {
    worker,
    pending: new Map(),
  }
  activeWorker = slot
  worker.on('message', (reply: WorkerReply) => {
    if (activeWorker !== slot) return
    const pending = slot.pending.get(reply.id)
    if (!pending) return
    slot.pending.delete(reply.id)
    if (reply.ok) pending.resolve(reply.result)
    else pending.reject(new Error(reply.error))
    scheduleWorkerIdleRetire(slot)
  })
  worker.once('error', (error) => {
    retireWorker(slot, error instanceof Error ? error : new Error(String(error)))
  })
  worker.once('messageerror', (error) => {
    retireWorker(slot, error instanceof Error ? error : new Error(String(error)))
  })
  worker.once('exit', (code) => {
    if (activeWorker === slot) {
      retireWorker(slot, new Error(`prompt_module_worker_exited: ${code}`))
    }
  })
  worker.unref()
  return slot
}

function runWorkerRequest(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<WorkerScanPayload> {
  if (signal?.aborted) return Promise.reject(createAbortError())
  const slot = ensureWorker()
  const id = ++nextWorkerRequestId
  const workerPromise = new Promise<WorkerScanPayload>((resolve, reject) => {
    slot.pending.set(id, { resolve, reject })
    try {
      slot.worker.postMessage({ ...payload, id })
    } catch (error) {
      slot.pending.delete(id)
      const failure = error instanceof Error ? error : new Error(String(error))
      retireWorker(slot, failure)
      reject(failure)
    }
  })

  if (!signal) return workerPromise

  return new Promise<WorkerScanPayload>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    workerPromise.then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(createAbortError())
        else resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(createAbortError())
        else reject(error)
      },
    )
  })
}

function cacheIndexSnapshot(
  rootKey: string,
  generation: number,
  snapshot: ProfilePromptModuleIndexSnapshot | null,
): void {
  if (!snapshot) return
  if (generation !== profilePromptModuleIndexGeneration) return
  profilePromptModuleIndexCache.set(rootKey, { generation, snapshot })
}

export function invalidateProfilePromptModuleIndex(profileRoot?: string): void {
  profilePromptModuleIndexGeneration += 1
  if (profileRoot) {
    const key = normalizeRootKey(profileRoot)
    profilePromptModuleIndexCache.delete(key)
    inflightProfileScans.delete(key)
    return
  }
  profilePromptModuleIndexCache.clear()
  inflightProfileScans.clear()
}

export async function disposePromptModuleWorkerForTest(): Promise<void> {
  invalidateProfilePromptModuleIndex()
  if (activeWorker) retireWorker(activeWorker)
  if (stoppingWorkers.size > 0) {
    await Promise.allSettled([...stoppingWorkers])
  }
}

export function getPromptModuleReadDiagnosticsForTest(): Readonly<typeof diagnostics> {
  return { ...diagnostics }
}

export function resetPromptModuleReadDiagnosticsForTest(): void {
  diagnostics.mainThreadProfileManifestOpens = 0
  diagnostics.lastWorkerOpenedManifests = 0
  diagnostics.workerFullScanCount = 0
  diagnostics.workerIndexedReadCount = 0
}

/** A malformed manifest cannot shadow a known module without an identity. */
export function promptModuleResolutionErrors(
  id: string,
  entry: AssetInventoryEntry<PromptModuleAsset> | undefined,
  errors: readonly PromptManifestError[],
): readonly PromptManifestError[] {
  const builtin = entry?.manifestPath.startsWith('builtin://') || (!entry && defaultPromptModuleAssets.some(asset => asset.id === id))
  return errors.filter(error => {
    if (error.assetId !== id) return !entry && !builtin && error.assetId === undefined
    return builtin || !entry || (entry.scope === 'profile' && error.scope === 'workspace')
  })
}

/** Full background scan of profile prompt-modules for asset-scanner; also warms the module index. */
export async function scanProfilePromptModulesInBackground(input: {
  profileRoot: string
  canonicalReadRoot?: string
  signal?: AbortSignal
}): Promise<{ assets: AssetScanEntry[]; errors: AssetScanError[] }> {
  const rootKey = normalizeRootKey(input.profileRoot)
  const generation = profilePromptModuleIndexGeneration
  const result = await runWorkerRequest({
    type: 'scan_profile',
    profileRoot: input.profileRoot,
    ...(input.canonicalReadRoot ? { canonicalReadRoot: input.canonicalReadRoot } : {}),
    requestedIds: [],
    includeBodies: false,
    includeAllAssets: true,
  }, input.signal)
  cacheIndexSnapshot(rootKey, generation, result.indexSnapshot)
  diagnostics.lastWorkerOpenedManifests = result.stats.openedManifestCount
  diagnostics.workerFullScanCount += 1
  return {
    assets: result.allScanAssets,
    errors: result.rawErrors.map((err) => ({
      scope: 'profile',
      kind: 'prompt-module',
      manifestPath: err.manifestPath,
      message: err.message,
    })),
  }
}

async function readWorkspaceSelectedPromptModulesAsync(input: {
  profileRoot: string
  workspaceAuthority: AssetScannerRestrictedReadAuthority
  ids: ReadonlySet<string>
  signal?: AbortSignal
}): Promise<SelectedPromptModulesReadResult> {
  const entries: AssetInventoryEntry<PromptModuleAsset>[] = []
  const errors: PromptManifestError[] = []
  const roots = { profileRoot: input.profileRoot, workspaceRoot: input.workspaceAuthority.rootPath }
  const directory = getAssetDirectory(roots, 'workspace', 'prompt-module')
  const failure = (manifestPath: string, error: unknown, assetId?: string) => errors.push({
    scope: 'workspace',
    kind: 'prompt-module',
    manifestPath,
    message: error instanceof Error ? error.message : String(error),
    assetId,
  })
  let manifests: string[]
  try {
    const authority = input.workspaceAuthority
    manifests = authority.listDirectory(directory).flatMap((entry) => (
      entry.kind === 'file' && entry.name.endsWith('.json')
        ? [entry.absolutePath]
        : entry.kind === 'directory'
          ? authority.listDirectory(entry.absolutePath)
            .filter((child) => child.kind === 'file' && CANDIDATE_MANIFEST_NAME_SET.has(child.name))
            .map((child) => child.absolutePath)
          : []
    ))
    if (!authority.isCurrent()) throw new Error('prompt_module_source_workspace_authority_changed')
  } catch (error) {
    failure(directory, error)
    return { entries, errors }
  }

  let processed = 0
  for (const manifestPath of manifests) {
    if (input.signal?.aborted) throw createAbortError()
    const [first, child] = path.relative(directory, manifestPath).split(path.sep)
    let assetId = child ? first : path.basename(first, '.json')
    try {
      const raw = readPromptModuleFile(manifestPath, 'workspace', input)
      const value: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('prompt_module_manifest_invalid')
      const asset = value as PromptModuleAsset
      if (typeof asset.id === 'string' && asset.id) assetId = asset.id
      if (asset.kind !== 'prompt-module' || typeof asset.id !== 'string' || !asset.id) throw new Error('prompt_module_manifest_invalid')
      if (input.ids.has(asset.id)) entries.push({ scope: 'workspace', kind: 'prompt-module', manifestPath: path.resolve(manifestPath), asset })
    } catch (error) {
      failure(manifestPath, error, input.ids.has(assetId) ? assetId : undefined)
    }
    processed += 1
    if (processed % WORKSPACE_SCAN_YIELD_INTERVAL === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  return { entries, errors }
}

/** Off-main-thread explicit ID resolution with cached ID->manifestPath index and automatic stale rescan. */
export async function readSelectedPromptModulesInBackground(input: {
  profileRoot: string
  workspaceAuthority?: AssetScannerRestrictedReadAuthority
  scopes?: readonly ('profile' | 'workspace')[]
  ids: readonly string[]
  includeBodies?: boolean
  signal?: AbortSignal
}): Promise<SelectedPromptModulesBackgroundReadResult> {
  const ids = new Set(input.ids)
  const entries: AssetInventoryEntry<PromptModuleAsset>[] = []
  const errors: PromptManifestError[] = []
  let bodiesByManifestPath: Record<string, PromptModuleBodyReadResult> = {}
  if (!ids.size) return { entries, errors, bodiesByManifestPath }
  if (input.signal?.aborted) throw createAbortError()

  const scopes = input.scopes ?? ['profile', 'workspace']
  const includeBodies = input.includeBodies === true

  for (const scope of scopes) {
    if (input.signal?.aborted) throw createAbortError()
    if (scope === 'profile') {
      const rootKey = normalizeRootKey(input.profileRoot)
      const generation = profilePromptModuleIndexGeneration
      const cached = profilePromptModuleIndexCache.get(rootKey)
      let workerResult: WorkerScanPayload

      if (cached && cached.generation === generation) {
        workerResult = await runWorkerRequest({
          type: 'read_indexed',
          profileRoot: input.profileRoot,
          requestedIds: [...ids],
          includeBodies,
          indexSnapshot: cached.snapshot,
        }, input.signal)
      } else {
        const existingScan = inflightProfileScans.get(rootKey)
        if (existingScan) {
          await Promise.race([
            existingScan.catch(() => undefined),
            ...(input.signal
              ? [new Promise<never>((_resolve, reject) => {
                  const onAbort = () => reject(createAbortError())
                  if (input.signal!.aborted) onAbort()
                  else input.signal!.addEventListener('abort', onAbort, { once: true })
                })]
              : []),
          ])
          if (input.signal?.aborted) throw createAbortError()
          const warmed = profilePromptModuleIndexCache.get(rootKey)
          if (warmed && warmed.generation === profilePromptModuleIndexGeneration) {
            workerResult = await runWorkerRequest({
              type: 'read_indexed',
              profileRoot: input.profileRoot,
              requestedIds: [...ids],
              includeBodies,
              indexSnapshot: warmed.snapshot,
            }, input.signal)
          } else {
            workerResult = await runWorkerRequest({
              type: 'scan_profile',
              profileRoot: input.profileRoot,
              requestedIds: [...ids],
              includeBodies,
              includeAllAssets: false,
            }, input.signal)
          }
        } else {
          const scanPromise = runWorkerRequest({
            type: 'scan_profile',
            profileRoot: input.profileRoot,
            requestedIds: [...ids],
            includeBodies,
            includeAllAssets: false,
          })
          inflightProfileScans.set(rootKey, scanPromise)
          void scanPromise.then((res) => {
            cacheIndexSnapshot(rootKey, generation, res.indexSnapshot)
          }).catch(() => {}).finally(() => {
            if (inflightProfileScans.get(rootKey) === scanPromise) {
              inflightProfileScans.delete(rootKey)
            }
          })
          workerResult = await (input.signal
            ? new Promise<WorkerScanPayload>((resolve, reject) => {
                const onAbort = () => reject(createAbortError())
                if (input.signal!.aborted) {
                  onAbort()
                  return
                }
                input.signal!.addEventListener('abort', onAbort, { once: true })
                scanPromise.then(
                  (res) => {
                    input.signal!.removeEventListener('abort', onAbort)
                    resolve(res)
                  },
                  (err) => {
                    input.signal!.removeEventListener('abort', onAbort)
                    reject(err)
                  },
                )
              })
            : scanPromise)
        }
      }

      cacheIndexSnapshot(rootKey, generation, workerResult.indexSnapshot)
      diagnostics.lastWorkerOpenedManifests = workerResult.stats.openedManifestCount
      if (workerResult.stats.rescanned) diagnostics.workerFullScanCount += 1
      else diagnostics.workerIndexedReadCount += 1
      entries.push(...workerResult.entries)
      errors.push(...projectRawErrors(workerResult.rawErrors, ids))
      bodiesByManifestPath = workerResult.bodiesByManifestPath
      continue
    }

    if (scope === 'workspace' && input.workspaceAuthority) {
      const workspaceResult = await readWorkspaceSelectedPromptModulesAsync({
        profileRoot: input.profileRoot,
        workspaceAuthority: input.workspaceAuthority,
        ids,
        signal: input.signal,
      })
      entries.push(...workspaceResult.entries)
      errors.push(...workspaceResult.errors)
    }
  }

  return { entries, errors, bodiesByManifestPath }
}

function tryReadProfileFromWarmIndexSync(
  profileRoot: string,
  ids: ReadonlySet<string>,
  cached: ProfilePromptModuleIndexSnapshot,
): SelectedPromptModulesReadResult | null {
  const directory = getAssetDirectory({ profileRoot }, 'profile', 'prompt-module')
  try {
    if (!existsSync(profileRoot)) {
      return cached.dirStamp === null ? { entries: [], errors: [] } : null
    }
    const canonicalRoot = realpathSync.native(profileRoot)
    if (canonicalRoot !== cached.canonicalRoot) return null
    const currentDirStamp = readDirStampSync(directory)
    if (currentDirStamp !== cached.dirStamp) return null
  } catch {
    return null
  }

  for (const rawError of cached.rawErrors) {
    if (readFileMtimeStampSync(rawError.manifestPath) !== rawError.mtimeStamp) {
      return null
    }
  }

  const entries: AssetInventoryEntry<PromptModuleAsset>[] = []
  for (const [id, paths] of Object.entries(cached.manifestPathsById)) {
    if (ids.has(id)) continue
    for (const witness of paths) {
      const stamp = readFileMtimeStampSync(witness.path)
      if (stamp === witness.stamp) continue
      try {
        diagnostics.mainThreadProfileManifestOpens += 1
        const raw = readPromptModuleFile(witness.path, 'profile', { profileRoot })
        const asset = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw) as PromptModuleAsset
        if (asset?.kind !== 'prompt-module' || asset.id !== id) return null
        witness.stamp = stamp
      } catch { return null }
    }
  }
  for (const id of ids) {
    const knownPaths = Object.hasOwn(cached.manifestPathsById, id) ? cached.manifestPathsById[id] : undefined
    if (!Array.isArray(knownPaths) || knownPaths.length === 0) {
      if (cached.dirStamp !== null && canProbeDirectIdSubdirSync(directory, id)) {
        return null
      }
      continue
    }
    for (const indexed of knownPaths) {
      const manifestPath = indexed.path
      try {
        diagnostics.mainThreadProfileManifestOpens += 1
        const stamp = readFileMtimeStampSync(manifestPath)
        const raw = readPromptModuleFile(manifestPath, 'profile', { profileRoot })
        const value: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null
        const asset = value as PromptModuleAsset
        if (asset.kind !== 'prompt-module' || asset.id !== id) return null
        indexed.stamp = stamp
        entries.push({ scope: 'profile', kind: 'prompt-module', manifestPath: path.resolve(manifestPath), asset })
      } catch {
        return null
      }
    }
  }

  return {
    entries,
    errors: projectRawErrors(cached.rawErrors, ids),
  }
}

/** Explicit ID resolution is independent of the bounded, multi-kind discovery
 * cache. Only prompt manifests are inspected; referenced bodies are read later.
 * IDs are selectors and never become filesystem paths. */
export function readSelectedPromptModules(input: {
  profileRoot: string
  workspaceAuthority?: AssetScannerRestrictedReadAuthority
  scopes?: readonly ('profile' | 'workspace')[]
  ids: readonly string[]
}): SelectedPromptModulesReadResult {
  const ids = new Set(input.ids)
  const entries: AssetInventoryEntry<PromptModuleAsset>[] = []
  const errors: PromptManifestError[] = []
  if (!ids.size) return { entries, errors }
  const roots = { profileRoot: input.profileRoot, workspaceRoot: input.workspaceAuthority?.rootPath }
  for (const scope of input.scopes ?? ['profile', 'workspace']) {
    if (scope === 'workspace' && !input.workspaceAuthority) continue
    if (scope === 'profile') {
      const rootKey = normalizeRootKey(input.profileRoot)
      const generation = profilePromptModuleIndexGeneration
      const cached = profilePromptModuleIndexCache.get(rootKey)
      if (cached && cached.generation === generation) {
        const fast = tryReadProfileFromWarmIndexSync(input.profileRoot, ids, cached.snapshot)
        if (fast) {
          entries.push(...fast.entries)
          errors.push(...fast.errors)
          continue
        }
      }

      const directory = getAssetDirectory(roots, 'profile', 'prompt-module')
      let canonicalRoot: string | null = null
      let dirStamp: string | null = null
      let manifests: string[]
      try {
        if (existsSync(input.profileRoot)) canonicalRoot = realpathSync.native(input.profileRoot)
        dirStamp = readDirStampSync(directory)
        manifests = listAssetManifestPaths(roots, 'profile', 'prompt-module')
      } catch (error) {
        errors.push({
          scope: 'profile',
          kind: 'prompt-module',
          manifestPath: directory,
          message: error instanceof Error ? error.message : String(error),
        })
        continue
      }

      const manifestPathsById: Record<string, { path: string; stamp: string }[]> = Object.create(null)
      const rawErrors: IndexedRawError[] = []
      for (const manifestPath of manifests) {
        const [first, child] = path.relative(directory, manifestPath).split(path.sep)
        let assetId = child ? first : path.basename(first, '.json')
        try {
          const stamp = readFileMtimeStampSync(manifestPath)
          diagnostics.mainThreadProfileManifestOpens += 1
          const raw = readPromptModuleFile(manifestPath, 'profile', input)
          const value: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('prompt_module_manifest_invalid')
          const asset = value as PromptModuleAsset
          if (typeof asset.id === 'string' && asset.id) assetId = asset.id
          if (asset.kind !== 'prompt-module' || typeof asset.id !== 'string' || !asset.id) throw new Error('prompt_module_manifest_invalid')
          const resolvedPath = path.resolve(manifestPath)
          const indexed = { path: resolvedPath, stamp }
          if (!manifestPathsById[asset.id]) manifestPathsById[asset.id] = [indexed]
          else manifestPathsById[asset.id].push(indexed)
          if (ids.has(asset.id)) entries.push({ scope: 'profile', kind: 'prompt-module', manifestPath: resolvedPath, asset })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          rawErrors.push({
            manifestPath,
            message,
            inferredAssetId: assetId,
            mtimeStamp: readFileMtimeStampSync(manifestPath),
          })
          errors.push({
            scope: 'profile',
            kind: 'prompt-module',
            manifestPath,
            message,
            assetId: ids.has(assetId) ? assetId : undefined,
          })
        }
      }

      if (canonicalRoot !== null) {
        cacheIndexSnapshot(rootKey, generation, {
          canonicalRoot,
          directoryPath: path.resolve(directory),
          dirStamp,
          manifestPathsById,
          rawErrors,
        })
      }
      continue
    }

    const directory = getAssetDirectory(roots, scope, 'prompt-module')
    const failure = (manifestPath: string, error: unknown, assetId?: string) => errors.push({ scope, kind: 'prompt-module', manifestPath, message: error instanceof Error ? error.message : String(error), assetId })
    let manifests: string[]
    try {
      const authority = input.workspaceAuthority!
      manifests = authority.listDirectory(directory).flatMap(entry => entry.kind === 'file' && entry.name.endsWith('.json')
        ? [entry.absolutePath] : entry.kind === 'directory'
          ? authority.listDirectory(entry.absolutePath).filter(child => child.kind === 'file' && CANDIDATE_MANIFEST_NAME_SET.has(child.name)).map(child => child.absolutePath) : [])
      if (!authority.isCurrent()) throw new Error('prompt_module_source_workspace_authority_changed')
    } catch (error) { failure(directory, error); continue }
    for (const manifestPath of manifests) {
      const [first, child] = path.relative(directory, manifestPath).split(path.sep)
      let assetId = child ? first : path.basename(first, '.json')
      try {
        const raw = readPromptModuleFile(manifestPath, scope, input)
        const value: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('prompt_module_manifest_invalid')
        const asset = value as PromptModuleAsset
        if (typeof asset.id === 'string' && asset.id) assetId = asset.id
        if (asset.kind !== 'prompt-module' || typeof asset.id !== 'string' || !asset.id) throw new Error('prompt_module_manifest_invalid')
        if (ids.has(asset.id)) entries.push({ scope, kind: 'prompt-module', manifestPath: path.resolve(manifestPath), asset })
      } catch (error) { failure(manifestPath, error, ids.has(assetId) ? assetId : undefined) }
    }
  }
  return { entries, errors }
}
