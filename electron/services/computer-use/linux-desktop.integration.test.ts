// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { ComputerUseService, type ExecuteComputerUseToolInput } from './computer-use-service'
import { parseCompactObserveElements } from './computer-use-program-data'
import { probeLinuxDesktop } from './linux-desktop'

const fixture = `
import gi, sys
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gdk, GLib
window = Gtk.Window(title=sys.argv[1])
window.set_decorated(False)
window.set_default_size(480, 360)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, homogeneous=True)
window.add(box)
button = Gtk.Button(label="Apply test")
def apply(widget):
    print("clicked", flush=True)
    widget.set_label("Applied")
button.connect("clicked", apply)
field = Gtk.Entry()
field.get_accessible().set_name("Message")
field.connect("changed", lambda widget: print("input=" + widget.get_text(), flush=True))
password = Gtk.Entry()
password.set_visibility(False)
password.set_text("private sentinel")
password.get_accessible().set_name("Hidden secret")
area = Gtk.DrawingArea()
area.get_accessible().set_name("Canvas")
area.add_events(Gdk.EventMask.ALL_EVENTS_MASK)
def report(widget, event):
    if event.type == Gdk.EventType.BUTTON_PRESS:
        print("press=" + str(event.button), flush=True)
    if event.type == Gdk.EventType.DOUBLE_BUTTON_PRESS:
        print("double", flush=True)
    if event.type == Gdk.EventType.BUTTON_RELEASE:
        print("release=" + str(event.button), flush=True)
    if event.type == Gdk.EventType.SCROLL:
        print("scroll", flush=True)
    if event.type == Gdk.EventType.MOTION_NOTIFY:
        print("drag" if event.state & Gdk.ModifierType.BUTTON1_MASK else "hover", flush=True)
    return True
for event in ("button-press-event", "button-release-event", "motion-notify-event", "scroll-event"):
    area.connect(event, report)
for child in (field, button, Gtk.CheckButton(label="Option"), password, area):
    box.pack_start(child, True, True, 0)
blocker = Gtk.Window(type=Gtk.WindowType.POPUP)
def command(stream, condition):
    name = stream.readline().strip()
    if name == "cover":
        blocker.move(*window.get_position())
        blocker.resize(*window.get_size())
        blocker.show_all()
    elif name == "uncover":
        blocker.hide()
    elif name == "resize":
        window.resize(540, 400)
    elif not name:
        return False
    GLib.idle_add(lambda: print("done=" + name, flush=True))
    return True
GLib.io_add_watch(sys.stdin, GLib.IO_IN, command)
window.show_all()
GLib.idle_add(lambda: print("ready=" + window.get_window().get_display().get_name(), flush=True))
Gtk.main()
`

const gtk4Fixture = `
import gi, sys
gi.require_version("Gtk", "4.0")
from gi.repository import Gtk, GLib
app = Gtk.Application()
title = sys.argv[1]
def activate(app):
    window = Gtk.ApplicationWindow(application=app, title=title)
    window.set_decorated(False)
    window.set_default_size(400, 300)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, homogeneous=True)
    field = Gtk.Entry()
    field.update_property([Gtk.AccessibleProperty.LABEL], ["Message"])
    button = Gtk.Button(label="Apply test")
    button.connect("clicked", lambda widget: print("clicked", flush=True))
    for item in (field, button, Gtk.PasswordEntry()):
        item.set_vexpand(True)
        box.append(item)
    window.set_child(box)
    window.present()
    GLib.idle_add(lambda: print("ready=" + window.get_display().get_name(), flush=True))
app.connect("activate", activate)
app.run([])
`

const x11 = process.platform === 'linux' && process.env.HBS_TEST_ISOLATED_X11 === '1'
const wayland = process.platform === 'linux' && process.env.HBS_TEST_ISOLATED_WAYLAND === '1'

