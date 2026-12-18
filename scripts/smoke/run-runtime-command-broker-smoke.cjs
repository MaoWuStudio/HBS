// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs')
const path = require('node:path')

const { runVitest } = require('../run-vitest.cjs')

const repoRoot = path.resolve(__dirname, '../..')
const smokeFile = 'electron/services/tools/runtime-command/runtime-command-broker-roundtrip-smoke.ts'

function runRuntimeCommandBrokerSmoke(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const exists = options.exists ?? fs.existsSync
  const run = options.run ?? runVitest

  if (platform !== 'win32') {
    console.log('[runtime-command-broker-smoke] SKIP native_runtime_non_windows')
    return 0
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`runtime command broker smoke does not support architecture: ${arch}`)
  }

  const stagedRoot = path.join(repoRoot, 'build', 'runtime-command-broker', `win32-${arch}`)
  const requiredArtifacts = [
    path.join(stagedRoot, 'hbs-runtime-command-broker.exe'),
    path.join(stagedRoot, 'hbs-runtime-command-broker.manifest.json'),
  ]
  for (const artifactPath of requiredArtifacts) {
    if (!exists(artifactPath)) {
      throw new Error(`runtime command broker smoke artifact is unavailable: ${artifactPath}`)
    }
  }

  process.env.HBS_RUNTIME_COMMAND_BROKER_ROUNDTRIP_SMOKE = '1'
  return run([smokeFile])
}

if (require.main === module) {
  try {
    process.exitCode = runRuntimeCommandBrokerSmoke()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = { runRuntimeCommandBrokerSmoke }
