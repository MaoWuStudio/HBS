// SPDX-License-Identifier: MPL-2.0
const reasons: Record<string, string> = {
  invalid_output: '模型结果格式无效。', missing_model: '所选模型或组合已不可用。', local_only: '所选渠道无法保证仅在本机处理。',
  unsupported_tier: '模型不支持指定推理档位。', no_endpoint: '渠道地址无效。', no_credentials: '未配置可用凭据。',
  credentials_unavailable: '渠道凭据不可用。', quota_wait: '需等待额度恢复。', authentication: '渠道认证失败。',
  billing: '渠道额度不足。', rate_limit: '渠道限流。', local_unavailable: '无法连接本地模型。', transient: '模型服务暂时不可用。',
  offline: '网络不可达。', denied: '模型请求被拒绝。', cancelled: '任务已取消或配置已变更。', context_overflow: '超出模型上下文容量。',
}
export function auxiliaryFailureText(reason: string) {
  return Object.hasOwn(reasons, reason) ? reasons[reason] : '请在能力路由中检查模型配置。'
}
