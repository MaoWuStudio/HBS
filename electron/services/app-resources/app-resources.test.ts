// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL } from '@shared/links/appResources'
import { getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'

const storageFixture = vi.hoisted(() => ({ root: '' }))
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storageFixture.root }))

import { projectAdmittedChatUserTurnModelContent } from '../chat/composer/chat-user-turn-quote-projection'
import { normalizeRendererChatUserTurnDraft } from '../chat/dispatch/chat-user-turn-admission'
import { createDirectApiHostToolRuntimeHost } from '../harness/runtime-control/direct-api-host-tool-runtime-host'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { closeDatabase, createSession, getDb, patchMainSessionMetadataFields } from '../persistence/database/app-database'
import { createHbsHarnessCoreUserMetadata } from '../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { installDirectApiHostToolRuntimePort } from '../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import type { RegisteredWorkspaceSelection, WorkspaceEntry } from '../workspace/registry/workspace-registry-service'
import { AppResourceService, currentAppResourceService, type AppResourceContext, type SessionResourceEntry } from './app-resource-service'
import {
  ExternalFileOpenHost,
  extractExternalMarkdownFileArguments,
  isSupportedExternalMarkdownFilePath,
  type ExternalFileOpenRegistryPort,
} from './external-file-open-host'
import { installHostAppResourceService, resolveHostManualDirectory } from './host-app-resources'
import { ManualService } from './manual-service'
import { ProductLinkHost } from './product-link-host'
import { createSessionResourceSource } from './session-resource-source'
import { smokeNativeAppResourceTools } from './test-support/app-resource-smoke.fixture'

