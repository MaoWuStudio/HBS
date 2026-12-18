// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HbsAutomationRun } from '@hongbaoshu/frontend-api/plugin'
import { getDb } from '../persistence/database/app-database'
import { record } from '../secretary/secretary-validation'
import type { ExtensionManager } from './extension-manager'

type Installation = ReturnType<ExtensionManager['readWorkbenchInstallations']>[number]
const stores = new WeakMap<Database.Database, AutomationStore>()

export function automationStore() {
  const db = getDb()
  let store = stores.get(db)
  if (!store) {
    store = new AutomationStore(db)
    stores.set(db, store)
  }
  return store
}

// Keep both legacy tables and the scheduler's request digest byte-for-byte intact.
export class AutomationStore {
  private readonly sampling = new Map<string, AbortController>()
  constructor(readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_automations(installation TEXT NOT NULL,id TEXT PRIMARY KEY,rule TEXT NOT NULL,cursor TEXT);
      CREATE TABLE IF NOT EXISTS plugin_automation_runs(installation TEXT NOT NULL,task TEXT NOT NULL,id TEXT PRIMARY KEY,scheduledAt INTEGER NOT NULL,receipt TEXT);
      CREATE TRIGGER IF NOT EXISTS plugin_automations_remove AFTER DELETE ON plugin_automations BEGIN DELETE FROM plugin_automation_runs WHERE task=OLD.id AND installation=OLD.installation; END;
      CREATE TABLE IF NOT EXISTS plugin_automation_owners(
        task TEXT PRIMARY KEY, package TEXT NOT NULL, installedAt TEXT NOT NULL, generation TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS plugin_automation_owner_remove AFTER DELETE ON plugin_automations
        BEGIN DELETE FROM plugin_automation_owners WHERE task=OLD.id; END;
      CREATE INDEX IF NOT EXISTS plugin_automation_queue ON plugin_automation_runs(installation,task,scheduledAt) WHERE receipt IS NULL;
    `)
  }

  async sample<T>(task: string, run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    this.sampling.set(task, controller)
    try { return await run(controller.signal) }
    finally { this.sampling.delete(task) }
  }

  stop(task: string) {
    this.sampling.get(task)?.abort()
  }

  checkOwner(task: string, installation: Installation, mode: 'read' | 'create' | 'refresh' = 'read') {
    const generation = JSON.stringify([installation.generation, installation.contentDigest,
      installation.lineage, installation.executionDigest])
    const row = this.db.prepare('SELECT * FROM plugin_automation_owners WHERE task=?').get(task)
    if (row !== undefined) {
      if (mode === 'create' || !record(row) || row.package !== installation.manifest.id || row.installedAt !== installation.installedAt) return false
      if (row.generation === generation) return true
      if (mode !== 'refresh') return false
      const previous = installation.compatiblePredecessor
      let prior: unknown
      if (typeof row.generation !== 'string') return false
      try { prior = JSON.parse(row.generation) }
      catch { return false }
      if (!Array.isArray(prior)) return false
      const compatible = prior.length === 4 && prior[2] === installation.lineage
          && ((installation.executionDigest && prior[3] === installation.executionDigest)
            || (previous && prior[0] === previous.generation && prior[1] === previous.contentDigest))
      if (!compatible) return false
      this.db.prepare('UPDATE plugin_automation_owners SET generation=? WHERE task=?').run(generation, task)
    } else {
      if (mode !== 'create') return false
      this.db.prepare('INSERT INTO plugin_automation_owners(task,package,installedAt,generation) VALUES(?,?,?,?)')
        .run(task, installation.manifest.id, installation.installedAt, generation)
    }
    return true
  }

  // A terminal receipt makes pause durable across resume, restart, and late completions.
  withdraw(installation: string, task: string, reason: string) {
    this.stop(task)
    const pending = this.db.prepare('SELECT id,scheduledAt FROM plugin_automation_runs WHERE installation=? AND task=? AND receipt IS NULL')
    const settle = this.db.prepare('UPDATE plugin_automation_runs SET receipt=? WHERE installation=? AND task=? AND id=? AND receipt IS NULL')
    for (const row of pending.all(installation, task)) {
      if (!record(row) || typeof row.id !== 'string' || typeof row.scheduledAt !== 'number') continue
      const checkedScope = '自动巡检'
      const receipt: HbsAutomationRun = {
        id: row.id, scheduledAt: row.scheduledAt, finishedAt: Date.now(), verificationStatus: 'unavailable',
        receipt: { triggerReason: row.id.startsWith('personal:') ? '手动执行个人命令' : '定时任务到期', checkedScope, evidenceSummary: reason, externalEffect: 'none' },
        preview: { status: 'unavailable', checkedScope, totalSampled: 0, wouldNotify: [], skipped: { count: 0, categories: [] }, unavailableReason: reason },
      }
      settle.run(JSON.stringify(receipt), installation, task, row.id)
    }
  }
}
