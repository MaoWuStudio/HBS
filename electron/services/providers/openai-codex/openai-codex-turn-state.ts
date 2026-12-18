// SPDX-License-Identifier: MPL-2.0
/** The first routing token belongs to one logical turn and credential route. */
export class CodexTurnStates {
  private readonly turns = new Map<string, { route: string; value?: string }>()

  bind(sessionId: string, turnId: string, route: string) {
    const key = JSON.stringify([sessionId, turnId])
    const existing = this.turns.get(key)
    if (existing?.route === route) return existing
    const state: { route: string; value?: string } = { route }
    this.turns.set(key, state)
    return state
  }

  clear() {
    this.turns.clear()
  }

  release(sessionId: string, turnId: string) {
    this.turns.delete(JSON.stringify([sessionId, turnId]))
  }
}
