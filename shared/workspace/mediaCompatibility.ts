// SPDX-License-Identifier: MPL-2.0
import { resolveMediaPlaybackSupport, type MediaPlaybackSupportLevel } from '../assets/mediaPlaybackSupport'
import { buildCompatibleMediaTranscodePlan } from './mediaTranscode'
import type {
  WorkspaceFileOpenKind,
  WorkspaceMediaCompatibilityAction,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaTranscodePlan,
} from './workspaceFiles'

export type MediaCompatibilityAction = WorkspaceMediaCompatibilityAction

export interface MediaCompatibilityDecision {
  supportLevel: MediaPlaybackSupportLevel
  formatLabel: string
  recommendedAction: WorkspaceMediaCompatibilityAction
  shouldCreateCompatibleCopy: boolean
  reason: string
  transcodePlan: WorkspaceMediaTranscodePlan | null
}

export function decideMediaCompatibility(input: {
  openKind: Extract<WorkspaceFileOpenKind, 'audio' | 'video'>
  extension?: string | null
  mimeType: string
  diagnostics?: WorkspaceMediaDiagnostics | null
  inlinePlaybackFailed?: boolean
}): MediaCompatibilityDecision {
  const support = resolveMediaPlaybackSupport({
    openKind: input.openKind,
    extension: input.extension ?? '',
    mimeType: input.mimeType,
  })
  const transcodePlan = input.diagnostics?.transcodePlan ?? buildCompatibleMediaTranscodePlan(input.openKind)
  const hasInlineFailure = input.inlinePlaybackFailed === true

  if (support.level === 'native') {
    if (hasInlineFailure && input.diagnostics?.ffmpegAvailable && transcodePlan) {
      return {
        supportLevel: support.level,
        formatLabel: support.formatLabel,
        recommendedAction: 'create-compatible-copy',
        shouldCreateCompatibleCopy: true,
        reason: `${support.formatLabel} is normally previewable, but playback failed in the workbench. A ${transcodePlan.label} copy may work.`,
        transcodePlan,
      }
    }

    return {
      supportLevel: support.level,
      formatLabel: support.formatLabel,
      recommendedAction: 'keep-original',
      shouldCreateCompatibleCopy: false,
      reason: `${support.formatLabel} can be previewed natively in the workbench.`,
      transcodePlan,
    }
  }

  if (support.level === 'system') {
    if (input.diagnostics?.ffmpegAvailable && transcodePlan) {
      return {
        supportLevel: support.level,
        formatLabel: support.formatLabel,
        recommendedAction: 'create-compatible-copy',
        shouldCreateCompatibleCopy: true,
        reason: `${support.formatLabel} usually needs a system player in the workbench, so generating ${transcodePlan.label} is recommended.`,
        transcodePlan,
      }
    }

    return {
      supportLevel: support.level,
      formatLabel: support.formatLabel,
      recommendedAction: 'open-in-system',
      shouldCreateCompatibleCopy: false,
      reason: `${support.formatLabel} usually needs a system player and ffmpeg is not available for generating a compatible copy.`,
      transcodePlan,
    }
  }

  if (hasInlineFailure && input.diagnostics?.ffmpegAvailable && transcodePlan) {
    return {
      supportLevel: support.level,
      formatLabel: support.formatLabel,
      recommendedAction: 'create-compatible-copy',
      shouldCreateCompatibleCopy: true,
      reason: `${support.formatLabel} has limited inline compatibility and playback failed. A ${transcodePlan.label} copy may work.`,
      transcodePlan,
    }
  }

  return {
    supportLevel: support.level,
    formatLabel: support.formatLabel,
    recommendedAction: 'keep-original',
    shouldCreateCompatibleCopy: false,
    reason: `${support.formatLabel} can usually preview in the workbench, but compatibility may vary by codec/container.`,
    transcodePlan,
  }
}
