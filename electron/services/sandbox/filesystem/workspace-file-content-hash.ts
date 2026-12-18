// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

export function createWorkspaceFileContentHash(content: Buffer | string): string {
  return `sha1:${createHash('sha1').update(content).digest('hex')}`
}
