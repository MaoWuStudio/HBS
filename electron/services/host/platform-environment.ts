// SPDX-License-Identifier: MPL-2.0
export interface HostEnvironment {
  readonly platform: NodeJS.Platform
  readonly arch: NodeJS.Architecture
  readonly host: 'desktop' | 'headless'
  readonly display: 'native' | 'x11' | 'wayland' | 'none'
}

export function detectLinuxDisplay(env: NodeJS.ProcessEnv): 'wayland' | 'x11' | 'none' {
  const session = env.XDG_SESSION_TYPE?.trim().toLowerCase()
  if (session === 'wayland' || (session !== 'x11' && env.WAYLAND_DISPLAY)) return 'wayland'
  return env.DISPLAY ? 'x11' : 'none'
}

/** Keep process environment values out of the shared snapshot. XWayland may
 * provide DISPLAY without granting access to the native Wayland desktop. */
export function detectHostEnvironment(
  host: HostEnvironment['host'],
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  env: NodeJS.ProcessEnv,
): HostEnvironment {
  let display: HostEnvironment['display'] = 'none'
  if (host === 'desktop') {
    if (platform === 'win32' || platform === 'darwin') display = 'native'
    if (platform === 'linux') display = detectLinuxDisplay(env)
  }
  return Object.freeze({ host, platform, arch, display })
}
