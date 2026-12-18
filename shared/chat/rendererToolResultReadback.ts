// SPDX-License-Identifier: MPL-2.0
/** Renderer locators describe visible, settled tool calls in one saved message. */
export const SESSION_TOOL_RESULT_READ_CHANNEL = 'session:messages:read-tool-result' as const

export const SESSION_TOOL_RESULT_RELEASE_CHANNEL = 'session:messages:release-tool-result' as const

export interface RendererToolResultLocator {
  sessionId: string
  messageId: string
  historySequence: number
  toolCallId: string
  resultVersion: string
}

export interface RendererToolResultReadRequest extends RendererToolResultLocator {
  offset: number
}

export interface RendererToolResultTextPage {
  text: string
  offset: number
  nextOffset: number | null
}
