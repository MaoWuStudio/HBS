// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

describe('provider adapter Electron worker and loopback integration', () => {
  it('runs the shipped worker entry in Electron and retires request-scoped processes after failures and aborts', async () => {
    const project = process.cwd(), parent = path.join(project, '.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(parent, 'provider-adapter-worker-'))
    try {
      await build({
        absWorkingDir: project,
        entryPoints: {
          main: 'electron/services/providers/adapters/test-support/provider-adapter-worker.fixture.ts',
          'programmatic-worker': 'electron/services/tools/programmatic/programmatic-worker.ts',
        },
        outdir: directory,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'],
      })
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const { stdout } = await promisify(execFile)(process.execPath, [path.join(directory, 'main.js')], { env, cwd: directory, timeout: 25000, windowsHide: true })
      expect(stdout).toContain('Pure protocol worker verified')
    } finally { if (path.dirname(directory) === parent) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  }, 30000)

  it('uses an installed adapter through configure_provider, Host credentials, the SDK and real SSE tool continuation', async () => {
    const project = process.cwd(), parent = path.join(project, '.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(parent, 'provider-adapter-loopback-'))
    try {
      await fs.mkdir(path.join(directory, 'profile'))
      await build({
        absWorkingDir: project,
        entryPoints: {
          main: 'electron/services/providers/adapters/test-support/provider-adapter-loopback.fixture.ts',
          'programmatic-worker': 'electron/services/tools/programmatic/programmatic-worker.ts',
          'session-compression-worker': 'electron/services/persistence/database/session-compression-worker.ts',
        },
        outdir: directory,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        tsconfig: path.join(project, 'tsconfig.json'),
        loader: { '.py': 'text' },
        external: ['electron', 'better-sqlite3', 'playwright-core', 'quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'],
        plugins: [{
          name: 'isolated-session-authority',
          setup(builder) {
            builder.onResolve({ filter: /\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'fixture-raw' }))
            builder.onLoad({ filter: /.*/, namespace: 'fixture-raw' }, async args => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'text' }))
            builder.onResolve({ filter: /(?:^|\/)session-security-instance$/ }, () => ({ path: 'session', namespace: 'loopback-test' }))
            builder.onLoad({ filter: /.*/, namespace: 'loopback-test' }, () => ({
              loader: 'ts',
              resolveDir: project,
              contents: `import {sessionSecurityInstanceModuleStub as stub} from ${JSON.stringify(path.join(project, 'electron/services/tools/permissions/test-support/session-security-instance-stub.ts'))}; export const {captureHbsSessionSecurityInstanceSnapshot,isIssuedHbsSessionSecurityInstanceSnapshot,revalidateHbsSessionSecurityInstanceSnapshot}=stub;`,
            }))
          },
        }],
      })
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      try {
        await promisify(execFile)(process.execPath, [path.join(directory, 'main.js')], { cwd: directory, env, windowsHide: true, timeout: 60_000 })
      } catch (error) {
        const report = await fs.readFile(path.join(directory, 'result.json'), 'utf8').catch(() => undefined)
        throw new Error(report ?? String(error), { cause: error })
      }
      const report = JSON.parse(await fs.readFile(path.join(directory, 'result.json'), 'utf8'))
      expect(report).toMatchObject({ ok: true, streaming: 4, nonStreaming: 2, heldRequests: 1, unexpectedRoutes: 0 })
      expect(report.catalogRequests).toEqual(['/v1/inventory/models', '/v1/inventory/models?cursor=page%2F2%26debug%3D1'])
    } finally { if (path.dirname(directory) === parent) await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  }, 75_000)
})
