// SPDX-License-Identifier: MPL-2.0
/** Only operator-facing messages may be forwarded to the model. Never include raw transport errors. */
export class VideoGenerationError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

// A desktop stop is distinct from shutdown, lease revocation or transport abort.
const active = new Map<string, { sessionId: string; cancelled: boolean }>()
export function markVideoStopRequested(sessionId: string) {
  for (const task of active.values()) if (task.sessionId === sessionId) task.cancelled = true
}

export function videoJobActive(id: string) { return active.has(id) }

export function claimVideoJob(id: string, sessionId: string) {
  if (active.has(id)) throw new Error('video_task_active')
  const owner = { sessionId, cancelled: false }
  active.set(id, owner)
  return { cancelled: () => owner.cancelled, release: () => active.delete(id) }
}

/** Runtime-only hooks. Never persist request bodies, signed download links or credentials. */
export interface VideoLifecycle {
  readonly resume?: { id: string; identity: string; acceptedAt?: number | undefined } | undefined
  cancelRequested?(): boolean
  prepared?(generation: import('@shared/contracts/generationParameters').GenerationRecord | undefined): void
  authorizeSubmission?(endpoint: string, credentialId: string): Promise<void | (() => void)>
  submitting(identity: string): void
  accepted(id: string, identity: string): void
  metered?(usage: NonNullable<import('./video-request').VideoResponse['usage']>): void
  progress(phase: 'queued' | 'generating' | 'receiving', percent?: number): void
  settled(state: 'cancelled' | 'failed' | 'expired'): void
}
