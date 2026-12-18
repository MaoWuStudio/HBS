// SPDX-License-Identifier: MPL-2.0
import {
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  normalizeHbsNewSessionPermissionModeId,
  type HbsNewSessionPermissionModeId,
} from '@shared/permissions/permissionProfiles'
import {
  PROVISIONAL_SESSION_METADATA_KEY,
  readProvisionalSessionMetadata,
  type ProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'

import {
  stringifyHarnessTranscriptOwnerSeededMetadata,
  type HarnessSessionTranscriptOwnerSeed,
} from './harness-session-transcript-owner'
import {
  isHbsHarnessCoreSessionProfile,
  withHbsHarnessCoreSessionProfileSeed,
  type HbsHarnessCoreSessionProfileSeed,
} from './hbs-harness-core-session-profile'
import {
  parseMetadata,
  stringifyMetadata,
} from './startup-interrupted-message-recovery'

export function withInitialPermissionModeSeed(
  metadata: Record<string, unknown> | null | undefined,
  modeId: HbsNewSessionPermissionModeId | undefined,
): Record<string, unknown> | null | undefined {
  if (modeId === undefined) return metadata
  return {
    ...(metadata ?? {}),
    [HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]: {
      schemaVersion: 1,
      modeId: normalizeHbsNewSessionPermissionModeId(modeId),
    },
  }
}

/** Encodes creation-only Main seeds after caller metadata has been sanitized. */
export function stringifyNewSessionMetadata(
  metadata: Record<string, unknown> | null | undefined,
  seeds: Readonly<{
    permissionMode: HbsNewSessionPermissionModeId | undefined
    harnessCoreProfile: HbsHarnessCoreSessionProfileSeed | undefined
    transcriptOwner: HarnessSessionTranscriptOwnerSeed | undefined
    provisionalSession?: ProvisionalSessionMetadata
  }>,
): string | null {
  const infrastructureSeeded = withHbsHarnessCoreSessionProfileSeed(
    withInitialPermissionModeSeed(metadata, seeds.permissionMode),
    seeds.harnessCoreProfile,
  )
  const seeded = seeds.provisionalSession === undefined
    ? infrastructureSeeded
    : {
        ...(infrastructureSeeded ?? {}),
        [PROVISIONAL_SESSION_METADATA_KEY]: seeds.provisionalSession,
      }
  const serialized = seeds.transcriptOwner === undefined
    ? stringifyMetadata(seeded)
    : stringifyHarnessTranscriptOwnerSeededMetadata(seeded, seeds.transcriptOwner)
  if (
    seeds.harnessCoreProfile !== undefined
    && !isHbsHarnessCoreSessionProfile(parseMetadata(serialized))
  ) {
    throw new Error('hbs_harness_core_session_profile_metadata_serialize_failed')
  }
  if (seeds.provisionalSession !== undefined) {
    const provisional = readProvisionalSessionMetadata(parseMetadata(serialized))
    if (
      !provisional
      || provisional.schemaVersion !== seeds.provisionalSession.schemaVersion
      || provisional.kind !== seeds.provisionalSession.kind
      || provisional.ownerToken !== seeds.provisionalSession.ownerToken
      || provisional.createdAt !== seeds.provisionalSession.createdAt
    ) {
      throw new Error('provisional_session_metadata_serialize_failed')
    }
  }
  return serialized
}
