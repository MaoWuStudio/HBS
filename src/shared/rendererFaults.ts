// SPDX-License-Identifier: MPL-2.0
import { diagnosticBoundary, type RendererFault } from '@shared/contracts/diagnostics'

const seen = new WeakSet<Error>()
const names = new Set(['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'AbortError', 'DOMException'])

export function reportRendererFault(source: RendererFault['source'], error: unknown, location: Pick<RendererFault, 'line' | 'column' | 'boundary'> = {}) {
  try {
    if (typeof window.workbench?.reportRendererFault !== 'function') return
    const fault: RendererFault = { source, name: 'UnknownError', line: location.line, column: location.column }
    if (source === 'boundary') fault.boundary = diagnosticBoundary(location.boundary)
    if (error instanceof Error) {
      if (seen.has(error)) return
      seen.add(error)
      if (names.has(error.name)) fault.name = error.name
      // Only numeric coordinates of the first JS frame may leave the renderer.
      const frame = error.stack?.match(/^\s+at [^\r\n]*\.[cm]?[jt]sx?:(\d+):(\d+)\)?\s*$/mu)
      if (frame) {
        fault.line ||= Number(frame[1])
        fault.column ||= Number(frame[2])
      }
    }
    void window.workbench.reportRendererFault(fault).catch(() => {})
  } catch { /* Never recurse into the global rejection handler. */ }
}

export function installRendererFaultHandlers() {
  const onError = (event: ErrorEvent) => reportRendererFault('error', event.error, { line: event.lineno, column: event.colno })
  const onRejection = (event: PromiseRejectionEvent) => reportRendererFault('rejection', event.reason)
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
  }
}
