// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createRuntimeCapabilityTraceSnapshot } from '@shared/runtime/capabilities/runtimeCapabilityTraceProjection'
import {
  buildRuntimeCapabilityExecutionBridgePayload,
} from '../harness/runtime-events/runtime-capability-execution-bridge-payload'
import {
  __runtimeCapabilityExecutionRendererProjectionLimits,
  projectRuntimeCapabilityExecutionForRenderer,
} from './runtime-capability-execution-renderer-projection'
import {
  createRuntimeEventOutboxProjector,
  type RuntimeEventOutboxProjectionDisposition,
  type RuntimeEventOutboxRecordVerification,
} from './runtime-event-outbox-projector'

describe('runtime capability execution Renderer projection', () => {
  const timestamp = '2026-08-31T00:00:00.000Z'
  const capability: RuntimeCapabilityEntry = {
    id: 'mcp:workspace:media:inspect',
    kind: 'mcp.tool',
    name: 'inspect',
    sourceRef: {
      kind: 'mcp-server',
      id: 'media',
      name: 'Media',
      scope: 'workspace',
      manifestPath: 'D:\\workspace\\.hongbaoshu\\assets\\media.json',
    },
    enabled: true,
    mounted: true,
    risk: 'low',
    trust: 'local',
    workspaceScoped: true,
    labels: ['mcp'],
    audit: {
      inspectable: true,
      executable: true,
      state: 'ready',
      reason: 'ready',
      warnings: [],
    },
  }

  it('bounds duplicated MCP result representations and removes inline media', () => {
    const request: RuntimeCapabilityExecutionRequest = {
      capability,
      args: { query: 'large media' },
      sessionId: 'session-media',
    }
    const mediaBody = `media-secret-${'A'.repeat(256 * 1024)}`
    const textBody = `text-start-${'B'.repeat(256 * 1024)}-text-end`
    const call = {
      serverId: 'media',
      toolName: 'inspect',
      ok: true,
      status: 'ok',
      startedAt: timestamp,
      durationMs: 1,
      result: {
        content: [
          { type: 'image', mimeType: 'image/png', data: mediaBody },
          { type: 'text', text: textBody },
        ],
        rows: Array.from({ length: 5_000 }, (_, index) => ({ index, value: `row-${index}` })),
      },
      content: [
        { type: 'image', mimeType: 'image/png', data: mediaBody },
        { type: 'text', text: textBody },
      ],
      errors: [],
    }
    const result: RuntimeCapabilityExecutionResult = {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt: timestamp,
      completedAt: timestamp,
      durationMs: 1,
      output: { ok: true, toolName: capability.name, data: call },
      auditEvents: [],
    }
    const canonical = buildRuntimeCapabilityExecutionBridgePayload({
      request,
      result,
      timestamp,
    })

    const projected = projectRuntimeCapabilityExecutionForRenderer(canonical)
    const serialized = JSON.stringify(projected)

    expect(projected.capability_id).toBe(capability.id)
    expect(projected.capability_name).toBe(capability.name)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      __runtimeCapabilityExecutionRendererProjectionLimits.maxSerializedBytes,
    )
    expect(serialized).not.toContain('media-secret-')
    expect(serialized).toContain('mediaBodyOmitted')
    expect(serialized).toContain('renderer projection truncated')
    expect(Array.isArray(projected.input_refs)).toBe(true)
    expect(() => createRuntimeCapabilityTraceSnapshot(projected)).not.toThrow()
    expect(JSON.stringify(canonical)).toContain('media-secret-')
  })
})

