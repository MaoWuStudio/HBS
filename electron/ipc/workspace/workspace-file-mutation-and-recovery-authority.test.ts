// SPDX-License-Identifier: MPL-2.0
import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  maxRecoveryRecords: undefined as number | undefined,
  mockPathAuxServices: false,
  resourceIndexUnavailable: false,
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: { getPath: () => process.cwd(), isPackaged: false },
}).electronMock)

vi.mock('../../services/config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/config/config-store')>(),
  loadConfig: () => ({ trashSettings: { fileRecoveryMaxRecords: state.maxRecoveryRecords } }),
}))

vi.mock('../../services/workspace/recent-work/workspace-recent-work-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/recent-work/workspace-recent-work-service')>()
  return {
    ...actual,
    WorkspaceRecentWorkService: class extends actual.WorkspaceRecentWorkService {
      override recordPathMutationRecentWork(...args: Parameters<InstanceType<typeof actual.WorkspaceRecentWorkService>['recordPathMutationRecentWork']>) {
        if (state.mockPathAuxServices) return
        return super.recordPathMutationRecentWork(...args)
      }
      override recordFileRecoverySnapshotRecentWork(...args: Parameters<InstanceType<typeof actual.WorkspaceRecentWorkService>['recordFileRecoverySnapshotRecentWork']>) {
        if (state.mockPathAuxServices) return
        return super.recordFileRecoverySnapshotRecentWork(...args)
      }
      override recordFileRecoveryRestoreRecentWork(...args: Parameters<InstanceType<typeof actual.WorkspaceRecentWorkService>['recordFileRecoveryRestoreRecentWork']>) {
        if (state.mockPathAuxServices) return
        return super.recordFileRecoveryRestoreRecentWork(...args)
      }
    },
  }
})

vi.mock('../../services/workspace/resources/resource-index-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/workspace/resources/resource-index-store')>()
  return {
    ...actual,
    getResourceIndexStore: () => {
      if (!state.mockPathAuxServices) return actual.getResourceIndexStore()
      if (state.resourceIndexUnavailable) throw new Error('resource index unavailable')
      return { findSourceResourceByAbsolutePath: () => null, listSourceResources: () => [], upsertSourceResource: vi.fn() } as never
    },
  }
})

import { releaseMainWorkspaceToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainOwnedWorkspaceContext,
} from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort, type WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { captureWorkspaceRecoverySource } from '../../services/workspace/recovery/workspace-recovery-filesystem-authority'
import { installWorkspaceSidecarAuthorityHost } from '../../services/workspace/sidecars/workspace-sidecar-authority-port'
import { WorkspaceManager } from '../../services/workspace/workspace-manager'

const artifactsRoot = path.resolve('.tmp/test-artifacts')
const cleanup: Array<() => void | Promise<void>> = []
const activePorts: Array<() => void> = []

function releaseActivePorts() {
  for (const release of activePorts.splice(0).reverse()) release()
}

function createTempArtifactDir(prefix: string) {
  fs.mkdirSync(artifactsRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(artifactsRoot, prefix))
  cleanup.push(async () => {
    const target = path.resolve(root)
    if (path.dirname(target) !== artifactsRoot) throw new Error('Unexpected workspace authority cleanup target')
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
  })
  return root
}

function createRecoveryHarness(
  label: string,
  wrapPort?: (port: WorkspaceFilesystemAuthorityPort) => WorkspaceFilesystemAuthorityPort,
) {
  releaseActivePorts()
  const root = createTempArtifactDir(`hbs-recovery-${label}-`)
  const outside = createTempArtifactDir(`hbs-recovery-${label}-outside-`)
  const workspace = { id: `workspace-recovery-${label}`, name: 'Recovery workspace', path: fs.realpathSync.native(root), branch: 'main' }
  const dependencies = { loadWorkspaces: () => [workspace] }
  const basePort = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
  activePorts.push(installWorkspaceFilesystemAuthorityPort(wrapPort?.(basePort) ?? basePort))
  activePorts.push(installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies)))
  const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: 'workspace-write', sessionId: `session-recovery-${label}` })
  activePorts.push(() => releaseMainWorkspaceToolExecutionContext(context))
  return { root: workspace.path, outside, workspace, context, dependencies, manager: new WorkspaceManager() }
}

function failTargetHardLink(targetPath: string, code: string) {
  const originalLink = fs.linkSync
  vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
    if (path.resolve(String(destination)) === targetPath) throw Object.assign(new Error(`link failed: ${code}`), { code })
    return originalLink(source, destination)
  })
}

