// SPDX-License-Identifier: MPL-2.0
import fs, { type Stats } from 'fs'
import path from 'path'
import {
  resolveWorkspaceSidecarReadPath,
  type WorkspaceSidecarReadPath,
} from './workspace-sidecar-authority'

export type BoundedWorkspaceSidecarReadReason =
  | 'workspace_sidecar_not_found'
  | 'workspace_sidecar_not_regular_file'
  | 'workspace_sidecar_link_not_allowed'
  | 'workspace_sidecar_bytes_exceeded'
  | 'workspace_sidecar_identity_changed'
  | 'workspace_sidecar_growth_detected'
  | 'workspace_sidecar_utf8_invalid'
  | 'workspace_sidecar_json_invalid'
  | 'workspace_sidecar_json_depth_exceeded'
  | 'workspace_sidecar_json_nodes_exceeded'
  | 'workspace_sidecar_json_array_exceeded'
  | 'workspace_sidecar_json_object_keys_exceeded'
  | 'workspace_sidecar_json_string_exceeded'
  | 'workspace_sidecar_json_key_exceeded'
  | 'workspace_sidecar_read_failed'

export interface BoundedWorkspaceSidecarJsonLimits {
  maxBytes: number
  maxJsonDepth: number
  maxJsonNodes: number
  maxJsonArrayItems: number
  maxJsonObjectKeys: number
  maxJsonStringChars: number
  maxJsonKeyChars: number
}

export interface BoundedWorkspaceSidecarReadAudit {
  schemaVersion: 1
  source: 'bounded_workspace_sidecar_json'
  reasonCode: BoundedWorkspaceSidecarReadReason
  byteLimit: number | null
}

export type BoundedWorkspaceSidecarJsonReadResult =
  | {
      ok: true
      value: unknown
      bytesRead: number
    }
  | {
      ok: false
      reasonCode: BoundedWorkspaceSidecarReadReason
      audit: BoundedWorkspaceSidecarReadAudit
    }

type SidecarIdentity = WorkspaceSidecarReadPath['identity']

interface FileSnapshot {
  device: string
  inode: string
  birthtimeMs: number
  ctimeMs: number
  mtimeMs: number
  linkCount: number
  size: number
  isFile: boolean
  isSymbolicLink: boolean
}

class BoundedWorkspaceSidecarReadError extends Error {
  constructor(readonly reasonCode: BoundedWorkspaceSidecarReadReason) {
    super(reasonCode)
    this.name = 'BoundedWorkspaceSidecarReadError'
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function fail(reasonCode: BoundedWorkspaceSidecarReadReason): never {
  throw new BoundedWorkspaceSidecarReadError(reasonCode)
}

function rejected(
  reasonCode: BoundedWorkspaceSidecarReadReason,
  limits: BoundedWorkspaceSidecarJsonLimits | null,
): BoundedWorkspaceSidecarJsonReadResult {
  return {
    ok: false,
    reasonCode,
    audit: Object.freeze({
      schemaVersion: 1 as const,
      source: 'bounded_workspace_sidecar_json' as const,
      reasonCode,
      byteLimit: limits?.maxBytes ?? null,
    }),
  }
}

function validLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function validateLimits(limits: BoundedWorkspaceSidecarJsonLimits): void {
  if (
    !validLimit(limits.maxBytes)
    || !validLimit(limits.maxJsonDepth)
    || !validLimit(limits.maxJsonNodes)
    || !validLimit(limits.maxJsonArrayItems)
    || !validLimit(limits.maxJsonObjectKeys)
    || !validLimit(limits.maxJsonStringChars)
    || !validLimit(limits.maxJsonKeyChars)
  ) fail('workspace_sidecar_read_failed')
}

function sameAuthorityIdentity(left: SidecarIdentity, right: SidecarIdentity): boolean {
  return left.exists === right.exists
    && left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
    && left.isDirectory === right.isDirectory
    && left.isFile === right.isFile
}

function snapshot(stats: Stats, symbolicLink: boolean): FileSnapshot {
  return {
    device: String(stats.dev),
    inode: String(stats.ino),
    birthtimeMs: stats.birthtimeMs,
    ctimeMs: stats.ctimeMs,
    mtimeMs: stats.mtimeMs,
    linkCount: stats.nlink,
    size: stats.size,
    isFile: stats.isFile(),
    isSymbolicLink: symbolicLink,
  }
}

function sameFileIdentity(left: FileSnapshot, right: FileSnapshot): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
    && left.isFile === right.isFile
    && left.isSymbolicLink === right.isSymbolicLink
}

function sameFileVersion(left: FileSnapshot, right: FileSnapshot): boolean {
  return sameFileIdentity(left, right)
    && left.size === right.size
    && left.ctimeMs === right.ctimeMs
    && left.mtimeMs === right.mtimeMs
}

function requireTrustedRegularFile(value: FileSnapshot): void {
  if (value.isSymbolicLink) fail('workspace_sidecar_link_not_allowed')
  if (!value.isFile) fail('workspace_sidecar_not_regular_file')
  if (value.linkCount !== 1) fail('workspace_sidecar_link_not_allowed')
  if (!Number.isSafeInteger(value.size) || value.size < 0) {
    fail('workspace_sidecar_bytes_exceeded')
  }
}

function reauthorizeExactPath(authorized: WorkspaceSidecarReadPath): WorkspaceSidecarReadPath {
  const current = resolveWorkspaceSidecarReadPath({
    workspacePath: authorized.workspaceRoot,
    relativePath: authorized.relativePath,
    context: authorized.context,
  })
  if (
    path.resolve(current.resolved.absolutePath) !== path.resolve(authorized.resolved.absolutePath)
    || !sameAuthorityIdentity(authorized.identity, current.identity)
  ) fail('workspace_sidecar_identity_changed')
  return current
}

function validateBoundedJsonShape(
  value: unknown,
  limits: BoundedWorkspaceSidecarJsonLimits,
): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0

