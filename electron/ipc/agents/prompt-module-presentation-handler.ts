// SPDX-License-Identifier: MPL-2.0
import {
  PROMPT_MODULE_PRESENTATION_CHANNELS,
  type PromptModulePresentationState,
} from '@shared/assets/promptModulePresentation'
import {
  mutatePromptModulePresentationState,
  readPromptModulePresentationState,
} from '../../services/assets/prompt-module-presentation-store'

interface PromptModulePresentationHandlerHost {
  handle(channel: string, listener: (payload?: unknown) => Promise<PromptModulePresentationState>): unknown
  changed(): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function registerPromptModulePresentationHandlers(
  host: PromptModulePresentationHandlerHost,
): void {
  host.handle(PROMPT_MODULE_PRESENTATION_CHANNELS.read, async () =>
    readPromptModulePresentationState(),
  )
  host.handle(PROMPT_MODULE_PRESENTATION_CHANNELS.update, async (payload: unknown) => {
    if (!isRecord(payload) || Object.keys(payload).some((key) => key !== 'mutation')) {
      throw new Error('prompt_module_presentation_request_invalid')
    }
    const state = await mutatePromptModulePresentationState(payload.mutation)
    try {
      host.changed()
    } catch (error) {
      console.warn('[prompt-module-presentation] Settings saved, but change broadcast failed:', error)
    }
    return state
  })
}
