// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterAll, expect, it } from 'vitest'
import { buildBrowserFixture } from '../browser/browser-tab-bridge-runner.fixture'

const parent = path.resolve('.tmp/test-artifacts')
let sharedBuild: Promise<string> | undefined

async function buildSecretaryUi() {
  const directory = await fs.mkdtemp(path.join(parent, 'secretary-build-'))
  try {
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      "import {buildSecretaryPlugin} from './plugins/secretary/build.mjs'; await buildSecretaryPlugin(process.argv[1])", directory],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
    await build({ entryPoints: ['electron/services/secretary/test-support/secretary-ui.fixture.ts'],
      outfile: path.join(directory, 'main.cjs'), platform: 'node', format: 'cjs', bundle: true, external: ['electron'] })
    return directory
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    throw error
  }
}

afterAll(async () => {
  const directory = await sharedBuild?.catch(() => undefined)
  if (directory && path.dirname(directory) === parent) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  }
})

async function runSecretaryUi(mode: 'im' | 'controls' | 'rich' | 'activity' | 'media' | 'follow') {
  await fs.mkdir(parent, { recursive: true })
  // The bundle is read-only. Every Electron instance still owns its profile and output.
  const bundle = await (sharedBuild ??= buildSecretaryUi())
  const directory = await fs.mkdtemp(path.join(parent, 'secretary-ui-'))
  try {
    if (mode==='controls' || mode==='follow') await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      "import { buildPluginUi } from './scripts/build/build-plugin-ui.mjs'; await buildPluginUi(process.argv[1])", path.join(directory, 'plugin-ui')],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
    if (mode==='rich') await build({
      entryPoints: ['src/features/extensions/extensionRichContent.ts'], outfile: path.join(directory,'rich.js'),
      platform: 'browser', format: 'iife', globalName: 'richHost', bundle: true,
    })
    if (mode==='activity') await buildBrowserFixture(directory,
      path.resolve('electron/services/secretary/test-support/secretary-activity.fixture.ts'), path.join(directory,'activity.cjs'))
    if (mode==='follow') await build({
      entryPoints: ['electron/services/secretary/test-support/secretary-follow.fixture.ts'],
      outfile: path.join(directory,'follow.cjs'), platform: 'node', format: 'cjs', bundle: true,
      external: ['electron', 'better-sqlite3'],
    })
    const entry = path.join(bundle, 'main.cjs')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Opt-in captures need several extra compositor frames for every page of the journey.
    const evidence = mode === 'follow' && env.HBS_SECRETARY_UI_EVIDENCE
    const result = await promisify(execFile)(process.execPath, [entry, directory, path.join(bundle, 'ui'), mode], { cwd: directory, env, windowsHide: true, timeout: evidence ? 90_000 : 60_000 })
    if (mode!=='im') {
      expect(result.stdout).toContain('secretary-'+mode+'-ok')
      return
    }
    expect(result.stdout).toContain('secretary-ui-ok')
    // Decode the exported GIF under plain Node. Loading libvips into the
    // Linux Electron process can terminate the whole test worker.
    const { stdout } = await promisify(execFile)(process.env.npm_node_execpath || 'node', ['--input-type=module', '-e', `
      import sharp from 'sharp'
      const gif = sharp(process.argv[1], { animated: true })
      const { width, pageHeight, pages, loop, delay } = await gif.metadata()
      const frames = await gif.removeAlpha().raw().toBuffer()
      const colors = [0, 1, 2, 3].map(i => [...frames.subarray(i * 256 * 256 * 3, i * 256 * 256 * 3 + 3)])
      console.log(JSON.stringify({ width, pageHeight, pages, loop, delay, colors }))
    `, path.join(directory, 'frames.gif')], { env, windowsHide: true })
    expect(JSON.parse(stdout)).toEqual({
      width: 256, pageHeight: 256, pages: 4, loop: 0, delay: [220, 220, 220, 220],
      colors: [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]],
    })
  } finally {
    if (path.dirname(directory) === parent) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  }
}

it('renders and operates the bundled three-column IM and accepts a call from the sandboxed desktop popup', () => runSecretaryUi('im'), 75_000)
it('uses the optional v1 controls inside the real sandbox and preserves the owning form and date range', () => runSecretaryUi('controls'), 75_000)
it('renders offline diagrams in assistant messages, documents and routine baselines', () => runSecretaryUi('rich'), 75_000)
it('observes and hands off a real local browser page from the assistant activity card', () => runSecretaryUi('activity'), 75_000)
it('plays audio and video deliverables and opens the right preview item in the assistant sandbox', () => runSecretaryUi('media'), 75_000)
it('manages follow-ups and notification feedback in the real IM window with isolated SQLite storage', () => runSecretaryUi('follow'), process.env.HBS_SECRETARY_UI_EVIDENCE ? 100_000 : 75_000)

it('uses line icons throughout the secretary UI and ships thirteen original SVG portraits', async () => {
  const ui = path.resolve('plugins/secretary/ui')
  const files = await fs.readdir(ui,{recursive:true})
  expect(files.filter(name=>/avatars[\\/].*\.svg$/u.test(name))).toHaveLength(13)
  expect(files.filter(name=>/stickers[\\/].*\.svg$/u.test(name))).toHaveLength(8)
  for(const file of files.filter(name=>/\.(?:mjs|css|html|svg)$/u.test(name))) {
    expect(await fs.readFile(path.join(ui,file),'utf8')).not.toMatch(/[\p{Extended_Pictographic}◷✦]/u)
  }
})
