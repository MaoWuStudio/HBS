// SPDX-License-Identifier: MPL-2.0
import { isConversationScope, parseAuxiliarySettings, parseCapabilityBinding, sameCapabilityScope, type AuxiliarySettings, type CapabilityBinding } from '@shared/providers/auxiliaryRouting'

/** Unreadable bindings block their own scope. Never let a malformed task disable unrelated auxiliary work. */
function entries(raw: unknown[]) {
  const rows: { binding: CapabilityBinding; originals: unknown[] }[] = []
  const unknown: unknown[] = []
  for (const entry of raw) {
    let binding: CapabilityBinding
    try { binding = parseCapabilityBinding(entry) }
    catch {
      try {
        if (!entry || typeof entry !== 'object') throw new Error()
        binding = parseCapabilityBinding({ ...entry, mode: 'off', localOnly: undefined })
      } catch { unknown.push(entry); continue }
    }
    const previous = rows.find(item => sameCapabilityScope(item.binding, binding))
    if (!previous) rows.push({ binding, originals: [entry] })
    else {
      previous.binding = parseCapabilityBinding({ ...binding, mode: 'off' })
      previous.originals.push(entry)
    }
  }
  return { rows, unknown }
}

export function storedAuxiliarySettings(raw: unknown) {
  if (!raw || typeof raw !== 'object') return parseAuxiliarySettings(raw)
  const routes = 'routes' in raw && Array.isArray(raw.routes) ? entries(raw.routes).rows.map(row => row.binding) : undefined
  const scopes = 'scopes' in raw && raw.scopes && typeof raw.scopes === 'object' && !Array.isArray(raw.scopes)
    ? Object.fromEntries(Object.entries(raw.scopes).filter(([key]) => isConversationScope(key))) : undefined
  return parseAuxiliarySettings({ ...raw, ...(routes && { routes }), ...(scopes && { scopes }) })
}

/** Preserve future scope families and fields when an older desktop edits one model. */
export function preserveConversationScopes(raw: unknown, scopes: NonNullable<AuxiliarySettings['scopes']>) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return scopes
  const retained = new Map<string, unknown>(Object.entries(scopes))
  for (const [key, value] of Object.entries(raw)) {
    if (!isConversationScope(key)) { retained.set(key, value); continue }
    if (!value || typeof value !== 'object') continue
    const extra = Object.fromEntries(Object.entries(value).filter(([name]) => name !== 'prediction' && name !== 'compaction'))
    if (Object.keys(extra).length) retained.set(key, { ...extra, ...scopes[key] })
  }
  return Object.fromEntries(retained)
}

export function preserveCapabilityRows(raw: unknown, routes: CapabilityBinding[]) {
  if (!Array.isArray(raw)) return routes
  const previous = entries(raw)
  return [...routes.flatMap(row => {
    const stored = previous.rows.find(item => sameCapabilityScope(item.binding, row))
    if (stored && JSON.stringify(stored.binding) === JSON.stringify(row)) return stored.originals
    return [row]
  }), ...previous.unknown]
}
