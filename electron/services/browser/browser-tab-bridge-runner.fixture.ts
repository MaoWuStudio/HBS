// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { expect } from 'vitest'

export interface SharedBrowserBridgeRunner {
  run(mode?: string): Promise<void>
  dispose(): Promise<void>
}

export async function createSharedBrowserBridgeRunner(): Promise<SharedBrowserBridgeRunner> {
  const project = path.resolve('.')
  const parent = path.join(project, '.tmp/test-artifacts')
  await fs.mkdir(parent, { recursive: true })
  const buildDir = await fs.mkdtemp(path.join(parent, 'browser-tab-bridge-build-'))
  const runner = path.join(buildDir, 'main.cjs')
  await buildBrowserFixture(buildDir, path.join(project, 'electron/services/browser/browser-tab-bridge.fixture.ts'), runner)

  return {
    async run(mode?: string) {
      await runBrowserBridgeFixture(mode, runner)
    },
    async dispose() {
      if (path.dirname(buildDir) === parent) {
        await fs.rm(buildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
      }
    },
  }
}

export async function runBrowserBridgeFixture(mode?: string, prebuiltRunner?: string) {
  const project = path.resolve('.')
  const parent = path.join(project, '.tmp/test-artifacts')
  await fs.mkdir(parent, { recursive: true })
  const directory = await fs.mkdtemp(path.join(parent, 'browser-tab-bridge-'))
  await fs.mkdir(path.join(directory, 'user-data'))
  try {
    const runner = prebuiltRunner ?? path.join(directory, 'main.cjs')
    if (!prebuiltRunner) {
      await buildBrowserFixture(directory, path.join(project, 'electron/services/browser/browser-tab-bridge.fixture.ts'), runner)
    }
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    let failure: unknown
    try { await promisify(execFile)(process.execPath, [runner, directory, path.join(project, 'build/plugins/browser-control'), ...(mode ? [mode] : [])], { cwd: directory, env, windowsHide: true, timeout: 130_000 }) }
    catch (error) { failure = `${String(error)}\n${JSON.stringify(error)}` }
    const result: unknown = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch((error: unknown) => { throw new AggregateError([failure, error], String(failure)) }))
    expect(result, `${String(failure ?? '')}\n${JSON.stringify(result)}`).toMatchObject({ ok: true })
  } finally {
    if (process.env.HBS_BROWSER_TEST_KEEP_ARTIFACTS === '1') console.info(`Browser test artifacts: ${directory}`)
    else if (path.dirname(directory) === parent) await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
  }
}

export async function buildBrowserFixture(directory: string, entryFile: string, runner: string) {
  const project = path.resolve('.')
  await build({ entryPoints: [entryFile], outfile: runner, bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'better-sqlite3', 'playwright-core'], loader: { '.py': 'text' }, tsconfig: path.join(project, 'tsconfig.json'), plugins: [{
    name: 'fixture-raw-sources',
    setup(builder) {
      builder.onResolve({ filter: /\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'fixture-raw' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture-raw' }, async args => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'text' }))
    },
  }, {
    name: 'isolated-session-security-fixture',
    setup(builder) {
      builder.onResolve({ filter: /(?:^|\/)session-security-instance$/ }, () => ({ path: 'session-security-fixture', namespace: 'browser-test' }))
      builder.onLoad({ filter: /.*/, namespace: 'browser-test' }, () => ({ loader: 'ts', resolveDir: project, contents: `import {sessionSecurityInstanceModuleStub as stub} from ${JSON.stringify(path.join(project, 'electron/services/tools/permissions/test-support/session-security-instance-stub.ts'))}; export const {captureHbsSessionSecurityInstanceSnapshot,isIssuedHbsSessionSecurityInstanceSnapshot,revalidateHbsSessionSecurityInstanceSnapshot}=stub;` }))
    },
  }] })
  await build({
    entryPoints: {
      'programmatic-worker': path.join(project, 'electron/services/tools/programmatic/programmatic-worker.ts'),
      'wal-checkpoint-worker': path.join(project, 'electron/services/persistence/database/wal-checkpoint-worker.ts'),
      'session-compression-worker': path.join(project, 'electron/services/persistence/database/session-compression-worker.ts'),
    },
    outdir: directory,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['better-sqlite3', 'esbuild', 'quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'],
  })
}