async function start(program = fixture) {
  const id = randomUUID()
  const child = spawn('/usr/bin/python3', ['-I', '-B', '-u', '-c', program, id], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, GDK_SCALE: x11 && program === gtk4Fixture ? '2' : '1', GSK_RENDERER: 'cairo' },
  })
  const output = createInterface({ input: child.stdout })
  const events: string[] = []
  output.on('line', line => { events.push(line) })
  const service = new ComputerUseService()
  const call = (toolName: ExecuteComputerUseToolInput['toolName'], args: Record<string, unknown>,
    approvedHostWindowId?: string) => service.executeTool({
    toolName, args, approvedHostWindowId,
    identity: { sessionId: id, rootSessionId: id, turnId: id, callId: randomUUID(), actor: 'main-agent', label: 'Fixture' },
  })
  const close = async () => {
    child.kill()
    output.close()
    await service.shutdown()
  }
  try {
    const [ready] = await once(output, 'line')
    expect(ready).toBe('ready=' + (wayland ? process.env.WAYLAND_DISPLAY : process.env.DISPLAY))
    const listing = await call('window_manage', { op: 'list', query: id })
    expect(listing.ok).toBe(true)
    const windows = listing.data.windows as Array<{ pid: number; window_id: string }>
    expect(windows).toHaveLength(1)
    expect(windows[0].pid).toBe(child.pid)
    const window_id = windows[0].window_id
    expect(window_id.startsWith(wayland ? 'wayland:' : 'x11:')).toBe(true)
    const observation = await call('observe', { window_id })
    expect(observation.ok).toBe(true)
    const controls = parseCompactObserveElements(observation.data.elements_text)
    const ref = (name: string) => controls.find(c => c.name === name)!.ref
    const origin = { window_id, snapshot_id: observation.data.snapshot_id }
    const act = (step: Record<string, unknown>) => call('act', { ...origin, ...step })
    // Focusing may publish an updated snapshot. Coordinates, refs and
    // crop IDs must all belong to the same post-focus observation.
    const focus = async () => {
      const result = await call('window_manage', { op: 'focus', window_id })
      expect(result.ok).toBe(true)
      const current = result.data.initial_observation as { snapshot_id: string; elements_text: string }
      expect(current.snapshot_id).toBeTruthy()
      const elements = parseCompactObserveElements(current.elements_text)
      return { snapshot_id: current.snapshot_id, ref: (name: string) => elements.find(item => item.name === name)!.ref }
    }
    const command = async (name: string) => {
      child.stdin.write(name + '\n')
      await expect.poll(() => events).toContain('done=' + name)
    }
    return { id, service, origin, call, act, focus, events, command, observation, ref, close }
  } catch (error) {
    await close()
    throw error
  }
}

// Run only inside disposable displays, with a private accessibility bus.
it.runIf(x11 || wayland)('binds AT-SPI refs to a real GTK peer, edits Unicode, reads diffs and rejects stale controls', async () => {
  await probeLinuxDesktop(wayland ? 'wayland' : 'x11')
  const { service, id, call, act, origin, ref, events, observation, close } = await start()
  try {
    expect(observation.data.elements_text).not.toMatch(/private sentinel|Hidden secret/u)
    const changed = await act({ action: 'set_value', text: '测试', target_ref: ref('Message'), auto_observe: 'diff' })
    expect(changed.ok).toBe(true)
    expect(JSON.stringify(changed.data.post_observation)).toContain('测试')
    expect(events).toContain('input=测试')
    const check = await act({ action: 'check', target_ref: ref('Option') })
    expect(check.ok).toBe(true)
    expect(JSON.stringify(check.data.post_observation)).toContain('checked')
    const batch = await act({ batch: [
      { action: 'type_text', text: '完成', target: { role: 'edit', name: 'Message' } },
      { action: 'uncheck', target_ref: ref('Option') },
    ] })
    expect(batch.data).toMatchObject({ completed_steps: 2, channel_used: 'atspi' })
    expect(JSON.stringify(batch.data.post_observation)).toContain('完成')
    const applied = await act({ action: 'click', target_ref: ref('Apply test') })
    expect(applied.ok).toBe(true)
    expect(JSON.stringify(applied.data.post_observation)).toContain('Applied')
    expect(await act({ action: 'click', target_ref: ref('Apply test') })).toMatchObject({
      ok: false, errorCode: 'ERR_STALE_REF', data: { delivery: 'not_delivered', retry: 'safe' },
    })
    const partial = await act({ batch: [
      { action: 'set_value', target_ref: ref('Message'), text: '已送达' },
      { action: 'click', target_ref: ref('Apply test') },
      { action: 'set_value', target_ref: ref('Message'), text: '不应执行' },
    ] })
    expect(partial.data).toMatchObject({ completed_steps: 1, delivery: 'delivered_unverified', retry: 'unsafe' })
    expect(events).not.toContain('input=不应执行')
    const diff = await call('observe', { window_id: origin.window_id, mode: 'diff', since_snapshot_id: origin.snapshot_id })
    expect(diff.data.elements_text).toContain('Applied')
    expect(diff.data.removed_refs).toContain(ref('Apply test'))
    await service.finishTurn(id)
    expect(await act({ action: 'click', target_ref: ref('Message') })).toMatchObject({ ok: false, errorCode: 'ERR_STALE_REF' })
  } finally {
    await close()
  }
})