describe('WorkspaceManager file recovery authority', () => {
  afterEach(async () => {
    releaseActivePorts()
    vi.restoreAllMocks()
    state.maxRecoveryRecords = undefined
    state.mockPathAuxServices = false
    state.resourceIndexUnavailable = false
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  it('uses system trash on unreadable recovery index and captures oversized files and large directories', async () => {
    const h1 = createRecoveryHarness('system-trash')
    const source = path.join(h1.root, 'note.txt')
    fs.writeFileSync(source, 'user file')
    h1.manager.createRecoverySnapshot(h1.root, 'note.txt', 'write')
    const index = path.join(h1.root, '.hongbaoshu', 'file-recovery', 'index.json')
    fs.writeFileSync(index, 'bad index')
    vi.mocked(shell.trashItem).mockImplementationOnce(async absolutePath => fs.unlinkSync(absolutePath))
    const deleted = await h1.manager.deleteEntry(h1.root, 'note.txt')
    expect(deleted).toMatchObject({ operation: 'delete', permanent: false })
    expect(deleted.diagnostics).toContainEqual({ kind: 'file-recovery', message: 'workspace_file_recovery_index_unavailable' })
    expect(fs.existsSync(source)).toBe(false)
    expect(fs.readFileSync(index, 'utf8')).toBe('bad index')

    const h2 = createRecoveryHarness('large-replacement')
    const victim = path.join(h2.root, 'large.bin')
    const size = 64 * 1024 * 1024 + 16
    fs.writeFileSync(victim, 'previous')
    fs.truncateSync(victim, size)
    h2.manager.createFile(h2.root, 'large.bin', 'replacement', { collisionStrategy: 'replace' })
    const record = h2.manager.listFileRecoveryItems(h2.root, h2.context).items.find(item => item.path === 'large.bin' && item.beforeState === 'exists')
    expect(record).toMatchObject({ snapshotAvailable: true, byteLength: size })
    expect(fs.statSync(record!.snapshotAbsolutePath!).size).toBe(size)

    const h3 = createRecoveryHarness('large-folder')
    const directory = path.join(h3.root, 'many-files')
    fs.mkdirSync(directory)
    for (let i = 0; i < 3001; i += 1) fs.writeFileSync(path.join(directory, `${i}.txt`), '')
    const capture = captureWorkspaceRecoverySource({ context: h3.context, sourceAbsolutePath: directory })
    expect(capture.fileCount).toBe(3001)
    expect(capture.entries).toHaveLength(3002)
  }, 25_000)

  it('yields Main during directory deletion snapshot and rechecks revoked authority before mutating source', async () => {
    let copied = 0
    let sourceDirectories = 0
    const { root, manager } = createRecoveryHarness('trash-directory-transfer', port => ({
      ...port,
      async readHostReadableDirectorySnapshotAsync(input) { sourceDirectories++; return port.readHostReadableDirectorySnapshotAsync(input) },
      async copyHostAuthorizedFileAsync(input) { copied++; return port.copyHostAuthorizedFileAsync(input) },
    }))
    const folder = path.join(root, 'sources')
    fs.mkdirSync(folder)
    for (let i = 0; i < 24; i++) fs.writeFileSync(path.join(folder, `entry-${i}.txt`), String(i))
    const trash = vi.mocked(shell.trashItem).mockImplementationOnce(async (target) => {
      expect(target).toBe(folder)
      expect(copied).toBe(24)
      expect(sourceDirectories).toBeGreaterThan(0)
      await fs.promises.rename(folder, path.join(root, 'simulated-trash'))
    })
    let finished = false
    const otherTask = new Promise<boolean>(resolve => setImmediate(() => resolve(finished)))
    const deletion = manager.deleteEntry(root, 'sources').then(result => { finished = true; return result })
    expect(await otherTask).toBe(false)
    expect((await deletion).recoveryId).toBeTruthy()
    expect(trash).toHaveBeenCalled()

    for (const permanent of [false, true]) {
      let enteredFinalPreflight = false
      const revoked = createRecoveryHarness(`revoked-delete-${permanent}`, port => ({
        ...port,
        async trashHostAuthorizedPath(input) {
          enteredFinalPreflight = true
          setImmediate(() => releaseMainWorkspaceToolExecutionContext(input.context))
          return port.trashHostAuthorizedPath(input)
        },
        async removeHostAuthorizedPathAsync(input) {
          enteredFinalPreflight = true
          setImmediate(() => releaseMainWorkspaceToolExecutionContext(input.context))
          return port.removeHostAuthorizedPathAsync(input)
        },
      }))
      const src = path.join(revoked.root, 'sources')
      fs.mkdirSync(src)
      for (let i = 0; i < 24; i++) fs.writeFileSync(path.join(src, `entry-${i}.txt`), String(i))
      const callsBefore = vi.mocked(shell.trashItem).mock.calls.length
      await expect(revoked.manager.deleteEntry(revoked.root, 'sources', { permanent })).rejects.toThrow()
      expect(enteredFinalPreflight).toBe(true)
      expect(vi.mocked(shell.trashItem).mock.calls).toHaveLength(callsBefore)
      expect(fs.readdirSync(src)).toHaveLength(24)
    }
  })

  it.each([false, true])('commits checked receipts per restored file and reopens when final group fold fails=%s', async (interrupt) => {
    let groupActive = false
    let indexWrites = 0
    let receiptWrites = 0
    const { root, context, manager } = createRecoveryHarness('group-receipts', port => ({
      ...port,
      writeHostAuthorizedFile(input) {
        const name = path.basename(input.target.absolutePath)
        if (groupActive && name === 'index.json' && input.target.absolutePath.includes('file-recovery')) {
          indexWrites++
          if (interrupt && indexWrites === 2) throw new Error('interrupted before group fold')
        }
        if (groupActive && name.startsWith('restore-') && name.endsWith('.json')) receiptWrites++
        return port.writeHostAuthorizedFile(input)
      },
    }))
    for (const name of ['first.txt', 'second.txt', 'third.txt']) {
      manager.createFile(root, name, 'created', { context: { operationGroupId: 'group' } })
    }
    const stale = manager.listFileRecoveryItems(root, context).items
    groupActive = true
    const result = await manager.restoreFileRecoveryGroup(root, 'operationGroupId', 'group', { executionContext: context })
    expect(result.skipped).toEqual([])
    expect(result.restored).toHaveLength(3)
    expect(indexWrites).toBe(2)
    expect(receiptWrites).toBe(6)
    groupActive = false
    expect(manager.listFileRecoveryItems(root, context).items.every(row => row.restoredAt)).toBe(true)
    for (const row of stale) expect(() => manager.restoreFileRecoveryItem(root, row.id, { executionContext: context })).toThrow('already been restored')
  })

  it('coordinates competing group/single restores, concurrent redos, mid-flight changes, and interrupted replacement receipts', async () => {
    const intents: Array<{ id: string; filename: string }> = []
    const h1 = createRecoveryHarness('group-competing', port => ({
      ...port,
      writeHostAuthorizedFile(input) {
        const res = port.writeHostAuthorizedFile(input)
        if (input.content.toString().includes('"phase":"intent"')) {
          intents.push({ id: path.basename(path.dirname(input.target.absolutePath)), filename: path.basename(input.target.absolutePath) })
        }
        return res
      },
    }))
    for (const name of ['a', 'b', 'c', 'd', 'e']) h1.manager.createFile(h1.root, name, 'original', { context: { operationGroupId: 'group' } })
    const opts = { executionContext: h1.context }
    const first = h1.manager.restoreFileRecoveryGroup(h1.root, 'operationGroupId', 'group', opts)
    const remaining = h1.manager.listFileRecoveryItems(h1.root, h1.context).items.filter(row => !row.restoredAt)
    expect(remaining).toHaveLength(4)
    const single = h1.manager.restoreFileRecoveryItem(h1.root, remaining[0]!.id, opts)
    const second = h1.manager.restoreFileRecoveryGroup(h1.root, 'operationGroupId', 'group', opts)
    const runs = await Promise.all([first, second])
    expect(new Set([single, ...runs.flatMap(run => run.restored)].map(row => row.recoveryId)).size).toBe(5)
    expect(intents).toHaveLength(5)
    expect(new Set(intents.map(intent => intent.filename)).size).toBe(1)

    const h2 = createRecoveryHarness('group-concurrent-redo')
    for (const name of ['a', 'b', 'c']) h2.manager.createFile(h2.root, name, 'original', { context: { operationGroupId: 'group' } })
    const run = h2.manager.restoreFileRecoveryGroup(h2.root, 'operationGroupId', 'group', { executionContext: h2.context })
    const selected = h2.manager.listFileRecoveryItems(h2.root, h2.context).items.find(row => !row.restoredAt)!
    h2.manager.redoFileRecoveryItem(h2.root, selected.id, { executionContext: h2.context, collisionStrategy: 'replace' })
    const redoRes = await run
    expect(redoRes.skipped).toContainEqual(expect.objectContaining({ id: selected.id, reason: 'workspace_file_recovery_index_changed' }))
    expect(fs.readFileSync(path.join(h2.root, selected.path), 'utf8')).toBe('original')

    for (const change of ['edited-index', 'revoked-context'] as const) {
      let interruptedId = ''
      let indexPath = ''
      let revoke: () => void
      const h3 = createRecoveryHarness(`group-change-${change}`, port => ({
        ...port,
        writeHostAuthorizedFile(input) {
          const res = port.writeHostAuthorizedFile(input)
          if (!interruptedId && path.basename(input.target.absolutePath).startsWith('restore-') && input.content.toString().includes('"phase":"intent"')) {
            interruptedId = path.basename(path.dirname(input.target.absolutePath))
            if (change === 'revoked-context') revoke()
            else {
              const rows = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Array<Record<string, unknown>>
              rows.find(row => row.id === interruptedId)!.independentField = 'keep'
              fs.writeFileSync(indexPath, JSON.stringify(rows))
            }
          }
          return res
        },
      }))
      indexPath = path.join(h3.root, '.hongbaoshu', 'file-recovery', 'index.json')
      revoke = () => releaseMainWorkspaceToolExecutionContext(h3.context)
      for (const name of ['a.txt', 'b.txt']) h3.manager.createFile(h3.root, name, 'original', { context: { operationGroupId: 'group' } })
      const changedRes = await h3.manager.restoreFileRecoveryGroup(h3.root, 'operationGroupId', 'group', { executionContext: h3.context })
      const failed = changedRes.skipped.find(row => row.id === interruptedId)!
      expect(fs.readFileSync(path.join(h3.root, failed.path), 'utf8')).toBe('original')
      if (change === 'edited-index') expect(fs.readFileSync(indexPath, 'utf8')).toContain('"independentField": "keep"')
      else expect(changedRes.restored).toHaveLength(0)
    }

    let interrupted = false
    const h4 = createRecoveryHarness('group-interrupted-copy', port => ({
      ...port,
      writeHostAuthorizedFile(input) {
        if (!interrupted && path.basename(input.target.absolutePath).startsWith('restore-') && input.content.toString().includes('"phase":"complete"')) {
          interrupted = true
          throw new Error('crash before completion receipt')
        }
        return port.writeHostAuthorizedFile(input)
      },
    }))
    for (const name of ['one.txt', 'two.txt']) {
      fs.writeFileSync(path.join(h4.root, name), 'before')
      await h4.manager.writeFileAsync(h4.root, name, 'after', undefined, { operationGroupId: 'group' })
    }
    const crashed = await h4.manager.restoreFileRecoveryGroup(h4.root, 'operationGroupId', 'group', { executionContext: h4.context, collisionStrategy: 'replace' })
    expect(interrupted).toBe(true)
    const { id, path: filename } = crashed.skipped[0]!
    fs.writeFileSync(path.join(h4.root, filename), 'independent edit')
    const reopened = new WorkspaceManager()
    expect(reopened.listFileRecoveryItems(h4.root, h4.context).items.find(row => row.id === id)).toMatchObject({ beforeState: 'unavailable' })
    for (const action of ['restoreFileRecoveryItem', 'redoFileRecoveryItem'] as const) {
      expect(() => reopened[action](h4.root, id, { executionContext: h4.context, collisionStrategy: 'replace' })).toThrow('未写入完成回执')
    }
    expect(fs.readFileSync(path.join(h4.root, filename), 'utf8')).toBe('independent edit')
  })

  it('tracks async receipts, unavailable redo snapshots, malformed/missing index resilience, and selective/partial/CAS deletion', async () => {
    let indexWrites = 0
    const h1 = createRecoveryHarness('async-receipt', port => ({
      ...port,
      async writeHostAuthorizedFileAsync(input) {
        if (input.target.absolutePath.endsWith('index.json')) indexWrites++
        return port.writeHostAuthorizedFileAsync(input)
      },
    }))
    fs.writeFileSync(path.join(h1.root, 'note.txt'), 'before')
    const saved = await h1.manager.writeFileAsync(h1.root, 'note.txt', 'after')
    expect(indexWrites).toBe(1)
    const rec = h1.manager.listFileRecoveryItems(h1.root, h1.context).items.find(i => i.id === saved.recoveryId)!
    expect(fs.readFileSync(rec.snapshotAbsolutePath!, 'utf8')).toBe('before')
    expect(fs.readFileSync(rec.afterSnapshotAbsolutePath!, 'utf8')).toBe('after')
    fs.unlinkSync(rec.afterSnapshotAbsolutePath!)
    expect(h1.manager.listFileRecoveryItems(h1.root, h1.context).items[0]).toMatchObject({ snapshotAvailable: true, afterSnapshotAvailable: false })

    const h2 = createRecoveryHarness('redo-unavailable', port => ({
      ...port,
      copyHostAuthorizedFile: input => {
        if (input.target.absolutePath.split(path.sep).includes('payload-after')) throw Object.assign(new Error('Test disk is full'), { code: 'ENOSPC' })
        return port.copyHostAuthorizedFile(input)
      },
    }))
    fs.writeFileSync(path.join(h2.root, 'note.txt'), 'before')
    const redoSaved = h2.manager.writeFile(h2.root, 'note.txt', 'after')
    expect(h2.manager.listFileRecoveryItems(h2.root, h2.context).items.find(i => i.id === redoSaved.recoveryId))
      .toMatchObject({ snapshotAvailable: true, afterSnapshotAvailable: false, afterUnavailableReason: 'Test disk is full' })

    for (const indexState of ['malformed', 'missing'] as const) {
      const h3 = createRecoveryHarness(`index-${indexState}`)
      fs.writeFileSync(path.join(h3.root, 'edited.txt'), 'old content')
      const orig = h3.manager.createRecoverySnapshot(h3.root, 'edited.txt', 'write')!
      const index = path.join(h3.root, '.hongbaoshu', 'file-recovery', 'index.json')
      if (indexState === 'malformed') fs.writeFileSync(index, '{ incomplete')
      else fs.unlinkSync(index)
      const res = h3.manager.writeFile(h3.root, 'edited.txt', 'new content')
      expect(res.content).toBe('new content')
      expect(fs.readFileSync(path.join(h3.root, orig.snapshotRelativePath!), 'utf8')).toBe('old content')
      if (indexState === 'malformed') {
        expect(res.recoveryId).toBeUndefined()
        expect(() => h3.manager.clearFileRecoveryItems(h3.root, undefined, h3.context)).toThrow('workspace_file_recovery_index_unavailable')
      } else expect(res.recoveryId).toBeTruthy()
    }

    let lockedItem: string | undefined
    const h4 = createRecoveryHarness('delete-selected-partial', port => ({
      ...port,
      removeHostAuthorizedPath: input => {
        if (input.target.absolutePath === lockedItem) throw new Error('payload is busy')
        return port.removeHostAuthorizedPath(input)
      },
    }))
    fs.writeFileSync(path.join(h4.root, 'one.txt'), 'first')
    fs.writeFileSync(path.join(h4.root, 'two.txt'), 'second')
    const f1 = h4.manager.createRecoverySnapshot(h4.root, 'one.txt', 'delete')!
    const f2 = h4.manager.createRecoverySnapshot(h4.root, 'two.txt', 'delete')!
    lockedItem = path.join(h4.root, '.hongbaoshu', 'file-recovery', 'items', f2.id)
    expect(h4.manager.deleteFileRecoveryItems(h4.root, [f1.id, f2.id], undefined, h4.context)).toEqual({ deleted: 1, failures: [{ id: f2.id, message: 'payload is busy' }] })
    expect(fs.existsSync(f1.snapshotAbsolutePath!)).toBe(false)
    expect(() => h4.manager.deleteFileRecoveryItems(h4.root, ['missing', f2.id], undefined, h4.context)).toThrow('Recovery item not found')
    lockedItem = undefined
    expect(h4.manager.deleteFileRecoveryItems(h4.root, [f2.id], undefined, h4.context)).toEqual({ deleted: 1 })

    // Preserves malformed sibling records and keeps concurrent CAS index writes
    const h5 = createRecoveryHarness('one-bad-record')
    fs.writeFileSync(path.join(h5.root, 'good.txt'), 'recover')
    fs.writeFileSync(path.join(h5.root, 'unknown.txt'), 'preserve')
    const good = h5.manager.createRecoverySnapshot(h5.root, 'good.txt', 'delete')!
    const unknown = h5.manager.createRecoverySnapshot(h5.root, 'unknown.txt', 'delete')!
    const broken = `${JSON.stringify({ ...unknown, path: '../outside.txt', futureField: { unknown: 'escaping [],} "\\' } }).slice(0, -1)},"futureInteger":9007199254740993}`
    const h5Index = path.join(h5.root, '.hongbaoshu', 'file-recovery', 'index.json')
    fs.writeFileSync(h5Index, `[${JSON.stringify(good)},${broken}]`)
    fs.unlinkSync(path.join(h5.root, 'good.txt'))
    expect(h5.manager.restoreFileRecoveryItem(h5.root, good.id, { executionContext: h5.context })).toMatchObject({ operation: 'restore' })
    expect(h5.manager.clearFileRecoveryItems(h5.root, undefined, h5.context)).toEqual({ deleted: 1 })
    expect(fs.readFileSync(h5Index, 'utf8')).toBe(`[\n${broken}\n]`)
    expect(fs.readFileSync(unknown.snapshotAbsolutePath!, 'utf8')).toBe('preserve')

    let addConcurrent: (() => void) | undefined
    const h6 = createRecoveryHarness('cas', port => ({
      ...port,
      copyHostAuthorizedFile: input => { if (input.target.absolutePath === path.join(h6.root, 'target.txt')) addConcurrent?.(); return port.copyHostAuthorizedFile(input) },
      removeHostAuthorizedPath: input => { if (input.target.absolutePath.includes(`${path.sep}file-recovery${path.sep}items${path.sep}`)) addConcurrent?.(); return port.removeHostAuthorizedPath(input) },
    }))
    fs.writeFileSync(path.join(h6.root, 'target.txt'), 'source')
    const casRec = h6.manager.createRecoverySnapshot(h6.root, 'target.txt', 'delete')!
    fs.unlinkSync(path.join(h6.root, 'target.txt'))
    const h6Index = path.join(h6.root, '.hongbaoshu', 'file-recovery', 'index.json')
    const append = (id: string) => {
      const prev = JSON.parse(fs.readFileSync(h6Index, 'utf8')) as unknown[]
      fs.writeFileSync(h6Index, JSON.stringify([...prev, { ...casRec, id }]))
      addConcurrent = undefined
    }
    addConcurrent = () => append('new-during-restore')
    expect(h6.manager.restoreFileRecoveryItem(h6.root, casRec.id, { executionContext: h6.context })).toMatchObject({ operation: 'restore' })
    addConcurrent = () => append('new-during-delete')
    expect(() => h6.manager.deleteFileRecoveryItems(h6.root, [casRec.id], undefined, h6.context)).toThrow('workspace_file_recovery_index_changed')
    expect(h6.manager.deleteFileRecoveryItems(h6.root, [casRec.id], undefined, h6.context)).toEqual({ deleted: 1 })
    expect(h6.manager.listFileRecoveryItems(h6.root, h6.context).items.map(item => item.id)).toEqual(['new-during-restore', 'new-during-delete'])
  })

  it('retries retired payload cleanup safely and blocks symlink/junction escapes and parent rebounds', async () => {
    state.maxRecoveryRecords = 20
    let retiredPath: string | undefined
    let locked = true
    const h1 = createRecoveryHarness('retired-payload', port => ({
      ...port,
      removeHostAuthorizedPath: input => {
        if (locked && input.target.absolutePath === retiredPath) throw Object.assign(new Error('test payload locked'), { code: 'EBUSY' })
        return port.removeHostAuthorizedPath(input)
      },
    }))
    fs.writeFileSync(path.join(h1.root, 'old.txt'), 'old')
    const old = h1.manager.createRecoverySnapshot(h1.root, 'old.txt', 'delete')!
    retiredPath = path.join(h1.root, '.hongbaoshu', 'file-recovery', 'items', old.id)
    fs.writeFileSync(path.join(h1.root, 'restore.txt'), 'restore')
    const restoreRec = h1.manager.createRecoverySnapshot(h1.root, 'restore.txt', 'delete')!
    const h1Index = path.join(h1.root, '.hongbaoshu', 'file-recovery', 'index.json')
    fs.writeFileSync(h1Index, JSON.stringify([restoreRec, ...Array.from({ length: 19 }, (_, i) => ({ ...restoreRec, id: `retained-${i}` })), old]))
    fs.unlinkSync(path.join(h1.root, 'restore.txt'))
    expect(h1.manager.restoreFileRecoveryItem(h1.root, restoreRec.id, { executionContext: h1.context })).toMatchObject({ operation: 'restore' })
    expect(fs.existsSync(retiredPath)).toBe(true)
    locked = false
    const reopened = new WorkspaceManager()
    const moved = `${retiredPath}-original`
    fs.renameSync(retiredPath, moved)
    fs.mkdirSync(retiredPath)
    fs.writeFileSync(path.join(retiredPath, 'unrelated'), 'retained')
    expect(reopened.deleteFileRecoveryItems(h1.root, ['retained-0'], undefined, h1.context)).toEqual({ deleted: 1 })
    expect(fs.readFileSync(path.join(retiredPath, 'unrelated'), 'utf8')).toBe('retained')
    fs.renameSync(retiredPath, `${retiredPath}-unrelated`)
    fs.renameSync(moved, retiredPath)
    expect(reopened.deleteFileRecoveryItems(h1.root, ['retained-1'], undefined, h1.context)).toEqual({ deleted: 1 })
    expect(fs.existsSync(retiredPath)).toBe(false)

    // Junction/symlink escapes on restore & source capture
    const h2 = createRecoveryHarness('restore-junction')
    const victim = path.join(h2.root, 'victim')
    fs.mkdirSync(victim)
    fs.writeFileSync(path.join(victim, 'inside.txt'), 'inside')
    const outsideSentinel = path.join(h2.outside, 'outside.txt')
    fs.writeFileSync(outsideSentinel, 'do-not-touch')
    const snap = h2.manager.createRecoverySnapshot(h2.root, 'victim', 'delete')!
    await fs.promises.rm(victim, { recursive: true, force: false })
    await fs.promises.symlink(h2.outside, victim, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      expect(() => h2.manager.restoreFileRecoveryItem(h2.root, snap.id, { collisionStrategy: 'replace', executionContext: h2.context }))
        .toThrow(/reparse|symbolic|outside|canonical/iu)
      expect(fs.readFileSync(outsideSentinel, 'utf8')).toBe('do-not-touch')
    } finally { fs.unlinkSync(victim) }

    const h3 = createRecoveryHarness('source-junction')
    const v3 = path.join(h3.root, 'victim')
    fs.mkdirSync(v3)
    fs.writeFileSync(path.join(v3, 'inside.txt'), 'inside')
    fs.writeFileSync(path.join(h3.outside, 'outside.txt'), 'do-not-copy')
    const linked = path.join(v3, 'linked')
    fs.symlinkSync(h3.outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      expect(() => h3.manager.createRecoverySnapshot(h3.root, 'victim', 'delete')).toThrow(/reparse|symbolic|junction|canonical|unsupported/iu)
      expect(fs.existsSync(path.join(h3.root, '.hongbaoshu', 'file-recovery', 'index.json'))).toBe(false)
    } finally { fs.unlinkSync(linked) }

    // Target parent & index parent rebound
    let reboundRoot = ''
    let reboundOutside = ''
    let rebound = false
    const h4 = createRecoveryHarness('target-parent', base => ({
      ...base,
      copyHostAuthorizedFile(input) {
        if (!rebound && input.target.absolutePath.includes(`${path.sep}file-recovery${path.sep}`)) {
          rebound = true
          fs.mkdirSync(path.join(reboundRoot, '.hongbaoshu'), { recursive: true })
          fs.symlinkSync(reboundOutside, path.join(reboundRoot, '.hongbaoshu', 'file-recovery'), process.platform === 'win32' ? 'junction' : 'dir')
        }
        return base.copyHostAuthorizedFile(input)
      },
    }))
    reboundRoot = h4.root
    reboundOutside = h4.outside
    fs.writeFileSync(path.join(h4.root, 'victim.txt'), 'inside')
    try {
      expect(() => h4.manager.createRecoverySnapshot(h4.root, 'victim.txt', 'write')).toThrow(/reparse|canonical|outside|changed|symbolic|junction/iu)
      expect(fs.existsSync(path.join(h4.outside, 'index.json'))).toBe(false)
    } finally {
      const p = path.join(h4.root, '.hongbaoshu', 'file-recovery')
      if (fs.existsSync(p)) fs.unlinkSync(p)
    }

    let idxRoot = ''
    let idxOutside = ''
    let idxRebound = false
    const h5 = createRecoveryHarness('index-parent', base => ({
      ...base,
      writeHostAuthorizedFile(input) {
        if (!idxRebound && input.target.absolutePath.endsWith(path.join('file-recovery', 'index.json'))) {
          idxRebound = true
          const recRoot = path.join(idxRoot, '.hongbaoshu', 'file-recovery')
          const backup = path.join(idxRoot, '.hongbaoshu', 'file-recovery-before-rebound')
          fs.renameSync(recRoot, backup)
          fs.symlinkSync(idxOutside, recRoot, process.platform === 'win32' ? 'junction' : 'dir')
          try { return base.writeHostAuthorizedFile(input) }
          finally { fs.unlinkSync(recRoot); fs.renameSync(backup, recRoot) }
        }
        return base.writeHostAuthorizedFile(input)
      },
    }))
    idxRoot = h5.root
    idxOutside = h5.outside
    fs.writeFileSync(path.join(h5.root, 'victim.txt'), 'inside')
    expect(() => h5.manager.createRecoverySnapshot(h5.root, 'victim.txt', 'write')).toThrow(/reparse|canonical|outside|changed|symbolic|junction/iu)
    expect(fs.existsSync(path.join(h5.outside, 'index.json'))).toBe(false)
    expect(fs.existsSync(path.join(h5.root, '.hongbaoshu', 'file-recovery', 'index.json'))).toBe(false)
  })

  it('preserves POSIX modes across writes/restores and tightens legacy 0755 recovery directories to 0700/0600', async () => {
    const { installPosixModeTestHarness, runLinuxNonOwnerAccessAssertions } = await import('../../services/sandbox/filesystem/test-support/posix-mode-test-harness')
    const posix = installPosixModeTestHarness(0o022)
    const { root, context, manager } = createRecoveryHarness('posix-mode-recovery')

    const scriptPath = path.join(root, 'run.sh')
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho v1\n')
    posix.setMode(scriptPath, 0o755)
    const savedExec = manager.writeFile(root, 'run.sh', '#!/bin/sh\necho v2\n')
    expect(posix.readMode(scriptPath)).toBe(0o755)
    expect(posix.readMode(path.join(root, '.hongbaoshu', 'file-recovery', 'index.json'))).toBe(0o600)
    expect(posix.readMode(path.join(root, '.hongbaoshu', 'file-recovery'))).toBe(0o700)
    manager.copyEntry(root, 'run.sh', '', 'run-copy.sh')
    expect(posix.readMode(path.join(root, 'run-copy.sh'))).toBe(0o755)
    manager.restoreFileRecoveryItem(root, savedExec.recoveryId!, { collisionStrategy: 'replace', executionContext: context })
    expect(posix.readMode(scriptPath)).toBe(0o755)

    const docPath = path.join(root, 'guide.md')
    fs.writeFileSync(docPath, '# Old\n')
    posix.setMode(docPath, 0o640)
    const docResolved = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => [{ id: 'w', name: 'w', path: root, branch: 'main' }] })
    const pinnedIdentity = docResolved.captureHostAuthorizedPathIdentity({
      context, target: docResolved.resolvePathWithinToolExecutionContext(context, 'guide.md', 'write'), allowedKinds: ['file'],
    })
    const pinnedSaved = manager.writeFileFromPinnedRead(root, 'guide.md', '# New\n', {
      current: manager.readFile(root, 'guide.md'), rawBuffer: Buffer.from('# Old\n', 'utf8'), expectedIdentity: pinnedIdentity,
    })
    expect(posix.readMode(docPath)).toBe(0o640)
    manager.restoreFileRecoveryItem(root, pinnedSaved.recoveryId!, { collisionStrategy: 'replace', executionContext: context })
    expect(posix.readMode(docPath)).toBe(0o640)

    // Pre-existing 0755 upgrade tightening
    const up = createRecoveryHarness('posix-upgrade-755')
    const legacySidecar = path.join(up.root, '.hongbaoshu')
    const legacyRecovery = path.join(legacySidecar, 'file-recovery')
    const legacyItems = path.join(legacyRecovery, 'items')
    fs.mkdirSync(legacyItems, { recursive: true })
    posix.setMode(legacySidecar, 0o755)
    posix.setMode(legacyRecovery, 0o755)
    posix.setMode(legacyItems, 0o755)
    const ownerOnlyDir = path.join(up.root, 'owner-only-secrets')
    fs.mkdirSync(ownerOnlyDir)
    posix.setMode(ownerOnlyDir, 0o700)
    const guardedFile = path.join(ownerOnlyDir, 'config.json')
    fs.writeFileSync(guardedFile, '{"token":"before"}\n')
    posix.setMode(guardedFile, 0o644)
    const publicControl = path.join(up.root, 'tsconfig.json')
    fs.writeFileSync(publicControl, '{"strict":true}\n')
    posix.setMode(publicControl, 0o644)

    const writeSaved = up.manager.writeFile(up.root, 'owner-only-secrets/config.json', '{"token":"after"}\n')
    const writeRecord = up.manager.listFileRecoveryItems(up.root, up.context).items.find(i => i.id === writeSaved.recoveryId)!
    expect(posix.readMode(legacySidecar)).toBe(0o700)
    expect(posix.readMode(legacyRecovery)).toBe(0o700)
    expect(posix.readMode(legacyItems)).toBe(0o700)
    expect(posix.readMode(writeRecord.snapshotAbsolutePath!)).toBe(0o600)
    expect(posix.readMode(writeRecord.afterSnapshotAbsolutePath!)).toBe(0o600)
    expect(posix.readMode(path.join(legacyItems, writeRecord.id, 'payload-modes.json'))).toBe(0o600)
    expect(posix.readMode(ownerOnlyDir)).toBe(0o700)
    expect(posix.readMode(guardedFile)).toBe(0o644)

    if (process.platform === 'linux') {
      runLinuxNonOwnerAccessAssertions({
        mustAllowRead: { [publicControl]: '{"strict":true}\n' },
        mustDenyReaddir: [legacySidecar, legacyRecovery, legacyItems, ownerOnlyDir],
        mustDenyRead: [guardedFile, writeRecord.snapshotAbsolutePath!, writeRecord.afterSnapshotAbsolutePath!],
      })
    }
    vi.mocked(shell.trashItem).mockImplementationOnce(async p => fs.rmSync(p, { recursive: true, force: true }))
    const deletedFolder = await up.manager.deleteEntry(up.root, 'owner-only-secrets')
    up.manager.restoreFileRecoveryItem(up.root, deletedFolder.recoveryId!, { executionContext: up.context })
    expect(posix.readMode(ownerOnlyDir)).toBe(0o700)
    expect(posix.readMode(guardedFile)).toBe(0o644)
  })
})

