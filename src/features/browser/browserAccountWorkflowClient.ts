// SPDX-License-Identifier: MPL-2.0
import type { BrowserAccountUi } from './BrowserAccountWorkflowContext'
import type { BrowserAccountWorkflowRequest } from '@shared/browser/browserAccountWorkflow'

export function observeBrowserAccountUi(publish: (value: BrowserAccountUi) => void) {
  let active = true, sequence = 0
  let state: BrowserAccountUi['state'] = { logins: [], offers: [] }, error = '', busy = false
  const changed = () => { if (active) publish({ state, error, busy, run }) }
  const refresh = async () => { const epoch = ++sequence, value = await window.workbench.browserAccountWorkflowRequest({ method: 'state' }); if (active && epoch === sequence && 'logins' in value) { state = value; changed() } }
  const run = async (input: BrowserAccountWorkflowRequest) => {
    if (!active || busy) return
    busy = true; error = ''; changed()
    try { await window.workbench.browserAccountWorkflowRequest(input); await refresh() }
    catch (failure) { error = failure instanceof Error ? failure.message : String(failure) }
    finally { busy = false; changed() }
  }
  const read = () => { void refresh().catch(failure => { error = failure instanceof Error ? failure.message : String(failure); changed() }) }
  if (!window.workbench?.browserAccountWorkflowRequest) return () => { active = false }
  read(); const stop = window.workbench.onBrowserAccountWorkflowChanged(read)
  return () => { active = false; sequence += 1; stop() }
}
