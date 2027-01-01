// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { hexColorToRgbTuple, type ResolvedControlOverlayConfig } from '@shared/computer-use/controlOverlayTheme'
import type { RuntimePromptImageDetail } from '@shared/runtime/context/runtimePromptImage'
import type { DesktopLiveAccess } from '../voice/desktop-live-access'
import { isRecord, SNAPSHOT_ELEMENT_REF_NO_AT_PATTERN } from './computer-use-utils'
import { ComputerUseServiceError } from './desktop-execution'
import {
  type ComputerUseCoordinateAnchorStore,
  type ComputerUseVisionBudget,
  toSidecarNormalizedPoint,
  toSidecarNormalizedRegion,
} from './vision-budget-adapter'

const MAX_DESKTOP_READ_WAIT_MS = 5_000
export const ELEMENT_REF_RE = /^@(?:(?<snapshot>[^\s:]+):)?(?<seq>\d+)$/u

export function canonicalizeWindowId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const body = trimmed.replace(/^hwnd:/iu, '').trim()
  if (/^0x[0-9a-f]+$/iu.test(body)) {
    try {
      const parsed = BigInt(body)
      if (parsed > 0n) {
        return `hwnd:0x${parsed.toString(16)}`
      }
    } catch {
      // Fall through to lowercase string normalization.
    }
  } else if (/^[0-9]+$/u.test(body)) {
    try {
      const parsed = BigInt(body)
      if (parsed > 0n) {
        return `hwnd:0x${parsed.toString(16)}`
      }
    } catch {
      // Fall through to lowercase string normalization.
    }
  }
  return trimmed.toLowerCase()
}

export function normalizeElementRef(ref: string): string {
  const trimmed = ref.trim()
  return SNAPSHOT_ELEMENT_REF_NO_AT_PATTERN.test(trimmed) ? `@${trimmed}` : trimmed
}

export function normalizeDesktopArguments(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (record.lines !== undefined) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Independent commands require a single authorized window and frame.', true, false)
  }
  // Never replay a retired visual rule as a plain action, including inside a batch.
  if (record.repeat_visual !== undefined || isRecord(record.post_wait) && record.post_wait.visual !== undefined) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Unsupported visual action or wait condition. Check the current act arguments.', true, false)
  }
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === '_foreground_only') continue
    if (key === 'approved_host_window_id' || key === 'control_epoch' || key === '_recording' || key === 'allow_protected_host_window' || key === '_overlay' || key === '_target_sizing') continue
    if (value === null || value === undefined) {
      continue
    }
    if ((key === 'batch' || key === 'annotations') && Array.isArray(value)) {
      normalized[key] = value.map(item => (isRecord(item) ? normalizeDesktopArguments(item) : item))
      continue
    }
    normalized[key] = typeof value === 'string' && (key === 'target_ref' || key === 'to_ref' || key === 'root_ref' || key === 'post_observe_ref')
      ? normalizeElementRef(value)
      : value
  }
  return normalized
}

// Only passive reads use the host timer. Native act.wait_ms still waits for a target.
export function prepareDesktopReadWait(tool: ComputerUseToolName, args: Record<string, unknown>): number {
  if ((tool !== 'observe' && tool !== 'window_manage') || args.wait_ms === undefined) return 0
  const ms = args.wait_ms
  delete args.wait_ms
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > MAX_DESKTOP_READ_WAIT_MS) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', `Read wait_ms must be an integer from 0 to ${MAX_DESKTOP_READ_WAIT_MS}.`, true, false)
  }
  if (tool === 'window_manage') {
    const id = canonicalizeWindowId(args.window_id)
    const filtered = args.query !== undefined || args.cursor !== undefined || args.limit !== undefined
    if (args.op !== 'list' || (ms > 0 && (!id || filtered))) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Use wait_ms with list and a single window_id, without list filters or pagination.', true, false)
    }
    if (ms > 0) args.query = id
  }
  return ms
}

export function takePostWait(args: Record<string, unknown>) {
  const wait = args.post_wait
  if (wait === undefined) return
  delete args.post_wait
  if (process.platform !== 'win32' || !isRecord(wait) || typeof args.window_id !== 'string'
    || !args.window_id.startsWith('hwnd:') || args.action === 'annotate' || args.action === 'clear_annotations'
    || args.scroll_mode || args.post_observe_ref || !Number.isInteger(wait.ms) || Number(wait.ms) <= 0
    || (wait.until !== 'stable' && wait.until !== 'appears' && wait.until !== 'disappears')
    || (wait.until === 'stable' ? wait.query !== undefined : typeof wait.query !== 'string' || !wait.query.trim())) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'post_wait requires a window and ms. Use query for appears/disappears. For stable, omit query.', true, false)
  }
  return { until: wait.until, query: wait.query, ms: prepareDesktopReadWait('observe', { wait_ms: wait.ms }) }
}