describe('WorkspaceManager path-operation Main authority', () => {
  afterEach(async () => {
    releaseActivePorts()
    state.mockPathAuxServices = false
    state.resourceIndexUnavailable = false
    vi.restoreAllMocks()
    vi.useRealTimers()
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  })

  function createPathWorkspace() {
    state.mockPathAuxServices = true
    return createRecoveryHarness('path-op')
  }

  it('reports committed mutations when recovery index or resource projection is unavailable, and guards concurrent creates', async () => {
    const { workspace, manager } = createPathWorkspace()
    const recoveryDir = path.join(workspace.path, '.hongbaoshu', 'file-recovery')
    fs.mkdirSync(recoveryDir, { recursive: true })
    const index = path.join(recoveryDir, 'index.json')
    fs.writeFileSync(index, '{ unrepaired history')
    const created = manager.createFile(workspace.path, 'notes.md', 'created content', { context: { workspaceId: workspace.id } })
    expect(created).toMatchObject({ operation: 'create-file', path: 'notes.md', diagnostics: [{ kind: 'file-recovery', message: 'workspace_file_recovery_index_unavailable' }] })
    expect(fs.readFileSync(index, 'utf8')).toBe('{ unrepaired history')

    const h2 = createPathWorkspace()
    const opts = { context: { workspaceId: h2.workspace.id } }
    fs.writeFileSync(path.join(h2.root, 'old.txt'), 'keep these bytes')
    fs.mkdirSync(path.join(h2.root, 'folder'))
    state.resourceIndexUnavailable = true
    const warning = [{ kind: 'resource-index', message: 'resource index unavailable' }]
    const renamed = h2.manager.renameEntry(h2.root, 'old.txt', 'renamed.txt', opts)
    expect(renamed).toMatchObject({ operation: 'rename', path: 'renamed.txt', diagnostics: warning })
    const moved = h2.manager.moveEntry(h2.root, renamed.path, 'folder', undefined, opts)
    expect(moved).toMatchObject({ operation: 'move', path: 'folder/renamed.txt', diagnostics: warning })
    const copied = h2.manager.copyEntry(h2.root, moved.path, '', 'copy.txt', opts)
    expect(copied).toMatchObject({ operation: 'copy', path: 'copy.txt', diagnostics: warning })
    await expect(h2.manager.deleteEntry(h2.root, copied.path, { ...opts, permanent: true })).resolves.toMatchObject({ operation: 'delete', diagnostics: warning })
    expect(fs.readFileSync(path.join(h2.root, moved.path), 'utf8')).toBe('keep these bytes')

    state.resourceIndexUnavailable = false
    const h3 = createPathWorkspace()
    const targetPath = path.join(h3.root, 'notes.md')
    expect(h3.manager.createFile(h3.root, 'notes.md', 'created content', { collisionStrategy: 'error', context: { workspaceId: h3.workspace.id } }))
      .toMatchObject({ operation: 'create-file', path: 'notes.md' })
    expect(() => h3.manager.createFile(h3.root, 'notes.md', 'replacement', { collisionStrategy: 'error', context: { workspaceId: h3.workspace.id } }))
      .toThrow('Target file already exists')
    h3.manager.writeFile(h3.root, 'notes.md', 'edited content', null, { workspaceId: h3.workspace.id })
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('edited content')

    const h4 = createPathWorkspace()
    const raceTarget = path.join(h4.root, 'notes.md')
    const origRename = fs.renameSync
    const origLink = fs.linkSync
    let competed = false
    const createCompeting = (dest: fs.PathLike) => {
      if (path.resolve(String(dest)) !== raceTarget || competed) return
      competed = true
      fs.writeFileSync(raceTarget, 'concurrent document', { flag: 'wx' })
    }
    vi.spyOn(fs, 'renameSync').mockImplementation((s, d) => { createCompeting(d); return origRename(s, d) })
    vi.spyOn(fs, 'linkSync').mockImplementation((s, d) => { createCompeting(d); return origLink(s, d) })
    expect(() => h4.manager.createFile(h4.root, 'notes.md', 'starter', { collisionStrategy: 'error', context: { workspaceId: h4.workspace.id } })).toThrow()
    expect(competed).toBe(true)
    expect(fs.readFileSync(raceTarget, 'utf8')).toBe('concurrent document')
  })

  it.skipIf(process.platform !== 'win32')('handles Windows hard-link fallbacks safely and never retries denied hard links', () => {
    const h1 = createPathWorkspace()
    const rel = "中文 notes '$()`.md"
    const target1 = path.join(h1.root, rel)
    failTargetHardLink(target1, 'EISDIR')
    const spawn = vi.spyOn(childProcess, 'spawnSync')
    expect(h1.manager.createFile(h1.root, rel, 'complete document', { collisionStrategy: 'error', context: { workspaceId: h1.workspace.id } }))
      .toMatchObject({ operation: 'create-file', path: rel })
    expect(fs.readFileSync(target1, 'utf8')).toBe('complete document')
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true, shell: false })
    vi.restoreAllMocks()

    const h2 = createPathWorkspace()
    const target2 = path.join(h2.root, 'notes.md')
    failTargetHardLink(target2, 'ENOTSUP')
    const origSpawn = childProcess.spawnSync
    vi.spyOn(childProcess, 'spawnSync').mockImplementation(((cmd, args, opts) => {
      fs.writeFileSync(target2, 'concurrent document', { flag: 'wx' })
      return origSpawn(cmd, args, opts)
    }) as typeof childProcess.spawnSync)
    expect(() => h2.manager.createFile(h2.root, 'notes.md', 'starter', { collisionStrategy: 'error', context: { workspaceId: h2.workspace.id } })).toThrow()
    expect(fs.readFileSync(target2, 'utf8')).toBe('concurrent document')
    vi.restoreAllMocks()

    const h3 = createPathWorkspace()
    const target3 = path.join(h3.root, 'notes.md')
    failTargetHardLink(target3, 'EPERM')
    const noSpawn = vi.spyOn(childProcess, 'spawnSync')
    expect(() => h3.manager.createFile(h3.root, 'notes.md', 'doc', { context: { workspaceId: h3.workspace.id } })).toThrow('link failed: EPERM')
    expect(noSpawn).not.toHaveBeenCalled()
    expect(fs.existsSync(target3)).toBe(false)
  }, 45_000)

  it('executes path operation jobs through retained Main contexts, releases at terminal state, and scopes readback', async () => {
    const h1 = createPathWorkspace()
    fs.writeFileSync(path.join(h1.root, 'source.txt'), 'move-me', 'utf8')
    const owner1 = { workspaceId: h1.workspace.id, sessionId: 'session-move', rendererId: 'renderer:move' }
    const moveCtx = issueMainOwnedWorkspaceContext(h1.dependencies, { workspaceId: h1.workspace.id, accessMode: 'workspace-write', sessionId: 'session-move' })
    const job1 = h1.manager.startPathOperationJob({
      operation: 'move', folderPath: h1.root, relativePath: 'source.txt', targetParentPath: '', nextName: 'destination.txt', collisionStrategy: 'error',
    }, { sourceExecutionContext: moveCtx, targetExecutionContext: moveCtx, owner: owner1, release: () => releaseMainWorkspaceToolExecutionContext(moveCtx) })
    let completed = h1.manager.getPathOperationJob(job1.id, owner1)
    for (let i = 0; i < 200 && (completed?.status === 'queued' || completed?.status === 'running'); i += 1) {
      await new Promise<void>(r => setTimeout(r, 5))
      completed = h1.manager.getPathOperationJob(job1.id, owner1)
    }
    expect(completed).toMatchObject({ status: 'completed' })
    expect(fs.readFileSync(path.join(h1.root, 'destination.txt'), 'utf8')).toBe('move-me')
    expect(h1.manager.getPathOperationJob(job1.id, { ...owner1, rendererId: 'renderer:forged' })).toBeNull()

    const h2 = createPathWorkspace()
    fs.writeFileSync(path.join(h2.root, 'same.txt'), 'content')
    const sameCtx = issueMainOwnedWorkspaceContext(h2.dependencies, { workspaceId: h2.workspace.id, accessMode: 'workspace-write', sessionId: 'session-owned' })
    const owner2 = { workspaceId: h2.workspace.id, sessionId: 'session-owned', rendererId: 'renderer:7' }
    let releaseCount = 0
    const job2 = h2.manager.startPathOperationJob({
      operation: 'move', folderPath: h2.root, relativePath: 'same.txt', targetParentPath: '', nextName: 'same.txt', collisionStrategy: 'error',
    }, { sourceExecutionContext: sameCtx, targetExecutionContext: sameCtx, owner: owner2, release: () => { releaseCount += 1; releaseMainWorkspaceToolExecutionContext(sameCtx) } })
    expect(job2.status).toBe('completed')
    expect(releaseCount).toBe(1)
    expect(job2).not.toHaveProperty('mainAuthority')
    expect(JSON.stringify(job2)).not.toContain(sameCtx.contextId)
    expect(h2.manager.getPathOperationJob(job2.id, { ...owner2, sessionId: 'session-other' })).toBeNull()
    expect(h2.manager.cancelPathOperationJob(job2.id, { ...owner2, rendererId: 'renderer:8' })).toBeNull()
    expect(h2.manager.listPathOperationJobs(h2.root, { ...owner2, workspaceId: 'workspace-other' })).toEqual([])
  })
})
