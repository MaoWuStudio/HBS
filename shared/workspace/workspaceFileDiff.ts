// SPDX-License-Identifier: MPL-2.0
/** Complete file-specific diff returned by the workspace read owner. */
export interface WorkspaceFileDiff {
  path: string
  diffText: string
  cacheKey: string
  lineCount: number
  isLargeDiff: boolean
}
