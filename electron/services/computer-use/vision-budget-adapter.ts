// SPDX-License-Identifier: MPL-2.0
import { stripGoogleVertexAnthropicModelPrefix } from '@shared/providers/googleVertex'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import type { RuntimePromptImageDetail } from '@shared/runtime/context/runtimePromptImage'

export interface SidecarTargetSizing {
  readonly max_long_edge: number
  readonly grid_multiple?: number
  readonly detail_hint: RuntimePromptImageDetail
}

export type ComputerUseCoordinateMode =
  | 'normalized_1000'
  | 'sent_image_px'

export interface ComputerUseVisionBudget {
  readonly targetSizing: Readonly<SidecarTargetSizing>
  readonly preferredCoordinateMode: ComputerUseCoordinateMode
}

export interface SnapshotCoordinateAnchor {
  readonly snapshotId: string
  readonly windowId: string
  readonly hasImage: boolean
  readonly sentImageSizePx?: readonly [number, number]
  readonly effectiveCoordinateMode: ComputerUseCoordinateMode
}

export interface CropCoordinateAnchor {
  readonly cropId: string
  readonly snapshotId: string
  readonly windowId: string
  readonly cropBoxNorm1000: readonly [number, number, number, number]
  readonly cropImageSizePx: readonly [number, number]
  readonly effectiveCoordinateMode: ComputerUseCoordinateMode
}

const MAX_TRACKED_SESSIONS = 64
const MAX_SNAPSHOTS_PER_SESSION = 64
const MAX_CROPS_PER_SESSION = 128

const ELEMENT_LINE_BBOX_RE = /^(?<prefix>(?:\+\s+)?@[A-Za-z0-9_]+:\d+\s+\[[^\]]+\]\s+)\[(?<x0>-?\d+(?:\.\d+)?),(?<y0>-?\d+(?:\.\d+)?),(?<x1>-?\d+(?:\.\d+)?),(?<y1>-?\d+(?:\.\d+)?)\]/gmu

function normalizeProvider(provider: string | null | undefined): string {
  return typeof provider === 'string' ? provider.trim().toLowerCase() : ''
}

function normalizeModel(provider: string, rawModel: string | null | undefined): string {
  if (typeof rawModel !== 'string') return ''
  const trimmed = rawModel.trim().toLowerCase()
  if (provider === 'google' && trimmed.startsWith('models/')) {
    return trimmed.slice('models/'.length)
  }
  if (provider === 'google-vertex') {
    if (trimmed.startsWith('google/')) return trimmed.slice('google/'.length)
    return stripGoogleVertexAnthropicModelPrefix(trimmed)
      .replace(/@(?:\d{8}|default)$/u, '')
      .replace(/-\d{4}-\d{2}-\d{2}$/u, '')
      .replace(/-\d{8}$/u, '')
  }
  if (provider === 'openai-codex' && trimmed.startsWith('openai-codex/')) {
    return trimmed.slice('openai-codex/'.length)
  }
  return trimmed.replace(/-\d{4}-\d{2}-\d{2}$/u, '').replace(/-\d{8}$/u, '')
}

function startsWithFamily(model: string, family: string): boolean {
  if (model === family) return true
  const separator = model.at(family.length)
  return model.startsWith(family) && (separator === '-' || separator === '.')
}

/**
 * xAI / Grok vision endpoints only accept `image/png` and `image/jpeg` and reject `image/webp`.
 * When `grok-*` is routed through an OpenAI-compatible custom gateway (`baseUrl !== 'https://api.x.ai'`),
 * host-level gateway image preparation intentionally leaves unknown endpoints untouched, so Computer Use
 * transcodes its own WebP sidecar screenshots to PNG directly while preserving exact pixel dimensions.
 */
export function requiresPngImageSidecar(input: Readonly<{
  provider?: string | null
  model?: string | null
}>): boolean {
  const provider = normalizeProvider(input.provider)
  const model = normalizeModel(provider, input.model)
  return provider === 'xai' || provider === 'grok' || startsWithFamily(model, 'grok')
}