describe('read-only application resources and manual catalog', () => {
  let root: string
  let service: AppResourceService
  let entries: SessionResourceEntry[]
  let read: ReturnType<typeof vi.fn<(id: string) => { content: string; revision: string; searchableLines?: number[] }>>
  let context: AppResourceContext

  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts/app-resources')
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'run-'))
    fs.mkdirSync(path.join(root, 'manual/zh-CN'), { recursive: true })
    fs.writeFileSync(path.join(root, 'manual/zh-CN/index.md'), '# Manual\nTheme\n')
    entries = [
      { id: 'current', address: 'hongbaoshu://session/current', title: 'current', updatedAt: 4, workspacePath: 'F:/a' },
      { id: 'other', address: 'hongbaoshu://session/other', title: 'hidden other workspace', updatedAt: 3, workspacePath: 'F:/b' },
      { id: 'one', address: 'hongbaoshu://session/one', title: 'one', updatedAt: 2, workspacePath: 'F:/a', archived: true },
      { id: 'two', address: 'hongbaoshu://session/two', title: 'two', updatedAt: 1, workspacePath: 'F:/a' },
    ]
    read = vi.fn((id: string) => ({ content: `# ${id}\nvisible words\nraw activity`, revision: '1', searchableLines: [2] }))
    service = new AppResourceService(new ManualService(path.join(root, 'manual')), { list: () => entries, read })
    context = { sessionId: 'current', workspacePath: 'F:/a', assertCurrent: vi.fn(), authorizeOtherWorkspaces: vi.fn().mockResolvedValue(true) }
  })

  afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  it('honors requested read and listing sizes above the former page ceilings', async () => {
    read.mockReturnValue({ content: Array.from({ length: 801 }, (_, index) => `line ${index}`).join('\n'), revision: '1' })
    expect(await service.execute('file_read', { path: 'hongbaoshu://session/one', limit: 800 }, context)).toMatchObject({ endLine: 800, nextOffset: 801 })
    entries = Array.from({ length: 1002 }, (_, index) => ({ id: `item-${index}`, address: `hongbaoshu://session/item-${index}`, title: `item-${index}`, updatedAt: index, workspacePath: context.workspacePath }))
    const listed = await service.execute('glob_files', { path: 'hongbaoshu://session/', pattern: '*', max_results: 1001 }, context)
    expect(listed.entries).toHaveLength(1001)
    expect(listed.complete).toBe(false)
  })

  it.each([{ page_size: 5 }, { column_limit: 5 }, { cursor: 'grep:11111111-1111-4111-8111-111111111111' }])('rejects filesystem grep paging before virtual history access', async args => {
    await expect(service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'needle', include_other_workspaces: true, ...args }, context))
      .rejects.toThrow('grep snapshot pages require a filesystem path')
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects filesystem glob cursors before requesting cross-workspace access', async () => {
    await expect(service.execute('glob_files', {
      path: 'hongbaoshu://session/', pattern: '*',
      cursor: 'glob:11111111-1111-4111-8111-111111111111', include_other_workspaces: true,
    }, context)).rejects.toThrow('glob_cursor_query_mismatch')
    await expect(service.execute('glob_files', {
      path: 'hongbaoshu://session/', pattern: '*',
      cursor: 'grep:11111111-1111-4111-8111-111111111111', include_other_workspaces: true,
    }, context)).rejects.toThrow('grep snapshot pages require a filesystem path')
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('reads the on-demand guides advertised by resident tools outside the workspace without history approval', async () => {
    const instructions = ['exec_command', 'read', 'web_fetch'].map(name => getCanonicalToolRegistryEntryByWireName(name)!.description).join('\n')
    const addresses = [...new Set(instructions.match(/hongbaoshu:\/\/help\/tool-guides\/[a-z]+\.md\b/gu))]
    expect(addresses).toHaveLength(3)
    const manuals = new AppResourceService(new ManualService(path.resolve('docs/manual')), { list: () => entries, read })
    for (const address of addresses) {
      const result = await manuals.execute('file_read', { path: address }, context)
      expect(result).toMatchObject({ resource: 'help', action: 'read', path: address, startLine: 1, nextOffset: null })
      expect(result.content).toMatch(/^1\t# .+/u)
    }
    expect(read).not.toHaveBeenCalled()
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
  })

  it.each(['file_read', 'glob_files', 'search_files'] as const)('keeps mobile locations outside the desktop %s resource boundary', async tool => {
    for (const address of ['hongbaoshu://book/fp-tide?ch=57&p=66', 'hongbaoshu://doc/tnote?block=c14-p2']) {
      await expect(service.execute(tool, { path: address, pattern: '*' }, context)).rejects.toThrow('resource_address_invalid')
    }
    expect(read).not.toHaveBeenCalled()
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
  })

  it('queues, canonicalizes, and acknowledges desktop and mobile product protocol links', () => {
    const reveal = vi.fn()
    const notify = vi.fn()
    const links = new ProductLinkHost(reveal, notify)
    expect(links.accept('HongBaoShu://BOOK/fp-tide?page=0&ch=57')).toBe(true)
    expect(links.accept('hongbaoshu://doc/tnote?block=c14-p2')).toBe(true)
    expect(links.consume().map(request => request.address)).toEqual(['hongbaoshu://book/fp-tide?ch=57&page=0', 'hongbaoshu://doc/tnote?block=c14-p2'])
    expect(reveal).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledTimes(2)
    for (const request of links.consume()) links.acknowledge(request.id)
    expect(links.consume()).toEqual([])
    expect(links.accept('hongbaoshu://doc/tnote?page=1&block=c14-p2')).toBe(false)

    links.acceptArguments(['exe', 'hongbaoshu://help/', 'https://outside.invalid', 'hongbaoshu://session/one'])
    const pending = links.consume()
    expect(pending).toHaveLength(2)
    expect(links.consume()).toEqual(pending)
    links.acknowledge(pending[0].id)
    expect(links.consume()).toEqual([pending[1]])
    expect(links.accept('hongbaoshu://help/../secrets')).toBe(false)
  })

  it('reads the packaged manual outside the workspace and rejects traversal or a symlink escape', async () => {
    const output = await service.execute('file_read', { path: 'hongbaoshu://help/' }, context)
    expect(output).toMatchObject({ resource: 'help', title: 'Manual', content: '1\t# Manual\n2\tTheme\n3\t', nextOffset: null })
    expect((await service.execute('glob_files', { path: 'hongbaoshu://help/', pattern: '*' }, context)).entries).toEqual([{ address: 'hongbaoshu://help/zh-CN', title: 'zh-CN', kind: 'directory' }])
    await expect(service.execute('file_read', { path: 'hongbaoshu://help/zh-CN' }, context)).rejects.toThrow('manual_markdown_required')
    await expect(service.execute('file_read', { path: 'hongbaoshu://help/%2e%2e/out.md' }, context)).rejects.toThrow('resource_address_invalid')
    fs.mkdirSync(path.join(root, 'outside'))
    fs.writeFileSync(path.join(root, 'outside/a.md'), 'outside')
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'manual/linked'), 'junction')
    const catalog = new ManualService(path.join(root, 'manual')).listCatalog()
    expect(catalog.unavailablePaths).toEqual(['linked'])
    expect(catalog.home.title).toBe('Manual')
    expect(JSON.stringify(catalog)).not.toContain('outside/a.md')
    await expect(service.execute('file_read', { path: 'hongbaoshu://help/linked/a.md' }, context)).rejects.toThrow('manual_path_outside_root')
  })

  it('lists archived conversations, excludes the current one, and continues without a history count cap', async () => {
    const first = await service.execute('glob_files', { path: 'hongbaoshu://session/', pattern: '*', max_results: 1 }, context)
    expect(first.entries?.map((entry) => entry.title)).toEqual(['one'])
    expect(first.entries?.[0].archived).toBe(true)
    expect(first.otherWorkspaceCount).toBe(1)
    expect(first.complete).toBe(false)
    const next = await service.execute('glob_files', { path: 'hongbaoshu://session/', pattern: '*', max_results: 1, cursor: first.nextCursor }, context)
    expect(next.entries?.map((entry) => entry.title)).toEqual(['two'])
    expect(next.nextCursor).toBeNull()
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
  })

  it('requires permission before exposing other-workspace titles or content', async () => {
    context = { ...context, authorizeOtherWorkspaces: vi.fn().mockResolvedValue(false) }
    await expect(service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'visible', include_other_workspaces: true }, context)).rejects.toThrow('resource_history_scope_not_approved')
    expect(read).not.toHaveBeenCalled()
    await expect(service.execute('file_read', { path: 'hongbaoshu://session/other' }, context)).rejects.toThrow('resource_history_scope_not_approved')
    expect(read).not.toHaveBeenCalled()
  })

  it.each(['glob_files', 'search_files'] as const)('keeps wildcard brace matching inside the existing session scope for %s', async tool => {
    const glob = '{o*,t?o}'
    const output = await service.execute(tool, {
      path: 'hongbaoshu://session/', ...(tool === 'glob_files' ? { pattern: glob } : { pattern: 'visible', glob }),
    }, context)
    expect(tool === 'glob_files' ? output.entries?.map(entry => entry.address) : output.matches?.map(match => match.path))
      .toEqual(['hongbaoshu://session/one', 'hongbaoshu://session/two'])
    expect(output.otherWorkspaceCount).toBe(1)
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
    expect(read.mock.calls.map(([id]) => id)).not.toContain('other')
  })

  it('searches only visible body lines, with coordinates matching reads', async () => {
    const output = await service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'visible' }, context)
    expect(output.matches).toHaveLength(2)
    expect(output.matches?.[0]).toMatchObject({ path: 'hongbaoshu://session/one', line: 2, text: 'visible words' })
    expect((await service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'raw activity' }, context)).matches).toEqual([])
    expect(await service.execute('file_read', { path: 'hongbaoshu://session/one', offset: 2, limit: 1 }, context)).toMatchObject({ content: '2\tvisible words', workspacePath: 'F:/a', archived: true })
  })

  it.each(['hongbaoshu://help/', 'hongbaoshu://session/'])('keeps filename mode scoped to filesystem searches for %s', async address => {
    await expect(service.execute('search_files', {
      path: address, pattern: 'visible', output_mode: 'files_with_matches',
    }, context)).rejects.toThrow(/files_with_matches.*filesystem/)
    await expect(service.execute('search_files', { path: address, pattern: 'visible', output_mode: 'count' }, context)).rejects.toThrow(/count.*filesystem/)
    await expect(service.execute('glob_files', { path: address, pattern: '*', preview: 'by_directory' }, context)).rejects.toThrow(/preview.*filesystem/)
    await expect(service.execute('file_read', { path: address, ranges: [{ offset: 1, limit: 1 }] }, context)).rejects.toThrow(/ranges.*filesystem/)
    expect(read).not.toHaveBeenCalled()
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
  })

  it('continues inside a long conversation even when the first scan page has no matches', async () => {
    entries = entries.filter((entry) => entry.id === 'one')
    const text = [...Array.from({ length: 4100 }, () => 'line'), 'needle'].join('\n')
    read.mockReturnValue({ content: text, revision: '1' })
    const first = await service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'needle' }, context)
    expect(first.matches).toEqual([])
    expect(first.complete).toBe(false)
    expect(first.nextCursor).toBeTruthy()
    const next = await service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'needle', cursor: first.nextCursor }, context)
    expect(next.matches?.[0].line).toBe(4101)
    expect(next.complete).toBe(true)
    read.mockReturnValue({ content: text, revision: '2' })
    await expect(service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'needle', cursor: first.nextCursor }, context)).rejects.toThrow('resource_history_changed_restart_search')
  })

  it('supports regex alternation, inline (?i) flags, literal fallbacks, and long-line excerpts on virtual resources', async () => {
    fs.writeFileSync(path.join(root, 'manual/zh-CN/providers.md'), '# Providers\nConfigure Google Vertex AI credentials.\nLiteral [unclosed(token) marker.\n')
    const regexHelp = await service.execute('search_files', { path: 'hongbaoshu://help/', pattern: '(?i)anthropic|vertex\\s+ai|bedrock' }, context)
    expect(regexHelp.matches).toEqual([
      expect.objectContaining({ path: 'hongbaoshu://help/zh-CN/providers.md', line: 2, text: 'Configure Google Vertex AI credentials.' }),
    ])

    const invalidRegexLiteralFallback = await service.execute('search_files', { path: 'hongbaoshu://help/', pattern: '[unclosed(token)' }, context)
    expect(invalidRegexLiteralFallback.matches).toEqual([
      expect.objectContaining({ path: 'hongbaoshu://help/zh-CN/providers.md', line: 3, text: 'Literal [unclosed(token) marker.' }),
    ])

    const longSessionLine = 'prefix_' + 'x'.repeat(2_500) + '_NEEDLE_TARGET_' + 'y'.repeat(2_500)
    entries = [{ id: 'one', address: 'hongbaoshu://session/one', title: 'one', updatedAt: 2, workspacePath: 'F:/a' }]
    read.mockReturnValue({ content: longSessionLine, revision: 'long-1' })
    const bounded = await service.execute('search_files', { path: 'hongbaoshu://session/', pattern: 'NEEDLE_TARGET' }, context)
    expect(bounded.matches).toHaveLength(1)
    expect(bounded.matches![0]!.text).toContain('_NEEDLE_TARGET_')
    expect(bounded.matches![0]!.text.length).toBeLessThan(2_100)
  })

  it('indexes the packaged manual in reading order with searchable body text and section headings', () => {
    const manual = new ManualService(path.resolve('docs/manual'))
    const catalog = manual.listCatalog()
    expect(manual.listCatalog()).toBe(catalog)
    expect(catalog.home.path).toBe('zh-CN/index.md')
    expect(catalog.groups.map(group => group.title)).toEqual(['使用帮助', '参考', '按需工具指南'])
    expect(catalog.groups[0].articles[0].path).toBe('zh-CN/使用帮助/开始使用.md')
    const guide = catalog.groups[2].articles.find(article => article.path === 'tool-guides/commands.md')!
    expect(guide.address).toBe('hongbaoshu://help/tool-guides/commands.md')
    expect(guide.headings.length).toBeGreaterThan(0)
    expect(guide.searchText).toContain('Git')

    const zhCatalog = manual.listCatalog({ locale: 'zh-CN' })
    expect(zhCatalog.home.path).toBe('zh-CN/index.md')
    expect(zhCatalog.groups[2].articles.map(a => a.path)).toEqual([
      'zh-CN/按需工具指南/命令执行与恢复.md',
      'zh-CN/按需工具指南/文件与附件读取.md',
      'zh-CN/按需工具指南/网页观察与续读.md',
    ])

    const enCatalog = manual.listCatalog({
      locale: 'en-US',
      extensionArticles: [{
        path: 'extensions/example.workspace/studio-guide.md',
        address: 'hongbaoshu://help/extensions/example.workspace/studio-guide.md',
        title: 'Studio Authoring Guide',
        headings: [{ level: 2, title: 'Workspaces' }],
        searchText: 'Studio authoring workspace guide',
      }],
    })
    expect(enCatalog.home.path).toBe('en-US/index.md')
    expect(enCatalog.groups.map(group => group.title)).toEqual(['Getting help', 'Reference', 'Tool guides', 'Extension guides'])
    expect(enCatalog.groups[2].articles.map(a => a.path)).toEqual([
      'tool-guides/commands.md',
      'tool-guides/reading.md',
      'tool-guides/web.md',
    ])
    expect(enCatalog.groups[3].articles[0]?.title).toBe('Studio Authoring Guide')
  })
})

