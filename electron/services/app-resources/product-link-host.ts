// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { PRODUCT_LINK_AVAILABLE_CHANNEL, type ProductLinkRequest } from '@shared/links/appResources'
import { formatHongbaoshuAddress, parseHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'

/** Queue survives the startup shell; only a trusted renderer consumes navigation requests. */
export class ProductLinkHost {
  private pending: ProductLinkRequest[] = []
  constructor(private readonly reveal: () => void, private readonly notify: (channel: string) => void) {}
  accept(raw: unknown): boolean {
    const address = parseHongbaoshuAddress(raw)
    if (!address) return false
    this.pending.push({ id: randomUUID(), address: formatHongbaoshuAddress(address) })
    this.reveal()
    try { this.notify(PRODUCT_LINK_AVAILABLE_CHANNEL) } catch { /* Startup/navigation may temporarily have no listener. */ }
    return true
  }
  acceptArguments(args: readonly string[]): void { for (const arg of args) if (/^hongbaoshu:\/\//iu.test(arg)) this.accept(arg) }
  consume(): ProductLinkRequest[] { return [...this.pending] }
  acknowledge(id: unknown): void { if (typeof id === 'string') this.pending = this.pending.filter((entry) => entry.id !== id) }
}
