// SPDX-License-Identifier: MPL-2.0
import type { AsyncSafeStoragePort } from './credential-platform'
import { credentialPlatform } from '../host/platform-composition'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  type BigIntStats,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { execFileSync } from 'child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'crypto'
import path from 'path'
import { resolveAppStorageBaseDir } from './app-storage-paths'

const OWNER_SECRET_STORE_SCHEMA = '2026-08-31.owner-secret-store.v1'
const ENCRYPTED_SECRET_STORE_SCHEMA = '2026-11-26.owner-secret-store.encrypted.v1'
const ENCRYPTED_SECRET_STORE_ALG = 'aes-256-gcm'
const WINDOWS_ACL_HARDENER_TIMEOUT_MS = 30_000
export const OWNER_ONLY_PERMISSION_PROOF_MAX_ENTRIES = 256

export type OwnerOnlySecretStoreDocument = Readonly<Record<string, unknown>>

interface EncryptedSecretStoreEnvelope {
  schemaVersion: typeof ENCRYPTED_SECRET_STORE_SCHEMA
  alg: typeof ENCRYPTED_SECRET_STORE_ALG
  iv: string
  tag: string
  ciphertext: string
}

let secretStorePathOverride: string | undefined
let windowsAclHardenerOverride: ((targetPath: string) => void) | undefined
let secretStoreWriteFailureOverride: (() => void) | undefined
let activeEncryptionKey: Buffer | undefined
const ownerOnlyPermissionProofs = new Map<string, string>()
let parsedDocument: { path: string; identity: string; value: Record<string, unknown> } | undefined

function isEncryptedEnvelope(value: Record<string, unknown>): value is Record<string, unknown> & EncryptedSecretStoreEnvelope {
  return value.schemaVersion === ENCRYPTED_SECRET_STORE_SCHEMA
    && value.alg === ENCRYPTED_SECRET_STORE_ALG
    && typeof value.iv === 'string'
    && typeof value.tag === 'string'
    && typeof value.ciphertext === 'string'
}

function encryptSecretStorePayload(document: Readonly<Record<string, unknown>>, key: Buffer): EncryptedSecretStoreEnvelope {
  const iv = randomBytes(12)
  const cipher = createCipheriv(ENCRYPTED_SECRET_STORE_ALG, key, iv)
  const plaintext = Buffer.from(JSON.stringify(document), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    schemaVersion: ENCRYPTED_SECRET_STORE_SCHEMA,
    alg: ENCRYPTED_SECRET_STORE_ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

function decryptSecretStorePayload(envelope: EncryptedSecretStoreEnvelope, key: Buffer): Record<string, unknown> {
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('owner_secret_store_decryption_failed')
  }
  const decipher = createDecipheriv(ENCRYPTED_SECRET_STORE_ALG, key, iv)
  decipher.setAuthTag(tag)
  let plaintext: string
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('owner_secret_store_decryption_failed')
  }
  const parsed = JSON.parse(plaintext) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('owner_secret_store_decryption_failed')
  }
  return parsed as Record<string, unknown>
}

function secretStoreKeyPath(): string {
  const target = secretStorePath()
  return path.join(path.dirname(target), `${path.basename(target, path.extname(target))}.key.enc`)
}

/**
 * Initializes OS-backed envelope encryption (DPAPI/Keychain via Electron async
 * safeStorage protecting a 256-bit DEK) and transparently upgrades any existing
 * plaintext secret store on disk.
 */
