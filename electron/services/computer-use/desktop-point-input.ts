// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { createHash } from 'node:crypto'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { desktopClickInvocation } from './desktop-controller-identity'
import type {
  ComputerUseCoordinateAnchorStore,
  CropCoordinateAnchor,
  SnapshotCoordinateAnchor,
} from './vision-budget-adapter'

type Args = Readonly<Record<string, unknown>>
type Click = { id: string; x: number; y: number; superseded: (() => string | undefined) | undefined }

function record(value: unknown): value is Args {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function singlePoint(args: Args): readonly number[] | undefined {
  const point = args.point
  if (Object.keys(args).length !== 1 || !Array.isArray(point) || point.length !== 2
    || !point.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000)) return
  return point
}

/** Lives only as long as the last delivered desktop observation. No image or
 * provider transcript is retained while waiting for the next tool invocation. */
export class DesktopPointInput {
  private accepted?: Click
  private sample?: symbol

  readonly snapshotAnchor?: SnapshotCoordinateAnchor

  constructor(
    private readonly origin: DesktopControllerIdentity,
    readonly anchor: CropCoordinateAnchor | undefined,
    private readonly region: readonly number[] | undefined,
    readonly frameKey: string,
    private readonly digest: string,
    readonly current: () => boolean,
    snapshotAnchor?: SnapshotCoordinateAnchor,
  ) {
    this.snapshotAnchor = snapshotAnchor
  }

  static forSnapshot(
    origin: DesktopControllerIdentity,
    snapshotAnchor: SnapshotCoordinateAnchor,
    frameKey: string,
    digest: string,
    current: () => boolean,
  ): DesktopPointInput {
    return new DesktopPointInput(origin, undefined, undefined, frameKey, digest, current, snapshotAnchor)
  }

  matchesAnchor(store: Pick<ComputerUseCoordinateAnchorStore, 'getSnapshot' | 'getCrop'>, rootSessionId: string): boolean {
    if (this.anchor) return store.getCrop(rootSessionId, this.anchor.cropId) === this.anchor
    if (this.snapshotAnchor) {
      return store.getSnapshot(rootSessionId, this.snapshotAnchor.snapshotId, {
        preferVisual: true,
        windowId: this.snapshotAnchor.windowId,
      }) === this.snapshotAnchor
    }
    return false
  }

  observe(request: HarnessModelRequest, superseded?: () => string | undefined) {
    const { sessionId, turnId, messages } = request
    if (sessionId !== this.origin.sessionId || turnId !== this.origin.turnId) return
    const sample = this.sample = Symbol()
    this.accepted = undefined
    const last = messages.at(-1)
    const invocation = desktopClickInvocation(this.origin)
    if (!invocation || !this.current() || last?.role !== 'tool' || last.toolResult?.toolName !== 'act'
      || last.toolResult.status !== 'completed' || last.toolResult.isError || last.toolResult.callId !== invocation.callId
      || last.content.length !== 2 || last.content[0]?.type !== 'text') return
    const expectedSize = this.anchor?.cropImageSizePx ?? this.snapshotAnchor?.sentImageSizePx
    const image = last.content[1]
    if (!expectedSize || image?.type !== 'image' || image.source.type !== 'base64' || !image.source.data
      || image.width !== expectedSize[0] || image.height !== expectedSize[1]
      || createHash('sha256').update(image.source.data).digest('hex') !== this.digest) return
    // User regex rules, history projection or the image budget may have
    // removed/replaced the referenced image or its metadata.
    try {
      const body: unknown = JSON.parse(last.content[0].text)
      if (!record(body) || body.ok !== true || body.capabilityName !== 'act' || !record(body.data)) return
      if (this.anchor) {
        const crop = body.data.post_visual
        if (!record(crop) || crop.status !== 'ok' || typeof crop.next_click !== 'string' || !crop.next_click
          || crop.crop_id !== this.anchor.cropId || crop.window_id !== this.anchor.windowId
          || crop.snapshot_id !== this.anchor.snapshotId || crop.coordinate_space !== 'normalized_1000') return
      } else if (this.snapshotAnchor) {
        const post = body.data.post_observation
        if (!record(post) || post.has_image !== true || typeof post.next_click !== 'string' || !post.next_click
          || post.window_id !== this.snapshotAnchor.windowId || post.snapshot_id !== this.snapshotAnchor.snapshotId
          || post.coordinate_space !== 'normalized_1000') return
      } else {
        return
      }
    } catch { return }
    let click: Click | undefined
    let sawToolCall = false
    let invalid = false
    return (event: HarnessModelEvent) => {
      if (this.sample !== sample || request.signal.aborted) return
      if (event.type === 'steering' || event.type === 'error') invalid = true
      if (event.type === 'tool_call') {
        // Only the leading call executes against the unchanged screenshot; async calls start before serial groups.
        if (event.call.async || (click && event.call.id === click.id)) {
          invalid = true
        } else if (!sawToolCall) {
          sawToolCall = true
          const point = event.call.name === 'act' && event.call.arguments && singlePoint(event.call.arguments)
          if (point) click = { id: event.call.id, x: point[0]!, y: point[1]!, superseded }
        }
      }
      if (event.type === 'done') {
        this.sample = undefined
        if (!invalid && click && event.finishReason === 'tool_calls' && !event.outcome
          && !event.discardUnfinishedToolDrafts && event.nextAction !== 'incomplete') this.accepted = click
      }
    }
  }

  take(identity: DesktopControllerIdentity, args: Args) {
    const point = singlePoint(args)
    const previous = desktopClickInvocation(this.origin)
    const invocation = desktopClickInvocation(identity)
    const accepted = this.accepted
    if (!point || !accepted || !previous || !invocation || !this.current() || accepted.superseded?.()
      || identity.rootSessionId !== this.origin.rootSessionId || identity.sessionId !== this.origin.sessionId
      || identity.turnId !== this.origin.turnId || identity.executionId !== this.origin.executionId
      || identity.actor !== this.origin.actor || invocation.callId === previous.callId
      || invocation.modelTurn !== previous.modelTurn + 1 || invocation.callId !== accepted.id
      || point[0] !== accepted.x || point[1] !== accepted.y) return
    this.accepted = undefined
    if (this.anchor && this.region) {
      return {
        window_id: this.anchor.windowId, snapshot_id: this.anchor.snapshotId, crop_id: this.anchor.cropId,
        action: 'click', point: [accepted.x, accepted.y], post_visual_region: [...this.region],
      }
    }
    if (this.snapshotAnchor) {
      return {
        window_id: this.snapshotAnchor.windowId, snapshot_id: this.snapshotAnchor.snapshotId,
        action: 'click', point: [accepted.x, accepted.y],
      }
    }
    return undefined
  }
}
