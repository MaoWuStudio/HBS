// SPDX-License-Identifier: MPL-2.0
import { readGenerationRecord, type GenerationRecord } from '../contracts/generationParameters'
import type { ToolCall } from './workbenchMessageProtocol'
import { GENERATE_IMAGE_TOOL_NAME } from '../contracts/modalityRouting'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

export const DELIVER_ARTIFACT_TOOL_NAME = 'deliver_artifact' as const
export const SELECT_DELIVERED_FILE_CHANNEL = 'chat:files:open-selected-delivery'
export const ARTIFACT_DELIVERY_RESULT_TYPE = 'hbs.artifact_delivery' as const

export function isArtifactDeliveringToolName(name: unknown): boolean {
  return name === DELIVER_ARTIFACT_TOOL_NAME || name === GENERATE_IMAGE_TOOL_NAME || name === 'generate_video' || name === 'generate_audio' || name === 'generate_3d'
}

export interface ChatDeliveredArtifact {
  generation?: GenerationRecord
  id: string
  kind: 'md' | 'doc' | 'image' | 'video' | 'audio' | 'web' | 'file' | 'scene'
  /** Host-verified absolute file path, or a normalized http(s) URL. */
  path: string
  name: string
  /** Original workspace association; never substitute the current workspace. */
  workspacePath?: string
  byteLength?: number
  lineCount?: number
  mimeType?: string
  durationSec?: number
  posterPath?: string
  posterRevision?: string
  markers?: readonly { readonly timeSec: number; readonly label: string }[]
  previewText?: string
  /** Host-derived file identity revision; not supplied by the model. */
  revision?: string
}

export interface ChatArtifactDeliveryResult {
  type: typeof ARTIFACT_DELIVERY_RESULT_TYPE
  schemaVersion: 1
  artifact: ChatDeliveredArtifact
}

export const DELIVER_ARTIFACT_MODEL_DESCRIPTION = 'Present a finished standalone file or http(s) URL (report, exported document, image, or web page) as a conversation deliverable (non-image files render as inline cards; images settle into the end-of-turn gallery). Skip for ordinary in-place source/config edits, never deliver temporary build/debug files, and avoid duplicating auto-delivered generated media. Use for file_only results, processed outputs or existing files.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function isDeliveryTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isDeliveryMarkers(value: unknown): value is NonNullable<ChatDeliveredArtifact['markers']> {
  return Array.isArray(value) && value.every(marker => isRecord(marker) && isDeliveryTime(marker.timeSec)
    && typeof marker.label === 'string' && marker.label.trim().length > 0)
}

