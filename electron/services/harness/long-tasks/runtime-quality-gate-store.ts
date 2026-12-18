// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { getDb, getSessionMetadata } from '../../persistence/database/app-database'
import { broadcastRendererSessionIndexUpdate } from '../../persistence/session-index-broadcast'
import {
  bindRuntimeVerificationPolicyToToolResult,
  deriveRuntimeVerificationPolicy,
  deriveRuntimeVerificationPolicyFromSessionMetadata,
  normalizeRuntimeVerificationPolicy,
  projectRuntimeVerificationPolicyHandoffForToolResult,
  summarizeRuntimeVerificationPolicy,
  type RuntimeQualityGateToolResultEvent,
  type RuntimeVerificationPolicy,
} from '@shared/runtime/governance/runtimeQualityGate'
import { getBuiltinToolCatalogEntry } from '@shared/tools/canonicalToolRegistry'
import { promoteRuntimeQualityGateEvidence } from './runtime-evidence-promotion'

type RuntimeVerificationPolicyRow = {
  session_id: string
  updated_at: number
  policy_json: string
}

function readSessionId(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function normalizePath(value: unknown) {
  return typeof value === 'string' && value.trim()
    ? value.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    : undefined
}

function readCommand(value: unknown) {
  return typeof value === 'string' && value.trim()
    ? value.trim().replace(/\s+/g, ' ')
    : undefined
}

function isMutatingFileTool(toolName: string) {
  const catalogEntry = getBuiltinToolCatalogEntry(toolName)
  return toolName === 'file_write'
    || toolName === 'file_edit'
    || catalogEntry?.subdomain === 'document.output'
}

function buildFileExists(workspacePath: unknown) {
  const root = typeof workspacePath === 'string' && workspacePath.trim() ? workspacePath.trim() : ''
  return (candidate: string) => {
    if (!root) {
      return true
    }
    try {
      return fs.existsSync(path.resolve(root, candidate))
    } catch {
      return false
    }
  }
}

function timestampMsFromPolicy(policy: RuntimeVerificationPolicy) {
  const timestamp = Date.parse(policy.updatedAt)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}

function parsePolicyJson(value: string | null | undefined, sessionId: string): RuntimeVerificationPolicy | null {
  if (!value) {
    return null
  }
  try {
    return normalizeRuntimeVerificationPolicy(JSON.parse(value) as unknown, { sessionId })
  } catch {
    return null
  }
}

function readLegacyMetadataPolicy(sessionId: string): RuntimeVerificationPolicy | null {
  return deriveRuntimeVerificationPolicyFromSessionMetadata(getSessionMetadata(sessionId))
}

function writePolicyRow(database: Database.Database, sessionId: string, policy: RuntimeVerificationPolicy, updatedAt?: number) {
  const normalized = normalizeRuntimeVerificationPolicy(policy, { sessionId })
  if (!normalized) {
    return false
  }
  database
    .prepare(`
      INSERT INTO runtime_verification_policies
        (session_id, updated_at, policy_json)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        policy_json = excluded.policy_json
    `)
    .run(sessionId, updatedAt ?? timestampMsFromPolicy(normalized), JSON.stringify(normalized))
  return true
}

export function ensureRuntimeVerificationPolicySchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_verification_policies (
      session_id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      policy_json TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_verification_policies_updated
      ON runtime_verification_policies(updated_at DESC);
  `)
}

export function createRuntimeVerificationPolicyStore(database: Database.Database) {
  ensureRuntimeVerificationPolicySchema(database)

  function read(sessionId: string | null | undefined): RuntimeVerificationPolicy | null {
    const normalizedSessionId = readSessionId(sessionId)
    if (!normalizedSessionId) {
      return null
    }
    const row = database
      .prepare(`
        SELECT session_id, updated_at, policy_json
        FROM runtime_verification_policies
        WHERE session_id = ?
        LIMIT 1
      `)
      .get(normalizedSessionId) as RuntimeVerificationPolicyRow | undefined
    const persisted = parsePolicyJson(row?.policy_json, normalizedSessionId)
    if (persisted) {
      return persisted
    }

    const legacy = readLegacyMetadataPolicy(normalizedSessionId)
    if (!legacy) {
      return null
    }
    writePolicyRow(database, normalizedSessionId, legacy, timestampMsFromPolicy(legacy))
    return legacy
  }

  function persist(input: {
    sessionId: string | null | undefined
    policy: RuntimeVerificationPolicy | null | undefined
    updatedAt?: number
  }) {
    const normalizedSessionId = readSessionId(input.sessionId)
    if (!normalizedSessionId || !input.policy) {
      return false
    }
    return writePolicyRow(database, normalizedSessionId, input.policy, input.updatedAt)
  }

  return {
    read,
    persist,
  }
}

let singleton: ReturnType<typeof createRuntimeVerificationPolicyStore> | null = null

function getRuntimeVerificationPolicyStore() {
  if (!singleton) {
    singleton = createRuntimeVerificationPolicyStore(getDb())
  }
  return singleton
}

function persistRuntimeVerificationPolicy(sessionId: string, policy: RuntimeVerificationPolicy, reason: string) {
  getRuntimeVerificationPolicyStore().persist({
    sessionId,
    policy,
    updatedAt: Date.now(),
  })
  broadcastRendererSessionIndexUpdate({
    source: 'RuntimeQualityGate',
    reason,
    changedSessionIds: [sessionId],
  })
}

export function readRuntimeVerificationPolicy(sessionId: string): RuntimeVerificationPolicy | null {
  const normalizedSessionId = readSessionId(sessionId)
  if (!normalizedSessionId) {
    return null
  }
  return getRuntimeVerificationPolicyStore().read(normalizedSessionId)
}

export function updateRuntimeVerificationPolicy(input: {
  sessionId?: unknown
  touchedFiles?: unknown
  taskType?: unknown
  source?: unknown
  workspacePath?: unknown
}) {
  const sessionId = readSessionId(input.sessionId)
  if (!sessionId) {
    return { ok: false, error: 'sessionId_required' }
  }
  const current = readRuntimeVerificationPolicy(sessionId)
  const policy = deriveRuntimeVerificationPolicy({
    touchedFiles: input.touchedFiles,
    taskType: input.taskType,
    source: input.source,
  }, current, {
    sessionId,
    fileExists: buildFileExists(input.workspacePath),
  })
  persistRuntimeVerificationPolicy(sessionId, policy, 'runtime_quality_gate_update')
  promoteRuntimeQualityGateEvidence({ sessionId, policy })
  return {
    ok: true,
    policy,
    summary: summarizeRuntimeVerificationPolicy(policy),
  }
}

export function bindRuntimeQualityGateToolResult(input: RuntimeQualityGateToolResultEvent & {
  sessionId?: unknown
  workspacePath?: unknown
}) {
  const sessionId = readSessionId(input.sessionId)
  if (!sessionId) {
    return null
  }

  const touchedPath = input.ok && isMutatingFileTool(input.toolName)
    ? normalizePath(input.path)
    : undefined
  const command = readCommand(input.command)
  const current = readRuntimeVerificationPolicy(sessionId)
  let policy = current

  if (touchedPath) {
    policy = deriveRuntimeVerificationPolicy({
      touchedFiles: [touchedPath],
      source: 'runtime_tool_result',
    }, current, {
      sessionId,
      fileExists: buildFileExists(input.workspacePath),
    })
  }

  const hasVerificationBinding = Boolean(input.verificationTemplateId || input.checkRef)
  if ((command || hasVerificationBinding) && policy) {
    policy = bindRuntimeVerificationPolicyToToolResult(policy, {
      ...input,
      ...(command ? { command } : {}),
    })
  }

  if (!policy || policy === current) {
    return null
  }

  persistRuntimeVerificationPolicy(sessionId, policy, 'runtime_quality_gate_tool_binding')
  promoteRuntimeQualityGateEvidence({ sessionId, policy })
  const summary = summarizeRuntimeVerificationPolicy(policy)
  return {
    ok: true,
    policy,
    summary,
    qualityGate: projectRuntimeVerificationPolicyHandoffForToolResult(policy),
  }
}
