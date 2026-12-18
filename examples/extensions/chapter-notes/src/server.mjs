// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

const root = process.env.PLUGIN_DATA
if (!root || !path.isAbsolute(root)) throw new Error('Missing plugin data directory')
mkdirSync(root, { recursive: true })
const db = new DatabaseSync(path.join(root, 'keywords.sqlite'))
db.exec(`CREATE TABLE IF NOT EXISTS jobs (
  run TEXT PRIMARY KEY, job TEXT NOT NULL UNIQUE, source TEXT NOT NULL, chars INTEGER,
  cancelled INTEGER NOT NULL DEFAULT 0, delivery TEXT UNIQUE, result TEXT
)`)

const operations = ['start_index', 'query_index', 'save_index', 'cancel_index']
const stepId = 'extract'
const running = (jobId, progress) => ({ status: 'running', jobId, progress, pollAfterMs: 1500 })

// Keep just the source fingerprint and checkpoints. The host resends the
// authorized chapter when polling, including after a process restart.
function advance(name, args) {
  const { runId, objectId, sourceRevision, jobId, data, deliveryId } = args
  const text = data?.text
  const source = createHash('sha256').update(JSON.stringify([objectId, sourceRevision, text])).digest('hex')
  if (name === 'start_index') {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Empty chapter')
    db.prepare('INSERT INTO jobs(run,job,source) VALUES(?,?,?) ON CONFLICT(run) DO NOTHING')
      .run(runId, randomUUID(), source)
  }
  const job = db.prepare('SELECT * FROM jobs WHERE run=?').get(runId)
  if (!job || (jobId !== undefined && job.job !== jobId)) throw new Error('Unknown job')
  if (name !== 'cancel_index' && job.source !== source) throw new Error('Source changed')
  if (job.delivery) {
    if (name === 'save_index' && deliveryId !== job.delivery) throw new Error('Delivery changed')
    return { status: 'completed', result: JSON.parse(job.result), deliveryId: job.delivery }
  }
  if (name === 'cancel_index') db.prepare('UPDATE jobs SET cancelled=1 WHERE run=?').run(runId)
  if (job.cancelled || name === 'cancel_index') return { status: 'cancelled' }
  if (name === 'start_index') return running(job.job, job.chars === null ? 0.1 : 0.5)
  if (name === 'query_index') {
    if (job.chars === null) {
      const count = Array.from(text.replace(/\s/gu, '')).length
      db.prepare('UPDATE jobs SET chars=? WHERE run=?').run(count, runId)
      return running(job.job, 0.5)
    }
    return { status: 'needs_inference', jobId: job.job, stepId, data: { text } }
  }
  const words = args.result?.keywords
  if (jobId !== job.job || job.chars === null || args.stepId !== stepId || typeof deliveryId !== 'string' || !deliveryId
    || !Array.isArray(words) || !words.every(word => typeof word === 'string' && word.trim())) {
    throw new Error('Invalid keyword delivery')
  }
  const result = { keywords: [...new Set(words.map(word => word.trim()))], characters: job.chars }
  // Commit both the business result and its receipt before acknowledging it.
  db.prepare('UPDATE jobs SET result=?, delivery=? WHERE run=?').run(JSON.stringify(result), deliveryId, runId)
  return { status: 'completed', deliveryId, result }
}

const server = new Server({ name: 'chapter-notes', version: '1.0.0' }, {
  capabilities: { tools: {} }, supportedProtocolVersions: ['2026-07-28'],
})
server.setRequestHandler('tools/list', async () => ({
  tools: operations.map(name => ({
    name, inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
    _meta: { ui: { visibility: ['app'] } },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })),
  ttlMs: 0, cacheScope: 'private',
}))
server.setRequestHandler('tools/call', async ({ params }) => {
  const { name, arguments: args, _meta } = params
  try {
    const owner = _meta?.hbsBackgroundTask
    if (!operations.includes(name) || args?.taskId !== 'keywords' || typeof args.runId !== 'string' || !args.runId
      || owner?.runId !== args.runId || owner.taskId !== args.taskId) throw new Error('Missing background task identity')
    db.exec('BEGIN IMMEDIATE')
    const structuredContent = advance(name, args)
    db.exec('COMMIT')
    return { content: [], structuredContent }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
})
const handle = serveStdio(() => server, { legacy: 'reject', onerror: error => console.error(error) })
process.stdin.once('end', () => { void handle.close().finally(() => db.close()) })