export async function initializeOwnerOnlySecretStoreEncryption(port: AsyncSafeStoragePort): Promise<boolean> {
  if (!(await port.isAsyncEncryptionAvailable())) return false
  const keyFilePath = secretStoreKeyPath()
  let dek: Buffer
  if (existsSync(keyFilePath)) {
    const stat = lstatSync(keyFilePath, { bigint: true })
    if (!stat.isFile()) throw new Error('owner_secret_store_key_not_regular')
    try { ensureOwnerOnlyPermissions(keyFilePath, stat) } catch { /* Best-effort ACL recheck */ }
    const encrypted = readFileSync(keyFilePath)
    const decryptedRaw = await port.decryptStringAsync(encrypted)
    const hex = typeof decryptedRaw === 'string' ? decryptedRaw : decryptedRaw.result
    const candidate = Buffer.from(hex.trim(), 'hex')
    if (candidate.length !== 32) throw new Error('owner_secret_store_key_invalid')
    dek = candidate
  } else {
    dek = randomBytes(32)
    const encrypted = await port.encryptStringAsync(dek.toString('hex'))
    const tempKeyPath = path.join(path.dirname(keyFilePath), `.auth-key-${process.pid}-${randomUUID()}.tmp`)
    let fd: number | null = null
    try {
      fd = openSync(tempKeyPath, 'wx', 0o600)
      ensureOwnerOnlyPermissions(tempKeyPath)
      writeFileSync(fd, encrypted)
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tempKeyPath, keyFilePath)
      syncDirectoryBestEffort(path.dirname(keyFilePath))
    } finally {
      if (fd !== null) closeSync(fd)
      rmSync(tempKeyPath, { force: true })
      deleteOwnerOnlyPermissionProof(tempKeyPath)
    }
  }
  activeEncryptionKey = dek
  parsedDocument = undefined
  // Transparently migrate any existing plaintext auth.json to the encrypted envelope.
  const storeFile = secretStorePath()
  if (existsSync(storeFile)) {
    try {
      const rawText = readFileSync(storeFile, 'utf8').replace(/^\uFEFF/u, '')
      const rawParsed = JSON.parse(rawText) as unknown
      if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed) && !isEncryptedEnvelope(rawParsed as Record<string, unknown>)) {
        writeOwnerOnlySecretStoreDocument(rawParsed as Record<string, unknown>)
      }
    } catch {
      // Preserve unreadable/corrupt files for the normal read path's recovery backup.
    }
  }
  return true
}

function clearOwnerOnlyPermissionProofs() {
  ownerOnlyPermissionProofs.clear()
  parsedDocument = undefined
}

function deleteOwnerOnlyPermissionProof(targetPath: string) {
  ownerOnlyPermissionProofs.delete(targetPath)
}

function fileIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode, stat.uid, stat.gid].join(':')
}

function writeOwnerOnlyPermissionProof(targetPath: string, identity: string) {
  ownerOnlyPermissionProofs.delete(targetPath)
  ownerOnlyPermissionProofs.set(targetPath, identity)
  while (ownerOnlyPermissionProofs.size > OWNER_ONLY_PERMISSION_PROOF_MAX_ENTRIES) {
    const oldestPath = ownerOnlyPermissionProofs.keys().next().value
    if (typeof oldestPath !== 'string') break
    ownerOnlyPermissionProofs.delete(oldestPath)
  }
}

function configuredSecretStorePath(resolvedConfigDirectory?: string): string {
  if (secretStorePathOverride) return secretStorePathOverride
  return path.join(resolvedConfigDirectory ?? path.join(resolveAppStorageBaseDir(), '.config'), 'auth.json')
}

function secretStorePath(): string {
  const filePath = configuredSecretStorePath()
  if (!secretStorePathOverride) mkdirSync(path.dirname(filePath), { recursive: true })
  return filePath
}

/**
 * Main-internal identity for read caches. A synchronous config read can reuse
 * its just-resolved directory; actual secret reads and writes resolve their own
 * storage boundary through secretStorePath().
 */
export function resolveOwnerOnlySecretStorePath(resolvedConfigDirectory?: string): string {
  return configuredSecretStorePath(resolvedConfigDirectory)
}

function emptySecretStoreDocument(): Record<string, unknown> {
  return {
    schemaVersion: OWNER_SECRET_STORE_SCHEMA,
    providers: {},
    apiKeys: {},
    webSearchSecrets: [],
  }
}

function resolveWindowsPowerShell(): string {
  const windowsRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim()
  if (!windowsRoot || !path.win32.isAbsolute(windowsRoot)) {
    throw new Error('Windows system root is unavailable for secret-store ACL hardening.')
  }
  const executable = path.win32.join(
    windowsRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  if (!existsSync(executable) || !lstatSync(executable).isFile()) {
    throw new Error('Trusted Windows PowerShell is unavailable for secret-store ACL hardening.')
  }
  return executable
}

function hardenWindowsCurrentUserAcl(targetPath: string): void {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$target = [Environment]::GetEnvironmentVariable('HBS_OWNER_SECRET_ACL_TARGET', 'Process')",
    "if ([string]::IsNullOrWhiteSpace($target)) { throw 'Secret-store ACL target is unavailable.' }",
    '$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
    '$acl = New-Object System.Security.AccessControl.FileSecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$rule = New-Object System.Security.AccessControl.FileSystemAccessRule(',
    '  $identity.User,',
    '  [System.Security.AccessControl.FileSystemRights]::FullControl,',
    '  [System.Security.AccessControl.AccessControlType]::Allow',
    ')',
    '[void]$acl.AddAccessRule($rule)',
    '[System.IO.File]::SetAccessControl($target, $acl)',
  ].join('\n')
  execFileSync(resolveWindowsPowerShell(), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ], {
    encoding: 'utf8',
    env: { ...process.env, HBS_OWNER_SECRET_ACL_TARGET: targetPath },
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: WINDOWS_ACL_HARDENER_TIMEOUT_MS,
    windowsHide: true,
  })
}

