// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { ExtensionOperationError, isExtensionRecord } from './extension-manifest'
import { inspectExtensionBundle, isMissingExtensionFile, readExtensionJson, readExtensionTextSync, removeExtensionPackageDirectory, renameExtensionPath, requireExtensionDirectory, writeExtensionJson } from './extension-files'

const LEGACY_JOURNAL = 'package-update.json'
const JOURNALS_DIRECTORY = 'package-updates'
const INSTALLATION_ID = /^[0-9a-f-]{36}$/u
interface ContentState { generation?: number; contentDigest?: string; installed?: boolean }
interface InstallationState extends ContentState { id: string }
interface PackageUpdate {
  schemaVersion: 1
  id: string
  candidate: string
  backup: string
  previous: ContentState
  next: ContentState
  committed?: true
}

export interface PackageRecoveryIssue {
  blocked: boolean
  message: string
}

function journalFor(id: string): string {
  return JOURNALS_DIRECTORY + '/' + id + '.json'
}

function journalOwner(value: unknown): string | undefined {
  return isExtensionRecord(value) && value.schemaVersion === 1 && typeof value.id === 'string' && INSTALLATION_ID.test(value.id)
    ? value.id : undefined
}

function parseUpdate(value: unknown, expectedId?: string): PackageUpdate {
  const validState = (state: unknown) => isExtensionRecord(state)
    && (state.generation === undefined || Number.isSafeInteger(state.generation) && Number(state.generation) >= 1)
    && (state.contentDigest === undefined || typeof state.contentDigest === 'string')
  const id = journalOwner(value)
  if (!isExtensionRecord(value) || !id || expectedId !== undefined && id !== expectedId
    || typeof value.candidate !== 'string' || !/^\.candidate-[0-9a-f-]{36}$/u.test(value.candidate)
    || typeof value.backup !== 'string' || !/^\.previous-[0-9a-f-]{36}$/u.test(value.backup)
    || !validState(value.previous) || !validState(value.next)
    || value.committed !== undefined && value.committed !== true) {
    throw new ExtensionOperationError('storage_invalid', 'The package update recovery record is invalid. Existing content and data have been retained.')
  }
  return value as unknown as PackageUpdate
}

async function readJournal(root: string, relative: string): Promise<unknown> {
  try { return await readExtensionJson(root, relative) }
  catch (error) { if (isMissingExtensionFile(error)) return; throw error }
}

/** The synchronous MCP boundary can continue admitting unrelated installations before startup recovery. */
export function hasUnrecoveredPackageUpdate(root: string, id: string): boolean {
  if (existsSync(path.join(root, journalFor(id)))) return true
  try {
    const owner = journalOwner(JSON.parse(readExtensionTextSync(root, LEGACY_JOURNAL)))
    return owner === undefined || owner === id
  } catch (error) {
    return !isMissingExtensionFile(error)
  }
}

async function directoryExists(directory: string): Promise<boolean> {
  try { await requireExtensionDirectory(directory); return true }
  catch (error) { if (isMissingExtensionFile(error)) return false; throw error }
}

/** The registry is the commit point. Until it names the new content, restart restores the old package. */
async function recoverUpdate(root: string, relative: string, update: PackageUpdate, state: ContentState | undefined): Promise<PackageRecoveryIssue | undefined> {
  const same = (target: ContentState) => state && state.generation === target.generation && state.contentDigest === target.contentDigest
  // Enable/disable and uninstall may follow a committed update whose old-code cleanup was deferred.
  const committed = !state ? update.committed === true
    : state.contentDigest === update.next.contentDigest && (state.generation ?? 0) >= (update.next.generation ?? 0)
  if (!committed && !same(update.previous)) throw new ExtensionOperationError('storage_invalid', 'Package recovery does not match the recorded installation generation. Recovery materials have been retained.')
  const packages = path.join(root, 'packages'), destination = path.join(packages, update.id)
  const candidate = path.join(packages, update.candidate), backup = path.join(packages, update.backup)
  if (committed && state?.installed) await requireExtensionDirectory(destination)
  if (committed && !state && await directoryExists(destination)) throw new ExtensionOperationError('storage_invalid', 'A retired installation still has package content; recovery materials have been retained.')
  if (!committed) {
    if (await directoryExists(backup)) {
      await removeExtensionPackageDirectory(packages, destination)
      await renameExtensionPath(backup, destination)
    } else if (!await directoryExists(destination)) {
      throw new ExtensionOperationError('storage_invalid', 'The previous package is unavailable; recovery materials and user data have been retained.')
    }
  }
  // Record the commit before cleaning disposable code. The registry entry may
  // subsequently disappear after a successful uninstall.
  try {
    if (committed && !update.committed) await writeExtensionJson(root, relative, { ...update, committed: true })
    await removeExtensionPackageDirectory(packages, candidate)
    await removeExtensionPackageDirectory(packages, backup)
    await fs.unlink(path.join(root, relative))
  } catch (error) {
    // Successful activation is not undone because Windows still holds disposable old code.
    if (committed) return { blocked: false, message: `The update is committed; old package cleanup will be retried: ${error instanceof Error ? error.message : String(error)}` }
    throw error
  }
}