export function resolveComputerUseVisionBudget(input: Readonly<{
  provider?: string | null
  model?: string | null
}>): Readonly<ComputerUseVisionBudget> {
  const provider = normalizeProvider(input.provider)
  const model = normalizeModel(provider, input.model)

  if (provider === 'anthropic' || startsWithFamily(model, 'claude')) {
    return Object.freeze({
      targetSizing: Object.freeze({
        max_long_edge: 1_568,
        grid_multiple: 28,
        detail_hint: 'auto' as const,
      }),
      preferredCoordinateMode: 'sent_image_px' as const,
    })
  }

  if (provider === 'google' || provider === 'google-vertex' || startsWithFamily(model, 'gemini')) {
    return Object.freeze({
      targetSizing: Object.freeze({
        max_long_edge: 1_920,
        detail_hint: 'original' as const,
      }),
      preferredCoordinateMode: 'normalized_1000' as const,
    })
  }

  if (provider === 'openai-codex') {
    return Object.freeze({
      targetSizing: Object.freeze({
        max_long_edge: 1_600,
        grid_multiple: 32,
        detail_hint: 'auto' as const,
      }),
      preferredCoordinateMode: 'normalized_1000' as const,
    })
  }

  if (provider === 'openai' || startsWithFamily(model, 'gpt')) {
    if (/^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/iu.test(model)) {
      return Object.freeze({
        targetSizing: Object.freeze({
          max_long_edge: 2_048,
          grid_multiple: 32,
          detail_hint: 'original' as const,
        }),
        preferredCoordinateMode: 'normalized_1000' as const,
      })
    }
    return Object.freeze({
      targetSizing: Object.freeze({
        max_long_edge: 1_600,
        grid_multiple: 32,
        detail_hint: 'high' as const,
      }),
      preferredCoordinateMode: 'normalized_1000' as const,
    })
  }

  if (provider === 'zhipuai' || startsWithFamily(model, 'glm')) {
    return Object.freeze({
      targetSizing: Object.freeze({
        max_long_edge: 1_344,
        grid_multiple: 28,
        detail_hint: 'high' as const,
      }),
      preferredCoordinateMode: 'normalized_1000' as const,
    })
  }

  return Object.freeze({
    targetSizing: Object.freeze({
      max_long_edge: 1_280,
      detail_hint: 'high' as const,
    }),
    preferredCoordinateMode: 'normalized_1000' as const,
  })
}

function isPositiveDimensionPair(
  size: readonly [number, number] | undefined,
): size is readonly [number, number] {
  return Boolean(
    size
    && Number.isSafeInteger(size[0])
    && size[0] > 0
    && Number.isSafeInteger(size[1])
    && size[1] > 0,
  )
}

export function createSnapshotCoordinateAnchor(input: Readonly<{
  snapshotId: string
  windowId: string
  hasImage: boolean
  sentImageSizePx?: readonly [number, number]
  preferredCoordinateMode: ComputerUseCoordinateMode
}>): Readonly<SnapshotCoordinateAnchor> {
  const validSize = input.hasImage && isPositiveDimensionPair(input.sentImageSizePx)
    ? Object.freeze([input.sentImageSizePx[0], input.sentImageSizePx[1]] as const)
    : undefined
  // Pure-text snapshots (hasImage === false) always remain in [0, 1000] space so
  // pixel-coordinate models never divide by missing screenshot dimensions.
  const effectiveCoordinateMode: ComputerUseCoordinateMode = (
    input.hasImage
    && validSize !== undefined
    && input.preferredCoordinateMode === 'sent_image_px'
  )
    ? 'sent_image_px'
    : 'normalized_1000'

  return Object.freeze({
    snapshotId: input.snapshotId,
    windowId: input.windowId,
    hasImage: input.hasImage,
    ...(validSize === undefined ? {} : { sentImageSizePx: validSize }),
    effectiveCoordinateMode,
  })
}