function parseDeliveryEnvelope(value: unknown): ChatArtifactDeliveryResult | null {
  if (!isRecord(value) || value.type !== ARTIFACT_DELIVERY_RESULT_TYPE || value.schemaVersion !== 1 || !isRecord(value.artifact)) return null
  const artifact = value.artifact
  if (typeof artifact.id !== 'string' || !artifact.id || typeof artifact.path !== 'string' || !artifact.path
    || typeof artifact.name !== 'string' || !artifact.name || !['md', 'doc', 'image', 'video', 'audio', 'web', 'file', 'scene'].includes(String(artifact.kind))) return null
  if (artifact.kind === 'web') {
    const url = parseRuntimeUrl(artifact.path)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
  } else if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/u.test(artifact.path)) return null
  if (artifact.mimeType !== undefined && (typeof artifact.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/u.test(artifact.mimeType))
    || artifact.durationSec !== undefined && !isDeliveryTime(artifact.durationSec)
    || artifact.markers !== undefined && !isDeliveryMarkers(artifact.markers)
    || artifact.posterPath !== undefined && (typeof artifact.posterPath !== 'string' || !/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/u.test(artifact.posterPath)
      || typeof artifact.posterRevision !== 'string' || !artifact.posterRevision)
    || artifact.posterRevision !== undefined && artifact.posterPath === undefined) return null
  if (['workspacePath', 'previewText', 'revision'].some((key) => artifact[key] !== undefined && typeof artifact[key] !== 'string')) return null
  if (['byteLength', 'lineCount'].some((key) => artifact[key] !== undefined
    && (!Number.isSafeInteger(artifact[key]) || Number(artifact[key]) < 0))) return null
  const generation = readGenerationRecord(artifact.generation)
  return {
    type: ARTIFACT_DELIVERY_RESULT_TYPE,
    schemaVersion: 1,
    artifact: {
      ...(generation && (generation.kind === 'model3d' ? 'scene' : generation.kind === 'image' && generation.result?.mimeType === 'application/zip' ? 'file' : generation.kind) === artifact.kind && { generation }),
      ...(typeof artifact.mimeType === 'string' && { mimeType: artifact.mimeType }),
      ...(isDeliveryTime(artifact.durationSec) && { durationSec: artifact.durationSec }),
      ...(isDeliveryMarkers(artifact.markers) && { markers: artifact.markers.map(({ timeSec, label }) => ({ timeSec, label })) }),
      ...(typeof artifact.posterPath === 'string' && typeof artifact.posterRevision === 'string' && { posterPath: artifact.posterPath, posterRevision: artifact.posterRevision }),
      id: artifact.id,
      kind: artifact.kind as ChatDeliveredArtifact['kind'],
      path: artifact.path,
      name: artifact.name,
      ...(typeof artifact.workspacePath === 'string' ? { workspacePath: artifact.workspacePath } : {}),
      ...(typeof artifact.byteLength === 'number' ? { byteLength: artifact.byteLength } : {}),
      ...(typeof artifact.lineCount === 'number' ? { lineCount: artifact.lineCount } : {}),
      ...(typeof artifact.previewText === 'string' ? { previewText: artifact.previewText } : {}),
      ...(typeof artifact.revision === 'string' ? { revision: artifact.revision } : {}),
    },
  }
}

function readSettledDelivery(value: Record<string, unknown>): ChatArtifactDeliveryResult | null {
  const direct = parseDeliveryEnvelope(value)
  if (direct) return direct
  // Standard Runtime projection: data -> structured tool result -> data.
  const output = isArtifactDeliveringToolName(value.toolName)
    ? value
    : value.ok === true && isRecord(value.data) ? value.data : value
  return output.ok === true && isArtifactDeliveringToolName(output.toolName)
    ? parseDeliveryEnvelope(output.data)
    : null
}

/** Accepts only known durable/live tool-result shapes, never assistant prose. */
export function readChatArtifactDeliveryResult(value: unknown): ChatArtifactDeliveryResult | null {
  const record = parseRecord(value)
  if (!record) return null
  const direct = readSettledDelivery(record)
  if (direct) return direct
  if (record.status !== 'completed' || !Array.isArray(record.content)) return null
  const text = record.content.filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => (part as { text: string }).text).join('')
  const nested = parseRecord(text)
  return nested ? readSettledDelivery(nested) : null
}

export function collectChatDeliveredArtifacts(toolCalls: readonly (Pick<ToolCall, 'name' | 'status' | 'result'> & Partial<Pick<ToolCall, 'arguments'>>)[]): ChatDeliveredArtifact[] {
  const artifacts = new Map<string, ChatDeliveredArtifact>()
  for (const call of toolCalls) {
    if (!isArtifactDeliveringToolName(call.name) || call.status !== 'completed') continue
    if (call.name !== DELIVER_ARTIFACT_TOOL_NAME && call.arguments?.delivery === 'file_only') continue
    const delivery = readChatArtifactDeliveryResult(call.result)
    if (call.name === 'generate_3d' && delivery?.artifact.kind !== 'scene') continue
    if (delivery) artifacts.set(delivery.artifact.id, delivery.artifact)
  }
  return [...artifacts.values()]
}
