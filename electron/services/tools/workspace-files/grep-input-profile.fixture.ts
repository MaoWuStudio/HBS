// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, vi } from 'vitest'
import * as storage from '../../persistence/app-storage-paths'
import { finishGrepInputDirectoryCleanup } from './structured-search-input-directory'

export function useGrepInputTestProfile(): void {
  const parent = path.resolve('.tmp/test-artifacts')
  let profile: string
  beforeAll(() => {
    fs.mkdirSync(parent, { recursive: true })
    profile = fs.mkdtempSync(path.join(parent, 'grep-input-profile-'))
  })
  beforeEach(() => { vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(profile) })
  afterAll(async () => {
    await finishGrepInputDirectoryCleanup()
    if (path.dirname(profile) !== parent) throw new Error('Unexpected grep profile')
    fs.rmSync(profile, { recursive: true, force: true })
  })
}
