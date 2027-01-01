// SPDX-License-Identifier: MPL-2.0
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { afterEach, vi } from 'vitest'
import type { ComputerUseService } from '../computer-use-service'
import type { ComputerUseSidecarClient, SidecarToolCallResult } from '../sidecar-client'

export function trackDesktopServices() {
  const services: ComputerUseService[] = []

  afterEach(async () => {
    while (services.length > 0) await services.pop()?.shutdown()
  })
  return services
}

export function makeIdentity(rootSessionId: string, sessionId = rootSessionId): DesktopControllerIdentity {
  return {
    sessionId,
    rootSessionId,
    turnId: `turn-${rootSessionId}`,
    callId: `call-${rootSessionId}`,
    actor: sessionId === rootSessionId ? 'main-agent' : 'agent-task',
    label: `Session ${rootSessionId}`,
  }
}

export function makeSidecarClient(
  callTool: ComputerUseSidecarClient['callTool'] | ReturnType<typeof vi.fn>,
  configureOverlay: ComputerUseSidecarClient['configureOverlay'] | ReturnType<typeof vi.fn> = vi.fn(async () => {}),
): ComputerUseSidecarClient {
  return {
    callTool,
    isAlive: () => true,
    configureOverlay,
    notifyTurnEnded: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } as unknown as ComputerUseSidecarClient
}

export function jsonSidecarResult(payload: unknown, extras: SidecarToolCallResult['content'] = [], isError = false): SidecarToolCallResult {
  return { isError, content: [{ type: 'text', text: JSON.stringify(payload) }, ...extras] }
}
