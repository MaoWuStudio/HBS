// SPDX-License-Identifier: MPL-2.0
import type { BrowserRecordingResult, BrowserWorkbenchActionRequest, BrowserWorkbenchActionResult, BrowserWorkbenchBounds } from './browserWorkbench'
import type { BrowserActionObservation } from './browserActionEvidence'

/** Main-only approval callback, bound to the observed target and this operation's cancellation. */
export type BrowserActionAuthorizer = (observation: BrowserActionObservation, signal: AbortSignal) => Promise<void>

/** Host-owned transport scoped to one tab. Never exposed through Renderer IPC. */
export interface BrowserControlTransport {
  onmessage?: (message: object) => void
  onclose?: (reason?: string) => void
  /** Native notification before Playwright asynchronously resolves the input element. */
  onFileChooserOpened?: () => void
  start(): Promise<void>
  send(message: object): void
  close(): Promise<void>
  dismissDialog(): Promise<void>
  isClosed(): boolean
  hasCurrentTarget?(): Promise<boolean>
  focus(enabled: boolean): Promise<void>
}

export interface BrowserAutomationHost {
  tabId: string
  createTransport(assertCurrent: () => void, onInput?: () => void): BrowserControlTransport
  assertCurrent(): void
  stopInspection(): Promise<void>
  publicUrl(): string | null
  documentRevision(): number
  keepAwake(): () => void
  /** Host-owned rendering lifetime for input in background frame widgets. */
  isInputSurfaceVisible?(): boolean
  prepareInput?(signal: BrowserAutomationSignal, pointer: boolean): Promise<() => void>
  record?(request: BrowserWorkbenchActionRequest, signal: AbortSignal, turnSignal?: BrowserAutomationSignal, measureRegion?: () => Promise<BrowserWorkbenchBounds>): Promise<BrowserRecordingResult>
  capture(signal: BrowserAutomationSignal, measureRegion?: () => Promise<BrowserWorkbenchBounds>): Promise<string>
  activity(value: BrowserControlActivity): void
  pointer?(value: { x: number; y: number; action: 'move' | 'click' | 'double_click' }): void | Promise<void>
}

export interface BrowserControlActivity {
  action: string
  status: 'running' | 'completed' | 'pending' | 'unknown' | 'failed'
  startedAt: number
  completedAt?: number
  target?: string
  error?: string
}

export interface BrowserAutomation {
  run(request: BrowserWorkbenchActionRequest, assertDocument: () => void, signal?: BrowserAutomationSignal, assertAuthorized?: () => void, authorize?: BrowserActionAuthorizer): Promise<BrowserWorkbenchActionResult>
  isBusy(): boolean
  isClosed(): boolean
  documentChanged(): void
  close(): Promise<void>
}

/** Structural cancellation port for the Host-owned browser device service. */
export interface BrowserAutomationSignal {
  readonly aborted: boolean
  readonly reason: unknown
  throwIfAborted(): void
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}
