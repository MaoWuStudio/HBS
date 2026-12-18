// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDefaultDocumentAnnotationsManifest,
  DOCUMENT_ANNOTATIONS_PATH,
  serializeDocumentAnnotationsManifest,
  type DocumentAnnotationRecord,
} from '@shared/documents/documentAnnotations'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import type { WorkspaceFileOpenKind, WorkspaceRecentWorkEntry } from '@shared/workspace/workspaceFiles'

vi.mock('../../config/config-store', () => ({
  loadConfig: vi.fn(() => ({})),
  updateConfig: vi.fn((updates) => updates),
}))

import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import {
  createDocumentAnnotationStore,
  DocumentAnnotationPreflightError,
  type DocumentAnnotationStoreFileOperations,
} from '../document-annotation-store'
import { WorkspaceExplorerService, type WorkspaceExplorerGitPort } from '../explorer/workspace-explorer-service'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  createMainOwnedWorkspaceSidecarAuthorityHost,
  issueMainOwnedWorkspaceContext,
} from '../files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import { WorkspaceFilePreferencesStore } from '../preferences/file-preferences-store'
import { WorkspaceRecentWorkService } from '../recent-work/workspace-recent-work-service'
import { ensureResourceIndexSchema } from '../resources/resource-index-schema'
import { appendRecentWorkEntry, loadRecentWorkLedger } from './recent-work-ledger'
import {
  ensureWorkspaceSidecarDirectorySync,
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
} from './workspace-sidecar-authority'
import {
  installWorkspaceSidecarAuthorityHost,
  type WorkspaceSidecarAuthorityHost,
} from './workspace-sidecar-authority-port'

function normalizePath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
}

function createSidecarContext(root: string): ToolExecutionContext {
  return { workspaceRoot: root } as ToolExecutionContext
}

function resolveSidecarPath(
  context: ToolExecutionContext,
  requestedPath: string,
): ResolvedToolExecutionPath {
  const root = path.resolve(context.workspaceRoot ?? '')
  const absolutePath = path.resolve(requestedPath)
  const relativePath = path.relative(root, absolutePath).replace(/\\/g, '/') || '.'
  return {
    relativePath,
    absolutePath,
    insideWorkspace: relativePath === '.' || (!relativePath.startsWith('../') && relativePath !== '..'),
    scopeRoot: root,
    scopeRelativePath: relativePath,
    displayPath: relativePath,
  }
}

function createSidecarHost(): WorkspaceSidecarAuthorityHost {
  return {
    createReadContext: createSidecarContext,
    resolveHostWorkspaceWriteContext: createSidecarContext,
    resolvePath: (context, requestedPath) => resolveSidecarPath(context, requestedPath),
    revalidateMutationPath: (context, resolvedPath) => resolveSidecarPath(context, resolvedPath.absolutePath),
    normalizePathForComparison: normalizePath,
  }
}

