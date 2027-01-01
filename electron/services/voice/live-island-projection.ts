// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import type { LiveIslandSnapshot } from '@shared/live/liveIslandState'

export function projectLiveDesktop(state: ComputerUseStatusSnapshot): LiveIslandSnapshot['desktopControl'] {
  const { sessionId, rootSessionId, status, targetScope, controllerLabel, targetWindowTitle, activeStepTitle, queuedControllers } = state
  return status === 'idle' ? null : { sessionId, rootSessionId, status, controllerLabel, targetWindowTitle, activeStepTitle,
    ...((state.activeToolName === 'observe' || state.activeToolName === 'inspect_visual') && { observing: true }),
    ...(state.activeToolName === null && status === 'running' && !state.lastError && { betweenSteps: true }),
    ...(state.lastError && !state.activeToolName && status === 'running' && { failed: true }),
    ...(state.waitingForInput && { waitingForInput: true }),
    ...(state.scrolling && { scrolling: true }),
    ...(state.waitingForScene && { waitingForScene: true }),
    targetScope: targetScope ?? 'window', queuedControllers: queuedControllers ?? [] }
}

interface IslandInputs extends Pick<LiveIslandSnapshot, 'call' | 'watch' | 'desktopControl' | 'expanded'> {
  ending: boolean
  sameDesktop: boolean
  compacting: boolean
  startingLocal: boolean
  hint: LiveIslandSnapshot['delayHint']
  waitingForVoice: boolean
}

export function projectLiveIsland(input: IslandInputs): LiveIslandSnapshot {
  const { call, watch, desktopControl: desktop, hint } = input
  const task = call?.delegatedTaskStatus
  const phase = task === 'waiting_approval' || task === 'waiting_question' ? task
    : desktop?.status === 'paused' ? 'paused' : call?.status === 'error' ? 'error'
      : input.compacting ? 'compacting'
      : desktop || task === 'working' ? 'working'
        : call ? call.status === 'ready' || call.status === 'ended' ? 'listening' : call.status
          : watch ? 'watching' : 'idle'
  const eligible = (!call || !input.ending) && call?.status !== 'error' && call?.owner.actorKind !== 'secretary'
    && (!call || !desktop || input.sameDesktop)
    && (phase === 'working' || phase === 'thinking' || phase === 'listening' || phase === 'speaking')
  const modelWaiting = desktop
    ? desktop.betweenSteps && !desktop.waitingForScene && !desktop.waitingForInput && !desktop.scrolling
    : input.waitingForVoice || task === 'working' || phase === 'thinking'
  return { phase, hostVisible: false, call, watch, desktopControl: desktop, expanded: input.expanded,
    ...(phase === 'connecting' && call && input.startingLocal && !input.ending
      && call.owner.actorKind !== 'secretary' && { delayHint: 'local-starting' as const }),
    ...(eligible && hint && (hint === 'network' || modelWaiting) && { delayHint: hint }) }
}
