// SPDX-License-Identifier: MPL-2.0
'use strict'

const { createHash } = require('node:crypto')
const {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  promises: fsPromises,
  readdirSync,
  readFileSync,
  realpathSync,
} = require('node:fs')
const { availableParallelism } = require('node:os')
const path = require('node:path')
const { parentPort } = require('node:worker_threads')

const CANDIDATE_MANIFEST_NAMES = ['module.json', 'asset.json', 'skill.json', 'server.json', 'pack.json']

function normalizeForCompare(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function within(root, target) {
  const normRoot = normalizeForCompare(root)
  const normTarget = normalizeForCompare(target)
  const relative = path.relative(normRoot, normTarget)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function rebaseToCanonicalRoot(rawRoot, canonicalRoot, requestedPath) {
  if (within(rawRoot, requestedPath)) {
    const resolvedRel = path.relative(path.resolve(rawRoot), path.resolve(requestedPath))
    if (resolvedRel === '') return canonicalRoot
    if (!resolvedRel.startsWith('..') && !path.isAbsolute(resolvedRel)) {
      return path.join(canonicalRoot, resolvedRel)
    }
  }
  return path.resolve(requestedPath)
}

function readDirStamp(directory) {
  try {
    const stats = lstatSync(directory, { bigint: true })
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      return `non-dir:${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`
    }
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

function fileStamp(stats) {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
}

function readFileMtimeStamp(filePath) {
  try {
    const stats = lstatSync(filePath, { bigint: true })
    return fileStamp(stats)
  } catch {
    return 'missing'
  }
}

function readCheckedProfileFile(requestedPath, profileRoot, canonicalRoot, canonicalReadRoot) {
  const rebasedPath = rebaseToCanonicalRoot(profileRoot, canonicalRoot, requestedPath)
  if (!within(canonicalRoot, rebasedPath)) {
    throw new Error('prompt_module_source_file_outside_root')
  }
  const relSegments = path.relative(canonicalRoot, rebasedPath).split(path.sep).filter(Boolean)
  let current = canonicalRoot
  for (const seg of relSegments.slice(0, -1)) {
    current = path.join(current, seg)
    const dirStats = lstatSync(current)
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink() || !within(canonicalRoot, realpathSync.native(current))) {
      throw new Error('prompt_module_source_file_link_rejected')
    }
  }
  const before = lstatSync(rebasedPath, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('prompt_module_source_file_link_rejected')
  }
  const target = realpathSync.native(rebasedPath)
  if (!within(canonicalRoot, target)) {
    throw new Error('prompt_module_source_file_outside_root')
  }
  if (canonicalReadRoot && !within(canonicalReadRoot, target)) {
    throw new Error(`Asset manifest is outside the restricted inventory root: ${requestedPath}`)
  }
  const descriptor = openSync(rebasedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('prompt_module_source_changed')
    }
    const bytes = readFileSync(descriptor)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return { text, canonicalPath: target, stamp: fileStamp(opened) }
  } finally {
    closeSync(descriptor)
  }
}

function readWinningBodies(entries, profileRoot, canonicalRoot) {
  const winningById = new Map()
  for (const entry of entries) {
    winningById.set(entry.asset.id, entry)
  }
  const bodiesByManifestPath = Object.create(null)
  for (const entry of winningById.values()) {
    if (entry.asset.enabled === false) continue
    if (typeof entry.asset.inlineContent === 'string') continue
    if (!entry.asset.contentRef) continue
    try {
      if (!path.isAbsolute(entry.manifestPath)) {
        throw new Error('prompt_module_source_manifest_has_no_file_root')
      }
      if (!within(canonicalRoot, realpathSync.native(entry.manifestPath))) {
        throw new Error('prompt_module_source_manifest_outside_root')
      }
      const requestedBodyPath = path.resolve(path.dirname(entry.manifestPath), entry.asset.contentRef)
      const { text } = readCheckedProfileFile(requestedBodyPath, profileRoot, canonicalRoot)
      bodiesByManifestPath[entry.manifestPath] = { content: text }
    } catch (error) {
      bodiesByManifestPath[entry.manifestPath] = {
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  return bodiesByManifestPath
}

function listProfileManifestPaths(directory) {
  if (!existsSync(directory)) return []
  const entries = readdirSync(directory, { withFileTypes: true })
  const manifests = []
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isFile() && entry.name.endsWith('.json')) {
      manifests.push(entryPath)
      continue
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    let childNames
    try {
      childNames = new Set(readdirSync(entryPath))
    } catch {
      continue
    }
    for (const candidateName of CANDIDATE_MANIFEST_NAMES) {
      if (childNames.has(candidateName)) {
        manifests.push(path.join(entryPath, candidateName))
      }
    }
  }
  return manifests
}

function parsePromptModuleJson(raw) {
  const value = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('prompt_module_manifest_invalid')
  }
  return value
}

function handleScanProfile(request) {
  const {
    profileRoot,
    canonicalReadRoot,
    requestedIds = [],
    includeBodies = false,
    includeAllAssets = false,
  } = request
  const idSet = new Set(requestedIds)
  const directory = path.join(profileRoot, 'prompt-modules')
  let canonicalRoot = null
  let dirStamp = null
  try {
    if (existsSync(profileRoot)) {
      canonicalRoot = realpathSync.native(profileRoot)
    }
    dirStamp = readDirStamp(directory)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      indexSnapshot: null,
      entries: [],
      allScanAssets: [],
      rawErrors: [{ manifestPath: directory, message, inferredAssetId: undefined, mtimeStamp: 'error' }],
      bodiesByManifestPath: {},
      stats: { openedManifestCount: 0, rescanned: true },
    }
  }

  if (dirStamp === null || canonicalRoot === null) {
    return {
      indexSnapshot: canonicalReadRoot ? null : {
        canonicalRoot: canonicalRoot ?? path.resolve(profileRoot),
        directoryPath: path.resolve(directory),
        dirStamp: null,
        manifestPathsById: Object.create(null),
        rawErrors: [],
      },
      entries: [],
      allScanAssets: [],
      rawErrors: [],
      bodiesByManifestPath: {},
      stats: { openedManifestCount: 0, rescanned: true },
    }
  }

  const effectiveCanonicalReadRoot = canonicalReadRoot
    ? (existsSync(canonicalReadRoot) ? realpathSync.native(canonicalReadRoot) : path.resolve(canonicalReadRoot))
    : canonicalRoot

  let manifests
  try {
    manifests = listProfileManifestPaths(directory)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const rawErrors = [{ manifestPath: directory, message, inferredAssetId: undefined, mtimeStamp: readFileMtimeStamp(directory) }]
    return {
      indexSnapshot: null,
      entries: [],
      allScanAssets: [],
      rawErrors,
      bodiesByManifestPath: {},
      stats: { openedManifestCount: 0, rescanned: true },
    }
  }

  const manifestPathsById = Object.create(null)
  const entries = []
  const allScanAssets = []
  const rawErrors = []
  let openedManifestCount = 0

  for (const manifestPath of manifests) {
    const relParts = path.relative(directory, manifestPath).split(path.sep)
    const first = relParts[0] || ''
    const child = relParts[1]
    let assetId = child ? first : path.basename(first, '.json')
    try {
      openedManifestCount += 1
      const { text: raw, canonicalPath, stamp } = readCheckedProfileFile(manifestPath, profileRoot, canonicalRoot, effectiveCanonicalReadRoot)
      const asset = parsePromptModuleJson(raw)
      if (typeof asset.id === 'string' && asset.id) assetId = asset.id
      if (asset.kind !== 'prompt-module' || typeof asset.id !== 'string' || !asset.id) {
        throw new Error('prompt_module_manifest_invalid')
      }
      const resolvedPath = path.resolve(manifestPath)
      const indexed = { path: resolvedPath, stamp }
      if (!manifestPathsById[asset.id]) manifestPathsById[asset.id] = [indexed]
      else manifestPathsById[asset.id].push(indexed)
      if (idSet.has(asset.id)) {
        entries.push({
          scope: 'profile',
          kind: 'prompt-module',
          manifestPath: resolvedPath,
          asset,
        })
      }
      if (includeAllAssets) {
        const scanPath = canonicalReadRoot ? canonicalPath : resolvedPath
        allScanAssets.push({
          scope: 'profile',
          kind: 'prompt-module',
          manifestPath: scanPath,
          asset,
          contentHash: createHash('sha256').update(raw).update('\n').digest('hex'),
        })
      }
    } catch (error) {
      rawErrors.push({
        manifestPath,
        message: error instanceof Error ? error.message : String(error),
        inferredAssetId: assetId,
        mtimeStamp: readFileMtimeStamp(manifestPath),
      })
    }
  }

  const bodiesByManifestPath = includeBodies && entries.length > 0
    ? readWinningBodies(entries, profileRoot, canonicalRoot)
    : Object.create(null)

  return {
    indexSnapshot: !within(effectiveCanonicalReadRoot, canonicalRoot) ? null : {
      canonicalRoot,
      directoryPath: path.resolve(directory),
      dirStamp,
      manifestPathsById,
      rawErrors,
    },
    entries,
    allScanAssets,
    rawErrors,
    bodiesByManifestPath,
    stats: { openedManifestCount, rescanned: true },
  }
}

function canProbeDirectIdSubdir(directory, id) {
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

async function handleReadIndexed(request) {
  const {
    profileRoot,
    requestedIds = [],
    includeBodies = false,
    indexSnapshot,
  } = request
  if (!indexSnapshot) {
    return handleScanProfile(request)
  }

  const directory = path.join(profileRoot, 'prompt-modules')
  let canonicalRoot
  let currentDirStamp
  try {
    if (!existsSync(profileRoot)) {
      if (indexSnapshot.dirStamp === null) {
        return {
          indexSnapshot,
          entries: [],
          allScanAssets: [],
          rawErrors: [],
          bodiesByManifestPath: {},
          stats: { openedManifestCount: 0, rescanned: false },
        }
      }
      return handleScanProfile(request)
    }
    canonicalRoot = realpathSync.native(profileRoot)
    if (canonicalRoot !== indexSnapshot.canonicalRoot) {
      return handleScanProfile(request)
    }
    currentDirStamp = readDirStamp(directory)
    if (currentDirStamp !== indexSnapshot.dirStamp) {
      return handleScanProfile(request)
    }
  } catch {
    return handleScanProfile(request)
  }

  if (Array.isArray(indexSnapshot.rawErrors) && indexSnapshot.rawErrors.length > 0) {
    for (const rawError of indexSnapshot.rawErrors) {
      if (readFileMtimeStamp(rawError.manifestPath) !== rawError.mtimeStamp) {
        return handleScanProfile(request)
      }
    }
  }

  const entries = []
  let openedManifestCount = 0
  const uniqueIds = [...new Set(requestedIds)]
  const selected = new Set(uniqueIds)
  // An unselected file can acquire any ID, even an already-cached one. Probe
  // metadata in parallel; open only changed manifests and the selections.
  function* unselected() {
    for (const [id, paths] of Object.entries(indexSnapshot.manifestPathsById)) {
      if (!selected.has(id)) for (const witness of paths) yield { id, witness }
    }
  }
  const remaining = unselected()
  let changedId = false
  let updatedStamps = false
  async function verify() {
    while (!changedId) {
      const next = remaining.next()
      if (next.done) return
      const { id, witness } = next.value
      try {
        if (fileStamp(await fsPromises.lstat(witness.path, { bigint: true })) === witness.stamp) continue
        openedManifestCount += 1
        const { text, stamp } = readCheckedProfileFile(witness.path, profileRoot, canonicalRoot)
        const asset = parsePromptModuleJson(text)
        if (asset.kind !== 'prompt-module' || asset.id !== id) { changedId = true; return }
        witness.stamp = stamp
        updatedStamps = true
      } catch { changedId = true; return }
    }
  }
  await Promise.all(Array.from({ length: availableParallelism() }, verify))
  if (changedId) return handleScanProfile(request)

  for (const reqId of uniqueIds) {
    const knownPaths = Object.hasOwn(indexSnapshot.manifestPathsById, reqId) ? indexSnapshot.manifestPathsById[reqId] : undefined
    if (!Array.isArray(knownPaths) || knownPaths.length === 0) {
      if (currentDirStamp !== null && canProbeDirectIdSubdir(directory, reqId)) {
        return handleScanProfile(request)
      }
      continue
    }
    for (const indexed of knownPaths) {
      const manifestPath = indexed.path
      try {
        openedManifestCount += 1
        const { text: raw, stamp } = readCheckedProfileFile(manifestPath, profileRoot, canonicalRoot)
        const asset = parsePromptModuleJson(raw)
        if (asset.kind !== 'prompt-module' || asset.id !== reqId) {
          return handleScanProfile(request)
        }
        if (indexed.stamp !== stamp) { indexed.stamp = stamp; updatedStamps = true }
        entries.push({
          scope: 'profile',
          kind: 'prompt-module',
          manifestPath: path.resolve(manifestPath),
          asset,
        })
      } catch {
        return handleScanProfile(request)
      }
    }
  }

  const bodiesByManifestPath = includeBodies && entries.length > 0
    ? readWinningBodies(entries, profileRoot, canonicalRoot)
    : Object.create(null)

  return {
    indexSnapshot: updatedStamps ? indexSnapshot : null,
    entries,
    allScanAssets: [],
    rawErrors: indexSnapshot.rawErrors ?? [],
    bodiesByManifestPath,
    stats: { openedManifestCount, rescanned: false },
  }
}

if (parentPort) {
  parentPort.on('message', async (request) => {
    try {
      const result = request.type === 'read_indexed'
        ? await handleReadIndexed(request)
        : handleScanProfile(request)
      parentPort.postMessage({ id: request.id, ok: true, result })
    } catch (error) {
      parentPort.postMessage({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}
