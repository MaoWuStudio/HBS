// SPDX-License-Identifier: MPL-2.0
import type { ExtensionToolContribution } from '@shared/extensions/extensionContracts'
import type { BrowserToolDefinition } from '@shared/browser/browserTool'
import { isComputerUseToolName, type ComputerUseToolDefinition } from '@shared/computer-use/computerUseTools'
import { ExtensionOperationError, extensionRelativePath, isExtensionRecord } from './extension-validation'

export type ExtensionToolDefinition = BrowserToolDefinition | ComputerUseToolDefinition

/** Package data selects a supported Host service; it never supplies Main-process code. */
export function parseExtensionToolContribution(value: Record<string, unknown>): ExtensionToolContribution {
  if (
    typeof value.id !== 'string'
    || !value.id.trim()
    || (
      value.capability !== 'browserAutomationV1'
      && value.capability !== 'browserPresentationV1'
      && value.capability !== 'desktopAutomationV1'
    )
    || (value.mcpServer !== undefined && (typeof value.mcpServer !== 'string' || !value.mcpServer.trim()))
  ) {
    throw new ExtensionOperationError('unsupported_contribution', 'Unsupported Host tool contribution.')
  }
  const normalizedDefinition = typeof value.definition === 'string'
    ? value.definition.trim().replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
    : value.definition
  return {
    id: value.id,
    capability: value.capability,
    definition: extensionRelativePath(normalizedDefinition),
    ...(typeof value.mcpServer === 'string' ? { mcpServer: value.mcpServer } : {}),
  }
}

export function parseExtensionToolDefinition(value: unknown, contribution: ExtensionToolContribution): ExtensionToolDefinition {
  if (contribution.capability === 'desktopAutomationV1') {
    if (
      !isExtensionRecord(value)
      || !isComputerUseToolName(value.name)
      || typeof value.description !== 'string'
      || !value.description.trim()
      || !isExtensionRecord(value.parameters)
      || value.parameters.type !== 'object'
    ) {
      throw new ExtensionOperationError(
        'invalid_manifest',
        'Desktop automation tool definition requires a supported tool name, description and object parameters.',
      )
    }
    return { name: value.name, description: value.description, parameters: value.parameters }
  }

  const name = contribution.capability === 'browserAutomationV1' ? 'browser' : 'present_browser'
  if (
    !isExtensionRecord(value)
    || value.name !== name
    || typeof value.description !== 'string'
    || !value.description.trim()
    || !isExtensionRecord(value.parameters)
    || value.parameters.type !== 'object'
  ) {
    throw new ExtensionOperationError('invalid_manifest', `Browser tool definition requires the ${name} name, description and object parameters.`)
  }
  return { name, description: value.description, parameters: value.parameters }
}
