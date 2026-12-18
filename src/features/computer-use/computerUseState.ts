// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import type {
  ComputerUseControlRequest,
  ComputerUseControlResult,
  ComputerUseStatusSnapshot,
} from '@shared/computer-use/computerUseState'

let state: ComputerUseStatusSnapshot | null = null
const listeners = new Set<() => void>()
let release: (() => void) | undefined
let generation = 0

function getWorkbench() {
  return typeof window === 'undefined' ? null : window.workbench
}

export function acceptComputerUseState(next: ComputerUseStatusSnapshot): void {
  if (state && next.revision < state.revision) return
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!release) {
    const current = ++generation
    const workbench = getWorkbench()
    release = workbench?.onComputerUseStateChanged?.(acceptComputerUseState) ?? (() => {})
    void workbench?.computerUseGetState?.()
      .then((next) => {
        if (current === generation && next) acceptComputerUseState(next)
      })
      .catch((error) => {
        console.error('[ComputerUse state]', error)
      })
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      release?.()
      release = undefined
      state = null
      generation += 1
    }
  }
}

const idleSubscribe = () => () => {}
const emptySnapshot = () => null

export function readComputerUseState(): ComputerUseStatusSnapshot | null {
  return state
}

export function useComputerUseState(enabled = true): ComputerUseStatusSnapshot | null {
  return useSyncExternalStore(
    enabled ? subscribe : idleSubscribe,
    enabled ? readComputerUseState : emptySnapshot,
    emptySnapshot,
  )
}

export async function controlComputerUse(
  request: ComputerUseControlRequest,
): Promise<ComputerUseControlResult | null> {
  const workbench = getWorkbench()
  if (!workbench?.computerUseControl) return null
  const result = await workbench.computerUseControl(request)
  if (result?.snapshot) {
    acceptComputerUseState(result.snapshot)
  }
  return result
}

export function resetComputerUseStateForTesting(): void {
  release?.()
  release = undefined
  state = null
  generation += 1
  for (const listener of listeners) listener()
}
