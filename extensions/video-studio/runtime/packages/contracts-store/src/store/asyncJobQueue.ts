// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { z } from 'zod'
import { decode, id, jsonValue, natural, parseStored, positiveInt } from '../contracts/schema.ts'
import { requiredRow, transaction } from './database.ts'

const status = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted_recoverable'])
const progress = z.number().min(0).max(100)
const seed = z.strictObject({ projectId: id, kind: id, payload: jsonValue })
const jobColumns = 'jobId,projectId,kind,status,progressPct,stageText,payloadJson,resultJson,errorMessage,cancelRequested,updatedAt'
function job(row: Record<string, unknown>) {
  return {
    jobId: id.parse(row.jobId), projectId: id.parse(row.projectId), kind: id.parse(row.kind), status: status.parse(row.status),
    progressPct: progress.parse(row.progressPct), stageText: z.string().parse(row.stageText),
    payload: parseStored(jsonValue, row.payloadJson), result: row.resultJson === null ? null : parseStored(jsonValue, row.resultJson),
    errorMessage: z.string().nullable().parse(row.errorMessage),
    cancelRequested: z.union([z.literal(0), z.literal(1)]).parse(row.cancelRequested) === 1, updatedAt: natural.parse(row.updatedAt),
  }
}

// Each connection is a distinct worker. Another reader opening the file must not interrupt a live job.
const instancePrefix = randomUUID() + '/'
const owners = new WeakMap<DatabaseSync, string>()
const connections = new Map<string, WeakRef<DatabaseSync>>()
const finalized = new FinalizationRegistry<string>(token => connections.delete(token))
function ownerFor(db: DatabaseSync) {
  let token = owners.get(db)
  if (!token) {
    token = instancePrefix + randomUUID()
    owners.set(db, token)
    connections.set(token, new WeakRef(db))
    finalized.register(db, token)
  }
  return token
}

function ownerIsGone(pid: number, token: string) {
  if (pid === process.pid && token.startsWith(instancePrefix)) {
    const connection = connections.get(token)?.deref()
    if (!connection) return true
    if (typeof connection.isOpen === 'boolean') return !connection.isOpen
    // Early node:sqlite versions expose close() without the isOpen getter.
    try {
      connection.prepare('SELECT 1')
      return false
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_INVALID_STATE') return true
      throw error
    }
  }
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ESRCH') return true
      if (error.code === 'EPERM') return false
    }
    throw error
  }
}

export class AsyncJobQueue {
  private readonly db: DatabaseSync
  private readonly owner: string
  constructor(db: DatabaseSync) {
    this.db = db
    this.owner = ownerFor(db)
  }

  enqueue(input: unknown) {
    const { projectId, kind, payload } = decode(seed, input)
    return job(requiredRow(this.db, `INSERT INTO async_jobs (jobId,projectId,kind,status,payloadJson,updatedAt)
      VALUES (?,?,?,'queued',?,?) RETURNING ${jobColumns}`, randomUUID(), projectId, kind, JSON.stringify(payload), Date.now()))
  }

  get(jobId: unknown) {
    const row = this.db.prepare(`SELECT ${jobColumns} FROM async_jobs WHERE jobId=?`).get(id.parse(jobId))
    return row ? job(row) : null
  }

  list(projectId: unknown) {
    return this.db.prepare(`SELECT ${jobColumns} FROM async_jobs WHERE projectId=? ORDER BY rowid`).all(id.parse(projectId)).map(job)
  }

  start(jobId: unknown) {
    const row = this.db.prepare(`UPDATE async_jobs SET status='running', ownerPid=?, ownerToken=?, updatedAt=?
      WHERE jobId=? AND status IN ('queued','interrupted_recoverable') AND cancelRequested=0 RETURNING ${jobColumns}`)
      .get(process.pid, this.owner, Date.now(), id.parse(jobId))
    if (!row) throw new Error('任务不存在或无法领取')
    return job(row)
  }

  private updateRunning(jobId: unknown, setters: string, args: SQLInputValue[]) {
    const row = this.db.prepare(`UPDATE async_jobs SET ${setters}, updatedAt=? WHERE jobId=?
      AND status='running' AND ownerToken=? RETURNING ${jobColumns}`).get(...args, Date.now(), id.parse(jobId), this.owner)
    if (!row) throw new Error('当前工作进程未持有运行中的任务')
    return job(row)
  }

  updateProgress(jobId: unknown, progressPct: unknown, stageText: unknown) {
    return this.updateRunning(jobId, 'progressPct=?, stageText=?', [progress.parse(progressPct), z.string().parse(stageText)])
  }

  requestCancel(jobId: unknown) {
    const key = id.parse(jobId)
    return transaction(this.db, () => {
      this.db.prepare(`UPDATE async_jobs SET cancelRequested=1, updatedAt=?,
        status=CASE WHEN status='running' THEN status ELSE 'cancelled' END
        WHERE jobId=? AND status IN ('queued','running','interrupted_recoverable')`).run(Date.now(), key)
      return job(requiredRow(this.db, `SELECT ${jobColumns} FROM async_jobs WHERE jobId=?`, key))
    })
  }

  complete(jobId: unknown, result: unknown) {
    return this.updateRunning(jobId, `status=CASE WHEN cancelRequested THEN 'cancelled' ELSE 'completed' END,
      resultJson=CASE WHEN cancelRequested THEN NULL ELSE ? END,
      progressPct=CASE WHEN cancelRequested THEN progressPct ELSE 100 END, ownerPid=NULL,ownerToken=NULL`,
    [JSON.stringify(jsonValue.parse(result))])
  }

  fail(jobId: unknown, errorMessage: unknown) {
    return this.updateRunning(jobId, `status=CASE WHEN cancelRequested THEN 'cancelled' ELSE 'failed' END,
      errorMessage=?, ownerPid=NULL,ownerToken=NULL`, [z.string().parse(errorMessage)])
  }

  recoverOrphanRunningJobs() {
    return transaction(this.db, () => {
      const running = this.db.prepare("SELECT jobId,ownerPid,ownerToken FROM async_jobs WHERE status='running'").all()
      const interrupt = this.db.prepare(`UPDATE async_jobs SET ownerPid=NULL,ownerToken=NULL,updatedAt=?,
        status=CASE WHEN cancelRequested THEN 'cancelled' ELSE 'interrupted_recoverable' END WHERE jobId=?`)
      let count = 0
      for (const row of running) {
        if (ownerIsGone(positiveInt.parse(row.ownerPid), id.parse(row.ownerToken))) {
          interrupt.run(Date.now(), id.parse(row.jobId))
          count++
        }
      }
      return count
    })
  }
}
