// SPDX-License-Identifier: MPL-2.0
import { setTimeout as waitForTimers } from 'node:timers/promises'

/** Give queued Chromium IPC a turn between synchronous phases of a chat operation. */
export async function yieldToWorkbench(): Promise<void> {
  if (process.type !== 'browser') return waitForTimers(0)

  const { MessageChannelMain } = await import('electron')
  const { port1, port2 } = new MessageChannelMain()
  try {
    await new Promise<void>(resolve => {
      port1.once('message', () => resolve())
      port1.start()
      port2.postMessage(null)
    })
  } finally {
    port1.close()
    port2.close()
  }
}

/** Cooperate at the existing display-frame cadence without limiting the stream. */
export function createWorkbenchYieldPoint(): () => Promise<void> | undefined {
  let startedAt = performance.now()
  return () => {
    if (performance.now() - startedAt < 16) return
    return yieldToWorkbench().then(() => { startedAt = performance.now() })
  }
}
