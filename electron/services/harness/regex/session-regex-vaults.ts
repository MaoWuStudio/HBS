// SPDX-License-Identifier: MPL-2.0
import { RegexSessionVault } from '@shared/regex'

const sessions = new Map<string, RegexSessionVault>()

export function sessionRegexVault(sessionId: string): RegexSessionVault {
  const existing = sessions.get(sessionId)
  if (existing) return existing
  const vault = new RegexSessionVault()
  sessions.set(sessionId, vault)
  return vault
}

export function inheritRegexVault(child: string, parent: string): void {
  if (sessions.has(child)) return
  const inherited = sessions.get(parent)
  if (!inherited) return
  const vault = sessionRegexVault(child)
  for (const { original, category } of inherited.rawEntriesForLocalUiOnly()) vault.maskValue(original, category)
}

export function releaseRegexVault(sessionId: string): void {
  sessions.delete(sessionId)
}