export function checkUniquePoints(args: Record<string, unknown>) {
  if (args.unique_points === undefined) return
  const enabled = args.unique_points
  delete args.unique_points
  if (enabled === false) return
  if (enabled !== true || !Array.isArray(args.batch) || !args.batch.length) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'unique_points requires a click batch.', true, false)
  }
  const seen = new Set<string>()
  for (const step of args.batch) {
    if (!isRecord(step) || step.action !== 'click' || !Array.isArray(step.point)
      || step.target_ref || step.target || step.crop_id !== args.crop_id) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Use unique_points for clicks in the same coordinate space.', true, false)
    }
    const key = JSON.stringify(step.point)
    if (seen.has(key)) throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Duplicate click point in unique_points batch. Check the mapping before acting.', true, false)
    seen.add(key)
  }
}

export function parseExpectedWindowFrameKey(frameKey: string, windowId: string): Record<string, unknown> | undefined {
  try {
    const outer: unknown = JSON.parse(frameKey)
    if (!Array.isArray(outer) || outer.length !== 3) return undefined
    const [keyJson, boundsPx, dpi] = outer
    if (typeof keyJson !== 'string' || !Array.isArray(boundsPx) || boundsPx.length !== 4
      || !boundsPx.every(v => typeof v === 'number' && Number.isInteger(v))
      || typeof dpi !== 'number' || !Number.isInteger(dpi) || dpi <= 0) return undefined
    const inner: unknown = JSON.parse(keyJson)
    if (!Array.isArray(inner) || inner.length !== 6) return undefined
    const [wid, pid, exeName, className, title, elevated] = inner
    if (wid !== windowId || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0
      || typeof exeName !== 'string' || typeof className !== 'string' || typeof title !== 'string'
      || typeof elevated !== 'boolean') return undefined
    return { pid, exe_name: exeName, class_name: className, title, elevated, bounds_px: boundsPx, dpi }
  } catch {
    return undefined
  }
}

export function resolveInspectVisualSizing(
  budget: ComputerUseVisionBudget,
  upscaleLongEdge = true,
) {
  const detailHint: RuntimePromptImageDetail = budget.targetSizing.detail_hint === 'auto'
    ? 'auto'
    : (budget.targetSizing.detail_hint === 'low' ? 'high' : budget.targetSizing.detail_hint)
  const maxLongEdge = !upscaleLongEdge || budget.preferredCoordinateMode === 'sent_image_px'
    ? budget.targetSizing.max_long_edge
    : Math.max(budget.targetSizing.max_long_edge, 1_600)
  return {
    detailHint,
    sizing: {
      ...budget.targetSizing,
      max_long_edge: maxLongEdge,
      detail_hint: detailHint,
    },
  }
}

function readCoordinatePair(value: unknown, label: string): readonly [number, number] {
  if (
    !Array.isArray(value)
    || value.length !== 2
    || typeof value[0] !== 'number'
    || typeof value[1] !== 'number'
    || !Number.isFinite(value[0])
    || !Number.isFinite(value[1])
  ) {
    throw new ComputerUseServiceError(
      'ERR_INVALID_ARGS',
      `${label} must be a 2-number [x, y] coordinate array.`,
      true,
    )
  }
  return [value[0], value[1]] as const
}

