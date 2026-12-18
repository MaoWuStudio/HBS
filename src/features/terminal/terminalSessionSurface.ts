// SPDX-License-Identifier: MPL-2.0
export type TerminalSessionSurface = `terminal-session:${string}`

const PREFIX = 'terminal-session:'

export function terminalSessionSurface(sessionId: string): TerminalSessionSurface {
  return `${PREFIX}${encodeURIComponent(sessionId)}`
}

export function isTerminalSessionSurface(surface: string | null | undefined): surface is TerminalSessionSurface {
  return surface?.startsWith(PREFIX) === true
}

export function terminalSurfaceSessionId(surface: string): string | null {
  if (!isTerminalSessionSurface(surface)) return null
  try {
    const id = decodeURIComponent(surface.slice(PREFIX.length))
    return id || null
  } catch {
    return null
  }
}
