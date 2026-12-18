// SPDX-License-Identifier: MPL-2.0
/** Lightweight catalog reference; parameter factories are loaded by their consumers. */
export const DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE = 'dedicated-runtime-tool-schema.createDedicatedRuntimeToolParameters' as const

export interface DedicatedRuntimeToolSchemaReference {
  toolName: string
  schemaSource: typeof DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE
}
