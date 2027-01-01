// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type HarnessTool, type HarnessToolResult, type JsonObject } from '@hongbaoshu/harness-core'
import { canRememberComputerUseTargetWindow } from '../../computer-use/computer-use-action-approval'
import { getComputerUseService } from '../../computer-use/computer-use-service'
import { DesktopLineDecoder, runIntermediateDesktopLineChunk, type DesktopLineHeader } from '../../computer-use/desktop-lines'
import { getActiveMainSessionInputId } from '../../session-operations/main-session-operation-admission'
import { isSessionDesktopWindowApproved } from '../../tools/permissions/session-out-of-bounds-grants'
import { isHbsFullAccessTurn, type HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { desktopLiveAccess } from '../../voice/desktop-live-access'

type Open = NonNullable<HarnessTool['openCommandStream']>
type Context = Parameters<Open>[0]
type Guard = (header: DesktopLineHeader) => (() => boolean) | undefined

function windowGuard(permissions: HbsTurnPermissionState, context: Context): Guard {
  const { sessionId, turnId } = context
  const input = getActiveMainSessionInputId(sessionId)
  const liveDecision = desktopLiveAccess.bindDesktopDecision(sessionId, true)
  const snapshotDecision = desktopLiveAccess.bindDesktopDecision(sessionId, false)
  return header => {
    const { window_id } = header
    if (permissions.sessionId !== sessionId || permissions.turnId !== turnId) return
    const decision = 'live_frame' in header ? liveDecision : snapshotDecision
    if ('live_frame' in header) {
      if (!input || !decision || decision()
        || !desktopLiveAccess.bindWindowInput(sessionId, input, window_id, header.live_frame)) return
    } else if (decision?.()) {
      return
    }
    const service = getComputerUseService()
    const revision = service.stopRevision
    const approved = () => {
      const win = service.getCachedWindow(window_id)
      if (!win && 'snapshot_id' in header) return false
      if (win && (win.isHostWorkbench || win.elevated || !canRememberComputerUseTargetWindow(win))) return false
      if (isHbsFullAccessTurn(permissions)) return true
      return !!win && permissions.approvalSettings?.autoApproveReads !== false
        && isSessionDesktopWindowApproved({ sessionId, windowId: window_id, exeName: win.exeName,
          className: win.className, elevated: win.elevated, allowElevated: false })
    }
    // Unapproved batches use the ordinary complete-call approval. Every
    // committed group still passes Host admission, hooks and desktop review.
    if (!approved()) return
    return () => !context.signal.aborted && !decision?.() && revision === service.stopRevision
      && (!input || input === getActiveMainSessionInputId(sessionId)) && approved()
  }
}

function combined(last: Readonly<HarnessToolResult> | undefined, groups: JsonObject[], completed: number,
  total: number, success: boolean): HarnessToolResult {
  const data: JsonObject = { status: success ? 'ok' : 'error', completed_steps: completed, total_steps: total,
    delivery: success ? 'delivered_unverified' : 'unknown', retry: 'unsafe', groups,
    ...(!success && { message: '连续操作已停止。请先核对进度和当前窗口，不要重放已发送的动作。' }) }
  const raw = last?.metadata?.hbsProgramData
  const part = last?.content[0]
  let body: JsonObject = { capabilityName: 'act', ok: success, data }
  if (part?.type === 'text') {
    try {
      const parsed: unknown = JSON.parse(part.text)
      if (isJsonObject(parsed) && isJsonObject(parsed.data)) {
        const { steps: _steps, ...remaining } = parsed.data
        body = { ...parsed, ok: success, status: success ? 'completed' : 'failed', data: { ...remaining, ...data } }
      }
    } catch { /* The execution ledger still retains each original result. */ }
  }
  const { steps: _lastSteps, ...fields } = isJsonObject(raw) ? raw : {}
  const programData: JsonObject = { ...fields, ...data }
  return {
    status: success ? 'completed' : last?.status === 'indeterminate' ? 'indeterminate' : 'failed',
    retryable: false, content: [{ type: 'text', text: JSON.stringify(body) }, ...(last?.content.slice(1) ?? [])],
    metadata: { ...last?.metadata, hbsProgramData: programData, ...(success ? {} : { code: 'desktop_sequence_stopped' }) },
  }
}

export function desktopCommandStream(context: Context, guard: Guard): ReturnType<Open> {
  const decoder = new DesktopLineDecoder()
  let current: (() => boolean) | undefined
  let pending: Promise<void> | undefined
  let closed = false
  let requested = 0
  let completed = 0
  let snapshot: string | undefined
  let last: Readonly<HarnessToolResult> | undefined
  const groups: JsonObject[] = []

  async function drain() {
    while (!closed && requested > completed && current && decoder.header) {
      if (context.signal.aborted || !current()) { closed = true; return }
      const lines = decoder.lines.slice(completed, requested)
      const { window_id, title } = decoder.header
      const args = snapshot ? { window_id, snapshot_id: snapshot, ...(title !== undefined && { title }) } : decoder.header
      const intermediate = !decoder.isListEnded || requested < decoder.lines.length
      const payload = { ...args, lines }
      last = intermediate
        ? await runIntermediateDesktopLineChunk(context.sessionId, context.turnId, context.callId, () => context.execute(payload))
        : await context.execute(payload)
      const raw = last.metadata?.hbsProgramData
      const data = isJsonObject(raw) ? raw : undefined
      const count = typeof data?.completed_steps === 'number' && Number.isSafeInteger(data.completed_steps)
        && data.completed_steps >= 0 && data.completed_steps <= lines.length ? data.completed_steps : 0
      groups.push({ from: completed, count, requested: lines.length, status: last.status })
      completed += count
      const previousSnapshot = snapshot ?? ('snapshot_id' in decoder.header ? decoder.header.snapshot_id : undefined)
      const post = data?.post_observation
      if (last.status !== 'completed' || data?.status !== 'ok' || count !== lines.length
        || data.delivery === 'not_delivered' || data.observation_required === true
        || !isJsonObject(post) || post.window_id !== window_id || typeof post.snapshot_id !== 'string'
        || !post.snapshot_id || post.snapshot_id === previousSnapshot || Number(post.popups_included) > 0) {
        closed = true
        return
      }
      snapshot = post.snapshot_id
    }
  }
  function send(n: number) {
    requested = n
    if (!pending && !closed && n > completed) {
      pending = drain().catch(() => { closed = true }).finally(() => { pending = undefined })
    }
  }
  return {
    append(delta) {
      decoder.append(delta)
      if (decoder.invalid) closed = true
      if (closed || !decoder.header || !decoder.committed) return
      current ??= guard(decoder.header)
      if (!current) { closed = true; return }
      send(decoder.committed)
    },
    async finish(call) {
      if (!call.arguments || !decoder.matches(call.arguments)) {
        closed = true
        await pending
        return combined(last, groups, completed, decoder.lines.length, false)
      }
      do {
        send(decoder.lines.length)
        await pending
      } while (!closed && completed < decoder.lines.length)
      return combined(last, groups, completed, decoder.lines.length, !closed && completed === decoder.lines.length)
    },
    async cancel() { closed = true; await pending },
  }
}

export function openDesktopCommands(permissions: HbsTurnPermissionState): Open {
  return context => desktopCommandStream(context, windowGuard(permissions, context))
}
