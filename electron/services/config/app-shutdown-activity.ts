// SPDX-License-Identifier: MPL-2.0
/**
 * Main-only projection. Owners register a synchronous view of live work when
 * loaded. Reading it never instantiates a service, opens a database, or relies
 * on which sessions happen to be visible in a Renderer.
 */
interface ActivitySink {
  operation(operation: object, sessionId?: string): void
  session(sessionId: string, lease: object): void
  command(taskId: string, sessionId: string | undefined, background: boolean): void
  approval(requestId: string, sessionId?: string): void
}
type ReadActivity = (sink: ActivitySink) => void
const readers = new Set<ReadActivity>()
let committed = false

/** Only called once Main has accepted the final checkpoint and is tearing down. */
export function commitAppShutdown(): void { committed = true }
export function isAppShutdownCommitted(): boolean { return committed }

export function registerAppShutdownActivity(read: ReadActivity): () => void {
  readers.add(read)
  return () => { readers.delete(read) }
}

// An execution can replace another in the same session without changing the
// visible count. Do not use message text, paths or just the session ID as proof.
const tokens = new WeakMap<object, string>()
let sequence = 0
function key(owner: object): string {
  const known = tokens.get(owner)
  if (known) return known
  const token = 'work:' + ++sequence
  tokens.set(owner, token)
  return token
}

export function readAppShutdownActivity(): { readonly ids: readonly string[]; readonly approvals: number } {
  const ids = new Set<string>()
  const sessions = new Map<string, string>()
  const owners = new Set<string>()
  const commands = new Map<string, string | undefined>()
  const approvals = new Map<string, string | undefined>()
  const sink: ActivitySink = {
    operation(owner, sessionId) {
      ids.add(key(owner))
      if (sessionId) owners.add(sessionId)
    },
    session(sessionId, lease) { sessions.set(sessionId, key(lease)) },
    command(taskId, sessionId, background) {
      // Independently running commands remain visible after the turn ends.
      if (background || !commands.has(taskId)) commands.set(taskId, background ? undefined : sessionId)
    },
    approval(requestId, sessionId) { approvals.set(requestId, sessionId) },
  }
  // A failed read is not an idle host. Propagate it to the decision owner.
  for (const read of readers) read(sink)
  for (const [sessionId, id] of sessions) {
    // Child agents and extension turns also lease their own chat session.
    if (!owners.has(sessionId)) ids.add(id)
    owners.add(sessionId)
  }
  for (const [id, sessionId] of commands) {
    if (!sessionId || !owners.has(sessionId)) ids.add('command:' + id)
  }
  const waiting = new Set<string>()
  for (const [requestId, sessionId] of approvals) {
    if (sessionId && owners.has(sessionId)) waiting.add('session:' + sessionId)
    else {
      waiting.add('approval:' + requestId)
      ids.add('approval:' + requestId)
    }
  }
  return { ids: [...ids].sort(), approvals: waiting.size }
}