function recoveryFailure(error: unknown): PackageRecoveryIssue {
  return { blocked: true, message: error instanceof Error ? error.message : String(error) }
}

/** Recover each independently; leave an unverified journal and its package material in place. */
export async function recoverExtensionPackageUpdates(
  root: string, installations: readonly InstallationState[], ownerUnverified: (id: string) => boolean,
): Promise<Map<string, PackageRecoveryIssue>> {
  const issues = new Map<string, PackageRecoveryIssue>()
  let legacy: unknown
  let unknownLegacy: Error | undefined
  try {
    legacy = await readJournal(root, LEGACY_JOURNAL)
  } catch (error) {
    unknownLegacy = error instanceof Error ? error : new Error(String(error))
  }
  if (legacy !== undefined) {
    const id = journalOwner(legacy)
    if (id === undefined) {
      unknownLegacy = new Error('The previous package update record has no readable installation identity.')
    } else if (!ownerUnverified(id)) {
      try {
        const issue = await recoverUpdate(root, LEGACY_JOURNAL, parseUpdate(legacy, id), installations.find(item => item.id === id))
        if (issue) issues.set(id, issue)
      } catch (error) { issues.set(id, recoveryFailure(error)) }
    }
  }

  const journalDirectory = path.join(root, JOURNALS_DIRECTORY)
  let names: string[] = []
  try {
    await requireExtensionDirectory(journalDirectory)
    names = await fs.readdir(journalDirectory)
  } catch (error) {
    if (!isMissingExtensionFile(error)) unknownLegacy ??= error instanceof Error ? error : new Error(String(error))
  }
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : ''
    if (!INSTALLATION_ID.test(id) || issues.get(id)?.blocked || ownerUnverified(id)) continue
    const issue = await recoverExtensionPackageUpdate(root, id, installations.find(item => item.id === id))
    if (issue) issues.set(id, issue)
  }
  // Unscoped recovery material may predate an interrupted scoped update. Let
  // the known owner finish recovery before verifying active bytes.
  if (unknownLegacy) await verifyAfterUnscopedJournal(root, installations, issues, unknownLegacy)
  return issues
}

async function verifyAfterUnscopedJournal(root: string, installations: readonly InstallationState[], issues: Map<string, PackageRecoveryIssue>, error: Error): Promise<void> {
  console.warn('[Extensions] Unscoped package recovery material was retained:', error)
  for (const item of installations) {
    if (!item.installed || issues.get(item.id)?.blocked) continue
    try {
      const inspected = await inspectExtensionBundle(path.join(root, 'packages', item.id))
      if (!item.contentDigest || inspected.contentDigest === item.contentDigest) continue
    } catch { /* The committed bytes could not be verified. */ }
    issues.set(item.id, { blocked: true, message: 'Package content could not be verified against the registry. Recovery materials have been retained.' })
  }
}

export async function recoverExtensionPackageUpdate(root: string, id: string, state: ContentState | undefined): Promise<PackageRecoveryIssue | undefined> {
  const relative = journalFor(id)
  try {
    const value = await readJournal(root, relative)
    if (value === undefined) return
    return await recoverUpdate(root, relative, parseUpdate(value, id), state)
  } catch (error) { return recoveryFailure(error) }
}

/** Called only after all old holders have checkpointed/stopped; no registry lock spans file I/O. */
export async function switchExtensionPackage(root: string, id: string, candidate: string, previous: ContentState, next: ContentState): Promise<void> {
  const relative = journalFor(id)
  if (await readJournal(root, relative) !== undefined) throw new ExtensionOperationError('unavailable', 'An earlier update of this package still has recovery material to clean up. Retry after the file is released.')
  const packages = path.join(root, 'packages'), destination = path.join(packages, id)
  const backupName = `.previous-${randomUUID()}`
  await writeExtensionJson(root, relative, { schemaVersion: 1, id, candidate: path.basename(candidate), backup: backupName,
    previous: { generation: previous.generation, contentDigest: previous.contentDigest }, next: { generation: next.generation, contentDigest: next.contentDigest } })
  await requireExtensionDirectory(destination)
  await requireExtensionDirectory(candidate)
  await renameExtensionPath(destination, path.join(packages, backupName))
  await renameExtensionPath(candidate, destination)
}