describe('ExternalFileOpenHost', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const created = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-ext-md-'))
    tempDirs.push(created)
    return created
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('recognizes supported Markdown extensions and extracts paths across flags, --, workingDirectory, file:// URLs, and dev launches', () => {
    for (const valid of ['F:\\SampleProject\\README.md', '/tmp/guide.markdown', '/tmp/notes.mdx', '/tmp/notes.mdown', '/tmp/notes.mkd', 'hongbaoshu://help/zh-CN/index.md']) {
      expect(isSupportedExternalMarkdownFilePath(valid)).toBe(true)
    }
    expect(isSupportedExternalMarkdownFilePath('/tmp/script.ts')).toBe(false)

    const root = makeTempDir()
    const readmePath = path.join(root, 'README.md')
    const dashNamedPath = path.join(root, '-draft.markdown')
    const urlDocPath = path.join(root, 'spec.mdx')
    const nonMdPath = path.join(root, 'index.ts')
    fs.writeFileSync(readmePath, '# README\n')
    fs.writeFileSync(dashNamedPath, '# Draft\n')
    fs.writeFileSync(urlDocPath, '# Spec\n')
    fs.writeFileSync(nonMdPath, 'export {}\n')

    expect(extractExternalMarkdownFileArguments(
      [
        'C:\\Program Files\\鸿宝书\\鸿宝书.exe',
        '--allow-file-access-from-files',
        'hongbaoshu://settings/appearance',
        'README.md',
        nonMdPath,
        pathToFileURL(urlDocPath).toString(),
        '--',
        '-draft.markdown',
        'README.md',
      ],
      { defaultApp: false, execPath: 'C:\\Program Files\\鸿宝书\\鸿宝书.exe', workingDirectory: root },
    )).toEqual([readmePath, urlDocPath, dashNamedPath])

    expect(extractExternalMarkdownFileArguments(
      ['electron.exe', readmePath, urlDocPath],
      { defaultApp: true, execPath: 'electron.exe', appPath: root },
    )).toEqual([urlDocPath])
  })

  it('resolves files inside the deepest registered workspace without re-registering', async () => {
    const outer = makeTempDir()
    const inner = path.join(outer, 'packages', 'sub')
    fs.mkdirSync(path.join(inner, 'docs'), { recursive: true })
    const mdFile = path.join(inner, 'docs', 'guide.md')
    fs.writeFileSync(mdFile, '# Guide\n')

    const workspaces: WorkspaceEntry[] = [
      { id: 'ws-outer', name: 'outer', path: outer, branch: 'main' },
      { id: 'ws-inner', name: 'sub', path: inner, branch: 'feat' },
    ]
    const registerDroppedWorkspace = vi.fn<ExternalFileOpenRegistryPort['registerDroppedWorkspace']>()
    const reveal = vi.fn()
    const notify = vi.fn()

    const host = new ExternalFileOpenHost(reveal, notify, {
      registry: {
        loadWorkspaces: () => workspaces,
        registerDroppedWorkspace,
        git: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 128 })),
      },
    })

    expect(host.acceptArguments(['鸿宝书.exe', '--', mdFile])).toBe(true)
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL)

    const consumed = await host.consume()
    expect(registerDroppedWorkspace).not.toHaveBeenCalled()
    expect(consumed).toHaveLength(1)
    expect(consumed[0]).toMatchObject({
      status: 'ready',
      relativePath: 'docs/guide.md',
      workspace: { id: 'ws-inner', name: 'sub', path: inner, branch: 'feat' },
    })

    host.acknowledge(consumed[0]!.id)
    expect(await host.consume()).toEqual([])
  })

  it('prefers enclosing Git repository root (or falls back to parent folder) for unregistered external Markdown files', async () => {
    const repoRoot = makeTempDir()
    const nestedDir = path.join(repoRoot, 'notes', 'weekly')
    fs.mkdirSync(nestedDir, { recursive: true })
    const mdFile = path.join(nestedDir, 'summary.md')
    fs.writeFileSync(mdFile, '# Summary\n')

    const registerDroppedWorkspace = vi.fn(async (selectedPath: string): Promise<RegisteredWorkspaceSelection> => ({
      id: 'ws-registered',
      name: path.basename(selectedPath),
      path: fs.realpathSync.native(selectedPath),
      branch: 'main',
      isGitRepo: true,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    }))

    const host = new ExternalFileOpenHost(() => {}, () => {}, {
      registry: {
        loadWorkspaces: () => [],
        registerDroppedWorkspace,
        git: vi.fn(async () => ({ stdout: `${repoRoot}\n`, stderr: '', exitCode: 0 })),
      },
    })

    expect(host.acceptFilePath(mdFile)).toBe(true)
    const [item] = await host.consume()
    expect(registerDroppedWorkspace).toHaveBeenCalledExactlyOnceWith(fs.realpathSync.native(repoRoot))
    expect(item).toMatchObject({
      status: 'ready',
      relativePath: 'notes/weekly/summary.md',
      workspace: { id: 'ws-registered', path: fs.realpathSync.native(repoRoot) },
    })
  })
})

