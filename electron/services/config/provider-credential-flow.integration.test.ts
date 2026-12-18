// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

describe('provider credential flow end-to-end integration', () => {
  it('imports browser, file and download credentials through Core tools and verifies actual SDK tool continuation', async () => {
    const project = path.resolve('.')
    const parent = path.join(project, '.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const directory = await mkdtemp(path.join(parent, 'provider-credential-flow-'))
    try {
      await mkdir(path.join(directory, 'user-data'))
      const runner = path.join(directory, 'main.cjs')
      await build({
        entryPoints: [path.join(project, 'electron/services/config/provider-credential-flow.fixture.ts')],
        outfile: runner,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core'],
        loader: { '.py': 'text' },
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [{
          name: 'isolated-session-authority',
          setup(builder) {
            builder.onResolve({ filter: /\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'fixture-raw' }))
            builder.onLoad({ filter: /.*/, namespace: 'fixture-raw' }, async args => ({ contents: await readFile(args.path, 'utf8'), loader: 'text' }))
            builder.onResolve({ filter: /(?:^|\/)session-security-instance$/ }, () => ({ path: 'session-security-fixture', namespace: 'credential-test' }))
            builder.onLoad({ filter: /.*/, namespace: 'credential-test' }, () => ({
              loader: 'ts',
              resolveDir: project,
              contents: `import {sessionSecurityInstanceModuleStub as stub} from ${JSON.stringify(path.join(project, 'electron/services/tools/permissions/test-support/session-security-instance-stub.ts'))}; export const {captureHbsSessionSecurityInstanceSnapshot,isIssuedHbsSessionSecurityInstanceSnapshot,revalidateHbsSessionSecurityInstanceSnapshot}=stub;`,
            }))
          },
        }],
      })
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      let failed = false
      try {
        await promisify(execFile)(process.execPath, [runner, directory, path.join(project, 'build/plugins/browser-control')], {
          cwd: project, env, windowsHide: true, timeout: 70_000,
        })
      } catch { failed = true }
      const result = JSON.parse(await readFile(path.join(directory, 'report.json'), 'utf8'))
      expect({ ...result, failed }, JSON.stringify(result)).toMatchObject({ ok: true, failed: false })
    } finally {
      if (path.dirname(directory) === parent) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 85_000)
})