it.runIf(x11 || wayland)('reads GTK 4 text and maps logical widget bounds onto scaled client pixels', async () => {
  const { call, act, focus, events, observation, ref, close } = await start(gtk4Fixture)
  try {
    const controls = parseCompactObserveElements(observation.data.elements_text)
    const field = controls.find(item => item.name === 'Message')!
    expect(field.flags ?? []).not.toContain('disabled')
    const button = controls.find(item => item.role === 'button' && item.name === 'Apply test')!
    expect(button.bbox[1]).toBeGreaterThan(field.bbox[1])
    const edited = await act({ action: 'set_value', text: '跨平台桌面', target_ref: ref('Message') })
    expect(edited.ok).toBe(true)
    expect(JSON.stringify(edited.data.post_observation)).toContain('跨平台桌面')
    if (x11) {
      expect(observation.data.canvas_size_px).toEqual([800, 600])
      const current = await focus()
      const crop = await call('inspect_visual', { snapshot_id: current.snapshot_id, target_ref: current.ref('Apply test') })
      expect(crop.ok).toBe(true)
      crop.imageSidecar?.dispose()
      expect((await act({ snapshot_id: current.snapshot_id, action: 'click', point: [500, 500], crop_id: crop.data.crop_id })).ok).toBe(true)
    } else {
      expect((await act({ action: 'click', target_ref: button.ref })).ok).toBe(true)
    }
    await expect.poll(() => events).toContain('clicked')
  } finally {
    await close()
  }
})

it.runIf(x11 || wayland)('launches a registered desktop ID without shell arguments', async () => {
  const parent = path.resolve('.tmp/test-artifacts')
  await mkdir(parent, { recursive: true })
  const home = await mkdtemp(path.join(parent, 'desktop-app-'))
  try {
    const apps = path.join(home, 'applications')
    await mkdir(apps)
    const app = 'org.hbs.' + randomUUID() + '.desktop'
    const receipt = path.join(home, 'started')
    await writeFile(path.join(apps, app),
      '[Desktop Entry]\nName=Fixture\nType=Application\nExec=/usr/bin/touch "' + receipt + '"\n')
    vi.stubEnv('XDG_DATA_HOME', home)
    const { call, close } = await start()
    try {
      expect(await call('window_manage', { op: 'launch', app, args: ['unexpected'] }))
        .toMatchObject({ ok: false, errorCode: 'ERR_INVALID_ARGS' })
      expect(await call('window_manage', { op: 'launch', app: 'missing.' + app }))
        .toMatchObject({ ok: false, errorCode: 'ERR_APP_NOT_FOUND' })
      expect(await call('window_manage', { op: 'launch', app })).toMatchObject({ ok: true, data: { launch_requested: true } })
      await expect.poll(async () => readFile(receipt, 'utf8').catch(() => null)).toBe('')
    } finally {
      await close()
    }
  } finally {
    vi.unstubAllEnvs()
    if (path.dirname(home) === parent) await rm(home, { recursive: true, force: true })
  }
})

