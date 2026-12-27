// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { collectChatDeliveredArtifacts, isArtifactDeliveringToolName, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'

/** 一处交付：它发生在哪条消息的哪一次调用之后。 */
export type TurnArtifactDelivery = {
  messageId: string
  toolCallId: string
  artifacts: ChatDeliveredArtifact[]
  generatedAudio?: boolean
  generatedVideo?: boolean
  generatedScene?: boolean
}

/**
 * 逐次交付分组，保留它发生的位置：卡片落在那次调用之后，而不是全部堆到回复末尾。
 * 按调用身份去重（重放同一次调用不重复出卡），不按产出物名字去重——两次交付即使给的是同一个文件，也是两处。
 */
export function collectTurnArtifactDeliveries(messages: readonly ChatMessage[]): TurnArtifactDelivery[] {
  const deliveries: TurnArtifactDelivery[] = []
  const seenCalls = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      if (!isArtifactDeliveringToolName(call.name) || call.status !== 'completed') continue
      const artifacts = collectChatDeliveredArtifacts([call])
      if (!artifacts.length) continue
      // Providers can reuse a generation call ID in a later assistant message.
      const kind = artifacts[0]?.kind
      const identity = JSON.stringify([kind === 'video' || kind === 'audio' || kind === 'scene' ? message.id : null, call.id])
      if (seenCalls.has(identity)) continue
      seenCalls.add(identity)
      deliveries.push({ messageId: message.id, toolCallId: call.id, artifacts,
        ...(call.name === 'generate_audio' && kind === 'audio' && { generatedAudio: true }),
        ...(call.name === 'generate_video' && kind === 'video' && { generatedVideo: true }),
        ...(call.name === 'generate_3d' && kind === 'scene' && { generatedScene: true }) })
    }
  }
  return deliveries
}

/** An explicit delivery keeps its own timeline position. Suppress only the same
 * revision of an auto-generated file, never a later edit under the same name. */
export function projectGeneratedDeliveries(deliveries: TurnArtifactDelivery[]): TurnArtifactDelivery[] {
  const automatic = (entry: TurnArtifactDelivery) => entry.generatedVideo || entry.generatedScene
  if (!deliveries.some(automatic)) return deliveries
  const versions = new Map<string, TurnArtifactDelivery>()
  for (const entry of deliveries) {
    const artifact = entry.artifacts[0]
    if (artifact?.kind !== 'video' && artifact?.kind !== 'scene') continue
    const path = artifact.path.replace(/\\/gu, '/')
    const version = artifact.revision
      ? JSON.stringify([artifact.kind, /^(?:[a-z]:\/|\/\/)/iu.test(path) ? path.toLowerCase() : path, artifact.revision])
      : JSON.stringify([artifact.kind, artifact.id])
    if (!automatic(entry) || !versions.has(version)) versions.set(version, entry)
  }
  const retained = new Set(versions.values())
  return deliveries.filter(entry => !automatic(entry) || retained.has(entry))
}

/** Turn-local presentation from the existing transcript; no additional artifact history is stored. */
export function collectTurnDeliveredArtifacts(messages: readonly ChatMessage[]) {
  const result = new Map<string, ChatDeliveredArtifact[]>()
  let calls: NonNullable<ChatMessage['toolCalls']> = []
  let lastAssistantId: string | null = null
  const flush = () => {
    if (lastAssistantId) {
      const artifacts = collectChatDeliveredArtifacts(calls)
      if (artifacts.length) result.set(lastAssistantId, artifacts)
    }
    calls = []
    lastAssistantId = null
  }
  for (const message of messages) {
    if (message.role === 'user') flush()
    if (message.role === 'assistant') {
      lastAssistantId = message.id
      calls.push(...message.toolCalls ?? [])
    }
  }
  flush()
  return result
}
