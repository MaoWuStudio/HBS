// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { SessionImageDescriptor } from '@shared/chat/rendererMessagePage'
import { createSqliteReadClient } from './sqlite-worker'
import type { SessionImageReadInput } from './session-image-preview-read-model'

export type SessionImageBatch = { sessionId: string; messageIds: string[] }
type BatchResult = { groups: (SessionImageDescriptor[] | null)[] }
const reader = createSqliteReadClient<SessionImageReadInput | SessionImageBatch, SessionImageDescriptor[] | BatchResult | Blob | null>('session-image-preview-worker')
export const closeSessionImageReader = reader.close

export async function describeSessionImageBatch(db: Database.Database, input: SessionImageBatch) {
  const result = await reader.read(db, input)
  if (!result || !('groups' in result)) throw new Error('session_image_descriptor_unavailable')
  return result.groups
}

export async function describeSessionImages(db: Database.Database, sessionId: string, messageId: string, toolCallId?: string): Promise<SessionImageDescriptor[]> {
  const result = await reader.read(db, { sessionId, messageId, ...(toolCallId ? { toolCallId } : {}) })
  if (!Array.isArray(result)) throw new Error('session_image_descriptor_unavailable')
  return result
}

export async function openSessionImage(db: Database.Database, sessionId: string, messageId: string, digest: string, variant: 'original' | 'thumbnail', toolCallId?: string): Promise<Blob | null> {
  const result = await reader.read(db, { sessionId, messageId, ...(toolCallId ? { toolCallId } : {}), target: { digest, variant } })
  if (result && !(result instanceof Blob)) throw new Error('session_image_bytes_unavailable')
  return result
}
