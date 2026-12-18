// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFilesystemAuthorityPort } from './workspace-filesystem-authority-port'

const brokerMocks = vi.hoisted(() => ({ start: vi.fn(), shutdownOwner: vi.fn() }))
const userActionMocks = vi.hoisted(() => ({
  active: false,
  open: vi.fn(),
  save: vi.fn(),
  external: vi.fn(),
  copy: vi.fn(),
  spawn: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  dialog: { showOpenDialog: userActionMocks.open, showSaveDialog: userActionMocks.save },
  shell: { openExternal: userActionMocks.external },
}).electronMock)
vi.mock('../../tools/runtime-command/runtime-command-broker-client', () => ({
  createRuntimeCommandBrokerClient: () => brokerMocks,
  createProductionRuntimeCommandBrokerPathResolver: vi.fn(),
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS: 1000,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    copyFile: (...args: Parameters<typeof actual.copyFile>) => (
      userActionMocks.active ? userActionMocks.copy(...args) : actual.copyFile(...args)
    ),
  }
})
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => (
      userActionMocks.active ? userActionMocks.spawn(...args) : actual.spawn(...args)
    ),
  }
})

import {
  openIssuedWorkbenchMediaPreview,
  resetWorkbenchMediaPreviewRegistryForTests,
} from '../media/workbench-media-preview-registry'
import { runDocumentPreviewProcess } from './document-preview-process'
import { DocumentRuntimeService } from './document-runtime'
import { editNotebookFile } from './notebook-file-editor'
import { parseNotebookFile, readNotebookCells } from './notebook-file-reader'
import { createWorkspaceFileCodec } from './workspace-file-codec'
import { performWorkspaceUserFileAction } from './workspace-user-file-actions'

