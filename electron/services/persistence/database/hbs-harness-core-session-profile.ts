// SPDX-License-Identifier: MPL-2.0
export const HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY =
  'hbsHarnessCoreSessionProfileV1'

export const HBS_HARNESS_CORE_SESSION_PROFILE = 'core_v1'

export type HbsHarnessCoreSessionProfileSeed =
  typeof HBS_HARNESS_CORE_SESSION_PROFILE

function requireHbsHarnessCoreSessionProfileSeed(
  seed: unknown,
): HbsHarnessCoreSessionProfileSeed {
  if (seed !== HBS_HARNESS_CORE_SESSION_PROFILE) {
    throw new TypeError('hbs_harness_core_session_profile_seed_invalid')
  }
  return seed
}

/** Main-only create seed; Renderer-supplied copies of the key are stripped first. */
export function withHbsHarnessCoreSessionProfileSeed(
  metadata: Record<string, unknown> | null | undefined,
  seed: HbsHarnessCoreSessionProfileSeed | undefined,
): Record<string, unknown> | null | undefined {
  if (seed === undefined) return metadata
  return {
    ...(metadata ?? {}),
    [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]:
      requireHbsHarnessCoreSessionProfileSeed(seed),
  }
}

/**
 * An unassigned HBS session may permanently claim Core ownership only when
 * Main provisioned it for the reusable Harness Core. Concrete model, tool,
 * storage, and context capabilities remain turn-bound Host adapters; they are
 * deliberately not encoded as product editions of Core. Renderer metadata
 * cannot mint this authority.
 */
export function isHbsHarnessCoreSessionProfile(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return Boolean(metadata)
    && Object.prototype.hasOwnProperty.call(
      metadata,
      HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
    )
    && metadata?.[HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]
      === HBS_HARNESS_CORE_SESSION_PROFILE
}
