// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  promises as asyncFs,
} from 'fs'
import path from 'path'

export type ConfigStorePersistenceFailureReason =
  | 'config_store_corrupt'
  | 'config_store_unavailable'
  | 'config_store_write_failed'

export class ConfigStorePersistenceError extends Error {
  readonly reasonCode: ConfigStorePersistenceFailureReason
  override readonly cause?: unknown

  constructor(reasonCode: ConfigStorePersistenceFailureReason, cause?: unknown) {
    super(reasonCode)
    this.name = 'ConfigStorePersistenceError'
    this.reasonCode = reasonCode
    this.cause = cause
  }
}

export type ConfigDocumentReadResult =
  | Readonly<{ status: 'absent' }>
  | Readonly<{ status: 'valid'; raw: string; parsed: Record<string, unknown> }>
  | Readonly<{
      status: 'invalid'
      reason: 'corrupt' | 'unavailable'
      error?: unknown
    }>

let configDocumentReadCount = 0

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

export function readConfigDocument(configPath: string): ConfigDocumentReadResult {
  configDocumentReadCount += 1
  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT')) return Object.freeze({ status: 'absent' })
    return Object.freeze({
      status: 'invalid' as const,
      reason: 'unavailable' as const,
      error,
    })
  }
  try {
    const parsed = JSON.parse(stripUtf8Bom(raw)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Object.freeze({ status: 'invalid', reason: 'corrupt' })
    }
    return Object.freeze({
      status: 'valid',
      raw,
      parsed: parsed as Record<string, unknown>,
    })
  } catch (error) {
    return Object.freeze({
      status: 'invalid' as const,
      reason: 'corrupt' as const,
      error,
    })
  }
}

export const configFilePersistenceTestHooks = {
  configDocumentReadCount() {
    return configDocumentReadCount
  },
  resetConfigDocumentReadCount() {
    configDocumentReadCount = 0
  },
}

export function configStoreReadError(
  document: Extract<ConfigDocumentReadResult, { status: 'invalid' }>,
): ConfigStorePersistenceError {
  return new ConfigStorePersistenceError(
    document.reason === 'corrupt' ? 'config_store_corrupt' : 'config_store_unavailable',
    document.error,
  )
}

let temporaryFileSequence = 0

