// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseToolDefinition } from '@shared/computer-use/computerUseTools'
import { desktopPlatform } from '../host/platform-composition'
import { detectLinuxDisplay } from '../host/platform-environment'
import { linuxDesktopLaunch, linuxDesktopTool, probeLinuxDesktop } from './linux-desktop'
import { windowsDesktopLaunch } from './windows-desktop'

export interface ComputerUseSidecarPathOptions {
  readonly isPackaged?: boolean
  readonly resourcesPath?: string
  readonly moduleDir?: string
  readonly envOverridePath?: string
  readonly arch?: NodeJS.Architecture
  readonly elevated?: boolean
  readonly persistentElevation?: boolean
  readonly onDisconnected?: () => void
}

interface DesktopLaunch {
  readonly executable: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

type ToolProjection = (definition: ComputerUseToolDefinition) => ComputerUseToolDefinition | null

interface DesktopBackend {
  readonly protocol: 'mcp' | 'linux-worker'
  readonly cancellation: 'notify' | 'terminate'
  readonly prepareTools: () => Promise<ToolProjection>
  launch(options: ComputerUseSidecarPathOptions, border: boolean, signal?: AbortSignal): DesktopLaunch | Promise<DesktopLaunch>
}

const windows: DesktopBackend = {
  protocol: 'mcp',
  cancellation: 'notify',
  prepareTools: async () => definition => {
    if (definition.name !== 'act' && definition.name !== 'observe') return definition
    const properties = definition.parameters.properties
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return definition
    // The native default picks a local update or a diff. Keep the original
    // plugin contract intact for scripts and already persisted tool calls.
    const visible = { ...properties } as Record<string, unknown>
    if (definition.name === 'observe') {
      delete visible.since_snapshot_id
      if (visible.force_vision) visible.inspect ??= { type: 'boolean', description: 'Read one fresh detailed image of this target.' }
      delete visible.force_vision
      visible.mode = { type: 'string', enum: ['skeleton', 'full'], description: 'Omit for automatic feedback. Use skeleton to refresh the list, full for expanded detail.' }
      return { ...definition, description: 'Observe missing or changed window state. Reuse current action feedback. Expand via root_ref or use inspect=true for detail.',
        parameters: { ...definition.parameters, properties: visible } }
    }
    delete visible.ttl_ms
    delete visible.auto_observe
    delete visible.post_observe_ref
    if (visible.window_id) visible.window_id = { type: 'string', description: 'Omit for clear_annotations, a single current control reference, or the exact point-only call specified by post_visual.next_click or post_observation.next_click.' }
    const required = Array.isArray(definition.parameters.required)
      ? definition.parameters.required.filter(key => key !== 'window_id') : []
    return { ...definition, description: 'Act on a window. Use lines for independent clicks or drags, batch for other predictable steps. When the latest image offers next_click, send only {"point":[x,y]} for one left click. Otherwise use full arguments or action + target_ref from the current complete list. Check returned state.',
      parameters: { ...definition.parameters, required, properties: visible } }
  },
  launch: windowsDesktopLaunch,
}

function linux(session: 'x11' | 'wayland'): DesktopBackend {
  return {
    protocol: 'linux-worker',
    // Dropping X11 or the portal D-Bus connection releases the input lease.
    cancellation: 'terminate',
    async prepareTools() {
      const features = await probeLinuxDesktop(session)
      return definition => linuxDesktopTool(definition, session, features)
    },
    launch: options => linuxDesktopLaunch(session, options),
  }
}
const linuxBackends = { x11: linux('x11'), wayland: linux('wayland') }

/** Both tool exposure and sidecar startup use the same selection. Recheck
 * session availability without switching to another desktop implicitly. */
export function currentDesktopBackend(): DesktopBackend | undefined {
  switch (desktopPlatform.kind) {
    case 'windows': return windows
    case 'x11':
    case 'wayland':
      return detectLinuxDisplay(process.env) === desktopPlatform.kind ? linuxBackends[desktopPlatform.kind] : undefined
    case 'none': return undefined
  }
}

export function desktopBackendUnavailableReason(): string {
  if (desktopPlatform.kind === 'none') {
    switch (desktopPlatform.reason) {
      case 'headless': return '无界面运行模式不提供桌面控制。'
      case 'no-display': return '未检测到可供桌面控制使用的 Linux X11 或 Wayland 会话。'
      case 'unsupported': return '桌面控制当前支持 Windows 和 Linux。'
    }
  }
  return '桌面控制会话已不可用。'
}
