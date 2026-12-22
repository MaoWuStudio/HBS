// SPDX-License-Identifier: MPL-2.0
export type LivePerceptionActorKind = 'chat' | 'secretary' | 'plugin'
export interface LivePerceptionOwnerIdentity {
  readonly sessionId: string
  readonly rootSessionId: string
  readonly actorKind: LivePerceptionActorKind
  readonly actorLabel: string
  readonly pluginId?: string
  readonly appId?: string
  readonly workspacePath?: string | null
}
