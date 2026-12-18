// SPDX-License-Identifier: MPL-2.0
import type { RuntimeContextOriginalApi, RuntimeContextOriginalPage, RuntimeContextOriginalRequest } from '@shared/runtime/runtimeContextOriginal'

export async function readFullRuntimeContextOriginal(input: RuntimeContextOriginalRequest, api: RuntimeContextOriginalApi = window.workbench): Promise<RuntimeContextOriginalPage> {
  const chunks: string[] = []
  let first: RuntimeContextOriginalPage | null = null, offset = 0
  for (;;) {
    const page = await api.readRuntimeContextOriginal({ ...input, offset, ...(first ? { expectedRevision: first.revision } : {}) })
    if (page.offset !== offset || first && (page.revision !== first.revision || page.totalLength !== first.totalLength || page.sourceKind !== first.sourceKind)) throw new Error('原文在读取期间已变化，请重新打开。')
    first ??= page
    chunks.push(page.content)
    if (page.nextOffset === null) {
      const content = chunks.join('')
      if (content.length !== page.totalLength) throw new Error('原文读取尚未完成。')
      return { ...first, content, nextOffset: null, offset: 0 }
    }
    if (page.nextOffset !== offset + page.content.length || page.nextOffset <= offset) throw new Error('原文读取没有继续前进。')
    offset = page.nextOffset
  }
}