describe('workspace file media codec', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let runDirectory = ''

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    runDirectory = fs.mkdtempSync(path.join(artifactRoot, 'workspace-file-codec-test-'))
  })

  afterEach(async () => {
    resetWorkbenchMediaPreviewRegistryForTests()
    const target = path.resolve(runDirectory)
    if (path.dirname(target) !== artifactRoot) throw new Error('Unexpected file-codec fixture cleanup target')
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    runDirectory = ''
  })

  function writeFixture(name: string, contents: string | Buffer) {
    fs.mkdirSync(runDirectory, { recursive: true })
    const absolutePath = path.join(runDirectory, name)
    fs.writeFileSync(absolutePath, contents)
    return absolutePath
  }

  function readSnapshot(name: string) {
    const absolutePath = path.join(runDirectory, name)
    const descriptor = fs.openSync(absolutePath, 'r')
    try {
      return createWorkspaceFileCodec({
        resolveWorkspacePath: (rootPath, relativePath) => path.join(rootPath, relativePath),
      }).readFileSnapshotFromDescriptor({
        descriptor,
        absolutePath,
        relativePath: name,
      })
    } finally {
      fs.closeSync(descriptor)
    }
  }

  it.each([
    ['image-without-extension', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png', 'image'],
    ['image.unknown', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg', 'image'],
    ['major-brand.avif', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypavif'), Buffer.alloc(4), Buffer.from('mif1')]), 'image/avif', 'image'],
    ['compatible-brand.avif', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmif1'), Buffer.alloc(4), Buffer.from('mif1avif')]), 'image/avif', 'image'],
    ['video.mp4', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('mp42')]), 'video/mp4', 'video'],
  ] as const)('recognizes the actual media kind of %s without changing the file', (name, contents, mimeType, kind) => {
    writeFixture(name, contents)
    const snapshot = readSnapshot(name)
    expect(snapshot.file).toMatchObject({ mimeType, kind, isPreviewable: true })
    expect(fs.readFileSync(path.join(runDirectory, name))).toEqual(contents)
  })

  it('uses the same GB18030 interpretation for snapshots, windows, search and lossless saves', async () => {
    const name = 'encoded.txt'
    const suffix = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x95, 0x32, 0x82, 0x36])
    writeFixture(name, Buffer.concat([Buffer.from('flag=old\r\n'), suffix]))
    const codec = createWorkspaceFileCodec({ resolveWorkspacePath: (root, relative) => path.join(root, relative) })
    const original = codec.readFile(runDirectory, name)
    expect(original).toMatchObject({ content: 'flag=old\r\n中文𠀀', encoding: 'gb18030', encodingSource: 'gb18030', isText: true })
    expect(await codec.readTextFileWindow(runDirectory, name, { startLine: 2, maxLines: 1 })).toMatchObject({ content: '中文𠀀', encoding: 'gb18030' })
    expect(await codec.searchTextFile(runDirectory, name, '中文')).toMatchObject({ encoding: 'gb18030', matches: [{ lineNumber: 2, preview: '中文𠀀' }] })
    const encoded = codec.encodeWorkspaceText(original.content.replace('old', 'new'), original.encoding, original.encodingSource)
    expect(encoded).toEqual(Buffer.concat([Buffer.from('flag=new\r\n'), suffix]))
    expect(codec.encodeWorkspaceText('\ud800', original.encoding, original.encodingSource)).toBeNull()
    expect(fs.readFileSync(path.join(runDirectory, name))).toEqual(Buffer.concat([Buffer.from('flag=old\r\n'), suffix]))
  })

  it('keeps file windows and searches consistent when the encoding is established beyond their sample', async () => {
    const prefix = 'ascii\n'.repeat(12000)
    writeFixture('late-gb.txt', Buffer.concat([Buffer.from(prefix), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])]))
    const codec = createWorkspaceFileCodec({ resolveWorkspacePath: (root, relative) => path.join(root, relative) })
    expect(codec.readFile(runDirectory, 'late-gb.txt')).toMatchObject({ encoding: 'gb18030', content: prefix + '中文' })
    expect(await codec.readTextFileWindow(runDirectory, 'late-gb.txt', { startLine: 12001, maxLines: 1 })).toMatchObject({ encoding: 'gb18030', content: '中文' })
    expect(await codec.searchTextFile(runDirectory, 'late-gb.txt', '中文')).toMatchObject({ matches: [{ lineNumber: 12001, preview: '中文' }] })
  })

  it('keeps malformed BOM text unreadable rather than silently selecting another encoding', async () => {
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0x28])
    writeFixture('broken.txt', bytes)
    const codec = createWorkspaceFileCodec({ resolveWorkspacePath: (root, relative) => path.join(root, relative) })
    expect(codec.readFile(runDirectory, 'broken.txt').isText).toBe(false)
    await expect(codec.readTextFileWindow(runDirectory, 'broken.txt')).rejects.toThrow('Only text files')
    expect(fs.readFileSync(path.join(runDirectory, 'broken.txt'))).toEqual(bytes)
  })

  it.each([
    ['image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image'],
    ['document.pdf', Buffer.from('%PDF-1.7\n'), 'pdf'],
    ['audio.mp3', Buffer.from('ID3 media fixture'), 'audio'],
    ['video.webm', Buffer.from('webm media fixture'), 'video'],
  ] as const)('projects %s through an opaque preview URL without cloning its bytes', (
    name,
    contents,
    expectedKind,
  ) => {
    writeFixture(name, contents)

    const snapshot = readSnapshot(name)

    expect(snapshot.rawBuffer).toBeUndefined()
    expect(snapshot.file.kind).toBe(expectedKind)
    expect(snapshot.file.previewContentBase64).toBeUndefined()
    expect(snapshot.file.previewUrl).toMatch(/^hbs-media:\/\/preview\//u)
    expect(snapshot.file.content).toBe('')
  })

  it('keeps the Main-to-Renderer projection bounded at the former 12 MiB inline limit', async () => {
    const absolutePath = writeFixture(
      'large-image.png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    const byteLength = 12 * 1024 * 1024
    fs.truncateSync(absolutePath, byteLength)

    const snapshot = readSnapshot('large-image.png')
    const serializedFile = JSON.stringify(snapshot.file)

    expect(snapshot.rawBuffer).toBeUndefined()
    expect(snapshot.file.byteLength).toBe(byteLength)
    expect(snapshot.file.previewContentBase64).toBeUndefined()
    expect(Buffer.byteLength(serializedFile, 'utf8')).toBeLessThan(4096)

    const openedPreview = await openIssuedWorkbenchMediaPreview(snapshot.file.previewUrl!)
    expect(openedPreview?.byteLength).toBe(byteLength)
    if (openedPreview) fs.closeSync(openedPreview.descriptor)
  })

  it('preserves SVG text decoding while serving its preview through the secure URL', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'
    writeFixture('diagram.svg', svg)

    const snapshot = readSnapshot('diagram.svg')

    expect(snapshot.rawBuffer?.toString('utf8')).toBe(svg)
    expect(snapshot.file.kind).toBe('image')
    expect(snapshot.file.isText).toBe(true)
    expect(snapshot.file.content).toBe(svg)
    expect(snapshot.file.previewContentBase64).toBeUndefined()
    expect(snapshot.file.previewUrl).toMatch(/^hbs-media:\/\/preview\//u)
  })

  it('does not change ordinary text decoding or its descriptor-pinned raw bytes', () => {
    const text = '红宝书 workspace text\nsecond line'
    writeFixture('notes.txt', text)

    const snapshot = readSnapshot('notes.txt')

    expect(snapshot.rawBuffer?.toString('utf8')).toBe(text)
    expect(snapshot.file.kind).toBe('text')
    expect(snapshot.file.isText).toBe(true)
    expect(snapshot.file.content).toBe(text)
    expect(snapshot.file.previewUrl).toBeUndefined()
  })

  it.each([
    ['track.m4a', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypM4A '), Buffer.alloc(4), Buffer.from('M4A ')]), 'audio/mp4', 'audio'],
    ['clip.mov', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(4), Buffer.from('qt  ')]), 'video/quicktime', 'video'],
    ['photo.heic', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypheic'), Buffer.alloc(4), Buffer.from('mif1')]), 'image/heic', 'image'],
    ['sound.flac', Buffer.concat([Buffer.from('fLaC'), Buffer.from([0x00, 0x00, 0x00, 0x22])]), 'audio/flac', 'audio'],
    ['voice.opus', Buffer.from('opus-extension-fallback'), 'audio/opus', 'audio'],
    ['movie.m4v', Buffer.from('m4v-extension-fallback'), 'video/x-m4v', 'video'],
    ['scan.tiff', Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]), 'image/tiff', 'image'],
  ] as const)('classifies %s as %s (%s)', (name, contents, mimeType, kind) => {
    writeFixture(name, contents)
    const snapshot = readSnapshot(name)
    expect(snapshot.file).toMatchObject({ mimeType, kind, isPreviewable: true })
    expect(snapshot.file.previewUrl).toMatch(/^hbs-media:\/\/preview\//u)
  })

  it('keeps plain text starting with BMW or ID3 and TypeScript .ts files as text', () => {
    writeFixture('bmw.txt', 'BMW and ID3 tags in plain text')
    writeFixture('id3.txt', 'ID3 header explanation')
    writeFixture('index.ts', 'export const answer: number = 42\n')

    expect(readSnapshot('bmw.txt').file).toMatchObject({ kind: 'text', isText: true })
    expect(readSnapshot('id3.txt').file).toMatchObject({ kind: 'text', isText: true })
    expect(readSnapshot('index.ts').file).toMatchObject({ kind: 'text', isText: true, mimeType: 'text/typescript' })
  })

  it('reads ZIP central directory metadata from the descriptor without cloning full payload bytes', () => {
    const fileName = Buffer.from('docs/readme.txt', 'utf8')
    const localHeader = Buffer.alloc(30 + fileName.length)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(fileName.length, 26)
    fileName.copy(localHeader, 30)

    const cdHeader = Buffer.alloc(46 + fileName.length)
    cdHeader.writeUInt32LE(0x02014b50, 0)
    cdHeader.writeUInt32LE(128, 24)
    cdHeader.writeUInt16LE(fileName.length, 28)
    fileName.copy(cdHeader, 46)

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdHeader.length, 12)
    eocd.writeUInt32LE(localHeader.length, 16)

    writeFixture('bundle.zip', Buffer.concat([localHeader, cdHeader, eocd]))
    const snapshot = readSnapshot('bundle.zip')

    expect(snapshot.rawBuffer).toBeUndefined()
    expect(snapshot.file.kind).toBe('binary')
    expect(snapshot.file.isPreviewable).toBe(true)
    expect(snapshot.file.zipArchive).toEqual({
      entries: [{ path: 'docs/readme.txt', byteLength: 128, directory: false }],
      totalEntries: 1,
      truncated: false,
    })
  })
})

