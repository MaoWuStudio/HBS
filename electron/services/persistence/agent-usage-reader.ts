// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { agentUsageQueryKey, type AgentUsageReadInput, type AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { clearAgentUsageInDatabase } from './agent-usage-ledger'
import type { AgentUsageWorkerReply, AgentUsageWorkerRequest } from './agent-usage-worker'

interface ActiveReader {
  database: Database.Database
  worker: Worker
  pending: Map<number, { resolve: (snapshot: AgentUsageSnapshot) => void; reject: (error: Error) => void }>
  scopes: Map<string, Promise<AgentUsageSnapshot>>
}

/** One lazy reader owns the CPU work, SQLite connection and cached statistics. */
export class AgentUsageReader {
  private active?: ActiveReader
  private nextId = 0
  private closed = false
  private readonly stopping = new Set<Promise<void>>()

  read(database: Database.Database, input: AgentUsageReadInput = {}): Promise<AgentUsageSnapshot> {
    if (this.closed) return Promise.reject(new Error('agent_usage_reader_closed'))
    if (this.active && this.active.database !== database) {
      this.retire(this.active, new Error('agent_usage_database_changed'))
    }
    let active: ActiveReader
    try { active = this.active ?? this.start(database) }
    catch (error) { return Promise.reject(error) }
    const scope = agentUsageQueryKey(input)
    const existing = active.scopes.get(scope)
    if (existing) return existing
    const id = ++this.nextId
    const result = new Promise<AgentUsageSnapshot>((resolve, reject) => {
      active.pending.set(id, { resolve, reject })
    }).finally(() => { active.scopes.delete(scope) })
    active.scopes.set(scope, result)
    const request: AgentUsageWorkerRequest = { id, input }
    try { active.worker.postMessage(request) }
    catch (error) { this.retire(active, error instanceof Error ? error : new Error(String(error))) }
    return result
  }

  clear(database: Database.Database): void {
    if (this.closed) throw new Error('agent_usage_reader_closed')
    clearAgentUsageInDatabase(database)
    if (this.active) this.retire(this.active, new Error('agent_usage_cleared'))
  }

  private start(database: Database.Database): ActiveReader {
    const worker = new Worker(path.join(__dirname, 'agent-usage-worker.js'), {
      workerData: { databasePath: database.name },
    })
    const active: ActiveReader = { database, worker, pending: new Map(), scopes: new Map() }
    this.active = active
    worker.on('message', (reply: AgentUsageWorkerReply) => {
      if (this.active !== active) return
      const pending = active.pending.get(reply.id)
      if (!pending) return
      active.pending.delete(reply.id)
      if (reply.ok) pending.resolve(reply.snapshot)
      else pending.reject(new Error(reply.error))
    })
    worker.once('error', error => this.retire(active, error))
    worker.once('messageerror', error => this.retire(active, error))
    worker.once('exit', code => this.retire(active, new Error(`agent_usage_worker_exited: ${code}`)))
    worker.unref()
    return active
  }

  private retire(active: ActiveReader, error: Error): void {
    if (this.active !== active) return
    this.active = undefined
    for (const pending of active.pending.values()) pending.reject(error)
    active.pending.clear()
    active.scopes.clear()
    const stopping = active.worker.terminate().then(() => {})
    this.stopping.add(stopping)
    void stopping.then(() => this.stopping.delete(stopping), failure => {
      this.stopping.delete(stopping)
      console.error('[AgentUsage] Reader shutdown failed:', failure)
    })
  }

  async dispose(): Promise<void> {
    this.closed = true
    if (this.active) this.retire(this.active, new Error('agent_usage_reader_closed'))
    await Promise.all(this.stopping)
  }
}
