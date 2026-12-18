// SPDX-License-Identifier: MPL-2.0
function isErrorRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isErrorEnvelope(value: unknown): boolean {
  return isErrorRecord(value) && (value.error != null || value.type === 'error' || value.event_type === 'error')
}

/** Extract JSON from an HTTP error or the first actual error event in an SSE body. */
export function parseProviderErrorBody(rawText: string): unknown {
  if (!rawText.trim()) return undefined
  try { return JSON.parse(rawText) as unknown } catch { /* Some endpoints respond with SSE even on non-2xx HTTP. */ }
  let first: unknown
  for (const block of rawText.replace(/\r\n?/gu, '\n').split('\n\n')) {
    const lines = block.split('\n')
    const payload = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n').trim()
    if (!payload || payload === '[DONE]') continue
    let frame: unknown
    try { frame = JSON.parse(payload) as unknown } catch { continue }
    first ??= frame
    if (lines.some(line => /^event:\s*error\s*$/u.test(line))
      || (Array.isArray(frame) ? frame.some(isErrorEnvelope) : isErrorEnvelope(frame))) return frame
  }
  return first
}

export function providerErrorEnvelope(parsed: unknown): unknown {
  return Array.isArray(parsed) ? parsed.find(isErrorEnvelope) ?? parsed.find(isErrorRecord) : parsed
}

export function providerErrorDetail(parsed: unknown): Record<string, unknown> | undefined {
  const candidate = providerErrorEnvelope(parsed)
  if (!isErrorRecord(candidate)) return undefined
  return isErrorRecord(candidate.error) ? candidate.error : candidate
}
