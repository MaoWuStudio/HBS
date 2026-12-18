// SPDX-License-Identifier: MPL-2.0
const { runVitest } = require('../run-vitest.cjs')

const smokeFile = 'electron/services/providers/auth/provider-auth-store-windows-acl-smoke.ts'

function runProviderAuthAclSmoke(options = {}) {
  const platform = options.platform ?? process.platform
  const run = options.run ?? runVitest

  if (platform !== 'win32') {
    console.log('[provider-auth-acl-smoke] SKIP non_windows')
    return 0
  }

  process.env.HBS_PROVIDER_AUTH_ACL_SMOKE = '1'
  return run([smokeFile, '--maxWorkers=1', '--fileParallelism=false'])
}

if (require.main === module) {
  try {
    process.exitCode = runProviderAuthAclSmoke()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = { runProviderAuthAclSmoke }
