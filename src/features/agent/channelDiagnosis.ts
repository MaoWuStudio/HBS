// SPDX-License-Identifier: MPL-2.0

/** Only recognize evidence from the current operation. Never retry or change a route here. */
export function channelDiagnosis(message: string) {
  // Do not interpret an unrelated request ID, port or model version as an HTTP status.
  const status = /(?:^|;\s*|\b(?:HTTP(?:\/[\d.]+)?|API|status(?: code)?|error|response)(?:\s*[:=]\s*|\s+))([45]\d\d)\b/imu.exec(message.trim())?.[1]
  if (/provider_(?:saved_endpoint_unavailable|endpoint_invalid)|google_vertex_(?:endpoint|project)_invalid|\b(?:invalid project|project[_ ](?:not[_ ]found|invalid)|invalid url)\b/iu.test(message)) return 'address'
  if (/\b(?:no (?:enabled credential|api key(?: or OAuth credential)?|vertex ai cloud credential) is configured|provider_credentials_unavailable)\b/iu.test(message)) return 'missing'
  // Model verification returns individual reason codes. Free-form errors can also mention
  // authentication or billing in unrelated instructions, so require an explicit failure there.
  if (status === '401' || message === 'authentication' || /\b(?:unauthenticated|invalid_api_key|unauthorized|authentication failed|google_vertex_(?:private_key|service_account_json|credential)_invalid)\b/iu.test(message)) return 'auth'
  if (status === '402' || message === 'billing' || /\b(?:billing_hard_limit_reached|insufficient_quota|insufficient[_ ]balance|credit balance is too low)\b|余额不足|额度不足/iu.test(message)) return 'balance'
  if (status === '403' || /\b(?:permission_denied|forbidden|access denied)\b/iu.test(message)) return 'permission'
  if (status === '429' || /\b(?:rate_limit(?:_exceeded)?|too many requests)\b|请求过于频繁/iu.test(message)) return 'limited'
  if (/\b(?:model_not_found|model not found|unknown model)\b|模型不存在/iu.test(message)) return 'model'
  if (status === '404' || status === '405' || /\b(?:cannot get|invalid endpoint)\b/iu.test(message)) return 'path'
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED)\b/iu.test(message)) return 'dns'
  if (/\b(?:ERR_CERT_\w+|CERT_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|self.signed certificate|unable to verify the first certificate)\b/iu.test(message)) return 'tls'
  if (/\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED)\b/iu.test(message)) return 'refused'
  if (status === '408' || status === '504' || /\b(?:ETIMEDOUT|ERR_TIMED_OUT|timed out|timeout|ECONNRESET|ERR_CONNECTION_RESET|fetch failed|connection error|transient)\b|连接超时/iu.test(message)) return 'network'
  if (status?.startsWith('5')) return 'upstream'
  if (/\b(?:tools_rejected|receipt_mismatch|tool calls? (?:are )?not supported)\b/iu.test(message)) return 'tools'
  if (/\b(?:format_rejected|provider_protocol_support_required|unsupported protocol)\b/iu.test(message)) return 'format'
  if (/\b(?:invalid (?:\w+ )*models response|unexpected token ['"]?<)\b/iu.test(message)) return 'catalog'
  if (status === '400' || status === '422') return 'request'
}
