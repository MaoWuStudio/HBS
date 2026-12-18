// SPDX-License-Identifier: MPL-2.0
import type { McpDiagnosticState } from '@shared/extensions/mcp'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'

type Translator = (key: TranslationKey, params?: TranslationParams) => string
const labels: Record<McpDiagnosticState['kind'], TranslationKey> = {
  'unsupported-version': 'messageList.mcp.protocolUnsupported',
  'needs-auth': 'messageList.mcp.needsAuth',
  forbidden: 'messageList.mcp.forbidden',
  protocol: 'messageList.mcp.protocolError',
  tool: 'messageList.mcp.toolFailed',
  host: 'messageList.mcp.hostRejected',
  transport: 'messageList.mcp.connectionFailed',
  timeout: 'messageList.mcp.timedOut',
  cancelled: 'messageList.mcp.cancelled',
  'unsupported-interaction': 'messageList.mcp.interactionUnsupported',
}

export function describeMcpFailure(state: McpDiagnosticState, t: Translator): string {
  return t(state.completion === 'unknown' ? 'messageList.mcp.completionUnknown' : labels[state.kind])
}
