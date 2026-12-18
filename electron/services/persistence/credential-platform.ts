// SPDX-License-Identifier: MPL-2.0
import type { HostEnvironment } from '../host/platform-environment'

export interface AsyncSafeStoragePort {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string } | string>
}

// Bind only the async operations. Do not load Electron in planning processes
// or retain credentials or an availability verdict in the platform snapshot.
function bindStorage(read: () => AsyncSafeStoragePort | Promise<AsyncSafeStoragePort>) {
  return {
    async available() { return (await read()).isAsyncEncryptionAvailable() },
    async encrypt(value: string) { return (await read()).encryptStringAsync(value) },
    async decrypt(bytes: Buffer) {
      const result = await (await read()).decryptStringAsync(bytes)
      return typeof result === 'string' ? result : result.result
    },
  }
}

type BackendProbe = Pick<typeof import('electron').safeStorage, 'getSelectedStorageBackend'>

export function selectCredentialPlatform({ platform }: HostEnvironment) {
  return Object.freeze({
    bindStorage,
    fileProtection: platform === 'win32' ? 'windows-acl' : 'posix-mode',
    // The keyring may start or unlock after the application. Query it only
    // when showing the credential form; unknown is not evidence of protection.
    linuxStorage(storage: BackendProbe) {
      if (platform !== 'linux') return undefined
      try { return storage.getSelectedStorageBackend() }
      catch { return 'unknown' }
    },
  } as const)
}
