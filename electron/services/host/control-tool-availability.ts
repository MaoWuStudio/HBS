// SPDX-License-Identifier: MPL-2.0
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { isBrowserControlPluginReady } from '../browser/browser-control-plugin'
import { isComputerUsePluginReady } from '../computer-use/computer-use-plugin'

/** Apply live control capabilities at read time only. Neither availability
 * nor the persisted tool selection is authority to execute an action. */
export function hasRequiredControlPlugin(name: string): boolean {
  if (name === 'browser' || name === 'present_browser') return isBrowserControlPluginReady(name)
  if (isComputerUseToolName(name)) return isComputerUsePluginReady(name)
  return true
}
