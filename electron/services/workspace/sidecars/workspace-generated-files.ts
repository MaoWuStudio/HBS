// SPDX-License-Identifier: MPL-2.0
const GENERATED_SIDECAR_TOP_DIRECTORIES = new Set([
  'file-recovery',
  'file-annotations',
  'annotation-attachments',
  'document-annotation-records',
  'cache',
  'derived',
  'runtime',
  'artifacts',
  'recent-work',
  'memory',
])

export function resolveGeneratedWorkspaceSidecarTopDirectory(relativePath: string): string | null {
  const normalized = relativePath.replace(/\\/gu, '/').replace(/^\/+/u, '')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length < 2 || segments[0]?.toLowerCase() !== '.hongbaoshu') {
    return null
  }
  const second = segments[1]!.toLowerCase()
  return GENERATED_SIDECAR_TOP_DIRECTORIES.has(second) ? `.hongbaoshu/${second}` : null
}

/** Filter only untracked HBS sidecars from automatic Git projections.
 * Tracked files and explicit filesystem/command access remain user controlled.
 */
export function isUntrackedWorkspaceGeneratedFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/gu, '/')
  return /(?:^|\/)\.hongbaoshu\/(?:file-recovery|file-annotations|annotation-attachments|document-annotation-records|cache|derived|runtime|artifacts|recent-work|memory)\//iu.test(normalized)
}
