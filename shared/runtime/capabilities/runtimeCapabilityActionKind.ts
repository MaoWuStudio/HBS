// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityActionKind } from '../runtimeCapability'

export const RUNTIME_CAPABILITY_ACTION_KINDS = [
  'read',
  'write',
  'command',
  'network',
  'mcp',
] as const satisfies readonly RuntimeCapabilityActionKind[]

export function normalizeRuntimeCapabilityActionKind(value: unknown): RuntimeCapabilityActionKind | null {
  return isRuntimeCapabilityActionKind(value) ? value : null
}

export function readRuntimeCapabilityActionKindDeclaration(value: unknown): RuntimeCapabilityActionKind | null {
  if (!hasRuntimeCapabilityActionKindDeclaration(value)) return null
  return normalizeRuntimeCapabilityActionKind((value as { actionKind?: unknown }).actionKind)
}

export function hasRuntimeCapabilityActionKindDeclaration(value: unknown): boolean {
  return Boolean(
    value
      && typeof value === 'object'
      && Object.prototype.hasOwnProperty.call(value, 'actionKind'),
  )
}

export function isReadOnlyActionKind(kind: RuntimeCapabilityActionKind): boolean {
  return kind === 'read'
}

export function isRuntimeCapabilityActionKind(value: unknown): value is RuntimeCapabilityActionKind {
  return typeof value === 'string'
    && (RUNTIME_CAPABILITY_ACTION_KINDS as readonly string[]).includes(value)
}
