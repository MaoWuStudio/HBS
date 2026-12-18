// SPDX-License-Identifier: MPL-2.0
import os from 'node:os'

const repoRootUrl = new URL('.', import.meta.url)
const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
const fastMaxWorkers = Math.min(14, Math.max(4, cpuCount - 1))
// Integration workers also run external Git, bundler and Electron processes.
const integrationMaxWorkers = Math.min(6, Math.max(4, Math.floor(cpuCount / 4)))
const srcRootUrl = new URL('./src', repoRootUrl)
const sharedRootUrl = new URL('./shared', repoRootUrl)
const frontendApiRootUrl = new URL('./packages/frontend-api/src', repoRootUrl)
const harnessCoreRootUrl = new URL('./packages/harness-core/src/index.ts', repoRootUrl)
const pathSeparator = process.platform === 'win32' ? '\\' : '/'
const tempRoot = (process.env.TEMP || process.env.TMP || '.tmp').replace(/[\\/]+$/, '')
const runtimeCommandBrokerRoundtripSmoke = process.env.HBS_RUNTIME_COMMAND_BROKER_ROUNDTRIP_SMOKE === '1'
const windowsSandboxOsSmoke = process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE === '1'
const providerAuthAclSmoke = process.env.HBS_PROVIDER_AUTH_ACL_SMOKE === '1'

function fileUrlPath(url) {
  const pathname = decodeURIComponent(url.pathname)
  if (process.platform === 'win32') {
    return pathname
      .replace(/^\/([A-Za-z]:\/)/, '$1')
      .replace(/\//g, '\\')
  }
  return pathname
}

const integrationPatterns = [
  '**/*.integration.test.ts',
  'scripts/smoke/anchored-popup-electron.test.mjs',
  'scripts/smoke/browser-control-mcp.test.mjs',
]

export default {
  cacheDir: `${tempRoot}${pathSeparator}hbs-vitest-cache`,
  resolve: {
    alias: {
      '@': fileUrlPath(srcRootUrl),
      '@shared': fileUrlPath(sharedRootUrl),
      '@hongbaoshu/ai': fileUrlPath(new URL('./packages/ai/src/index.ts', repoRootUrl)),
      '@hongbaoshu/frontend-api': fileUrlPath(frontendApiRootUrl),
      '@hongbaoshu/harness-core': fileUrlPath(harnessCoreRootUrl),
    },
  },
  test: {
    maxWorkers: fastMaxWorkers,
    exclude: [
      '**/node_modules/**',
      '**/.git/**',
      '.tmp/**',
      'build/**',
      'dist/**',
      'dist-electron/**',
      'release/**',
    ],
    css: {
      include: [/\?(?:raw|inline)$/u],
    },
    ...(windowsSandboxOsSmoke
      ? { testTimeout: 30 * 60_000, hookTimeout: 30 * 60_000 }
      : runtimeCommandBrokerRoundtripSmoke
        ? { testTimeout: 30_000, hookTimeout: 30_000 }
        : providerAuthAclSmoke
          ? { testTimeout: 30_000, hookTimeout: 30_000 }
          : {}),
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: [
            'src/**/*.test.ts',
            'electron/**/*.test.ts',
            'plugins/**/*.test.ts',
            'shared/**/*.test.ts',
            'scripts/**/*.test.mjs',
            ...(runtimeCommandBrokerRoundtripSmoke
              ? ['electron/services/tools/runtime-command/runtime-command-broker-roundtrip-smoke.ts']
              : []),
            ...(windowsSandboxOsSmoke
              ? ['electron/services/tools/runtime-command/runtime-command-windows-sandbox-smoke.spec.ts']
              : []),
            ...(providerAuthAclSmoke
              ? ['electron/services/providers/auth/provider-auth-store-windows-acl-smoke.ts']
              : []),
          ],
          exclude: integrationPatterns,
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: [
            'src/**/*.test.tsx',
            'plugins/**/*.test.tsx',
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          environment: 'node',
          include: integrationPatterns,
          maxWorkers: integrationMaxWorkers,
          sequence: {
            groupOrder: 1,
          },
        },
      },
    ],
  },
}
