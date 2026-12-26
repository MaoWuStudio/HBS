// SPDX-License-Identifier: MPL-2.0
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import { desktopTimingKeys } from './desktop-controller-identity'

type Phase = 'desktop_host_ms' | 'desktop_plugin_ms' | 'desktop_elevation_ms' | 'desktop_approval_ms'
  | 'desktop_queue_ms' | 'desktop_lease_ms' | 'desktop_pause_ms' | 'desktop_wait_ms'
  | 'sidecar_dispatch_ms' | 'sidecar_response_ms'

/** Account for each interval once, including every poll of a conditional list. */
export function startWindowListTiming(identity: DesktopControllerIdentity) {
  const startedAt = performance.now()
  let phase: Phase = 'desktop_host_ms'
  let elapsed = 0
  const durations: Partial<Record<Phase, number>> = {}
  const enter = (next: Phase) => {
    const now = Math.round(performance.now() - startedAt)
    durations[phase] = (durations[phase] ?? 0) + now - elapsed
    phase = next
    elapsed = now
  }
  return {
    enter,
    finish() {
      enter('desktop_host_ms')
      recordDiagnostic({
        kind: 'desktop_timing', tool: 'window_manage', ...desktopTimingKeys(identity),
        durationMs: elapsed, ...durations,
      })
    },
  }
}
