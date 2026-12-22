// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  createSharedBrowserBridgeRunner,
  type SharedBrowserBridgeRunner,
} from './browser-tab-bridge-runner.fixture'

describe('Electron browser tab bridge integration', () => {
  let runner: SharedBrowserBridgeRunner | undefined

  beforeAll(async () => {
    runner = await createSharedBrowserBridgeRunner()
  }, 60_000)

  afterAll(async () => {
    await runner?.dispose()
  })

  it.runIf(process.platform === 'win32')('binds a synthetic camera to a named session consent and stops on revocation', () => runner!.run('--camera-check'), 60_000)
  it.runIf(process.platform === 'win32')('records an owned Win32 fixture window without host audio', () => runner!.run('--window-recording'), 60_000)
  it.runIf(['ffmpeg', 'ffprobe'].every(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).status === 0))(
    'records a muted, cropped tab with live audio, retains it across turns and strips silence', () => runner!.run('--recording'), 60_000,
  )
  it('controls real owned Electron tabs while sharing debugger sessions with inspection and screenshots', () => runner!.run('--tab-bridge-core'), 120_000)
  it('keeps real tab presentation and bounds current during background frame input', () => runner!.run('--surface-presentation'), 40_000)
  it('renders a PDF in a real session tab and identifies it when taking a snapshot', () => runner!.run('--pdf-preview'), 40_000)
  it('retains native tab state across switches and releases repeated batches of closed pages', () => runner!.run('--tab-lifecycle'), 60_000)
  it('routes authorized companion tool calls through the page debugger, human approval and immediate takeover', () => runner!.run('--companion'), 140_000)
})
