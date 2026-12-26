// SPDX-License-Identifier: MPL-2.0

const HBS_HARNESS_CORE_TURN_ID_PREFIX = 'hbs-core-turn:'

export function createHbsHarnessCoreTurnId(assistantMessageId: string): string {
  const normalizedAssistantMessageId = assistantMessageId.trim()
  if (!normalizedAssistantMessageId) {
    throw new TypeError('assistantMessageId must be a non-empty string.')
  }
  return `${HBS_HARNESS_CORE_TURN_ID_PREFIX}${normalizedAssistantMessageId}`
}
