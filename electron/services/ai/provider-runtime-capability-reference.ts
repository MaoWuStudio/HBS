// SPDX-License-Identifier: MPL-2.0
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import { validateProviderToolCallReference } from '@shared/providers/providerToolCallReference'

export type ProviderRuntimeCapabilityReferenceProjection =
  | { readonly accepted: true; readonly providerToolCallRef?: ProviderToolCallReference }
  | { readonly accepted: false }

export function projectProviderRuntimeCapabilityReference(
  chunk: Readonly<{ providerToolCallRef?: unknown }>,
): ProviderRuntimeCapabilityReferenceProjection {
  const validation = validateProviderToolCallReference(
    chunk.providerToolCallRef,
    {
      fieldPresent: Object.prototype.hasOwnProperty.call(chunk, 'providerToolCallRef'),
    },
  )
  if (validation.status === 'invalid') return { accepted: false }
  return {
    accepted: true,
    ...(validation.status === 'valid'
      ? { providerToolCallRef: validation.reference }
      : {}),
  }
}
