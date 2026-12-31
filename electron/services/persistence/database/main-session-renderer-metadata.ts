// SPDX-License-Identifier: MPL-2.0
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import { SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS } from '@shared/runtime/sessionExecutionRoute'
import {
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
} from '@shared/runtime/context/contextCompactionTriggerStateMetadata'

import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from './harness-session-transcript-owner'
import { HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY } from './hbs-harness-core-session-profile'

/** Main authority fields that must never cross into the Renderer read/write model. */
export const MAIN_RESERVED_SESSION_METADATA_KEYS = Object.freeze([
  GEMINI_RESPONSE_RECORDING_METADATA_KEY,
  AGENT_TASK_METADATA_KEY,
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
  'sessionProfile',
  'workspaceContext',
  'specialistId',
  'extensionInstallationId',
  'extensionPackageId',
  'extensionSessionKey',
  'extensionAgentAppId',
  'extensionAgentOwner',
  'extensionAgentScope',
  'extensionModelScope',
  'extensionBackground',
  'extensionRoleInstructions',
  'extensionPromptModules',
  'extensionSessionProfileId',
  'extensionSessionTags',
  'extensionEnvelopeMode',
  'extensionSkills',
  'extensionAllowedMcpTools',
  'extensionMcpServers',
  'extensionAllowWebSearch',
  'secretaryBackground',
  'hbsHarnessCoreToolPrefixV1',
  'hbsHarnessCoreToolPrefixCaptureV1',
  'hbsLiveLeanToolDisclosureV1',
  'capabilityBrokerState',
  'permissionWorkspaceRootIds',
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
  RUNTIME_TURN_CHECKPOINT_METADATA_KEY,
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
  SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
  ...SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS,
])

/** Produces a detached, Renderer-safe copy without mutating the authoritative metadata. */
export function projectRendererReadableSessionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!metadata) return metadata
  const projected = { ...metadata }
  for (const key of MAIN_RESERVED_SESSION_METADATA_KEYS) delete projected[key]
  return projected
}
