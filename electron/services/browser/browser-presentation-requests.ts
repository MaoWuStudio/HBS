// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { BrowserPageTarget, BrowserPresentationReceipt, BrowserPresentationRequest } from '@shared/browser/browserPresentation'

/** Pending presentation is a UI request, never evidence that the page was already displayed. */
export class BrowserPresentationRequests {
  private readonly pending = new Map<string, { request: BrowserPresentationRequest; settle: (reason: BrowserPresentationReceipt['reason']) => void }>()
  constructor(private readonly changed: () => void, private readonly available: (target: BrowserPageTarget) => boolean) {}
  list(): BrowserPresentationRequest[] { return [...this.pending.values()].map(value => structuredClone(value.request)) }
  request(input: Omit<BrowserPresentationRequest, 'id'>, signal?: AbortSignal): Promise<BrowserPresentationReceipt> {
    signal?.throwIfAborted()
    const request = { ...input, id: randomUUID() }
    const receipt = (reason: BrowserPresentationReceipt['reason']): BrowserPresentationReceipt => ({ requestId: request.id, target: request.target, requestedPresentation: request.presentation,
      effectivePresentation: reason === 'displayed' ? 'reveal' : 'silent', follow: reason === 'displayed' && request.follow, reason })
    if (!this.available(input.target)) return Promise.resolve(receipt('target_unavailable'))
    if (input.presentation === 'silent') return Promise.resolve(receipt('registered'))
    return new Promise((resolve, reject) => {
      const clear = () => { this.pending.delete(request.id); signal?.removeEventListener('abort', abort); this.changed() }
      const abort = () => { clear(); reject(signal?.reason ?? new Error('browser_presentation_cancelled')) }
      this.pending.set(request.id, { request, settle: reason => { clear(); resolve(receipt(this.available(input.target) ? reason : 'target_unavailable')) } })
      signal?.addEventListener('abort', abort, { once: true })
      this.changed()
      if (signal?.aborted) abort()
    })
  }
  settle(id: string, reason: BrowserPresentationReceipt['reason']): void { this.pending.get(id)?.settle(reason) }
  invalidate(): void { for (const value of [...this.pending.values()]) if (!this.available(value.request.target)) value.settle('target_unavailable') }
  close(): void { for (const value of [...this.pending.values()]) value.settle('target_unavailable') }
}
