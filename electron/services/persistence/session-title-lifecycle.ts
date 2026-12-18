// SPDX-License-Identifier: MPL-2.0

type MainSessionTitleUserEditObserver = (sessionId: string) => void

const userEditedSessionIds = new Set<string>()
const observers = new Set<MainSessionTitleUserEditObserver>()

function normalizeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 512 && !normalized.includes('\0')
    ? normalized
    : undefined
}

/** Records an explicit user rename so automatic title generation will not overwrite it. */
export function recordMainSessionTitleUserEdit(sessionIdInput: unknown): void {
  const sessionId = normalizeSessionId(sessionIdInput)
  if (!sessionId) return
  userEditedSessionIds.add(sessionId)
  for (const observer of [...observers]) {
    observer(sessionId)
  }
}

export function hasMainSessionTitleUserEdit(sessionIdInput: unknown): boolean {
  const sessionId = normalizeSessionId(sessionIdInput)
  return sessionId ? userEditedSessionIds.has(sessionId) : false
}

export function clearMainSessionTitleUserEdit(sessionIdInput: unknown): void {
  const sessionId = normalizeSessionId(sessionIdInput)
  if (!sessionId) return
  userEditedSessionIds.delete(sessionId)
}

export function registerMainSessionTitleUserEditObserver(
  observer: MainSessionTitleUserEditObserver,
): () => void {
  observers.add(observer)
  return () => observers.delete(observer)
}

export function resetMainSessionTitleUserEditsForTests(): void {
  userEditedSessionIds.clear()
  observers.clear()
}
