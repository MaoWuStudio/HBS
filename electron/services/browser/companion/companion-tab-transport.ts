// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserCompanionTab } from '@hongbaoshu/frontend-api/plugin'
import { TabTransport } from '../browser-tab-bridge'

type Params = Record<string, unknown>
export interface CompanionTabPort {
  request(action: string, fields?: Params): Promise<Params>
  subscribe(event: (method: string, params: Params, sessionId?: string) => void, detached: (reason: string) => void): () => void
}
export function webUrl(input: unknown) {
  if (typeof input !== 'string' || !/^https?:\/\//iu.test(input)) throw new Error('browser_navigation_url_invalid')
  const url = new URL(input)
  if (url.username || url.password) throw new Error('browser_navigation_url_invalid')
  return url.href
}
interface Lease {
  targetId: string
  send(method: string, params?: Params, sessionId?: string): Promise<Params>
  release(): Promise<void>
}
/** BrowserTabBridge sees the same single-page transport and synthetic root session as an embedded tab. */
export class CompanionTabTransport extends TabTransport<Lease> {
  constructor(tab: () => HbsBrowserCompanionTab, port: CompanionTabPort, assertCurrent: () => void, onInput?: () => void) {
    const tabId = tab().target.tabId
    super({ tabId, assertCurrent, onInput, validateNavigation: webUrl,
      contents: { getURL: () => tab().url, getTitle: () => tab().title, getUserAgent: () => 'HBS' },
      debugger: {
        async acquire(listener, closed) {
          const unsub = port.subscribe(listener, closed)
          try {
            const { targetId } = await port.request('attach')
            if (typeof targetId !== 'string' || !targetId) throw new Error('companion_target_invalid')
            assertCurrent()
            return { targetId,
              send(method, params = {}, sessionId) {
                assertCurrent()
                return port.request('cdp', { method, params, sessionId })
              },
              async release() { unsub(); await port.request('release').catch(() => {}) },
            }
          } catch (error) { unsub(); await port.request('release').catch(() => {}); throw error }
        },
        async isCurrentLease() { assertCurrent(); return true },
      },
    })
  }
}
