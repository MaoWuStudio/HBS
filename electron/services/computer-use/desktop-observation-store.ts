// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseTargetElementObservation, ComputerUseTargetWindowObservation } from '@shared/computer-use/computerUseState'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { parseCompactObserveElements, type ComputerUseStructuredElement } from './computer-use-program-data'
import { isRecord } from './computer-use-utils'
import { canonicalizeWindowId, ELEMENT_REF_RE, normalizeElementRef } from './desktop-arguments'
import { windowFrameKey } from './desktop-continuation'
import {
  boundObserveElementsText, clampSingleObserveLine, MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
  MAX_SINGLE_OBSERVE_LINE_BYTES, unwrapUntrustedUiTextForHostDisplay,
} from './desktop-observation-text'
import {
  ComputerUseCoordinateAnchorStore, createCropCoordinateAnchor, createSnapshotCoordinateAnchor,
  rewriteObservationBodyCoordinatesForModel, type ComputerUseVisionBudget,
} from './vision-budget-adapter'

const MAX_CACHED_WINDOWS = 256
const MAX_CACHED_ELEMENT_SNAPSHOTS = 128
const MAX_TRACKED_ROOT_SESSIONS = 64

type Header = Record<string, unknown>
interface ObservationContext {
  hasMonitor(rootSessionId: string, windowId: string): boolean
  observedWindow(windowId: string, title: string): void
}

function markTruncation(header: Header, snapshotId: string, originalBytes: number, retainedBytes: number,
  omittedLines: number, warning?: string) {
  header.truncated = true
  header.elements_text_truncated = true
  header.elements_text_original_bytes = originalBytes
  header.elements_text_retained_bytes = retainedBytes
  header.elements_text_omitted_lines = omittedLines
  header.continuation_hint = snapshotId
    ? `Pass root_ref="@${snapshotId}:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.`
    : 'Pass root_ref="@<snapshot_id>:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.'
  if (warning) {
    const warnings = Array.isArray(header.warnings) ? header.warnings.filter(item => typeof item === 'string') : []
    header.warnings = [...warnings, warning]
  }
}

/** Native observations may inform Host approval even when UI text is omitted
 * from the model response. Only the caller knows which result was delivered. */
export class DesktopObservationStore {
  readonly #anchors = new ComputerUseCoordinateAnchorStore()
  readonly #windowsById = new BoundedLruMap<string, ComputerUseTargetWindowObservation>(MAX_CACHED_WINDOWS)
  readonly #windowFrameKeys = new WeakMap<ComputerUseTargetWindowObservation, string>()
  readonly #elementsBySnapshotKey = new BoundedLruMap<string, readonly ComputerUseStructuredElement[]>(MAX_CACHED_ELEMENT_SNAPSHOTS)
  readonly #latestSnapshotByRootSession = new BoundedLruMap<string, string>(MAX_TRACKED_ROOT_SESSIONS)

  constructor(private readonly context: ObservationContext) {}

