// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { AssetInventoryEntry, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { AssetScannerRestrictedReadAuthority } from '../workspace/assets/asset-scanner'

const { contains: within } = workspacePlatform

function rebaseToCanonicalRoot(rawRoot: string, canonicalRoot: string, requestedPath: string): string {
  if (within(rawRoot, requestedPath)) {
    const resolvedRel = path.relative(path.resolve(rawRoot), path.resolve(requestedPath))
    if (resolvedRel === '') return canonicalRoot
    if (!resolvedRel.startsWith('..') && !path.isAbsolute(resolvedRel)) {
      return path.join(canonicalRoot, resolvedRel)
    }
  }
  return path.resolve(requestedPath)
}

/** Reads a body selected by a Host-scanned manifest, never by a Renderer file path. */
export function readPromptModuleEntryContent(entry: AssetInventoryEntry<PromptModuleAsset>, options: { profileRoot: string; workspaceAuthority?: AssetScannerRestrictedReadAuthority }): string {
  if (typeof entry.asset.inlineContent === 'string') return entry.asset.inlineContent
  if (!entry.asset.contentRef) return ''
  if (!path.isAbsolute(entry.manifestPath)) throw new Error('prompt_module_source_manifest_has_no_file_root')
  if (entry.scope === 'profile') {
    const root = realpathSync.native(options.profileRoot)
    if (!within(root, realpathSync.native(entry.manifestPath))) throw new Error('prompt_module_source_manifest_outside_root')
  }
  const requestedPath = path.resolve(path.dirname(entry.manifestPath), entry.asset.contentRef)
  return readPromptModuleFile(requestedPath, entry.scope, options)
}

/** Shared authority/identity checks for explicit manifests and their source files. */
export function readPromptModuleFile(requestedPath: string, scope: AssetInventoryEntry['scope'], options: { profileRoot: string; workspaceAuthority?: AssetScannerRestrictedReadAuthority }): string {
  if (scope === 'workspace') {
    const authority = options.workspaceAuthority
    if (!authority?.isCurrent()) throw new Error('prompt_module_source_workspace_authority_required')
    // No product size cap: 64K is only the IPC page size, not a body truncation.
    const read = authority.readUtf8File(requestedPath, Number.MAX_SAFE_INTEGER)
    if (!authority.isCurrent()) throw new Error('prompt_module_source_workspace_authority_changed')
    return read.content
  }
  if (scope !== 'profile') throw new Error('prompt_module_source_scope_unavailable')
  const canonicalRoot = realpathSync.native(options.profileRoot)
  const rebasedPath = rebaseToCanonicalRoot(options.profileRoot, canonicalRoot, requestedPath)
  if (!within(canonicalRoot, rebasedPath)) throw new Error('prompt_module_source_file_outside_root')
  const relSegments = path.relative(canonicalRoot, rebasedPath).split(path.sep).filter(Boolean)
  let current = canonicalRoot
  for (const seg of relSegments.slice(0, -1)) {
    current = path.join(current, seg)
    const dirStats = lstatSync(current)
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink() || !within(canonicalRoot, realpathSync.native(current))) {
      throw new Error('prompt_module_source_file_link_rejected')
    }
  }
  const before = lstatSync(rebasedPath, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('prompt_module_source_file_link_rejected')
  const target = realpathSync.native(rebasedPath)
  if (!within(canonicalRoot, target)) throw new Error('prompt_module_source_file_outside_root')
  const descriptor = openSync(rebasedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('prompt_module_source_changed')
    }
    const bytes = readFileSync(descriptor)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    closeSync(descriptor)
  }
}
