#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Build-time acquisition for the bundled Bergamot WASM runtime and bidirectional en <-> zh-Hans base models.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const manifest = require('../../third_party/bergamot/manifest.json')

const repoRoot = path.resolve(__dirname, '../..')
const STATE_SCHEMA_VERSION = 1
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d])

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) {
    throw new Error('Bergamot CDN base URL must not be empty')
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported Bergamot CDN protocol: ${parsed.protocol}`)
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

function normalizeSafeFileName(rawName) {
  const name = String(rawName || '').trim()
  if (
    !name
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || name.includes('\0')
    || /^[A-Za-z]:/u.test(name)
  ) {
    throw new Error(`Unsafe Bergamot artifact file name: ${rawName}`)
  }
  return name
}

function createBundledBergamotPaths(root = repoRoot, spec = manifest) {
  const cacheDirectory = path.join(root, 'build', 'native-vendor', 'bergamot', `${spec.runtime.release}-${spec.runtime.version}`)
  const destinationDirectory = path.join(root, 'build', 'bergamot')
  const jsLoaderSourcePath = path.join(root, ...String(spec.runtime.jsLoader.localPath).split('/'))
  const bundledModels = spec.bundledModelIds.map((modelId) => {
    const model = spec.models?.[modelId]
    if (!model) {
      throw new Error(`Bundled Bergamot model "${modelId}" is missing from manifest.json`)
    }
    return Object.freeze({
      id: model.id,
      version: model.version,
      files: model.files.map((file) => {
        const safeFileName = normalizeSafeFileName(file.fileName)
        return Object.freeze({
          fileType: file.fileType,
          fileName: safeFileName,
          location: file.location,
          size: file.size,
          sha256: file.sha256,
          cachePath: path.join(cacheDirectory, 'models', model.id, `${model.version}-${safeFileName}`),
          relativeDestination: path.join('models', model.id, safeFileName),
        })
      }),
    })
  })

  const wasmFileName = normalizeSafeFileName(spec.runtime.wasm.fileName)
  const jsFileName = normalizeSafeFileName(spec.runtime.jsLoader.fileName)

  return Object.freeze({
    release: spec.runtime.release,
    runtimeVersion: spec.runtime.version,
    cdnBaseUrl: normalizeBaseUrl(process.env.HBS_BERGAMOT_CDN_URL || spec.cdnBaseUrl),
    cacheDirectory,
    destinationDirectory,
    statePath: path.join(destinationDirectory, 'bundle-state.json'),
    jsLoader: Object.freeze({
      fileName: jsFileName,
      sourcePath: jsLoaderSourcePath,
      size: spec.runtime.jsLoader.size,
      sha256: spec.runtime.jsLoader.sha256,
      relativeDestination: path.join('runtime', jsFileName),
    }),
    wasm: Object.freeze({
      fileName: wasmFileName,
      location: spec.runtime.wasm.location,
      size: spec.runtime.wasm.size,
      sha256: spec.runtime.wasm.sha256,
      cachePath: path.join(cacheDirectory, 'runtime', wasmFileName),
      relativeDestination: path.join('runtime', wasmFileName),
    }),
    bundledModels: Object.freeze(bundledModels),
  })
}

function buildExpectedArtifactsMap(paths) {
  const expected = new Map()
  expected.set(paths.jsLoader.relativeDestination.replaceAll('\\', '/'), {
    size: paths.jsLoader.size,
    sha256: paths.jsLoader.sha256,
  })
  expected.set(paths.wasm.relativeDestination.replaceAll('\\', '/'), {
    size: paths.wasm.size,
    sha256: paths.wasm.sha256,
    isWasm: true,
  })
  for (const model of paths.bundledModels) {
    for (const file of model.files) {
      expected.set(file.relativeDestination.replaceAll('\\', '/'), {
        size: file.size,
        sha256: file.sha256,
      })
    }
  }
  return expected
}

function isPreparedBundledBergamotReady(paths, fsImpl = fs) {
  try {
    if (!fsImpl.existsSync(paths.statePath) || !fsImpl.existsSync(paths.destinationDirectory)) {
      return false
    }
    const state = JSON.parse(fsImpl.readFileSync(paths.statePath, 'utf8'))
    if (
      !state
      || state.schemaVersion !== STATE_SCHEMA_VERSION
      || state.release !== paths.release
      || state.runtimeVersion !== paths.runtimeVersion
      || !state.files
      || typeof state.files !== 'object'
    ) {
      return false
    }
    const expected = buildExpectedArtifactsMap(paths)
    const stateKeys = Object.keys(state.files).sort()
    const expectedKeys = [...expected.keys()].sort()
    if (stateKeys.length !== expectedKeys.length || stateKeys.some((key, index) => key !== expectedKeys[index])) {
      return false
    }
    for (const [relativeKey, spec] of expected.entries()) {
      if (state.files[relativeKey] !== spec.sha256) return false
      const targetPath = path.join(paths.destinationDirectory, ...relativeKey.split('/'))
      if (!fsImpl.existsSync(targetPath)) return false
      const stat = fsImpl.lstatSync(targetPath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== spec.size) return false
      const bytes = fsImpl.readFileSync(targetPath)
      if (spec.isWasm && (bytes.length < 4 || !bytes.subarray(0, 4).equals(WASM_MAGIC))) {
        return false
      }
      if (sha256(bytes) !== spec.sha256) return false
    }
    return true
  } catch {
    return false
  }
}

async function ensureCachedRemoteArtifact(artifact, cdnBaseUrl, { fsImpl, fetchImpl, log }) {
  if (fsImpl.existsSync(artifact.cachePath)) {
    try {
      const cached = fsImpl.readFileSync(artifact.cachePath)
      if (cached.length === artifact.size && sha256(cached) === artifact.sha256) {
        return cached
      }
    } catch {
      // Fall through to re-download when cache read fails.
    }
  }

  const downloadUrl = new URL(String(artifact.location).replace(/^\/+/u, ''), cdnBaseUrl).href
  log(`[bundled-bergamot] downloading ${artifact.fileName} (${(artifact.size / 1024 / 1024).toFixed(1)} MB)...`)
  const response = await fetchImpl(downloadUrl)
  if (!response.ok) {
    throw new Error(`Bergamot download failed (${response.status}): ${downloadUrl}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length !== artifact.size) {
    throw new Error(`Bergamot size mismatch for ${artifact.fileName}: expected ${artifact.size}, received ${bytes.length}`)
  }
  if (sha256(bytes) !== artifact.sha256) {
    throw new Error(`Bergamot SHA-256 mismatch for ${artifact.fileName}`)
  }

  fsImpl.mkdirSync(path.dirname(artifact.cachePath), { recursive: true })
  const tempPath = `${artifact.cachePath}.tmp.${process.pid}`
  fsImpl.rmSync(tempPath, { force: true })
  fsImpl.writeFileSync(tempPath, bytes)
  fsImpl.rmSync(artifact.cachePath, { force: true })
  fsImpl.renameSync(tempPath, artifact.cachePath)
  return bytes
}

