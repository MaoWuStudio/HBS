// SPDX-License-Identifier: MPL-2.0
import type { HarnessImagePart, HarnessModelRequest } from '@hongbaoshu/harness-core'

type WirePreparation = <T extends object>(
  project: (request: HarnessModelRequest) => T, wire: T, sentImages?: ReadonlySet<HarnessImagePart>,
) => Promise<T>

// Main-local, per-request handoff: the adapter supplies its final protocol object;
// the dispatch owner supplies original images, cancellation and retry lifetime.
const preparations = new WeakMap<HarnessModelRequest, WirePreparation>()

export function bindProviderImageRequestPreparation(request: HarnessModelRequest, prepare: WirePreparation): () => void {
  preparations.set(request, prepare)
  return () => { preparations.delete(request) }
}

/** Keep a Main-local preparation scope when the lease pins an implicit model. */
export function inheritProviderImageRequestPreparation(source: HarnessModelRequest, target: HarnessModelRequest): () => void {
  const prepare = preparations.get(source)
  return source !== target && prepare ? bindProviderImageRequestPreparation(target, prepare) : () => {}
}

export async function prepareProviderImageWireRequest<T extends object>(
  request: HarnessModelRequest,
  project: (request: HarnessModelRequest) => T,
  wire = project(request),
  sentImages?: ReadonlySet<HarnessImagePart>,
): Promise<T> {
  const prepare = preparations.get(request)
  return prepare ? prepare(candidate => project({
    ...request, messages: candidate.messages, context: candidate.context,
  }), wire, sentImages) : wire
}

/** Count only protocol image blocks, never lookalike JSON in tool arguments. */
export function providerWireImageBytes(wire: object, include: (data: string) => boolean = () => true): number {
  const root = wire as Record<string, unknown>
  const pending: unknown[] = []
  if (Array.isArray(root.messages)) for (const entry of root.messages) pending.push(entry)
  if (Array.isArray(root.input)) for (const entry of root.input) pending.push(entry)
  if (Array.isArray(root.contents)) for (const entry of root.contents) pending.push(entry)
  let total = 0
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const part = value as Record<string, unknown>
    if (part.type === 'image' && typeof part.data === 'string' && typeof part.mime_type === 'string'
      && part.mime_type.startsWith('image/') && include(part.data)) {
      total += part.data.length
    } else if (part.type === 'image' && part.source && typeof part.source === 'object') {
      const source = part.source as Record<string, unknown>
      if (source.type === 'base64' && typeof source.data === 'string' && include(source.data)) total += Buffer.byteLength(source.data)
    } else if (part.type === 'image_url' || part.type === 'input_image') {
      const url = typeof part.image_url === 'string' ? part.image_url
        : part.image_url && typeof part.image_url === 'object' ? (part.image_url as Record<string, unknown>).url : undefined
      if (typeof url === 'string' && /^data:image\/[\w.+-]+;base64,/u.test(url)) {
        const data = url.slice(url.indexOf(',') + 1)
        if (include(data)) total += data.length
      }
    } else if (part.inlineData && typeof part.inlineData === 'object') {
      const inlineData = part.inlineData as Record<string, unknown>
      if (typeof inlineData.mimeType === 'string' && inlineData.mimeType.startsWith('image/')
        && typeof inlineData.data === 'string' && include(inlineData.data)) {
        total += Buffer.byteLength(inlineData.data)
      }
    }
    if (Array.isArray(part.content)) for (const entry of part.content) pending.push(entry)
    if (Array.isArray(part.parts)) for (const entry of part.parts) pending.push(entry)
    if (part.functionResponse && typeof part.functionResponse === 'object') {
      const fr = part.functionResponse as Record<string, unknown>
      if (Array.isArray(fr.parts)) for (const entry of fr.parts) pending.push(entry)
    }
    if (part.type === 'function_result' && Array.isArray(part.result)) for (const entry of part.result) pending.push(entry)
    if (part.type === 'function_call_output' && Array.isArray(part.output)) for (const entry of part.output) pending.push(entry)
  }
  return total
}
