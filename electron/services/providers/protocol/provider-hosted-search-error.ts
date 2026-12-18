// SPDX-License-Identifier: MPL-2.0
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Only a pre-execution HTTP capability rejection can trigger the accepted automatic Host fallback. */
export function classifyProviderHostedSearchUnsupported(error: unknown): boolean {
  const outer = record(error)
  if (outer?.status !== 400 && outer?.status !== 422) return false
  const outerError = record(outer.error) ?? record(record(outer.body)?.error)
  const detail = record(outerError?.error) ?? outerError ?? outer
  const details = record(outer.details) ?? record(detail.details)
  const code = (
    typeof detail.code === 'string' ? detail.code
      : typeof outer.errorCode === 'string' ? outer.errorCode
        : typeof details?.error_code === 'string' ? details.error_code
          : ''
  ).toLowerCase()
  if (code === 'web_search_not_supported' || code === 'unsupported_web_search') return true
  const parameter = typeof detail.param === 'string' ? detail.param : ''
  if (parameter && !/^(?:tools?(?:[.\[]|$)|model$)/u.test(parameter)) return false
  const message = typeof detail.message === 'string'
    ? detail.message
    : typeof outer.apiMessage === 'string'
      ? outer.apiMessage
      : typeof outerError?.message === 'string'
        ? outerError.message
        : typeof outer.message === 'string'
          ? outer.message
          : ''
  if (/\btool use with function calling is unsupported\b/iu.test(message)) return true
  if (/\b(?:include_?server_?side_?tool_?invocations|server[- ]side tool invocations?)\b/iu.test(message)
    && /\b(?:unknown name|cannot find field|not supported|unsupported)\b/iu.test(message)) {
    return true
  }
  const webSearch = /\b(?:deepseek[ _-]?)?(?:web[ _-]?search(?:_\d{8}|_preview)?|google[ _-]?search|search[ _-]?grounding)\b/i
  // Keep the tool and rejection in the same clause: "web_search is supported,
  // but temperature is unsupported" rejects temperature, not hosted search.
  return message.split(/[;,\n]|[.!?](?:\s|$)|\b(?:but|however|although)\b/iu).some((clause) => webSearch.test(clause) && (
    /\b(?:deepseek[ _-]?)?(?:web[ _-]?search(?:_\d{8}|_preview)?|google[ _-]?search|search[ _-]?grounding)[\s'"`)]*(?:tool\s+)?(?:is\s+)?(?:not supported|unsupported|isn't supported)\b/i.test(clause)
    || /\b(?:does not support|doesn't support|unsupported|unknown)\s+(?:tools?\s+(?:of\s+)?(?:type\s+)?[\s:'"`]*|tool\s+type\s+[\s:'"`]*|[\s:'"`]*)(?:deepseek[ _-]?)?(?:web[ _-]?search|google[ _-]?search|search[ _-]?grounding)/i.test(clause)
    || /\b(?:cannot|can't)\s+be\s+(?:combined|used\s+together|mixed)\b/i.test(clause)
    || /\bnot available (?:for|with|on) (?:this |the |that )?model\b/i.test(clause)
  ))
}