// The disposable GNOME test session owns the simulated user. HBS never
// chooses or confirms a portal source. No desktop is inherited by this job.
const portalLab = wayland && process.env.HBS_TEST_ISOLATED_PORTAL === '1'
it.runIf(portalLab)('honors system denial, validates the shared source, controls a GTK peer and retires its grant', async () => {
  const { id, service, call, origin, events, close } = await start()
  try {
    expect(process.env.DISPLAY).toBeFalsy()
    const share = { op: 'share', source: 'monitor', access: 'control' }
    expect(await call('window_manage', share)).toMatchObject({ ok: false, errorCode: 'ERR_SHARE_CANCELLED' })
    expect(await call('window_manage', share)).toMatchObject({ ok: false, errorCode: 'ERR_SHARE_DENIED' })
    const readOnly = await call('window_manage', { ...share, access: 'view' })
    expect(readOnly.data).toMatchObject({ target_window: { pointer: false, keyboard: false } })
    const view = (readOnly.data.target_window as { window_id: string }).window_id
    const frame = await call('observe', { window_id: view }, view)
    expect(frame.imageSidecar).toMatchObject({ width: 800, height: 600 })
    frame.imageSidecar?.dispose()
    const write = await call('act', { window_id: view, snapshot_id: frame.data.snapshot_id, action: 'click', point: [500, 310] }, view)
    expect(write).toMatchObject({ ok: false, errorCode: 'ERR_SHARE_DENIED', data: { delivery: 'not_delivered' } })
    await service.pause(id)
    await service.resume(id)
    expect(await call('observe', { window_id: view }, view)).toMatchObject({ ok: false, errorCode: 'ERR_WINDOW_NOT_FOUND' })
    const selected = await call('window_manage', share)
    expect(selected.data).toMatchObject({
      status: 'ok', target_window: { surface: 'monitor', shared_desktop: true, pointer: true, keyboard: true },
    })
    const window_id = (selected.data.target_window as { window_id: string }).window_id
    expect(window_id).toMatch(/^portal:/u)
    expect(service.getCachedWindow(window_id)).toMatchObject({ sharedDesktop: true })
    const forged = await call('observe', { window_id, allow_protected_host_window: true })
    expect(forged).toMatchObject({ ok: false, errorCode: 'ERR_HOST_WINDOW_PROTECTED' })
    const observed = await call('observe', { window_id }, window_id)
    expect(observed.imageSidecar).toMatchObject({ width: 800, height: 600 })
    observed.imageSidecar?.dispose()
    expect(service.getCachedWindow(window_id)).toMatchObject({ sharedDesktop: true })
    const snapshot_id = observed.data.snapshot_id
    const inspect = { snapshot_id, region: [250, 145, 750, 235] }
    expect(service.inspectWindowForApproval(id, inspect)).toBe(window_id)
    expect(await call('inspect_visual', inspect, origin.window_id))
      .toMatchObject({ ok: false, errorCode: 'ERR_HOST_WINDOW_PROTECTED' })
    const crop = await call('inspect_visual', inspect, window_id)
    expect(crop.imageSidecar).toMatchObject({ width: 400, height: 54 })
    crop.imageSidecar?.dispose()
    // A headless Mutter seat starts with no input devices. Let GTK bind
    // the newly announced wl_pointer and wl_keyboard before the first click.
    const devices = await call('act', { window_id, snapshot_id, batch: [
      { action: 'hover', point: [400, 670] }, { action: 'hotkey', keys: ['Shift'] },
    ] }, window_id)
    expect(devices.ok).toBe(true)
    const result = await call('act', { window_id, snapshot_id, batch: [
      { action: 'click', point: [500, 310], wait_ms: 100 },
      { action: 'click', point: [500, 500], crop_id: crop.data.crop_id },
      { action: 'type_text', text: 'Hello' },
      { action: 'hotkey', keys: ['Ctrl', 'a'] },
      { action: 'type_text', text: 'OK!' },
      { action: 'hover', point: [380, 670] },
      { action: 'scroll', point: [430, 670], scroll_delta: [0, -1] },
      { action: 'right_click', point: [490, 670] },
      { action: 'double_click', point: [455, 670] },
      { action: 'drag', point: [350, 670], to_point: [660, 670] },
    ] }, window_id)
    expect(result.data, result.errorMessage).toMatchObject({ status: 'ok', completed_steps: 10, channel_used: 'portal' })
    await expect.poll(() => events).toEqual(expect.arrayContaining([
      'clicked', 'input=Hello', 'input=OK!', 'hover', 'scroll', 'press=3', 'double', 'drag', 'release=1',
    ]))
    expect(service.getState().previewId).toBeDefined()
    expect((await call('window_manage', { op: 'unshare', window_id })).ok).toBe(true)
    expect(service.getState().previewId).toBeUndefined()
    expect(service.getCachedWindow(window_id)).toBeNull()
    expect(await call('observe', { window_id }, window_id)).toMatchObject({ ok: false, errorCode: 'ERR_WINDOW_NOT_FOUND' })
    const pending = call('window_manage', share)
    await expect.poll(async () => readFile(path.join(process.env.HOME!, 'picker-ready'), 'utf8').catch(() => null),
      { timeout: 5000 }).toBe('pending')
    await service.stop(id)
    expect(await pending).toMatchObject({ ok: false, errorCode: 'computer_use_stopped_by_user' })
    expect(service.getState().status).toBe('idle')
    expect((await call('window_manage', { op: 'list', query: id })).data.windows).toHaveLength(1)
    await service.finishTurn(id)
  } finally {
    await close()
  }
}, 30_000)

