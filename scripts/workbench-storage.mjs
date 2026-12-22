// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import path from 'node:path'
import electron from 'electron'
import { build } from 'esbuild'

const args = process.argv.slice(2)
const [command, source, destination, session] = args
if (!source || !(
  (command === 'check' && args.length === 2)
  || (['backup', 'restore', 'restore-snapshot'].includes(command) && destination && args.length === 3)
  || (command === 'repair' && destination && session && args.length === 4)
)) {
  console.error('npm run storage -- check <profile> | backup <profile> <new-backup> | restore <backup> <new-profile> | restore-snapshot <database> <new-profile> | repair <backup> <new-profile> <session-id>')
  process.exitCode = 1
} else {
  // Run the same SQLite binding and codecs as Main. No desktop or user profile boot.
  const result = await build({
    entryPoints: ['electron/services/persistence/workbench-maintenance.ts'],
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    tsconfig: 'tsconfig.json', loader: { '.py': 'text' },
    alias: { '@shared': path.resolve('shared'), '@hongbaoshu/harness-core': path.resolve('packages/harness-core/src/index.ts') },
    define: { 'import.meta.url': '__bundleUrl' },
    banner: { js: "const __bundleUrl = require('node:url').pathToFileURL(__filename).href" },
    footer: { js: `
      ;(async () => {
        const [command, source, destination, session] = process.argv.slice(2)
        const api = module.exports
        const report = command === 'check' ? api.checkWorkbench(source)
          : command === 'backup' ? await api.backupWorkbench(source, destination)
          : command === 'restore-snapshot' ? await api.restoreWorkbenchSnapshot(source, destination)
          : await api.restoreWorkbench(source, destination, session)
        const unavailableRecordings = report.issues.filter(issue => issue.issue === 'session_recording_invalid').length
        console.log(JSON.stringify(unavailableRecordings ? { ...report, unavailableRecordings } : report, null, 2))
        if (report.issues.length || report.violations || report.unavailableAttachments) process.exitCode = 2
      })().catch(error => { console.error(error.message); process.exitCode = 1 })
    ` },
  })
  const child = spawn(electron, ['-', ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'],
  })
  child.stdin.end(result.outputFiles[0].contents)
  child.on('exit', code => { process.exitCode = code ?? 1 })
}