function createTemporaryPath(targetPath: string, purpose: 'write' | 'backup' | 'corrupt'): string {
  temporaryFileSequence += 1
  return path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${purpose}-${process.pid}-${Date.now()}-${temporaryFileSequence}.tmp`,
  )
}

function createCorruptBackupPath(targetPath: string): string {
  const timestamp = Date.now()
  const primary = `${targetPath}.corrupt.${timestamp}.json`
  if (!existsSync(primary)) return primary
  temporaryFileSequence += 1
  return `${targetPath}.corrupt.${timestamp}-${process.pid}-${temporaryFileSequence}.json`
}

function writeDurableTemporaryFile(targetPath: string, contents: string | Buffer): void {
  const descriptor = openSync(targetPath, 'wx', 0o600)
  try {
    if (typeof contents === 'string') {
      writeFileSync(descriptor, contents, { encoding: 'utf8' })
    } else {
      writeFileSync(descriptor, contents)
    }
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === code
}

function removeTemporaryFile(targetPath: string | undefined): void {
  if (!targetPath) return
  try {
    unlinkSync(targetPath)
  } catch (error) {
    if (!isNodeErrorCode(error, 'ENOENT')) {
      console.warn('[ConfigStore] 清理配置临时文件失败:', targetPath)
    }
  }
}

function syncDirectoryBestEffort(directory: string): void {
  let descriptor: number | undefined
  try {
    descriptor = openSync(directory, 'r')
    fsyncSync(descriptor)
  } catch {
    // Windows has no portable directory fsync; the staging files themselves
    // are flushed before either same-directory atomic rename.
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // The committed file remains authoritative if descriptor cleanup fails.
      }
    }
  }
}

export function replaceConfigDocumentAtomically(targetPath: string, contents: string): void {
  let temporaryPath: string | undefined
  try {
    temporaryPath = createTemporaryPath(targetPath, 'write')
    writeDurableTemporaryFile(temporaryPath, contents)
    renameSync(temporaryPath, targetPath)
    temporaryPath = undefined
    syncDirectoryBestEffort(path.dirname(targetPath))
  } catch (error) {
    if (error instanceof ConfigStorePersistenceError) throw error
    throw new ConfigStorePersistenceError('config_store_write_failed', error)
  } finally {
    removeTemporaryFile(temporaryPath)
  }
}

export function writeConfigDocumentAtomically(input: Readonly<{
  configPath: string
  backupPath: string
  contents: string
  /** Exact sanitized backup bytes used by legacy-secret migration. */
  backupContents?: string
}>): void {
  const current = readConfigDocument(input.configPath)
  if (current.status === 'invalid') {
    const backup = readConfigDocument(input.backupPath)
    if (backup.status !== 'valid') throw configStoreReadError(current)
  }

  let writeTemporaryPath: string | undefined
  let backupTemporaryPath: string | undefined
  let corruptTemporaryPath: string | undefined
  try {
    writeTemporaryPath = createTemporaryPath(input.configPath, 'write')
    writeDurableTemporaryFile(writeTemporaryPath, input.contents)

    const backupContents = input.backupContents
      ?? (current.status === 'valid' ? current.raw : undefined)
    if (backupContents !== undefined) {
      backupTemporaryPath = createTemporaryPath(input.backupPath, 'backup')
      writeDurableTemporaryFile(backupTemporaryPath, backupContents)
      renameSync(backupTemporaryPath, input.backupPath)
      backupTemporaryPath = undefined
    }

    if (current.status === 'invalid') {
      const corruptBytes = readFileSync(input.configPath)
      corruptTemporaryPath = createTemporaryPath(input.configPath, 'corrupt')
      writeDurableTemporaryFile(corruptTemporaryPath, corruptBytes)
      const corruptBackupPath = createCorruptBackupPath(input.configPath)
      renameSync(corruptTemporaryPath, corruptBackupPath)
      corruptTemporaryPath = undefined
      console.warn(`[ConfigStore] 覆盖前已保留损坏的主配置文件备份: ${corruptBackupPath}`)
    }

    renameSync(writeTemporaryPath, input.configPath)
    writeTemporaryPath = undefined
    syncDirectoryBestEffort(path.dirname(input.configPath))
  } catch (error) {
    if (error instanceof ConfigStorePersistenceError) throw error
    throw new ConfigStorePersistenceError('config_store_write_failed', error)
  } finally {
    removeTemporaryFile(writeTemporaryPath)
    removeTemporaryFile(backupTemporaryPath)
    removeTemporaryFile(corruptTemporaryPath)
  }
}

/** Stage durable bytes off Main, then publish only against the exact observed document. */
export async function writeConfigDocumentIfUnchanged(input: Readonly<{
  configPath: string
  backupPath: string
  expectedRaw: string | null
  contents: string
  canPublish: () => boolean
  /** Notify the owner immediately after publication, before yielding for directory sync. */
  onPublished?: () => void
}>): Promise<boolean> {
  let writeTemporaryPath: string | undefined
  let backupTemporaryPath: string | undefined
  const stage = async (target: string, contents: string) => {
    const file = await asyncFs.open(target, 'wx', 0o600)
    try { await file.writeFile(contents, 'utf8'); await file.sync() }
    finally { await file.close() }
  }
  try {
    writeTemporaryPath = createTemporaryPath(input.configPath, 'write')
    await stage(writeTemporaryPath, input.contents)
    if (input.expectedRaw !== null) {
      backupTemporaryPath = createTemporaryPath(input.backupPath, 'backup')
      await stage(backupTemporaryPath, input.expectedRaw)
    }
    const current = readConfigDocument(input.configPath)
    if (current.status === 'invalid') throw configStoreReadError(current)
    if ((current.status === 'valid' ? current.raw : null) !== input.expectedRaw) return false
    if (!input.canPublish()) return false
    // No await between the comparison and publication: synchronous settings
    // writers on Main cannot interleave and lose a newer setting or backup.
    if (backupTemporaryPath) {
      renameSync(backupTemporaryPath, input.backupPath)
      backupTemporaryPath = undefined
    }
    renameSync(writeTemporaryPath, input.configPath)
    writeTemporaryPath = undefined
    input.onPublished?.()
    let directory: Awaited<ReturnType<typeof asyncFs.open>> | undefined
    try { directory = await asyncFs.open(path.dirname(input.configPath), 'r'); await directory.sync() }
    catch { /* Same best-effort directory sync as the synchronous writer on Windows. */ }
    finally { await directory?.close().catch(() => {}) }
    return true
  } catch (error) {
    if (error instanceof ConfigStorePersistenceError) throw error
    throw new ConfigStorePersistenceError('config_store_write_failed', error)
  } finally {
    removeTemporaryFile(writeTemporaryPath)
    removeTemporaryFile(backupTemporaryPath)
  }
}
