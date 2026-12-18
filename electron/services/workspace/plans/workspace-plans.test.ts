// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanRevisionDto, PlanUpdatePayload } from '@shared/chat/workbenchProtocol'
import { createPlanMountSnapshot } from '@shared/plans/planMountSnapshot'

const mocks = vi.hoisted(() => ({
  appPath: '',
  userDataPath: '',
  deleteResourceUsagesByOwner: vi.fn(),
  resolveHostWorkspaceWriteContext: vi.fn(),
  resolvePathWithinToolExecutionContext: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: vi.fn((name: string) => {
      if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
      return mocks.userDataPath
    }),
    getAppPath: vi.fn(() => mocks.appPath),
  },
}).electronMock)
vi.mock('../../config/config-store', () => ({
  loadPlanProjectPath: vi.fn(() => null),
}))
vi.mock('../../persistence/database/app-database', () => ({
  getSessionMetadata: vi.fn(() => null),
}))
vi.mock('../resources/resource-index-store', () => ({
  getResourceIndexStore: vi.fn(() => ({
    deleteResourceUsagesByOwner: mocks.deleteResourceUsagesByOwner,
  })),
}))
vi.mock('./plan-mutation-authority-port', () => ({
  readCurrentPlanProjectAuthority: vi.fn(() => null),
  getPlanMutationAuthorityPort: vi.fn(() => ({
    resolveHostWorkspaceWriteContext: mocks.resolveHostWorkspaceWriteContext,
    resolvePathWithinToolExecutionContext: mocks.resolvePathWithinToolExecutionContext,
  })),
}))

import { applyPlanPatch } from './plan-apply-patch'
import { createPlanChangeExplain } from './plan-change-explain'
import { resolvePlanStorePath } from './plan-store'
import {
  deletePlanTrashItemPermanently,
  restorePlanTrashItem,
} from './plan-store-operations'

