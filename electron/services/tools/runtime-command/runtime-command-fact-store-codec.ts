// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'

import {
  RuntimeCommandFactError,
  type RuntimeCommandAggregate,
  type RuntimeCommandCapabilityName,
  type RuntimeCommandLifecycleEventType,
  type RuntimeCommandOutboxRow,
  type RuntimeCommandProcessRunnerKind,
} from '@shared/commands/runtimeCommandFactSpine'

export type RuntimeCommandAggregateRow = {
  command_id: string
  schema_version: number
  version: number
  state: RuntimeCommandAggregate['state']
  capability_id: string
  capability_name: RuntimeCommandCapabilityName
  runner_kind: RuntimeCommandProcessRunnerKind
  session_id: string | null
  workspace_hash: string
  intent_hash: string
  execution_profile_hash: string
  safe_execution_profile_json: string
  target_process_spawn_state: RuntimeCommandAggregate['targetProcessSpawnState']
  final_state_known: number
  terminal_reason_code: string | null
  exit_code: number | null
  signal: string | null
  sandbox_attempt_json: string | null
  evidence_ref: string | null
  log_ref: string | null
  prepared_at: string
  updated_at: string
  terminal_at: string | null
  last_event_id: string
}

export type RuntimeCommandJournalRow = {
  event_id: string
  command_id: string
  sequence: number
  event_type: RuntimeCommandLifecycleEventType
  payload_json: string
  payload_sha256: string
  observed_at: string
}

export type RuntimeCommandOutboxStorageRow = {
  outbox_id: string
  command_id: string
  sequence: number
  journal_event_id: string
  ledger_draft_id: string
  ledger_dedupe_key: string
  draft_record_json: string
  draft_record_sha256: string
  state: RuntimeCommandOutboxRow['state']
  attempt_count: number
  last_error: string | null
  last_attempt_at: string | null
  projected_at: string | null
  created_at: string
}

export function parseRuntimeCommandStoredJson<T>(value: string): T {
  try {
    return JSON.parse(value) as T
  } catch {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
}

export function validateRuntimeCommandFactIdentifier(value: unknown): string {
  if (!isSafeRuntimeCommandFactIdentifier(value)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return value
}

export function isSafeRuntimeCommandFactIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 240
    && /^[A-Za-z0-9_.:-]+$/.test(value)
}

export function isSafeRuntimeCommandFactReasonCode(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 160
    && /^[A-Za-z0-9_.:-]+$/.test(value)
}

export function validateRuntimeCommandFactSha256(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return value.toLowerCase()
}

export function normalizeRuntimeCommandFactTimestamp(value: unknown): string {
  if (typeof value !== 'string') {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return new Date(timestamp).toISOString()
}

export function validateRuntimeCommandFactPositiveInteger(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new RuntimeCommandFactError('runtime_command_fact_version_conflict')
  }
  return value as number
}

export function validateRuntimeCommandFactLimit(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > 500) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return value as number
}

export function isRuntimeCommandFactPositiveBoundedInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647
}

export function isRuntimeCommandFactNonnegativeBoundedInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 2_147_483_647
}

export function isRuntimeCommandFactRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function runtimeCommandFactSha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizeRuntimeCommandFactStoreError(error: unknown): RuntimeCommandFactError {
  return error instanceof RuntimeCommandFactError
    ? error
    : new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
}
