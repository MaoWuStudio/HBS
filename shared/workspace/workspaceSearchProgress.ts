// SPDX-License-Identifier: MPL-2.0
/** Live observation only. Counts do not imply a complete search or a known total. */
export type WorkspaceSearchProgress = Readonly<{
  kind: 'file_search'
  phase: 'scanning' | 'searching' | 'cleanup'
  visitedEntries: number
  scannedFiles: number
  readBytes: number
  matchCount: number
  elapsedMs: number
}>

export function readWorkspaceSearchProgress(value: unknown): WorkspaceSearchProgress | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  if (v.kind !== 'file_search' || !['scanning', 'searching', 'cleanup'].includes(String(v.phase))) return undefined
  if (['visitedEntries', 'scannedFiles', 'readBytes', 'matchCount', 'elapsedMs'].some(key => !Number.isSafeInteger(v[key]) || Number(v[key]) < 0)) return undefined
  return { kind: 'file_search', phase: v.phase as WorkspaceSearchProgress['phase'], visitedEntries: v.visitedEntries as number,
    scannedFiles: v.scannedFiles as number, readBytes: v.readBytes as number, matchCount: v.matchCount as number, elapsedMs: v.elapsedMs as number }
}
