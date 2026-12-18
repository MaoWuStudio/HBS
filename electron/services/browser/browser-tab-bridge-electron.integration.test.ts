// SPDX-License-Identifier: MPL-2.0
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

  it('controls real owned Electron tabs while sharing debugger sessions with inspection and screenshots', () => runner!.run('--tab-bridge-core'), 120_000)
  it('keeps real tab presentation and bounds current during background frame input', () => runner!.run('--surface-presentation'), 40_000)
  it('renders a PDF in a real session tab and identifies it when taking a snapshot', () => runner!.run('--pdf-preview'), 40_000)
  it('retains native tab state across switches and releases repeated batches of closed pages', () => runner!.run('--tab-lifecycle'), 60_000)
  it('routes authorized companion tool calls through the page debugger, human approval and immediate takeover', () => runner!.run('--companion'), 140_000)
})
