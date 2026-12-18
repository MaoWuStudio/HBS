// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'
import { CHAT, MemoryLibrary } from './memory-library'
import { selectMemory } from './memory-selection'

/** Project only on the main model request. No personal collection is written
 * into the profile, user message, project files or retry context. */
export function conversationMemory(db: Database.Database): (() => readonly HarnessExternalContext[]) | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_grants'").get()) return
  const library = new MemoryLibrary(db)
  if (!library.grants(CHAT).length) return
  return () => {
    const { text } = selectMemory(library.read(CHAT,'shared'),3000)
    return text ? [{ id:'personal-memory', label:'个人记忆', content:[{ type:'text', text }] }] : []
  }
}
