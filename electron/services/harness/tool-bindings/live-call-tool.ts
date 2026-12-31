// SPDX-License-Identifier: MPL-2.0
import type { HarnessTool, HarnessToolDefinition } from '@hongbaoshu/harness-core'
import type { LiveIslandControlAction } from '@shared/live/liveIslandState'
import { livePerception } from '../../voice/live-perception-coordinator'

const promotedTools = new Set(['window_manage', 'observe', 'act', 'inspect_visual', 'live_watch', 'end_voice_call'])

export const LIVE_LEAN_DISCLOSURE_METADATA_KEY = 'hbsLiveLeanToolDisclosureV1'

/** Minimal direct surface for sessions that begin inside a live call. All other
 * admitted tools remain authorized and discoverable via access_tool_catalog
 * without mutating the top-level tools prefix mid-session. */
const liveLeanDirectTools = new Set([
  'window_manage', 'observe', 'act', 'inspect_visual', 'live_watch', 'end_voice_call',
  'ask_user_question', 'skills_read', 'send_user_message',
  'exit_plan_mode', 'request_orchestrator_review',
  'run_code', 'read_program_result', 'wait_for_tools', 'access_tool_catalog', 'access_mcp_service',
])

export function isLiveLeanDirectTool(logicalName: string): boolean {
  return liveLeanDirectTools.has(logicalName)
}

export function isLiveLeanDisclosurePinned(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.[LIVE_LEAN_DISCLOSURE_METADATA_KEY] === true
}

export function liveCallDisclosure(sessionId: string) {
  const call = livePerception.snapshot().call
  return call?.owner.sessionId === sessionId ? { liveCallId: call.callId, promotedTools } : {}
}

export const endCallDefinition: HarnessToolDefinition = {
  name: 'end_voice_call',
  description: '仅在用户要求结束当前实时通话时调用。如有前置任务，完成后再挂断。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

export const inviteCallDefinition: HarnessToolDefinition = {
  name: 'request_voice_call',
  description: '邀请用户在当前聊天接听实时语音通话。可建议共享屏幕、摄像头或指定窗口（含浏览器标签页）。仅发邀请，接听、共享均由用户确认。需要静默观察目标时查 live_watch。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    video: { type: 'string', enum: ['share_screen', 'share_camera', 'share_window'] },
    query: { type: 'string', description: '要共享的窗口或标签页标题关键词。' },
  } },
}

export function inviteCallTool(sessionId: string, send: (invite: Extract<LiveIslandControlAction, { type: 'invite-call' }>) => boolean): HarnessTool {
  return {
    ...inviteCallDefinition,
    execute(context) {
      context.signal.throwIfAborted()
      const { video, query } = context.arguments
      if (context.sessionId !== sessionId || livePerception.snapshot().call
        || (video !== undefined && video !== 'share_camera' && video !== 'share_screen' && video !== 'share_window')
        || (query !== undefined && (video !== 'share_window' || typeof query !== 'string'))) {
        return { status: 'failed', content: [{ type: 'text', text: '当前已有通话或邀请目标无效。' }] }
      }
      const sent = send({ type: 'invite-call', sessionId, ...(video ? { request: { action: video, ...(query ? { query } : {}) } } : {}) })
      return { status: sent ? 'completed' : 'failed', content: [{ type: 'text', text: sent
        ? '已向前台聊天发送通话邀请，接听和画面共享状态尚未确认。请等待用户操作。'
        : '当前工作台不在前台，无法发送通话邀请。' }] }
    },
  }
}

export function liveCallTools(sessionId: string, callId?: string): HarnessTool[] {
  if (!callId || !livePerception.hangupState(sessionId, callId)) return []
  const state = (id: string) => id === sessionId ? livePerception.hangupState(id, callId) : undefined
  return [{
    ...endCallDefinition,
    isAvailable: context => context.sessionId === sessionId,
    async execute(context) {
      context.signal.throwIfAborted()
      const { liveVoiceSessionManager } = await import('../../voice/live-voice-session-service')
      context.signal.throwIfAborted()
      const current = state(context.sessionId)
      if (!current) throw new Error('live_call_expired')
      const requested = current === 'active' && await liveVoiceSessionManager.requestCallHangup(sessionId, callId)
      const result = requested ? 'ending' : state(context.sessionId)
      if (!result || result === 'active') throw new Error('live_call_expired')
      return { status: 'completed', content: [{ type: 'text', text: result === 'ending'
        ? 'ending：正在结束本次通话。' : 'already_ended：本次通话已结束。' }] }
    },
  }]
}
