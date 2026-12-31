// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { ComputerUseService, MAX_OBSERVE_ELEMENTS_TEXT_BYTES } from './computer-use-service'
import { resolveVerifiedComputerUseSidecarBinary } from './windows-desktop'
import { ComputerUseSidecarClient } from './sidecar-client'
import { windowFrameKey } from './desktop-continuation'
import { livePerception } from '../voice/live-perception-coordinator'
import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'

// Real observe can activate a cloaked UWP app. Never use a window picked
// from the user's desktop. This transparent, non-activating WPF window has
// real UIA controls and a handle supplied directly by its owning process.
async function startObservationFixture() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
$window = New-Object System.Windows.Window
$window.Title = "HBS observation fixture $PID"
$window.ShowInTaskbar = $false
$window.ShowActivated = $false
$window.WindowStyle = 'None'
$window.AllowsTransparency = $true
$window.Opacity = 0
$window.IsHitTestVisible = $false
$window.Left = 12
$window.Top = 12
$window.Width = 320
$window.Height = 200
$panel = New-Object System.Windows.Controls.StackPanel
foreach ($label in 'Alpha','Beta','Gamma','Delta') {
  $button = New-Object System.Windows.Controls.Button
  $button.Content = $label
  [void]$panel.Children.Add($button)
}
$window.Content = $panel
$window.Add_ContentRendered({
  $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle
  [Console]::WriteLine('hwnd:0x' + $handle.ToInt64().ToString('x'))
})
$window.Show()
[System.Windows.Threading.Dispatcher]::Run()
`
  const child = spawn(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill()
    await closed
  })
  const lines = createInterface({ input: child.stdout })
  const [id] = await Promise.race([
    once(lines, 'line'),
    closed.then(([code]) => { throw new Error('Observation fixture exited before readiness: ' + code) }),
  ])
  if (typeof id !== 'string' || !/^hwnd:0x[0-9a-f]+$/u.test(id) || !child.pid) throw new Error('Invalid observation fixture identity')
  return { id, pid: child.pid }
}

it.runIf(process.platform === 'win32')('resolves a real shared-window anchor without sending any input to the desktop', async () => {
  const fixture = await startObservationFixture()
  const sessionId = 'win32-frame-check'
  const inputMessageId = 'voice-user-frame-check'
  const identity: DesktopControllerIdentity = { sessionId, rootSessionId: sessionId, turnId: 'turn',
    callId: 'frame-check', actor: 'main-agent', label: sessionId }
  const admission = tryAcquireMainSessionOperation({ sessionId, inputMessageId, owner: 'chat_dispatch' })
  expect(admission.ok).toBe(true)
  if (admission.ok) onTestFinished(() => admission.lease.release())
  const client = new ComputerUseSidecarClient()
  const nativeRead = client.callTool.bind(client)
  let anchored: unknown
  const rpc = vi.spyOn(client, 'callTool').mockImplementation(async (name, args, options) => {
    if (name === 'act') {
      anchored = args.snapshot_id
      return { isError: false, content: [{ type: 'text', text: '{"status":"ok"}' }] }
    }
    if (!(name === 'observe' && args.window_id === fixture.id || name === 'window_manage' && args.op === 'list'
      && args.query === fixture.id)) throw new Error('unexpected fixture operation')
    return nativeRead(name, args, options)
  })
  const service = new ComputerUseService({ sidecarClient: client })
  onTestFinished(() => service.shutdown())
  const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: sessionId },
    false, async id => ({ ok: true, callId: id }), async () => true)
  onTestFinished(() => livePerception.end(callId!))
  const list = await service.executeTool({ toolName: 'window_manage', identity, args: { op: 'list', query: fixture.id } })
  const win = (list.data.windows as Record<string, unknown>[]).find(w => w.window_id === fixture.id && w.pid === fixture.pid)!
  expect(win).toBeDefined()
  livePerception.authorizeSource(callId!, { sourceKind: 'window', windowId: fixture.id })
  const [, , width, height] = win.bounds_px as number[]
  livePerception.tap({ callId, frame: { sourceKind: 'window', width, height, capturedAt: Date.now(),
    mimeType: 'image/jpeg', data: '/9j/' } })
  livePerception.markAttachedInput(sessionId, inputMessageId, livePerception.latest(sessionId)!, true)
  const token = livePerception.windowInputToken(sessionId, inputMessageId, callId!)
  expect(token).toBeTruthy()
  const result = await service.executeTool({ identity, toolName: 'act', approvedFrameKey: windowFrameKey(win),
    args: { window_id: fixture.id, live_frame: token, action: 'click', point: [500, 500] } })
  expect(result.ok).toBe(true)
  expect(anchored).toEqual(expect.any(String))
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['window_manage', 'observe', 'window_manage', 'act'])
})

it.runIf(process.platform === 'win32')('verifies live Windows hbs-cu-sidecar and observes only its test window', async () => {
  expect(resolveVerifiedComputerUseSidecarBinary().toLowerCase()).toContain('hbs-cu-sidecar.exe')
  const fixture = await startObservationFixture()
  vi.stubEnv('HBS_CU_BORDER_ENABLED', '0')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const sessionId = 'live-win32-session'
  const identity: DesktopControllerIdentity = {
    sessionId, rootSessionId: sessionId, turnId: 'turn', callId: 'call', actor: 'main-agent', label: 'Sidecar fixture',
  }
  const service = new ComputerUseService()
  onTestFinished(() => service.shutdown())

  const monitors = await service.executeTool({ toolName: 'window_manage', args: { op: 'list_monitors' }, identity })
  expect(monitors.data.monitors).toContainEqual(expect.objectContaining({ monitor_id: 'monitor:primary' }))
  const shared = await service.executeTool({ toolName: 'window_manage', args: { op: 'share', source: 'monitor' }, identity })
  expect(shared.data).toMatchObject({ window_id: 'monitor:primary', shared_desktop: true })
  await service.executeTool({ toolName: 'window_manage', args: { op: 'unshare', window_id: 'monitor:primary' }, identity })
  expect(service.ownsMonitor(sessionId, 'monitor:primary')).toBe(false)
  const result = await service.executeTool({ toolName: 'window_manage', args: { op: 'list', query: fixture.id },
    identity, apiProvider: 'google', model: 'models/gemini-4-carbon' })
  expect(result.ok).toBe(true)
  expect(result.data.windows).toContainEqual(expect.objectContaining({ window_id: fixture.id, pid: fixture.pid }))

  const handoff = await service.executeTool({ toolName: 'window_manage', args: { op: 'list', window_id: fixture.id, wait_ms: 1 }, identity })
  expect(handoff.data).toMatchObject({ windows: [{ window_id: fixture.id, pid: fixture.pid }], total_count: 1 })
  expect(handoff.data).toHaveProperty('title_changed')
  expect(handoff.imageSidecar).toBeUndefined()
  const target = (handoff.data.windows as Record<string, unknown>[])[0]!
  expect(target.cloaked || target.minimized || target.isHostWorkbench).not.toBeTruthy()
  const observed = await service.executeTool({ toolName: 'observe', args: { window_id: fixture.id, mode: 'skeleton', wait_ms: 1 },
    identity, apiProvider: 'xai', model: 'grok-4.7' })
  expect(observed.ok && typeof observed.data.snapshot_id === 'string').toBe(true)
  const elementsText = typeof observed.data.elements_text === 'string' ? observed.data.elements_text : ''
  expect(Buffer.byteLength(elementsText, 'utf8')).toBeLessThanOrEqual(MAX_OBSERVE_ELEMENTS_TEXT_BYTES)
  expect(elementsText).toContain('Alpha')
  expect(elementsText.split('<untrusted_ui_content>').length - 1).toBe(1)
  expect(elementsText.split('</untrusted_ui_content>').length - 1).toBe(1)

  const filtered = await service.executeTool({ toolName: 'window_manage', args: { op: 'list', query: '__nonexistent_hbs_window_filter_probe__' }, identity })
  expect(filtered.ok && Array.isArray(filtered.data.windows) && filtered.data.windows.length === 0).toBe(true)
  await service.finishTurn(sessionId)
  expect(service.getState().status).toBe('idle')

  // Exercise host protection deterministically without touching a real workbench.
  vi.stubEnv('HBS_CU_PROTECTED_HOST_PID', String(fixture.pid))
  const protectedService = new ComputerUseService()
  onTestFinished(() => protectedService.shutdown())
  const denied = await protectedService.executeTool({ toolName: 'observe', identity, args: { window_id: fixture.id } })
  expect(denied.errorCode).toBe('ERR_HOST_WINDOW_PROTECTED')
})
