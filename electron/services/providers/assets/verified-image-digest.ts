// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isCanonicalRuntimeImageBase64 } from '@shared/runtime/context/runtimePromptImage'
import type { HarnessImagePart } from '@hongbaoshu/harness-core'

// Only byte-verifying owners populate this map. Serialized message fields never establish trust.
const digests = new WeakMap<HarnessImagePart['source'], string>()
export function rememberVerifiedImageDigest(part: HarnessImagePart, digest: string): void {
  if (part.source.type === 'base64' && Object.isFrozen(part.source)
    && Object.getOwnPropertyDescriptor(part.source, 'data')?.writable === false) digests.set(part.source, digest)
}
export function verifiedImageDigest(part: HarnessImagePart): string | undefined {
  return digests.get(part.source)
}

/** Preserve exact cache identity for unverified/noncanonical input as well. */
export function imagePreparationIdentity(part: HarnessImagePart): string {
  if (part.source.type !== 'base64') return part.source.url
  const verified = verifiedImageDigest(part)
  if (verified) return 'bytes:' + verified
  if (!isCanonicalRuntimeImageBase64(part.source.data)) return 'base64:' + createHash('sha256').update(part.source.data).digest('hex')
  const digest = createHash('sha256').update(part.source.data, 'base64').digest('hex')
  rememberVerifiedImageDigest(part, digest)
  return 'bytes:' + digest
}