describe('Runtime Event outbox projector', () => {
  class ProjectionError extends Error {}

  type TestRow = Readonly<{
    id: string
    verification: RuntimeEventOutboxRecordVerification<string, string>
    disposition?: RuntimeEventOutboxProjectionDisposition<string>
    projectionError?: Error
  }>

  function createProjector(input: Readonly<{
    rows?: TestRow[]
    listPending?: (limit: number) => TestRow[]
    now?: () => string
    markProjected?: (row: TestRow, projectedAt: string) => void
    markBlocked?: (row: TestRow, diagnostic: string, attemptedAt: string) => void
    recordTransientFailure?: (
      row: TestRow,
      failureCode: string,
      attemptedAt: string,
    ) => void
  }> = {}) {
    return createRuntimeEventOutboxProjector({
      listPending: input.listPending ?? (() => input.rows ?? []),
      verify: (row) => row.verification,
      project: (_record, _attemptedAt) => {
        const row = (input.rows ?? []).find((candidate) => (
          candidate.verification.ok && candidate.verification.record === _record
        ))
        if (row?.projectionError) throw row.projectionError
        return row?.disposition ?? { kind: 'projected' }
      },
      markProjected: input.markProjected ?? (() => undefined),
      markBlocked: input.markBlocked ?? (() => undefined),
      recordTransientFailure: input.recordTransientFailure ?? (() => undefined),
      transientFailureCode: 'projection_failed',
      createProjectionError: () => new ProjectionError('projection_failed'),
      isProjectionError: (error) => error instanceof ProjectionError,
      now: input.now ?? (() => '2026-08-29T10:11:12.345+08:00'),
    })
  }

  it('drains projected, blocked, and transient rows with one normalized attempt timestamp', () => {
    const rows: TestRow[] = [
      {
        id: 'projected',
        verification: { ok: true, record: 'projected-record' },
      },
      {
        id: 'verification-blocked',
        verification: { ok: false, diagnostic: 'hash_mismatch' },
      },
      {
        id: 'projection-blocked',
        verification: { ok: true, record: 'projection-blocked-record' },
        disposition: { kind: 'blocked', diagnostic: 'ledger_denied' },
      },
      {
        id: 'pending',
        verification: { ok: true, record: 'pending-record' },
        projectionError: new Error('temporary'),
      },
    ]
    const markProjected = vi.fn()
    const markBlocked = vi.fn()
    const recordTransientFailure = vi.fn()
    const projector = createProjector({
      rows,
      markProjected,
      markBlocked,
      recordTransientFailure,
    })

    expect(projector.drainPending()).toEqual({
      attempted: 4,
      projected: 1,
      blocked: 2,
      pending: 1,
    })
    const attemptedAt = '2026-08-29T02:11:12.345Z'
    expect(markProjected).toHaveBeenCalledWith(rows[0], attemptedAt)
    expect(markBlocked).toHaveBeenNthCalledWith(1, rows[1], 'hash_mismatch', attemptedAt)
    expect(markBlocked).toHaveBeenNthCalledWith(2, rows[2], 'ledger_denied', attemptedAt)
    expect(recordTransientFailure).toHaveBeenCalledWith(rows[3], 'projection_failed', attemptedAt)
  })

  it('preserves known list failures and normalizes unknown list failures', () => {
    const known = new ProjectionError('known')
    expect(() => createProjector({
      listPending: () => { throw known },
    }).drainPending()).toThrow(known)

    expect(() => createProjector({
      listPending: () => { throw new Error('unknown') },
    }).drainPending()).toThrow(ProjectionError)
  })

  it('fails with the configured projection error for invalid limits, clocks, and failure writes', () => {
    const projector = createProjector()
    for (const limit of [0, 501, 1.5]) {
      expect(() => projector.drainPending(limit)).toThrow(ProjectionError)
    }

    expect(() => createProjector({
      rows: [{
        id: 'invalid-clock',
        verification: { ok: true, record: 'record' },
      }],
      now: () => 'invalid',
    }).drainPending()).toThrow(ProjectionError)

    expect(() => createProjector({
      rows: [{
        id: 'pending',
        verification: { ok: true, record: 'record' },
        projectionError: new Error('temporary'),
      }],
      recordTransientFailure: () => { throw new Error('database unavailable') },
    }).drainPending()).toThrow(ProjectionError)
  })
})
