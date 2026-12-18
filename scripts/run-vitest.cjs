// SPDX-License-Identifier: MPL-2.0
const childProcess = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = fs.realpathSync.native(path.resolve(__dirname, '..'))
const vitestPackagePath = require.resolve('vitest/package.json')
const vitestPackage = JSON.parse(fs.readFileSync(vitestPackagePath, 'utf8'))
const vitestBin = typeof vitestPackage.bin === 'string'
  ? vitestPackage.bin
  : vitestPackage.bin?.vitest
const electronExecutable = require('electron')

function resolvePackageFile(packagePath, relativeFile, label) {
  if (typeof relativeFile !== 'string' || !relativeFile.trim()) {
    throw new Error(`${label} entry is unavailable`)
  }
  const packageDirectory = path.dirname(packagePath)
  const resolved = path.resolve(packageDirectory, relativeFile)
  const relative = path.relative(packageDirectory, resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(resolved)) {
    throw new Error(`${label} entry is invalid`)
  }
  return resolved
}

function canonicalExistingDirectory(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const canonicalPath = fs.realpathSync.native(path.resolve(value))
    return fs.statSync(canonicalPath).isDirectory() ? canonicalPath : undefined
  } catch {
    return undefined
  }
}

function electronNodeEnvironment(environment = process.env) {
  const canonicalTempRoot = canonicalExistingDirectory(environment.TEMP)
    ?? canonicalExistingDirectory(environment.TMP)
    ?? canonicalExistingDirectory(environment.TMPDIR)
  return {
    ...environment,
    ...(canonicalTempRoot
      ? {
          TEMP: canonicalTempRoot,
          TMP: canonicalTempRoot,
          TMPDIR: canonicalTempRoot,
        }
      : {}),
    ELECTRON_RUN_AS_NODE: '1',
    HBS_VITEST_RUNTIME: 'electron-node',
  }
}

function childFailureDetails(result) {
  return [
    result.error instanceof Error ? result.error.message : '',
    typeof result.stdout === 'string' ? result.stdout.trim() : '',
    typeof result.stderr === 'string' ? result.stderr.trim() : '',
  ].filter(Boolean).join('\n').slice(0, 4_000)
}

function probeElectronNativeRuntime(environment) {
  const probe = childProcess.spawnSync(electronExecutable, [
    '-e',
    [
      "const Database = require('better-sqlite3')",
      "const database = new Database(':memory:')",
      "const row = database.prepare('SELECT 1 AS ok').get()",
      'database.close()',
      "if (row?.ok !== 1 || !process.versions.electron) process.exit(2)",
      'process.stdout.write(JSON.stringify({',
      '  electron: process.versions.electron,',
      '  node: process.versions.node,',
      '  modules: process.versions.modules,',
      '}))',
    ].join('\n'),
  ], {
    cwd: repoRoot,
    env: environment,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (probe.status !== 0 || probe.error) {
    const details = childFailureDetails(probe)
    throw new Error([
      'Electron native test runtime is not ready.',
      'Run npm run rebuild:native and retry.',
      details,
    ].filter(Boolean).join('\n'))
  }
  let versions
  try {
    versions = JSON.parse(probe.stdout)
  } catch {
    throw new Error('Electron native test runtime returned an invalid probe result')
  }
  if (
    typeof versions?.electron !== 'string'
    || typeof versions.node !== 'string'
    || typeof versions.modules !== 'string'
  ) {
    throw new Error('Electron native test runtime returned incomplete version facts')
  }
  return versions
}

function runVitest(argv = process.argv.slice(2)) {
  if (typeof electronExecutable !== 'string' || !fs.existsSync(electronExecutable)) {
    throw new Error('Electron executable is unavailable')
  }
  const vitestCli = resolvePackageFile(vitestPackagePath, vitestBin, 'Vitest')
  const environment = electronNodeEnvironment()
  const versions = probeElectronNativeRuntime(environment)
  console.log(
    `[test-runtime] Electron ${versions.electron}; Node ${versions.node}; ABI ${versions.modules}`,
  )
  const result = childProcess.spawnSync(electronExecutable, [
    vitestCli,
    'run',
    '--config',
    path.join(repoRoot, 'vitest.config.mjs'),
    ...argv,
  ], {
    cwd: repoRoot,
    env: environment,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status === null) {
    throw new Error(`Vitest terminated without an exit status${result.signal ? ` (${result.signal})` : ''}`)
  }
  return result.status
}

if (require.main === module) {
  try {
    process.exitCode = runVitest()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = {
  electronNodeEnvironment,
  resolvePackageFile,
  runVitest,
}
