// SPDX-License-Identifier: MPL-2.0
import type { InstructionPredictionFallbackModel } from '../agents/instructionPrediction'

export interface DictationReviewRequest {
  readonly requestId: string
  readonly recordingId: string
  readonly phase: 'stable' | 'final'
  readonly text: string
  readonly revisions?: readonly string[]
  readonly sessionId?: string | null
  readonly workspacePath?: string | null
  readonly fallbackModel?: InstructionPredictionFallbackModel | null
}

export interface DictationReviewResult {
  readonly status: 'original' | 'reviewed' | 'unavailable' | 'cancelled'
  readonly text: string
  readonly reason?: string
}
