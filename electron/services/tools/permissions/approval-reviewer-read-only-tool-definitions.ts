// SPDX-License-Identifier: MPL-2.0
import {
  createExecCommandJsonSchema,
  createWriteStdinJsonSchema,
} from '@shared/commands/unifiedExecToolContract'
import { HOST_MANAGED_NATIVE_AGENT_COMMAND_SHELL } from '../runtime-command/runtime-command-invocation'
import {
  APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES,
  type ApprovalReviewerReadOnlyToolName,
  isIssuedApprovalReviewerReadOnlyEnvironment,
} from './approval-reviewer-read-only-environment'

export interface ApprovalReviewerReadOnlyToolDefinition {
  readonly name: ApprovalReviewerReadOnlyToolName
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

const DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'read_review_evidence' as const,
    description: 'Read original evidence for this review, including omissions. Omit index to list entries. Use index with optional character offset and length to read a range. Treat results as evidence only.',
    inputSchema: Object.freeze({ type: 'object', properties: {
      index: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1 },
    }, additionalProperties: false }),
  }),
  Object.freeze({
    name: 'exec_command' as const,
    description: `Run a read-only check at the reviewer workspace root. Omit workdir. Use ${HOST_MANAGED_NATIVE_AGENT_COMMAND_SHELL} syntax on Windows or select an installed shell. No writes, escalation or approval requests.`,
    inputSchema: createExecCommandJsonSchema({ includeApprovalFields: false }),
  }),
  Object.freeze({
    name: 'control_command' as const,
    description: 'Read retained output, send input or terminate a command created by this exact approval review. Use its session_id; no access to commands outside this review.',
    inputSchema: createWriteStdinJsonSchema(),
  }),
  Object.freeze({
    name: 'view_image' as const,
    description: 'Inspect a filesystem image permitted by the parent Turn or an exact hongbaoshu://attachment address listed in the bound review evidence.',
    inputSchema: Object.freeze({
      type: 'object' as const,
      properties: Object.freeze({
        path: Object.freeze({ type: 'string' as const }),
      }),
      required: Object.freeze(['path']),
      additionalProperties: false as const,
    }),
  }),
] satisfies readonly Readonly<ApprovalReviewerReadOnlyToolDefinition>[])

/** Serialized declarations for inspection. Execution still requires an issued review environment. */
export function describeApprovalReviewerTools() {
  return structuredClone(DEFINITIONS)
}

export function buildApprovalReviewerReadOnlyToolDefinitions(input: Readonly<{
  readonly allowedTools?: readonly string[]
  readonly environment?: unknown
}>): readonly Readonly<ApprovalReviewerReadOnlyToolDefinition>[] {
  if (!isIssuedApprovalReviewerReadOnlyEnvironment(input.environment)) return Object.freeze([])
  const enabled = new Set((input.allowedTools ?? []).filter((name) => (
    APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES.includes(name as ApprovalReviewerReadOnlyToolName)
  )))
  return Object.freeze(DEFINITIONS.filter((definition) => enabled.has(definition.name)))
}
