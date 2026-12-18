// SPDX-License-Identifier: MPL-2.0
let rendererPerformanceProbeInstalled = false

type RendererPerfInteraction = {
  label: string
  start: number
  end: number
}

const rendererPerfInteractions: RendererPerfInteraction[] = []

function isRendererPerformanceProbeEnabled() {
  if (typeof window === 'undefined') {
    return false
  }
  try {
    return import.meta.env.DEV
      || window.localStorage.getItem('hongbaoshu.rendererPerfProbe') === '1'
  } catch {
    return import.meta.env.DEV
  }
}

export function markRendererInteraction(label: string, windowMs = 2500) {
  if (
    typeof window === 'undefined'
    || typeof performance === 'undefined'
    || !isRendererPerformanceProbeEnabled()
  ) {
    return
  }

  const now = performance.now()
  rendererPerfInteractions.push({
    label,
    start: now,
    end: now + windowMs,
  })
  const cutoff = now - 5000
  while (rendererPerfInteractions.length > 0 && rendererPerfInteractions[0].end < cutoff) {
    rendererPerfInteractions.shift()
  }
}

function getRendererPerfInteractionLabels(start: number, duration: number): string[] {
  const end = start + duration
  return rendererPerfInteractions
    .filter((item) => item.start <= end && item.end >= start)
    .map((item) => item.label)
}

export function installRendererPerformanceProbe() {
  if (
    rendererPerformanceProbeInstalled
    || typeof window === 'undefined'
    || typeof PerformanceObserver === 'undefined'
    || !isRendererPerformanceProbeEnabled()
  ) {
    return
  }

  const supportedTypes = PerformanceObserver.supportedEntryTypes ?? []
  if (!supportedTypes.includes('longtask')) {
    return
  }

  rendererPerformanceProbeInstalled = true
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration < 80) {
          continue
        }
        console.warn('[RendererPerf] long task', {
          durationMs: Math.round(entry.duration),
          startMs: Math.round(entry.startTime),
          name: entry.name,
          interactions: getRendererPerfInteractionLabels(entry.startTime, entry.duration),
        })
      }
    })
    observer.observe({ type: 'longtask', buffered: true })
  } catch {
    rendererPerformanceProbeInstalled = false
  }
}
