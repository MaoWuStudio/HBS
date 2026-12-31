// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ComputerUseToolDefinition } from '@shared/computer-use/computerUseTools'
import { detectLinuxDisplay } from '../host/platform-environment'
import type { ComputerUseSidecarPathOptions } from './desktop-backend'

type LinuxSession = 'x11' | 'wayland'

interface LinuxFeatures {
  readonly sources: readonly string[]
  readonly pointer: boolean
  readonly keyboard: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function linuxDesktopLaunch(session: LinuxSession, options: ComputerUseSidecarPathOptions = {}) {
  if (process.platform !== 'linux' || detectLinuxDisplay(process.env) !== session) {
    throw new Error('computer_use_platform_unsupported')
  }
  const env: NodeJS.ProcessEnv = { HBS_CU_PROTECTED_HOST_PID: String(process.pid), PATH: '/usr/bin:/bin' }
  // Never expose XWayland as a fallback. The native portal must grant the requested stream and devices.
  const displayKeys = session === 'x11' ? ['DISPLAY', 'XAUTHORITY'] : ['WAYLAND_DISPLAY']
  for (const key of [...displayKeys, 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE',
    'XDG_CURRENT_DESKTOP', 'XDG_DATA_HOME', 'LANG', 'LC_ALL', 'HOME']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const packaged = options.isPackaged ?? (process.type === 'browser' && !process.defaultApp)
  const resources = options.resourcesPath ?? process.resourcesPath
  if (packaged && !resources) throw new Error('computer_use_sidecar_packaged_resources_unavailable')
  const dir = options.moduleDir ?? __dirname
  const base = packaged ? resources : path.resolve(dir, path.basename(dir) === 'dist-electron' ? '..' : '../../..', 'native')
  const script = path.join(base, 'linux-desktop', 'desktop.py')
  return { executable: '/usr/bin/python3', args: ['-I', '-B', '-u', script, session], env }
}

export async function probeLinuxDesktop(session: LinuxSession): Promise<LinuxFeatures> {
  const { executable, args, env } = linuxDesktopLaunch(session)
  try {
    const { stdout } = await promisify(execFile)(executable, [...args, '--probe'], { cwd: '/usr/bin', env })
    const value: unknown = JSON.parse(stdout)
    if (!record(value)) throw new Error('computer_use_sidecar_invalid_probe')
    const sources = Array.isArray(value.sources)
      ? value.sources.filter((source): source is string => source === 'window' || source === 'monitor') : []
    return { sources, keyboard: value.keyboard === true, pointer: value.pointer === true }
  } catch {
    throw new Error(session === 'x11'
      ? 'Linux 桌面控制需要本地 X11、AT-SPI 和系统 Python 的 gi、Xlib、Pillow 组件。'
      : 'Linux 桌面控制需要本地 Wayland、会话 D-Bus、AT-SPI 和系统 Python 的 gi、Pillow 组件。')
  }
}

// Project from the installed plugin's schema. Do not mutate the definitions
// reused by other backends, or advertise missing input and capture devices.
export function linuxDesktopTool(
  definition: ComputerUseToolDefinition,
  session: LinuxSession,
  features: LinuxFeatures,
): ComputerUseToolDefinition | null {
  const parameters = structuredClone(definition.parameters)
  const properties = parameters.properties
  if (!record(properties)) throw new Error('computer_use_plugin_incomplete_toolset')
  const x11 = session === 'x11'
  const sharing = !x11 && features.sources.length > 0
  const pointer = (x11 || sharing) && features.pointer
  const keyboard = (x11 || sharing) && features.keyboard
  let description: string
  if (definition.name === 'window_manage') {
    delete properties.monitor_id
    delete properties.source
    const operations = ['list', 'focus', 'restore', 'launch']
    description = 'List local Linux windows, request focus or restore, or launch an installed desktop application by ID. List again after launch.'
    if (sharing) {
      operations.push('share', 'unshare')
      description += ' On Wayland request share only when visual access is needed. The system chooses a new source with its own window_id. End sharing with unshare.'
      properties.source = { type: 'string', enum: features.sources, description: 'Specify a supported source for share. Prefer a window when available. A monitor may expose other applications.' }
      properties.access = { type: 'string', enum: pointer || keyboard ? ['view', 'control'] : ['view'], description: 'Default view. Control requires RemoteDesktop permission and can send desktop-wide input. Respect the granted devices.' }
    }
    properties.op = { type: 'string', enum: operations }
    properties.window_id = { type: 'string', description: sharing ? 'Required for focus, restore and unshare. Omit for share.' : 'Required for focus and restore.' }
    properties.auto_observe = { type: 'boolean', description: 'Include AT-SPI controls after focus or restore.' }
    properties.app = { type: 'string', description: 'Installed desktop ID, e.g. org.gnome.TextEditor.desktop. No command line or arguments.' }
    delete properties.args
  } else if (definition.name === 'observe') {
    delete properties.inspect
    delete properties.skip_ocr
    description = 'Observe AT-SPI controls in one Linux window. Use @snapshot_id:seq refs. Use mode diff with since_snapshot_id to see changes.'
    properties.mode = { type: 'string', enum: ['full', 'skeleton', 'diff'], description: 'Default full. Skeleton omits unnamed layout containers.' }
    properties.query = { type: 'string', description: 'Match a control name, role, value or automation_id.' }
    delete properties.surface
    if (x11 || sharing) {
      properties.ocr = { type: 'boolean', description: 'Request local OCR of the authorized image when Tesseract is installed.' }
      if (x11) {
        properties.force_vision = { type: 'boolean', description: 'Include an image of this X11 window.' }
      } else {
        description += ' For images use the separate portal: handle from share. Observing that handle includes its image.'
        delete properties.force_vision
      }
    } else {
      delete properties.force_vision
      delete properties.screenshot_resolution
      delete properties.resolution
    }
  } else if (definition.name === 'inspect_visual') {
    if (!x11 && !sharing) return null
    description = x11
      ? 'Crop an observed X11 window using snapshot_id and either region or target_ref.'
      : 'Crop a portal: share using both snapshot_id and region. AT-SPI handles do not grant pixels.'
    // Camera recording belongs to the host, independently of the worker's
    // crop coordinates. Recording a window or system audio is Windows-only.
    if (properties.camera) {
      description += ' For camera video only, use camera="list" or supply a device ID with record_clip or record_start. Use record_checkpoint or record_stop without a device or crop.'
      if (record(properties.audio)) properties.audio.enum = ['none']
    }
    if (!x11) {
      delete properties.target_ref
      if (!properties.camera) parameters.required = ['snapshot_id', 'region']
    }
  } else {
    description = 'Use AT-SPI refs or a unique control selector for click, check, uncheck, set_value or type_text. Prefer editable controls for Unicode.'
    if (pointer || keyboard) {
      description += x11
        ? ' Foreground input requires a focused, unobstructed X11 window and a current snapshot_id.'
        : ' For device input use only a control-enabled portal: share and its current snapshot_id. Input goes to the desktop focus. Observe again to verify.'
    }
    for (const key of ['annotations', 'region', 'label', 'style', 'ttl_ms', 'font_size', 'background', 'color', 'edit',
      'annotation_frame', 'finish_annotation', 'live_frame', 'lines', 'post_wait', 'keep_foreground', 'post_observe_ref']) {
      delete properties[key]
    }
    if (!pointer) delete properties.unique_points
    const actions = ['click', 'set_value', 'type_text', 'check', 'uncheck']
    if (pointer) actions.push('double_click', 'right_click', 'hover', 'scroll', 'drag')
    if (keyboard) actions.push('hotkey')
    const batch = properties.batch
    if (!record(batch) || !record(batch.items) || !record(batch.items.properties)) {
      throw new Error('computer_use_plugin_incomplete_toolset')
    }
    for (const step of [properties, batch.items.properties]) {
      step.action = { type: 'string', enum: actions }
      delete step.hold_ms
      delete step.relative_delta
      if (record(step.target)) step.target.description = 'AT-SPI selector in the observed window, with optional zero-based index.'
      if (!pointer) {
        for (const field of ['point', 'to_point', 'crop_id', 'scroll_delta']) delete step[field]
      }
      if (!pointer || !x11) delete step.to_ref
      if (!keyboard) delete step.keys
      if (!keyboard || !pointer) delete step.modifiers
      step.submit = { type: 'boolean', description: 'Activate the editable control if supported, or send Enter after foreground typing.' }
    }
    properties.auto_observe = { type: 'string', enum: ['full', 'skeleton', 'diff', 'none'], description: 'Post-action AT-SPI controls (default full).' + (sharing ? ' For portal images call observe separately.' : '') }
    if (!x11) {
      delete properties.post_visual_region
      if (record(properties.crop_id)) properties.crop_id.description = 'Use the crop_id from inspect_visual for points measured in that crop.'
    }
    if (!pointer || !x11) {
      delete properties.scroll_mode
      delete properties.scroll_speed
    }
  }
  return { name: definition.name, description, parameters }
}
