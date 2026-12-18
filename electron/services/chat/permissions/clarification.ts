// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import {
  buildClarificationResult,
  parseClarificationResponsePayload,
  type ClarificationRequest,
  type ClarificationResponseAck,
  type ClarificationResponsePayload,
  type ClarificationResult,
  type ClarificationStatus,
} from '@shared/tools/clarification'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../../notifications/workbench-notification-events'

/**
 * 互动澄清 await 桥。
 *
 * 后端 executor/loop 把一份已脱敏的 ClarificationRequest 交给本桥：
 *  - 通过 bridge:message 发送 clarification_request 给 renderer 显示卡片；
 *  - 挂起一个 Promise，等待 renderer 的 clarification:respond；
 *  - renderer 生命周期结束 → fail-closed 返回明确的 unavailable 结果；
 *  - 结果（authoritative projection）在后端用同一套 clarification 纯逻辑构造，
 *    自由文本在这里二次脱敏，模型只看到安全投影。
 *
 * 安全边界：这是数据通道，不授予任何命令/写入 authority，不复用权限路径。
 */

export const pendingClarificationRequests = new Map<string, {
  win: BrowserWindow
  sessionId: string
  request: ClarificationRequest
  resolve: (result: ClarificationResult) => void
  detachLifecycleListeners: () => void
}>()

/** clarification_request 协议消息只携带规范化后的问题字段，不携带执行权限。 */
function emitClarificationRequest(win: BrowserWindow, sessionId: string, request: ClarificationRequest) {
  emitProtocolMessage(win, {
    type: 'clarification_request',
    sessionId,
    request_id: request.id,
    request: {
      id: request.id,
      source: request.source,
      ...(request.async === undefined ? {} : { async: request.async }),
      questions: request.questions.map((question) => ({
        key: question.key,
        title: question.title,
        prompt: question.prompt,
        options: question.options.map((option) => ({
          id: option.id,
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
        })),
        multiSelect: question.multiSelect,
        allowOther: question.allowOther,
      })),
    },
  })
  publishWorkbenchAttention({ window: win, kind: 'question', sessionId, id: request.id })
}

function emitClarificationResolution(
  win: BrowserWindow,
  sessionId: string,
  requestId: string,
  status: ClarificationStatus,
) {
  emitProtocolMessage(win, {
    type: 'clarification_request_resolved',
    sessionId,
    request_id: requestId,
    status,
  })
}

function clearPending(requestId: string) {
  const pending = pendingClarificationRequests.get(requestId)
  if (!pending) return null
  settleWorkbenchDecision(requestId)
    pendingClarificationRequests.delete(requestId)
  pending.detachLifecycleListeners()
  return pending
}

function isWindowUsable(win: BrowserWindow | null | undefined): win is BrowserWindow {
  return Boolean(win) && !win!.isDestroyed() && !win!.webContents.isDestroyed()
}

/**
 * 解析一次挂起的澄清请求并兑现 Promise。结果在后端用 clarification 纯逻辑构造，
 * 自由文本二次脱敏。无匹配挂起项时返回 { ok: false }。
 */
export function resolvePendingClarificationRequest(rawPayload: unknown): ClarificationResponseAck {
  const payload = parseClarificationResponsePayload(rawPayload)
  if (!payload) {
    return {
      ok: false,
      requestId: '',
      errorCode: 'invalid_clarification_response',
    }
  }
  const pending = clearPending(payload.requestId)
  if (!pending) {
    return { ok: false, requestId: payload.requestId }
  }
  const status: ClarificationStatus = payload.status ?? 'submitted'
  const result = buildClarificationResult({
    request: pending.request,
    status,
    answers: payload.answers,
  })
  pending.resolve(result)
  emitClarificationResolution(pending.win, pending.sessionId, payload.requestId, result.status)
  return { ok: true, requestId: payload.requestId, status: result.status }
}

function settlePendingClarificationRequest(
  requestId: string,
  status: Exclude<ClarificationStatus, 'submitted'>,
) {
  const pending = clearPending(requestId)
  if (!pending) return false
  const result = buildClarificationResult({ request: pending.request, status })
  pending.resolve(result)
  emitClarificationResolution(pending.win, pending.sessionId, requestId, result.status)
  return true
}

