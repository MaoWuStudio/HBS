// SPDX-License-Identifier: MPL-2.0
/** Provenance of a captured web representation, not a claim that two captures agree. */
export interface WebObservation {
  source: 'http_response' | 'rendered_dom'
  representation: 'extracted_html' | 'response_body' | 'rendered_text'
  url: string
  capturedAt: string
  localTime: string
  timeZone: string
}

export function createWebObservation(input: Omit<WebObservation, 'localTime' | 'timeZone'> & { timeZone?: string }): WebObservation {
  const timeZone = input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(input.capturedAt)).map(part => [part.type, part.value]))
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace(/^GMT/, '')
  return { ...input, timeZone, localTime: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${offset}` }
}
