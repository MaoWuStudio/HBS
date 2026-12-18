// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'

// Directory publication stays atomic. On Windows a transient open handle can prevent rename.
const RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

export async function renameHostPath(from: string, to: string, assertCurrent?: () => void): Promise<void> {
  const retryDelays = process.platform === 'win32' ? [25, 50, 100, 200] : []
  while (true) {
    assertCurrent?.()
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const delayMs = retryDelays.shift()
      const { code } = error as NodeJS.ErrnoException
      if (delayMs === undefined || !code || !RENAME_RETRYABLE_CODES.has(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