export function readRegionQuad(value: unknown): readonly [number, number, number, number] {
  if (
    !Array.isArray(value)
    || value.length !== 4
    || value.some(item => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new ComputerUseServiceError(
      'ERR_INVALID_ARGS',
      'region must be a 4-number [x1, y1, x2, y2] coordinate array.',
      true,
    )
  }
  return [
    value[0] as number,
    value[1] as number,
    value[2] as number,
    value[3] as number,
  ] as const
}

export function toSidecarOverlayWire(
  config: ResolvedControlOverlayConfig,
): Record<string, unknown> {
  return {
    enabled: config.enabled,
    lock_input: config.lockInput,
    shield_style: config.shieldStyle,
    primary_rgb: [...hexColorToRgbTuple(config.theme.primaryColor)],
    active_rgb: [...hexColorToRgbTuple(config.theme.activeColor)],
    glow_radius_px: config.theme.glowRadiusPx,
    breathing_period_ms: config.theme.breathingPeriodMs,
    shimmer_period_ms: config.theme.shimmerPeriodMs,
    shimmer_intensity: config.theme.shimmerIntensity,
    veil_rgb: [...hexColorToRgbTuple(config.theme.veilColor)],
    veil_opacity: config.theme.veilOpacity,
    cursor_rgb: [...hexColorToRgbTuple(config.theme.cursorColor)],
  }
}

interface ArgumentContext {
  readonly rootSessionId: string
  readonly budget: ComputerUseVisionBudget
  readonly overlayWire?: Record<string, unknown>
  readonly anchors: Pick<ComputerUseCoordinateAnchorStore, 'getSnapshot' | 'getCrop'>
  readonly live: Pick<DesktopLiveAccess, 'guideSource' | 'hasMonitor'>
}

/** Convert an already normalized request using only the caller's current evidence. */
export function prepareSidecarArguments(
  toolName: ComputerUseToolName,
  args: Readonly<Record<string, unknown>>,
  context: ArgumentContext,
): Record<string, unknown> {
  const { budget, overlayWire } = context
  const normalizedWindowArg = canonicalizeWindowId(args.window_id)

  if (toolName === 'observe') {
    // Older tool calls may carry a preset. Only the host controls capture sizing.
    const { screenshot_resolution: _screenshotResolution, resolution: _resolution, inspect, ...wire } = { ...args }
    if (inspect !== undefined && typeof inspect !== 'boolean') throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'inspect must be a boolean.', true, false)
    if (wire.root_ref && !wire.mode) wire.mode = 'full'
    // inspect 只提高本次整屏观察的精度，下一次恢复日常预算。关闭网格取整以保留
    // 1920×1080 的完整画面，不改变实时共享轨道，也不复用上一张图的像素坐标。
    const sizing = inspect && budget.targetSizing.detail_hint === 'original'
      ? { ...budget.targetSizing, max_long_edge: 1920, grid_multiple: 1 } : budget.targetSizing
    if (inspect) wire.force_vision = true
    return {
      ...wire,
      ...(normalizedWindowArg ? { window_id: normalizedWindowArg } : {}),
      _target_sizing: sizing,
      ...(overlayWire ? { _overlay: overlayWire } : {}),
    }
  }

  if (toolName === 'inspect_visual') return prepareVisualInspection(args, normalizedWindowArg, context)
  if (toolName === 'act') return prepareAction(args, normalizedWindowArg, context)

  if (toolName === 'window_manage') {
    return {
      ...args,
      ...(normalizedWindowArg ? { window_id: normalizedWindowArg } : {}),
      ...(overlayWire ? { _overlay: overlayWire } : {}),
    }
  }

  return { ...args }
}

function prepareVisualInspection(
  args: Readonly<Record<string, unknown>>,
  normalizedWindowArg: string,
  { anchors, rootSessionId, budget }: ArgumentContext,
): Record<string, unknown> {
  if (args.camera !== undefined) return { ...args }
  if (args.action === 'record_stop' || args.action === 'record_checkpoint') {
    return { ...args, ...(normalizedWindowArg ? { window_id: normalizedWindowArg } : {}) }
  }
  if (args.action && args.action !== 'crop' && normalizedWindowArg && !args.snapshot_id && !args.target_ref && !args.region) {
    return { ...args, window_id: normalizedWindowArg }
  }
  const snapshotId = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
    ? args.snapshot_id.trim()
    : undefined
  const windowId = normalizedWindowArg || undefined
  const preferVisual = budget.preferredCoordinateMode === 'sent_image_px'
  const snapshotAnchor = anchors.getSnapshot(rootSessionId, snapshotId, {
    preferVisual,
    windowId,
  })
  let normalizedRegion: readonly [number, number, number, number] | undefined
  if (args.region !== undefined) {
    const rawQuad = readRegionQuad(args.region)
    if (!snapshotAnchor && preferVisual) {
      throw new ComputerUseServiceError(
        'ERR_INVALID_ARGS',
        snapshotId
          ? `Unknown or expired snapshot_id "${snapshotId}"; call observe with a screenshot first.`
          : 'Pixel-coordinate region requires an active screenshot anchor; call observe first.',
        true,
      )
    }
    try {
      normalizedRegion = snapshotAnchor
        ? toSidecarNormalizedRegion(rawQuad, snapshotAnchor)
        : rawQuad
    } catch (error) {
      throw new ComputerUseServiceError(
        'ERR_INVALID_ARGS',
        error instanceof Error ? error.message : String(error),
        true,
      )
    }
  }
  const { sizing } = resolveInspectVisualSizing(budget)
  return {
    ...args,
    ...(windowId ? { window_id: windowId } : {}),
    ...(!snapshotId && snapshotAnchor ? { snapshot_id: snapshotAnchor.snapshotId } : {}),
    ...(normalizedRegion ? { region: [...normalizedRegion] } : {}),
    _target_sizing: sizing,
  }
}

