// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'linux') throw new Error('Build hbs-headless on Linux in the WSL ext4 workspace.')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const outdir = path.resolve(process.argv[2] ?? path.join(root, '.tmp/headless/app'))
if (root.startsWith('/mnt/')) throw new Error('The build source must reside on the native Linux filesystem.')
const overrideCommit = process.env.HBS_SOURCE_COMMIT
if (overrideCommit && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(overrideCommit)) {
  throw new Error('Invalid HBS_SOURCE_COMMIT for source snapshot')
}
const gitRoot = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' })
const hasSourceGit = gitRoot.status === 0 && path.resolve(gitRoot.stdout.trim()) === root
const sourceCommit = hasSourceGit
  ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  : overrideCommit
if (!sourceCommit) throw new Error('Building an exported snapshot requires HBS_SOURCE_COMMIT')
if (overrideCommit && overrideCommit !== sourceCommit) throw new Error('HBS_SOURCE_COMMIT differs from the Git checkout')
const sourceDirty = hasSourceGit
  ? Boolean(execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim())
  : null
await mkdir(outdir, { recursive: true })
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
  define: { __HBS_HEADLESS__: 'true' },
  plugins: [{ name: 'hbs-native-raw-assets', setup(builder) {
    builder.onResolve({ filter: /\?raw$/ }, async args => {
      const resolved = await builder.resolve(args.path.slice(0, -4), { resolveDir: args.resolveDir, kind: args.kind })
      if (resolved.errors.length) return { errors: resolved.errors }
      if (resolved.external || !path.isAbsolute(resolved.path)) throw new Error(`Raw asset must resolve locally: ${args.path}`)
      return { path: resolved.path, namespace: 'hbs-raw' }
    })
    builder.onLoad({ filter: /.*/, namespace: 'hbs-raw' }, async args => ({
      contents: (await readFile(args.path, 'utf8')).replace(/\r\n?/g, '\n'), loader: 'text',
    }))
  } }],
  banner: { js: "import { createRequire as __hbsCreateRequire } from 'node:module'; import { fileURLToPath as __hbsFileURLToPath } from 'node:url'; import { dirname as __hbsDirname } from 'node:path'; const require = __hbsCreateRequire(import.meta.url); const __filename = __hbsFileURLToPath(import.meta.url); const __dirname = __hbsDirname(__filename);" },
  loader: { '.py': 'text' },
  alias: { '@shared': path.join(root, 'shared'), '@hongbaoshu/harness-core': path.join(root, 'packages/harness-core/src/index.ts'),
    '@hongbaoshu/ai': path.join(root, 'packages/ai/src/index.ts'),
    '@hongbaoshu/frontend-api/plugin': path.join(root, 'packages/frontend-api/src/plugin.ts'),
    '@hongbaoshu/frontend-api/experimental': path.join(root, 'packages/frontend-api/src/experimental/index.ts'),
    '@hongbaoshu/frontend-api': path.join(root, 'packages/frontend-api/src/index.ts') },
  sourcemap: true, logLevel: 'info', tsconfig: path.join(root, 'tsconfig.json') }
const entry = 'main.js'
const workerSources = [
  'electron/services/tools/programmatic/programmatic-worker.ts',
  'electron/services/tools/runtime-command/linux-command-worker.ts',
  'electron/services/persistence/database/wal-checkpoint-worker.ts',
  'electron/services/persistence/database/session-compression-worker.ts',
  'electron/services/persistence/renderer-tool-result-worker.ts',
  'electron/services/persistence/session-image-preview-worker.ts',
  'electron/services/persistence/renderer-history-worker.ts',
  'electron/services/persistence/agent-usage-worker.ts',
  'electron/services/persistence/storage-summary-worker.ts',
  'electron/services/tools/workspace-files/workspace-traversal-worker.ts',
]
const targets = [
  { source: 'electron/headless/main.ts', output: entry },
  ...workerSources.map(source => ({ source, output: path.basename(source, '.ts') + '.js' })),
]
const files = []
for (const target of targets) {
  const result = await build({ ...common, metafile: true, absWorkingDir: root,
    entryPoints: [path.join(root, target.source)], outfile: path.join(outdir, target.output) })
  files.push(...Object.keys(result.metafile.outputs).map(file =>
    path.relative(outdir, path.resolve(root, file)).split(path.sep).join('/')))
}
await writeFile(path.join(outdir, 'package.json'), JSON.stringify({ name: 'hbs-headless', version: '0.1.0', type: 'module', main: entry, private: true }, null, 2) + '\n')
const manualFiles = []
async function copyManualDirectory(relative) {
  const children = await readdir(path.join(root, relative), { withFileTypes: true })
  await mkdir(path.join(outdir, relative), { recursive: true })
  for (const child of children) {
    const file = relative + '/' + child.name
    if (child.isDirectory()) await copyManualDirectory(file)
    else if (child.isFile()) {
      await copyFile(path.join(root, file), path.join(outdir, file))
      manualFiles.push(file)
    }
  }
}
await copyManualDirectory('docs/manual')
const manifest = {
  schemaVersion: 1, entry, workers: targets.slice(1).map(target => target.output),
  manualFiles: manualFiles.sort(), files: [...files, 'package.json', ...manualFiles].sort(), sourceCommit, sourceDirty,
}
const manifestPath = path.join(outdir, 'manifest.json')
const temporary = manifestPath + '.' + process.pid + '.tmp'
await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n')
await rename(temporary, manifestPath)
