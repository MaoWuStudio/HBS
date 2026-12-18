// SPDX-License-Identifier: MPL-2.0
import { selectBrowserPlatform } from '../browser/browser-platform'
import { selectDesktopPlatform } from '../computer-use/desktop-platform'
import { selectCredentialPlatform } from '../persistence/credential-platform'
import { selectTerminalPlatform } from '../terminal/terminal-platform'
import { selectCommandPlatform } from '../tools/runtime-command/command-platform'
import { selectWorkspacePlatform } from '../workspace/workspace-platform'
import { selectDocumentPlatform } from '../workspace/files/document-platform'
import { detectHostEnvironment, type HostEnvironment } from './platform-environment'

/** Pure startup wiring. Selectors must not load native code, open a session,
 * probe a device or access credentials. Each domain binds its own live services. */
export function composeHostPlatform(environment: HostEnvironment) {
  return Object.freeze({
    terminalPlatform: selectTerminalPlatform(environment),
    commandPlatform: selectCommandPlatform(environment),
    desktopPlatform: selectDesktopPlatform(environment),
    browserPlatform: selectBrowserPlatform(environment),
    credentialPlatform: selectCredentialPlatform(environment),
    workspacePlatform: selectWorkspacePlatform(environment),
    documentPlatform: selectDocumentPlatform(environment),
  })
}

// Set by the dedicated headless build, never by caller-supplied argv or env.
declare const __HBS_HEADLESS__: boolean
export const hostEnvironment = detectHostEnvironment(
  typeof __HBS_HEADLESS__ !== 'undefined' && __HBS_HEADLESS__ ? 'headless' : 'desktop',
  process.platform, process.arch, process.env,
)
export const {
  terminalPlatform, commandPlatform, desktopPlatform, browserPlatform, credentialPlatform, workspacePlatform, documentPlatform,
} = composeHostPlatform(hostEnvironment)
