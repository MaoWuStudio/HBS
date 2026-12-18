// SPDX-License-Identifier: MPL-2.0
import type { PromptModuleSourceApi, PromptModuleSourcePage, PromptModuleSourceRequest } from '@shared/assets/promptModuleSource'

/** Reassemble one exact Host revision; no body-size cap or implicit clipping. */
export async function readFullPromptModuleSource(input: Omit<PromptModuleSourceRequest, 'offset' | 'expectedRevision'>, api: PromptModuleSourceApi = window.workbench): Promise<PromptModuleSourcePage & { content: string }> {
  let first: PromptModuleSourcePage | undefined
  let offset = 0
  const chunks: string[] = []
  try {
    for (;;) {
      const page = await api.readPromptModuleSource({ ...input, offset, ...(first ? { expectedRevision: first.revision } : {}) })
      if (page.offset !== offset || page.id !== input.id || (first && (page.revision !== first.revision || page.scope !== first.scope || page.totalLength !== first.totalLength))) throw new Error('prompt_module_source_changed')
      first ??= page
      chunks.push(page.content)
      if (page.nextOffset === null) {
        const content = chunks.join('')
        if (content.length !== page.totalLength) throw new Error('prompt_module_source_incomplete')
        return { ...first, content, offset: 0, nextOffset: null }
      }
      if (page.nextOffset !== offset + page.content.length || page.nextOffset <= offset) throw new Error('prompt_module_source_incomplete')
      offset = page.nextOffset
    }
  } catch (error) {
    if (String(error).includes('prompt_module_source_changed')) throw new Error('提示词原文在读取期间发生变化，请重新打开后再试。')
    throw error
  }
}
