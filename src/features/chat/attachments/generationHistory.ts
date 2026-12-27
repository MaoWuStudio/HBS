// SPDX-License-Identifier: MPL-2.0
import { readChatArtifactDeliveryResult, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readGenerationRecord, type GenerationRecord } from '@shared/contracts/generationParameters'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { parseToolResultRecord, readCompletedToolData } from '../activity/toolResultReadback'

type GenerationFile = Pick<ChatDeliveredArtifact, 'path' | 'name' | 'revision' | 'byteLength' | 'mimeType'>

export interface GenerationEntry extends GenerationFile {
  key: string
  call: ToolCall
  record: GenerationRecord
  fileOnly: boolean
}

function readEntry(call: ToolCall, messageId: string): GenerationEntry | undefined {
  if (call.status !== 'completed') return
  const name = resolveBuiltinToolLogicalName(call.name)
  const kind = name === 'generate_image' ? 'image' : name === 'generate_video' ? 'video' : name === 'generate_audio' ? 'audio' : name === 'generate_3d' ? 'model3d' : undefined
  if (!kind) return
  const artifact = readChatArtifactDeliveryResult(parseToolResultRecord(call))?.artifact
  const file = artifact ?? readCompletedToolData(call)?.data
  if (!file || file.kind !== (kind === 'model3d' ? 'scene' : kind) && !(kind === 'image' && file.kind === 'file' && typeof file.path === 'string' && /\.zip$/iu.test(file.path)) || typeof file.path !== 'string' || typeof file.name !== 'string') return
  if (!artifact && (!('delivery' in file) || file.delivery !== 'file_only')) return
  const record = artifact?.generation ?? readGenerationRecord(file.generation)
  if (!record || record.kind !== kind) return
  return {
    key: JSON.stringify([messageId, call.id, file.path, file.revision]),
    call, record, path: file.path, name: file.name, fileOnly: !artifact || call.arguments?.delivery === 'file_only',
    ...(typeof file.mimeType === 'string' && { mimeType: file.mimeType }),
    ...(typeof file.byteLength === 'number' && Number.isSafeInteger(file.byteLength) && file.byteLength >= 0 && { byteLength: file.byteLength }),
    ...(typeof file.revision === 'string' && { revision: file.revision }),
  }
}

function pathKey(name: string) {
  const path = name.replace(/\\/gu, '/')
  return /^(?:[a-z]:\/|\/\/)/iu.test(path) ? path.toLowerCase() : path
}

/** A later deliver_artifact may point to a generated file. Match the same revision, never a filename alone. */
export function turnGenerationHistory(members: readonly ChatMessage[]) {
  const entries: GenerationEntry[] = []
  for (const message of members) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      const entry = readEntry(call, message.id)
      if (entry) entries.push(entry)
    }
  }
  const find = (source: ChatDeliveredArtifact | ToolCall) => {
    if ('status' in source) return entries.find(item => item.call === source)
      ?? entries.find(item => item.call.id === source.id && item.call.name === source.name && item.call.result === source.result)
    return entries.find(item => (item.record.kind === 'model3d' ? 'scene' : item.record.result?.mimeType === 'application/zip' ? 'file' : item.record.kind) === source.kind
      && pathKey(item.path) === pathKey(source.path)
      && (source.revision ? source.revision === item.revision
        : !!source.generation && !item.revision && readChatArtifactDeliveryResult(parseToolResultRecord(item.call))?.artifact.id === source.id))
  }
  return { entries, find }
}

// Never replay arbitrary content, paths, prompts or provider URLs as user instructions.
function reusableId(value: string) {
  return /^[\p{L}\p{N}_-][\p{L}\p{N}._:-]*(?:\/[\p{L}\p{N}_-][\p{L}\p{N}._:-]*)?$/u.test(value)
    && !/(?:^[a-z]:\/|^sk[-_]|^AIza|^gh[pousr]_|^AKIA)/iu.test(value)
}

export function reusableSettings(record: GenerationRecord) {
  if (!reusableId(record.channelId) || record.model && !reusableId(record.model)) return ''
  const values = ['channelId=' + record.channelId]
  if (record.model) values.push('model=' + record.model)
  for (const [field, value] of Object.entries(record.parameters)) {
    if (field === 'deliveredFiles') continue
    if (typeof value === 'string' && !/^[a-z0-9_.:×-]+$/iu.test(value)) continue
    values.push(field + '=' + String(value))
  }
  return values.join(' · ')
}