describe('document annotation sidecar durability', () => {
  let workspaceRoot = ''
  let uninstallHost: (() => void) | null = null

  function annotation(id: string, note = id): DocumentAnnotationRecord {
    return {
      id,
      documentPath: 'docs/chapter.md',
      quote: `quote-${id}`,
      note,
      agentMode: 'hint',
      visibility: 'visible',
      createdAt: '2026-08-31T00:00:00.000Z',
      updatedAt: '2026-08-31T00:00:00.000Z',
    }
  }

  function manifestPath(suffix = ''): string {
    return path.join(workspaceRoot, `${DOCUMENT_ANNOTATIONS_PATH}${suffix}`)
  }

  function persisted(...annotations: DocumentAnnotationRecord[]): string {
    return serializeDocumentAnnotationsManifest({ version: 1, annotations })
  }

  function fileOperations(overrides: Partial<DocumentAnnotationStoreFileOperations> = {}): DocumentAnnotationStoreFileOperations {
    return {
      closeSync: fs.closeSync,
      existsSync: fs.existsSync,
      fsyncSync: fs.fsyncSync,
      openSync: fs.openSync,
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
      writeFileSync: fs.writeFileSync,
      ...overrides,
    }
  }

  beforeEach(() => {
    workspaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-document-annotations-')))
    fs.mkdirSync(path.join(workspaceRoot, '.hongbaoshu'))
    uninstallHost = installWorkspaceSidecarAuthorityHost(createSidecarHost())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    uninstallHost?.()
    uninstallHost = null
    fs.rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('reads legacy defaults and empty optional fields without losing known data when converting to records', () => {
    const legacy = { version: 1, annotations: [{ id: 'legacy', documentPath: 'docs/a.md', quote: 'quote', documentTitle: '', targetRefs: [] }] }
    fs.writeFileSync(manifestPath(), JSON.stringify(legacy))
    const store = createDocumentAnnotationStore()
    const loaded = store.load(workspaceRoot)
    expect(loaded.annotations[0]).toMatchObject({ id: 'legacy', quote: 'quote', note: '', agentMode: 'hint' })
    store.save(workspaceRoot, loaded)
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8')).version).toBe(2)
    expect(createDocumentAnnotationStore().load(workspaceRoot)).toEqual(loaded)
  })

  it.each(['', [], {}, 1])('tolerates forward-compatible extension fields while still rejecting invalid known fields: %j', future => {
    const store = createDocumentAnnotationStore()
    const value = { version: 1, annotations: [{ ...annotation('old'), future }] }
    fs.writeFileSync(manifestPath(), JSON.stringify(value))
    expect(store.load(workspaceRoot).annotations).toEqual([annotation('old')])
    const invalidKnown = { version: 1, annotations: [{ ...annotation('old'), quote: 123 }] }
    fs.writeFileSync(manifestPath(), JSON.stringify(invalidKnown))
    expect(() => store.load(workspaceRoot)).toThrow('document_annotations_payload_invalid')
    expect(() => store.save(workspaceRoot, invalidKnown)).toThrow(DocumentAnnotationPreflightError)
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))).toEqual(invalidKnown)
    expect(fs.existsSync(path.join(workspaceRoot, '.hongbaoshu/document-annotation-records'))).toBe(false)
  })

  it('retains large notes across documents and isolates missing sibling record bodies', () => {
    const store = createDocumentAnnotationStore()
    const a = annotation('a', '中文😀'.repeat(300_000)), b = { ...annotation('b', 'b'.repeat(2 * 1024 * 1024 + 1)), documentPath: 'B.md' }
    store.save(workspaceRoot, { version: 1, annotations: [a, b] })
    const before = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))
    expect(fs.statSync(manifestPath()).size).toBeLessThan(1000)
    const bodyPath = path.join(workspaceRoot, '.hongbaoshu/document-annotation-records', `${before.annotations[1].bodyHash}.json`)
    const oldMtime = fs.statSync(bodyPath).mtimeMs
    store.replaceDocument(workspaceRoot, a.documentPath, [{ ...a, note: 'changed' }], createSidecarContext(workspaceRoot))
    expect(fs.statSync(bodyPath).mtimeMs).toBe(oldMtime)
    expect(createDocumentAnnotationStore().load(workspaceRoot).annotations).toEqual([b, { ...a, note: 'changed' }])
    // Missing or unreadable sibling shards are isolated per record instead of failing the workspace load.
    fs.renameSync(bodyPath, `${bodyPath}.retained`)
    expect(store.load(workspaceRoot, null, a.documentPath).annotations).toEqual([{ ...a, note: 'changed' }])
    expect(store.load(workspaceRoot).annotations).toEqual([{ ...a, note: 'changed' }])
  })

  it('accepts more than 4096 records and 50000 JSON nodes, including after restart', () => {
    const annotations = Array.from({ length: 4200 }, (_, index) => ({
      ...annotation(String(index)), documentTitle: 'Title', resolved: false,
      sourceAnchor: { from: 0, to: 1, sourceHash: 'hash' },
    }))
    const store = createDocumentAnnotationStore()
    fs.writeFileSync(manifestPath(), persisted(...annotations.slice(0, 3500)))
    expect(fs.statSync(manifestPath()).size).toBeLessThan(2 * 1024 * 1024)
    expect(store.load(workspaceRoot).annotations).toEqual(annotations.slice(0, 3500))
    store.save(workspaceRoot, { version: 1, annotations })
    expect(createDocumentAnnotationStore().load(workspaceRoot).annotations).toEqual(annotations)
  }, 150_000) // Persist and reopen 4,200 individual records on hosted Windows disks.

  it('keeps a stale renderer snapshot from replacing a newer Host mutation', () => {
    const store = createDocumentAnnotationStore()
    const first = store.readSnapshot(workspaceRoot)
    store.save(workspaceRoot, { version: 1, annotations: [annotation('other')] })
    expect(() => store.save(workspaceRoot, first.manifest, undefined, first.revision)).toThrow('document_annotations_changed')
    expect(store.load(workspaceRoot).annotations[0].id).toBe('other')
  })

  it('does not restore a leftover backup over an unsupported future manifest', () => {
    const source = JSON.stringify({ version: 7, future: 'keep' })
    fs.writeFileSync(manifestPath(), source)
    fs.writeFileSync(manifestPath('.backup'), persisted(annotation('backup')))
    expect(() => createDocumentAnnotationStore().save(workspaceRoot, { version: 1, annotations: [] })).toThrow('document_annotations_payload_invalid')
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(source)
    expect(fs.readFileSync(manifestPath('.backup'), 'utf8')).toBe(persisted(annotation('backup')))
  })

  it('detects an external index change while record bodies are being written', () => {
    const store = createDocumentAnnotationStore()
    store.save(workspaceRoot, { version: 1, annotations: [annotation('old')] })
    const external = persisted(annotation('external'))
    const raced = createDocumentAnnotationStore(fileOperations({ fsyncSync: descriptor => {
      fs.fsyncSync(descriptor)
      fs.writeFileSync(manifestPath(), external)
    } }))
    expect(() => raced.save(workspaceRoot, { version: 1, annotations: [annotation('new')] })).toThrow('document_annotations_changed')
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(external)
    expect(store.load(workspaceRoot).annotations[0].id).toBe('external')
  })

  it('fails closed on damaged JSON and never replaces it with an empty manifest', () => {
    const damaged = '{"version":1,"annotations":['
    fs.writeFileSync(manifestPath(), damaged, 'utf8')
    const store = createDocumentAnnotationStore()

    expect(() => store.load(workspaceRoot)).toThrow('workspace_sidecar_json_invalid')
    expect(() => store.save(workspaceRoot, createDefaultDocumentAnnotationsManifest()))
      .toThrow('workspace_sidecar_json_invalid')
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(damaged)
  })

  it('fails closed when parsing would discard an invalid persisted annotation', () => {
    const damaged = JSON.stringify({
      version: 1,
      annotations: [{ id: 'old', documentPath: 'docs/chapter.md' }],
    })
    fs.writeFileSync(manifestPath(), damaged, 'utf8')
    const store = createDocumentAnnotationStore()

    expect(() => store.load(workspaceRoot)).toThrow('document_annotations_payload_invalid')
    expect(() => store.save(workspaceRoot, createDefaultDocumentAnnotationsManifest()))
      .toThrow('document_annotations_payload_invalid')
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(damaged)
  })

  it('fails closed when the existing sidecar cannot be read', () => {
    const previous = persisted(annotation('old'))
    fs.writeFileSync(manifestPath(), previous, 'utf8')
    const readSync = vi.spyOn(fs, 'readSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('simulated read failure'), { code: 'EIO' })
    })

    expect(() => createDocumentAnnotationStore().save(
      workspaceRoot,
      { version: 1, annotations: [annotation('new')] },
    )).toThrow('workspace_sidecar_read_failed')
    expect(readSync).toHaveBeenCalled()
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(previous)
  })

  it('rolls back a failed atomic replacement without losing the committed manifest', () => {
    const previous = persisted(annotation('old'))
    fs.writeFileSync(manifestPath(), previous, 'utf8')
    const operations = fileOperations({
      renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(from) === manifestPath('.temp')) throw Object.assign(new Error('simulated replace failure'), { code: 'EIO' })
        return fs.renameSync(from, to)
      }) as typeof fs.renameSync,
    })
    const store = createDocumentAnnotationStore(operations)

    expect(() => store.save(
      workspaceRoot,
      { version: 1, annotations: [annotation('new')] },
    )).toThrow('simulated replace failure')
    expect(fs.readFileSync(manifestPath(), 'utf8')).toBe(previous)
    expect(fs.existsSync(manifestPath('.backup'))).toBe(false)
    expect(fs.existsSync(manifestPath('.temp'))).toBe(false)
  })

  it('recovers the durable backup after restart and completes the next save', () => {
    const previous = persisted(annotation('old'))
    fs.writeFileSync(manifestPath(), previous, 'utf8')
    fs.renameSync(manifestPath(), manifestPath('.backup'))
    fs.writeFileSync(manifestPath('.temp'), persisted(annotation('interrupted')), 'utf8')

    const restarted = createDocumentAnnotationStore()
    expect(restarted.load(workspaceRoot).annotations.map((item) => item.id)).toEqual(['old'])

    restarted.save(workspaceRoot, { version: 1, annotations: [annotation('new')] })
    const afterSecondRestart = createDocumentAnnotationStore().load(workspaceRoot)
    expect(afterSecondRestart.annotations.map((item) => item.id)).toEqual(['new'])
    expect(fs.existsSync(manifestPath('.backup'))).toBe(false)
    expect(fs.existsSync(manifestPath('.temp'))).toBe(false)
  })
})

