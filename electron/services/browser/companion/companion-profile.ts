// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserCompanionProfile, HbsBrowserCompanionTab } from '@hongbaoshu/frontend-api/plugin'
import { record } from './companion-protocol'
import { webUrl } from './companion-tab-transport'

export function identity(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('companion_identity_invalid')
  return value
}
export function readProfile(raw: Record<string, unknown>): HbsBrowserCompanionProfile {
  const profileId = identity(raw.profileId), profileName = identity(raw.profileName), browser = raw.browser
  if (browser !== 'chrome' && browser !== 'edge' || typeof raw.allowNewTabs !== 'boolean' || !Array.isArray(raw.tabs)) throw new Error('companion_profile_invalid')
  const seen = new Set<string>()
  const tabs = raw.tabs.map((value: unknown): HbsBrowserCompanionTab => {
    const row = record(value), tabId = identity(row.tabId)
    const phase = row.phase
    if (!/^(0|[1-9]\d*)$/u.test(tabId) || seen.has(tabId) || typeof row.active !== 'boolean' || typeof row.managed !== 'boolean'
      || !Number.isSafeInteger(row.documentRevision) || Number(row.documentRevision) < 0 || !Number.isSafeInteger(row.windowId)
      || typeof row.title !== 'string' || phase !== 'waiting' && phase !== 'human' && phase !== 'ended' && phase !== 'paused') throw new Error('companion_tab_invalid')
    seen.add(tabId)
    return { target: { engine: 'companion', tabId, profileId }, profileName, browser, phase, url: webUrl(row.url), title: row.title,
      ...(row.faviconUrl ? { faviconUrl: webUrl(row.faviconUrl) } : {}), active: row.active, windowId: Number(row.windowId), managed: row.managed, documentRevision: Number(row.documentRevision) }
  })
  return { profileId, profileName, browser, allowNewTabs: raw.allowNewTabs, tabs }
}
