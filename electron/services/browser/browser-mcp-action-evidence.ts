// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { readBrowserActionObservation, type BrowserActionEvidence, type BrowserActionObservation } from '@shared/browser/browserActionEvidence'
import { browserControlOwnsMcp } from './browser-control-plugin'
import { listBrowserControlActivities } from './browser-control-activity'
import { requestExistingMcpSessionExtension } from '../tools/mcp/mcp-session-connections'
import { browserActionEvidence, browserActionNeedsReview } from './browser-action-approval'

interface PreparedBrowserMcpAction {
  evidence: BrowserActionEvidence
  observation?: BrowserActionObservation
  release?: () => Promise<void>
}

/** This private marker is consumed only for the selected browser service, never generic MCP authority. */
export function browserActionTargetNotStarted(result: unknown): boolean {
  if (!result || typeof result !== 'object' || !('_meta' in result)) return false
  const meta = result._meta
  if (!meta || typeof meta !== 'object' || !('hbs.browser.actionOutcome' in meta)) return false
  const outcome = meta['hbs.browser.actionOutcome']
  return Boolean(outcome && typeof outcome === 'object' && 'targetStarted' in outcome && outcome.targetStarted === false
    && 'reasonCode' in outcome && outcome.reasonCode === 'browser_action_target_changed')
}

/** Only the current Host-selected browser service can supply browser facts; other MCP servers keep their own policy. */
export async function prepareBrowserMcpAction(input: {
  sessionId: string; serverId: string; toolName: string; args: Readonly<Record<string, unknown>>
  assertCurrent: () => void; signal?: AbortSignal
}): Promise<PreparedBrowserMcpAction | undefined> {
  if (!browserControlOwnsMcp(input.serverId)) return undefined
  input.assertCurrent()
  const initial = browserActionEvidence('headless', input.toolName, input.args, null)
  if (!browserActionNeedsReview(initial) && input.toolName !== 'browser_hover') return { evidence: initial }
  const session = listBrowserControlActivities().find(item => item.sessionId === input.sessionId && item.serverId === input.serverId && item.connected)
  const page = session?.tabs.find(tab => tab.active && !tab.privatePage)
  // Generic script tools may create their first page. Missing observation is
  // uncertainty for review, not a new blanket requirement to open a tab first.
  if (!session?.connectionId || !page) return { evidence: initial }
  const connection = { sessionId: input.sessionId, serverId: input.serverId, connectionId: session.connectionId }
  // Allocate before the RPC so cancellation or a lost response cannot lose the
  // identity of a retained remote handle. Cleanup never revives a connection.
  const targetToken = randomUUID()
  let released: Promise<void> | undefined
  const release = () => released ??= requestExistingMcpSessionExtension({
    ...connection, method: 'hbs/browser', params: { operation: 'releaseObservation', targetToken },
    assertCurrent: () => {},
  }).then(() => {}, () => {})
  try {
    const observation = readBrowserActionObservation(await requestExistingMcpSessionExtension({
      ...connection, method: 'hbs/browser',
      params: { operation: 'observeAction', tabId: page.id, toolName: input.toolName, targetToken, arguments: input.args },
      assertCurrent: input.assertCurrent, signal: input.signal,
    }))
    if (observation.tabId !== page.id
      || observation.element !== null && observation.targetToken !== targetToken
      || observation.targetToken !== undefined && observation.targetToken !== targetToken) {
      throw new Error('browser_action_target_changed: The action was not started.')
    }
    input.assertCurrent()
    return { evidence: browserActionEvidence('headless', input.toolName, input.args, observation), observation, release }
  } catch (error) {
    // Do not hold up a cancelled/failed action for cleanup of a remote handle.
    void release()
    throw error
  }
}
