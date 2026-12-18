// SPDX-License-Identifier: MPL-2.0
import { usePermissionUiText } from '@/i18n/usePermissionUiText'

const english = {
  '诊断': 'Diagnostics',
  '复制原因': 'Copy reason',
  '可能产生额外费用': 'Additional charges may apply',
  '从失败步骤重新请求模型': 'Retry the model request from the failed step',
  '保留已完成的步骤，继续本轮任务': 'Keep completed steps and continue this turn',
  '未能发起重试': 'Could not start the retry',
  '连接中断，回复未完成': 'Connection lost before the response finished',
  '回复仍可复制。重新生成无法补存记录。': 'You can still copy the response. Regenerating cannot restore the missing record.',
  '渠道身份验证失败': 'Channel authentication failed',
  '渠道额度不足': 'Insufficient channel quota',
  '当前模型不可用': 'Model unavailable',
  '渠道暂时限流': 'Channel rate limit reached',
  '每分钟请求数（RPM）已达上限': 'Requests per minute (RPM) limit reached',
  '每分钟 Token 数（TPM）已达上限': 'Tokens per minute (TPM) limit reached',
  '账号吞吐量已达上限（RPM / TPM）': 'Account throughput limit reached (RPM / TPM)',
  '模型并发请求已达上限': 'Concurrent request limit reached',
  '请求量增长过快': 'Request volume increased too quickly',
  '每日 Token 额度已用完': 'Daily token quota reached',
  '账号配额不足': 'Insufficient account quota',
  '达到用量上限，服务已暂停': 'Service paused at the usage limit',
  '会话绑定的服务已下线': 'This conversation’s service is offline',
  '请新建会话，或分叉以保留上下文。': 'Start a new conversation or fork this one to keep the context.',
  '检查凭据': 'Check credentials',
  '检查渠道': 'Check channel',
  '查看额度': 'View quota',
  '无法从此处继续': 'Cannot continue from here',
  '本轮错误记录无法读取': 'Could not read the error for this turn',
  '本轮消息与已保存的记录不一致': 'This turn does not match its saved message',
  '当前操作未获批准': 'Operation not approved',
  '本轮自动审批未能完成': 'Automatic approval did not finish',
  '权限或工作区状态已变化': 'Permissions or workspace changed',
  '本次权限确认已取消': 'Permission confirmation cancelled',
  '本轮权限校验未完成': 'Permission check did not finish',
  '本轮执行已停止。请重试这条消息，若仍失败请重启应用后再试。': 'This turn was stopped. Retry the message. If it fails again, restart the app and try again.',
  '请在权限设置中确认允许的操作范围。': 'Review the allowed scope in permission settings.',
  '需要继续时，请重新发起操作。': 'Start the operation again to continue.',
  '请检查审批模型和连接状态后重试。': 'Check the approval model and connection, then retry.',
  '请确认当前设置后重试。': 'Check the current settings and retry.',
  '请检查当前工作区和权限设置。': 'Check the workspace and permissions.',
}
const messages = new Map<string, readonly [string, string]>(Object.entries(english).map(([zh, en]) => [zh, [en, zh]]))

export function useTurnNoticeText() {
  return usePermissionUiText(messages)
}