describe('workspace sidecar authority', () => {
  it('keeps reads and mutations under .hongbaoshu through the injected Host port', () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-sidecar-authority-'))
    const uninstall = installWorkspaceSidecarAuthorityHost(createSidecarHost())
    try {
      const directory = ensureWorkspaceSidecarDirectorySync({
        workspacePath: workspaceRoot,
        relativePath: '.hongbaoshu/runtime',
      })
      expect(directory.identity).toMatchObject({ exists: true, isDirectory: true })
      expect(fs.readFileSync(path.join(workspaceRoot, '.hongbaoshu/runtime/.gitignore'), 'utf8')).toBe('*\n')

      ensureWorkspaceSidecarDirectorySync({
        workspacePath: workspaceRoot,
        relativePath: '.hongbaoshu/tool-presets',
        context: directory.context,
      })
      expect(fs.existsSync(path.join(workspaceRoot, '.hongbaoshu/tool-presets/.gitignore'))).toBe(false)

      const mutation = resolveWorkspaceSidecarMutationPath({
        workspacePath: workspaceRoot,
        relativePath: '.hongbaoshu/runtime/state.json',
        context: directory.context,
      })
      expect(mutation.identity.exists).toBe(false)
      fs.writeFileSync(mutation.resolved.absolutePath, '{"status":"ok"}', 'utf8')

      const read = resolveWorkspaceSidecarReadPath({
        workspacePath: workspaceRoot,
        relativePath: '.hongbaoshu/runtime/state.json',
        context: directory.context,
      })
      expect(read.identity).toMatchObject({ exists: true, isFile: true, linkCount: 1 })
      expect(read.resolved.absolutePath).toBe(mutation.resolved.absolutePath)

      expect(() => resolveWorkspaceSidecarReadPath({
        workspacePath: workspaceRoot,
        relativePath: 'outside.json',
      })).toThrow('Workspace sidecar path must stay under .hongbaoshu')
    } finally {
      uninstall()
      fs.rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})

describe('recent work records', () => {
  const dispose: (() => void)[] = []

  afterEach(() => {
    dispose.splice(0).reverse().forEach(release => release())
    vi.restoreAllMocks()
  })

  function fixture() {
    const artifacts = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(artifacts, { recursive: true })
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(artifacts, 'recent-work-records-')))
    dispose.push(() => {
      const relative = path.relative(fs.realpathSync.native(artifacts), root)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe fixture cleanup')
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    const dependencies = { loadWorkspaces: () => [{ id: 'recent-work-test', name: 'Test', path: root, branch: 'main' }] }
    dispose.push(installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)))
    dispose.push(installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies)))
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'recent-work-test', sessionId: 'recent-work-session', accessMode: 'workspace-write' })
    dispose.push(() => releaseMainWorkspaceToolExecutionContext(context))
    const legacy = path.join(root, '.hongbaoshu/recent-work/ledger.json')
    fs.mkdirSync(path.dirname(legacy), { recursive: true })
    const row = (id: string): WorkspaceRecentWorkEntry => ({ id, workspacePath: root, kind: 'file-operation', createdAt: '2026-11-07T00:00:00.000Z', path: `${id}.txt` })
    return { root, context, legacy, row, records: path.join(root, '.hongbaoshu/recent-work/entries') }
  }

  it('keeps an old ledger above both former limits and appends without rewriting it', () => {
    const { root, context, row, legacy } = fixture()
    const prior = Array.from({ length: 501 }, (_, i) => row(`old-${i}`))
    prior[0].summary = 'x'.repeat(8 * 1024 * 1024 + 1)
    const original = JSON.stringify(prior)
    fs.writeFileSync(legacy, original)
    appendRecentWorkEntry(root, row('new'), { context })
    expect(fs.readFileSync(legacy, 'utf8')).toBe(original)
    const restored = loadRecentWorkLedger(root)
    expect(restored).toHaveLength(502)
    expect(restored.some(entry => entry.id === 'old-500')).toBe(true)
    const service = new WorkspaceRecentWorkService({ normalizeRelativeEntryPath: value => value, isFileRecoveryRecordBeforeApplicable: () => false })
    expect(service.listRecentWorkItems(root, { limit: 502 }).items).toHaveLength(502)
    expect(service.listRecentWorkItems(root, { limit: 1 })).toMatchObject({ total: 502, items: [row('new')] })
  })

  it.each(['{ incomplete', JSON.stringify([{ id: 'damaged' }, null, { version: 'future' }])])('preserves unreadable old bytes through later append and restore', original => {
    const { root, row, legacy } = fixture()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(legacy, original)
    appendRecentWorkEntry(root, row('independent'))
    expect(loadRecentWorkLedger(root)).toEqual([row('independent')])
    expect(fs.readFileSync(legacy, 'utf8')).toBe(original)
  })

  it('isolates bad per-entry files, preserves unknown fields, and reads redo records', () => {
    const { root, row, records } = fixture()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    appendRecentWorkEntry(root, row('damaged'))
    const badFile = path.join(records, fs.readdirSync(records)[0])
    fs.writeFileSync(badFile, '{ incomplete')
    appendRecentWorkEntry(root, { ...row('redo'), kind: 'file-recovery-redo' })
    appendRecentWorkEntry(root, row('healthy'))
    expect(loadRecentWorkLedger(root).map(entry => entry.id)).toEqual(['healthy', 'redo'])
    expect(fs.readFileSync(badFile, 'utf8')).toBe('{ incomplete')
  })

  it('retains all affected paths and keeps revoked write authority rejected', () => {
    const { root, context, row } = fixture()
    const affectedPaths = Array.from({ length: 101 }, (_, i) => ({ path: `${i}.txt`, absolutePath: path.join(root, `${i}.txt`), kind: 'file' as const }))
    const service = new WorkspaceRecentWorkService({ normalizeRelativeEntryPath: value => value, isFileRecoveryRecordBeforeApplicable: () => false })
    service.recordPathMutationRecentWork(root, { operation: 'move', path: 'moved', absolutePath: path.join(root, 'moved'), kind: 'folder', affectedPaths })
    expect(service.listRecentWorkItems(root, { path: '100.txt' }).items[0].affectedPaths).toHaveLength(101)
    releaseMainWorkspaceToolExecutionContext(context)
    expect(() => appendRecentWorkEntry(root, row('unauthorized'), { context })).toThrow()
    expect(loadRecentWorkLedger(root)).toHaveLength(1)
  })
})