let currentWindowsSid: string | undefined

function applyWindowsFileAcl(targetPath: string): void {
  const windowsRoot = process.env.SystemRoot
  if (windowsRoot && path.win32.isAbsolute(windowsRoot) && !/[?*]/u.test(targetPath)) {
    const system32 = path.join(windowsRoot, 'System32')
    const options = { encoding: 'utf8', windowsHide: true, timeout: WINDOWS_ACL_HARDENER_TIMEOUT_MS } as const
    try {
      if (!currentWindowsSid) {
        const user = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
        currentWindowsSid = /,"(S-1-(?:\d+-)*\d+)"\s*$/iu.exec(user)?.[1]
      }
      if (currentWindowsSid) {
        // Replace the complete DACL, including explicit grants, and protect it from inheritance.
        execFileSync(path.join(system32, 'cacls.exe'), [targetPath, '/L', `/S:D:P(A;;FA;;;${currentWindowsSid})`],
          { ...options, input: 'Y\r\n', stdio: ['pipe', 'ignore', 'pipe'] })
        const applied = execFileSync(path.join(system32, 'cacls.exe'), [targetPath, '/S'], options)
        const dacl = /"(D:[^"]+)"\s*$/u.exec(applied)?.[1]
        if (dacl === `D:P(A;;FA;;;${currentWindowsSid})` || dacl === `D:PAI(A;;FA;;;${currentWindowsSid})`) return
      }
    } catch { /* The PowerShell implementation also installs an exact protected DACL. */ }
  }
  hardenWindowsCurrentUserAcl(targetPath)
}

function ensureOwnerOnlyPermissions(targetPath: string, before = lstatSync(targetPath, { bigint: true })): string {
  if (!before.isFile()) throw new Error('owner_secret_store_not_regular')
  const identity = fileIdentity(before)
  if (ownerOnlyPermissionProofs.get(targetPath) === identity) {
    writeOwnerOnlyPermissionProof(targetPath, identity)
    return identity
  }
  if (credentialPlatform.fileProtection === 'windows-acl') {
    const hardener = windowsAclHardenerOverride ?? applyWindowsFileAcl
    hardener(targetPath)
  } else if ((before.mode & 0o777n) !== 0o600n && (before.mode & 0o777n) !== 0o400n) {
    chmodSync(targetPath, 0o600)
  }
  const hardened = fileIdentity(lstatSync(targetPath, { bigint: true }))
  writeOwnerOnlyPermissionProof(targetPath, hardened)
  return hardened
}

function backupCorruptSecretStore(targetPath: string): string {
  const backupPath = `${targetPath}.corrupt.${Date.now()}-${randomUUID()}`
  renameSync(targetPath, backupPath)
  syncDirectoryBestEffort(path.dirname(targetPath))
  try {
    ensureOwnerOnlyPermissions(backupPath)
  } catch (error) {
    console.warn('[OwnerOnlySecretStore] Corrupt backup ACL hardening failed:', error)
  }
  console.warn(`[OwnerOnlySecretStore] Corrupt secret store was preserved at ${backupPath}.`)
  return backupPath
}