describe('notebook reader and editor', () => {
  function documentWith(literal: string) {
    return Buffer.from(`{"nbformat":4,"nbformat_minor":5,"cells":[{"cell_type":"code","source":"","outputs":[{"output_type":"execute_result","data":{"application/json":${literal}}}]}]}`)
  }

  it.each([
    ['9007199254740993', '9007199254740993'],
    ['-9007199254740993', '-9007199254740993'],
    ['0.12345678901234567890', '0.12345678901234567890'],
    ['1.00000000000000001', '1.00000000000000001'],
    ['1e400', '1e400'], ['1e-400', '1e-400'],
    ['1.7976931348623158e308', '1.7976931348623158e308'],
  ])('keeps the changed decimal value %s as an explicit literal string', (source, expected) => {
    const bytes = documentWith(source)
    const original = Buffer.from(bytes)
    const result = readNotebookCells(parseNotebookFile(bytes), {}, { path: 'analysis.ipynb' })
    expect(result.cells[0].outputs[0].data?.['application/json']).toBe(expected)
    expect(result.numberPrecision).toContain('literal strings')
    expect(bytes).toEqual(original)
  })

  it.each([
    ['0.1', 0.1], ['1.250e3', 1250], ['0.000e-999999', 0],
    ['9007199254740992', 9007199254740992], ['100000000000000000000', 1e20], ['5e-324', 5e-324],
  ])('retains numeric values when %s survives JSON serialization', (source, expected) => {
    const result = readNotebookCells(parseNotebookFile(documentWith(source)), {}, { path: 'analysis.ipynb' })
    expect(result.cells[0].outputs[0].data?.['application/json']).toBe(expected)
    expect(result.numberPrecision).toBeUndefined()
  })

  it('preserves nested JSON structures without treating invalid text or MIME bundles as strings', () => {
    const result = readNotebookCells(parseNotebookFile(documentWith('{"rows":[{"id":9007199254740993}],"label":"9007199254740993"}')), {}, { path: 'analysis.ipynb' })
    expect(result.cells[0].outputs[0].data?.['application/json']).toEqual({ rows: [{ id: '9007199254740993' }], label: '9007199254740993' })
    const invalidSource = documentWith('null').toString('utf8').replace('"source":""', '"source":[9007199254740993]')
    expect(() => readNotebookCells(parseNotebookFile(Buffer.from(invalidSource)), {}, { path: 'invalid.ipynb' })).toThrow('string or an array of strings')
    const invalidBundle = documentWith('null').toString('utf8').replace('{"application/json":null}', '1e400')
    expect(() => readNotebookCells(parseNotebookFile(Buffer.from(invalidBundle)), {}, { path: 'invalid.ipynb' })).toThrow('MIME bundle must be an object')
  })

  it('changes one cell, clears its stale execution output and preserves exact numbers and other metadata', () => {
    const original = '{"nbformat":4,"nbformat_minor":5,"metadata":{"large":900719925474099312345,"small":1e-999,"zero":-0},"cells":[{"id":"a","cell_type":"code","source":["old"],"metadata":{"keep":true},"outputs":[{"data":{"text/plain":"stale"}}],"execution_count":2},{"id":"b","cell_type":"markdown","source":"keep","metadata":{"vendor":42}}]}'
    const updated = editNotebookFile(original, { cell: 'a', mode: 'replace', source: 'new' })
    expect(updated).toContain('900719925474099312345'); expect(updated).toContain('1e-999'); expect(updated).toContain('-0')
    expect(JSON.parse(updated).cells).toEqual([{ id: 'a', cell_type: 'code', source: 'new', metadata: { keep: true }, outputs: [], execution_count: null }, JSON.parse(original).cells[1]])
    const inserted = editNotebookFile(updated, { cell: 2, mode: 'insert', source: 'append', cell_type: 'raw' })
    expect(JSON.parse(inserted).cells[2]).toMatchObject({ cell_type: 'raw', source: 'append', id: expect.any(String) })
    expect(JSON.parse(editNotebookFile(inserted, { cell: 'a', mode: 'delete' })).cells).toHaveLength(2)
    expect(() => editNotebookFile(original, { cell: 'missing', mode: 'delete' })).toThrow('missing')
  })
})