/** 取消某会话所有挂起澄清（停止/中断时调用），收敛为 dismissed。 */
export function dismissPendingClarificationsForSession(sessionId: string, reason = 'session_dismissed') {
  let cleared = 0
  for (const [requestId, pending] of [...pendingClarificationRequests.entries()]) {
    if (pending.sessionId !== sessionId) continue
    if (settlePendingClarificationRequest(requestId, 'dismissed')) cleared += 1
  }
  if (cleared > 0) {
    console.info('[Clarification] Dismissed pending clarification requests:', sessionId, reason)
  }
}

export function dismissAllPendingClarifications(reason = 'all_sessions_dismissed') {
  let cleared = 0
  for (const requestId of [...pendingClarificationRequests.keys()]) {
    if (settlePendingClarificationRequest(requestId, 'dismissed')) cleared += 1
  }
  if (cleared > 0) {
    console.info('[Clarification] Dismissed all pending clarification requests:', reason)
  }
}

/**
 * 创建一个绑定到 win/session 的澄清 dispatcher。loop 调用它完成 renderer 往返。
 * renderer 不可用 → 立即 fail-closed 返回 unavailable。其余情况一直等待明确的
 * 用户答复，或由窗口/会话/Host 生命周期收敛。
 */
export function createClarificationDispatcher(
  win: BrowserWindow | null,
  params: { sessionId: string },
) {
  return async (
    request: ClarificationRequest,
    options: Readonly<{ signal?: AbortSignal }> = {},
  ): Promise<ClarificationResult> => {
    if (!isWindowUsable(win)) {
      return buildClarificationResult({ request, status: 'unavailable' })
    }
    if (pendingClarificationRequests.has(request.id)) {
      return buildClarificationResult({ request, status: 'unavailable' })
    }
    if (options.signal?.aborted) {
      return buildClarificationResult({ request, status: 'dismissed' })
    }
    const usableWin = win
    const contents = usableWin.webContents

    return await new Promise<ClarificationResult>((resolve) => {
      const handleRendererUnavailable = () => {
        settlePendingClarificationRequest(request.id, 'unavailable')
      }
      const handleMainFrameNavigation = (_event: unknown, _url: string, _isInPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame) handleRendererUnavailable()
      }
      const handleAbort = () => {
        settlePendingClarificationRequest(request.id, 'dismissed')
      }
      const detachLifecycleListeners = () => {
        usableWin.removeListener('closed', handleRendererUnavailable)
        contents.removeListener('destroyed', handleRendererUnavailable)
        contents.removeListener('render-process-gone', handleRendererUnavailable)
        contents.removeListener('did-start-navigation', handleMainFrameNavigation)
        options.signal?.removeEventListener('abort', handleAbort)
      }

      usableWin.once('closed', handleRendererUnavailable)
      usableWin.webContents.once('destroyed', handleRendererUnavailable)
      usableWin.webContents.once('render-process-gone', handleRendererUnavailable)
      usableWin.webContents.on('did-start-navigation', handleMainFrameNavigation)
      options.signal?.addEventListener('abort', handleAbort, { once: true })
      pendingClarificationRequests.set(request.id, {
        win: usableWin,
        sessionId: params.sessionId,
        request,
        resolve,
        detachLifecycleListeners,
      })

      if (!isWindowUsable(usableWin)) {
        handleRendererUnavailable()
        return
      }
      if (options.signal?.aborted) {
        handleAbort()
        return
      }
      try {
        emitClarificationRequest(usableWin, params.sessionId, request)
      } catch {
        handleRendererUnavailable()
      }
    })
  }
}

export function resetPendingClarificationRequestsForTests() {
  for (const requestId of [...pendingClarificationRequests.keys()]) {
    settlePendingClarificationRequest(requestId, 'dismissed')
  }
}

export function shutdownPendingClarificationRequests() {
  dismissAllPendingClarifications('chat runtime shutting down')
}
