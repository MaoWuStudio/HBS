// SPDX-License-Identifier: MPL-2.0
import type { BrowserControlSessionActivity } from '@shared/browser/browserControlActivity'

const sessions = new Map<string, BrowserControlSessionActivity>()
const listeners = new Set<() => void>()
export function listBrowserControlActivities(): BrowserControlSessionActivity[] { return structuredClone([...sessions.values()]) }
export function setBrowserControlActivity(value: BrowserControlSessionActivity): void { sessions.set(JSON.stringify([value.sessionId, value.connectionId ?? 'legacy']), value); for (const listener of listeners) listener() }
export function onBrowserControlActivitiesChanged(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener) }