describe('explicit workspace file actions', () => {
  const dispose = vi.fn()
  const snapshot = vi.fn()
  const identity = vi.fn()
  const authority = {
    captureHostReadableFileIdentity: identity,
    createHostReadableFileSnapshot: snapshot,
    normalizeFilesystemPathForComparison: (value: string) => value.toLowerCase(),
  } as unknown as WorkspaceFilesystemAuthorityPort
  const context = {} as ToolExecutionContext
  const target = { absolutePath: 'F:/workspace/a # file.txt' } as ResolvedToolExecutionPath

  beforeEach(() => {
    userActionMocks.active = true
    vi.clearAllMocks()
    identity.mockReturnValue({ byteLength: '8' })
    snapshot.mockResolvedValue({ absolutePath: 'F:/owned-snapshot/source', dispose })
  })

  afterEach(() => {
    userActionMocks.active = false
  })

  it('uses the exact immutable authorized snapshot for a user-selected export', async () => {
    userActionMocks.save.mockResolvedValue({ canceled: false, filePath: 'F:/chosen/export.txt' })
    const result = await performWorkspaceUserFileAction({ action: 'save-as', context, target, filesystemAuthority: authority, window: null })
    expect(result).toEqual({ ok: true, savedPath: 'F:/chosen/export.txt' })
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ context, source: target, maxBytes: 8 }))
    expect(userActionMocks.copy).toHaveBeenCalledWith('F:/owned-snapshot/source', 'F:/chosen/export.txt')
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('does not copy or launch anything when native selection is cancelled', async () => {
    userActionMocks.save.mockResolvedValue({ canceled: true })
    userActionMocks.open.mockResolvedValue({ canceled: true, filePaths: [] })
    for (const action of ['save-as', 'open-with'] as const) await expect(performWorkspaceUserFileAction({ action, context, target, filesystemAuthority: authority, window: null })).resolves.toEqual({ ok: true, cancelled: true })
    expect(snapshot).not.toHaveBeenCalled()
    expect(userActionMocks.copy).not.toHaveBeenCalled()
    expect(userActionMocks.spawn).not.toHaveBeenCalled()
  })

  it('keeps a hash or question mark in the editor file path instead of treating it as a URL fragment', async () => {
    await performWorkspaceUserFileAction({ action: 'open-editor', context, target, filesystemAuthority: authority, window: null })
    const opened = new URL(userActionMocks.external.mock.calls[0][0])
    expect(opened.protocol).toBe('vscode:')
    expect(decodeURIComponent(opened.pathname)).toBe('/F:/workspace/a # file.txt')
    expect(opened.hash).toBe('')
  })

  it('retains the copy failure while still releasing its source snapshot', async () => {
    userActionMocks.save.mockResolvedValue({ canceled: false, filePath: 'F:/chosen/export.txt' })
    userActionMocks.copy.mockRejectedValueOnce(new Error('destination is read-only'))
    await expect(performWorkspaceUserFileAction({ action: 'save-as', context, target, filesystemAuthority: authority, window: null })).rejects.toThrow('destination is read-only')
    expect(dispose).toHaveBeenCalledOnce()
  })
})

