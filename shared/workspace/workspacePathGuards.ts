// SPDX-License-Identifier: MPL-2.0
export const TRANSIENT_WORKSPACE_PREFIX = 'hbs-workspace-files-'

export function getWorkspacePathBaseName(pathValue: string | null | undefined) {
  const normalized = typeof pathValue === 'string' ? pathValue.trim() : ''
  if (!normalized) {
    return ''
  }

  const parts = normalized.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

export function isTransientWorkspacePath(pathValue: string | null | undefined) {
  return getWorkspacePathBaseName(pathValue).toLowerCase().startsWith(TRANSIENT_WORKSPACE_PREFIX)
}
