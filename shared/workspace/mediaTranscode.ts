// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileOpenKind, WorkspaceMediaTranscodePlan } from './workspaceFiles'

export function buildCompatibleMediaTranscodePlan(
  openKind: WorkspaceFileOpenKind,
): WorkspaceMediaTranscodePlan | null {
  if (openKind === 'video') {
    return {
      label: 'Compatible MP4',
      extension: '.mp4',
      description: 'H.264 video + AAC audio',
      videoCodec: 'H.264',
      audioCodec: 'AAC',
    }
  }

  if (openKind === 'audio') {
    return {
      label: 'Compatible MP3',
      extension: '.mp3',
      description: 'MP3 audio',
      audioCodec: 'MP3',
    }
  }

  return null
}