  while (stack.length > 0) {
    const current = stack.pop()!
    nodes += 1
    if (nodes > limits.maxJsonNodes) fail('workspace_sidecar_json_nodes_exceeded')
    if (current.depth > limits.maxJsonDepth) fail('workspace_sidecar_json_depth_exceeded')

    if (typeof current.value === 'string') {
      if (current.value.length > limits.maxJsonStringChars) {
        fail('workspace_sidecar_json_string_exceeded')
      }
      continue
    }
    if (!current.value || typeof current.value !== 'object') continue

    if (Array.isArray(current.value)) {
      if (current.value.length > limits.maxJsonArrayItems) {
        fail('workspace_sidecar_json_array_exceeded')
      }
      for (let index = current.value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current.value[index], depth: current.depth + 1 })
      }
      continue
    }

    const record = current.value as Record<string, unknown>
    let keyCount = 0
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue
      keyCount += 1
      if (keyCount > limits.maxJsonObjectKeys) {
        fail('workspace_sidecar_json_object_keys_exceeded')
      }
      if (key.length > limits.maxJsonKeyChars) fail('workspace_sidecar_json_key_exceeded')
      stack.push({ value: record[key], depth: current.depth + 1 })
    }
  }
}

/**
 * Read a Host-authorized workspace sidecar through a pinned descriptor.
 *
 * The buffer uses the observed file size plus one byte, subject to maxBytes
 * when the caller supplies limits. The extra byte and final descriptor/path
 * snapshots reject file growth and replacement during the read.
 */
export function readBoundedWorkspaceSidecarJsonSync(
  authorized: WorkspaceSidecarReadPath,
  // null reads the observed file size without an additional product budget.
  // Descriptor/path identity, growth, UTF-8 and JSON checks still apply.
  limits: BoundedWorkspaceSidecarJsonLimits | null,
): BoundedWorkspaceSidecarJsonReadResult {
  try {
    if (limits) validateLimits(limits)
    if (!authorized.identity.exists) {
      return rejected('workspace_sidecar_not_found', limits)
    }
    if (!authorized.identity.isFile) fail('workspace_sidecar_not_regular_file')
    if (authorized.identity.linkCount !== 1) fail('workspace_sidecar_link_not_allowed')

    const current = reauthorizeExactPath(authorized)
    const absolutePath = current.resolved.absolutePath
    const preLinkStats = fs.lstatSync(absolutePath)
    const pre = snapshot(preLinkStats, preLinkStats.isSymbolicLink())
    requireTrustedRegularFile(pre)
    if (limits && pre.size > limits.maxBytes) fail('workspace_sidecar_bytes_exceeded')

    const descriptor = fs.openSync(absolutePath, 'r')
    try {
      const opened = snapshot(fs.fstatSync(descriptor), false)
      requireTrustedRegularFile(opened)
      if (!sameFileVersion(pre, opened)) fail('workspace_sidecar_identity_changed')

      const buffer = Buffer.allocUnsafe(pre.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset > pre.size) fail('workspace_sidecar_growth_detected')
      if (offset !== pre.size) fail('workspace_sidecar_identity_changed')

      const finalDescriptor = snapshot(fs.fstatSync(descriptor), false)
      requireTrustedRegularFile(finalDescriptor)
      if (finalDescriptor.size > pre.size) fail('workspace_sidecar_growth_detected')
      if (!sameFileVersion(opened, finalDescriptor)) fail('workspace_sidecar_identity_changed')

      const finalPathStats = fs.lstatSync(absolutePath)
      const finalPath = snapshot(finalPathStats, finalPathStats.isSymbolicLink())
      requireTrustedRegularFile(finalPath)
      if (finalPath.size > pre.size) fail('workspace_sidecar_growth_detected')
      if (!sameFileVersion(pre, finalPath)) fail('workspace_sidecar_identity_changed')
      reauthorizeExactPath(authorized)

      let text: string
      try {
        text = UTF8_DECODER.decode(buffer.subarray(0, pre.size))
      } catch {
        fail('workspace_sidecar_utf8_invalid')
      }

      let value: unknown
      try {
        value = JSON.parse(text) as unknown
      } catch {
        fail('workspace_sidecar_json_invalid')
      }
      if (limits) validateBoundedJsonShape(value, limits)
      return { ok: true, value, bytesRead: pre.size }
    } finally {
      fs.closeSync(descriptor)
    }
  } catch (error) {
    return rejected(
      error instanceof BoundedWorkspaceSidecarReadError
        ? error.reasonCode
        : 'workspace_sidecar_read_failed',
      limits,
    )
  }
}