describe('applyPlanPatch', () => {
  function createPlan(updatedAt = '2026-08-01T00:00:00.000Z'): PlanUpdatePayload {
    return {
      metadata: {
        id: 'plan-1',
        title: 'Repository reorganization',
        createdAt: '2026-07-31T00:00:00.000Z',
        updatedAt,
        scope: 'session',
        status: 'active',
        source: 'user_created',
      },
      steps: [{ id: 'step-1', index: 0, title: 'Move contracts', status: 'in_progress' }],
      document: {
        format: 'blocknote',
        updatedAt,
        blocks: [{ id: 'block-1', type: 'paragraph', content: [{ type: 'text', text: 'Move contracts' }] }],
      },
    }
  }

  it('applies guarded step and document operations to a cloned plan', () => {
    const plan = createPlan()
    const snapshot = createPlanMountSnapshot({
      plan,
      scopeKind: 'full-plan',
      allowedWriteBacks: ['status', 'doc_patch'],
    })!
    const result = applyPlanPatch({
      plan,
      snapshot,
      actor: 'agent',
      now: '2026-08-01T00:10:00.000Z',
      operations: [
        { type: 'update_step_status', stepId: 'step-1', status: 'completed' },
        { type: 'bind_block_to_step', blockId: 'block-1', stepId: 'step-1', title: 'Source block' },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(plan.steps[0]?.status).toBe('in_progress')
    expect(plan.steps[0]?.sourceBlockId).toBeUndefined()
    expect(result.plan.steps[0]).toMatchObject({
      status: 'completed',
      sourceBlockId: 'block-1',
    })
    expect(result.plan.metadata?.updatedAt).toBe('2026-08-01T00:10:00.000Z')
    const block = result.plan.document?.blocks[0] as { props?: Record<string, unknown> } | undefined
    expect(block?.props).toMatchObject({
      sourceStepId: 'step-1',
      hbsBinding: { kind: 'source', stepId: 'step-1', title: 'Source block' },
    })
    expect(result.appliedOperations).toHaveLength(2)
  })

  it('rejects stale revisions without mutating the supplied plan', () => {
    const original = createPlan()
    const snapshot = createPlanMountSnapshot({ plan: original })!
    const changed = createPlan('2026-08-01T00:05:00.000Z')
    const before = JSON.stringify(changed)
    const result = applyPlanPatch({
      plan: changed,
      snapshot,
      operations: [{ type: 'update_step_status', stepId: 'step-1', status: 'completed' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'guard_rejected',
      guard: { code: 'stale_revision' },
    })
    expect(JSON.stringify(changed)).toBe(before)
  })

  it('returns validation failure atomically when a later operation is invalid', () => {
    const plan = createPlan()
    const snapshot = createPlanMountSnapshot({ plan, scopeKind: 'full-plan' })!
    const result = applyPlanPatch({
      plan,
      snapshot,
      operations: [
        { type: 'update_step_status', stepId: 'step-1', status: 'completed' },
        { type: 'add_annotation', stepId: 'step-1', content: '   ' },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_operation',
      operationIndex: 1,
    })
    expect(plan.steps[0]?.status).toBe('in_progress')
  })

  it('rejects empty patches and actions outside the mount authority', () => {
    const plan = createPlan()
    const annotationOnly = createPlanMountSnapshot({
      plan,
      scopeKind: 'full-plan',
      allowedWriteBacks: ['annotation'],
    })!
    expect(applyPlanPatch({ plan, snapshot: annotationOnly, operations: [] })).toMatchObject({
      ok: false,
      code: 'empty_operations',
    })
    expect(applyPlanPatch({
      plan,
      snapshot: annotationOnly,
      operations: [{ type: 'update_step_status', stepId: 'step-1', status: 'completed' }],
    })).toMatchObject({
      ok: false,
      code: 'guard_rejected',
      guard: { code: 'action_not_allowed' },
    })
  })
})

describe('createPlanChangeExplain', () => {
  function createRevision(input: Partial<PlanRevisionDto> & Pick<PlanRevisionDto, 'id' | 'action'>): PlanRevisionDto {
    return {
      id: input.id,
      planId: input.planId ?? 'plan-1',
      action: input.action,
      recordedAt: input.recordedAt ?? '2026-08-01T00:00:00.000Z',
      actor: input.actor ?? 'agent',
      snapshot: input.snapshot ?? { steps: [] },
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }
  }

  it('normalizes revision metadata and filters by scoped identifiers', () => {
    const revisions = [
      createRevision({
        id: 'revision-1',
        action: 'scoped_patch',
        metadata: {
          result: 'applied',
          sessionId: 'session-1',
          appliedOperations: [
            { type: 'update_step_status', stepId: 'step-1', summary: 'Completed' },
          ],
        },
      }),
      createRevision({ id: 'revision-2', action: 'snapshot' }),
    ]

    expect(createPlanChangeExplain({
      planId: 'plan-1',
      revisions,
      query: { stepId: 'step-1' },
    })).toMatchObject({
      entries: [{ revisionId: 'revision-1', result: 'applied', stepIds: ['step-1'] }],
      summary: { total: 2, applied: 1, rejected: 0, filtered: 1 },
    })
  })

  it('classifies rejected revisions and applies the requested limit', () => {
    const result = createPlanChangeExplain({
      planId: 'plan-1',
      revisions: [
        createRevision({ id: 'revision-1', action: 'scoped_patch_rejected' }),
        createRevision({ id: 'revision-2', action: 'snapshot' }),
      ],
      query: { limit: 1 },
    })

    expect(result.entries).toHaveLength(1)
    expect(result.summary).toEqual({ total: 2, applied: 0, rejected: 1, filtered: 1 })
  })
})

describe('PlanStore app-owned storage boundary and trash workspace binding guard', () => {
  const runDirectories: string[] = []
  let originalPlanStoreOverride: string | undefined

  beforeEach(() => {
    originalPlanStoreOverride = process.env.HBS_PLAN_STORE_FILE
    delete process.env.HBS_PLAN_STORE_FILE
    const runDirectory = fs.mkdtempSync(path.join(tmpdir(), 'hbs-plan-storage-test-'))
    runDirectories.push(runDirectory)
    mocks.appPath = path.join(runDirectory, 'app')
    mocks.userDataPath = path.join(runDirectory, 'user-data')
    fs.mkdirSync(mocks.appPath, { recursive: true })
    fs.mkdirSync(mocks.userDataPath, { recursive: true })
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalPlanStoreOverride === undefined) delete process.env.HBS_PLAN_STORE_FILE
    else process.env.HBS_PLAN_STORE_FILE = originalPlanStoreOverride
    for (const directory of runDirectories.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  function seedProjectPlanTrash() {
    const planId = 'project-trash-plan'
    const projectPath = path.join(mocks.appPath, 'project')
    const indexPath = path.join(mocks.userDataPath, '.config', 'plans', 'index.json')
    const metadata = {
      id: planId,
      title: 'Project trash plan',
      createdAt: '2026-08-12T00:00:00.000Z',
      updatedAt: '2026-08-12T00:00:00.000Z',
      scope: 'global',
      status: 'active',
      source: 'user_created',
      projectPath,
    }
    const index = {
      version: 2,
      global: { activePlanId: null, plans: {} },
      sessions: {},
      trash: {
        plans: {
          [planId]: {
            itemId: `plan:${planId}`,
            kind: 'plan',
            planId,
            deletedAt: '2026-08-12T00:01:00.000Z',
            originalScope: 'global',
            originalActivePlanId: planId,
            entry: {
              metadata,
              totalSteps: 0,
              completedSteps: 0,
            },
          },
        },
      },
    }
    fs.mkdirSync(path.dirname(indexPath), { recursive: true })
    fs.mkdirSync(projectPath, { recursive: true })
    fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), 'utf8')
    return {
      planId,
      projectPath,
      indexPath,
      indexBytes: fs.readFileSync(indexPath, 'utf8'),
    }
  }

  it('does not read or copy a former workspace-local plan index', () => {
    const legacyPlansDirectory = path.join(mocks.appPath, '.config', 'plans')
    fs.mkdirSync(legacyPlansDirectory, { recursive: true })
    const legacyIndexPath = path.join(legacyPlansDirectory, 'index.json')
    const legacyBytes = JSON.stringify({ schemaVersion: 1, legacyMarker: true })
    fs.writeFileSync(legacyIndexPath, legacyBytes, 'utf8')

    expect(resolvePlanStorePath()).toBe(
      path.join(mocks.userDataPath, '.config', 'plans', 'index.json'),
    )
    expect(fs.readFileSync(legacyIndexPath, 'utf8')).toBe(legacyBytes)
  })

  it('fails project-plan restore before index side effects when its workspace binding is gone', () => {
    const seeded = seedProjectPlanTrash()
    const writeFileSpy = vi.spyOn(fs, 'writeFileSync')

    expect(() => restorePlanTrashItem(`plan:${seeded.planId}`)).toThrow(
      /Plan project path binding is unavailable/,
    )

    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(mocks.deleteResourceUsagesByOwner).not.toHaveBeenCalled()
    expect(mocks.resolveHostWorkspaceWriteContext).toHaveBeenCalledWith({
      folderPath: seeded.projectPath,
    })
    expect(mocks.resolvePathWithinToolExecutionContext).not.toHaveBeenCalled()
    expect(fs.readFileSync(seeded.indexPath, 'utf8')).toBe(seeded.indexBytes)
  })

  it('fails project-plan permanent delete before resource, file, or index side effects when binding is gone', () => {
    const seeded = seedProjectPlanTrash()
    const documentPath = path.join(
      seeded.projectPath,
      '.hongbaoshu',
      'plans',
      'documents',
      `${seeded.planId}.json`,
    )
    const historyPath = path.join(
      seeded.projectPath,
      '.hongbaoshu',
      'plans',
      'history',
      `${seeded.planId}.json`,
    )
    const assetPath = path.join(
      seeded.projectPath,
      '.hongbaoshu',
      'assets',
      'plan',
      seeded.planId,
      'sentinel.txt',
    )
    for (const target of [documentPath, historyPath, assetPath]) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, 'sentinel', 'utf8')
    }
    const writeFileSpy = vi.spyOn(fs, 'writeFileSync')

    expect(() => deletePlanTrashItemPermanently(`plan:${seeded.planId}`)).toThrow(
      /Plan project path binding is unavailable/,
    )

    expect(mocks.deleteResourceUsagesByOwner).not.toHaveBeenCalled()
    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(mocks.resolveHostWorkspaceWriteContext).toHaveBeenCalledWith({
      folderPath: seeded.projectPath,
    })
    expect(mocks.resolvePathWithinToolExecutionContext).not.toHaveBeenCalled()
    expect(fs.readFileSync(seeded.indexPath, 'utf8')).toBe(seeded.indexBytes)
    expect(fs.existsSync(documentPath)).toBe(true)
    expect(fs.existsSync(historyPath)).toBe(true)
    expect(fs.existsSync(assetPath)).toBe(true)
  })
})
