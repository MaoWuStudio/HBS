// SPDX-License-Identifier: MPL-2.0
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '../..')
const ready = (result) => !result.error && result.status === 0

function probe(electron, nativeBinding) {
  const options = nativeBinding ? `, ${JSON.stringify({ nativeBinding })}` : ''
  const source = [
    'try {',
    "const Database = require('better-sqlite3')",
    `const database = new Database(':memory:'${options})`,
    "const row = database.prepare('SELECT 1 AS ok').get()",
    'database.close()',
    'if (row?.ok !== 1 || !process.versions.electron) process.exit(1)',
    '} catch (error) { console.error(error.stack || error); process.exit(1) }',
  ].join('\n')
  return spawnSync(electron, ['-e', source], {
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
  try {
    for (const name of ['lib', 'src', 'deps', 'binding.gyp', 'package.json', 'prebuilds']) {
      const source = path.join(moduleRoot, name)
      if (name === 'prebuilds' && !fs.existsSync(source)) continue
      fs.cpSync(source, path.join(staging, name), { recursive: true })
    }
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
      assertReady(probe(electron), 'Electron SQLite is still unavailable after rebuilding.')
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
      fs.rmSync(staging, { recursive: true, force: true })
    }
  } catch (error) {
    failure = new AggregateError([failure, error].filter(Boolean), `SQLite recovery cleanup failed at ${staging}.`)
  }
  if (failure) throw failure
}

/** Rebuild only when the installed module cannot actually run in Electron. */
function ensureElectronNative(forceRebuild) {
  const electron = require('electron')
  if (!forceRebuild && ready(probe(electron))) {
    console.log('[electron-native] SQLite ready; reusing the installed Electron module')
    return
  }
  console.log('[electron-native] Rebuilding and verifying SQLite for Electron')
  rebuildElectronNative(electron)
  console.log('[electron-native] Rebuilt and verified SQLite in Electron')
}

if (require.main === module) {
  try { ensureElectronNative(process.argv.includes('--rebuild')) }
  catch (error) { console.error(error); process.exitCode = 1 }
}