it.runIf(x11)('maps X11 crop coordinates and verifies foreground clicks, drag, scroll, text and shortcuts', async () => {
  const { call, act, origin, focus, events, close } = await start()
  try {
    const current = await focus()
    const crop = await call('inspect_visual', { snapshot_id: current.snapshot_id, target_ref: current.ref('Message') })
    expect(crop.ok).toBe(true)
    expect(crop.data.crop_image_size_px).toBeDefined()
    crop.imageSidecar?.dispose()
    // The center of the crop is the text field. The center of the entire window is a checkbox.
    const result = await act({ snapshot_id: current.snapshot_id, batch: [
      { action: 'click', point: [500, 300] },
      { action: 'click', point: [500, 500], crop_id: crop.data.crop_id },
      { action: 'type_text', text: 'Hello' },
      { action: 'hotkey', keys: ['Ctrl', 'a'] },
      { action: 'type_text', text: 'OK!' },
      { action: 'hover', point: [100, 900] },
      { action: 'scroll', point: [380, 900], scroll_delta: [0, -1] },
      { action: 'right_click', point: [490, 900] },
      { action: 'double_click', point: [250, 900] },
      { action: 'drag', point: [150, 900], to_point: [650, 900] },
    ] })
    expect(result.data, result.errorMessage).toMatchObject({ status: 'ok', completed_steps: 10, channel_used: 'xtest' })
    await expect.poll(() => events).toEqual(expect.arrayContaining([
      'clicked', 'input=Hello', 'input=OK!', 'hover', 'scroll', 'press=3', 'double', 'drag', 'release=1',
    ]))
    expect(events.filter(event => event === 'press=1')).toHaveLength(3)
    const other = await call('observe', { window_id: origin.window_id, force_vision: true })
    expect(other.imageSidecar).toBeDefined()
    other.imageSidecar?.dispose()
    expect(await act({ action: 'click', point: [500, 500], snapshot_id: other.data.snapshot_id, crop_id: crop.data.crop_id }))
      .toMatchObject({ ok: false, errorCode: 'ERR_STALE_REF' })
  } finally {
    await close()
  }
})

it.runIf(x11)('does not send a click through another window or reuse a resized X11 canvas', async () => {
  const { call, origin, act, focus, events, command, close } = await start()
  try {
    const { snapshot_id } = await focus()
    await command('cover')
    expect(await act({ snapshot_id, action: 'click', point: [500, 300] })).toMatchObject({
      ok: false, errorCode: 'ERR_OCCLUDED', data: { delivery: 'not_delivered', retry: 'safe' },
    })
    await command('uncover')
    await command('resize')
    await expect.poll(async () => (await call('observe', { window_id: origin.window_id })).data.canvas_size_px)
      .toEqual([540, 400])
    await expect(act({ snapshot_id, action: 'click', point: [500, 300] })).rejects.toMatchObject({
      reasonCode: 'ERR_STALE_REF', retryable: true, targetStarted: false,
    })
    expect(events).not.toContain('clicked')
  } finally {
    await close()
  }
})

it.runIf(wayland)('never infers a Wayland share or a right to send desktop input from an AT-SPI handle', async () => {
  const { call, act, origin, ref, events, close } = await start()
  try {
    expect(process.env.DISPLAY).toBeFalsy()
    expect(await act({ action: 'click', point: [500, 300] })).toMatchObject({ ok: false, errorCode: 'ERR_SHARE_REQUIRED' })
    expect(await act({ action: 'hotkey', keys: ['Ctrl', 'a'] })).toMatchObject({ ok: false, errorCode: 'ERR_SHARE_REQUIRED' })
    await expect(call('inspect_visual', { snapshot_id: origin.snapshot_id, target_ref: ref('Message') }))
      .rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS', retryable: true, targetStarted: false })
    expect(await call('inspect_visual', { snapshot_id: origin.snapshot_id, region: [250, 145, 750, 235] }))
      .toMatchObject({ ok: false, errorCode: 'ERR_SHARE_REQUIRED' })
    expect(events).not.toContain('clicked')
  } finally {
    await close()
  }
})

it.runIf(x11 || wayland)('stops a live batch and discards handles from the terminated helper', async () => {
  const { call, id, service, act, ref, origin, events, close } = await start()
  try {
    const pending = act({ batch: [
      { action: 'set_value', target_ref: ref('Message'), text: 'before stop' },
      { action: 'click', target_ref: ref('Apply test'), wait_ms: 2000 },
    ] })
    await expect.poll(() => events).toContain('input=before stop')
    await service.stop(id)
    expect(await pending).toMatchObject({ ok: false, errorCode: 'computer_use_stopped_by_user' })
    expect(await call('observe', { window_id: origin.window_id })).toMatchObject({ ok: false, errorCode: 'ERR_WINDOW_NOT_FOUND' })
    const windows = (await call('window_manage', { op: 'list', query: id })).data.windows
    expect(windows).toHaveLength(1)
    expect(windows).not.toContainEqual(expect.objectContaining({ window_id: origin.window_id }))
    expect(events).not.toContain('clicked')
  } finally {
    await close()
  }
})
