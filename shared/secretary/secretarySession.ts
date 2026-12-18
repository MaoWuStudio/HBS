// SPDX-License-Identifier: MPL-2.0
export function hasSecretaryProfile(metadata: Record<string, unknown> | null | undefined) {
  return metadata?.workspaceContext === 'disabled' && ['secretary-chief', 'secretary-topic', 'secretary-specialist'].includes(String(metadata.sessionProfile))
}
