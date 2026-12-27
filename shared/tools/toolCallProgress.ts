// SPDX-License-Identifier: MPL-2.0
import { readWorkspaceSearchProgress, type WorkspaceSearchProgress } from '../workspace/workspaceSearchProgress'

export type ImageGenerationProgressPhase = 'generating' | 'partial_image' | 'saving'

export interface ImageGenerationToolProgress {
  readonly kind: 'image_generation'
  readonly phase: ImageGenerationProgressPhase
  readonly partialImageIndex?: number | undefined
  readonly totalPartialImages?: number | undefined
  /**
   * Ephemeral live preview frame (`data:image/(png|jpeg|webp);base64,...`).
   * Stripped before serializing `displayJson` so persistent/message display
   * metadata stays compact while the live renderer preview store updates in place.
   */
  readonly previewDataUrl?: string | undefined
}

const IMAGE_GENERATION_PHASES: ReadonlySet<string> = new Set<ImageGenerationProgressPhase>([
  'generating',
  'partial_image',
  'saving',
])
const MAX_PREVIEW_DATA_URL_LENGTH = 1_048_576
const PREVIEW_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u

export function stripImageGenerationPreviewDataUrl(
  progress: ImageGenerationToolProgress,
): Omit<ImageGenerationToolProgress, 'previewDataUrl'> {
  return {
    kind: 'image_generation',
    phase: progress.phase,
    ...(progress.partialImageIndex !== undefined ? { partialImageIndex: progress.partialImageIndex } : {}),
    ...(progress.totalPartialImages !== undefined ? { totalPartialImages: progress.totalPartialImages } : {}),
  }
}

export function readImageGenerationToolProgress(value: unknown): ImageGenerationToolProgress | undefined {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
    || !('kind' in value)
    || value.kind !== 'image_generation'
    || !('phase' in value)
    || typeof value.phase !== 'string'
    || !IMAGE_GENERATION_PHASES.has(value.phase)
  ) {
    return undefined
  }
  const record = value as Record<string, unknown>
  let partialImageIndex: number | undefined
  if (record.partialImageIndex !== undefined) {
    if (!Number.isSafeInteger(record.partialImageIndex) || Number(record.partialImageIndex) < 0 || Number(record.partialImageIndex) > 10) {
      return undefined
    }
    partialImageIndex = Number(record.partialImageIndex)
  }
  let totalPartialImages: number | undefined
  if (record.totalPartialImages !== undefined) {
    if (!Number.isSafeInteger(record.totalPartialImages) || Number(record.totalPartialImages) < 1 || Number(record.totalPartialImages) > 10) {
      return undefined
    }
    totalPartialImages = Number(record.totalPartialImages)
  }
  let previewDataUrl: string | undefined
  if (record.previewDataUrl !== undefined) {
    if (
      typeof record.previewDataUrl !== 'string'
      || record.previewDataUrl.length > MAX_PREVIEW_DATA_URL_LENGTH
      || !PREVIEW_DATA_URL_PATTERN.test(record.previewDataUrl)
    ) {
      return undefined
    }
    previewDataUrl = record.previewDataUrl
  }
  return {
    kind: 'image_generation',
    phase: record.phase as ImageGenerationProgressPhase,
    ...(partialImageIndex !== undefined ? { partialImageIndex } : {}),
    ...(totalPartialImages !== undefined ? { totalPartialImages } : {}),
    ...(previewDataUrl !== undefined ? { previewDataUrl } : {}),
  }
}

export interface VideoGenerationToolProgress {
  readonly kind: 'video_generation' | 'model3d_generation' | 'audio_generation'
  readonly phase: 'preparing' | 'queued' | 'generating' | 'receiving' | 'saving'
  readonly percent?: number | undefined
}

export function readVideoGenerationToolProgress(value: unknown): VideoGenerationToolProgress | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { kind, phase, percent } = value as Record<string, unknown>
  if ((kind !== 'video_generation' && kind !== 'model3d_generation' && kind !== 'audio_generation') || (phase !== 'preparing' && phase !== 'queued' && phase !== 'generating'
    && phase !== 'receiving' && phase !== 'saving')) return undefined
  return { kind, phase, ...(typeof percent === 'number' && percent >= 0 && percent <= 100 ? { percent } : {}) }
}

/** Live display observation, scoped to a tool call already admitted to the timeline. */
export type ToolCallProgress =
  | WorkspaceSearchProgress
  | ImageGenerationToolProgress
  | VideoGenerationToolProgress
  | Readonly<{
      kind: 'codex_mcp'
      message: string
    }>

export function readToolCallProgress(value: unknown): ToolCallProgress | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
    && 'kind' in value && value.kind === 'codex_mcp') {
    return 'message' in value && typeof value.message === 'string' && value.message.trim()
      ? { kind: 'codex_mcp', message: value.message }
      : undefined
  }
  const imageProgress = readImageGenerationToolProgress(value)
  if (imageProgress) return imageProgress
  return readVideoGenerationToolProgress(value) ?? readWorkspaceSearchProgress(value)
}