  get anchors(): Pick<ComputerUseCoordinateAnchorStore, 'getSnapshot' | 'getCrop'> { return this.#anchors }

  clearSnapshots(root?: string) {
    if (root === undefined) {
      this.#anchors.clearAll()
      this.#elementsBySnapshotKey.clear()
      this.#latestSnapshotByRootSession.clear()
      return
    }
    this.#anchors.clearSession(root)
    this.#latestSnapshotByRootSession.delete(root)
    this.#elementsBySnapshotKey.deleteMatching((_value, key) => key.startsWith(`${root}:`))
  }

  getCachedWindow(windowId: string | undefined): ComputerUseTargetWindowObservation | null {
    const canonical = canonicalizeWindowId(windowId)
    if (!canonical) return null
    return this.#windowsById.get(canonical) ?? null
  }

  frameKey(window: ComputerUseTargetWindowObservation) {
    return this.#windowFrameKeys.get(window)
  }

  isSharedDesktop(windowId: string) {
    return this.#windowsById.get(windowId)?.sharedDesktop === true
  }

  forgetSharedDesktop() {
    this.#windowsById.deleteMatching(window => window.sharedDesktop === true)
  }

  resolveTargetElementSummary(
    rootSessionId: string,
    args: Readonly<Record<string, unknown>>,
  ): ComputerUseTargetElementObservation | null {
    const rootKey = rootSessionId.trim()
    if (!rootKey) return null

    let candidateRef: string | undefined
    if (typeof args.target_ref === 'string' && args.target_ref.trim()) {
      candidateRef = args.target_ref.trim()
    } else if (Array.isArray(args.batch)) {
      for (const item of args.batch) {
        if (isRecord(item) && typeof item.target_ref === 'string' && item.target_ref.trim()) {
          candidateRef = item.target_ref.trim()
          break
        }
      }
    }
    if (!candidateRef) return null

    const parsedRef = ELEMENT_REF_RE.exec(normalizeElementRef(candidateRef))
    if (!parsedRef) return null
    const seq = Number.parseInt(parsedRef.groups?.seq ?? '', 10)
    if (!Number.isFinite(seq)) return null

    const explicitSnap = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
      ? args.snapshot_id.trim()
      : undefined
    const snapshotId = parsedRef.groups?.snapshot
      ?? explicitSnap
      ?? this.#latestSnapshotByRootSession.get(rootKey)
    if (!snapshotId) return null

    const elements = this.#elementsBySnapshotKey.get(`${rootKey}:${snapshotId}`)
    if (!elements || elements.length === 0) return null
    const matched = elements.find(item => item.seq === seq)
    if (!matched) return null

    return Object.freeze({
      ref: matched.ref,
      role: matched.role,
      name: matched.name,
      ...(matched.automation_id ? { automationId: matched.automation_id } : {}),
      ...(matched.value ? { value: matched.value } : {}),
    })
  }

  #cacheSnapshotElements(
    rootSessionId: string,
    snapshotId: string,
    elementsText: unknown,
  ): void {
    if (!rootSessionId || !snapshotId || typeof elementsText !== 'string' || !elementsText.trim()) {
      return
    }
    const lineBoundedText = elementsText.length * 3 <= MAX_SINGLE_OBSERVE_LINE_BYTES
      ? elementsText
      : elementsText
          .split('\n')
          .map(rawLine => clampSingleObserveLine(rawLine, MAX_SINGLE_OBSERVE_LINE_BYTES).line)
          .join('\n')
    const parsed = parseCompactObserveElements(lineBoundedText)
    if (parsed.length === 0) return
    const existing = this.#elementsBySnapshotKey.get(`${rootSessionId}:${snapshotId}`)
    if (existing && existing.length > 0) {
      const byRef = new Map<string, ComputerUseStructuredElement>()
      for (const item of existing) byRef.set(item.ref, item)
      for (const item of parsed) byRef.set(item.ref, item)
      this.#elementsBySnapshotKey.set(`${rootSessionId}:${snapshotId}`, Object.freeze([...byRef.values()]))
    } else {
      this.#elementsBySnapshotKey.set(`${rootSessionId}:${snapshotId}`, parsed)
    }
    this.#latestSnapshotByRootSession.set(rootSessionId, snapshotId)
  }