async function prepareBundledBergamot({
  root = repoRoot,
  spec = manifest,
  fsImpl = fs,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const paths = createBundledBergamotPaths(root, spec)
  if (isPreparedBundledBergamotReady(paths, fsImpl)) {
    return Object.freeze({
      status: 'reused',
      release: paths.release,
      runtimeVersion: paths.runtimeVersion,
      destinationDirectory: paths.destinationDirectory,
    })
  }

  if (!fsImpl.existsSync(paths.jsLoader.sourcePath)) {
    throw new Error(`Missing local Bergamot JS loader: ${paths.jsLoader.sourcePath}`)
  }
  const jsBytes = fsImpl.readFileSync(paths.jsLoader.sourcePath)
  if (jsBytes.length !== paths.jsLoader.size || sha256(jsBytes) !== paths.jsLoader.sha256) {
    throw new Error(`Bergamot JS loader integrity check failed: ${paths.jsLoader.sourcePath}`)
  }

  const wasmBytes = await ensureCachedRemoteArtifact(paths.wasm, paths.cdnBaseUrl, { fsImpl, fetchImpl, log })
  if (wasmBytes.length < 4 || !wasmBytes.subarray(0, 4).equals(WASM_MAGIC)) {
    throw new Error('Bundled bergamot-translator.wasm is missing WebAssembly magic header')
  }

  const stagedFiles = new Map()
  stagedFiles.set(paths.jsLoader.relativeDestination, { bytes: jsBytes, sha256: paths.jsLoader.sha256 })
  stagedFiles.set(paths.wasm.relativeDestination, { bytes: wasmBytes, sha256: paths.wasm.sha256 })

  for (const model of paths.bundledModels) {
    for (const file of model.files) {
      const bytes = await ensureCachedRemoteArtifact(file, paths.cdnBaseUrl, { fsImpl, fetchImpl, log })
      stagedFiles.set(file.relativeDestination, { bytes, sha256: file.sha256 })
    }
  }

  const parentDir = path.dirname(paths.destinationDirectory)
  fsImpl.mkdirSync(parentDir, { recursive: true })
  const stagingDirectory = path.join(parentDir, `.staging-bergamot-${process.pid}`)
  fsImpl.rmSync(stagingDirectory, { recursive: true, force: true })
  fsImpl.mkdirSync(stagingDirectory, { recursive: true })

  try {
    const stateFiles = {}
    for (const [relativeDestination, entry] of stagedFiles.entries()) {
      const outputPath = path.join(stagingDirectory, relativeDestination)
      fsImpl.mkdirSync(path.dirname(outputPath), { recursive: true })
      fsImpl.writeFileSync(outputPath, entry.bytes)
      stateFiles[relativeDestination.replaceAll('\\', '/')] = entry.sha256
    }

    const stagingStatePath = path.join(stagingDirectory, 'bundle-state.json')
    fsImpl.writeFileSync(stagingStatePath, `${JSON.stringify({
      schemaVersion: STATE_SCHEMA_VERSION,
      release: paths.release,
      runtimeVersion: paths.runtimeVersion,
      bundledModelIds: paths.bundledModels.map((model) => model.id),
      files: stateFiles,
    }, null, 2)}\n`, 'utf8')

    fsImpl.rmSync(paths.destinationDirectory, { recursive: true, force: true })
    fsImpl.renameSync(stagingDirectory, paths.destinationDirectory)

    log(`[bundled-bergamot] prepared Bergamot ${paths.release} (${stagedFiles.size} artifacts)`)
    return Object.freeze({
      status: 'prepared',
      release: paths.release,
      runtimeVersion: paths.runtimeVersion,
      destinationDirectory: paths.destinationDirectory,
    })
  } catch (error) {
    fsImpl.rmSync(stagingDirectory, { recursive: true, force: true })
    throw error
  }
}

module.exports = {
  createBundledBergamotPaths,
  isPreparedBundledBergamotReady,
  normalizeBaseUrl,
  normalizeSafeFileName,
  prepareBundledBergamot,
}

if (require.main === module) {
  prepareBundledBergamot().catch((error) => {
    console.error(`[bundled-bergamot] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
