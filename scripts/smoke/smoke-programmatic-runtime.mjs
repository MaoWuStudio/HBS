// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const directory = path.join(root, '.tmp', 'test-artifacts', `programmatic-runtime-${process.pid}-${Date.now()}`)
// Electron's code root and Host storage must be separate canonical directories.
const application = path.join(directory, 'app')
const relative = path.relative(path.join(root, '.tmp', 'test-artifacts'), directory)
if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid test artifact directory.')
try {
  await mkdir(directory, { recursive: true })
  await build({ absWorkingDir: root, entryPoints: {
    smoke: 'electron/services/tools/programmatic/programmatic-runtime.smoke.ts',
    'programmatic-worker': 'electron/services/tools/programmatic/programmatic-worker.ts',
    'workspace-traversal-worker': 'electron/services/tools/workspace-files/workspace-traversal-worker.ts',
  }, outdir: application, bundle: true, platform: 'node', format: 'cjs', loader: { '.py': 'text' },
  external: ['electron', 'better-sqlite3', 'playwright-core', 'quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'], logLevel: 'silent' })
  const brokerSource = path.join(root, 'build/runtime-command-broker', `win32-${process.arch}`)
  const brokerTarget = path.join(directory, 'build/runtime-command-broker', `win32-${process.arch}`)
  await mkdir(brokerTarget, { recursive: true })
  for (const file of await readdir(brokerSource)) if ((await stat(path.join(brokerSource, file))).isFile()) await copyFile(path.join(brokerSource, file), path.join(brokerTarget, file))
  if (process.argv.includes('--production-worker')) {
    // Vite shares CJS helpers between Main and the worker. Stage the complete
    // adjacent JS artifact set instead of assuming the entry is standalone.
    const production = path.join(root, 'dist-electron')
    for (const file of await readdir(production)) if (file.endsWith('.js')) await copyFile(path.join(production, file), path.join(application, file))
  }
  const env = { ...process.env }
  env.LOCALAPPDATA = path.join(directory, 'local-app-data')
  await mkdir(env.LOCALAPPDATA, { recursive: true })
  delete env.ELECTRON_RUN_AS_NODE
  const code = await new Promise((resolve, reject) => {
    const child = spawn(require('electron'), [path.join(application, 'smoke.js'), ...process.argv.slice(2).filter(arg => arg === '--json-only')], { cwd: root, env, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (code !== 0) throw new Error(`Programmatic runtime smoke exited ${code}.`)
  console.log(JSON.stringify({ workerBytes: (await stat(path.join(application, 'programmatic-worker.js'))).size,
    wasmBytes: (await stat(require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'))).size }))
} finally {
  // Only this invocation's directory, resolved under the repository test-artifact root.
  if (process.argv.includes('--keep-artifacts')) console.log(JSON.stringify({ retainedArtifacts: directory }))
  else await rm(directory, { recursive: true, force: true })
}