  #upsertObservedWindowIdentity(
    windowId: string,
    rawTitle: unknown,
    rawHeader: Readonly<Record<string, unknown>>,
  ): void {
    const canonical = canonicalizeWindowId(windowId)
    if (!canonical) return
    const cleanTitle = unwrapUntrustedUiTextForHostDisplay(rawTitle)
    const existing = this.#windowsById.get(canonical)
    const title = cleanTitle || existing?.title || ''
    this.context.observedWindow(canonical, title)
    const exeName = typeof rawHeader.exe_name === 'string' && rawHeader.exe_name.trim()
      ? rawHeader.exe_name.trim()
      : (existing?.exeName ?? null)
    const className = typeof rawHeader.class_name === 'string' && rawHeader.class_name.trim()
      ? rawHeader.class_name.trim()
      : (existing?.className ?? null)
    const elevated = typeof rawHeader.elevated === 'boolean'
      ? rawHeader.elevated
      : (existing?.elevated ?? false)

    if (title || exeName || className || elevated) {
      const updated = Object.freeze({
        windowId: canonical,
        isHostWorkbench: rawHeader.is_host_workbench === true || rawHeader.pid === process.pid || existing?.isHostWorkbench,
        ...(rawHeader.shared_desktop === true || existing?.sharedDesktop ? { sharedDesktop: true } : {}),
        title,
        exeName,
        className,
        elevated,
      })
      this.#windowsById.set(canonical, updated)
      const frameKey = existing && this.#windowFrameKeys.get(existing)
      if (frameKey && existing.title === title && existing.exeName === exeName && existing.className === className
        && existing.elevated === elevated) this.#windowFrameKeys.set(updated, frameKey)
    }
  }

  recordWindowSummary(rawWindow: unknown): ComputerUseTargetWindowObservation | null {
    if (!isRecord(rawWindow) || typeof rawWindow.window_id !== 'string') return null
    const windowId = canonicalizeWindowId(rawWindow.window_id)
    if (!windowId) return null
    const observation: ComputerUseTargetWindowObservation = Object.freeze({
      windowId,
      title: unwrapUntrustedUiTextForHostDisplay(rawWindow.title),
      exeName: typeof rawWindow.exe_name === 'string' && rawWindow.exe_name.trim()
        ? rawWindow.exe_name.trim()
        : null,
      className: typeof rawWindow.class_name === 'string' && rawWindow.class_name.trim()
        ? rawWindow.class_name.trim()
        : null,
      ...(!rawWindow.minimized && !rawWindow.cloaked && typeof rawWindow.visible_monitor_id === 'string'
        ? { visibleMonitorId: rawWindow.visible_monitor_id } : {}),
      ...(typeof rawWindow.pid === 'number' ? { pid: rawWindow.pid } : {}),
      isHostWorkbench: rawWindow.is_host_workbench === true || rawWindow.pid === process.pid,
      ...(rawWindow.shared_desktop === true ? { sharedDesktop: true } : {}),
      elevated: rawWindow.elevated === true,
    })
    this.#windowsById.set(windowId, observation)
    if (observation.pid && Array.isArray(rawWindow.bounds_px) && rawWindow.bounds_px.length === 4
      && rawWindow.bounds_px.every(Number.isFinite) && typeof rawWindow.dpi === 'number' && rawWindow.dpi > 0) {
      this.#windowFrameKeys.set(observation, windowFrameKey(rawWindow))
    }
    return observation
  }

  recordManagedWindows(headerObj: Header, preparedArgs: Readonly<Header>, ok: boolean, handoffId?: string) {
    let handoffTitle: string | null | undefined
    if (ok && preparedArgs.op === 'close') {
      const closedId = canonicalizeWindowId(preparedArgs.window ?? preparedArgs.window_id)
      if (closedId) this.#windowsById.delete(closedId)
    }
    if (Array.isArray(headerObj.windows)) {
      let windows: unknown[] = headerObj.windows
      if (handoffId && ok) {
        // Native list filters are substring matches. Narrow before caching or reporting.
        const match = windows.find(item => isRecord(item) && canonicalizeWindowId(item.window_id) === handoffId)
        const title = isRecord(match) ? unwrapUntrustedUiTextForHostDisplay(match.title) : ''
        const previousTitle = this.#windowsById.get(handoffId)?.title
        windows = match ? [match] : []
        headerObj.windows = windows
        headerObj.total_count = windows.length
        delete headerObj.next_cursor
        headerObj.title_changed = previousTitle && title ? previousTitle !== title : null
        handoffTitle = title || null
      }
      const observedIds = new Set<string>()
      for (const item of windows) {
        const observation = this.recordWindowSummary(item)
        if (observation) observedIds.add(observation.windowId)
        if (observation?.isHostWorkbench && isRecord(item)) item.isHostWorkbench = true
      }
      if (ok && preparedArgs.op === 'list') {
        const queriedId = typeof preparedArgs.query === 'string' ? canonicalizeWindowId(preparedArgs.query) : null
        if (queriedId && !observedIds.has(queriedId)) {
          this.#windowsById.delete(queriedId)
        } else if (!preparedArgs.query && !preparedArgs.cursor && !headerObj.next_cursor) {
          this.#windowsById.deleteMatching(window => !window.sharedDesktop && !observedIds.has(window.windowId))
        }
      }
    }
    return { handoffTitle, target: this.recordWindowSummary(headerObj.target_window) }
  }

  // Inline reads live inside window_manage and act. They carry their own image
  // metadata, including a fresh post-observation on a failed action.
  recordInline(rawObs: unknown, rootSessionId: string, budget: Readonly<ComputerUseVisionBudget>): Header | undefined {
    if (!isRecord(rawObs)) return undefined
    const obsCopy: Record<string, unknown> = { ...rawObs }
    const snapshotId = typeof obsCopy.snapshot_id === 'string' ? obsCopy.snapshot_id.trim() : ''
    const windowId = canonicalizeWindowId(obsCopy.window_id)
    if (windowId) {
      obsCopy.window_id = windowId
      this.#upsertObservedWindowIdentity(windowId, obsCopy.window_title, obsCopy)
    }

    if (snapshotId && windowId) {
      const size = obsCopy.sent_image_size_px
      const visual = obsCopy.has_image === true && Array.isArray(size)
        && typeof size[0] === 'number' && typeof size[1] === 'number'
      const anchor = createSnapshotCoordinateAnchor({
        snapshotId,
        windowId,
        hasImage: visual,
        ...(visual ? { sentImageSizePx: [size[0], size[1]] as const } : {}),
        preferredCoordinateMode: this.context.hasMonitor(rootSessionId, windowId) ? 'normalized_1000' : budget.preferredCoordinateMode,
      })
      this.#anchors.recordSnapshot(rootSessionId, anchor)
      if (visual && anchor.effectiveCoordinateMode === 'sent_image_px') {
        obsCopy.coordinate_space = `sent_image_px (${size[0]}x${size[1]})`
      }
    }

    if (typeof obsCopy.elements_text === 'string' && obsCopy.elements_text.length > 0) {
      const rawElementsText = obsCopy.elements_text
      if (snapshotId) {
        this.#cacheSnapshotElements(rootSessionId, snapshotId, rawElementsText)
      }
      const rawBytes = Buffer.byteLength(rawElementsText, 'utf8')
      if (rawBytes > MAX_OBSERVE_ELEMENTS_TEXT_BYTES) {
        const bounded = boundObserveElementsText(rawElementsText, MAX_OBSERVE_ELEMENTS_TEXT_BYTES, rawBytes)
        obsCopy.elements_text = bounded.text
        markTruncation(obsCopy, snapshotId, rawBytes, bounded.retainedBytes, bounded.omittedLineCount, bounded.warning)
      }
    }
    return obsCopy
  }

  // Standalone observe uses separate text/image blocks. Preserve original
  // element evidence before applying the model budget or rewriting coordinates.
  recordStandalone(headerObj: Header, rootSessionId: string, budget: Readonly<ComputerUseVisionBudget>,
    blocks: { rawElementsText: string; hasImageBlock: boolean; ok: boolean }): Header {
    const { rawElementsText, hasImageBlock, ok } = blocks
    const snapshotId = typeof headerObj.snapshot_id === 'string' ? headerObj.snapshot_id : ''
    const windowId = canonicalizeWindowId(headerObj.window_id)
    if (windowId) {
      headerObj.window_id = windowId
      this.#upsertObservedWindowIdentity(windowId, headerObj.window_title, headerObj)
    }
    if (ok && snapshotId && rawElementsText) {
      this.#cacheSnapshotElements(rootSessionId, snapshotId, rawElementsText)
    }
    const rawBytes = Buffer.byteLength(rawElementsText, 'utf8')
    let elementsText = rawElementsText
    if (ok && snapshotId && windowId) {
      const sentDimensions = (
        Array.isArray(headerObj.sent_image_size_px)
        && headerObj.sent_image_size_px.length === 2
        && typeof headerObj.sent_image_size_px[0] === 'number'
        && typeof headerObj.sent_image_size_px[1] === 'number'
      )
        ? [headerObj.sent_image_size_px[0], headerObj.sent_image_size_px[1]] as const
        : undefined

      const hasImage = headerObj.has_image === true && hasImageBlock
      const anchor = createSnapshotCoordinateAnchor({
        snapshotId,
        windowId,
        hasImage,
        sentImageSizePx: sentDimensions,
        preferredCoordinateMode: budget.preferredCoordinateMode,
      })
      this.#anchors.recordSnapshot(rootSessionId, anchor)

      if (anchor.effectiveCoordinateMode === 'sent_image_px' && anchor.sentImageSizePx) {
        headerObj.coordinate_space = `sent_image_px (${anchor.sentImageSizePx[0]}x${anchor.sentImageSizePx[1]})`
        elementsText = rewriteObservationBodyCoordinatesForModel(elementsText, anchor)
      }
    }

    if (elementsText) {
      // Budget once after projection. A previous footer would hide the outer
      // untrusted-content wrapper and make its closing tag a droppable line.
      const bounded = boundObserveElementsText(elementsText, MAX_OBSERVE_ELEMENTS_TEXT_BYTES, rawBytes)
      if (bounded.truncated) {
        elementsText = bounded.text
        markTruncation(headerObj, snapshotId, rawBytes, bounded.retainedBytes, bounded.omittedLineCount, bounded.warning)
      }
    }
    return { ...headerObj, ...(elementsText ? { elements_text: elementsText } : {}) }
  }

  recordCrop(headerObj: Header, rootSessionId: string, budget: Readonly<ComputerUseVisionBudget>, ok: boolean) {
    const cropId = typeof headerObj.crop_id === 'string' ? headerObj.crop_id : ''
    const snapshotId = typeof headerObj.snapshot_id === 'string' ? headerObj.snapshot_id : ''
    const windowId = canonicalizeWindowId(headerObj.window_id)
    if (windowId) {
      headerObj.window_id = windowId
    }
    if (
      ok
      && cropId
      && snapshotId
      && windowId
      && Array.isArray(headerObj.crop_box_norm)
      && headerObj.crop_box_norm.length === 4
      && Array.isArray(headerObj.crop_image_size_px)
      && headerObj.crop_image_size_px.length === 2
    ) {
      const cropAnchor = createCropCoordinateAnchor({
        cropId,
        snapshotId,
        windowId,
        cropBoxNorm1000: [
          Number(headerObj.crop_box_norm[0]),
          Number(headerObj.crop_box_norm[1]),
          Number(headerObj.crop_box_norm[2]),
          Number(headerObj.crop_box_norm[3]),
        ],
        cropImageSizePx: [
          Number(headerObj.crop_image_size_px[0]),
          Number(headerObj.crop_image_size_px[1]),
        ],
        preferredCoordinateMode: budget.preferredCoordinateMode,
      })
      this.#anchors.recordCrop(rootSessionId, cropAnchor)
      if (cropAnchor.effectiveCoordinateMode === 'sent_image_px') {
        headerObj.coordinate_space = `sent_image_px (${cropAnchor.cropImageSizePx[0]}x${cropAnchor.cropImageSizePx[1]})`
      }
    }
  }
}
