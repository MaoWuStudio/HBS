// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHarnessCore, HarnessStorageConflictError } from '@hongbaoshu/harness-core'
import { model } from './custom-provider.mts'
import { sqliteStorage } from './custom-storage.mts'

const sessionId = 'recovery'
const message = [{ type: 'text', text: '保存记录' }] as const

// Only the child exits abruptly. It records the side effect before reporting the result.
if (process.argv[2] === '--child') {
  const db = new DatabaseSync(process.argv[3])
  db.exec('CREATE TABLE effects(id INTEGER PRIMARY KEY)')
  const core = createHarnessCore({
    storage: sqliteStorage(db), model,
    tools: [{
      name: 'save', inputSchema: { type: 'object', properties: {} },
      execute() {
        db.exec('INSERT INTO effects DEFAULT VALUES')
        process.exit(27)
      },
    }],
  })
  for await (const event of core.runTurn({ sessionId, message })) console.log(event.type)
} else {
  mkdirSync('.tmp/test-artifacts', { recursive: true })
  const dir = mkdtempSync('.tmp/test-artifacts/recovery-')
  try {
    const filename = dir + '/example.db'
    const child = spawnSync(process.execPath, [import.meta.filename, '--child', filename], { encoding: 'utf8' })
    assert.equal(child.status, 27, child.stderr || child.stdout)
    const db = new DatabaseSync(filename)
    try {
      const storage = sqliteStorage(db)
      const core = createHarnessCore({ storage, model, tools: [{
        name: 'save', inputSchema: { type: 'object', properties: {} },
        execute() {
          db.exec('INSERT INTO effects DEFAULT VALUES')
          return { status: 'completed', content: [{ type: 'text', text: '已保存' }] }
        },
      }] })
      const pending = await storage.load(sessionId)
      assert.equal(pending?.turns.at(-1)?.status, 'running')
      // The previous owner has exited. Never recover a live runtime's turn.
      const recovered = await core.recoverSession(sessionId)
      const turn = recovered?.turns.at(-1)
      assert.ok(turn && turn.status === 'failed')
      assert.equal(recovered?.messages.at(-1)?.toolResult?.status, 'indeterminate')
      assert.ok(pending)
      await assert.rejects(storage.save(pending, pending.revision), HarnessStorageConflictError)
      await assert.rejects(storage.delete(sessionId, pending.revision), HarnessStorageConflictError)

      // Resume only on an explicit host decision, with the original input.
      let terminal
      for await (const event of core.runTurn({
        sessionId, message, continueFromTurnId: turn.id, allowInterruptedContinuation: true,
      })) terminal = event.type
      assert.equal(terminal, 'turn_completed')
      assert.equal(db.prepare('SELECT count(*) AS n FROM effects').get()?.n, 1)
      assert.equal((await storage.list())[0].messages.filter(m => m.role === 'user').length, 1)
      console.log('已恢复会话，未重复执行工具')
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