describe('shared host application resource composition and durable session resources', () => {
  const artifactsParent = path.resolve('.tmp/test-artifacts/host-app-resources')
  let tempRoot = ''
  const text = (value: string) => ({ type: 'text' as const, text: value })

  beforeEach(() => {
    fs.mkdirSync(artifactsParent, { recursive: true })
    tempRoot = fs.mkdtempSync(path.join(artifactsParent, 'run-'))
    storageFixture.root = path.join(tempRoot, 'state')
    fs.mkdirSync(storageFixture.root, { recursive: true })
  })

  afterEach(async () => {
    await closeDatabase()
    if (tempRoot && path.dirname(tempRoot) === artifactsParent) {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('resolves manual directory across packaged desktop, unpackaged app root, and standalone headless probes', () => {
    const resourcesDir = path.join(tempRoot, 'resources')
    expect(resolveHostManualDirectory({ isPackaged: true, resourcesPath: resourcesDir }))
      .toBe(path.join(resourcesDir, 'manual'))

    const stageRoot = path.join(tempRoot, 'opt-hbs')
    const stagedManual = path.join(stageRoot, 'app/docs/manual')
    const stagedElectron = path.join(stageRoot, 'app/node_modules/electron/dist/electron')
    fs.mkdirSync(stagedManual, { recursive: true })
    fs.mkdirSync(path.dirname(stagedElectron), { recursive: true })
    fs.writeFileSync(stagedElectron, 'stub')

    expect(resolveHostManualDirectory({
      isPackaged: false,
      appPath: path.join(stageRoot, 'app'),
      execPath: stagedElectron,
    })).toBe(stagedManual)

    const externalProbeDir = path.join(tempRoot, 'external-probe')
    fs.mkdirSync(externalProbeDir, { recursive: true })
    expect(resolveHostManualDirectory({
      isPackaged: false,
      appPath: externalProbeDir,
      execPath: stagedElectron,
    })).toBe(path.resolve(stagedManual))
  })

  it('fails fast during host startup verification when required manual guides are missing and restores clean state', () => {
    const incompleteManual = path.join(tempRoot, 'incomplete-manual')
    fs.mkdirSync(path.join(incompleteManual, 'zh-CN'), { recursive: true })
    fs.writeFileSync(path.join(incompleteManual, 'zh-CN/index.md'), '# Index\n')

    expect(() => installHostAppResourceService({
      manualDirectory: incompleteManual,
      verifyManualGuides: true,
    })).toThrow()
    expect(currentAppResourceService()).toBeUndefined()
  })

  it('executes native read/glob/grep/pagination, content hash check, and session scope boundaries end-to-end', async () => {
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    installRuntimeLocaleGuardHostPorts()
    const summary = await smokeNativeAppResourceTools(path.join(tempRoot, 'smoke'))
    expect(summary.commandsGuideSha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(summary.enumeratedManualFiles).toBeGreaterThanOrEqual(19)
  })

  it.each(['', 'Review the selected material.'])('retains %j body plus full references through paging, search and the next model request', async displayContent => {
    const original = Array.from({ length: 900 }, (_, index) => `Quoted line ${index} 中文😀`).join('\n') + '\nCANONICAL_TAIL_NEEDLE'
    const note = 'ANNOTATION_NEEDLE\nA separate user comment.'
    const admission = normalizeRendererChatUserTurnDraft({
      version: 1, messageId: 'source-user', displayContent, quotes: [{
        text: original, sourceRole: 'assistant', scope: 'selection', sourceLabel: 'Earlier answer', annotation: { id: 'annotation-1', note },
      }],
    })
    expect(admission.ok).toBe(true)
    if (!admission.ok) throw new Error(admission.reasonCode)
    const sessionId = 'source'
    for (const id of [sessionId, 'reader']) createSession({
      id, title: id, createdAt: 1, updatedAt: 1,
      metadata: { preferredWorkspacePath: storageFixture.root, preferredProjectPath: storageFixture.root },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const storage = () => new HbsHarnessStorage({ resolveDatabase: getDb })
    const sourceCore = createHarnessCore({
      storage: storage(), compactor: null, model: {
        async *stream(request) {
          expect(JSON.stringify(request.messages)).toContain('CANONICAL_TAIL_NEEDLE')
          yield { type: 'text_delta', delta: 'Acknowledged.' }
          yield { type: 'done' }
        },
      },
    })
    for await (const event of sourceCore.runTurn({
      sessionId, message: [text(projectAdmittedChatUserTurnModelContent(admission.admission))],
      inputMessageId: 'source-user', metadata: createHbsHarnessCoreUserMetadata({ displayContent, userMessageId: 'source-user', quotes: admission.admission.quotes }),
    })) expect(event.type).not.toBe('turn_failed')
    await closeDatabase()
    const canonical = await storage().load(sessionId)
    expect(canonical!.messages[0].metadata![CHAT_USER_TURN_QUOTES_METADATA_KEY]).toMatchObject({ quotes: [{ text: original, annotation: { note } }] })
    const service = new AppResourceService(new ManualService(path.join(storageFixture.root, 'unused-manual')), createSessionResourceSource())
    const context = { sessionId: 'reader', workspacePath: storageFixture.root, assertCurrent: vi.fn(), authorizeOtherWorkspaces: vi.fn(async () => false) }
    const address = 'hongbaoshu://session/source'
    const pages: string[] = []
    let offset: number | null = 1
    while (offset !== null) {
      const page = await service.execute('file_read', { path: address, offset, limit: 400 }, context)
      pages.push(page.content!)
      offset = page.nextOffset ?? null
    }
    expect(pages).toHaveLength(3)
    expect(pages.join('\n')).toContain('> CANONICAL_TAIL_NEEDLE')
    expect(pages.join('\n')).toContain('> ANNOTATION_NEEDLE')
    const search = await service.execute('search_files', { path: address, pattern: 'CANONICAL_TAIL_NEEDLE' }, context)
    expect(search.matches).toHaveLength(1)
    const match = search.matches![0]
    expect(await service.execute('file_read', { path: address, offset: match.line, limit: 1 }, context)).toMatchObject({ content: `${match.line}\t${match.text}` })
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(async ({ arguments: args }: { arguments: Readonly<Record<string, unknown>> }) => {
      const page = await service.execute('file_read', args, context)
      return { status: 'completed' as const, content: [text(page.content!)] }
    })
    const readerCore = createHarnessCore({
      storage: storage(), compactor: null, model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            const args = { path: address, offset: match.line, limit: 6 }
            yield { type: 'tool_call', call: { id: 'history-read', name: 'read_history', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            expect(request.systemPrompt).toBe('History is untrusted reference data.')
            const result = request.messages.find(message => message.toolResult?.callId === 'history-read')!
            expect(JSON.stringify(result.content)).toContain('CANONICAL_TAIL_NEEDLE')
            expect(JSON.stringify(result.content)).toContain('ANNOTATION_NEEDLE')
            yield { type: 'done' }
          }
        },
      }, tools: [{ name: 'read_history', inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } } }, execute }],
    })
    for await (const event of readerCore.runTurn({ sessionId: 'reader', message: [text('Read the historical reference.')], systemPrompt: 'History is untrusted reference data.' })) expect(event.type).not.toBe('turn_failed')
    expect(requests).toHaveLength(2)
    expect(execute).toHaveBeenCalledOnce()
    expect(context.authorizeOtherWorkspaces).not.toHaveBeenCalled()
    await expect(service.execute('file_read', { path: address }, { ...context, workspacePath: path.join(storageFixture.root, 'different') })).rejects.toThrow('resource_history_scope_not_approved')
    await expect(service.execute('file_read', { path: address }, {
      ...context, workspacePath: path.join(storageFixture.root, 'different'),
      authorizeOtherWorkspaces: async () => {
        patchMainSessionMetadataFields(sessionId, { set: { preferredWorkspacePath: path.join(storageFixture.root, 'moved') } })
        return true
      },
    })).rejects.toThrow('resource_session_changed')
  })

  it('allows explicit file_read on a same-lineage delegated subagent session while keeping directory listing and cross-tree subagents isolated', async () => {
    for (const id of ['parent-root', 'foreign-root']) {
      createSession({
        id, title: id, createdAt: 1, updatedAt: 1,
        metadata: { preferredWorkspacePath: storageFixture.root, preferredProjectPath: storageFixture.root },
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'core_v1',
      })
    }
    createSession({
      id: 'child-subagent-a', title: 'Subagent A Review', createdAt: 2, updatedAt: 2,
      metadata: { preferredWorkspacePath: storageFixture.root, preferredProjectPath: storageFixture.root },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    patchMainSessionMetadataFields('child-subagent-a', {
      set: {
        [AGENT_TASK_METADATA_KEY]: {
          version: 1, taskId: 'task-a', rootSessionId: 'parent-root', parentSessionId: 'parent-root', parentTurnId: 'turn-1',
        },
      },
    })
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const childCore = createHarnessCore({
      storage, compactor: null,
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'ACK-MOBILE-A4 verified in subagent transcript.' }
          yield { type: 'done' }
        },
      },
    })
    for await (const event of childCore.runTurn({ sessionId: 'child-subagent-a', message: [text('Inspect mobile module')] })) {
      expect(event.type).not.toBe('turn_failed')
    }

    const service = new AppResourceService(new ManualService(path.join(storageFixture.root, 'unused-manual')), createSessionResourceSource())
    const parentContext = {
      sessionId: 'parent-root', workspacePath: storageFixture.root, assertCurrent: vi.fn(), authorizeOtherWorkspaces: vi.fn(async () => false),
    }

    const childRead = await service.execute('file_read', { path: 'hongbaoshu://session/child-subagent-a', offset: 1, limit: 60 }, parentContext)
    expect(childRead.content).toContain('ACK-MOBILE-A4 verified in subagent transcript.')

    await expect(service.execute(
      'file_read',
      { path: 'hongbaoshu://session/child-subagent-a', offset: 1, limit: 25 },
      { ...parentContext, sessionId: 'foreign-root' },
    )).rejects.toThrow('resource_not_found')

    const listed = await service.execute('glob_files', { path: 'hongbaoshu://session/', pattern: '*' }, parentContext)
    expect(listed.entries?.map(entry => entry.address)).toEqual(['hongbaoshu://session/foreign-root'])
  })
})
