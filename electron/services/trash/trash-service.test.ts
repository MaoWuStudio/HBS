// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import type {
  HarnessMessage,
  HarnessSessionSnapshot,
  HarnessTurnSnapshot,
} from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  directory: '',
  lastSessionId: 'last',
  days: 1,
  loadTrashSettingsSpy: vi.fn(),
}))

vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => fixture.directory,
}))

vi.mock('../config/config-store', async original => {
  const actual = await original<typeof import('../config/config-store')>()
  return {
    ...actual,
    loadArchiveSettings: () => ({ autoArchiveDays: fixture.days }),
    loadConfig: () => ({ lastSessionId: fixture.lastSessionId }),
    loadTrashSettings: () => {
      fixture.loadTrashSettingsSpy()
      return { autoCleanupDays: 1, temporarySessionRetentionDays: 1, temporarySessionMaxActive: 1 }
    },
  }
})

import {
  closeDatabase,
  createSession,
  findTrashedSessionId,
  getDb,
  getSessionById,
  listTrashedSessions,
  trashSession,
} from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../persistence/database/hbs-harness-core-session-profile'
import * as recovery from '../persistence/database/hbs-harness-core-session-recovery'
import {
  HBS_HARNESS_CORE_STORAGE_RUNTIME_AUTHORITY_REVOKED_ERROR,
  HbsHarnessStorage,
} from '../persistence/database/hbs-harness-storage'
import {
  getMainSessionRuntimeAuthorityGeneration,
  registerMainSessionRuntimeAuthorityRevoker,
} from '../persistence/session-runtime-authority-lifecycle'
import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'
import { installPlanTrashPort } from './plan-trash-port'
import { changeSessionArchives } from './session-archive-batch'
import {
  deleteSessionTrashItemPermanently,
  deleteTemporarySessionsPermanently,
  deleteTrashItemPermanently,
  listTrashItems,
  moveSessionToTrash,
  restoreTrashItem,
  restoreTrashedSessionRecord,
  restoreTrashItemWithCoreRecovery,
} from './trash-service'
import { installWorktreeTrashPort } from './worktree-trash-port'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

function seedSession(id: string, metadata?: Record<string, unknown>) {
  createSession({ id, title: id, createdAt: 1, updatedAt: 2, metadata })
}

function runningSnapshot(sessionId: string): HarnessSessionSnapshot {
  const user: HarnessMessage = {
    id: `${sessionId}-user`,
    role: 'user',
    content: [{ type: 'text', text: 'route me' }],
    createdAt: 10,
  }
  const turn: HarnessTurnSnapshot = {
    id: `${sessionId}-turn`,
    status: 'running',
    startedAt: 10,
    inputMessageId: user.id,
    assistantMessageId: `${sessionId}-assistant`,
    outputMessageIds: [],
    runtimeId: `${sessionId}-old-runtime`,
  }
  return {
    schemaVersion: 1,
    id: sessionId,
    revision: 0,
    createdAt: 10,
    updatedAt: 10,
    messages: [user],
    turns: [turn],
    contextCheckpoints: [],
  }
}

function staleTerminalSnapshot(running: HarnessSessionSnapshot): HarnessSessionSnapshot {
  const assistantId = running.turns[0]!.assistantMessageId!
  const assistant: HarnessMessage = {
    id: assistantId,
    role: 'assistant',
    content: [{ type: 'text', text: 'stale writer terminal' }],
    createdAt: 20,
    finishReason: 'stop',
  }
  return {
    ...running,
    revision: 1,
    updatedAt: 20,
    messages: [...running.messages, assistant],
    turns: [{
      ...running.turns[0]!,
      status: 'completed',
      completedAt: 20,
      outputMessageIds: [assistantId],
    }],
  }
}

