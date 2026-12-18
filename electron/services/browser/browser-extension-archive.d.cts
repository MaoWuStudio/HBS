// SPDX-License-Identifier: MPL-2.0
export function readChromeArchiveEntries(filename: string, options: { expectedDigest?: string; preview?: boolean }): Promise<{
  entries: Array<[string, Uint8Array | null]>
  crxKey?: string
  digest: string
}>