describe('document preview process and runtime preparation', () => {
  beforeEach(() => {
    brokerMocks.start.mockReset()
    brokerMocks.shutdownOwner.mockReset()
  })

  it('starts an owned pipe and sends EOF before waiting for conversion', async () => {
    const attachment = Object.assign(new EventEmitter(), {
      stdout: Readable.from([Buffer.from('preview')]),
      stderr: Readable.from([]),
      closeStdin: vi.fn(async () => { attachment.emit('terminal', { type: 'terminal', exitCode: 0 }) }),
    })
    brokerMocks.start.mockResolvedValue(attachment)
    await expect(runDocumentPreviewProcess('C:/python.exe', 'preview.py', 'document.pptx', process.cwd(), new AbortController().signal)).resolves.toBe('preview')
    expect(brokerMocks.start).toHaveBeenCalledWith(expect.objectContaining({ lifetime: 'host_owned', sandboxLaunch: { type: 'host_process_containment', schemaVersion: 1 }, terminalSession: { type: 'pipes', stdinOpen: true } }))
    expect(attachment.closeStdin).toHaveBeenCalledOnce()
    expect(brokerMocks.shutdownOwner).toHaveBeenCalledOnce()
  })

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')('uses the packaged interpreter for this target and ignores workspace candidates', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(parent, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(parent, 'document-runtime-posix-'))
    try {
      const components = path.join(root, 'components')
      const platform = process.platform + '-' + process.arch
      const runtime = path.join(components, platform)
      await fs.promises.mkdir(path.join(runtime, 'bin'), { recursive: true })
      const stamp = path.join(runtime, 'hbs-runtime.json')
      const interpreter = path.join(runtime, 'bin', 'python3.15')
      const service = new DocumentRuntimeService(path.join(root, 'cache'), path.join(root, 'skills'), components)
      await fs.promises.writeFile(stamp, JSON.stringify({ platform: 'other', pythonVersion: '3.15.3' }))
      await expect(service.prepare(root)).rejects.toThrow('当前平台')
      await fs.promises.writeFile(stamp, JSON.stringify({ platform, pythonVersion: '3.15.3' }))
      await fs.promises.writeFile(interpreter, 'not executed', { mode: 0o755 })
      expect(await service.prepare(root)).toMatchObject({ python: interpreter, root: runtime, reused: true })
      await fs.promises.unlink(interpreter)
      await fs.promises.symlink(process.execPath, interpreter)
      await expect(service.prepare(root)).rejects.toThrow('Python')
    } finally {
      if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('shares one Host preparation across workspaces, reuses only verified archives and discovers it again after restart', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(parent, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(parent, 'document-runtime-'))
    try {
      const skills = path.join(root, 'skills'), scripts = path.join(skills, 'word', 'scripts')
      const cache = path.join(root, 'host-cache'), workspace = path.join(root, 'workspace')
      await fs.promises.mkdir(scripts, { recursive: true }); await fs.promises.mkdir(path.join(workspace, '.hbs-office-runtime', 'downloads'), { recursive: true })
      const digest = (value: string) => createHash('sha256').update(value).digest('hex')
      const python = { filename: 'python.zip', sha256: digest('trusted archive') }, bad = { filename: 'library.whl', sha256: digest('expected wheel') }
      const distribution = { python, wheels: [bad] }
      await fs.promises.writeFile(path.join(scripts, 'runtime-lock.json'), JSON.stringify({ architectures: { x64: distribution, arm64: distribution }, assets: [] }))
      await fs.promises.writeFile(path.join(workspace, '.hbs-office-runtime', 'downloads', 'python.zip'), 'trusted archive')
      await fs.promises.writeFile(path.join(workspace, '.hbs-office-runtime', 'downloads', 'library.whl'), 'changed workspace bytes')
      await fs.promises.writeFile(path.join(scripts, 'prepare-runtime.ps1'), `param([string]$RuntimeDirectory,[string]$DownloadDirectory,[switch]$ProbeOnly)
$destination = Join-Path $RuntimeDirectory 'python-fixture'
$ready = Test-Path -LiteralPath $destination
if ($ProbeOnly -and -not $ready) { @{status='missing'} | ConvertTo-Json -Compress; exit }
if (-not $ProbeOnly) {
  [IO.Directory]::CreateDirectory($destination) | Out-Null
  [IO.File]::AppendAllText((Join-Path $RuntimeDirectory 'preparations'), 'prepared')
  [IO.File]::WriteAllText((Join-Path $destination 'python.exe'), 'test interpreter; never executed')
}
@{status='ready';root=$destination;python=(Join-Path $destination 'python.exe');pythonVersion='fixture';reused=[bool]$ready} | ConvertTo-Json -Compress
`)
      const service = new DocumentRuntimeService(cache, skills, path.join(root, 'components'))
      const first = service.prepare(workspace), parallel = service.prepare(path.join(root, 'second-workspace'))
      expect(parallel).toBe(first)
      const [result, pdf] = await Promise.all([first, service.prepareForSkill('extension:hbs.office:pdf')])
      expect(result).toMatchObject({ status: 'ready', reused: false, root: path.join(cache, 'python-fixture'), helpersDirectory: scripts })
      expect(pdf).toEqual({ ...result, helpersDirectory: path.join(skills, 'pdf', 'scripts') })
      expect(await fs.promises.readFile(path.join(cache, 'downloads', 'python.zip'), 'utf8')).toBe('trusted archive')
      await expect(fs.promises.access(path.join(cache, 'downloads', 'library.whl'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await service.prepare()).toMatchObject({ python: result.python, reused: true })
      expect(await new DocumentRuntimeService(cache, skills, path.join(root, 'components')).prepare()).toMatchObject({ python: result.python, reused: true })
      expect(await fs.promises.readFile(path.join(cache, 'preparations'), 'utf8')).toBe('prepared')
      expect(await fs.promises.readFile(path.join(workspace, '.hbs-office-runtime', 'downloads', 'library.whl'), 'utf8')).toBe('changed workspace bytes')
      const runtimeDirectory = path.join(cache, 'python-fixture')
      expect(path.dirname(path.resolve(runtimeDirectory))).toBe(path.resolve(cache))
      await fs.promises.rm(runtimeDirectory, { recursive: true })
      expect(await service.prepare(workspace)).toMatchObject({ status: 'ready', reused: false })
      expect(await fs.promises.readFile(path.join(cache, 'preparations'), 'utf8')).toBe('preparedprepared')
    } finally { if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  }, 20_000)

  it.skipIf(process.platform !== 'win32')('prepares and reuses the pinned component without executing Office, and rejects changed archives or cached code', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.promises.mkdir(parent, { recursive: true })
    const root = await fs.promises.mkdtemp(path.join(parent, 'document-component-'))
    try {
      const skills = path.join(root, 'skills'), scripts = path.join(skills, 'word', 'scripts')
      const components = path.join(root, 'components'), cache = path.join(root, 'cache')
      await fs.promises.mkdir(scripts, { recursive: true }); await fs.promises.mkdir(components)
      await fs.promises.copyFile(path.resolve('plugins/office/runtime/prepare-collabora.ps1'), path.join(scripts, 'prepare-collabora.ps1'))
      const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
      const sourceLockSha256 = hash('fixture source lock'), version = 'fixture-1'
      const architecture = process.env.PROCESSOR_ARCHITECTURE === 'ARM64' || process.env.PROCESSOR_ARCHITEW6432 === 'ARM64' ? 'arm64' : 'x64'
      const contents: Record<string, Uint8Array> = {
        'program/COConvert.exe': strToU8('Not an executable; this test must never launch Office.'),
        'program/mergedlo.dll': strToU8('pinned calculation engine'),
        'program/vcruntime140.dll': strToU8('pinned private runtime'),
        'license.txt': strToU8('fixture license'),
        'hbs-build.json': strToU8(JSON.stringify({ sourceLockSha256, componentRevision: version, architecture })),
      }
      contents['hbs-files.json'] = strToU8(JSON.stringify({ schemaVersion: 1, sourceLockSha256,
        files: Object.entries(contents).map(([file, bytes]) => ({ path: file, sha256: hash(bytes) })),
      }))
      const archive = zipSync(contents), filename = 'component.zip'
      await fs.promises.writeFile(path.join(components, filename), archive)
      await fs.promises.writeFile(path.join(scripts, 'collabora-lock.json'), JSON.stringify({
        schemaVersion: 2, deployment: 'hbs-collabora-zip-v1', version, sourceLockSha256,
        runtimeLibraries: ['vcruntime140.dll'], architectures: {
          [architecture]: { filename, sha256: hash(archive), filesSha256: hash(contents['hbs-files.json']!) },
        },
      }))
      const service = new DocumentRuntimeService(cache, skills, components)
      const preparing = service.prepareRenderer()
      expect(service.prepareRenderer()).toBe(preparing)
      const ready = await preparing
      expect(ready).toMatchObject({ status: 'ready', version })
      expect(await fs.promises.readFile(ready.executable, 'utf8')).toContain('must never launch Office')
      expect(await new DocumentRuntimeService(cache, skills, components).prepareRenderer()).toEqual(ready)
      expect(JSON.parse(await fs.promises.readFile(path.join(cache, 'collabora-renderer.json'), 'utf8'))).toEqual(ready)
      await fs.promises.writeFile(path.join(ready.root, 'program/mergedlo.dll'), 'changed calculation engine')
      await expect(service.prepareRenderer()).rejects.toThrow('文档组件文件校验失败')
      expect(await fs.promises.readFile(path.join(ready.root, 'program/mergedlo.dll'), 'utf8')).toBe('changed calculation engine')
      await fs.promises.writeFile(path.join(components, filename), 'changed archive')
      await expect(new DocumentRuntimeService(path.join(root, 'second-cache'), skills, components).prepareRenderer()).rejects.toThrow('归档校验失败')
      await expect(fs.promises.access(path.join(root, 'second-cache', 'collabora-renderer.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  }, 40_000)
})
