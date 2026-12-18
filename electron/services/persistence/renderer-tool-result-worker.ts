// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import type { RendererToolResultReadRequest, RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'
import { OpenToolResultTexts } from './renderer-tool-result-readback'

export type ToolResultWorkerRequest = { id: number; request: RendererToolResultReadRequest; reader?: string; token?: string } | { release: string } | 'close'
export type ToolResultWorkerReply = { id: number; page: RendererToolResultTextPage } | { id: number; error: string }

const db = new Database(workerData as string, { readonly: true, fileMustExist: true })
const texts = new OpenToolResultTexts()
const port = parentPort!
port.on('message', (message: ToolResultWorkerRequest) => {
  if (message === 'close') { db.close(); port.close(); return }
  if ('release' in message) { texts.release(message.release); return }
  let reply: ToolResultWorkerReply
  try {
    reply = { id: message.id, page: db.transaction(() => texts.read(db, message.request, message.reader, message.token))() }
  } catch (error) { reply = { id: message.id, error: error instanceof Error ? error.message : String(error) } }
  port.postMessage(reply)
})
port.once('close', () => { if (db.open) db.close() })