async function seedRunningCoreSession(sessionId: string) {
  createSession({
    id: sessionId,
    title: 'Core recovery race',
    createdAt: 1,
    updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
  const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
  const oldWriter = new HbsHarnessStorage({
    resolveDatabase: getDb,
    runtimeAuthority: { sessionId, generation },
  })
  const running = runningSnapshot(sessionId)
  await oldWriter.save(running, null)
  return { oldWriter, running, staleTerminal: staleTerminalSnapshot(running) }
}

async function expectExactlyOneRecoveredTerminal(sessionId: string) {
  const snapshot = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
  expect(snapshot?.turns).toHaveLength(1)
  expect(snapshot?.turns[0]).toMatchObject({
    status: 'failed',
    error: { code: 'interrupted_turn_recovered' },
  })
  expect(snapshot?.turns.some((turn) => turn.status === 'running')).toBe(false)
  expect(snapshot?.messages.filter((message) => (
    message.id === `${sessionId}-assistant`
  ))).toHaveLength(1)
  expect(JSON.stringify(snapshot?.messages)).not.toContain('stale writer terminal')
}

describe('Trash service lifecycle, archives, read-only listing, and Harness Core recovery', () => {
  let uninstallPlanPort: (() => void) | undefined
  const planPort = {
    listPlanTrashItems: vi.fn(() => ({
      items: [{
        id: 'plan:expired-plan',
        entityId: 'expired-plan',
        kind: 'plan' as const,
        title: 'Expired plan',
        deletedAt: '2000-01-01T00:00:00.000Z',
      }],
    })),
    restorePlanTrashItem: vi.fn(() => ({ item: null, items: [] })),
    deletePlanTrashItemPermanently: vi.fn(() => ({ item: null, items: [] })),
  }
  const worktreePort = {
    list: vi.fn(() => ({
      items: [{
        id: 'worktree-snapshot:one',
        entityId: 'one',
        kind: 'worktree' as const,
        title: 'Task worktree',
        deletedAt: '2000-01-02T00:00:00.000Z',
      }],
    })),
    restore: vi.fn(async () => ({ item: null, items: [] })),
    delete: vi.fn(async () => ({ item: null, items: [] })),
  }

  beforeEach(() => {
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    fixture.directory = fs.mkdtempSync(path.join(ARTIFACT_ROOT, 'trash-service-'))
    fixture.lastSessionId = 'last'
    fixture.days = 1
    fixture.loadTrashSettingsSpy.mockClear()
    planPort.listPlanTrashItems.mockClear()
    planPort.restorePlanTrashItem.mockClear()
    planPort.deletePlanTrashItemPermanently.mockClear()
    worktreePort.list.mockClear()
    worktreePort.restore.mockClear()
    worktreePort.delete.mockClear()
    uninstallPlanPort = installPlanTrashPort(planPort)
    installWorktreeTrashPort(worktreePort)
  })

  afterEach(async () => {
    uninstallPlanPort?.()
    uninstallPlanPort = undefined
    installWorktreeTrashPort(null as never)
    vi.restoreAllMocks()
    await closeDatabase()
    if (fixture.directory && path.dirname(fixture.directory) === ARTIFACT_ROOT) {
      fs.rmSync(fixture.directory, { recursive: true, force: true })
    }
    fixture.directory = ''
  })

  describe('session archive batch orchestration', () => {
    it('restores mixed archive and legacy trash IDs once and isolates a mismatched identity', async () => {
      seedSession('manual', { archivedAt: 5, archiveReason: 'manual' })
      seedSession('custom', { archivedAt: 4, archiveReason: 'auto', opaque: 'keep', trashItemId: 'old-alias' })
      trashSession('custom')
      seedSession('other', { trashKind: 'session', trashedAt: 'old' })
      const db = getDb()
      const prepare = vi.spyOn(db, 'prepare')
      const outcome = await changeSessionArchives({
        operation: 'restore',
        entries: [
          { sessionId: 'manual' }, { sessionId: 'other', trashItemId: 'old-alias' },
          { sessionId: 'custom', trashItemId: 'old-alias' }, { sessionId: 'manual' },
        ],
      })
      expect(outcome.changedIds).toEqual(['manual', 'custom'])
      expect(outcome.failures).toEqual([{ sessionId: 'other', message: 'Trash item not found' }])
      expect(outcome.restoredSessions).toEqual([expect.objectContaining({ id: 'custom', title: 'custom' })])
      expect(outcome.restoredSessions[0]).not.toHaveProperty('metadata')
      expect(prepare.mock.calls.map(([sql]) => sql).join(' ')).not.toContain("ORDER BY json_extract(metadata, '$.trashedAt')")
      expect(findTrashedSessionId('old-alias')).toBeNull()
      const aliasQuery = prepare.mock.calls.map(([sql]) => sql).find(sql => sql.endsWith("json_extract(metadata, '$.trashItemId') = ?"))
      expect(db.prepare('EXPLAIN QUERY PLAN ' + aliasQuery).all('old-alias')).toEqual([expect.objectContaining({
        detail: expect.stringContaining('idx_sessions_trash_item_id'),
      })])
      expect(outcome.recoveredHistories).toBeUndefined()
      expect(getSessionById('other')?.metadata?.trashedAt).toBe('old')
      expect(getSessionById('custom')?.metadata).toEqual({ opaque: 'keep' })
      expect(getSessionById('manual')?.updatedAt).toBe(outcome.changedAt)
      expect((await changeSessionArchives({ operation: 'auto', entries: [{ sessionId: 'manual' }, { sessionId: 'custom' }] })).changedIds).toEqual([])
    })

    it('checks activity and exclusions under the write lock and logs the exact inactivity policy', async () => {
      for (const id of ['old', 'new-message', 'updated', 'last', 'running']) seedSession(id)
      seedSession('excluded', { archiveExcluded: true })
      seedSession('auto', { archivedAt: 6, archiveReason: 'auto' })
      seedSession('internal', { localToolSession: true })
      const db = getDb()
      const now = Date.now()
      db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, 'updated')
      db.prepare(`INSERT INTO messages(id,session_id,role,content,timestamp,history_sequence,is_complete)
        VALUES('recent','new-message','user','recent',?,1,1)`).run(now)
      const lease = tryAcquireMainSessionOperation({ sessionId: 'running', owner: 'history_mutation' })
      const log = vi.spyOn(console, 'info')
      try {
        const ids = ['old', 'new-message', 'updated', 'last', 'running', 'excluded', 'auto', 'internal']
        const outcome = await changeSessionArchives({ operation: 'auto', entries: ids.map(sessionId => ({ sessionId })) })
        expect(outcome.changedIds).toEqual(['old'])
        expect(outcome.failures).toEqual([])
        expect(getSessionById('old')?.metadata?.archiveReason).toBe('auto')
        expect(log).toHaveBeenCalledWith(expect.any(String), { sessionId: 'old', days: 1, lastActivityAt: 2, archivedAt: outcome.changedAt })
        await changeSessionArchives({ operation: 'restore', entries: [{ sessionId: 'auto', expectedArchivedAt: 5 }] })
        expect(getSessionById('auto')?.metadata?.archivedAt).toBe(6)
      } finally { if (lease.ok) lease.lease.release() }
    })
  })

  describe('read-only trash listing and source isolation', () => {
    it('does not run retention cleanup while listing expired plan and worktree items', () => {
      const planResult = listTrashItems({ kind: 'plan' })
      expect(planResult.items).toHaveLength(1)
      expect(planResult.items[0]?.id).toBe('plan:expired-plan')
      expect(fixture.loadTrashSettingsSpy).not.toHaveBeenCalled()
      expect(planPort.deletePlanTrashItemPermanently).not.toHaveBeenCalled()

      expect(listTrashItems({ kind: 'all' }).items.map((item) => item.kind)).toEqual(['worktree', 'plan'])
      expect(worktreePort.restore).not.toHaveBeenCalled()
      expect(worktreePort.delete).not.toHaveBeenCalled()
    })

    it('lists healthy sources, isolates unavailable worktree sources, and routes explicit worktree/plan operations', async () => {
      const unavailable = () => { throw new Error('worktree_state_unreadable') }
      worktreePort.list.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable)
      expect(listTrashItems({ kind: 'all' })).toMatchObject({
        items: [{ id: 'plan:expired-plan' }],
        sourceIssues: [{ kind: 'worktree', message: 'worktree_state_unreadable' }],
      })
      expect(() => listTrashItems({ kind: 'worktree' })).toThrow('worktree_state_unreadable')
      expect(worktreePort.delete).not.toHaveBeenCalled()

      // Resolves a legacy plan identity without requiring worktree recovery state
      worktreePort.list.mockImplementationOnce(unavailable)
      await deleteTrashItemPermanently({ itemId: 'expired-plan' })
      expect(planPort.deletePlanTrashItemPermanently).toHaveBeenCalledWith('expired-plan')
      expect(worktreePort.delete).not.toHaveBeenCalled()

      // Routes explicit worktree restore and permanent deletion to the snapshot owner
      await restoreTrashItem({ itemId: 'worktree-snapshot:one' })
      await deleteTrashItemPermanently({ itemId: 'one', kind: 'worktree' })
      expect(worktreePort.restore).toHaveBeenCalledWith('worktree-snapshot:one')
      expect(worktreePort.delete).toHaveBeenCalledWith('one')
      expect(planPort.deletePlanTrashItemPermanently).toHaveBeenCalledTimes(1)
    })
  })

  describe('session runtime revocation, deletion, and temporary batches', () => {
    it('revokes live runtime before committing Trash without removing resume metadata, and aborts when revocation fails', () => {
      seedSession('session-1')
      const resumeState = { provider: 'claude', resumeToken: 'resume-token' }
      const existing = getSessionById('session-1')
      getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
        JSON.stringify({ ...(existing?.metadata ?? {}), providerRuntimeStateV1: resumeState }),
        'session-1',
      )
      const order: string[] = []
      const unregister = registerMainSessionRuntimeAuthorityRevoker((revocation) => {
        if (revocation.sessionId === 'session-1') {
          expect(revocation.reason).toBe('session_trashed')
          expect(getSessionById('session-1')?.metadata?.trashedAt).toBeUndefined()
          order.push('revoke')
        }
      })
      try {
        const result = moveSessionToTrash({ sessionId: ' session-1 ' })
        expect(order).toEqual(['revoke'])
        expect(result.item?.entityId).toBe('session-1')
        const trashed = getSessionById('session-1')
        expect(trashed?.metadata?.trashKind).toBe('session')
        expect(trashed?.metadata?.providerRuntimeStateV1).toEqual(resumeState)
      } finally {
        unregister()
      }

      seedSession('session-fail')
      const unregisterFail = registerMainSessionRuntimeAuthorityRevoker(() => {
        throw new Error('runtime revocation failed')
      })
      try {
        expect(() => moveSessionToTrash({ sessionId: 'session-fail' })).toThrow('runtime revocation failed')
        expect(getSessionById('session-fail')?.metadata?.trashKind).toBeUndefined()
      } finally {
        unregisterFail()
      }
    })

    it('permanently deletes trashed sessions and temporary-session batches without full scans for explicit IDs', async () => {
      seedSession('session-del')
      moveSessionToTrash({ sessionId: 'session-del' })
      await deleteSessionTrashItemPermanently('session:session-del')
      expect(getSessionById('session-del')).toBeNull()

      seedSession('temp-active-all', { localToolSession: true })
      seedSession('temp-trashed-all', { localToolSession: true })
      seedSession('regular-keep')
      moveSessionToTrash({ sessionId: 'temp-trashed-all' })
      const allResult = await deleteTemporarySessionsPermanently()
      expect(allResult.deleted).toBe(2)
      expect(getSessionById('temp-active-all')).toBeNull()
      expect(getSessionById('temp-trashed-all')).toBeNull()
      expect(getSessionById('regular-keep')).not.toBeNull()

      seedSession('temp-active-explicit', { localToolSession: true })
      seedSession('temp-trashed-explicit', { localToolSession: true })
      moveSessionToTrash({ sessionId: 'temp-trashed-explicit' })
      const prepare = vi.spyOn(getDb(), 'prepare')
      const explicitResult = await deleteTemporarySessionsPermanently({
        sessionIds: ['temp-trashed-explicit', 'temp-active-explicit'],
      })
      expect(explicitResult).toMatchObject({ deleted: 2, activeDeleted: 1, trashedDeleted: 1 })
      expect(getSessionById('temp-active-explicit')).toBeNull()
      expect(getSessionById('temp-trashed-explicit')).toBeNull()
      expect(prepare.mock.calls.map(([sql]) => sql).some(sql => sql.includes('WHERE id IN ('))).toBe(true)
    })
  })

  describe('durable Harness Core recovery fence', () => {
    it('restores a settled Core session through the running-turn index without reading checkpoint or transcript bodies', async () => {
      const sessionId = 'settled-core'
      const { oldWriter, staleTerminal } = await seedRunningCoreSession(sessionId)
      await oldWriter.save(staleTerminal, 0)
      moveSessionToTrash({ sessionId })
      const db = getDb()
      const prepare = vi.spyOn(db, 'prepare')
      const load = vi.spyOn(HbsHarnessStorage.prototype, 'load')
      try {
        const restored = await restoreTrashItemWithCoreRecovery({ kind: 'session', itemId: sessionId })
        expect(restored.coreHistory).toBeNull()
        expect(load).not.toHaveBeenCalled()
        const queries = prepare.mock.calls.map(([sql]) => sql)
        const probe = queries.find(sql => sql.includes("status = 'running' AND session_id = ?"))
        expect(probe).toBeDefined()
        expect(db.prepare('EXPLAIN QUERY PLAN ' + probe).all(sessionId)).toEqual([
          expect.objectContaining({ detail: expect.stringContaining('idx_hbs_harness_core_turns_status_session') }),
        ])
        expect(queries.join(' ')).not.toMatch(/SELECT[^;]*?\b(?:content|summary_json|sampling_checkpoint_json)\s*(?:,|AS|FROM)/i)
      } finally { load.mockRestore(); prepare.mockRestore() }
      const writer = new Database(db.name)
      try {
        writer.exec('BEGIN IMMEDIATE')
        db.pragma('busy_timeout=0')
        expect(new HbsHarnessStorage({ resolveDatabase: getDb }).recoverInterruptedFromCheckpoint(sessionId)).toBe('clean')
      } finally { writer.close() }
    })

    it('returns all interrupted histories and compact index rows in one batch receipt', async () => {
      const ids = ['recover-a', 'recover-b']
      for (const id of ids) {
        await seedRunningCoreSession(id)
        moveSessionToTrash({ sessionId: id })
      }
      const result = await changeSessionArchives({ operation: 'restore', entries: ids.map(sessionId => ({ sessionId, trashItemId: 'session:' + sessionId })) })
      expect(result.failures).toEqual([])
      expect(result.changedIds).toEqual(ids)
      expect(result.restoredSessions.map(row => row.id)).toEqual(ids)
      expect(result.recoveredHistories?.map(commit => commit.messagePage.messages.at(-1)?.id)).toEqual(ids.map(id => id + '-assistant'))
      expect(listTrashedSessions()).toEqual([])
    })

    it('puts back the exact original trash identity, archive reason and activity time on recovery failure', async () => {
      const id = 'failed-restore'
      await seedRunningCoreSession(id)
      moveSessionToTrash({ sessionId: id })
      getDb().prepare(`UPDATE sessions SET metadata = json_set(metadata,
        '$.trashItemId','legacy-item', '$.archivedAt',7,'$.archiveReason','auto') WHERE id=?`).run(id)
      const previous = getSessionById(id)
      const fail = vi.spyOn(recovery, 'recoverInterruptedHbsHarnessCoreSession').mockRejectedValueOnce(new Error('invalid checkpoint'))
      try {
        await expect(restoreTrashedSessionRecord('legacy-item', { sessionId: id, restoredAt: 90 }, vi.fn())).rejects.toThrow('invalid checkpoint')
        expect(getSessionById(id)).toEqual(previous)
      } finally { fail.mockRestore() }
    })

    it('rejects the revoked writer before and after restore without replacing the recovery terminal', async () => {
      const beforeId = 'trash-core-save-before-restore'
      const seededBefore = await seedRunningCoreSession(beforeId)
      moveSessionToTrash({ sessionId: beforeId })
      await expect(seededBefore.oldWriter.save(seededBefore.staleTerminal, 0))
        .rejects.toThrow(HBS_HARNESS_CORE_STORAGE_RUNTIME_AUTHORITY_REVOKED_ERROR)
      const restoredBefore = await restoreTrashItemWithCoreRecovery({ kind: 'session', itemId: `session:${beforeId}` })
      expect(restoredBefore.coreHistory?.messagePage.messages.at(-1)?.id).toBe(`${beforeId}-assistant`)
      await expectExactlyOneRecoveredTerminal(beforeId)

      const afterId = 'trash-core-save-after-restore'
      const seededAfter = await seedRunningCoreSession(afterId)
      moveSessionToTrash({ sessionId: afterId })
      const restoredAfter = await restoreTrashItemWithCoreRecovery({ kind: 'session', itemId: `session:${afterId}` })
      await expect(seededAfter.oldWriter.save(seededAfter.staleTerminal, 0))
        .rejects.toThrow(HBS_HARNESS_CORE_STORAGE_RUNTIME_AUTHORITY_REVOKED_ERROR)
      expect(restoredAfter.coreHistory?.messagePage.messages.at(-1)?.metadata).toContain('interrupted_turn_recovered')
      expect(listTrashedSessions()).toEqual([])
      await expectExactlyOneRecoveredTerminal(afterId)
    })

    it('restores a legacy-owned session without invoking the Core storage boundary', async () => {
      const sessionId = 'trash-legacy-restore'
      createSession({
        id: sessionId, title: 'Legacy session', createdAt: 1, updatedAt: 1,
        harnessSessionTranscriptOwnerSeed: 'legacy',
      })
      moveSessionToTrash({ sessionId })
      const restored = await restoreTrashItemWithCoreRecovery({ kind: 'session', itemId: `session:${sessionId}` })
      expect(restored.coreHistory).toBeNull()
      expect(getSessionById(sessionId)?.metadata).not.toHaveProperty('trashKind')
      expect(listTrashedSessions()).toEqual([])
    })
  })
})
