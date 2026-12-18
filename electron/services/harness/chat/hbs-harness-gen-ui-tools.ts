// SPDX-License-Identifier: MPL-2.0
import type { RuntimeToolName } from '@shared/gen-ui/runtimePreview'
import { previewRegistration, runPreviewRequest } from './hbs-harness-runtime-preview'
import { assertObjectJsonSchema, type HarnessToolResolver, type JsonValue } from '@hongbaoshu/harness-core'
import {
  PUBLISH_UI_MODEL_DESCRIPTION,
  PUBLISH_UI_TOOL_NAME,
  publishUiToolParameters,
  UI_ARTIFACT_DELIVERY_RESULT_TYPE,
  type ChatUiArtifactDeliveryResult,
  type ChatUiDraftPrepareResult,
  type GenUiPreferredLayout,
} from '@shared/chat/chatUiArtifactDelivery'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { ensureSessionUiDraftDirectory, sealGenUiBundle } from '../../gen-ui/gen-ui-bundle-store'
import { allocateGenUiArtifactIdentity, seedNextRevisionUiState } from '../../gen-ui/gen-ui-state-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { grantGenUiDraftDirectoryLease } from '../../tools/permissions/gen-ui-draft-lease'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome, type HbsHarnessToolRegistration } from './hbs-harness-tool-resolver'

export interface HbsHarnessGenUiToolOptions {
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly enabled?: boolean
  readonly allowPublish?: boolean
  readonly previewTools?: readonly RuntimeToolName[]
  readonly signal?: AbortSignal
}

export function createHbsHarnessGenUiToolRegistrations(
  input: Pick<HbsHarnessGenUiToolOptions, 'enabled' | 'allowPublish' | 'previewTools'> = {},
): readonly HbsHarnessToolRegistration[] {
  if (input.enabled === false) return []
  if (input.allowPublish === false) return (input.previewTools ?? []).filter(name => name === 'inspect_runtime').map(previewRegistration)
  const entry = getCanonicalToolRegistryEntry(PUBLISH_UI_TOOL_NAME)!
  const inputSchema = publishUiToolParameters()
  assertObjectJsonSchema(inputSchema)
  return [
    {
      capabilityId: entry.capabilityId,
      definition: {
        name: entry.wireName,
        description: PUBLISH_UI_MODEL_DESCRIPTION,
        inputSchema,
      },
      concurrency: 'serial',
    },
    ...(input.previewTools ?? []).map(previewRegistration),
  ]
}

function parsePublishUiFilesInput(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('gen_ui_files_entry_invalid')
      }
      const rec = item as Record<string, unknown>
      if (typeof rec.path !== 'string' || typeof rec.content !== 'string') {
        throw new Error('gen_ui_files_entry_invalid')
      }
      out[rec.path] = rec.content
    }
    return out
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.every(([, item]) => typeof item === 'string')) {
      return value as Readonly<Record<string, string>>
    }
  }
  throw new Error('gen_ui_files_invalid')
}

export function createHbsHarnessGenUiToolResolver(input: HbsHarnessGenUiToolOptions): HarnessToolResolver {
  return createHbsHarnessToolResolver({
    sessionId: input.sessionId,
    turnId: input.turnId,
    registrations: createHbsHarnessGenUiToolRegistrations(input),
    executionPort: {
      execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
        const signal = input.signal ? AbortSignal.any([input.signal, request.signal]) : request.signal
        const assertCurrent = () => {
          signal.throwIfAborted()
          if (getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) {
            throw new Error('gen_ui_turn_retired')
          }
        }
        try {
          assertCurrent()
          const args = request.arguments ?? {}
          if (request.toolName !== PUBLISH_UI_TOOL_NAME) {
            return runPreviewRequest(input.sessionId, request.toolName, args, signal, assertCurrent)
          }
          const action = args.action === undefined ? 'publish' : args.action
          if (action !== 'publish' && action !== 'prepare_draft') {
            throw new Error('gen_ui_action_invalid')
          }

          if (action === 'prepare_draft') {
            const prepared = ensureSessionUiDraftDirectory(input.sessionId, args.draftSlug)
            grantGenUiDraftDirectoryLease({
              sessionId: input.sessionId,
              runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
              canonicalDirectory: prepared.draftPath,
            })
            const outcome: ChatUiDraftPrepareResult = {
              status: 'prepared',
              draftSlug: prepared.draftSlug,
              draftPath: prepared.draftPath,
            }
            const text = JSON.stringify(outcome)
            return {
              status: 'completed',
              content: [{ type: 'text', text }],
              programData: JSON.parse(text) as JsonValue,
            }
          }

          const title = typeof args.title === 'string' ? args.title.trim() : ''
          const summaryText = typeof args.summaryText === 'string' ? args.summaryText.trim() : ''
          if (!title) throw new Error('gen_ui_title_required')
          if (!summaryText) throw new Error('gen_ui_summary_text_required')

          const preferredLayout: GenUiPreferredLayout = args.preferredLayout === 'wide' ? 'wide' : 'inline'
          if (args.preferredLayout !== undefined && args.preferredLayout !== 'inline' && args.preferredLayout !== 'wide') {
            throw new Error('gen_ui_preferred_layout_invalid')
          }
          const parsedFiles = parsePublishUiFilesInput(args.files)
          if (args.entry !== undefined && typeof args.entry !== 'string') {
            throw new Error('gen_ui_entry_invalid')
          }
          if (args.baseArtifactId !== undefined && typeof args.baseArtifactId !== 'string') {
            throw new Error('gen_ui_base_artifact_id_invalid')
          }

          const identity = allocateGenUiArtifactIdentity({
            sessionId: input.sessionId,
            title,
            ...(typeof args.baseArtifactId === 'string' && args.baseArtifactId.trim()
              ? { baseArtifactId: args.baseArtifactId.trim() }
              : {}),
            ...(typeof args.draftSlug === 'string' && args.draftSlug.trim()
              ? { draftSlug: args.draftSlug.trim() }
              : {}),
          })

          const sealed = await sealGenUiBundle({
            sessionId: input.sessionId,
            ...(typeof args.entry === 'string' && args.entry.trim() ? { entry: args.entry.trim() } : {}),
            title,
            draftSlug: identity.draftSlug,
            ...(parsedFiles ? { files: parsedFiles } : {}),
          }, assertCurrent)

          assertCurrent()
          grantGenUiDraftDirectoryLease({
            sessionId: input.sessionId,
            runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
            canonicalDirectory: sealed.draftPath,
          })

          seedNextRevisionUiState({
            sessionId: input.sessionId,
            artifactId: identity.artifactId,
            previousRevision: identity.previousActiveRevision,
            nextRevision: identity.revision,
            bundleDigest: sealed.bundleDigest,
            title,
          })

          const receipt: ChatUiArtifactDeliveryResult = {
            type: UI_ARTIFACT_DELIVERY_RESULT_TYPE,
            schemaVersion: 1,
            artifactId: identity.artifactId,
            revision: identity.revision,
            bundleDigest: sealed.bundleDigest,
            entry: sealed.entry,
            title,
            summaryText,
            preferredLayout,
            draftSlug: sealed.draftSlug,
            draftPath: sealed.draftPath,
          }
          const text = JSON.stringify(receipt)
          return {
            status: 'completed',
            content: [{ type: 'text', text }],
            programData: JSON.parse(text) as JsonValue,
          }
        } catch (error) {
          const cancelled = signal.aborted
          return {
            status: cancelled ? 'cancelled' : 'failed',
            retryable: !cancelled,
            reasonCode: 'gen_ui_publish_failed',
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          }
        }
      },
    },
  })
}
