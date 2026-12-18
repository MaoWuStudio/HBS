// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { ComposerDraftFlushRequest } from '@shared/chat/chatComposerDraft'

/** Keeps the main window alive until its current Renderer confirms draft writes. */
export class ComposerDraftCloseCoordinator {
  private ready = false
  private pending?: {
    requestId: string
    promise: Promise<void>
    resolve: () => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }

  constructor(private readonly send: (request: ComposerDraftFlushRequest) => void) {}

  markReady(): void { this.ready = true }

  reset(): void {
    this.ready = false
    this.finish(new Error('草稿保存未确认：输入页面已关闭或重新加载。'))
  }

  prepareClose(): Promise<void> {
    if (this.pending) return this.pending.promise
    if (!this.ready) return Promise.resolve()
    let resolve!: () => void, reject!: (error: Error) => void
    const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
    const requestId = randomUUID()
    // A frozen Renderer must not leave shutdown pending forever. Expiry rejects
    // the close; it never treats an unconfirmed write as saved or discards it.
    const timer = setTimeout(() => this.finish(new Error('草稿保存未确认：输入页面未响应，请稍后重试关闭。')), 10_000)
    this.pending = { requestId, promise, resolve, reject, timer }
    try { this.send({ requestId }) } catch (error) { this.finish(error instanceof Error ? error : new Error(String(error))) }
    return promise
  }

  complete(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const result = value as Record<string, unknown>
    if (result.requestId !== this.pending?.requestId || typeof result.ok !== 'boolean') return
    this.finish(result.ok ? undefined : new Error(typeof result.error === 'string' && result.error ? result.error : '草稿保存失败，输入仍保留在当前窗口。'))
  }

  private finish(error?: Error): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    clearTimeout(pending.timer)
    if (error) pending.reject(error)
    else pending.resolve()
  }
}
