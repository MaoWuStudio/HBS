// SPDX-License-Identifier: MPL-2.0
// Chat never loads the secretary or opens its data store to publish a turn.
type Listener = (sessionId: string, turnId: string) => void
let listener: Listener | undefined

export function bindDiscoveryTurn(next?: Listener) {
  listener = next
}

/** Pin the grant generation at admission. A newly enabled source cannot see an earlier turn. */
export function captureDiscoveryTurn() {
  const captured = listener
  if (captured) return (sessionId: string, turnId: string) => {
    if (captured !== listener) return
    try { captured(sessionId, turnId) }
    catch { console.warn('[Secretary] Could not register completed Chat turn') }
  }
}
