// SPDX-License-Identifier: MPL-2.0
import type { BrowserControlObservation, BrowserControlSessionActivity } from '@shared/browser/browserControlActivity'
import type { BrowserControlState } from '@shared/browser/browserPresentation'
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}
/** Presentation follows MCP evidence. Last observations stay explicitly marked after the process exits. */
export function observeHeadless(event: BrowserControlObservation, previous?: BrowserControlSessionActivity): BrowserControlSessionActivity {
  if (previous?.connectionId !== event.connectionId) previous = undefined
  const content = record(event.result).content
  const blocks = Array.isArray(content) ? content.map(record) : []
  const text = blocks.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text as string).join('\n')
  let tabs = previous?.tabs ?? []
  if (/### Open tabs|No open tabs/.test(text)) {
    tabs = [...text.matchAll(/^- (\d+):\s*(\(current\)\s*)?\[(.*)\]\((.*)\)\s*$/gm)].map((match) => ({ id: match[1], active: Boolean(match[2]), title: match[3], url: match[4] }))
  } else {
    const url = text.match(/^- Page URL:\s*(.+)$/m)?.[1]
    const title = text.match(/^- Page Title:\s*(.*)$/m)?.[1] ?? ''
    if (url) {
      const current = tabs.find((tab) => tab.active)
      tabs = current ? tabs.map((tab) => tab.id === current.id ? { ...tab, url, title } : tab) : [...tabs, { id: 'current', url, title, active: true }]
    }
  }
  const image = blocks.find((block) => block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string' && /^image\/(png|jpeg|webp)$/.test(block.mimeType))
  const metadata = record(record(record(event.result)._meta)['hbs.browser'])
  const stablePages = metadata.version === 1 && Array.isArray(metadata.pages)
  if (stablePages) tabs = (metadata.pages as unknown[]).flatMap(value => {
    const page = record(value)
    const faviconUrl = projectSourceFavicon(page.faviconUrl)
    return typeof page.id === 'string' && page.id && typeof page.url === 'string' && typeof page.title === 'string'
      ? [{ id: page.id, url: page.url, title: page.title, active: page.id === metadata.activeTabId, ...(faviconUrl ? { faviconUrl } : {}),
        ...(typeof page.privatePage === 'boolean' ? { privatePage: page.privatePage } : {}),
        ...(Number.isSafeInteger(page.documentRevision) && Number(page.documentRevision) >= 0 ? { documentRevision: Number(page.documentRevision) } : {}) }] : []
  })
  const owner = event.turnId && event.callId ? { sessionId: event.sessionId, turnId: event.turnId, callId: event.callId,
    ...(event.rootSessionId ? { rootSessionId: event.rootSessionId } : {}), ...(event.taskId ? { taskId: event.taskId } : {}), ...(event.executionId ? { executionId: event.executionId } : {}) } : previous?.control?.owner
  const phase: BrowserControlState['phase'] = event.phase === 'closed' ? 'ended'
    : metadata.control === 'paused' || metadata.control === 'human' || metadata.control === 'pausing' || metadata.control === 'ended' ? metadata.control
      : event.phase === 'started' && previous?.control && ['paused', 'human', 'pausing'].includes(previous.control.phase) ? previous.control.phase
      : event.phase === 'started' ? 'running' : 'waiting'
  return { sessionId: event.sessionId, engine: 'headless', connected: event.phase === 'closed' ? false : event.phase === 'failed' ? previous?.connected ?? false : true, tabs,
    ...(event.connectionId ? { connectionId: event.connectionId } : {}), ...(event.serverId ? { serverId: event.serverId } : {}),
    ...(typeof metadata.controlledTabId === 'string' ? { controlledTabId: metadata.controlledTabId } : previous?.controlledTabId ? { controlledTabId: previous.controlledTabId } : {}),
    ...(owner ? { control: { owner, phase, revision: (previous?.control?.revision ?? 0) + 1 } } : {}),
    ...(stablePages ? { capabilities: { stablePages: true, live: metadata.live === true, input: metadata.input === true, handoff: metadata.handoff === true } } : previous?.capabilities ? { capabilities: previous.capabilities } : {}),
    activity: { action: event.toolName || previous?.activity.action || 'browser', status: event.phase === 'started' ? 'running' : event.phase === 'failed' ? 'unknown' : event.phase === 'closed' ? (previous?.activity.status === 'running' ? 'unknown' : previous?.activity.status ?? 'completed') : 'completed', startedAt: event.phase === 'started' ? event.at : previous?.activity.startedAt ?? event.at, ...(event.phase !== 'started' ? { completedAt: event.at } : {}), ...(event.error ? { error: event.error } : {}) },
    ...(previous?.screenshotDataUrl ? { screenshotDataUrl: previous.screenshotDataUrl, screenshotAt: previous.screenshotAt, screenshotTabId: previous.screenshotTabId } : {}),
    ...(image ? { screenshotDataUrl: `data:${image.mimeType};base64,${image.data}`, screenshotAt: event.at, screenshotTabId: typeof metadata.screenshotTabId === 'string' ? metadata.screenshotTabId : tabs.find(tab => tab.active)?.id } : {}),
  }
}