describe('WorkspaceFilePreferencesStore', () => {
  function workspaceKey(workspacePath: string) {
    return path.resolve(workspacePath.trim()).replace(/\\/g, '/')
  }

  function createStore(initial: {
    fileEditorPreferences?: {
      associations: Record<string, WorkspaceFileOpenKind>
      resourceOverrides: Record<string, WorkspaceFileOpenKind>
    }
    fileExplorerExpandedPaths?: Record<string, string[]>
    fileExplorerPinnedPaths?: Record<string, string[]>
  } = {}) {
    let current = initial
    const loadConfig = vi.fn(() => current)
    const updateConfig = vi.fn((updates: typeof initial) => {
      current = {
        ...current,
        ...updates,
        ...(updates.fileExplorerExpandedPaths
          ? {
              fileExplorerExpandedPaths: {
                ...(current.fileExplorerExpandedPaths ?? {}),
                ...updates.fileExplorerExpandedPaths,
              },
            }
          : {}),
        ...(updates.fileExplorerPinnedPaths
          ? {
              fileExplorerPinnedPaths: {
                ...(current.fileExplorerPinnedPaths ?? {}),
                ...updates.fileExplorerPinnedPaths,
              },
            }
          : {}),
      }
      return current
    })
    return {
      store: new WorkspaceFilePreferencesStore({ loadConfig, updateConfig }),
      loadConfig,
      updateConfig,
    }
  }

  it('loads default and configured editor preferences', () => {
    const empty = createStore()
    expect(empty.store.loadFileEditorPreferences()).toEqual({
      associations: {},
      resourceOverrides: {},
    })
    expect(empty.loadConfig).toHaveBeenCalledTimes(1)

    const configured = createStore({
      fileEditorPreferences: {
        associations: { md: 'text' },
        resourceOverrides: { readme: 'custom' },
      },
    })
    expect(configured.store.loadFileEditorPreferences()).toEqual({
      associations: { md: 'text' },
      resourceOverrides: { readme: 'custom' },
    })
  })

  it('always saves editor preferences and returns the updated projection', () => {
    const { store, updateConfig } = createStore()
    expect(store.saveFileEditorPreferences({
      associations: { txt: 'text' },
      resourceOverrides: {},
    })).toEqual({
      associations: { txt: 'text' },
      resourceOverrides: {},
    })
    expect(updateConfig).toHaveBeenCalledTimes(1)
  })

  it('normalizes workspace keys and expanded paths on load', () => {
    const workspacePath = path.join(process.cwd(), 'workspace preferences fixture')
    const key = workspaceKey(workspacePath)
    const { store } = createStore({
      fileExplorerExpandedPaths: {
        [key]: [' beta\\child/ ', 'alpha', '', 'alpha'],
      },
    })
    expect(store.loadFileExplorerExpandedPaths(`  ${workspacePath}  `)).toEqual([
      'alpha',
      'beta/child/',
    ])
  })

  it('does not write expanded paths when the normalized value is unchanged', () => {
    const workspacePath = path.join(process.cwd(), 'expanded unchanged fixture')
    const key = workspaceKey(workspacePath)
    const { store, loadConfig, updateConfig } = createStore({
      fileExplorerExpandedPaths: { [key]: ['beta', 'alpha', 'alpha'] },
    })
    expect(store.saveFileExplorerExpandedPaths(workspacePath, ['alpha/', 'beta'])).toEqual([
      'alpha',
      'beta',
    ])
    expect(loadConfig).toHaveBeenCalledTimes(1)
    expect(updateConfig).not.toHaveBeenCalled()
  })

  it('writes changed expanded paths and normalizes the returned value', () => {
    const workspacePath = path.join(process.cwd(), 'expanded changed fixture')
    const key = workspaceKey(workspacePath)
    const { store, updateConfig } = createStore()
    expect(store.saveFileExplorerExpandedPaths(workspacePath, [' beta\\child ', 'alpha', 'alpha'])).toEqual([
      'alpha',
      'beta/child',
    ])
    expect(updateConfig).toHaveBeenCalledWith({
      fileExplorerExpandedPaths: {
        [key]: ['alpha', 'beta/child'],
      },
    })
  })

  it('still writes pinned paths when the normalized value is unchanged', () => {
    const workspacePath = path.join(process.cwd(), 'pinned unchanged fixture')
    const key = workspaceKey(workspacePath)
    const { store, loadConfig, updateConfig } = createStore({
      fileExplorerPinnedPaths: { [key]: ['beta', 'alpha'] },
    })
    expect(store.saveFileExplorerPinnedPaths(workspacePath, ['beta/', 'alpha', 'alpha'])).toEqual([
      'alpha',
      'beta',
    ])
    expect(loadConfig).not.toHaveBeenCalled()
    expect(updateConfig).toHaveBeenCalledTimes(1)
    expect(updateConfig).toHaveBeenCalledWith({
      fileExplorerPinnedPaths: {
        [key]: ['alpha', 'beta'],
      },
    })
  })

  it('loads config before rejecting an empty key, but saves reject it before I/O', () => {
    const expanded = createStore()
    expect(expanded.store.loadFileExplorerExpandedPaths('   ')).toEqual([])
    expect(expanded.loadConfig).toHaveBeenCalledTimes(1)
    expect(expanded.store.saveFileExplorerExpandedPaths('   ', ['alpha'])).toEqual([])
    expect(expanded.loadConfig).toHaveBeenCalledTimes(1)
    expect(expanded.updateConfig).not.toHaveBeenCalled()

    const pinned = createStore()
    expect(pinned.store.loadFileExplorerPinnedPaths('   ')).toEqual([])
    expect(pinned.loadConfig).toHaveBeenCalledTimes(1)
    expect(pinned.store.saveFileExplorerPinnedPaths('   ', ['alpha'])).toEqual([])
    expect(pinned.updateConfig).not.toHaveBeenCalled()
  })
})

