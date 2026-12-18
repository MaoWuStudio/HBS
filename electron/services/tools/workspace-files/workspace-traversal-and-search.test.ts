// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import inspector from 'node:inspector/promises'
import path from 'node:path'
import { setImmediate as nextEventLoop } from 'node:timers/promises'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createDedicatedRuntimeToolParameters } from '@shared/tools/dedicatedRuntimeToolSchema'
import type { WorkspaceSearchProgress } from '@shared/workspace/workspaceSearchProgress'
import { assertObjectJsonSchema, createHarnessCore, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { projectWorkspaceFileOutputForModel, safeRuntimeTraversalCapabilityDataForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { issueHbsBaselineToolExecutionGrant } from '../permissions/baseline-tool-execution-grant'
import { resetTestHbsSessionSecurityInstances } from '../permissions/test-support/create-turn-permission-state'
import { useGrepInputTestProfile } from './grep-input-profile.fixture'
import {
  executeMainOwnedManualWorkspaceCapability,
  executeMainOwnedWorkspaceCapability,
  type MainOwnedWorkspaceFilesystemAuthority,
} from './main-owned-workspace-capability-executor'
import { issueManualWorkbenchWorkspaceCapabilityGrant } from './manual-workbench-workspace-capability-grant'
import * as searchDirectories from './structured-search-input-directory'
import * as searchSnapshots from './workspace-search-snapshots'
import { admitSearchTurn, executeSnapshotTool } from './workspace-search-snapshots.fixture'
import {
  getWorkspaceTraversalWorkerPoolDiagnostics,
  resetWorkspaceTraversalWorkerPoolDiagnosticsForTests,
  shutdownWorkspaceTraversalWorkerPool,
} from './workspace-traversal-worker-pool'

vi.mock('../permissions/session-security-instance', async () => (
  await import('../permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

const textEncodings = [
  { encode: (text: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]) },
  { encode: (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) },
  { encode: (text: string) => {
    const le = Buffer.from(text, 'utf16le')
    for (let index = 0; index + 1 < le.length; index += 2) {
      const byte = le[index]!
      le[index] = le[index + 1]!
      le[index + 1] = byte
    }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), le])
  } },
] as const

describe('Main filesystem traversal and search capability execution', () => {
  useGrepInputTestProfile()
  const artifactRoot = path.resolve('.tmp/test-artifacts/workspace-traversal-20260920')
  const sessionId = 'traversal-responsiveness'
  let root: string
  let context: ReturnType<typeof issueMainOwnedWorkspaceContext>
  let authority: MainOwnedWorkspaceFilesystemAuthority

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'run-')))
    const dependencies = { loadWorkspaces: () => [{ id: sessionId, name: sessionId, path: root, branch: '', sessionId }] }
    context = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: sessionId, folderPath: root, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime',
    })
    authority = { ...createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies) }
  })

  afterEach(() => {
    releaseMainWorkspaceToolExecutionContext(context)
    vi.restoreAllMocks()
    if (!root.startsWith(artifactRoot + path.sep)) throw new Error('test artifact path mismatch')
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  function execute(name: string, args: Record<string, unknown>, signal?: AbortSignal, onSearchProgress?: (progress: WorkspaceSearchProgress) => void) {
    const capability = createBuiltinCapability(name)
    const manualGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args })
    if (!manualGrant) throw new Error('test grant unavailable')
    return executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId, workspacePath: root }, {
      executionContext: context, manualGrant, filesystemAuthority: authority, signal, onSearchProgress,
    })
  }

  function files(count: number) {
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(root, `source-${String(i).padStart(3, '0')}.txt`), `MATCH_${i}\n`)
  }

  it('continues a directory listing past its old fixed result cap and rejects replaced cursors', async () => {
    files(503)
    try {
      const first = await execute('list_files', { maxEntries: 500 })
      const data = first.data as { entries: string[]; nextList: { cursor: string; maxEntries: number } }
      expect(data.entries).toHaveLength(500)
      expect(data.nextList.cursor).toMatch(/^list:/u)
      const second = await execute('list_files', data.nextList)
      const next = second.data as { entries: string[] }
      expect(next.entries).toHaveLength(3)
      expect(new Set([...data.entries, ...next.entries]).size).toBe(503)
      expect(second).toMatchObject({ data: { limited: false, complete: true, nextList: null } })
      await expect(execute('list_files', { ...data.nextList, recursive: true })).rejects.toThrow('list_cursor_query_mismatch')
    } finally {
      searchSnapshots.clearAllWorkspaceSearchSnapshots()
    }

    const sub = path.join(root, 'cursor-check')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'a.txt'), 'first')
    fs.writeFileSync(path.join(sub, 'b.txt'), 'next')
    try {
      const first = await execute('list_files', { path: 'cursor-check', maxEntries: 1 })
      const data = first.data as { entries: string[]; nextList: { cursor: string; maxEntries: number } }
      const next = path.join(sub, data.entries[0]?.endsWith('/a.txt') ? 'b.txt' : 'a.txt')
      fs.renameSync(next, `${next}.old`)
      fs.writeFileSync(next, 'replacement')
      await expect(execute('list_files', data.nextList)).rejects.toThrow('list_snapshot_unavailable')
    } finally {
      searchSnapshots.clearAllWorkspaceSearchSnapshots()
    }
  })

  it('reports search phases and observed counts before the final result without changing it', async () => {
    files(3)
    const progress: WorkspaceSearchProgress[] = []
    const result = await execute('search_files', { pattern: 'MATCH', max_results: 20 }, undefined, value => progress.push(value))
    expect(progress[0]).toMatchObject({ phase: 'scanning', scannedFiles: 0, matchCount: 0 })
    expect(progress.some(value => value.phase === 'searching' && value.scannedFiles === 3)).toBe(true)
    expect(progress.at(-1)).toMatchObject({ phase: 'cleanup', scannedFiles: 3, readBytes: 24, matchCount: 3 })
    expect(result).toMatchObject({ ok: true, data: { matchCount: 3, complete: true } })
    expect(JSON.stringify(result)).not.toContain('file_search')
  })

  const traversalCases = [
    { name: 'list_files', args: { recursive: true }, result: { entries: ['readable.txt'] } },
    { name: 'glob_files', args: { pattern: '**/*.txt' }, result: { matches: [{ path: 'readable.txt', kind: 'file' }] } },
    { name: 'search_files', args: { pattern: 'needle' }, result: { matches: ['readable.txt:1:needle'] } },
    { name: 'search_files', args: { pattern: 'needle', output_mode: 'files_with_matches' }, result: { matches: ['readable.txt'] } },
  ]

  it.each(traversalCases)('keeps verified results when $name encounters an inaccessible child ($args)', async ({ name, args, result }) => {
    fs.writeFileSync(path.join(root, 'blocked.txt'), 'needle hidden\n')
    fs.writeFileSync(path.join(root, 'readable.txt'), 'needle\n')
    const resolve = authority.resolvePathWithinToolExecutionContext.bind(authority)
    authority = { ...authority, resolvePathWithinToolExecutionContext: (value, requested, mode) => {
      if (requested === path.join(root, 'blocked.txt')) throw Object.assign(new Error('private resolved target must not be disclosed'), { code: 'EPERM' })
      return resolve(value, requested, mode)
    } }
    expect(await execute(name, args)).toMatchObject({ ok: true, data: {
      ...result, complete: false, skippedCount: 1, skipped: [{ path: 'blocked.txt', reasonCode: 'EPERM' }],
      ...(name === 'list_files' ? { limited: true } : { truncated: true }),
    } })
    await expect(execute(name, { ...args, path: path.join(root, 'blocked.txt') })).rejects.toThrow('private resolved target')
  })

  it.each(traversalCases)('skips existing reparse children in $name without resolving or reading their targets ($args)', async ({ name, args, result }) => {
    fs.mkdirSync(path.join(root, 'node_modules', 'private'), { recursive: true })
    fs.writeFileSync(path.join(root, 'node_modules', 'private', 'hidden.txt'), 'needle secret\n')
    fs.writeFileSync(path.join(root, 'readable.txt'), 'needle\n')
    const link = path.join(root, 'linked')
    fs.symlinkSync(path.join(root, 'node_modules', 'private'), link, process.platform === 'win32' ? 'junction' : 'dir')
    const resolve = vi.fn(authority.resolvePathWithinToolExecutionContext.bind(authority))
    authority = { ...authority, resolvePathWithinToolExecutionContext: resolve }
    expect(await execute(name, args)).toMatchObject({ ok: true, data: {
      ...result, complete: false, skippedCount: 1, skipped: [{ path: 'linked', reasonCode: 'workspace_path_reparse_escape' }],
    } })
    expect(resolve.mock.calls.some(([, requested]) => requested === link || String(requested).startsWith(link + path.sep))).toBe(false)
    await expect(execute(name, { ...args, path: link })).rejects.toThrow('workspace_path_reparse_escape')
  })

  it.each(traversalCases)('reports an unreadable descendant directory in $name without losing other matches ($args)', async ({ name, args, result }) => {
    const blocked = path.join(root, 'locked')
    fs.mkdirSync(blocked)
    fs.writeFileSync(path.join(blocked, 'hidden.txt'), 'needle hidden\n')
    fs.writeFileSync(path.join(root, 'readable.txt'), 'needle\n')
    const readdir = fs.promises.readdir
    vi.spyOn(fs.promises, 'readdir').mockImplementation((...parameters) => {
      if (parameters[0] === blocked) return Promise.reject(Object.assign(new Error('directory read denied'), { code: 'EACCES', path: blocked }))
      return Reflect.apply(readdir, fs.promises, parameters)
    })
    expect(await execute(name, args)).toMatchObject({ ok: true, data: {
      ...(name === 'list_files' ? { entries: ['locked/', 'readable.txt'] } : result),
      complete: false, skippedCount: 1, skipped: [{ path: 'locked', reasonCode: 'EACCES' }],
    } })
    await expect(execute(name, { ...args, path: blocked })).rejects.toThrow('directory read denied')
  })

  it.each(['content', 'files_with_matches'] as const)('keeps grep matches when a source file cannot be opened (%s)', async outputMode => {
    const blocked = path.join(root, 'blocked.txt')
    fs.writeFileSync(blocked, 'needle hidden\n')
    fs.writeFileSync(path.join(root, 'readable.txt'), 'needle\n')
    const open = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((...parameters) => {
      if (parameters[0] === blocked) throw Object.assign(new Error('source read denied'), { code: 'EACCES', path: blocked })
      return Reflect.apply(open, fs, parameters)
    })
    expect(await execute('search_files', { pattern: 'needle', output_mode: outputMode })).toMatchObject({ ok: true, data: {
      matches: [outputMode === 'content' ? 'readable.txt:1:needle' : 'readable.txt'],
      complete: false, skippedCount: 1, skipped: [{ path: 'blocked.txt', reasonCode: 'EACCES' }],
    } })
    await expect(execute('search_files', { path: blocked, pattern: 'needle', output_mode: outputMode })).rejects.toThrow('source read denied')
  })

  it.each(traversalCases)('rejects a captured child directory replaced during a denied $name read ($args)', async ({ name, args }) => {
    const child = path.join(root, 'locked')
    fs.mkdirSync(child)
    const readdir = fs.promises.readdir
    vi.spyOn(fs.promises, 'readdir').mockImplementation((...parameters) => {
      if (parameters[0] === child) {
        fs.renameSync(child, child + '-original')
        fs.mkdirSync(child)
        return Promise.reject(Object.assign(new Error('read denied'), { code: 'EACCES', path: child }))
      }
      return Reflect.apply(readdir, fs.promises, parameters)
    })
    await expect(execute(name, args)).rejects.toThrow('structured_workspace_path_identity_changed')
  })

  it('propagates private snapshot write failures and worker exclusive-create EEXIST without swallowing them', async () => {
    fs.writeFileSync(path.join(root, 'readable.txt'), 'needle\n'.repeat(10_000))
    const directory = await searchDirectories.createStructuredSearchInputDirectory()
    const existing = path.join(directory, 'file-000000')
    try {
      fs.writeFileSync(existing, 'existing input', { flag: 'wx' })
      vi.spyOn(searchDirectories, 'createStructuredSearchInputDirectory').mockResolvedValueOnce(directory)
      await expect(execute('search_files', { pattern: 'needle' })).rejects.toThrow('EEXIST')
      expect(fs.readFileSync(existing, 'utf8')).toBe('existing input')
    } finally {
      fs.unlinkSync(existing)
      await searchDirectories.retireStructuredSearchInputDirectory(directory)
    }

    // Pin this injected I/O failure to Main (worker threads have their own fs module).
    authority = { ...authority, resolvePathWithinToolExecutionContext: authority.resolvePathWithinToolExecutionContext.bind(authority) }
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation((...parameters) => {
      if (typeof parameters[1] === 'number' && parameters[1] & fs.constants.O_EXCL) {
        return Promise.reject(Object.assign(new Error('private snapshot write denied'), { code: 'EACCES', path: String(parameters[0]) }))
      }
      return Reflect.apply(open, fs.promises, parameters)
    })
    await expect(execute('search_files', { pattern: 'needle' })).rejects.toThrow('private snapshot write denied')
  })

  it.each(traversalCases)('does not turn a retired authority or cancellation into a partial $name result ($args)', async ({ name, args }) => {
    fs.writeFileSync(path.join(root, 'blocked.txt'), 'needle hidden\n')
    const resolve = authority.resolvePathWithinToolExecutionContext.bind(authority)
    const controller = new AbortController()
    let retire = false
    authority = { ...authority, resolvePathWithinToolExecutionContext: (value, requested, mode) => {
      if (requested === path.join(root, 'blocked.txt')) {
        if (retire) releaseMainWorkspaceToolExecutionContext(context)
        else controller.abort()
        throw Object.assign(new Error('read denied'), { code: 'EPERM' })
      }
      return resolve(value, requested, mode)
    } }
    await expect(execute(name, args, controller.signal)).rejects.toThrow(/cancelled|aborted/i)
    retire = true
    await expect(execute(name, args)).rejects.toThrow('workspace_authority_not_main_issued')
  })

  it.each(['hbs_permission_profile_read_denied', 'hbs_permission_profile_no_matching_path_rule'])('returns an incomplete empty search for a child denied by %s', async reasonCode => {
    fs.writeFileSync(path.join(root, 'blocked.txt'), 'needle hidden\n')
    const resolve = authority.resolvePathWithinToolExecutionContext.bind(authority)
    authority = { ...authority, resolvePathWithinToolExecutionContext: (value, requested, mode) => {
      if (requested === path.join(root, 'blocked.txt')) throw new Error(reasonCode)
      return resolve(value, requested, mode)
    } }
    expect(await execute('search_files', { pattern: 'needle' })).toMatchObject({ ok: true, data: {
      matches: [], matchCount: 0, truncated: true, complete: false, skippedCount: 1,
      skipped: [{ path: 'blocked.txt', reasonCode }],
    } })
  })

  it.each(['ENOENT', 'EIO', 'hbs_permission_profile_unavailable'])('does not swallow %s as a child permission failure', async reason => {
    fs.writeFileSync(path.join(root, 'blocked.txt'), 'needle hidden\n')
    const resolve = authority.resolvePathWithinToolExecutionContext.bind(authority)
    authority = { ...authority, resolvePathWithinToolExecutionContext: (value, requested, mode) => {
      if (requested === path.join(root, 'blocked.txt')) throw Object.assign(new Error(reason), { code: reason })
      return resolve(value, requested, mode)
    } }
    await expect(execute('glob_files', { pattern: '*' })).rejects.toThrow(reason)
    await expect(execute('search_files', { pattern: 'needle' })).rejects.toThrow(reason)
  })

  it.each(['content', 'files_with_matches'] as const)('reports invalid grep regex with/without candidates and preserves ripgrep syntax (%s)', async outputMode => {
    const invalidArgs = { pattern: '[', output_mode: outputMode }
    await expect(execute('search_files', invalidArgs)).rejects.toThrow(/regex parse error/)
    fs.writeFileSync(path.join(root, 'sample.txt'), 'unrelated\n')
    await expect(execute('search_files', invalidArgs)).rejects.toThrow(/regex parse error/)
    await expect(execute('search_files', { ...invalidArgs, glob: '*.ts' })).rejects.toThrow(/regex parse error/)

    const args = { pattern: '(?i)needle', output_mode: outputMode }
    const empty = { ok: true, data: {
      matches: [], binaryMatchCount: 0, truncated: false,
      ...(outputMode === 'content' ? { matchCount: 0 } : { outputMode, fileCount: 0 }),
    } }
    expect(await execute('search_files', args)).toMatchObject(empty)
    expect(await execute('search_files', { ...args, glob: '*.ts' })).toMatchObject(empty)
    fs.writeFileSync(path.join(root, 'sample.txt'), 'NEEDLE\n')
    expect(await execute('search_files', args)).toMatchObject({ ok: true, data: {
      matches: [outputMode === 'content' ? 'sample.txt:1:NEEDLE' : 'sample.txt'], truncated: false,
    } })
  })

  it.each([
    ['glob_files', undefined], ['search_files', undefined], ['search_files', 'files_with_matches'],
  ] as const)('processes cancellation during %s traversal (%s) before scanning every file', async (name, outputMode) => {
    files(200)
    const controller = new AbortController()
    const seen = new Set<string>()
    const original = authority.captureHostReadablePathIdentity.bind(authority)
    authority = { ...authority, captureHostReadablePathIdentity: input => {
      const identity = original(input)
      if (identity.kind === 'file') seen.add(input.target.absolutePath)
      if (seen.size === 5 && !controller.signal.aborted) setImmediate(() => controller.abort())
      return identity
    } }
    const outcome = await execute(name, {
      pattern: name === 'glob_files' ? '**/*.txt' : 'MATCH', max_results: 200,
      ...(outputMode ? { output_mode: outputMode } : {}),
    }, controller.signal)
      .then(() => 'completed', error => error instanceof Error ? error.name : 'unknown')
    await nextEventLoop()
    expect(controller.signal.aborted).toBe(true)
    expect(outcome).toBe('AbortError')
    expect(seen.size).toBeLessThan(200)
  })

  it('keeps complete glob and grep results while the event loop handles other work', async () => {
    files(30)
    let observedDuringRun = false, finished = false
    const pending = execute('glob_files', { pattern: '**/*.txt', max_results: 100 })
    setImmediate(() => { observedDuringRun = !finished })
    const glob = await pending
    finished = true
    await nextEventLoop()
    expect(observedDuringRun).toBe(true)
    expect(glob).toMatchObject({ ok: true, data: { matchCount: 30, truncated: false, scanLimited: false } })
    expect(await execute('search_files', { pattern: 'MATCH', max_results: 100 })).toMatchObject({ ok: true, data: { matchCount: 30, truncated: false } })
  })

  it.each(['content', 'files_with_matches'] as const)('prunes path-qualified exclusions and matches basename/root/brace grep globs (%s)', async outputMode => {
    const irrelevant = path.join(root, 'a-large')
    fs.mkdirSync(path.join(irrelevant, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(irrelevant, 'nested', 'deep.txt'), 'needle excluded\n')
    fs.mkdirSync(path.join(root, 'scope', 'target', 'keep'), { recursive: true })
    fs.mkdirSync(path.join(root, 'scope', 'other'), { recursive: true })
    fs.writeFileSync(path.join(root, 'scope', 'target', 'keep', 'hit.txt'), 'needle target\n')
    fs.writeFileSync(path.join(root, 'scope', 'other', 'hit.txt'), 'needle other\n')
    fs.writeFileSync(path.join(root, 'hit.txt'), 'needle root\n')

    let now = Date.now()
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const visitedExcluded: string[] = []
    const original = authority.captureHostReadablePathIdentity.bind(authority)
    authority = { ...authority, captureHostReadablePathIdentity: input => {
      if (input.target.absolutePath.startsWith(irrelevant + path.sep)) {
        visitedExcluded.push(input.target.absolutePath)
        now += 60_000
      }
      return original(input)
    } }

    expect(await execute('search_files', { pattern: 'needle', glob: 'scope/target/keep/hit.txt', output_mode: outputMode, timeout_ms: 5000 })).toMatchObject({
      ok: true, data: { matches: [outputMode === 'content' ? 'scope/target/keep/hit.txt:1:needle target' : 'scope/target/keep/hit.txt'], truncated: false },
    })
    expect(visitedExcluded).toEqual([])
    dateSpy.mockRestore()

    expect(await execute('search_files', { pattern: 'needle', glob: 'hit.txt', output_mode: outputMode })).toMatchObject({
      ok: true, data: {
        matches: outputMode === 'content'
          ? ['hit.txt:1:needle root', 'scope/other/hit.txt:1:needle other', 'scope/target/keep/hit.txt:1:needle target']
          : ['hit.txt', 'scope/other/hit.txt', 'scope/target/keep/hit.txt'],
        truncated: false,
      },
    })

    const target = 'scope/target/keep/hit.txt', other = 'scope/other/hit.txt'
    for (const { glob, paths } of [
      { glob: 'target/keep/*.txt', paths: [target] },
      { glob: 'scope/target/keep/*.txt', paths: [target] },
      { glob: 'target/{keep,missing}/*.txt', paths: [target] },
      { glob: '{target/keep,other}/hit.txt', paths: [other, target] },
      { glob: '**/*.txt', paths: [other, target] },
      { glob: undefined, paths: [other, target] },
    ]) {
      const result = await execute('search_files', { path: 'scope', pattern: 'needle', output_mode: outputMode, ...(glob ? { glob } : {}) })
      const matches = outputMode === 'content'
        ? paths.map(file => `${file}:1:needle ${file === target ? 'target' : 'other'}`)
        : paths
      expect(result, glob ?? 'unfiltered').toMatchObject({ ok: true, data: { matches, truncated: false } })
    }
  })

  it.each([
    ['glob_files', undefined], ['search_files', 'content'], ['search_files', 'files_with_matches'],
  ] as const)('matches wildcard brace branches and prunes impossible descendants: %s (%s)', async (name, outputMode) => {
    const paths = [
      'docs/note.md', 'README.md', 'root.ts', 'src/file[1].ts',
      'src/main.ts', 'src/nested/view.tsx', 'src-tools/tool.ts', 'tests/main.test.ts',
    ]
    for (const [index, file] of [...paths, 'node_modules/hidden.ts', '.git/hidden.ts'].entries()) {
      const absolutePath = path.join(root, 'scope', file)
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
      fs.writeFileSync(absolutePath, 'needle\n')
      const modified = new Date(Date.UTC(2026, 0, 1, 0, index))
      fs.utimesSync(absolutePath, modified, modified)
    }
    fs.writeFileSync(path.join(root, 'outside.ts'), 'needle\n')
    const cases = [
      { glob: '**/{*.ts,*.tsx}', paths: paths.slice(2) },
      { glob: '{src/**/*.ts,tests/**/*.ts}', paths: ['src/main.ts', 'src/file[1].ts', 'tests/main.test.ts'] },
      { glob: '{src*,tests}/**/*.ts', paths: ['src/main.ts', 'src/file[1].ts', 'src-tools/tool.ts', 'tests/main.test.ts'] },
      { glob: 'scope/{src*,tests}/**/*.ts', paths: ['src/main.ts', 'src/file[1].ts', 'src-tools/tool.ts', 'tests/main.test.ts'] },
      { glob: '{**.ts,README.md}', paths: ['README.md', 'root.ts', 'src/main.ts', 'src/file[1].ts', 'src-tools/tool.ts', 'tests/main.test.ts'] },
      { glob: 'src/{**.tsx,*.ts}', paths: ['src/main.ts', 'src/file[1].ts', 'src/nested/view.tsx'] },
      { glob: '.\\{SRC*,TESTS}\\**\\*.TS', paths: ['src/main.ts', 'src/file[1].ts', 'src-tools/tool.ts', 'tests/main.test.ts'] },
      { glob: 'src/{file[[]1[]]*.ts,missing?.ts}', paths: ['src/file[1].ts'] },
      { glob: 'src/{file[1]*.ts,missing?.ts}', paths: [] },
      { glob: '{missing*,absent?}/*.ts', paths: [] },
    ]
    for (const { glob, paths: expectedPaths } of cases) {
      const result = await execute(name, {
        path: 'scope', ...(name === 'glob_files' ? { pattern: glob } : { pattern: 'needle', glob, output_mode: outputMode }),
      })
      const ordered = paths.filter(file => expectedPaths.includes(file))
      if (name === 'glob_files') ordered.reverse()
      const matches = ordered.map(file => name === 'glob_files'
        ? { path: `scope/${file}`, kind: 'file' }
        : outputMode === 'content' ? `scope/${file}:1:needle` : `scope/${file}`)
      expect(result, glob).toMatchObject({ ok: true, data: { matches, truncated: false,
        ...(name === 'glob_files' ? { matchCount: matches.length, scanLimited: false } : {}),
      } })
    }

    const visited: string[] = []
    const original = authority.captureHostReadablePathIdentity.bind(authority)
    authority = { ...authority, captureHostReadablePathIdentity: input => {
      visited.push(path.relative(root, input.target.absolutePath).replaceAll('\\', '/'))
      return original(input)
    } }
    const pruneGlob = '{src*,tests}/*.ts'
    await execute(name, { path: 'scope', ...(name === 'glob_files' ? { pattern: pruneGlob } : { pattern: 'needle', glob: pruneGlob, output_mode: outputMode }) })
    expect(visited).not.toContain('scope/src/nested/view.tsx')
    expect(visited).not.toContain('scope/docs/note.md')
  })

  it('keeps directory glob ordering/truncation and rejects replaced directory or retired context during yield', async () => {
    for (const [index, name] of ['src-old', 'src-new'].entries()) {
      const directory = path.join(root, name)
      fs.mkdirSync(directory)
      const modified = new Date(Date.UTC(2026, 0, 1, 0, index))
      fs.utimesSync(directory, modified, modified)
    }
    expect(await execute('glob_files', { pattern: '{src*,tests}', max_results: 1 })).toMatchObject({
      ok: true, data: { matches: [{ path: 'src-new', kind: 'directory' }], matchCount: 2, truncated: true, scanLimited: false },
    })

    files(30)
    const original = authority.captureHostReadablePathIdentity.bind(authority)
    let scheduled = false
    authority = { ...authority, captureHostReadablePathIdentity: input => {
      const identity = original(input)
      if (!scheduled && identity.kind === 'directory') {
        scheduled = true
        setImmediate(() => {
          fs.renameSync(root, root + '-old')
          fs.mkdirSync(root)
          fs.writeFileSync(path.join(root, 'replacement.txt'), 'must not be returned')
        })
      }
      return identity
    } }
    try {
      await expect(execute('glob_files', { pattern: '**/*.txt' })).rejects.toThrow(/identity|changed|path|ENOENT/i)
    } finally {
      await nextEventLoop()
      fs.rmSync(root + '-old', { recursive: true, force: true })
    }
  })

  it('rejects a workspace context retired while traversal yields', async () => {
    files(30)
    const pending = execute('glob_files', { pattern: '**/*.txt' })
    setImmediate(() => releaseMainWorkspaceToolExecutionContext(context))
    await expect(pending).rejects.toThrow()
  })

  it('skips .hongbaoshu and .gitignore paths by default while honoring explicit path and glob targets', async () => {
    fs.writeFileSync(path.join(root, '.gitignore'), ['/runtime/', 'dist/', 'designs/', 'docs/walkthrough.md'].join('\n'))
    for (const dir of ['.hongbaoshu/runtime/codex', '.hongbaoshu/memory', 'runtime', 'shared/runtime', 'dist', 'designs', 'docs']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true })
    }
    fs.writeFileSync(path.join(root, '.hongbaoshu/runtime/codex/cache.txt'), 'needle internal\n')
    fs.writeFileSync(path.join(root, '.hongbaoshu/memory/MEMORY.md'), 'needle memory\n')
    fs.writeFileSync(path.join(root, 'runtime/state.txt'), 'needle root-runtime\n')
    fs.writeFileSync(path.join(root, 'shared/runtime/index.ts'), 'needle shared-runtime\n')
    fs.writeFileSync(path.join(root, 'dist/bundle.js'), 'needle dist-bundle\n')
    fs.writeFileSync(path.join(root, 'designs/mockup.html'), 'needle design-mockup\n')
    fs.writeFileSync(path.join(root, 'docs/walkthrough.md'), 'needle walkthrough\n')
    fs.writeFileSync(path.join(root, 'docs/guide.md'), 'needle guide\n')

    const globPaths = ((await execute('glob_files', { pattern: '**/*' })).data as { matches: Array<{ path: string }> }).matches.map(r => r.path)
    expect(globPaths).toContain('shared/runtime/index.ts')
    expect(globPaths).toContain('docs/guide.md')
    for (const hidden of ['.hongbaoshu/runtime/codex/cache.txt', '.hongbaoshu/memory/MEMORY.md', 'runtime/state.txt', 'dist/bundle.js', 'designs/mockup.html', 'docs/walkthrough.md']) {
      expect(globPaths).not.toContain(hidden)
    }

    expect(await execute('search_files', { pattern: 'needle', output_mode: 'files_with_matches' })).toMatchObject({ ok: true, data: { matches: ['docs/guide.md', 'shared/runtime/index.ts'] } })
    expect(await execute('search_files', { path: '.hongbaoshu/memory', pattern: 'needle', output_mode: 'files_with_matches' })).toMatchObject({ ok: true, data: { matches: ['.hongbaoshu/memory/MEMORY.md'] } })
    expect(await execute('search_files', { path: 'dist', pattern: 'needle', output_mode: 'files_with_matches' })).toMatchObject({ ok: true, data: { matches: ['dist/bundle.js'] } })
    expect(await execute('search_files', { pattern: 'needle', glob: 'dist/**', output_mode: 'files_with_matches' })).toMatchObject({ ok: true, data: { matches: ['dist/bundle.js'] } })
    expect(await execute('search_files', { pattern: 'needle', glob: 'docs/walkthrough.md', output_mode: 'files_with_matches' })).toMatchObject({ ok: true, data: { matches: ['docs/walkthrough.md'] } })
  })

  it('round-trips literal names, counts lines/matches, and samples glob by_directory previews', async () => {
    const fixtures = new Map([['same.txt', 1], [' same.txt', 2], ['same.txt\u00a0', 3]])
    for (const [name, hits] of fixtures) fs.writeFileSync(path.join(root, name), 'needle '.repeat(hits) + '\ntail')
    const counts = safeRuntimeTraversalCapabilityDataForModel(await execute('search_files', { pattern: 'needle', output_mode: 'count', count_unit: 'matches' })) as { data: { counts: { path: string; count: number }[] } }
    const preview = safeRuntimeTraversalCapabilityDataForModel(await execute('glob_files', { pattern: '*', preview: 'by_directory' })) as { data: { matches: { path: string }[] } }
    expect(new Map(counts.data.counts.map(row => [row.path, row.count]))).toEqual(fixtures)
    expect(new Set(preview.data.matches.map(row => row.path))).toEqual(new Set(fixtures.keys()))
    for (const { path: name } of preview.data.matches) {
      const read = projectWorkspaceFileOutputForModel(await execute('file_read', { path: name, ranges: [{ offset: 1, limit: 1 }] })) as { data: { ranges: { content: string; nextRead: Record<string, unknown> }[] } }
      expect(read.data.ranges[0]!.content).toBe('1: ' + 'needle '.repeat(fixtures.get(name)!))
      expect((await execute('file_read', read.data.ranges[0]!.nextRead)).data).toMatchObject({ path: name, content: '2: tail' })
    }

    fs.mkdirSync(path.join(root, 'scope'))
    fs.writeFileSync(path.join(root, 'scope', 'words.txt'), 'TOKEN token\nother\ntoken\n')
    fs.writeFileSync(path.join(root, 'scope', 'binary.txt'), Buffer.from('token\0token\n'))
    fs.writeFileSync(path.join(root, 'scope', 'ignored.md'), 'token')
    const countArgs = { path: 'scope', pattern: 'token', glob: '*.txt', case_insensitive: true, context_lines: 2, output_mode: 'count' }
    for (const [unit, count] of [['lines', 2], ['matches', 3]] as const) {
      const result = await execute('search_files', { ...countArgs, ...(unit === 'matches' ? { count_unit: unit } : {}) })
      expect(safeRuntimeTraversalCapabilityDataForModel(result)).toMatchObject({ data: { outputMode: 'count', countUnit: unit, fileCount: 2, binaryMatchCount: 1, complete: true,
        counts: expect.arrayContaining([{ path: 'scope/words.txt', count }, { path: 'scope/binary.txt', binary: true }]) } })
      expect(result.data).not.toHaveProperty('matches')
    }
    expect((await execute('search_files', { ...countArgs, max_results: 1 })).data).toMatchObject({ fileCount: 1, truncated: true, complete: false })
    expect((await execute('search_files', { ...countArgs, pattern: 'absent' })).data).toMatchObject({ counts: [], fileCount: 0, complete: true })
    await expect(execute('search_files', { ...countArgs, pattern: '(' })).rejects.toThrow()
    await expect(execute('search_files', { ...countArgs, count_unit: 'other' })).rejects.toThrow(/count_unit/)
    await expect(execute('search_files', { ...countArgs, output_mode: 'content', count_unit: 'lines' })).rejects.toThrow(/count_unit/)

    for (const [name, time] of [['new/a', 108], ['new/b', 107], ['new/c', 106], ['old/d', 103], ['old/e', 101], ['root', 100]] as const) {
      const file = path.join(root, 'project', name + '.ts')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, '')
      fs.utimesSync(file, 1700000000 + time, 1700000000 + time)
    }
    const globArgs = { path: 'project', pattern: '**/*.ts', max_results: 3 }
    expect((await execute('glob_files', globArgs)).data).toMatchObject({ matches: [{ path: 'project/new/a.ts' }, { path: 'project/new/b.ts' }, { path: 'project/new/c.ts' }] })
    expect(safeRuntimeTraversalCapabilityDataForModel(await execute('glob_files', { ...globArgs, preview: 'by_directory' }))).toMatchObject({ data: {
      matches: [{ path: 'project/new/a.ts' }, { path: 'project/old/d.ts' }, { path: 'project/root.ts' }],
      matchCount: 6, truncated: true, scanLimited: false, observedTopLevelCount: 3, shownTopLevelCount: 3,
    } })
    expect((await execute('glob_files', { ...globArgs, preview: 'by_directory', max_results: 2 })).data).toMatchObject({ shownTopLevelCount: 2 })
    expect((await execute('glob_files', { ...globArgs, preview: 'by_directory', max_results: 6 })).data).toMatchObject({ complete: true })
  })

  it('searches recognized encodings and binary files without rewriting originals, including explicit files and node_modules', async () => {
    fs.mkdirSync(path.join(root, 'nested'))
    fs.mkdirSync(path.join(root, 'node_modules'))
    const encodedFiles = textEncodings.map(({ encode }, index) => ({ name: `nested/encoded-${index}.txt`, bytes: encode('before\r\n中文 needle\r\nafter') }))
    encodedFiles.push({ name: 'nested/legacy.txt', bytes: Buffer.concat([Buffer.from('before\r\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from(' needle\r\nafter')]) })
    const binaryFile = { name: 'nested/binary.dat', bytes: Buffer.from('needle\0binary payload') }
    for (const file of [...encodedFiles, binaryFile]) fs.writeFileSync(path.join(root, file.name), file.bytes)
    fs.writeFileSync(path.join(root, 'node_modules', 'picked.txt'), 'needle selected\n')

    const textSearch = await execute('search_files', { path: 'nested', pattern: '中文', context_lines: 1 })
    expect(textSearch).toMatchObject({ data: { matchCount: encodedFiles.length, binaryMatchCount: 0 } })
    for (const file of encodedFiles) {
      expect((textSearch.data as { matches: string[] }).matches).toContain(`${file.name}:2:中文 needle`)
      expect((await execute('search_files', { path: file.name, pattern: '中文 NEEDLE', case_insensitive: true, context_lines: 1 })).data).toMatchObject({
        path: file.name, matches: [`${file.name}:1:before`, `${file.name}:2:中文 needle`, `${file.name}:3:after`], matchCount: 1, binaryMatchCount: 0,
      })
      expect((await execute('search_files', { path: file.name, pattern: '中文 NEEDLE', case_insensitive: true, output_mode: 'files_with_matches' })).data).toMatchObject({
        path: file.name, matches: [file.name], fileCount: 1, binaryMatchCount: 0,
      })
    }

    expect((await execute('search_files', { path: 'nested', pattern: 'needle', output_mode: 'files_with_matches' })).data).toMatchObject({
      matches: expect.arrayContaining([...encodedFiles, binaryFile].map(file => file.name)), fileCount: encodedFiles.length + 1, binaryMatchCount: 1, truncated: false,
    })
    expect((await execute('search_files', { path: binaryFile.name, pattern: 'needle', output_mode: 'files_with_matches' })).data).toMatchObject({
      matches: [binaryFile.name], fileCount: 1, binaryMatchCount: 1, truncated: false,
    })
    for (const file of [...encodedFiles, binaryFile]) expect(fs.readFileSync(path.join(root, file.name))).toEqual(file.bytes)

    expect((await execute('search_files', { path: 'node_modules/picked.txt', pattern: 'needle' })).data).toMatchObject({
      matches: ['node_modules/picked.txt:1:needle selected'], matchCount: 1, truncated: false,
    })
    for (const outputMode of ['content', 'files_with_matches'] as const) {
      for (const glob of ['*.txt', 'nested/*.txt', '*.ts']) {
        const res = await execute('search_files', { path: encodedFiles[0]!.name, pattern: 'needle', glob, output_mode: outputMode })
        expect(res.data, `${outputMode}:${glob}`).toMatchObject({
          matches: glob === '*.ts' ? [] : [outputMode === 'content' ? `${encodedFiles[0]!.name}:2:中文 needle` : encodedFiles[0]!.name],
          truncated: false,
        })
      }
    }
  })

  it.each(['content', 'files_with_matches'] as const)('rejects an explicit search file replaced before snapshotting (%s)', async outputMode => {
    const target = path.join(root, 'picked.txt')
    fs.writeFileSync(target, 'needle original\n')
    const original = authority.captureHostReadablePathIdentity.bind(authority)
    let replaced = false
    authority.captureHostReadablePathIdentity = input => {
      const identity = original(input)
      if (!replaced && input.target.absolutePath === target && identity.kind === 'file') {
        replaced = true
        fs.renameSync(target, path.join(root, 'original.txt'))
        fs.writeFileSync(target, 'needle replacement\n')
      }
      return identity
    }
    await expect(execute('search_files', { path: 'picked.txt', pattern: 'needle', output_mode: outputMode })).rejects.toThrow()
    expect(replaced).toBe(true)
  })

  it('dedupes files_with_matches without leaking bodies and honors large context_lines and result windows', async () => {
    fs.writeFileSync(path.join(root, 'a.ts'), 'NEEDLE private body\n'.repeat(300))
    fs.writeFileSync(path.join(root, 'b.txt'), 'needle second payload\n')
    fs.writeFileSync(path.join(root, 'c.txt'), 'unrelated\n')

    const defaults = await execute('search_files', { pattern: 'needle', case_insensitive: true, max_results: 2 })
    expect(await execute('search_files', { pattern: 'needle', case_insensitive: true, max_results: 2, output_mode: 'content' })).toEqual(defaults)
    expect(defaults.data).toMatchObject({ matches: ['a.ts:1:NEEDLE private body', 'a.ts:2:NEEDLE private body'], matchCount: 2, truncated: true })

    const scopedFilenames = await execute('search_files', { pattern: 'needle', glob: '*.ts', case_insensitive: true, output_mode: 'files_with_matches' })
    expect(scopedFilenames.data).toMatchObject({ matches: ['a.ts'], fileCount: 1, truncated: false })
    expect(JSON.stringify(scopedFilenames)).not.toContain('private body')

    const allFilenames = await execute('search_files', { pattern: 'needle', case_insensitive: true, max_results: 2, context_lines: 2, output_mode: 'files_with_matches' })
    expect(allFilenames.data).toEqual({
      pattern: 'needle', path: '.', outputMode: 'files_with_matches',
      matches: ['a.ts', 'b.txt'], fileCount: 2, binaryMatchCount: 0, truncated: false, complete: true, skippedCount: 0,
    })

    const ctxLines = Array.from({ length: 25 }, (_, i) => (i === 12 ? 'TARGET_MATCH' : `ctx-${i + 1}`)).join('\n')
    fs.writeFileSync(path.join(root, 'context.txt'), ctxLines, 'utf8')
    const ctxResult = await execute('search_files', { pattern: 'TARGET_MATCH', path: 'context.txt', context_lines: 8 })
    const joined = (ctxResult.data as { matches: string[] }).matches.join('\n')
    expect(joined).toContain('ctx-5')
    expect(joined).toContain('ctx-21')

    await expect(execute('search_files', { pattern: 'needle', output_mode: 'unsupported' })).rejects.toThrow(/output_mode/)
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '500']) {
      await expect(execute('search_files', { pattern: 'needle', max_results: invalid })).rejects.toThrow('max_results must be an integer')
    }
  })

  it('honors larger content, filename, and count windows across snapshot batches and HarnessCore continuation', async () => {
    const lines = Array.from({ length: 521 }, (_, index) => `needle_${index}`)
    fs.writeFileSync(path.join(root, 'matches.txt'), lines.join('\n') + '\n')
    for (const maxResults of [undefined, 201, 521, Number.MAX_SAFE_INTEGER]) {
      const expectedCount = Math.min(maxResults ?? 100, lines.length)
      const truncated = expectedCount < lines.length
      expect(await execute('search_files', { path: 'matches.txt', pattern: 'needle', ...(maxResults === undefined ? {} : { max_results: maxResults }) })).toMatchObject({
        ok: true, data: { matchCount: expectedCount, truncated, complete: !truncated,
          matches: lines.slice(0, expectedCount).map((line, index) => `matches.txt:${index + 1}:${line}`) },
      })
    }

    const requests: HarnessModelRequest[] = []
    const inputSchema = createDedicatedRuntimeToolParameters(createBuiltinCapability('search_files'))
    assertObjectJsonSchema(inputSchema)
    const args = { path: 'matches.txt', pattern: 'needle', max_results: 500 }
    const core = createHarnessCore({
      compactor: null,
      resolveTools: () => [{
        name: 'grep', inputSchema,
        execute: async ctx => ({
          status: 'completed' as const,
          content: [{ type: 'text' as const, text: JSON.stringify(safeRuntimeTraversalCapabilityDataForModel(await execute('search_files', ctx.arguments))) }],
        }),
      }],
      model: { async *stream(request) {
        requests.push(request)
        if (requests.length === 1) yield { type: 'tool_call', call: { id: 'large-search', name: 'grep', arguments: args, argumentsJson: JSON.stringify(args) } }
        else yield { type: 'text_delta', delta: 'Search window received.' }
        yield { type: 'done' }
      } },
    })
    for await (const _event of core.runTurn({ sessionId, turnId: 'search-window', message: [{ type: 'text', text: 'Search for 500 matching lines.' }] })) { /* Exercise continuation */ }
    const toolMsg = requests[1]!.messages.find(m => m.toolResult?.callId === 'large-search')
    expect(JSON.parse(toolMsg!.content.filter(p => p.type === 'text').map(p => p.text).join(''))).toMatchObject({
      ok: true, data: { matchCount: 500, truncated: true, matches: lines.slice(0, 500).map((line, i) => `matches.txt:${i + 1}:${line}`) },
    })

    const countDir = path.join(root, 'counts')
    fs.mkdirSync(countDir)
    for (let i = 0; i < 129; i++) fs.writeFileSync(path.join(countDir, `source-${i}.txt`), 'x x\nx\n')
    for (const limit of [127, 128, 129]) {
      const res = await execute('search_files', { path: 'counts', pattern: 'x', output_mode: 'count', count_unit: 'matches', max_results: limit })
      expect(res.data).toMatchObject({ counts: expect.arrayContaining([{ path: 'counts/source-0.txt', count: 3 }]), fileCount: limit, complete: limit === 129, truncated: limit < 129 })
      expect((res.data as { counts: unknown[] }).counts).toHaveLength(limit)
    }

    const batchDir = path.join(root, 'batch-files')
    fs.mkdirSync(batchDir)
    const names = Array.from({ length: 521 }, (_, i) => `${String(i).padStart(4, '0')}.txt`)
    for (const name of names) fs.writeFileSync(path.join(batchDir, name), 'needle\n')
    const unlink = vi.spyOn(fs.promises, 'unlink')
    for (const maxResults of [201, 521]) {
      expect(await execute('search_files', { path: 'batch-files', pattern: 'needle', output_mode: 'files_with_matches', max_results: maxResults })).toMatchObject({
        ok: true, data: { fileCount: maxResults, matches: names.slice(0, maxResults).map(n => `batch-files/${n}`), truncated: maxResults < names.length, complete: maxResults === names.length },
      })
    }
    const removed = unlink.mock.calls.map(([file]) => String(file))
    expect(new Set(removed).size).toBe(removed.length)
    expect(removed.some(file => file.endsWith('.utf8'))).toBe(false)
  }, 25_000)

  it('handles >2MiB Unicode stdout records, 256MiB sparse files, 260 nested basename batches, and caller scan deadlines', async () => {
    const unicodeLines = Array.from({ length: 501 }, (_, i) => `needle_${i}_${'😀中'.repeat(700)}_tail_${i}`)
    fs.writeFileSync(path.join(root, 'unicode.txt'), unicodeLines.join('\n') + '\n')
    expect(await execute('search_files', { path: 'unicode.txt', pattern: 'needle', max_results: 500 })).toMatchObject({
      ok: true, data: { matchCount: 500, truncated: true, matches: unicodeLines.slice(0, 500).map((line, i) => `unicode.txt:${i + 1}:${line}`) },
    })
    const longLine = `needle_${'中文😀'.repeat(300_000)}_tail`
    fs.writeFileSync(path.join(root, 'long.txt'), longLine + '\n')
    expect(await execute('search_files', { path: 'long.txt', pattern: 'needle', max_results: 1 })).toMatchObject({
      ok: true, data: { matches: [`long.txt:1:${longLine}`], matchCount: 1, truncated: false, complete: true },
    })

    const largeDir = path.join(root, 'sparse')
    fs.mkdirSync(largeDir)
    const sparsePath = path.join(largeDir, 'large.txt')
    fs.writeFileSync(sparsePath, 'needle\n')
    fs.truncateSync(sparsePath, 256 * 1024 * 1024)
    for (const searchPath of ['sparse', 'sparse/large.txt']) {
      expect((await execute('search_files', { path: searchPath, pattern: 'needle', output_mode: 'files_with_matches' })).data).toMatchObject({
        outputMode: 'files_with_matches', fileCount: 1, matches: ['sparse/large.txt'], truncated: false,
      })
    }

    const nestedRoot = path.join(root, 'many')
    fs.mkdirSync(nestedRoot)
    for (let i = 0; i < 260; i++) {
      const dir = path.join(nestedRoot, `nested-${String(i).padStart(3, '0')}`)
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'source.ts'), i === 259 ? 'needle at the end' : 'ordinary source')
      fs.writeFileSync(path.join(dir, 'excluded.txt'), 'needle excluded')
    }
    expect((await execute('search_files', { path: 'many', pattern: 'needle', glob: '*.ts', output_mode: 'files_with_matches' })).data).toMatchObject({
      fileCount: 1, matches: ['many/nested-259/source.ts'], truncated: false,
    })
    expect((await execute('search_files', { path: 'many', pattern: 'no such needle', glob: '*.ts', output_mode: 'files_with_matches' })).data).toMatchObject({
      fileCount: 0, matches: [], truncated: false,
    })

    const deadlineDir = path.join(root, 'deadline')
    fs.mkdirSync(deadlineDir)
    fs.writeFileSync(path.join(deadlineDir, 'source.txt'), 'needle')
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => { now += 10_000; return now })
    expect((await execute('glob_files', { path: 'deadline', pattern: '**/*' })).data).toMatchObject({ scanLimited: false, matchCount: 1 })
    expect((await execute('search_files', { path: 'deadline', pattern: 'needle', timeout_ms: 1 })).data).toMatchObject({
      matches: [], truncated: true, truncationReason: 'scan_timeout',
    })
    const abort = new AbortController()
    abort.abort()
    await expect(execute('search_files', { path: 'deadline', pattern: 'needle' }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  }, 25_000)
})

