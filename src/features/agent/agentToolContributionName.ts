// SPDX-License-Identifier: MPL-2.0
import type { ExtensionToolContribution } from '@shared/extensions/extensionContracts'
import { BROWSER_TOOL_NAME, PRESENT_BROWSER_TOOL_NAME } from '@shared/browser/browserTool'

/** Manifest component ids use hyphens, while the Host exposes desktop tools with underscores. */
export function agentToolContributionName(tool: ExtensionToolContribution): string {
  if (tool.capability === 'browserAutomationV1') return BROWSER_TOOL_NAME
  if (tool.capability === 'browserPresentationV1') return PRESENT_BROWSER_TOOL_NAME
  return tool.id.replaceAll('-', '_')
}