export function createCropCoordinateAnchor(input: Readonly<{
  cropId: string
  snapshotId: string
  windowId: string
  cropBoxNorm1000: readonly [number, number, number, number]
  cropImageSizePx: readonly [number, number]
  preferredCoordinateMode: ComputerUseCoordinateMode
}>): Readonly<CropCoordinateAnchor> {
  if (!isPositiveDimensionPair(input.cropImageSizePx)) {
    throw new RangeError('cropImageSizePx must contain two positive safe integers.')
  }
  const effectiveCoordinateMode: ComputerUseCoordinateMode = input.preferredCoordinateMode === 'sent_image_px'
    ? 'sent_image_px'
    : 'normalized_1000'
  return Object.freeze({
    cropId: input.cropId,
    snapshotId: input.snapshotId,
    windowId: input.windowId,
    cropBoxNorm1000: Object.freeze([
      input.cropBoxNorm1000[0],
      input.cropBoxNorm1000[1],
      input.cropBoxNorm1000[2],
      input.cropBoxNorm1000[3],
    ] as const),
    cropImageSizePx: Object.freeze([input.cropImageSizePx[0], input.cropImageSizePx[1]] as const),
    effectiveCoordinateMode,
  })
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function projectNormalizedBoxForModel(
  boxNorm1000: readonly [number, number, number, number],
  anchor: Pick<SnapshotCoordinateAnchor, 'effectiveCoordinateMode' | 'sentImageSizePx'>,
): readonly [number, number, number, number] {
  if (
    anchor.effectiveCoordinateMode === 'sent_image_px'
    && isPositiveDimensionPair(anchor.sentImageSizePx)
  ) {
    const [width, height] = anchor.sentImageSizePx
    return Object.freeze([
      clamp(Math.round((boxNorm1000[0] / 1_000) * width), 0, width),
      clamp(Math.round((boxNorm1000[1] / 1_000) * height), 0, height),
      clamp(Math.round((boxNorm1000[2] / 1_000) * width), 0, width),
      clamp(Math.round((boxNorm1000[3] / 1_000) * height), 0, height),
    ] as const)
  }
  return Object.freeze([
    clamp(Math.round(boxNorm1000[0] * 10) / 10, 0, 1_000),
    clamp(Math.round(boxNorm1000[1] * 10) / 10, 0, 1_000),
    clamp(Math.round(boxNorm1000[2] * 10) / 10, 0, 1_000),
    clamp(Math.round(boxNorm1000[3] * 10) / 10, 0, 1_000),
  ] as const)
}

export function rewriteObservationBodyCoordinatesForModel(
  textBody: string,
  anchor: Pick<SnapshotCoordinateAnchor, 'effectiveCoordinateMode' | 'sentImageSizePx'>,
): string {
  if (
    anchor.effectiveCoordinateMode !== 'sent_image_px'
    || !isPositiveDimensionPair(anchor.sentImageSizePx)
  ) {
    return textBody
  }
  return textBody.replace(
    ELEMENT_LINE_BBOX_RE,
    (_full, prefix: string, x0: string, y0: string, x1: string, y1: string) => {
      const projected = projectNormalizedBoxForModel(
        [Number(x0), Number(y0), Number(x1), Number(y1)],
        anchor,
      )
      return `${prefix}[${projected[0]},${projected[1]},${projected[2]},${projected[3]}]`
    },
  )
}

function assertFiniteCoordinate(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number.`)
  }
  return value
}

export function toSidecarNormalizedPoint(
  point: readonly [number, number],
  anchor: Readonly<SnapshotCoordinateAnchor | CropCoordinateAnchor>,
): readonly [number, number] {
  const x = assertFiniteCoordinate(point[0], 'point[0]')
  const y = assertFiniteCoordinate(point[1], 'point[1]')

  if (anchor.effectiveCoordinateMode === 'sent_image_px') {
    const dimensions = 'cropId' in anchor
      ? anchor.cropImageSizePx
      : anchor.sentImageSizePx
    if (!isPositiveDimensionPair(dimensions)) {
      throw new RangeError('Pixel-coordinate conversion requires valid image dimensions.')
    }
    const [width, height] = dimensions
    if (x < 0 || x > width || y < 0 || y > height) {
      throw new RangeError(
        `Pixel coordinate [${x}, ${y}] is outside sent image bounds [0..${width}, 0..${height}].`,
      )
    }
    return Object.freeze([
      clamp(Math.round((x / width) * 10_000) / 10, 0, 1_000),
      clamp(Math.round((y / height) * 10_000) / 10, 0, 1_000),
    ] as const)
  }

  if (x < 0 || x > 1_000 || y < 0 || y > 1_000) {
    throw new RangeError(`Normalized coordinate [${x}, ${y}] must lie within [0, 1000].`)
  }
  return Object.freeze([x, y] as const)
}

export function toSidecarNormalizedRegion(
  region: readonly [number, number, number, number],
  anchor: Readonly<SnapshotCoordinateAnchor>,
): readonly [number, number, number, number] {
  const start = toSidecarNormalizedPoint([region[0], region[1]], anchor)
  const end = toSidecarNormalizedPoint([region[2], region[3]], anchor)
  if (end[0] <= start[0] || end[1] <= start[1]) {
    throw new RangeError('Region [x0, y0, x1, y1] must have x1 > x0 and y1 > y0.')
  }
  return Object.freeze([start[0], start[1], end[0], end[1]] as const)
}

interface SessionAnchorScope {
  readonly snapshots: BoundedLruMap<string, Readonly<SnapshotCoordinateAnchor>>
  readonly crops: BoundedLruMap<string, Readonly<CropCoordinateAnchor>>
  latestSnapshotId?: string
  latestVisualSnapshotId?: string
}

export class ComputerUseCoordinateAnchorStore {
  readonly #sessions = new BoundedLruMap<string, SessionAnchorScope>(MAX_TRACKED_SESSIONS)

  #ensureSession(sessionId: string): SessionAnchorScope {
    let scope = this.#sessions.get(sessionId)
    if (!scope) {
      scope = {
        snapshots: new BoundedLruMap(MAX_SNAPSHOTS_PER_SESSION),
        crops: new BoundedLruMap(MAX_CROPS_PER_SESSION),
      }
      this.#sessions.set(sessionId, scope)
    }
    return scope
  }

  recordSnapshot(sessionId: string, anchor: Readonly<SnapshotCoordinateAnchor>): void {
    const scope = this.#ensureSession(sessionId)
    scope.snapshots.set(anchor.snapshotId, anchor)
    scope.latestSnapshotId = anchor.snapshotId
    if (anchor.hasImage) {
      scope.latestVisualSnapshotId = anchor.snapshotId
    }
  }

  recordCrop(sessionId: string, anchor: Readonly<CropCoordinateAnchor>): void {
    const scope = this.#ensureSession(sessionId)
    scope.crops.set(anchor.cropId, anchor)
  }

  getSnapshot(
    sessionId: string,
    snapshotId?: string,
    options?: Readonly<{ preferVisual?: boolean; windowId?: string }>,
  ): Readonly<SnapshotCoordinateAnchor> | undefined {
    const scope = this.#sessions.get(sessionId)
    if (!scope) return undefined
    if (snapshotId) return scope.snapshots.get(snapshotId)
    const latest = scope.latestSnapshotId ? scope.snapshots.get(scope.latestSnapshotId) : undefined
    if (options?.preferVisual && scope.latestVisualSnapshotId) {
      const visual = scope.snapshots.get(scope.latestVisualSnapshotId)
      if (
        visual
        && (!options.windowId || visual.windowId === options.windowId)
        && (!latest || visual.windowId === latest.windowId)
      ) {
        return visual
      }
    }
    if (latest && (!options?.windowId || latest.windowId === options.windowId)) {
      return latest
    }
    return latest
  }

  getCrop(sessionId: string, cropId: string): Readonly<CropCoordinateAnchor> | undefined {
    return this.#sessions.get(sessionId)?.crops.get(cropId)
  }

  clearSession(sessionId: string): void {
    this.#sessions.delete(sessionId)
  }

  clearAll(): void {
    this.#sessions.clear()
  }
}
