// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceGlobPageSelector } from '@shared/tools/workspaceGlobResult'
import type { WorkspaceGrepContentRow, WorkspaceGrepPageSelector } from '@shared/tools/workspaceGrepResult'
import { createMainChatTurnPermissionState } from '../../chat/permissions/chat-turn-permission-state'
import * as storage from '../../persistence/app-storage-paths'
import { registerMainSessionRuntimeAuthorityRevoker, revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { safeRuntimeTraversalCapabilityDataForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { captureHbsSessionSecurityInstanceSnapshot } from '../permissions/session-security-instance'
import { resetTestHbsSessionSecurityInstances, rotateTestHbsSessionSecurityInstance } from '../permissions/test-support/create-turn-permission-state'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../permissions/trusted-permission-profile-catalog'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { useGrepInputTestProfile } from './grep-input-profile.fixture'
import * as inputDirectories from './structured-search-input-directory'
import * as searchProcess from './structured-workspace-search'
import { GrepContentCapture } from './workspace-grep-content'
import * as grepContent from './workspace-grep-content-batch'
import { finishGrepSpoolCleanup } from './workspace-grep-spool'
import * as searchSnapshots from './workspace-search-snapshots'
import { admitSearchTurn, executeSnapshotTool, issueSearchTurn } from './workspace-search-snapshots.fixture'

vi.mock('../permissions/session-security-instance', async () => (
  await import('../permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

async function denyReadData(root: string, target: string, check: () => Promise<void>) {
  const sid = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).match(/S-1-(?:\d+-)+\d+/i)?.[0]
  if (!sid || !target.startsWith(root + path.sep)) throw new Error('Invalid ACL fixture')
  // Non-inheriting RD is ReadData on a file and ListDirectory on a directory.
  execFileSync('icacls.exe', [target, '/deny', '*' + sid + ':(RD)'], { windowsHide: true })
  try { await check() }
  finally { execFileSync('icacls.exe', [target, '/remove:d', '*' + sid], { windowsHide: true }) }
}

function capturedGrepRows(content: unknown) {
  if (!(content instanceof GrepContentCapture)) throw new TypeError('Expected a Main-owned grep content capture')
  return content.rows
}

describe.skipIf(process.platform !== 'win32')('filesystem glob snapshot pages', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  const owner = 'glob-page-owner'
  let root: string
  let unregister: () => void

  function afterObjectCheck(target: string, action: () => void) {
    const stat = fs.lstatSync
    const effect = vi.fn(action)
    let scheduled = false
    vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      const observed = Reflect.apply(stat, fs, args)
      if (!scheduled && args[0] === target && typeof observed?.ino === 'bigint') {
        scheduled = true
        queueMicrotask(effect)
      }
      return observed
    })
    return effect
  }

  function admit(turnId: string, sessionId = owner, profileId: ':workspace' | ':danger-full-access' = ':workspace', environmentSelection?: unknown) {
    return admitSearchTurn(root, sessionId, turnId, profileId, environmentSelection)
  }

  async function glob(state: Readonly<HbsTurnPermissionState>, args: Record<string, unknown> | WorkspaceGlobPageSelector, signal?: AbortSignal) {
    return await executeSnapshotTool(state, 'glob_files', { ...args }, signal) as {
      matches: { path: string; sizeBytes: number }[]; fullList: WorkspaceGlobPageSelector; nextGlob: WorkspaceGlobPageSelector | null
    }
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'glob-pages-')))
    for (const name of ['a', 'b']) {
      fs.mkdirSync(path.join(root, name))
      for (const file of ['1.txt', '2.txt']) fs.writeFileSync(path.join(root, name, file), name)
    }
    unregister = registerMainSessionRuntimeAuthorityRevoker(e => searchSnapshots.revokeWorkspaceSearchSnapshots(e.sessionId, e.reason, e.archivedTurnIds))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    unregister()
    await searchSnapshots.clearAllWorkspaceSearchSnapshots()
    resetTestHbsSessionSecurityInstances()
    if (path.dirname(root) !== fs.realpathSync.native(parent)) throw new Error('Unexpected glob fixture path')
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('pages the originally sorted rows across turns, including observed metadata, idempotent cursors, and larger windows', async () => {
    const first = admit('first')
    const args = { pattern: '**/*.txt' }
    const expected = await glob(first, args)
    expect(expected.fullList).toBeUndefined()
    const preview = await glob(first, { ...args, preview: 'by_directory', max_results: 2 })
    const later = admit('later')
    fs.appendFileSync(path.join(root, expected.matches[0]!.path), '-changed')
    fs.writeFileSync(path.join(root, 'added.txt'), 'new')
    const scan = vi.spyOn(fs.promises, 'readdir')
    const [p1, repeated] = await Promise.all([glob(later, preview.fullList), glob(later, preview.fullList)])
    expect(p1).toEqual(repeated)
    const p2 = await glob(later, p1.nextGlob!)
    expect([...p1.matches, ...p2.matches]).toEqual(expected.matches)
    expect(p2).toMatchObject({ nextGlob: null, scanComplete: true })
    await expect(glob(later, { ...preview.fullList, path: 'elsewhere' })).rejects.toThrow('glob_cursor_query_mismatch')
    await expect(glob(later, { ...preview.fullList, pattern: '*.x' })).rejects.toThrow('glob_cursor_query_mismatch')
    await expect(glob(later, { ...args, cursor: 'virtual-or-forged' })).rejects.toThrow('glob_snapshot_unavailable')
    expect(scan).not.toHaveBeenCalled()
    scan.mockRestore()

    for (let i = 0; i < 97; i++) fs.writeFileSync(path.join(root, 'row-' + i + '.json'), 'v')
    const full = await glob(later, { pattern: '*.json', max_results: 200 })
    expect(full.matches).toHaveLength(97)
    expect(full.fullList).toBeUndefined()
    const limited = await glob(later, { pattern: '*.json', max_results: 80 })
    const firstJson = await glob(later, limited.fullList)
    expect(firstJson.matches).toEqual(full.matches.slice(0, 80))
    expect((await glob(later, firstJson.nextGlob!)).matches).toEqual(full.matches.slice(80))
  })

  it('isolates sessions, retires changed permission/environment scopes, and tolerates inactive metadata', async () => {
    const first = admit('wide', owner, ':danger-full-access')
    const { fullList } = await glob(first, { pattern: '**/*.txt', max_results: 1 })
    await expect(glob(admit('another', 'other-session'), fullList)).rejects.toThrow('glob_snapshot_unavailable')
    await expect(glob(first, fullList)).resolves.toHaveProperty('matches')
    admit('narrow')
    await expect(glob(admit('wide-again', owner, ':danger-full-access'), fullList)).rejects.toThrow('glob_snapshot_unavailable')

    const base = admit('environment-source').environment
    const config = { state: 'ready', allowLoginShell: false, permissionProfile: base.config.permissionProfile.permissionProfile }
    const environment = { environmentId: base.environmentId, cwd: root, workspaceRoots: [root], config }
    const { fullList: metaList } = await glob(admit('old-metadata', owner, ':workspace', environment), { pattern: '**/*.txt', max_results: 1 })
    const later = admit('new-metadata', owner, ':workspace', { ...environment, config: {
      ...config, selectedCapabilityRoots: [{ id: 'inactive', location: { type: 'environment', environmentId: base.environmentId, path: root } }],
    } })
    await expect(glob(later, metaList)).resolves.toHaveProperty('matches')

    const instance = captureHbsSessionSecurityInstanceSnapshot(owner)
    if (instance.status !== 'ready') throw new Error(instance.reasonCode)
    const input: Parameters<typeof createMainChatTurnPermissionState>[0] = {
      backendType: 'native_agent', apiProviderConfigured: true, sessionId: owner, turnId: 'failed-environment',
      hostWorkspaceBinding: later.workspaceBinding, hostBoundWorkspacePath: root,
      admittedPermissionSelection: { status: 'ready', selection: { schemaVersion: 1, sessionId: owner, profileId: ':workspace',
        revision: 1, source: 'session-metadata', approvalPolicy: 'on-request', approvalReviewer: 'user' } },
      admittedPermissionSessionSecurityInstance: instance.snapshot,
      admittedPermissionCatalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    }
    expect(createMainChatTurnPermissionState({ ...input, turnId: 'waiting-for-reviewer',
      admittedPermissionSelection: { status: 'ready', selection: { schemaVersion: 1, sessionId: owner, profileId: ':workspace',
        revision: 1, source: 'session-metadata', approvalPolicy: 'on-request', approvalReviewer: 'reviewer' } } }))
      .toMatchObject({ status: 'unavailable', reasonCode: 'hbs_permission_turn_reviewer_binding_invalid' })
    await expect(glob(later, metaList)).resolves.toHaveProperty('matches')
    expect(createMainChatTurnPermissionState({ ...input,
      environmentSelection: { environmentId: 'local', cwd: root, workspaceRoots: [root], config: { state: 'failed', error: 'owner_failed' } } }))
      .toMatchObject({ status: 'unavailable', reasonCode: 'hbs_permission_turn_environment_invalid' })
    await expect(glob(admit('environment-restored'), metaList)).rejects.toThrow('glob_snapshot_unavailable')
  })

  it('keeps incomplete scan coverage on the last page without replaying skipped paths', async () => {
    const original = fs.promises.readdir.bind(fs.promises)
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (String(args[0]) === path.join(root, 'b')) throw Object.assign(new Error('denied test directory'), { code: 'EACCES' })
      return original(...args)
    })
    const state = admit('partial')
    const preview = await glob(state, { pattern: '**/*.txt', max_results: 1 })
    const first = await glob(state, preview.fullList)
    const last = await glob(state, first.nextGlob!)
    expect(last).toMatchObject({ nextGlob: null, matchCount: 2, scanLimited: false, scanComplete: false, skippedCount: 1, complete: false, truncated: true })
    expect(last).not.toHaveProperty('skipped')
  })

  it('withholds pages on in-flight or persisted object replacement, ancestor ACL denial, and workspace root replacement', async () => {
    const current = admit('page-race')
    const first = await glob(current, { pattern: '**/*.txt', max_results: 1 })
    const target = path.join(root, first.matches[0]!.path)
    const replace = afterObjectCheck(target, () => {
      fs.renameSync(target, target + '.previous')
      fs.writeFileSync(target, 'different object')
    })
    await expect(glob(current, { ...first.fullList, max_results: 4 })).rejects.toThrow(/^glob_snapshot_unavailable$/)
    expect(replace).toHaveBeenCalledOnce()
    await expect(glob(current, first.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    vi.restoreAllMocks()

    const state = admit('replace')
    const preview = await glob(state, { pattern: 'a/*.txt', max_results: 1 })
    const [file] = (await glob(state, preview.fullList)).matches
    const replacedPath = path.join(root, file!.path)
    fs.renameSync(replacedPath, replacedPath + '.replaced')
    fs.writeFileSync(replacedPath, 'replacement')
    await expect(glob(state, { ...preview.fullList, max_results: 2 })).rejects.toThrow(/^glob_snapshot_unavailable$/)
    fs.unlinkSync(replacedPath)
    fs.renameSync(replacedPath + '.replaced', replacedPath)
    await expect(glob(state, preview.fullList)).rejects.toThrow('glob_snapshot_unavailable')

    const folder = path.join(root, 'a'), nested = path.join(folder, 'nested')
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(nested, 'known.txt'), 'still readable')
    fs.writeFileSync(path.join(nested, 'other.txt'), 'old')
    const { fullList: aclList } = await glob(state, { pattern: '**/nested/*.txt', max_results: 1 })
    await denyReadData(root, folder, async () => {
      expect(fs.statSync(folder).isDirectory()).toBe(true)
      expect(fs.readFileSync(path.join(nested, 'known.txt'), 'utf8')).toBe('still readable')
      expect(() => fs.readdirSync(folder)).toThrow()
      await expect(glob(state, aclList)).rejects.toThrow(/^glob_snapshot_unavailable$/)
    })
    await expect(glob(state, aclList)).rejects.toThrow('glob_snapshot_unavailable')

    const { fullList: rootList } = await glob(state, { pattern: '**/*.txt', max_results: 1 })
    const moved = root + '-original'
    fs.renameSync(root, moved)
    try {
      fs.mkdirSync(root)
      await expect(glob(state, rootList)).rejects.toThrow('hbs_permission_turn_workspace_identity_changed')
    } finally {
      fs.rmdirSync(root)
      fs.renameSync(moved, root)
    }
    await expect(glob(admit('restored'), rootList)).rejects.toThrow('glob_snapshot_unavailable')
  })

  it.each(['chat_generation_stopped', 'history_rewound'] as const)('blocks an in-flight page on %s without clearing surviving turns', async reason => {
    const args = { pattern: '**/*.txt', max_results: 1 }
    const a = await glob(admit('first-producer'), args), b = await glob(admit('second-producer'), args)
    const event = afterObjectCheck(path.join(root, a.matches[0]!.path), () => {
      revokeMainSessionRuntimeAuthority(owner, reason, reason === 'history_rewound' ? ['first-producer'] : undefined)
    })
    await expect(glob(admit('reader'), a.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    expect(event).toHaveBeenCalledOnce()
    const later = admit('resume')
    if (reason === 'history_rewound') await expect(glob(later, a.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    else await expect(glob(later, a.fullList)).resolves.toHaveProperty('matches')
    await expect(glob(later, b.fullList)).resolves.toHaveProperty('matches')
  })

  it('honors rewind/reset/session-incarnation/process-lifetime revocation lifecycle', async () => {
    const args = { pattern: '**/*.txt', max_results: 1 }
    const a = await glob(admit('a'), args), b = await glob(admit('b'), args)
    revokeMainSessionRuntimeAuthority(owner, 'chat_generation_stopped')
    await expect(glob(admit('continuation'), a.fullList)).resolves.toHaveProperty('matches')
    revokeMainSessionRuntimeAuthority(owner, 'history_rewound', ['b'])
    const afterRewind = admit('after-rewind')
    await expect(glob(afterRewind, b.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    await expect(glob(afterRewind, a.fullList)).resolves.toHaveProperty('matches')
    const readdir = fs.promises.readdir.bind(fs.promises)
    vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (...params: Parameters<typeof readdir>) => {
      const entries = await readdir(...params)
      revokeMainSessionRuntimeAuthority(owner, 'context_reset')
      return entries
    })
    await expect(glob(afterRewind, args)).rejects.toThrow(/glob_snapshot_unavailable|hbs_permission_turn_workspace_identity_changed/)
    await expect(glob(admit('after-reset'), a.fullList)).rejects.toThrow('glob_snapshot_unavailable')

    for (const reason of ['session_trashed', 'session_deleted', 'messages_cleared', 'worktree_removed'] as const) {
      const before = await glob(admit(`before-${reason}`), args)
      revokeMainSessionRuntimeAuthority(owner, reason)
      await expect(glob(admit(`after-${reason}`), before.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    }

    const old = await glob(admit('old'), args)
    rotateTestHbsSessionSecurityInstance(owner)
    const freshState = admit('same-id-recreated')
    await expect(glob(freshState, old.fullList)).rejects.toThrow('glob_snapshot_unavailable')
    const fresh = await glob(freshState, args)
    searchSnapshots.clearAllWorkspaceSearchSnapshots()
    await expect(glob(freshState, fresh.fullList)).rejects.toThrow('glob_snapshot_unavailable')
  })
})

describe.skipIf(process.platform !== 'win32')('filesystem grep snapshot pages', () => {
  useGrepInputTestProfile()
  const spools = (profile: string) => fs.readdirSync(profile).filter(name => name !== 'grep-input-v1-win32')
  const owner = 'grep-snapshot', parent = path.resolve('.tmp/test-artifacts')
  let root: string
  let unregister: () => void
  const query = { pattern: 'needle', output_mode: 'count', count_unit: 'matches', page_size: 1 }

  function admit(turn: string, session = owner) { return admitSearchTurn(root, session, turn) }
  async function grep(state: ReturnType<typeof admit>, args: Record<string, unknown> | WorkspaceGrepPageSelector, signal?: AbortSignal) {
    return await executeSnapshotTool(state, 'search_files', { ...args }, signal) as {
      matches: string[]; counts: { path: string; count?: number; binary?: boolean }[]
      rows: WorkspaceGrepContentRow[]; matchCount: number
      page: WorkspaceGrepPageSelector; nextGrep: WorkspaceGrepPageSelector | null
    }
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'grep-pages-')))
    fs.mkdirSync(path.join(root, 'docs'))
    for (const name of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, 'docs', name + '.txt'), 'needle needle\nneedle\n')
    unregister = registerMainSessionRuntimeAuthorityRevoker(e => searchSnapshots.revokeWorkspaceSearchSnapshots(e.sessionId, e.reason, e.archivedTurnIds))
  })

  afterEach(async () => {
    await inputDirectories.finishGrepInputDirectoryCleanup()
    vi.restoreAllMocks()
    unregister()
    await searchSnapshots.clearAllWorkspaceSearchSnapshots()
    resetTestHbsSessionSecurityInstances()
    if (path.dirname(root) !== fs.realpathSync.native(parent)) throw new Error('Unexpected grep fixture path')
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('never treats leftover input files or the profile input root as a search target', async () => {
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(root)
    fs.mkdirSync(path.join(root, 'empty'))
    const state = admit('empty-input'), run = searchProcess.runBoundedStructuredSearchProcess
    vi.spyOn(searchProcess, 'runBoundedStructuredSearchProcess').mockImplementationOnce(async input => {
      expect(input.argv.at(-1)).toBe('-')
      const unselected = path.join(input.cwd, 'unselected')
      fs.writeFileSync(unselected, 'needle')
      try { return await run(input) }
      finally { fs.unlinkSync(unselected) }
    })
    expect(await grep(state, { ...query, path: 'empty' })).toMatchObject({ fileCount: 0 })
    await expect(grep(state, { ...query, path: 'empty', pattern: '(' })).rejects.toThrow()
    const active = path.join(root, 'grep-input-v1-win32', 'foreign')
    fs.writeFileSync(active, 'needle')
    expect(await grep(state, { ...query, path: '.', page_size: 10 })).toMatchObject({ fileCount: 3 })
    expect(await grep(state, { ...query, path: active })).toMatchObject({ fileCount: 0 })
  })

  it.each(['\n', '\r\n'])('pages multiline matches on physical lines and counts lines separately from occurrences (%j)', async newline => {
    const state = admit('multiline'), target = 'multi.txt'
    fs.writeFileSync(path.join(root, target), ['before', 'foo', 'bar foo', 'bar', 'after', 'foo', 'bar'].join(newline))
    const args = { path: target, pattern: 'foo\\r?\\nbar', multiline: true }
    const first = await grep(state, { ...args, context_lines: 1, page_size: 1, max_results: 1 })
    const rows: WorkspaceGrepContentRow[] = []
    let page = first, matches = 0
    for (;;) {
      rows.push(...page.rows); matches += page.matchCount
      if (!page.nextGrep) break
      page = await grep(state, page.nextGrep)
    }
    expect(rows.map(row => row.kind === 'binary' ? null : [row.line, row.text, row.kind])).toEqual([
      [1, 'before', 'context'], [2, 'foo', 'match'], [3, 'bar foo', 'match'], [4, 'bar', 'match'], [5, 'after', 'context'],
    ])
    expect(matches).toBe(1)
    expect(page).toMatchObject({ multiline: true, scanComplete: false, truncationReason: 'result-limit' })
    expect(await grep(state, { ...args, output_mode: 'files_with_matches' })).toMatchObject({ matches: [target] })
    for (const page_size of [undefined, 1]) {
      expect(await grep(state, { ...args, output_mode: 'count', count_unit: 'lines', ...(page_size ? { page_size } : {}) })).toMatchObject({ counts: [{ path: target, count: 5 }] })
      expect(await grep(state, { ...args, output_mode: 'count', count_unit: 'matches', ...(page_size ? { page_size } : {}) })).toMatchObject({ counts: [{ path: target, count: 3 }] })
    }
    expect(await grep(state, { path: target, pattern: 'foo.*?bar', multiline: true })).toMatchObject({ matches: expect.arrayContaining([target + ':2:foo', target + ':4:bar']) })
    expect(await grep(state, { path: target, pattern: 'foo.*?bar' })).toMatchObject({ matches: [] })
  })

  it.each(['content', 'files_with_matches', 'count'] as const)('maps relative .utf8 and long-profile inputs back to sources in %s', async output_mode => {
    fs.writeFileSync(path.join(root, 'late.txt'), Buffer.concat([Buffer.alloc(145_000, 0x61), Buffer.from([10, 0xd6, 0xd0, 0xce, 0xc4, 10])]))
    const run = searchProcess.runBoundedStructuredSearchProcess
    const singleSpy = vi.spyOn(searchProcess, 'runBoundedStructuredSearchProcess').mockImplementationOnce(input => {
      expect(input.argv.slice(input.argv.indexOf('--') + 2)).toEqual(['file-000000.utf8'])
      expect(fs.readdirSync(input.cwd)).toEqual(['file-000000.utf8'])
      return run(input)
    })
    expect(await grep(admit('transcode'), { pattern: '中文', path: 'late.txt', output_mode, page_size: 5 })).toMatchObject(
      output_mode === 'count' ? { counts: [{ path: 'late.txt', count: 1 }] }
        : output_mode === 'files_with_matches' ? { matches: ['late.txt'] }
          : { rows: [{ path: 'late.txt', line: 2, text: '中文' }] },
    )
    expect(singleSpy).toHaveBeenCalledOnce()
    singleSpy.mockRestore()

    let profile = root
    while (profile.length < 210) profile = path.join(profile, '长 profile ' + 's'.repeat(22))
    fs.mkdirSync(profile, { recursive: true })
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(profile)
    const pair = path.join(root, 'pair')
    for (const dir of ['a', 'b']) fs.mkdirSync(path.join(pair, dir), { recursive: true })
    fs.writeFileSync(path.join(pair, 'a', 'same.txt'), Buffer.concat([Buffer.alloc(145_000, 0x61), Buffer.from([10, 0xd6, 0xd0, 0xce, 0xc4, 10])]))
    fs.writeFileSync(path.join(pair, 'b', 'same.txt'), '中文 两次中文\n')
    const longSpy = vi.spyOn(searchProcess, 'runBoundedStructuredSearchProcess').mockImplementation(input => {
      const relative = input.argv.slice(input.argv.indexOf('--') + 2)
      expect(input.cwd.length).toBeLessThanOrEqual(258)
      expect(relative).toHaveLength(2)
      for (const file of relative) {
        expect(path.isAbsolute(file)).toBe(false)
        expect(path.dirname(path.resolve(input.cwd, file)).length).toBeGreaterThan(258)
        expect(fs.statSync(path.resolve(input.cwd, file)).isFile()).toBe(true)
      }
      expect(relative.filter(file => file.endsWith('.utf8'))).toHaveLength(1)
      return run(input)
    })
    const state = admit('long-profile'), args = { path: 'pair', pattern: '中文', output_mode, ...(output_mode === 'count' ? { count_unit: 'matches' } : {}) }
    const first = await grep(state, { ...args, page_size: 1 }), second = await grep(state, first.nextGrep!)
    const paths = ['pair/a/same.txt', 'pair/b/same.txt']
    if (output_mode === 'content') expect([first.rows[0], second.rows[0]]).toMatchObject([{ path: paths[0], text: '中文' }, { path: paths[1], text: '中文 两次中文' }])
    else if (output_mode === 'count') {
      expect(first).toMatchObject({ counts: [{ path: paths[0], count: 1 }] })
      expect(second).toMatchObject({ counts: [{ path: paths[1], count: 2 }] })
    } else {
      expect(first).toMatchObject({ matches: [paths[0]] })
      expect(second).toMatchObject({ matches: [paths[1]] })
    }
    expect(longSpy).toHaveBeenCalledTimes(1)
    expect(await grep(state, args)).toMatchObject(output_mode === 'content' ? { matches: [paths[0] + ':2:中文', paths[1] + ':1:中文 两次中文'] }
      : output_mode === 'count' ? { counts: [{ path: paths[0], count: 1 }, { path: paths[1], count: 2 }] } : { matches: paths })
  })

  it('keeps old counts, binary markers, idempotent cursors, and separates coverage/empty/argument validation', async () => {
    fs.writeFileSync(path.join(root, 'docs/z.bin'), Buffer.from('\x00needle\x00', 'latin1'))
    const first = await grep(admit('producer'), query)
    expect(first).toMatchObject({ counts: [{ path: 'docs/a.txt', count: 3 }], scanComplete: true, complete: false, fileCount: 1, binaryMatchCount: 0 })
    fs.writeFileSync(path.join(root, 'docs/b.txt'), 'changed in place')
    fs.writeFileSync(path.join(root, 'docs/0.txt'), 'needle')
    const scan = vi.spyOn(fs.promises, 'readdir')
    const state = admit('next'), args = { ...first.nextGrep!, page_size: 3 }
    const [page, again] = await Promise.all([grep(state, args), grep(state, args)])
    expect(again).toEqual(page)
    expect(page).toMatchObject({ counts: [{ path: 'docs/b.txt', count: 3 }, { path: 'docs/c.txt', count: 3 }, { path: 'docs/z.bin', binary: true }],
      fileCount: 3, binaryMatchCount: 1, complete: true, nextGrep: null })
    await expect(grep(state, { ...args, pattern: 'different' })).rejects.toThrow('grep_cursor_query_mismatch')
    await expect(grep(state, { ...args, count_unit: 'lines' })).rejects.toThrow('grep_cursor_query_mismatch')
    await expect(grep(state, { cursor: 'forged', pattern: 'needle' })).rejects.toThrow('grep_snapshot_unavailable')
    await expect(executeSnapshotTool(state, 'glob_files', args)).rejects.toThrow('glob_snapshot_unavailable')
    expect(scan).not.toHaveBeenCalled()
    scan.mockRestore()

    const limitArgs = { pattern: 'needle', output_mode: 'files_with_matches', max_results: 2 }
    const ordinary = await grep(state, limitArgs)
    expect(ordinary).toMatchObject({ matches: ['docs/0.txt', 'docs/a.txt'], fileCount: 2, truncationReason: 'result-limit' })
    expect(ordinary).not.toHaveProperty('page')
    const pagedFirst = await grep(state, { ...limitArgs, page_size: 1 })
    expect(pagedFirst).toMatchObject({ matches: ['docs/0.txt'], scanComplete: false, truncationReason: 'result-limit' })
    expect(await grep(state, pagedFirst.nextGrep!)).toMatchObject({ matches: ['docs/a.txt'], nextGrep: null, complete: false, scanComplete: false, truncationReason: 'result-limit' })
    const empty = await grep(state, { ...query, pattern: 'absent' })
    expect(empty).toMatchObject({ counts: [], complete: true, nextGrep: null })
    expect(empty).not.toHaveProperty('page')
    await expect(grep(state, { pattern: 'needle', column_limit: 1 })).rejects.toThrow(/column_limit requires/)
    await expect(grep(state, { ...query, column_limit: 1 })).rejects.toThrow(/column_limit requires/)
    await expect(grep(state, { ...pagedFirst.page, column_limit: 1 })).rejects.toThrow('grep_cursor_query_mismatch')
    await expect(grep(state, { ...query, page_size: 0 })).rejects.toThrow(/page_size/)
  })

  it('freezes selected lines once, resumes by Unicode code point, and retains exact context across coverage boundaries', async () => {
    const target = 'docs/a.txt', lines = ['x🧪e\u0301', 'needle🙂', '', 'needle:', 'tail\r']
    fs.writeFileSync(path.join(root, target), lines.join('\r\n'))
    const state = admit('content'), first = await grep(state, { path: target, pattern: 'needle', context_lines: 1, page_size: 2, column_limit: 2 })
    expect(first.rows).toEqual([{ path: target, line: 1, kind: 'context', text: 'x🧪', startColumn: 1, endColumn: 2, lineComplete: false }])
    expect(first.matchCount).toBe(0)
    fs.writeFileSync(path.join(root, target), 'replacement text in the original object')
    const resumed = admit('next-turn')
    expect(await grep(resumed, first.page)).toEqual(first)
    const readdir = vi.spyOn(fs.promises, 'readdir')
    const continued = await grep(resumed, { ...first.nextGrep!, column_limit: 1 })
    expect(continued.rows).toEqual([{ path: target, line: 1, kind: 'context', text: 'e', startColumn: 3, endColumn: 3, lineComplete: false }])
    const actual = new Map<number, string>(), roles = new Map<number, string>()
    let hits = 0, page = first
    for (;;) {
      hits += page.matchCount
      for (const row of page.rows) {
        if (row.kind === 'binary') throw new Error('Expected a text fragment')
        const prior = actual.get(row.line) ?? ''
        expect(row.startColumn).toBe(Array.from(prior).length + 1)
        expect(row.endColumn).toBe(row.startColumn - 1 + Array.from(row.text).length)
        expect(row.lineComplete).toBe(row.endColumn === Array.from(lines[row.line - 1]!).length)
        actual.set(row.line, prior + row.text)
        roles.set(row.line, row.kind)
      }
      if (!page.nextGrep) break
      page = await grep(resumed, page.nextGrep)
    }
    expect([...actual.values()]).toEqual(lines)
    expect([...roles.values()]).toEqual(['context', 'match', 'context', 'match', 'context'])
    expect(hits).toBe(2)
    expect(page).toMatchObject({ complete: true, scanComplete: true })
    expect(readdir).not.toHaveBeenCalled()
    fs.renameSync(path.join(root, target), path.join(root, 'saved'))
    fs.writeFileSync(path.join(root, target), lines.join('\r\n'))
    await expect(grep(resumed, continued.page)).rejects.toThrow('grep_snapshot_unavailable')
    await expect(grep(resumed, first.page)).rejects.toThrow('grep_snapshot_unavailable')
    readdir.mockRestore()

    const capQuery = { path: target, pattern: 'hit', output_mode: 'content', max_results: 1, page_size: 9 }
    for (const [sample, context, expected, complete] of [
      [['a', 'hit1', 'b', 'x', 'x', 'before', 'hit2'], 1, ['a', 'hit1', 'b'], false],
      [['a', 'hit1', 'hit2', 'b', 'x'], 2, ['a', 'hit1', 'hit2', 'b'], false],
      [['a', 'hit1', 'hit2'], 3, ['a', 'hit1', 'hit2'], false],
      [['a', 'hit1', 'b'], 3, ['a', 'hit1', 'b'], true],
    ] as const) {
      fs.writeFileSync(path.join(root, target), sample.join('\n'))
      const result = await grep(resumed, { ...capQuery, context_lines: context })
      expect(result).toMatchObject({ complete, scanComplete: complete, nextGrep: null, matchCount: 1, ...(complete ? {} : { truncationReason: 'result-limit' }) })
      expect(result.rows.map(row => row.kind === 'binary' ? null : row.text)).toEqual(expected)
      expect(result.rows.filter(row => row.kind === 'match')).toHaveLength(1)
    }
    fs.writeFileSync(path.join(root, 'docs/binary.dat'), Buffer.from([0, 255, 110, 101, 101, 100, 108, 101, 0]))
    expect(await grep(resumed, { path: 'docs/binary.dat', pattern: 'needle', page_size: 1 })).toMatchObject({ rows: [{ kind: 'binary', path: 'docs/binary.dat' }], matchCount: 1, binaryMatchCount: 1 })
    const empty = await grep(resumed, { path: target, pattern: 'missing', page_size: 1 })
    expect(empty).toMatchObject({ rows: [], matchCount: 0, scanComplete: true, complete: true, nextGrep: null })
    expect(empty).not.toHaveProperty('page')
  })

  it('rechecks directory LIST and file READ_DATA across content fragments, count, files_with_matches, and nested directories', async () => {
    const state = admit('content-acl'), folder = path.join(root, 'docs'), file = path.join(folder, 'b.txt')
    const fragQuery = { pattern: 'needle', glob: 'b.txt', page_size: 1, column_limit: 1 }
    const enumeration = await grep(state, { ...fragQuery, path: 'docs' })
    const direct = await grep(state, { ...fragQuery, path: 'docs/b.txt' })
    await denyReadData(root, folder, async () => {
      await expect(grep(state, enumeration.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
      expect((await grep(state, direct.nextGrep!)).rows).toMatchObject([{ path: 'docs/b.txt', startColumn: 2, text: 'e' }])
    })
    await expect(grep(state, enumeration.page)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    const all = await grep(state, { pattern: 'needle needle', path: 'docs', page_size: 1 })
    await denyReadData(root, file, async () => {
      expect(fs.readdirSync(folder)).toContain('b.txt')
      await expect(grep(state, { ...all.page, page_size: 3 })).rejects.toThrow(/^grep_snapshot_unavailable$/)
      await expect(grep(state, direct.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    })
    await expect(grep(state, all.page)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    await expect(grep(state, direct.page)).rejects.toThrow(/^grep_snapshot_unavailable$/)

    for (const output_mode of ['count', 'files_with_matches'] as const) {
      const first = await grep(state, { pattern: 'needle', output_mode, page_size: 1 })
      const directMode = await grep(state, { ...query, path: 'docs/b.txt' })
      await denyReadData(root, file, async () => {
        expect(() => fs.readFileSync(file)).toThrow()
        await expect(grep(state, { ...first.nextGrep!, page_size: 2 })).rejects.toThrow(/^grep_snapshot_unavailable$/)
        await expect(grep(state, directMode.page)).rejects.toThrow(/^grep_snapshot_unavailable$/)
        const fresh = await grep(state, { pattern: 'needle', output_mode, page_size: 1 })
        expect(await grep(state, fresh.nextGrep!)).toMatchObject({ scanComplete: false, skippedCount: 1, truncationReason: 'skipped_entries', nextGrep: null })
      })
      await expect(grep(state, first.page)).rejects.toThrow('grep_snapshot_unavailable')
    }

    const nested = path.join(folder, 'nested')
    fs.mkdirSync(nested)
    for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(nested, name), 'needle needle needle\n')
    const traversal = await grep(state, { ...query, glob: 'docs/nested/*.txt' })
    const directDir = await grep(state, { ...query, path: 'docs/nested' })
    const directNested = await grep(state, { ...query, path: 'docs/nested/b.txt' })
    await denyReadData(root, folder, async () => {
      await expect(grep(state, traversal.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
      expect(await grep(state, directDir.nextGrep!)).toMatchObject({ counts: [{ path: 'docs/nested/b.txt', count: 3 }] })
      expect(await grep(state, directNested.page)).toMatchObject({ counts: [{ path: 'docs/nested/b.txt', count: 3 }] })
    })
    await expect(grep(state, traversal.page)).rejects.toThrow('grep_snapshot_unavailable')
  })

  it('invalidates replaced files, replaced directories, mid-page races, and post-decode replacements', async () => {
    const state = admit('replace'), first = await grep(state, query)
    const other = await grep(state, { ...query, path: 'docs/a.txt' })
    const b = path.join(root, 'docs/b.txt')
    fs.renameSync(b, b + '.previous')
    fs.writeFileSync(b, 'needle')
    await expect(grep(state, first.nextGrep!)).rejects.toThrow('grep_snapshot_unavailable')
    await expect(grep(state, first.page)).rejects.toThrow('grep_snapshot_unavailable')
    expect(await grep(state, other.page)).toMatchObject({ fileCount: 1 })

    const duringPage = await grep(state, query)
    const stat = fs.lstatSync
    let replacedDuringPage = false
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      const before = Reflect.apply(stat, fs, args)
      if (!replacedDuringPage && args[0] === b && typeof before?.ino === 'bigint') {
        replacedDuringPage = true
        queueMicrotask(() => { fs.renameSync(b, b + '.old'); fs.writeFileSync(b, 'replacement') })
      }
      return before
    })
    await expect(grep(state, { ...duringPage.nextGrep!, page_size: 2 })).rejects.toThrow(/^grep_snapshot_unavailable$/)
    expect(replacedDuringPage).toBe(true)
    lstatSpy.mockRestore()

    const aFile = path.join(root, 'docs/a.txt'), original = Buffer.from('needle before replacement')
    fs.writeFileSync(aFile, original)
    const decodedFirst = await grep(state, { path: 'docs/a.txt', pattern: 'needle', page_size: 1, column_limit: 2 })
    const decode = Buffer.prototype.toString
    let replacedDuringDecode = false
    const decodeSpy = vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (this: Buffer, ...args) {
      if (!replacedDuringDecode && args[0] === 'utf8' && args[1] === 2 && this.equals(original)) {
        replacedDuringDecode = true
        fs.renameSync(aFile, aFile + '.previous')
        fs.writeFileSync(aFile, original)
      }
      return decode.apply(this, args)
    })
    await expect(grep(state, decodedFirst.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    expect(replacedDuringDecode).toBe(true)
    decodeSpy.mockRestore()
    await expect(grep(state, decodedFirst.page)).rejects.toThrow(/^grep_snapshot_unavailable$/)

    // Enumerated matches bound to original directory even if file is hard-linked identically
    const folder = path.join(root, 'docs'), saved = path.join(root, 'moved-docs')
    fs.writeFileSync(path.join(folder, 'b.txt'), 'needle needle\nneedle\n')
    const enumerated = await grep(state, { ...query, path: 'docs' }), direct = await grep(state, { ...query, path: 'docs/b.txt' })
    fs.renameSync(folder, saved)
    fs.mkdirSync(folder)
    fs.linkSync(path.join(saved, 'b.txt'), path.join(folder, 'b.txt'))
    await expect(grep(state, enumerated.nextGrep!)).rejects.toThrow('grep_snapshot_unavailable')
    expect(await grep(state, direct.page)).toMatchObject({ counts: [{ path: 'docs/b.txt', count: 3 }] })
  })

  it('rechecks rights on encrypted spools, handles write/corruption failures, and releases revoked spools', async () => {
    const profile = path.join(root, 'profile')
    fs.mkdirSync(profile)
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(profile)
    const state = admit('encrypted'), directory = path.join(root, 'docs'), file = path.join(directory, 'a.txt')
    fs.writeFileSync(file, 'needle ' + 'x'.repeat(4 * 1024 * 1024))
    const options = { pattern: 'needle', page_size: 1, column_limit: 2 }
    const discovered = await grep(state, { ...options, path: 'docs' })
    const direct = await grep(state, { ...options, path: 'docs/a.txt' })
    expect(spools(profile)).toHaveLength(2)
    fs.writeFileSync(file, 'changed in place')
    await denyReadData(root, directory, async () => {
      await expect(grep(state, discovered.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
      expect((await grep(state, direct.nextGrep!)).rows[0]).toMatchObject({ text: 'ed' })
    })
    expect(spools(profile)).toHaveLength(1)
    await denyReadData(root, file, async () => {
      await expect(grep(state, direct.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    })
    expect(spools(profile)).toEqual([])

    // Write failure discards incomplete spool without exposing profile path
    fs.writeFileSync(file, 'needle small')
    const survivor = await grep(state, { ...options, path: 'docs/a.txt' })
    fs.writeFileSync(file, 'needle' + 's'.repeat(4 * 1024 * 1024))
    const open = fs.promises.open.bind(fs.promises)
    let writes = 0
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...params) => {
      const handle = await open(...params)
      if (path.dirname(String(params[0])) === profile) {
        const write = handle.write.bind(handle)
        vi.spyOn(handle, 'write').mockImplementation(async (...args: Parameters<typeof write>) => {
          if (++writes === 65) throw Object.assign(new Error('synthetic ' + profile), { code: 'ENOSPC' })
          return write(...args)
        })
      }
      return handle
    })
    await expect(grep(state, { ...options, path: 'docs/a.txt' })).rejects.toThrow(/^grep_snapshot_storage_failed \(ENOSPC\)$/)
    openSpy.mockRestore()
    expect(writes).toBe(65)
    expect(spools(profile)).toEqual([])
    expect((await grep(state, survivor.nextGrep!)).rows[0]).toMatchObject({ text: 'ed' })

    // Rewind and ciphertext corruption retire only targeted spools
    const turnA = admit('spool-a'), a = await grep(turnA, { ...options, path: 'docs/a.txt' }), b = await grep(admit('spool-b'), { ...options, path: 'docs/a.txt' })
    revokeMainSessionRuntimeAuthority(owner, 'chat_generation_stopped')
    expect((await grep(admit('after-stop'), a.page)).rows).toEqual(a.rows)
    expect(spools(profile)).toHaveLength(2)
    revokeMainSessionRuntimeAuthority(owner, 'history_rewound', [turnA.turnId])
    await finishGrepSpoolCleanup()
    expect(spools(profile)).toHaveLength(1)
    const afterRewind = admit('after-rewind')
    await expect(grep(afterRewind, a.page)).rejects.toThrow('grep_snapshot_unavailable')
    expect((await grep(afterRewind, b.nextGrep!)).rows[0]).toMatchObject({ text: 'ed' })
    fs.writeFileSync(file, 'needle new')
    const independent = await grep(afterRewind, { ...options, path: 'docs/a.txt' })
    const fd = fs.openSync(path.join(profile, spools(profile)[0]!), 'r+')
    try {
      const byte = Buffer.alloc(1)
      fs.readSync(fd, byte, 0, 1, 0)
      byte[0] = byte[0]! ^ 1
      fs.writeSync(fd, byte, 0, 1, 0)
    } finally { fs.closeSync(fd) }
    await expect(grep(afterRewind, b.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
    expect(spools(profile)).toEqual([])
    expect((await grep(afterRewind, independent.page)).rows).toEqual(independent.rows)
  })

  it.each([1, 4])('retires a failed %i MiB capture before pending input cleanup finishes', async size => {
    const profile = path.join(root, 'profile')
    fs.mkdirSync(profile)
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(profile)
    const open = vi.spyOn(fs.promises, 'open')
    const captured = vi.spyOn(grepContent, 'captureGrepContentBatch')
    const run = searchProcess.runBoundedStructuredSearchProcess
    vi.spyOn(searchProcess, 'runBoundedStructuredSearchProcess').mockImplementationOnce(input =>
      run({ ...input, argv: [...input.argv, path.join(input.cwd, 'missing-search-input')] }))
    fs.writeFileSync(path.join(root, 'docs/a.txt'), 'needle'.padEnd(size * 1024 * 1024, 's'))
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    const retire = inputDirectories.retireStructuredSearchInputDirectory
    vi.spyOn(inputDirectories, 'retireStructuredSearchInputDirectory').mockImplementationOnce(async directory => {
      await retire(directory)
      enter()
      await gate
    })
    const failed = expect(grep(admit('failed-scan'), { path: 'docs/a.txt', pattern: 'needle', page_size: 1 }))
      .rejects.toThrow(/missing-search-input/)
    try {
      await entered
      expect(open.mock.calls.some(([file]) => path.dirname(String(file)) === profile)).toBe(size === 4)
      expect(capturedGrepRows(captured.mock.calls[0]![0])).toHaveLength(0)
      await finishGrepSpoolCleanup()
      expect(spools(profile)).toEqual([])
    } finally { release(); await failed }
  })

  it('stops suspended pages, releases unpublished content on abort, and enforces scope/revocation boundaries', async () => {
    const state = admit('retired-in-flight')
    const capture = vi.spyOn(grepContent, 'captureGrepContentBatch')
    const first = await grep(state, { path: 'docs', pattern: 'needle', page_size: 1, column_limit: 1 })
    const retained = capturedGrepRows(capture.mock.calls[0]![0])
    capture.mockRestore()
    expect(retained).toHaveLength(6)

    const deps = { loadWorkspaces: () => [{ id: 'workspace', name: 'workspace', path: root, branch: '', sessionId: owner }] }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(deps)
    const ctx = issueMainOwnedWorkspaceContext(deps, { sessionId: owner, workspaceId: 'workspace', folderPath: root, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' })
    const resolvePath = vi.fn(authority.resolvePathWithinToolExecutionContext)
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    const access = searchSnapshots.beginWorkspaceSearchAccess(state, 'grep', first.page.cursor)
    const pending = access.page({ ...first.page, page_size: 6, column_limit: 100 }, ctx,
      { ...authority, resolvePathWithinToolExecutionContext: resolvePath }, async () => { enter(); await gate })
    const outcome = expect(pending).rejects.toThrow(/^grep_snapshot_unavailable$/)
    try {
      await entered
      fs.renameSync(path.join(root, 'docs/a.txt'), path.join(root, 'moved.txt'))
      await expect(grep(state, first.nextGrep!)).rejects.toThrow(/^grep_snapshot_unavailable$/)
      expect(retained).toHaveLength(0)
    } finally {
      release()
      try { await outcome } finally { authority.releaseContext(ctx) }
    }
    expect(resolvePath).not.toHaveBeenCalled()
    fs.renameSync(path.join(root, 'moved.txt'), path.join(root, 'docs/a.txt'))

    // Late publication refused after async input cleanup revocation
    const retire = inputDirectories.retireStructuredSearchInputDirectory
    const checkpoint = vi.spyOn(inputDirectories, 'retireStructuredSearchInputDirectory').mockImplementation(async directory => {
      await retire(directory)
      revokeMainSessionRuntimeAuthority(owner, 'messages_cleared')
    })
    await expect(grep(admit('in-flight'), query)).rejects.toThrow('grep_snapshot_unavailable')
    expect(checkpoint).toHaveBeenCalled()
    checkpoint.mockRestore()
    expect(await grep(admit('new-turn'), query)).toMatchObject({ fileCount: 1 })
  })

  it.each(['input cleanup', 'first page verification'])('releases unpublished content on abort during %s', async phase => {
    const state = admit('unpublished'), survivor = await grep(state, { pattern: 'needle', path: 'docs/a.txt', page_size: 1 })
    const capture = vi.spyOn(grepContent, 'captureGrepContentBatch')
    const controller = new AbortController()
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    if (phase === 'input cleanup') {
      const retire = inputDirectories.retireStructuredSearchInputDirectory
      vi.spyOn(inputDirectories, 'retireStructuredSearchInputDirectory').mockImplementation(async directory => {
        await retire(directory); enter(); await gate
      })
    } else {
      const begin = searchSnapshots.beginWorkspaceSearchAccess
      vi.spyOn(searchSnapshots, 'beginWorkspaceSearchAccess').mockImplementation((...args) => {
        const access = begin(...args)
        return { ...access, firstGrepPage: (input, context, authority, checkpoint) =>
          access.firstGrepPage(input, context, authority, async () => { enter(); await gate; await checkpoint() }) }
      })
    }
    const outcome = expect(grep(state, { path: 'docs', pattern: 'needle', page_size: 1 }, controller.signal)).rejects.toThrow()
    try {
      await entered
      const retained = capturedGrepRows(capture.mock.calls[0]![0])
      expect(retained).toHaveLength(6)
      controller.abort()
      expect(retained).toHaveLength(0)
    } finally {
      release()
      await outcome
    }
    expect((await grep(state, survivor.page)).rows).toEqual(survivor.rows)
  })

  it('enforces session/turn/scope retirement and prevents late calls or post-revocation reads from leaking', async () => {
    const turn = admit('a'), a = await grep(turn, query), body = await grep(turn, { pattern: 'needle', page_size: 1, column_limit: 2 })
    const b = await grep(admit('b'), query)
    await expect(grep(admit('foreign', 'other'), a.page)).rejects.toThrow('grep_snapshot_unavailable')
    await expect(grep(admit('foreign-body', 'other'), body.nextGrep!)).rejects.toThrow('grep_snapshot_unavailable')
    revokeMainSessionRuntimeAuthority(owner, 'chat_generation_stopped')
    expect(await grep(admit('resumed'), a.page)).toMatchObject({ fileCount: 1 })
    expect((await grep(admit('resumed-body'), body.nextGrep!)).rows[0]).toMatchObject({ startColumn: 3, text: 'ed' })
    revokeMainSessionRuntimeAuthority(owner, 'history_rewound', ['a'])
    await expect(grep(admit('after'), a.page)).rejects.toThrow('grep_snapshot_unavailable')
    expect(await grep(admit('after'), b.page)).toMatchObject({ fileCount: 1 })

    const old = admitSearchTurn(root, owner, 'old', ':danger-full-access')
    const retired = await grep(old, query)
    const current = admit('current'), active = await grep(current, query)
    await expect(grep(old, retired.nextGrep!)).rejects.toThrow('grep_snapshot_unavailable')
    await expect(grep(issueSearchTurn(root, owner, 'standalone', ':danger-full-access'), active.nextGrep!)).rejects.toThrow('grep_snapshot_unavailable')
    expect(await grep(current, active.nextGrep!)).toMatchObject({ counts: [{ path: 'docs/b.txt', count: 3 }] })
    await expect(grep(old, query)).rejects.toThrow('grep_snapshot_unavailable')
    expect(await grep(current, active.page)).toMatchObject({ fileCount: 1 })
    revokeMainSessionRuntimeAuthority(owner, 'chat_session_cleared')
    await expect(grep(admit('cleared'), active.page)).rejects.toThrow('grep_snapshot_unavailable')

    // Pending directory listing settling after revocation opens zero new source files
    const wide = admitSearchTurn(root, owner, 'in-flight-list', ':danger-full-access'), folder = path.join(root, 'docs')
    const readdir = fs.promises.readdir.bind(fs.promises)
    let revoked = false
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: Parameters<typeof readdir>) => {
      const entries = await readdir(...args)
      if (String(args[0]) === folder) { admit('narrow-during-list'); revoked = true }
      return entries
    })
    const opened: string[] = [], open = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (revoked && typeof file === 'string' && file.startsWith(folder + path.sep)) opened.push(file)
      return open(file, flags, mode)
    })
    await expect(grep(wide, query)).rejects.toThrow('grep_snapshot_unavailable')
    expect(revoked).toBe(true)
    expect(opened).toEqual([])
  })

  it('auto-pages unpaged minified single-line and >20k column content searches with lossless continuation', async () => {
    const state = admit('auto-page')
    const minifiedPath = 'docs/catalog.min.json'
    const prefix = '{"prefix":"' + '😀a'.repeat(1_300) + '","provider":"'
    const matchTarget = 'google-vertex-credential'
    const suffix = '","tail":"' + 'z'.repeat(2_200) + '"}'
    fs.writeFileSync(path.join(root, minifiedPath), prefix + matchTarget + suffix)

    const autoPaged = await grep(state, { path: minifiedPath, pattern: matchTarget })
    expect(autoPaged).not.toHaveProperty('matches')
    expect(autoPaged.rows).toHaveLength(1)
    const firstRow = autoPaged.rows[0]!
    if (firstRow.kind !== 'match') throw new Error('expected match row')
    expect(firstRow).toMatchObject({ path: minifiedPath, line: 1, startColumn: 1, endColumn: 2_000, lineComplete: false, firstMatchColumn: Array.from(prefix).length + 1 })
    expect(Array.from(firstRow.text)).toHaveLength(2_000)
    expect(firstRow.matchPreview?.text).toContain(matchTarget)
    const projected = safeRuntimeTraversalCapabilityDataForModel({ ok: true, toolName: 'search_files', data: autoPaged }) as { data: { rows: WorkspaceGrepContentRow[] } }
    expect(projected.data.rows[0]).toMatchObject({ path: minifiedPath, firstMatchColumn: Array.from(prefix).length + 1, matchPreview: firstRow.matchPreview })

    let reconstructed = firstRow.text
    let cursor = autoPaged.nextGrep
    while (cursor) {
      const next = await grep(state, cursor)
      for (const row of next.rows) if (row.kind !== 'binary') reconstructed += row.text
      cursor = next.nextGrep
    }
    expect(reconstructed).toBe(prefix + matchTarget + suffix)

    const bulkPath = 'docs/bulk.txt'
    const mediumLine = 'hit_' + '中'.repeat(800)
    fs.writeFileSync(path.join(root, bulkPath), Array.from({ length: 30 }, (_, idx) => `${mediumLine}_${idx}`).join('\n') + '\n')
    const defaultSearch = await grep(state, { path: bulkPath, pattern: 'hit_' })
    expect(defaultSearch).not.toHaveProperty('matches')
    expect(defaultSearch.rows).toHaveLength(20)
    expect((await grep(state, defaultSearch.nextGrep!)).rows).toHaveLength(10)
    const explicitInline = await grep(state, { path: bulkPath, pattern: 'hit_', max_results: 30 })
    expect(explicitInline).not.toHaveProperty('page')
    expect(explicitInline.matches).toHaveLength(30)
  })
})
