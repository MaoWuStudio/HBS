// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright-core'
import { chat, workbench, send } from './perf-scenarios.mjs'
import { buildHost } from './perf-build.mjs'

const executablePath = createRequire(import.meta.url)('electron')
const renderer = { chat, workbench, send }

export async function runLive(directory, plan) {
  const outfile = path.join(directory, 'live.mjs')
  await build({
    entryPoints: ['electron/services/voice/test-support/live-desktop-performance.fixture.ts'],
    outfile, platform: 'node', format: 'esm', bundle: true, alias: { '@shared': path.resolve('shared') },
  })
  const { runLiveDesktop } = await import(pathToFileURL(outfile).href)
  return { results: runLiveDesktop(plan) }
}

export async function runTurn(directory, plan) {
  await buildHost(directory, 'turn')
  const configuration = path.join(directory, 'configuration.json')
  await writeFile(configuration, JSON.stringify({
    directory, samples: plan.samples, warmup: plan.warmup, rounds: plan.turnRounds,
    interleaved: plan.background, interleavedRounds: plan.workbenchRounds,
  }))
  const { stdout, stderr } = await promisify(execFile)(executablePath, [path.join(directory, 'host.js')], {
    windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HBS_ACTIVE_TURN_CONFIGURATION: configuration },
  })
  await writeFile(path.join(directory, 'host.log'), stdout + stderr)
  if (stderr.trim()) throw new Error(`Unexpected Host diagnostics: ${stderr}`)
  return JSON.parse(await readFile(path.join(directory, 'results.json'), 'utf8'))
}

export async function runRenderer(directory, name, plan) {
  const env = {
    ...process.env, HBS_CHAT_UI_FIXTURE_DIRECTORY: directory, HBS_FIRST_SEND_DIRECTORY: directory,
    HBS_PERF_PAGE: path.resolve(directory, '../ui', name + '.html'),
  }
  delete env.ELECTRON_RUN_AS_NODE
  if (name === 'send') await buildHost(directory, name)
  const entry = name === 'send' ? path.join(directory, 'host.js') : path.resolve('scripts/fixtures/chat-ui-benchmark/main.cjs')
  const app = await electron.launch({ executablePath, args: [entry], env, timeout: 60_000 })
  const diagnostics = []
  const errors = []
  const child = app.process()
  child.stderr.on('data', chunk => diagnostics.push(String(chunk)))
  let page, result
  try {
    page = await app.firstWindow()
    page.on('pageerror', error => errors.push(String(error)))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    const profile = await app.evaluate(({ app }) => app.getPath('userData'))
    if (path.resolve(profile) !== path.join(directory, 'profile')) throw new Error('Unexpected user profile')
    const display = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }))
    const raw = await renderer[name]({ app, page, directory, plan })
    if (errors.length) throw new Error(errors.join('\n'))
    result = { display, ...raw }
  } catch (error) {
    await page?.screenshot({ path: path.join(directory, 'failure.png') }).catch(() => {})
    const snapshot = await page?.evaluate(() => window.workbenchConcurrency?.snapshot() ?? window.chatUiBenchmark?.snapshot()).catch(() => null)
    await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ errors, snapshot, error: String(error) }, null, 2))
    throw error
  } finally {
    await app.close()
    await writeFile(path.join(directory, 'host.log'), diagnostics.join(''))
  }
  if (child.exitCode || /\[Database\].*(?:failed|unavailable)|Could not resolve |Error occurred in handler/.test(diagnostics.join(''))) {
    throw new Error(`Electron Host failed, see ${directory}/host.log`)
  }
  return result
}
