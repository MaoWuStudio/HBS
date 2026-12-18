// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityActionKind,
  RuntimeCapabilityKind,
} from './runtimeCapability'
import { isRuntimePlanMutationCapabilityName } from './runtimePlanMutationCapabilities'
import {
  hasRuntimeSourcePatchPackDestructiveSignal,
  isRuntimeSourcePatchPackCapabilityName,
  isRuntimeSourcePatchPackCapabilityNamespace,
} from './runtimeSourcePatchPackCapabilities'
import {
  isRuntimeWorkspaceFileCommandCapabilityName,
  isRuntimeWorkspaceFileStaleGatedCapabilityName,
} from './runtimeWorkspaceFileMutationCapabilities'
import {
  getBuiltinToolCatalogEntry,
  type RuntimeBuiltinToolCatalogEntry,
} from '../tools/canonicalToolRegistry'

export interface RuntimeCapabilityMetadataBackfill {
  actionKind: RuntimeCapabilityActionKind
  destructive?: boolean
  concurrencySafe?: boolean
}

export interface RuntimeCapabilityMetadataBackfillInput {
  name: string
  kind?: RuntimeCapabilityKind
  destructiveHint?: boolean
}

export function resolveRuntimeCapabilityMetadataBackfill(
  input: RuntimeCapabilityMetadataBackfillInput,
): RuntimeCapabilityMetadataBackfill | null {
  const name = input.name.trim()
  if (!name) return null
  if (input.kind === 'mcp.tool') {
    return metadataForActionKind('mcp', {
      destructive: input.destructiveHint === true,
    })
  }
  const catalogEntry = getBuiltinToolCatalogEntry(name)
  if (catalogEntry?.actionKind) return metadataForCatalogEntry(catalogEntry)
  if (
    isRuntimeWorkspaceFileStaleGatedCapabilityName(name)
    || isRuntimePlanMutationCapabilityName(name)
    || isRuntimeSourcePatchPackCapabilityName(name)
    || isRuntimeSourcePatchPackCapabilityNamespace(name)
  ) {
    return metadataForActionKind('write', {
      destructive: isDestructiveToolName(name),
    })
  }
  if (isRuntimeWorkspaceFileCommandCapabilityName(name)) {
    return metadataForActionKind('command', {
      destructive: isDestructiveToolName(name),
    })
  }
  return null
}

function metadataForActionKind(
  actionKind: RuntimeCapabilityActionKind,
  options: { destructive?: boolean } = {},
): RuntimeCapabilityMetadataBackfill {
  return {
    actionKind,
    ...(actionKind === 'read' ? { concurrencySafe: true } : {}),
    ...(options.destructive === true ? { destructive: true } : {}),
  }
}

function metadataForCatalogEntry(
  entry: RuntimeBuiltinToolCatalogEntry,
): RuntimeCapabilityMetadataBackfill | null {
  if (!entry.actionKind) return null
  return metadataForActionKind(entry.actionKind, {
    destructive: entry.destructive,
  })
}

function isDestructiveToolName(name: string): boolean {
  return getBuiltinToolCatalogEntry(name)?.destructive === true
    || hasRuntimeSourcePatchPackDestructiveSignal(name)
}
