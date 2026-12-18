// SPDX-License-Identifier: MPL-2.0
import { chromium, type Browser, type Page, type Dialog, type FileChooser, type Locator, type ElementHandle } from 'playwright-core'
import type { BrowserWorkbenchInteraction, BrowserWorkbenchUploadFile } from '@shared/browser/browserWorkbench'
import type { BrowserAutomationHost, BrowserControlTransport } from '@shared/browser/browserControlPlugin'

export class BrowserTabBridge {
  private readonly transport: BrowserControlTransport
  private connection: Promise<{ browser: Browser; page: Page }> | null = null
  private closed = false
  readonly tracksInput = true
  private closing: Promise<void> | undefined
  private verifiedRevision: number | undefined
  private dialog: Dialog | null = null
  private fileChooser: FileChooser | null = null
  private fileChooserRevision: number | undefined
  private openingFileChooser: { ready: Promise<void>; resolve: () => void; revision: number } | null = null
  constructor(private readonly owner: BrowserAutomationHost & { onInteraction?: () => void; onInput?: () => void }) {
    this.transport = owner.createTransport(owner.assertCurrent, owner.onInput)
    this.transport.onFileChooserOpened = () => {
      if (this.isClosed() || this.openingFileChooser) return
      let resolve!: () => void
      const ready = new Promise<void>(done => { resolve = done })
      this.openingFileChooser = { ready, resolve, revision: this.owner.documentRevision() }
      // A newly opened interaction invalidates approval of a different action
      // immediately, even while Playwright is still resolving its element.
      this.owner.onInteraction?.()
    }
  }

  async page(): Promise<Page> {
    if (this.isClosed()) throw new Error('browser_tab_bridge_closed')
    this.connection ??= this.connect()
    return (await this.connection).page
  }
  private async connect(): Promise<{ browser: Browser; page: Page }> {
    try {
      if (this.isClosed()) throw new Error('browser_tab_bridge_closed')
      await this.transport.start()
      // Retain Electron's download, media and viewport policy; focus is scoped to operations.
      const browser = await chromium.connectOverCDP(this.transport, { noDefaults: true, timeout: 0 })
      const pages = browser.contexts()[0]?.pages() ?? []
      if (pages.length !== 1 || this.isClosed()) { await browser.close(); throw new Error('browser_tab_bridge_page_unavailable') }
      browser.once('disconnected', () => this.close())
      pages[0].on('dialog', (dialog) => { this.dialog = dialog; this.owner.onInteraction?.() })
      pages[0].on('filechooser', (chooser) => {
        const opening = this.openingFileChooser
        this.openingFileChooser = null
        if (this.isClosed() || !opening || opening.revision !== this.owner.documentRevision()) {
          void chooser.element().dispose().catch(() => {})
        } else {
          this.discardFileChooser()
          this.fileChooser = chooser
          this.fileChooserRevision = opening.revision
          this.owner.onInteraction?.()
        }
        opening?.resolve()
      })
      this.verifiedRevision = this.owner.documentRevision()
      return { browser, page: pages[0] }
    } catch (error) { this.close(); throw error }
  }
  async hasCurrentTarget(): Promise<boolean> {
    if (this.isClosed()) return false
    if (!this.connection) return true
    const revision = this.owner.documentRevision()
    if (this.verifiedRevision === revision) return true
    if (this.transport.hasCurrentTarget && !await this.transport.hasCurrentTarget()) return false
    this.verifiedRevision = revision
    return !this.isClosed()
  }
  focus(enabled: boolean): Promise<void> { return this.transport.focus(enabled) }
  isClosed(): boolean { return this.closed || this.transport.isClosed() }
  async settleInteraction(): Promise<void> {
    // Only wait for a chooser already announced by the native page, never for
    // an arbitrary future event. The action owner supplies timeout/cancellation.
    await this.openingFileChooser?.ready
    if (this.isClosed()) throw new Error('browser_tab_bridge_closed')
  }
  private discardFileChooser(): void {
    if (this.fileChooser) void this.fileChooser.element().dispose().catch(() => {})
    this.fileChooser = null
    this.fileChooserRevision = undefined
  }
  interaction(): BrowserWorkbenchInteraction {
    if (this.fileChooserRevision !== this.owner.documentRevision()) this.discardFileChooser()
    return {
      ...(this.dialog ? { dialog: { type: this.dialog.type(), message: this.dialog.message(), defaultValue: this.dialog.defaultValue() } } : {}),
      ...(this.fileChooser ? { fileChooser: { multiple: this.fileChooser.isMultiple() } } : {}),
    }
  }
  interactionIdentity(): object | null { return this.dialog ?? this.fileChooser }
  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    const dialog = this.dialog
    if (!dialog) throw new Error('browser_dialog_not_found')
    if (accept) await dialog.accept(promptText)
    else await dialog.dismiss()
    if (this.dialog === dialog) this.dialog = null
  }
  async upload(files: BrowserWorkbenchUploadFile[], locator: Locator | ElementHandle | undefined, options: { timeout: number; signal: AbortSignal }): Promise<void> {
    const chooser = this.fileChooser
    if (!locator && !chooser) throw new Error('browser_file_chooser_not_found')
    const payloads = files.map((file) => ({ name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.content, 'base64') }))
    if (locator) await locator.setInputFiles(payloads, options)
    else await chooser!.setFiles(payloads, options)
    if (this.fileChooser === chooser) this.discardFileChooser()
  }
  close(): Promise<void> {
    if (this.closed) return this.closing ?? Promise.resolve()
    this.closed = true
    const dialog = this.dialog
    this.dialog = null; this.discardFileChooser()
    this.openingFileChooser?.resolve()
    this.openingFileChooser = null
    // Cancelling automation dismisses its unresolved prompt; it never accepts it.
    // Host cleanup can dismiss a modal after the plugin's execution authority is revoked.
    this.closing = dialog ? this.transport.dismissDialog().catch(() => {}).then(() => this.transport.close()) : this.transport.close()
    return this.closing
  }
}
