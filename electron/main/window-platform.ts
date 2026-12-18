// SPDX-License-Identifier: MPL-2.0
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import type { App, BrowserWindow, Display, Rectangle } from 'electron'
import type { HostEnvironment } from '../services/host/platform-environment'

type Monitor = { bounds: Rectangle; output: number; desktop: number }
type CommandLine = Pick<App['commandLine'], 'getSwitchValue' | 'hasSwitch'>
const inputMarker = 'disp_monitor_sanity_check_layout:---INPUT---'
const outputMarker = 'disp_monitor_validate_and_compute_layout:---OUTPUT---'

// Only WSLg's own socket can use the RDP monitor mapping. A nested compositor
// or an Xvfb test can inherit WSL_DISTRO_NAME and WAYLAND_DISPLAY.
function wslgSocket(host: HostEnvironment, env: NodeJS.ProcessEnv, args: CommandLine) {
  if (host.platform !== 'linux' || host.host !== 'desktop' || host.display !== 'wayland'
    || !env.WSL_DISTRO_NAME || !env.WAYLAND_DISPLAY || (env.DISPLAY && !/^:0(?:\.0)?$/u.test(env.DISPLAY))
    || args.getSwitchValue('ozone-platform') === 'x11') return
  if (path.posix.isAbsolute(env.WAYLAND_DISPLAY)) return env.WAYLAND_DISPLAY
  if (env.XDG_RUNTIME_DIR) return path.posix.join(env.XDG_RUNTIME_DIR, env.WAYLAND_DISPLAY)
}

// WSLg can round a Windows fractional scale down to a whole Wayland output
// scale. Its latest monitor transaction records both, including the final
// Weston coordinates. Never infer DPI from resolution or physical size.
function parseMonitors(lines: string[]): Monitor[] {
  const pending = new Map<string, { desktop?: number; bounds?: Rectangle; output?: number; client?: number }>()
  let output = false
  for (const line of lines) {
    if (line.includes(outputMarker)) { output = true; continue }
    const match = /rdpMonitor\[(\d+)\]:\s*(.*)/u.exec(line)
    if (!match) continue
    const [, id, field] = match
    const entry = pending.get(id) ?? {}
    pending.set(id, entry)
    if (!output) {
      const desktop = /^desktopScaleFactor:(\d+),/u.exec(field)
      if (desktop) entry.desktop = Number(desktop[1]) / 100
    } else {
      const area = /^weston x:(-?\d+), y:(-?\d+), width:(\d+), height:(\d+)/u.exec(field)
      const scale = /^scale:(\d+), clientScale:([\d.]+)\s*$/u.exec(field)
      if (area) entry.bounds = { x: Number(area[1]), y: Number(area[2]), width: Number(area[3]), height: Number(area[4]) }
      if (scale) { entry.output = Number(scale[1]); entry.client = Number(scale[2]) }
    }
  }
  const monitors: Monitor[] = []
  for (const { bounds, desktop, output, client } of pending.values()) {
    // Only compensate a confirmed fractional remainder. Already scaled,
    // incomplete and unsupported layouts stay on Electron's native path.
    // MS-RDPEDISP specifies DesktopScaleFactor in percent from 100 to 500.
    if (bounds && desktop && output && desktop <= 5 && desktop > output
      && Math.floor(desktop) === output && client === output) monitors.push({ bounds, desktop, output })
  }
  return monitors
}

async function isWslgSocket(socket: string) {
  const [active, wslg] = await Promise.all([stat(socket), stat('/mnt/wslg/runtime-dir/wayland-0')])
  return active.isSocket() && active.dev === wslg.dev && active.ino === wslg.ino
}

async function readMonitors() {
  const file = await open('/mnt/wslg/weston.log', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile()) return []
    // Scan backwards in blocks. Do not load the entire session log, retain
    // unrelated lines, or use a stale monitor after a new layout starts.
    const block = Buffer.alloc(16384)
    const lines: string[] = []
    let carry = ''
    for (let end = info.size; end > 0;) {
      const start = Math.max(0, end - block.length)
      const { bytesRead } = await file.read(block, 0, end - start, start)
      if (bytesRead !== end - start) return []
      const rows = (block.toString('latin1', 0, bytesRead) + carry).split('\n')
      carry = start ? rows.shift()! : ''
      for (let i = rows.length - 1; i >= 0; i--) {
        const line = rows[i]
        if (line.includes(inputMarker)) return parseMonitors(lines.reverse())
        if (line.includes('rdpMonitor[') || line.includes(outputMarker)) lines.push(line)
      }
      end = start
    }
    return []
  } finally { await file.close() }
}

export function createWindowPlatform(host: HostEnvironment, env: NodeJS.ProcessEnv, args: CommandLine) {
  const socket = wslgSocket(host, env, args)
  const explicitScale = env.GDK_SCALE || env.GDK_DPI_SCALE || args.hasSwitch('force-device-scale-factor') || args.hasSwitch('high-dpi-support')
  let wslg = false
  let monitors: Monitor[] = []
  let revision = 0
  return {
    async refreshDisplays() {
      if (!socket) return false
      const request = ++revision
      const active = await isWslgSocket(socket).catch(() => false)
      const next = active && !explicitScale ? await readMonitors().catch(() => []) : []
      if (request !== revision) return false
      wslg = active
      if (JSON.stringify(monitors) === JSON.stringify(next)) return false
      monitors = next
      return true
    },
    // Only compensate the missing part of the OS scale, independently of the user's zoom.
    scaleForDisplay({ bounds, scaleFactor }: Pick<Display, 'bounds' | 'scaleFactor'>) {
      const monitor = monitors.find(m => m.output === scaleFactor && m.bounds.x === bounds.x && m.bounds.y === bounds.y
        && m.bounds.width === bounds.width && m.bounds.height === bounds.height)
      return monitor ? monitor.desktop / scaleFactor : 1
    },
    sendToBackground(window: Pick<BrowserWindow, 'hide' | 'minimize'>) {
      // WSLg can leave the Windows peer displaying a frozen frame after hide().
      // Minimize keeps a working restore target even without a Linux tray.
      if (wslg) {
        window.minimize()
        return 'minimized'
      }
      window.hide()
      return 'hidden'
    },
  }
}
