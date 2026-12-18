// SPDX-License-Identifier: MPL-2.0
import type { TurnErrorSummary } from '@/features/chat/activity/chatRenderParts'
import { useI18n } from '@/i18n/I18nProvider'
import { providerCorrection } from './providerCorrection'
import { TurnFailureNotice } from './TurnFailureNotice'
import { useTurnNoticeText } from './useTurnNoticeText'

function permissionFailure(error: TurnErrorSummary): readonly [string, string] | undefined {
  // Historical turns retain their original diagnostics; only their presentation changes.
  const code = [error.message.trim(), error.code].map(value => value.replace(/^codex_/u, 'hbs_'))
    .find(value => /^hbs_(?:permission_|workspace_|environment_|approval_reviewer_|command_approval_|mcp_|exec_policy_)[a-z0-9_]+$/u.test(value))
  if (!code) return undefined
  if (code === 'hbs_permission_turn_durable_user_mismatch') {
    return ['本轮消息与已保存的记录不一致', '本轮执行已停止。请重试这条消息，若仍失败请重启应用后再试。']
  }
  if (/denied|forbidden|policy_never/u.test(code)) return ['当前操作未获批准', '请在权限设置中确认允许的操作范围。']
  if (/cancelled|aborted/u.test(code)) return ['本次权限确认已取消', '需要继续时，请重新发起操作。']
  if (/reviewer_/u.test(code)) return ['本轮自动审批未能完成', '请检查审批模型和连接状态后重试。']
  if (/changed|stale|revision_conflict/u.test(code)) return ['权限或工作区状态已变化', '请确认当前设置后重试。']
  return ['本轮权限校验未完成', '请检查当前工作区和权限设置。']
}

export function TurnErrorNotice({ error, sessionId, canRetry = false }: {
  error: TurnErrorSummary
  sessionId?: string
  canRetry?: boolean
}) {
  const { t } = useI18n()
  const text = useTurnNoticeText()
  const props = { failure: error, sessionId, canRetry }
  if (error.code === 'interrupted_turn_recovered') {
    return <TurnFailureNotice {...props} heading={t('prototype.chat.processInterrupted')} description={t('prototype.chat.processInterruptedDetail')} />
  }
  if (error.code === 'provider_session_expired_http_410') {
    return <TurnFailureNotice {...props} canRetry={false} heading={text('会话绑定的服务已下线')}
      description={text('请新建会话，或分叉以保留上下文。')} guidance={t('prototype.chat.providerSessionExpired')} />
  }
  if (error.code === 'terminal_assistant_metadata_failed') {
    return <TurnFailureNotice {...props} canRetry={false} heading={t('prototype.chat.turnRecordIncomplete')}
      description={text('回复仍可复制。重新生成无法补存记录。')} guidance={t('prototype.chat.turnRecordIncompleteDetail')} />
  }
  if (error.code === 'turn_error_corrupted' || error.code === 'chat_continuation_unavailable') {
    return <TurnFailureNotice {...props} canRetry={false}
      heading={text(error.code === 'turn_error_corrupted' ? '本轮错误记录无法读取' : '无法从此处继续')} />
  }
  const correction = providerCorrection(error)
  if (correction) {
    return <TurnFailureNotice {...props} heading={text(correction.heading)} guidance={t(correction.hint)}
      settings={{ ...correction.settings, label: text(correction.settings.label) }} />
  }
  const permission = permissionFailure(error)
  if (permission) return <TurnFailureNotice {...props} heading={text(permission[0])} guidance={text(permission[1])} />
  if (error.code.endsWith('_stream_early_eof')) return <TurnFailureNotice {...props} heading={text('连接中断，回复未完成')} />
  return <TurnFailureNotice {...props} heading={text('系统错误')} description={error.message} />
}
