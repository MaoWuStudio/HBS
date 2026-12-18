// SPDX-License-Identifier: MPL-2.0
import type { ProviderToolDefinition } from '../../../shared/providers/providerToolProtocol'
import { normalizeGoogleToolJsonSchema } from './google-schema'

/** A validated client tool. Hosted and custom tools have separate wire contracts. */
export function projectResponsesFunctionTool(tool: ProviderToolDefinition) {
  return {
    type: 'function' as const,
    name: tool.name,
    ...(tool.async === undefined ? {} : { async: tool.async }),
    ...(tool.description === undefined ? {} : { description: tool.description }),
    parameters: tool.inputSchema,
    strict: false,
  }
}

export function projectGoogleFunctionDeclarations(definitions: readonly ProviderToolDefinition[]) {
  return definitions.map(definition => ({
    name: definition.name,
    ...(definition.description === undefined ? {} : { description: definition.description }),
    parametersJsonSchema: normalizeGoogleToolJsonSchema(definition.inputSchema),
  }))
}
