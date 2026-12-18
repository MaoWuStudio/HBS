// SPDX-License-Identifier: MPL-2.0
export const EXTENSION_ASSISTANT_APP_METADATA_KEY = 'extensionAssistantApp' as const

export interface ExtensionAssistantAppSelection {
  readonly extensionId: string
  readonly packageId?: string
  readonly appId: string
}

function readIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && !trimmed.includes('\0') ? trimmed : undefined
}

export function readExtensionAssistantAppSelection(value: unknown): ExtensionAssistantAppSelection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const extensionId = readIdentifier(record.extensionId)
  const appId = readIdentifier(record.appId)
  if (!extensionId || !appId) return undefined
  const packageId = readIdentifier(record.packageId)
  return {
    extensionId,
    ...(packageId ? { packageId } : {}),
    appId,
  }
}

export function readSessionExtensionAssistantApp(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): ExtensionAssistantAppSelection | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined
  return readExtensionAssistantAppSelection(metadata[EXTENSION_ASSISTANT_APP_METADATA_KEY])
}

export function getSessionExtensionAssistantApp(
  session: {
    readonly extensionAssistantApp?: unknown
    readonly metadata?: Readonly<Record<string, unknown>> | null
  } | null | undefined,
): ExtensionAssistantAppSelection | undefined {
  if (!session) return undefined
  return readExtensionAssistantAppSelection(session.extensionAssistantApp)
    ?? readSessionExtensionAssistantApp(session.metadata)
}

export function matchesExtensionAssistantApp(
  selection: ExtensionAssistantAppSelection | undefined,
  target: { readonly extensionId: string; readonly packageId?: string; readonly appId: string },
): boolean {
  if (!selection || selection.appId !== target.appId) return false
  if (selection.extensionId === target.extensionId) return true
  return Boolean(selection.packageId && target.packageId && selection.packageId === target.packageId)
}