function prepareAction(
  args: Readonly<Record<string, unknown>>,
  normalizedWindowArg: string,
  { anchors, rootSessionId, live, budget, overlayWire }: ArgumentContext,
): Record<string, unknown> {
  for (const step of [args, ...Array.isArray(args.batch) ? args.batch : []]) {
    if (!isRecord(step)) continue
    const { hold_ms: hold, relative_delta: delta } = step
    if (hold !== undefined && (typeof hold !== 'number' || !Number.isInteger(hold) || hold < 0 || hold > 5000)) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'hold_ms 应为 0 到 5000 的整数。', true, false)
    }
    if ((step.action === 'move_relative' || delta !== undefined)
      && (step.action !== 'move_relative' || !Array.isArray(delta) || delta.length !== 2
        || delta.some(n => !Number.isInteger(n) || Math.abs(n) > 32767) || delta.every(n => n === 0))) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'relative_delta 应为两个不同时为零的有符号整数。', true, false)
    }
  }
  const snapshotId = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
    ? args.snapshot_id.trim()
    : undefined
  const windowId = normalizedWindowArg || undefined
  const topCropId = typeof args.crop_id === 'string' && args.crop_id.trim()
    ? args.crop_id.trim()
    : undefined
  const preferVisual = budget.preferredCoordinateMode === 'sent_image_px'
  let resolvedAnchorSnapshotId: string | undefined
  // Points in a crop, drag or batch often share the same coordinate space.
  // Reuse it only within this synchronous preparation, never across calls.
  const readAnchor = (cropId?: string) => cropId
    ? anchors.getCrop(rootSessionId, cropId)
    : anchors.getSnapshot(rootSessionId, snapshotId, { preferVisual, windowId })
  const size = args.annotation_frame
  if ((size != null || args.edit != null) && (args.action !== 'annotate' || args.batch != null)) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', '标注参数只适用于 annotate。', true, false)
  }
  let pixels: readonly [number, number] | undefined
  if (size != null) {
    const shared = windowId && !snapshotId && !topCropId ? live.guideSource(rootSessionId, windowId) : undefined
    const anchor = shared ? undefined : readAnchor(topCropId)
    const actual = shared ? [shared.width, shared.height] : anchor && ('cropId' in anchor ? anchor.cropImageSizePx : anchor.sentImageSizePx)
    if (!actual || !Array.isArray(size) || size.length !== 2 || actual[0] !== size[0] || actual[1] !== size[1]
      || anchor && anchor.windowId !== windowId) {
      throw new ComputerUseServiceError('ERR_STALE_REF', '标注画面尺寸或来源已变化，请重新观察。', true, false)
    }
    pixels = [actual[0]!, actual[1]!]
    if (anchor) resolvedAnchorSnapshotId = anchor.snapshotId
  }
  let lastAnchor: ReturnType<typeof readAnchor>
  let lastCropId: string | undefined
  const convertPoint = (
    rawPoint: unknown,
    label: string,
    stepCropId?: string,
  ): number[] => {
    const pair = readCoordinatePair(rawPoint, label)
    const effectiveCropId = stepCropId ?? topCropId
    if (pixels) {
      if (effectiveCropId !== topCropId || pair.some((v, i) => v < 0 || v > pixels![i]!)) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', '请使用同一幅标注画面内的像素坐标。', true, false)
      }
      return [1000 * pair[0] / pixels[0], 1000 * pair[1] / pixels[1]]
    }
    if (!effectiveCropId && !snapshotId && windowId && (args.live_frame !== undefined || live.hasMonitor(rootSessionId, windowId))) {
      if (pair.some(v => !Number.isFinite(v) || v < 0 || v > 1000)) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', '共享画面点位须按两轴 0..1000 归一化。', true, false)
      }
      return [pair[0], pair[1]]
    }
    if (!lastAnchor || lastCropId !== effectiveCropId) {
      lastAnchor = readAnchor(effectiveCropId)
      lastCropId = effectiveCropId
    }
    const anchor = lastAnchor
    if (!anchor) {
      if (effectiveCropId) {
        throw new ComputerUseServiceError(
          'ERR_INVALID_ARGS',
          `Unknown or expired crop_id "${effectiveCropId}"; call inspect_visual or observe first.`,
          true,
        )
      }
      if (preferVisual) {
        throw new ComputerUseServiceError(
          'ERR_INVALID_ARGS',
          snapshotId
            ? `Unknown or expired snapshot_id "${snapshotId}"; call observe with a screenshot first.`
            : 'Pixel-coordinate action requires an active screenshot anchor; call observe first.',
          true,
        )
      }
      return [pair[0], pair[1]]
    }
    if (windowId && anchor.windowId !== windowId) throw new ComputerUseServiceError('ERR_STALE_REF', '坐标锚点与目标不一致。', true, false)
    resolvedAnchorSnapshotId ??= anchor.snapshotId
    try {
      const converted = toSidecarNormalizedPoint(pair, anchor)
      return [converted[0], converted[1]]
    } catch (error) {
      throw new ComputerUseServiceError(
        'ERR_INVALID_ARGS',
        error instanceof Error ? error.message : String(error),
        true,
      )
    }
  }

  const nextArgs: Record<string, unknown> = {
    ...args,
    _target_sizing: budget.targetSizing,
    ...(windowId ? { window_id: windowId } : {}),
    ...(overlayWire ? { _overlay: overlayWire } : {}),
  }
  delete nextArgs.ttl_ms
  delete nextArgs.finish_annotation
  delete nextArgs.live_frame
  if (isRecord(args.edit) && Array.isArray(args.edit.path)) {
    nextArgs.edit = { ...args.edit, path: args.edit.path.map(p => convertPoint(p, 'edit.path', topCropId)) }
  }
  if (args.point !== undefined) {
    nextArgs.point = convertPoint(args.point, 'point', topCropId)
  }
  if (args.to_point !== undefined) {
    nextArgs.to_point = convertPoint(args.to_point, 'to_point', topCropId)
  }
  const convertRegion = (raw: unknown, crop?: string) => {
    const [x1, y1, x2, y2] = readRegionQuad(raw)
    return [...convertPoint([x1, y1], 'region', crop), ...convertPoint([x2, y2], 'region', crop)]
  }
  if (args.region !== undefined) nextArgs.region = convertRegion(args.region)
  if (Array.isArray(args.annotations)) {
    nextArgs.annotations = args.annotations.map(item => {
      if (!isRecord(item)) throw new ComputerUseServiceError('ERR_INVALID_ARGS', '标注格式无效。', true, false)
      const crop = typeof item.crop_id === 'string' ? item.crop_id : topCropId
      if (item.path != null && (!Array.isArray(item.path) || item.path.length < 2)) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', '画笔路径至少需要两个坐标点。', true, false)
      }
      return { ...item, ...(Array.isArray(item.path) && { path: item.path.map(p => convertPoint(p, 'path', crop)) }),
        ...(item.point ? { point: convertPoint(item.point, 'point', crop) } : {}),
        ...(item.region ? { region: convertRegion(item.region, crop) } : {}) }
    })
  }
  if (Array.isArray(args.batch)) {
    nextArgs.batch = args.batch.map((rawStep, index) => {
      if (!isRecord(rawStep)) return rawStep
      const stepCopy: Record<string, unknown> = { ...rawStep }
      const stepCropId = typeof rawStep.crop_id === 'string' && rawStep.crop_id.trim()
        ? rawStep.crop_id.trim()
        : topCropId
      if (stepCropId && rawStep.crop_id === undefined) {
        stepCopy.crop_id = stepCropId
      }
      if (rawStep.point !== undefined) {
        stepCopy.point = convertPoint(rawStep.point, `batch[${index}].point`, stepCropId)
      }
      if (rawStep.to_point !== undefined) {
        stepCopy.to_point = convertPoint(rawStep.to_point, `batch[${index}].to_point`, stepCropId)
      }
      return stepCopy
    })
  }
  if (!snapshotId && resolvedAnchorSnapshotId) {
    nextArgs.snapshot_id = resolvedAnchorSnapshotId
  }
  return nextArgs
}
