// SPDX-License-Identifier: MPL-2.0
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ComposerInsertionTarget } from '../composer/composerInsertion'

type Listener = (source: ChatAttachmentSource) => void
const subscribers = new Map<string, Set<Listener>>()
const key = (target: ComposerInsertionTarget) => JSON.stringify([target.scope, target.sessionId])

export function watchSceneReferences(target: ComposerInsertionTarget, listener: Listener) {
  const id = key(target)
  const set = subscribers.get(id) ?? new Set<Listener>()
  subscribers.set(id, set)
  set.add(listener)
  return () => { set.delete(listener); if (!set.size) subscribers.delete(id) }
}

export function openSceneReference(source: ChatAttachmentSource, target: ComposerInsertionTarget) {
  const listener = [...(subscribers.get(key(target)) ?? [])].at(-1)
  if (!listener || !source.scene) return false
  listener(source)
  return true
}
