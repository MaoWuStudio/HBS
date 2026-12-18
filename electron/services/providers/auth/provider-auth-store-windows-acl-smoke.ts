// SPDX-License-Identifier: MPL-2.0
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => process.cwd(),
}))

import {
  providerAuthStoreTestHooks,
  saveProviderOAuthCredentials,
} from './provider-auth-store'

const describeWindows = process.platform === 'win32' ? describe : describe.skip

describeWindows('provider OAuth credential store Windows ACL smoke', () => {
  let runDirectory = ''
  let authPath = ''

  beforeEach(() => {
    const testRoot = path.join(process.cwd(), '.tmp', 'test-artifacts')
    mkdirSync(testRoot, { recursive: true })
    runDirectory = mkdtempSync(path.join(testRoot, 'provider-auth-acl-smoke-'))
    authPath = path.join(runDirectory, 'auth.json')
    providerAuthStoreTestHooks.setAuthStorePath(authPath)
    providerAuthStoreTestHooks.setWindowsAclHardener()
  })

  afterEach(() => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    rmSync(runDirectory, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    })
  })

  it('applies the production current-user ACL hardener successfully', () => {
    expect(() => saveProviderOAuthCredentials({
      provider: 'xai',
      access: 'acl-access',
      refresh: 'acl-refresh',
      expires: 567_890,
      credentialId: 'acl-credential',
    })).not.toThrow()
    expect(existsSync(authPath)).toBe(true)
  })
})