export function readOwnerOnlySecretStoreDocument(): OwnerOnlySecretStoreDocument {
  const filePath = secretStorePath()
  let stat: BigIntStats
  try {
    stat = lstatSync(filePath, { bigint: true })
    if (!stat.isFile()) throw new Error('owner_secret_store_not_regular')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      parsedDocument = undefined
      return Object.freeze(emptySecretStoreDocument())
    }
    throw error
  }
  try {
    let identity: string | undefined
    try {
      identity = ensureOwnerOnlyPermissions(filePath, stat)
    } catch (error) {
      console.warn('[OwnerOnlySecretStore] Secret-store ACL hardening failed:', error)
    }
    if (identity && parsedDocument?.path === filePath && parsedDocument.identity === identity) {
      return Object.freeze(structuredClone(parsedDocument.value))
    }
    const contents = readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '')
    if (!contents.trim()) throw new SyntaxError('Secret store is empty.')
    const parsed = JSON.parse(contents) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Secret store root is not an object.')
    }
    let resolved = parsed as Record<string, unknown>
    if (isEncryptedEnvelope(resolved)) {
      if (!activeEncryptionKey) {
        throw new Error('owner_secret_store_locked')
      }
      resolved = decryptSecretStorePayload(resolved, activeEncryptionKey)
    }
    if (identity && identity === fileIdentity(lstatSync(filePath, { bigint: true }))) {
      parsedDocument = { path: filePath, identity, value: structuredClone(resolved) }
    }
    return Object.freeze(resolved)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    parsedDocument = undefined
    backupCorruptSecretStore(filePath)
    return Object.freeze(emptySecretStoreDocument())
  }
}

export function assertOwnerSecretStoreEncrypted(): void {
  if (!activeEncryptionKey) throw new Error('系统凭据加密尚未就绪。')
}

export function updateOwnerOnlySecretStoreDocument(
  updater: (current: OwnerOnlySecretStoreDocument) => Readonly<Record<string, unknown>>,
): OwnerOnlySecretStoreDocument {
  const next = updater(readOwnerOnlySecretStoreDocument())
  if (!next || typeof next !== 'object' || Array.isArray(next)) {
    throw new Error('Owner-only secret-store update must return an object.')
  }
  writeOwnerOnlySecretStoreDocument(next)
  return Object.freeze({ ...next })
}

export function hardenOwnerOnlySecretFile(targetPath: string): void {
  ensureOwnerOnlyPermissions(targetPath)
}

function writeOwnerOnlySecretStoreDocument(value: Readonly<Record<string, unknown>>): void {
  secretStoreWriteFailureOverride?.()
  const targetPath = secretStorePath()
  const temporaryPath = path.join(
    path.dirname(targetPath),
    `.auth-${process.pid}-${randomUUID()}.tmp`,
  )
  let descriptor: number | null = null
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600)
    ensureOwnerOnlyPermissions(temporaryPath)
    const persisted = activeEncryptionKey ? encryptSecretStorePayload(value, activeEncryptionKey) : value
    writeFileSync(descriptor, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8')
    fsyncSync(descriptor)
    const staged = fstatSync(descriptor, { bigint: true })
    closeSync(descriptor)
    descriptor = null
    renameSync(temporaryPath, targetPath)
    parsedDocument = undefined
    syncDirectoryBestEffort(path.dirname(targetPath))
    try {
      const installed = lstatSync(targetPath, { bigint: true })
      if (installed.isFile() && staged.ino !== 0n && installed.ino === staged.ino && installed.dev === staged.dev
        && installed.birthtimeNs === staged.birthtimeNs && installed.mode === staged.mode) {
        writeOwnerOnlyPermissionProof(targetPath, fileIdentity(installed))
      } else ensureOwnerOnlyPermissions(targetPath, installed)
    } catch (error) {
      console.warn('[OwnerOnlySecretStore] Final ACL recheck failed:', error)
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor)
    rmSync(temporaryPath, { force: true })
    deleteOwnerOnlyPermissionProof(temporaryPath)
  }
}

function syncDirectoryBestEffort(directory: string): void {
  let descriptor: number | undefined
  try {
    descriptor = openSync(directory, 'r')
    fsyncSync(descriptor)
  } catch {
    // Windows has no portable directory fsync; the staging file itself is
    // flushed before the same-directory atomic rename.
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // The committed file remains authoritative if cleanup fails.
      }
    }
  }
}

export const ownerOnlySecretStoreTestHooks = {
  secretStorePath,
  backupCorruptSecretStore,
  setSecretStorePath(pathOverride?: string) {
    secretStorePathOverride = pathOverride
    clearOwnerOnlyPermissionProofs()
  },
  setWindowsAclHardener(hardener?: (targetPath: string) => void) {
    windowsAclHardenerOverride = hardener
    clearOwnerOnlyPermissionProofs()
  },
  setWriteFailure(failure?: () => void) {
    secretStoreWriteFailureOverride = failure
  },
  setEncryptionKey(key?: Buffer) {
    activeEncryptionKey = key
    clearOwnerOnlyPermissionProofs()
  },
  permissionProofCount() {
    return ownerOnlyPermissionProofs.size
  },
}
