// SPDX-License-Identifier: MPL-2.0
// Run on Linux inside a disposable X11 display. Even with DISPLAY set, the
// compiled headless entry must never inherit desktop control or open a window.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import executablePath from 'electron'

if (process.platform !== 'linux' || !process.env.DISPLAY) throw new Error('Run with xvfb-run -a dbus-run-session on Linux.')
const parent = path.resolve('.tmp/test-artifacts')
await mkdir(parent, { recursive: true })
const root = await mkdtemp(path.join(parent, 'headless-platform-'))
const app = path.join(root, 'app')
const workspace = path.join(root, 'workspace')
const state = path.join(root, 'state')
const output = path.join(root, 'logs')
const env = { HOME: root, PATH: process.env.PATH, LANG: 'C.UTF-8', XDG_SESSION_TYPE: 'x11' }
for (const key of ['DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']) {
  if (process.env[key]) env[key] = process.env[key]
}
await mkdir(workspace)
await mkdir(path.join(state, '.config'), { recursive: true })
const provider = 'deepseek'
const model = 'deepseek-chat'
const baseUrl = 'http://127.0.0.1:1/v1'
await writeFile(path.join(state, '.config/settings.json'), JSON.stringify({
  providers: { [provider]: { provider, baseUrl, defaultModel: model, enabled: true, modelAllowlist: [model], apiKeys: [] } },
}))
execFileSync(process.execPath, ['scripts/headless/build-headless.mjs', app], { stdio: 'inherit' })
execFileSync(executablePath, [
  app, '--workdir', workspace, '--provider', provider, '--model', model,
  '--run-config', JSON.stringify({ baseUrl, permissionProfileId: ':workspace' }),
  '--inspect-only', '--state-dir', state, '--output-dir', output,
], { env, stdio: 'inherit' })
const result = JSON.parse(await readFile(path.join(output, 'run-result.json'), 'utf8'))
assert.equal(result.status, 'finished')
assert.equal(result.rendererWindows, 0)
assert.equal(result.desktopWindowAttempts, 0)
for (const names of [result.capabilities.activeTools, result.capabilities.availableTools]) {
  assert.ok(names.includes('file_read') && names.includes('run_command'))
  for (const name of ['window_manage', 'observe', 'inspect_visual', 'act', 'browser', 'present_browser']) {
    assert.ok(!names.includes(name), 'Unexpected device tool on a clean Headless host: ' + name)
  }
}
if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true })
console.log('[headless-platform] No renderer, no unavailable controls, file and command tools retained.')
