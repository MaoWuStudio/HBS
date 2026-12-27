// SPDX-License-Identifier: MPL-2.0
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '../..')
const ready = (result) => !result.error && result.status === 0

// better-sqlite3 13.2.0 ships SQLite 3.54.1. Keep its defines.gypi and replace
// only the source files in staging. See third_party/sqlite/generate.py.
function stageSqliteSource(staging) {
  const { version } = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'))
  if (version !== '13.2.0') throw new Error(`Review the SQLite source override for better-sqlite3 ${version}.`)
  const archive = fs.readFileSync(path.join(repoRoot, 'third_party/sqlite/sqlite-3.55.0.zip'))
  if (createHash('sha256').update(archive).digest('hex') !== '5ce32bc5f0289e6078de982f2afc6a85be13f5bb17e6d476a54a3f504de9e63f') {
    throw new Error('Unexpected SQLite 3.55.0 source archive checksum.')
  }
  const files = require('fflate').unzipSync(archive)
  for (const name of ['sqlite3.c', 'sqlite3.h', 'sqlite3ext.h']) {
    fs.writeFileSync(path.join(staging, 'deps/sqlite3', name), files[name])
  }
}

function probe(electron, ...options) {
  const args = [path.join(__dirname, 'probe-electron-sqlite.cjs'), ...options]
  return spawnSync(electron, args, {
    cwd: repoRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
  })
}

function assertReady(result, message) {
  if (!ready(result)) {
    const detail = result.error?.message || result.stderr?.trim() || `exit status ${result.status}`
    throw new Error(`${message} ${detail}`, { cause: result.error })
  }
}

function rebuildElectronNative(electron) {
  const moduleRoot = path.dirname(require.resolve('better-sqlite3/package.json'))
  const temporaryRoot = path.join(repoRoot, '.tmp')
  fs.mkdirSync(temporaryRoot, { recursive: true })
  const staging = fs.mkdtempSync(path.join(temporaryRoot, 'sqlite-rebuild-'))
  let retainOriginal = false
  let failure
  let installed
  try {
    for (const name of ['lib', 'src', 'deps', 'binding.gyp', 'package.json']) {
      const source = path.join(moduleRoot, name)
      fs.cpSync(source, path.join(staging, name), { recursive: true })
    }
    stageSqliteSource(staging)
    const addonRoot = path.dirname(require.resolve('node-addon-api/package.json', { paths: [moduleRoot] }))
    fs.cpSync(addonRoot, path.join(staging, 'node_modules/node-addon-api'), { recursive: true })
    const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js', {
      paths: [path.dirname(require.resolve('@electron/rebuild'))],
    })
    const environment = { ...process.env }
    if (!process.versions?.electron) delete environment.ELECTRON_RUN_AS_NODE
    let devdir = path.join(repoRoot, 'build', 'native-vendor', 'electron-gyp')
    try {
      fs.mkdirSync(devdir, { recursive: true })
      // fs.access(W_OK) does not check Windows directory ACLs.
      fs.rmdirSync(fs.mkdtempSync(path.join(devdir, '.write-probe-')))
    } catch {
      devdir = path.join(staging, '.electron-gyp')
    }
    const rebuild = spawnSync(process.execPath, [
      nodeGyp, 'rebuild', '--release', '--force_build=1', '--runtime=electron',
      `--target=${require('electron/package.json').version}`, `--dist-url=${process.env.ELECTRON_HEADERS_MIRROR?.trim() || 'https://www.electronjs.org/headers'}`,
      `--devdir=${devdir}`,
    ], { cwd: staging, env: environment, stdio: 'inherit', windowsHide: true })
    assertReady(rebuild, 'Electron SQLite source rebuild failed.')
    const candidate = path.join(staging, 'build/Release/better_sqlite3.node')
    assertReady(probe(electron, candidate), 'Electron SQLite source-build candidate is unavailable.')

    // better-sqlite3 13.2+ selects build/Debug, then build/Release, then bundled prebuild.
    // Publish to that selected path only after the staged binary passes in Electron.
    const { getPrebuildPath } = require(path.join(moduleRoot, 'lib/binding.js'))
    const debug = path.join(moduleRoot, 'build/Debug/better_sqlite3.node')
    const release = path.join(moduleRoot, 'build/Release/better_sqlite3.node')
    const destination = fs.existsSync(debug)
      ? debug
      : fs.existsSync(release)
        ? release
        : getPrebuildPath() || release
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    const original = path.join(staging, 'original.node')
    const hadOriginal = fs.existsSync(destination)
    if (hadOriginal) fs.copyFileSync(destination, original)
    const pending = `${destination}.${path.basename(staging)}.tmp`
    let published = false
    try {
      fs.copyFileSync(candidate, pending, fs.constants.COPYFILE_EXCL)
      fs.renameSync(pending, destination)
      published = true
      installed = probe(electron)
      assertReady(installed, 'Electron SQLite is still unavailable after rebuilding.')
    } catch (error) {
      if (published) {
        try {
          if (hadOriginal) {
            fs.copyFileSync(original, pending, fs.constants.COPYFILE_EXCL)
            fs.renameSync(pending, destination)
          } else fs.unlinkSync(destination)
        } catch (rollbackError) {
          retainOriginal = hadOriginal
          const detail = hadOriginal
            ? `could not restore ${destination}; original retained at ${original}`
            : `could not remove the newly published binary at ${destination}`
          throw new AggregateError([error, rollbackError],
            `SQLite recovery failed and ${detail}.`)
        }
      }
      throw error
    } finally {
      fs.rmSync(pending, { force: true })
    }
  } catch (error) {
    failure = error
  }
  try {
    if (!retainOriginal) {
      if (path.dirname(staging) !== temporaryRoot) throw new Error('Unexpected SQLite rebuild staging path')
      // Windows may briefly retain a handle after the candidate probe exits.
      fs.rmSync(staging, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    }
  } catch (error) {
    failure = new AggregateError([failure, error].filter(Boolean), `SQLite recovery cleanup failed at ${staging}.`)
  }
  if (failure) throw failure
  return installed
}

/** Verify the engine loaded by Electron, including previously cached prebuilds. */
function ensureElectronNative(forceRebuild = false) {
  const electron = require('electron')
  let result = forceRebuild ? undefined : probe(electron)
  if (!result || !ready(result)) {
    console.log('[electron-native] Rebuilding and verifying SQLite for Electron')
    result = rebuildElectronNative(electron)
  }
  const { sqlite, fts5, electron: version } = JSON.parse(result.stdout)
  console.log(`[electron-native] Electron ${version}, SQLite ${sqlite}, FTS5 ${fts5 ? 'enabled' : 'disabled'}`)
}

function verifyPackagedSqlite(resources) {
  const electron = process.versions.electron ? process.execPath : require('electron')
  const result = probe(electron, '--packaged', path.resolve(resources, 'app.asar'))
  assertReady(result, 'Packaged SQLite failed verification.')
  console.log(`[electron-native] Packaged SQLite ${JSON.parse(result.stdout).sqlite}`)
}

module.exports = { ensureElectronNative, verifyPackagedSqlite }

if (require.main === module) {
  try { ensureElectronNative(process.argv.includes('--rebuild')) }
  catch (error) { console.error(error); process.exitCode = 1 }
}
