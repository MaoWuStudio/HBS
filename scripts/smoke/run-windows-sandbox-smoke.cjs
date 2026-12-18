// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs')
const path = require('node:path')

const { createBuildPlan } = require('../build/build-runtime-command-broker.cjs')
const { ensureNativeRuntimePlan } = require('../build/ensure-native-runtime.cjs')
const { runVitest } = require('../run-vitest.cjs')

const repoRoot = path.resolve(__dirname, '../..')
const smokeFile = 'electron/services/tools/runtime-command/runtime-command-windows-sandbox-smoke.spec.ts'
const persistentHostChangesFlag = '--accept-persistent-host-changes'
const persistentHostChangesWarning = '[windows-sandbox-smoke] This opt-in test prompts for UAC and creates or refreshes production HBS-owned fixed accounts, the sandbox group, Firewall/WFP rules, ACLs, and durable state. HBS has no general uninstall for these objects. Close HBS and all native sandbox commands before starting, and keep them closed for the entire run. The test has no cross-process lifecycle lease.'

function runWindowsSandboxSmoke(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (platform !== 'win32') {
    console.log('[windows-sandbox-smoke] SKIP native_runtime_non_windows')
    return 0
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Windows sandbox smoke does not support architecture: ${arch}`)
  }
  if (options.acceptPersistentHostChanges !== true) {
    throw new Error(
      `Windows sandbox smoke requires ${persistentHostChangesFlag} before any build or test. `
      + 'It creates or refreshes production HBS-owned fixed accounts and the sandbox group, '
      + 'Firewall/WFP rules, ACLs, and durable state; HBS has no general uninstall for these objects.',
    )
  }
  const exists = options.exists ?? fs.existsSync
  const ensure = options.ensure ?? (() => ensureNativeRuntimePlan(createBuildPlan({
    platform,
    arch,
    hostArch: process.arch,
  }), { log: console.log }))
  const run = options.run ?? runVitest
  console.warn(persistentHostChangesWarning)
  ensure()
  const stagedRoot = path.join(repoRoot, 'build', 'runtime-command-broker', `win32-${arch}`)
  for (const fileName of [
    'hbs-runtime-command-broker.exe',
    'hbs-runtime-command-runner.exe',
    'hbs-windows-sandbox-setup.exe',
    'hbs-runtime-command-broker.manifest.json',
  ]) {
    const artifactPath = path.join(stagedRoot, fileName)
    if (!exists(artifactPath)) {
      throw new Error(`Windows sandbox smoke artifact is unavailable: ${artifactPath}`)
    }
  }
  process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE = '1'
  return run([smokeFile])
}

if (require.main === module) {
  try {
    process.exitCode = runWindowsSandboxSmoke({
      acceptPersistentHostChanges: process.argv.slice(2).includes(persistentHostChangesFlag),
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = { runWindowsSandboxSmoke }
