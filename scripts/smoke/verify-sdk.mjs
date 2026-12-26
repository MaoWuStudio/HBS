// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const npm = process.env.npm_execpath
assert.ok(npm, 'Run through npm run verify:sdk or npm run pack:sdk.')
const base = path.join(root, '.tmp/test-artifacts')
mkdirSync(base, { recursive: true })
const directory = mkdtempSync(path.join(base, 'sdk-'))

function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true })
}

let keep = false
try {
  // Each workspace builds in prepack. Run consumers against these exact files, without repacking.
  run(npm, 'pack', '--workspace', '@hongbaoshu/ai', '--workspace', '@hongbaoshu/harness-core',
    '--pack-destination', directory, '--foreground-scripts', '--silent')
  const archives = readdirSync(directory).filter(file => file.endsWith('.tgz'))
  assert.equal(archives.length, 2)
  function archive(name) {
    const file = archives.find(entry => entry.startsWith('hongbaoshu-' + name + '-'))
    assert.ok(file, 'Missing SDK archive for ' + name)
    return path.join(directory, file)
  }
  const ai = archive('ai')
  const core = archive('harness-core')
  run('scripts/smoke/smoke-ai-package.mjs', ai)
  run('scripts/smoke/smoke-harness-core-package.mjs', core, ai)
  keep = process.argv.includes('--keep')
  if (keep) console.log(`Verified SDK archives:\n${ai}\n${core}`)
} finally {
  if (!keep) rmSync(directory, { recursive: true, force: true })
}