describe('WorkspaceExplorerService diff cache retention', () => {
  function createService(diffText: (relativePath: string) => string) {
    const git = vi.fn<WorkspaceExplorerGitPort['git']>(async (_cwd, args) => {
      const relativePath = args.at(-1) ?? ''
      if (args.includes('status')) {
        return { stdout: ` M ${relativePath}\n`, stderr: '', exitCode: 0 }
      }
      return { stdout: diffText(relativePath), stderr: '', exitCode: 0 }
    })
    const service = new WorkspaceExplorerService({
      git: {
        getStatus: async () => { throw new Error('workspace-wide status unavailable') },
        git,
      },
      codec: {
        readFile: () => ({ kind: 'text', content: '' }),
      },
      paths: {
        resolveWorkspacePath: (_rootPath, relativePath) => relativePath,
      },
    })
    return { git, service }
  }

  it('evicts old file-state entries after the bounded LRU capacity', async () => {
    const { git, service } = createService((relativePath) => `diff --git a/${relativePath} b/${relativePath}\n`)

    for (let index = 0; index < 17; index += 1) {
      await service.getFileDiff('D:/workspace', `file-${index}.ts`)
    }
    const callsAfterUniqueFiles = git.mock.calls.length
    await service.getFileDiff('D:/workspace', 'file-0.ts')

    expect(git.mock.calls.length).toBe(callsAfterUniqueFiles + 2)
  })

  it('returns but does not retain an oversized diff', async () => {
    const oversizedDiff = `diff --git a/large.ts b/large.ts\n${'x'.repeat(512 * 1024)}`
    const { git, service } = createService(() => oversizedDiff)

    await expect(service.getFileDiff('D:/workspace', 'large.ts')).resolves.toMatchObject({
      diffText: oversizedDiff,
      isLargeDiff: true,
    })
    expect(git.mock.calls.every(([, args, fullOutput]) => args[0] === '--literal-pathspecs' && fullOutput === true)).toBe(true)
    const callsAfterFirstRead = git.mock.calls.length
    await service.getFileDiff('D:/workspace', 'large.ts')

    expect(git.mock.calls.length).toBe(callsAfterFirstRead + 2)
  })
})