describe.skipIf(process.platform !== 'win32')('multi-core workspace traversal worker pool', () => {
  useGrepInputTestProfile()
  const parent = path.resolve('.tmp/test-artifacts')
  let root = ''
  let externalDir = ''

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'worker-pool-ws-')))
    externalDir = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'worker-pool-ext-')))
    resetWorkspaceTraversalWorkerPoolDiagnosticsForTests()
  })

  afterEach(async () => {
    await searchDirectories.finishGrepInputDirectoryCleanup()
    searchSnapshots.clearAllWorkspaceSearchSnapshots()
    resetTestHbsSessionSecurityInstances()
    if (root && path.dirname(root) === fs.realpathSync.native(parent)) fs.rmSync(root, { recursive: true, force: true })
    if (externalDir && path.dirname(externalDir) === fs.realpathSync.native(parent)) fs.rmSync(externalDir, { recursive: true, force: true })
  })

  afterAll(async () => {
    await shutdownWorkspaceTraversalWorkerPool()
  })

  it('executes concurrent glob_files and search_files in parallel across multiple worker threads while keeping Main responsive', async () => {
    for (let dirIdx = 0; dirIdx < 25; dirIdx += 1) {
      const subDir = path.join(root, `pkg-${dirIdx}`, 'src')
      fs.mkdirSync(subDir, { recursive: true })
      for (let fileIdx = 0; fileIdx < 20; fileIdx += 1) {
        fs.writeFileSync(
          path.join(subDir, `module-${fileIdx}.tsx`),
          `export const readerState_${dirIdx}_${fileIdx} = "MOBILE_TARGET_${dirIdx}_${fileIdx}"\n` + '// padding line\n'.repeat(40),
          'utf8',
        )
      }
    }

    const stateA = admitSearchTurn(root, 'worker-sess-a', 'turn-a')
    const stateB = admitSearchTurn(root, 'worker-sess-b', 'turn-b')
    const stateC = admitSearchTurn(root, 'worker-sess-c', 'turn-c')
    const stateWf = admitSearchTurn(root, 'worker-sess-wf', 'turn-wf')

    await executeSnapshotTool(stateA, 'glob_files', { path: '.', pattern: 'pkg-0/**/*.tsx' })
    resetWorkspaceTraversalWorkerPoolDiagnosticsForTests()

    const lags: number[] = []
    let measuring = true
    let expectedAt = performance.now() + 5
    const sampleLag = () => {
      if (!measuring) return
      const now = performance.now()
      lags.push(Math.max(0, now - expectedAt))
      expectedAt = now + 5
      setTimeout(sampleLag, 5)
    }
    setTimeout(sampleLag, 5)

    const session = new inspector.Session()
    session.connect()
    await session.post('Profiler.enable')
    await session.post('Profiler.setSamplingInterval', { interval: 500 })
    await session.post('Profiler.start')

    const startedAt = performance.now()
    let results!: unknown[]
    try {
      results = await Promise.all([
        executeSnapshotTool(stateA, 'glob_files', { path: '.', pattern: '**/*.tsx' }),
        executeSnapshotTool(stateB, 'glob_files', { path: '.', pattern: 'pkg-1*/**/*.tsx' }),
        executeSnapshotTool(stateWf, 'glob_files', { path: '.', pattern: '**/module-0.tsx' }),
        executeSnapshotTool(stateA, 'search_files', { path: '.', pattern: 'MOBILE_TARGET_12_15', max_results: 20 }),
        executeSnapshotTool(stateB, 'search_files', { path: '.', pattern: 'readerState_24_', max_results: 30 }),
        executeSnapshotTool(stateC, 'search_files', { path: '.', pattern: 'MOBILE_TARGET_0_0', output_mode: 'files_with_matches' }),
        executeSnapshotTool(stateWf, 'search_files', { path: '.', pattern: 'readerState_', output_mode: 'count', page_size: 20 }),
      ])
    } finally {
      measuring = false
    }
    const elapsedMs = performance.now() - startedAt
    const { profile } = await session.post('Profiler.stop')
    session.disconnect()

    const totalMainActiveSamples = profile.nodes
      .filter(node => node.callFrame.functionName !== '(idle)' && node.callFrame.functionName !== '(program)')
      .reduce((sum, node) => sum + (node.hitCount ?? 0), 0)
    const sortedLags = [...lags].sort((a, b) => b - a)
    const p95MainLagMs = sortedLags[Math.floor(sortedLags.length * 0.05)] ?? 0
    const diagnostics = getWorkspaceTraversalWorkerPoolDiagnostics()

    expect(p95MainLagMs).toBeLessThan(25)
    expect(totalMainActiveSamples).toBeGreaterThanOrEqual(0)
    expect(elapsedMs).toBeGreaterThan(0)
    expect((results[0] as { matchCount: number }).matchCount).toBe(500)
    expect((results[2] as { matchCount: number }).matchCount).toBe(25)
    expect((results[3] as { matches: string[] }).matches).toHaveLength(1)
    expect((results[4] as { matches: string[] }).matches).toHaveLength(20)
    expect((results[5] as { matches: string[] }).matches).toEqual(['pkg-0/src/module-0.tsx'])
    expect((results[6] as { fileCount: number }).fileCount).toBe(20)
    expect(diagnostics.completedJobs).toBe(7)
    expect(diagnostics.peakConcurrentWorkers).toBeGreaterThanOrEqual(Math.min(2, diagnostics.maxPoolWorkers))
    expect(diagnostics.observedThreadIds.length).toBeGreaterThanOrEqual(Math.min(2, diagnostics.maxPoolWorkers))
    expect(diagnostics.observedThreadIds.every(id => id > 0)).toBe(true)
  }, 20_000)

  it('splits a single glob and grep across workers while preserving inherited ignores, order and limits', async () => {
    const state = admitSearchTurn(root, 'adaptive-session', 'adaptive-turn')
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(path.join(root, 'src', '.gitignore'), '**/skip.txt\n')
    const expected: string[] = []
    for (const name of ['a', 'b', 'c', 'd']) {
      const dir = path.join(root, 'src', name)
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'skip.txt'), 'needle')
      for (let index = 0; index < 100; index++) {
        const leaf = String(index).padStart(3, '0') + '.txt'
        fs.writeFileSync(path.join(dir, leaf), 'needle')
        expected.push('src/' + name + '/' + leaf)
      }
    }
    fs.writeFileSync(path.join(externalDir, 'outside.txt'), 'needle')
    fs.symlinkSync(externalDir, path.join(root, 'src', 'a', '090-private'), 'junction')
    const verifyParallel = () => {
      const stats = getWorkspaceTraversalWorkerPoolDiagnostics()
      expect(stats.completedJobs).toBe(1)
      if (stats.maxPoolWorkers > 1) {
        expect(stats.peakConcurrentWorkers).toBeGreaterThan(1)
        expect(stats.completedDirectoryReads).toBeGreaterThan(0)
      } else {
        expect(stats.peakConcurrentWorkers).toBe(1)
        expect(stats.completedDirectoryReads).toBe(0)
      }
      expect(stats.peakConcurrentWorkers).toBeLessThanOrEqual(stats.maxPoolWorkers)
    }
    const glob = await executeSnapshotTool(state, 'glob_files', {
      path: 'src', pattern: '{a,b,c,d}/*.txt', preview: 'by_directory', max_results: 4,
    }) as { matchCount: number; matches: Array<{ path: string }>; fullList: Record<string, unknown> }
    expect(glob.matchCount).toBe(expected.length)
    expect(new Set(glob.matches.map(row => row.path.split('/')[1])).size).toBe(4)
    verifyParallel()
    const page = await executeSnapshotTool(state, 'glob_files', { ...glob.fullList, max_results: 1000 }) as { matches: Array<{ path: string }> }
    expect(page.matches.map(row => row.path).sort()).toEqual(expected)

    resetWorkspaceTraversalWorkerPoolDiagnosticsForTests()
    const args = { path: 'src', pattern: 'needle', glob: '*.txt', output_mode: 'files_with_matches' }
    const grep = await executeSnapshotTool(state, 'search_files', { ...args, max_results: 1000 }) as {
      matches: string[]; skipped: Array<{ path: string; reasonCode: string }>
    }
    expect(grep.matches).toEqual(expected)
    expect(grep.skipped).toEqual([{ path: 'src/a/090-private', reasonCode: 'workspace_path_reparse_escape' }])
    verifyParallel()
    const limited = await executeSnapshotTool(state, 'search_files', { ...args, max_results: 3 }) as { matches: string[]; truncated: boolean }
    expect(limited.matches).toEqual(expected.slice(0, 3))
    expect(limited.truncated).toBe(true)
    resetWorkspaceTraversalWorkerPoolDiagnosticsForTests()
    const timed = await executeSnapshotTool(state, 'glob_files', { path: 'src/a', pattern: '*.txt', timeout_ms: 15_000 }) as { matchCount: number; scanLimited: boolean }
    expect(timed).toMatchObject({ matchCount: 100, scanLimited: false })
    verifyParallel()
    expect(await executeSnapshotTool(state, 'glob_files', { path: 'src', pattern: '**/*.txt', timeout_ms: 1 })).toMatchObject({ scanLimited: true, truncated: true })
  }, 30_000)

  it('keeps small searches local and can cancel an active scan without affecting the next request', async () => {
    const state = admitSearchTurn(root, 'cancel-session', 'cancel-turn')
    for (const name of ['a', 'b']) {
      fs.mkdirSync(path.join(root, name))
      fs.writeFileSync(path.join(root, name, 'small.txt'), 'needle')
    }
    const args = { path: '.', pattern: '**/*.txt' }
    await executeSnapshotTool(state, 'glob_files', args)
    expect(getWorkspaceTraversalWorkerPoolDiagnostics().completedDirectoryReads).toBe(0)
    for (let index = 0; index < 400; index++) fs.writeFileSync(path.join(root, 'a', index + '.txt'), 'needle')
    const controller = new AbortController()
    const active = executeSnapshotTool(state, 'glob_files', args, controller.signal)
    const cancel = setTimeout(() => controller.abort(), 10)
    try {
      await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      clearTimeout(cancel)
    }
    const next = await executeSnapshotTool(state, 'glob_files', { ...args, path: 'a', max_results: 1000 }) as { matchCount: number }
    expect(next.matchCount).toBe(401)
    if (getWorkspaceTraversalWorkerPoolDiagnostics().maxPoolWorkers > 1) {
      expect(getWorkspaceTraversalWorkerPoolDiagnostics().completedDirectoryReads).toBeGreaterThan(0)
    }
  })

  it('rejects junction escapes inside worker threads, enforces gitignore, and supports recursive list_files + abort', async () => {
    fs.writeFileSync(path.join(externalDir, 'secret.txt'), 'OUTSIDE_SECRET_TOKEN\n', 'utf8')
    fs.mkdirSync(path.join(root, 'safe'), { recursive: true })
    fs.mkdirSync(path.join(root, 'ignored-dir'), { recursive: true })
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored-dir/\n', 'utf8')
    fs.writeFileSync(path.join(root, 'safe', 'ok.txt'), 'INSIDE_SAFE_TOKEN\n', 'utf8')
    fs.writeFileSync(path.join(root, 'ignored-dir', 'skip.txt'), 'OUTSIDE_SECRET_TOKEN\n', 'utf8')
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', path.join(root, 'escaped-junction'), externalDir], { windowsHide: true })

    const state = admitSearchTurn(root, 'worker-sec-sess', 'turn-sec')
    const grepRes = await executeSnapshotTool(state, 'search_files', { path: '.', pattern: 'SECRET_TOKEN|INSIDE_SAFE_TOKEN' }) as {
      matches: string[]; skipped?: Array<{ path: string; reasonCode: string }>
    }
    expect(grepRes.matches).toHaveLength(1)
    expect(grepRes.matches[0]).toContain('safe/ok.txt:1:INSIDE_SAFE_TOKEN')
    expect(grepRes.skipped).toEqual([{ path: 'escaped-junction', reasonCode: 'workspace_path_reparse_escape' }])

    const deps = { loadWorkspaces: () => [{ id: 'workspace', path: root, name: 'workspace', branch: '', sessionId: state.sessionId }] }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(deps)
    const context = issueMainOwnedWorkspaceContext(deps, {
      sessionId: state.sessionId, workspaceId: 'workspace', folderPath: root, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime',
    })
    try {
      const id = randomUUID()
      const capability = createBuiltinCapability('list_files')
      const args = { path: '.', recursive: true }
      const grant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity: id, capabilityId: capability.id, args })!
      const listRes = await executeMainOwnedWorkspaceCapability(
        { sessionId: state.sessionId, workspacePath: root, capability, args },
        { permissionState: state, executionContext: context, baselineGrant: grant, providerToolCallIdentity: id, filesystemAuthority: authority },
      )
      const listData = listRes.data as { entries: string[]; skipped?: Array<{ path: string; reasonCode: string }> }
      expect(listData.entries).toContain('safe/')
      expect(listData.entries).toContain('safe/ok.txt')
      expect(listData.skipped).toEqual([{ path: 'escaped-junction', reasonCode: 'workspace_path_reparse_escape' }])
    } finally {
      authority.releaseContext(context)
    }

    const abortController = new AbortController()
    abortController.abort()
    await expect(executeSnapshotTool(state, 'glob_files', { path: '.', pattern: '**/*' }, abortController.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
