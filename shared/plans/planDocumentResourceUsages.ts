// SPDX-License-Identifier: MPL-2.0
import type { PlanDocumentResourceUsageDto, PlanImportedMediaDto } from '../chat/workbenchProtocol'

export type LocalPlanMediaBlockInfo = {
  blockId?: string
  kind: PlanImportedMediaDto['kind']
  relativePath: string
  resourceId?: string
}

export function extractLocalPlanMediaBlockInfo(block: unknown): LocalPlanMediaBlockInfo | null {
  if (!block || typeof block !== 'object') return null
  const candidate = block as { id?: unknown; type?: unknown; props?: Record<string, unknown> }
  const kind = candidate.type
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio' && kind !== 'file') return null
  const url = typeof candidate.props?.url === 'string' ? candidate.props.url.trim() : ''
  if (!url || /^(?:https?:|data:|blob:|file:)/iu.test(url)) return null
  return {
    ...(typeof candidate.id === 'string' ? { blockId: candidate.id } : {}),
    kind,
    relativePath: url.replace(/\\/gu, '/').replace(/^\/+/, ''),
    ...(typeof candidate.props?.resourceId === 'string' && candidate.props.resourceId.trim() ? { resourceId: candidate.props.resourceId.trim() } : {}),
  }
}

export function collectPlanDocumentResourceUsages(blocks: readonly unknown[]): PlanDocumentResourceUsageDto[] {
  const usages = new Map<string, PlanDocumentResourceUsageDto>()
  const pending = [...blocks].reverse()
  while (pending.length) {
    const block = pending.pop()
    const info = extractLocalPlanMediaBlockInfo(block)
    if (info?.blockId) usages.set(`${info.blockId}:${info.relativePath}`, { ...info, blockId: info.blockId, usageKind: 'embed' })
    if (block && typeof block === 'object' && 'children' in block && Array.isArray(block.children)) {
      for (let index = block.children.length - 1; index >= 0; index -= 1) pending.push(block.children[index])
    }
  }
  return [...usages.values()]
}
