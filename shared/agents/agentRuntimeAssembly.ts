// SPDX-License-Identifier: MPL-2.0
import { filterProviderVisibleToolNames } from '../providers/providerToolExposurePolicy'
import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'
import { createBuiltinCapability } from '../runtime/runtimeCapabilityRegistry'

const LOCAL_TOOL_SESSION_BUILTIN_CAPABILITY_NAMES = new Set([
  'ask_user_question',
  'file_read',
  'view_image',
  'media_read',
  'extract_keyframes',
  'generate_image',
  'generate_video',
  'generate_audio',
  'generate_3d',
  'transcribe_media',
  'search_files',
  'list_files',
  'file_write',
  'file_edit',
  'run_command',
  'task_output',
])

export interface AgentIdentity {
  id: string | null
  name: string | null
}

export function extractAgentIdentity(
  candidate: unknown,
): AgentIdentity | null {
  if (!candidate || typeof candidate !== 'object') {
    return null
  }

  const record = candidate as Record<string, unknown>
  return {
    id: typeof record.id === 'string' ? record.id : null,
    name: typeof record.name === 'string' ? record.name : null,
  }
}

export function isLocalToolSessionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return Boolean(
    metadata?.localToolSession === true
    || isRecord(metadata?.localToolRun)
    || isRecord(metadata?.selectionAiRun),
  )
}

export function resolveAllowedToolsFromLocalToolMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string[] {
  const localToolRun = isRecord(metadata?.localToolRun) ? metadata.localToolRun : null
  const selectionAiRun = isRecord(metadata?.selectionAiRun) ? metadata.selectionAiRun : null
  return filterProviderVisibleToolNames([
    ...normalizeStringArray(localToolRun?.allowedTools),
    ...normalizeStringArray(selectionAiRun?.allowedTools),
  ].filter((toolName, index, values) => values.indexOf(toolName) === index))
}

export function createLocalToolBuiltinCapabilityEntries(
  allowedTools: readonly string[],
  options: {
    additionalBuiltinCapabilityNames?: readonly string[]
  } = {},
): RuntimeCapabilityEntry[] {
  const additionalNames = new Set(options.additionalBuiltinCapabilityNames ?? [])
  return allowedTools
    .filter((toolName) => (
      LOCAL_TOOL_SESSION_BUILTIN_CAPABILITY_NAMES.has(toolName)
      || additionalNames.has(toolName)
    ))
    .map((toolName) => createBuiltinCapability(toolName))
    .filter((entry, index, entries) => (
      entries.findIndex((candidate) => candidate.name === entry.name) === index
    ))
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }

  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (!text || seen.has(text)) {
      continue
    }
    seen.add(text)
    normalized.push(text)
  }
  return normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
