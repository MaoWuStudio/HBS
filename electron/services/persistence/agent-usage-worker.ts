// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import type { AgentUsageReadInput, AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { readAgentUsageInDatabase } from './agent-usage-read-model'

export interface AgentUsageWorkerRequest { id: number; input: AgentUsageReadInput }
export type AgentUsageWorkerReply =
  | { id: number; ok: true; snapshot: AgentUsageSnapshot }
  | { id: number; ok: false; error: string }

// Only the Host supplies this path. Never share Main's connection across threads
// or initialize/migrate application storage from this read-only worker.
const { databasePath } = workerData as { databasePath: string }
const database = new Database(databasePath, { readonly: true, fileMustExist: true })
const port = parentPort!
port.on('message', ({ id, input }: AgentUsageWorkerRequest) => {
  let reply: AgentUsageWorkerReply
  try { reply = { id, ok: true, snapshot: readAgentUsageInDatabase(database, input) } }
  catch (error) { reply = { id, ok: false, error: error instanceof Error ? error.message : String(error) } }
  port.postMessage(reply)
})
port.on('close', () => database.close())