describe('resource index schema initialization', () => {
  it('reuses the installed resource schema and recreates an index after its schema version changes', () => {
    const db = new Database(':memory:')
    try {
      ensureResourceIndexSchema(db)
      const exec = vi.spyOn(db, 'exec')
      ensureResourceIndexSchema(db)
      ensureResourceIndexSchema(db)
      expect(exec.mock.calls.filter(([sql]) => sql.includes('CREATE TABLE IF NOT EXISTS resource_records'))).toHaveLength(1)
      db.exec('DROP INDEX idx_resource_records_absolute_path')
      ensureResourceIndexSchema(db)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_resource_records_absolute_path'").pluck().get()).toBe('idx_resource_records_absolute_path')
    } finally { db.close() }
  })

  it('does not retain proof of an installation rolled back by its outer transaction', () => {
    const db = new Database(':memory:')
    try {
      let previousVersion = 0
      expect(() => db.transaction(() => {
        ensureResourceIndexSchema(db)
        previousVersion = Number(db.pragma('schema_version', { simple: true }))
        throw new Error('rollback')
      })()).toThrow('rollback')
      for (let i = 0; i < previousVersion; i++) db.exec(`CREATE TABLE unrelated_${i}(value TEXT)`)
      expect(db.pragma('schema_version', { simple: true })).toBe(previousVersion)
      ensureResourceIndexSchema(db)
      expect(db.prepare('SELECT count(*) FROM resource_records').pluck().get()).toBe(0)
    } finally { db.close() }
  })
})
