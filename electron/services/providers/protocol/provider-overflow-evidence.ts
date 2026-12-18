// SPDX-License-Identifier: MPL-2.0
import { extractProviderContextWindowOverflowEvidence } from '@shared/providers/provider-context-window-error'
import type { ProviderContextWindowOverflowAdapter, ProviderContextWindowOverflowEvidence } from '@shared/providers/modelCapabilities'

const overflow = new WeakMap<object, ProviderContextWindowOverflowEvidence>()

/** Preserve bounded evidence across the public-error sanitization boundary. */
export function withOverflowLimit<T extends object>(event: T, error: unknown, adapter: ProviderContextWindowOverflowAdapter): T {
  const evidence = extractProviderContextWindowOverflowEvidence(error, adapter)
  if (evidence) overflow.set(event, evidence)
  return event
}

export function inheritOverflowLimit(event: object, source: object) {
  const evidence = overflow.get(source)
  if (evidence) overflow.set(event, evidence)
}

export const providerOverflowLimit = (event: object) => overflow.get(event)
