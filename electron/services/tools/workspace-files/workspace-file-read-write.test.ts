// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertObjectJsonSchema, validateToolArguments } from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createDedicatedRuntimeToolParameters } from '@shared/tools/dedicatedRuntimeToolSchema'
import { createDecodedProviderImageSidecar, type ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import { encodeFixture } from '../../providers/assets/test-support/image-fixtures.mts'
import { validViewImageFixtures } from '../../providers/assets/test-support/view-image-fixtures'
import { projectWorkspaceFileOutputForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import { issueMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { notebookFixtureBytes } from '../../workspace/files/test-support/notebook-fixture'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { MediaToolingService } from '../../workspace/media/media-tooling'
import { useGrepInputTestProfile } from './grep-input-profile.fixture'
import { executeMainOwnedManualWorkspaceCapability, type MainOwnedWorkspaceFilesystemAuthority } from './main-owned-workspace-capability-executor'
import { consumeManualWorkbenchWorkspaceCapabilityGrant, issueManualWorkbenchWorkspaceCapabilityGrant } from './manual-workbench-workspace-capability-grant'
import type { StructuredWorkspaceToolName } from './structured-workspace-file-contracts'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

describe('Main-owned workspace text file read, edit, write, and PDF tools', () => {
  useGrepInputTestProfile()
  const sessionId = 'session-file-read-fingerprint'
  const workspaceId = 'workspace-file-read-fingerprint'
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let workspaceRoot = ''
  let executionContext: ReturnType<typeof issueMainOwnedWorkspaceContext>
  let filesystemAuthority: MainOwnedWorkspaceFilesystemAuthority

  const encodings = [
    { name: 'UTF-8', encode: (text: string) => Buffer.from(text, 'utf8') },
    { name: 'UTF-8 BOM', encode: (text: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]) },
    { name: 'UTF-16LE BOM', encode: (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) },
    { name: 'UTF-16BE BOM', encode: (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]) },
    { name: 'UTF-16LE without BOM', encode: (text: string) => Buffer.from(text, 'utf16le') },
    { name: 'UTF-16BE without BOM', encode: (text: string) => Buffer.from(text, 'utf16le').swap16() },
  ]

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    workspaceRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'workspace-text-tools-')))
    const dependencies = { loadWorkspaces: () => [{ id: workspaceId, name: workspaceId, path: workspaceRoot, branch: '', sessionId }] }
    executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId, folderPath: workspaceRoot, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime',
    })
    filesystemAuthority = { ...createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies) }
  })

  afterEach(() => {
    releaseMainWorkspaceToolExecutionContext(executionContext)
    vi.restoreAllMocks()
    if (path.dirname(workspaceRoot) !== fs.realpathSync.native(artifactRoot)) throw new Error('Unexpected text tool fixture path')
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  })

  const executeTool = async (name: StructuredWorkspaceToolName, args: Record<string, unknown>, signal?: AbortSignal) => {
    const capability = createBuiltinCapability(name)
    const manualGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext, capabilityId: capability.id, args })
    if (!manualGrant) throw new Error('test manual grant was not issued')
    return await executeMainOwnedManualWorkspaceCapability(
      { capability, args, sessionId, workspacePath: workspaceRoot },
      { executionContext, manualGrant, filesystemAuthority, signal },
    )
  }
  const executeRead = (args: Record<string, unknown>) => executeTool('file_read', args)
  const executeWrite = (args: Record<string, unknown>) => executeTool('file_write', args)

  it.each([
    ['title.PDF', 'Original title'],
    ['document.bin', '%PDF-1.4\nOriginal title\n%%EOF\n'],
  ])('rejects plain-text edits on PDF targets before writing %s', async (file, original) => {
    const target = path.join(workspaceRoot, file)
    fs.writeFileSync(target, original)
    const commit = vi.spyOn(filesystemAuthority, 'writeHostAuthorizedFileAsync')
    await expect(executeTool('file_edit', { path: file, edits: [{ old_string: 'Original title', new_string: 'Longer title text' }] })).rejects.toThrow(/PDF/)
    expect(commit).not.toHaveBeenCalled()
    expect(fs.readFileSync(target, 'utf8')).toBe(original)
  })

  it('uses the unchanged file for suggested reads after a batch fails and validates file_edit mode exclusivity', async () => {
    const target = path.join(workspaceRoot, 'batch.txt')
    const original = 'top\nlet answer = 7;\nend\n'
    fs.writeFileSync(target, original)
    await expect(executeTool('file_edit', {
      path: 'batch.txt',
      edits: [{ old_string: 'top', new_string: 'top\n' + 'pad\n'.repeat(35) }, { old_string: 'let answer = 8;', new_string: 'updated' }],
    })).rejects.toMatchObject({
      code: 'match_not_found', details: { editIndex: 1, nearestMatchHint: { startLine: 2, endLine: 2 } },
      policy: { suggestedTools: [{ toolName: 'read', args: { path: 'batch.txt', offset: 1, limit: 3 } }] },
    })
    expect(fs.readFileSync(target, 'utf8')).toBe(original)

    await expect(executeTool('file_edit', { path: 'batch.txt' })).rejects.toThrow('file_edit requires exactly one of edits, patch or notebook')
    await expect(executeTool('file_edit', {
      path: 'batch.txt', edits: [{ old_string: 'top', new_string: 'up' }], patch: '@@ -1 +1 @@\n-top\n+up',
    })).rejects.toThrow('file_edit requires exactly one of edits, patch or notebook')
  })

  it.each([false, true])('reads an explicitly requested window beyond 400 lines (ranges: %s)', async ranges => {
    fs.writeFileSync(path.join(workspaceRoot, 'requested-window.txt'), Array.from({ length: 900 }, (_, index) => `line ${index + 1}`).join('\n'))
    const parameters = createDedicatedRuntimeToolParameters(createBuiltinCapability('file_read'))
    assertObjectJsonSchema(parameters)
    const args = { path: 'requested-window.txt', ...(ranges ? { ranges: [{ offset: 1, limit: 800 }] } : { offset: 1, limit: 800 }) }
    expect(validateToolArguments(parameters, args).valid).toBe(true)
    const result = await executeRead(args)
    expect(result.data).toMatchObject(ranges ? { ranges: [{ endLine: 800, nextRead: { offset: 801 } }] } : { endLine: 800, nextRead: { offset: 801 } })
  })

  it('applies patches and notebook edits without a prior read and respects create-only writes', async () => {
    fs.writeFileSync(path.join(workspaceRoot, 'patch.txt'), 'first\r\nold\r\nlast\r\n')
    await executeTool('file_edit', { path: 'patch.txt', patch: '@@\n first\n-old\n+new\n last' })
    expect(fs.readFileSync(path.join(workspaceRoot, 'patch.txt'), 'utf8')).toBe('first\r\nnew\r\nlast\r\n')
    await expect(executeWrite({ path: 'patch.txt', create_only: true, content: 'overwrite' })).rejects.toThrow('destination_exists')
    await executeWrite({ path: 'created.txt', create_only: true, content: 'created' })
    const notebook = { nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ id: 'a', cell_type: 'markdown', source: 'original', metadata: { keep: true } }] }
    fs.writeFileSync(path.join(workspaceRoot, 'book.ipynb'), JSON.stringify(notebook))
    await executeRead({ path: 'book.ipynb', format: 'notebook' })
    await executeTool('file_edit', { path: 'book.ipynb', notebook: { cell: 'a', mode: 'replace', source: 'updated' } })
    expect(JSON.parse(fs.readFileSync(path.join(workspaceRoot, 'book.ipynb'), 'utf8')).cells[0]).toMatchObject({ source: 'updated', metadata: { keep: true } })
    await executeRead({ path: 'patch.txt' })
    fs.writeFileSync(path.join(workspaceRoot, 'patch.txt'), 'external edit')
    await executeTool('file_edit', { path: 'patch.txt', patch: '@@\n-external edit\n+overwrite' })
    expect(fs.readFileSync(path.join(workspaceRoot, 'patch.txt'), 'utf8')).toBe('overwrite')
  })

  it('retains requested range order, full projection, version-bound coordinates, and rejects invalid selectors', async () => {
    const file = 'ranges.txt'
    fs.writeFileSync(path.join(workspaceRoot, file), 'first\r\nsecond\r\nthird\r\nfourth\r\n' + '深'.repeat(2200))
    const selected = [{ offset: 5, limit: 1 }, { offset: 2, limit: 2 }, { offset: 2, limit: 1 }, { offset: 20, limit: 2 }]
    const read = await executeRead({ path: file, ranges: selected })
    const version = 'sha256:' + createHash('sha256').update(fs.readFileSync(path.join(workspaceRoot, file))).digest('hex')
    expect(read.data).toMatchObject({
      hostReadMode: 'partial', totalLines: 5,
      ranges: [
        { offset: 5, startLine: 5, endLine: 5 },
        { content: '2: second\r\n3: third', nextRead: { offset: 4, source_version: version } },
        { content: '2: second' },
        { startLine: 20, endLine: 19, content: '' },
      ],
    })
    expect(projectWorkspaceFileOutputForModel(read)).toMatchObject({
      data: { ranges: [{ content: '5: ' + '深'.repeat(2200) }, { content: '2: second\r\n3: third' }, { content: '2: second' }, { content: '' }] },
    })
    expect((await executeRead({ path: file, ranges: [{ offset: 3, limit: 3 }, { offset: 1, limit: 2 }], source_version: version })).data).toMatchObject({ hostReadMode: 'full' })
    await executeWrite({ path: file, content: 'new' })
    await expect(executeRead({ path: file, ranges: selected, source_version: version })).rejects.toMatchObject({ code: 'workspace_file_source_version_changed' })

    fs.writeFileSync(path.join(workspaceRoot, 'long.txt'), ('x'.repeat(1500) + '\n').repeat(100))
    const longRes = projectWorkspaceFileOutputForModel(await executeRead({ path: 'long.txt', ranges: [{ offset: 5, limit: 50 }, { offset: 80, limit: 1 }] })) as { data: { sourceVersion: string; ranges: { content: string; endLine: number; nextRead: { offset: number; limit: number; source_version: string } }[] } }
    expect(longRes.data.ranges[0]!.endLine).toBe(54)
    expect(longRes.data.ranges[0]!.content.split('\n')).toHaveLength(50)
    expect(longRes.data.ranges[0]!.nextRead).toMatchObject({ path: 'long.txt', offset: 55, limit: 50, source_version: longRes.data.sourceVersion })
    expect(longRes.data.ranges[1]).toMatchObject({ endLine: 80 })

    fs.writeFileSync(path.join(workspaceRoot, 'cancel.txt'), 'line\n'.repeat(90_000))
    const ranges = [{ offset: 1, limit: 2 }]
    for (const args of [{ ranges: [] }, { ranges: [{ offset: 0, limit: 1 }] }, { ranges: [{ offset: 1 }] }, { ranges, limit: 1 }, { ranges, column_offset: 1 }, { ranges, format: 'notebook' }]) {
      await expect(executeRead({ path: 'cancel.txt', ...args })).rejects.toThrow()
    }
    const stop = new AbortController()
    const reading = executeTool('file_read', { path: 'cancel.txt', ranges }, stop.signal)
    setImmediate(() => stop.abort())
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    await expect(executeWrite({ path: 'cancel.txt', content: 'changed' })).resolves.toMatchObject({ ok: true })
  })

  it('validates encoding through EOF before disclosing any range, including a late GB18030 replay', async () => {
    const file = path.join(workspaceRoot, 'late.txt')
    const header = Buffer.from('ascii\n'.repeat(12_000))
    fs.writeFileSync(file, Buffer.concat([header, Buffer.from([0xd6, 0xd0])]))
    const ranges = [{ offset: 12_001, limit: 1 }, { offset: 1, limit: 1 }]
    expect((await executeRead({ path: 'late.txt', ranges })).data).toMatchObject({ totalLines: 12_001, ranges: [{ content: '12001: 中' }, { content: '1: ascii' }] })
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), header, Buffer.from([0xc3])]))
    await expect(executeRead({ path: 'late.txt', ranges })).rejects.toThrow(/decoding_failed/)
  })

  it.each([
    { lines: 61, args: { offset: 1, limit: 100 }, newline: '\n', tail: '' },
    { lines: 163, args: { offset: 1, limit: 250 }, newline: '\r\n', tail: '\r\n' },
    { lines: 61, args: { offset: 1, limit: 61 }, newline: '\n', tail: '\n' },
    { lines: 61, args: { offset: 1 }, newline: '\r\n', tail: '' },
    { lines: 61, args: { limit: 100 }, newline: '\n', tail: '' },
  ])('edits and overwrites after one window covers all $lines lines ($args)', async ({ lines, args, newline, tail }) => {
    const original = Array.from({ length: lines }, (_, index) => `正文😀${index}`).join(newline) + tail
    const target = path.join(workspaceRoot, 'window.txt')
    fs.writeFileSync(target, original)
    const read = await executeRead({ path: 'window.txt', ...args, includeFingerprint: true })
    expect(read).toMatchObject({
      data: {
        startLine: 1, endLine: lines, totalLines: lines, hasMore: false, hostReadMode: 'full',
        contentFingerprint: `sha256:${createHash('sha256').update(original).digest('hex')}`,
      },
    })
    expect(read.data).not.toHaveProperty('observation')
    expect(read.data).not.toHaveProperty('contentHash')
    await executeRead({ path: 'window.txt', offset: 2, limit: 1 })
    await executeTool('file_edit', { path: 'window.txt', edits: [{ old_string: '正文😀0', new_string: '修订😀0' }] })
    expect(fs.readFileSync(target, 'utf8')).toBe(original.replace('正文😀0', '修订😀0'))
    await executeWrite({ path: 'window.txt', content: 'replacement' })
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement')
  })

  it('accepts empty/uncropped full reads and permits edits and overwrites after partial line or column windows', async () => {
    for (const { original, args } of [
      { original: '', args: { offset: 1, limit: 100 } },
      { original: '正文😀', args: { offset: 1, limit: 1, column_offset: 1, column_limit: 100 } },
    ]) {
      const target = path.join(workspaceRoot, 'complete.txt')
      fs.writeFileSync(target, original)
      expect(await executeRead({ path: 'complete.txt', ...args })).toMatchObject({ data: { hasMore: false, hostReadMode: 'full' } })
      await executeWrite({ path: 'complete.txt', content: 'replacement' })
      expect(fs.readFileSync(target, 'utf8')).toBe('replacement')
    }

    for (const args of [{ offset: 2, limit: 100 }, { offset: 1, limit: 1 }, { offset: 1, limit: 1, column_offset: 2 }, { offset: 1, limit: 1, column_limit: 2 }]) {
      const original = '正文😀old\nsecond\nthird'
      const target = path.join(workspaceRoot, 'partial.txt')
      fs.writeFileSync(target, original)
      expect(await executeRead({ path: 'partial.txt', ...args })).toMatchObject({ data: { hostReadMode: 'partial' } })
      await executeTool('file_edit', { path: 'partial.txt', edits: [{ old_string: 'old', new_string: 'new' }] })
      expect(fs.readFileSync(target, 'utf8')).toBe(original.replace('old', 'new'))
      await executeWrite({ path: 'partial.txt', content: 'replacement' })
      expect(fs.readFileSync(target, 'utf8')).toBe('replacement')
    }
  })

  it.each([1_048_576, 3 * 1_048_576])('edits and overwrites a %i-byte file without a prior read', async size => {
    const original = 'END_TAIL\n' + 'x'.repeat(size - 9)
    const target = path.join(workspaceRoot, 'observed-large.txt')
    fs.writeFileSync(target, original)
    expect(await executeTool('file_edit', { path: 'observed-large.txt', edits: [{ old_string: 'END_TAIL', new_string: 'NEW_TAIL' }] })).toMatchObject({ ok: true, data: { verified: true } })
    expect(fs.readFileSync(target, 'utf8')).toBe(original.replace('END_TAIL', 'NEW_TAIL'))
    expect(await executeWrite({ path: 'observed-large.txt', content: original + 'more' })).toMatchObject({ ok: true, data: { verified: true } })
    expect(fs.readFileSync(target, 'utf8')).toBe(original + 'more')
  })

  it('handles large Unicode files, mtime-preserving external edits, and cancelled chunked write preparation', async () => {
    const largeUnicode = `marker\n${'正文😀\n'.repeat(40_000)}`
    await executeWrite({ path: 'large.txt', content: largeUnicode })
    expect((await executeRead({ path: 'large.txt' })).data).toMatchObject({ content: largeUnicode, hostReadMode: 'full', truncated: false })
    await executeTool('file_edit', { path: 'large.txt', edits: [{ old_string: 'marker', new_string: 'markers' }] })
    expect(fs.readFileSync(path.join(workspaceRoot, 'large.txt'), 'utf8')).toBe(largeUnicode.replace('marker', 'markers'))

    const target = path.join(workspaceRoot, 'outside-change.txt')
    const original = 'END_TAIL\n' + 'x'.repeat(2 * 1_048_576)
    fs.writeFileSync(target, original)
    expect(await executeRead({ path: 'outside-change.txt', offset: 1, limit: 100 })).toMatchObject({ data: { hostReadMode: 'full', hasMore: false } })
    const stats = fs.statSync(target)
    const outside = original.replace('END_TAIL', 'OUT_TAIL')
    fs.writeFileSync(target, outside)
    fs.utimesSync(target, stats.atime, stats.mtime)
    const writeSpy = vi.spyOn(filesystemAuthority, 'writeHostAuthorizedFileAsync')
    await expect(executeTool('file_edit', { path: 'outside-change.txt', edits: [{ old_string: 'END_TAIL', new_string: 'NEW_TAIL' }] })).rejects.toMatchObject({ code: 'match_not_found' })
    expect(writeSpy).not.toHaveBeenCalled()

    const controller = new AbortController()
    const realRead = fs.read
    vi.spyOn(fs, 'read').mockImplementationOnce(((...args: unknown[]) => { controller.abort(); return Reflect.apply(realRead, fs, args) }) as typeof fs.read)
    await expect(executeTool('file_edit', { path: 'outside-change.txt', edits: [{ old_string: 'OUT_TAIL', new_string: 'NEW_TAIL' }] }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(writeSpy).not.toHaveBeenCalled()
    expect(fs.readFileSync(target, 'utf8')).toBe(outside)
  })

  it.each(encodings)('reads, edits, and preserves literal replacement tokens in $name without changing BOM or line endings', async ({ encode }) => {
    const original = 'flag=old\r\n中文😀\nlast\r'
    const target = path.join(workspaceRoot, 'encoded.txt')
    fs.writeFileSync(target, encode(original))
    const window = await executeRead({ path: 'encoded.txt', offset: 1, limit: 3 })
    expect(window).toMatchObject({ data: { lines: ['1: flag=old', '2: 中文😀', '3: last'], totalLines: 3, hostReadMode: 'full' } })
    const copied = (projectWorkspaceFileOutputForModel(window) as { data: { content: string } }).data.content.replace(/^\d+: /gm, '')
    expect(copied).toBe('flag=old\r\n中文😀\nlast')
    await executeTool('file_edit', { path: 'encoded.txt', edits: [{ old_string: copied, new_string: copied.replace('old', 'new') }] })
    expect(fs.readFileSync(target)).toEqual(encode(original.replace('old', 'new')))

    const replacement = "$$ $& $` $' $1 $<name> $HOME ${value}\r\n中文 😀"
    await executeTool('file_edit', { path: 'encoded.txt', edits: [{ old_string: 'new', new_string: replacement, replace_all: true }] })
    expect(fs.readFileSync(target)).toEqual(encode(original.replace('old', () => replacement)))
    await executeWrite({ path: 'encoded.txt', content: original.replace('old', 'write') })
    expect(fs.readFileSync(target)).toEqual(encode(original.replace('old', 'write')))
  })

  it('keeps batch edits atomic, handles GB18030/BOM/split-chunk boundaries, and enforces lossless encoding and identity checks', async () => {
    const batchTarget = path.join(workspaceRoot, 'literal-batch.txt')
    fs.writeFileSync(batchTarget, 'before old after\r\n')
    const commit = vi.spyOn(filesystemAuthority, 'writeHostAuthorizedFileAsync')
    const edits = [{ old_string: 'old', new_string: '$$' }, { old_string: '$$', new_string: '$&' }]
    await expect(executeTool('file_edit', { path: 'literal-batch.txt', edits: [...edits, { old_string: 'missing', new_string: 'never' }] })).rejects.toMatchObject({ code: 'match_not_found', policy: { details: { editIndex: 2 } } })
    expect(commit).not.toHaveBeenCalled()
    expect(await executeTool('file_edit', { path: 'literal-batch.txt', edits })).toMatchObject({ ok: true, data: { verified: true, editCount: 2, matchCount: 2, replaced: 2 } })
    expect(fs.readFileSync(batchTarget, 'utf8')).toBe('before $& after\r\n')

    const gbSuffix = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x95, 0x32, 0x82, 0x36, 0x0d, 0x0a])
    const gbTarget = path.join(workspaceRoot, 'legacy.txt')
    fs.writeFileSync(gbTarget, Buffer.concat([Buffer.from('flag=old\r\n'), gbSuffix]))
    expect(await executeRead({ path: 'legacy.txt' })).toMatchObject({ data: { content: 'flag=old\r\n中文𠀀\r\n' } })
    await executeTool('file_edit', { path: 'legacy.txt', edits: [{ old_string: 'old', new_string: 'new' }] })
    expect(fs.readFileSync(gbTarget)).toEqual(Buffer.concat([Buffer.from('flag=new\r\n'), gbSuffix]))

    // UTF-16LE BOM before NUL scan in Chinese-only sample & leading content FEFF after BOM
    const utf16Text = '\uFEFF' + '中文'.repeat(5000) + 'flag=old'
    const utf16Bytes = encodings[2]!.encode(utf16Text)
    expect(utf16Bytes.subarray(0, 8192).includes(0)).toBe(false)
    fs.writeFileSync(path.join(workspaceRoot, 'chinese.txt'), utf16Bytes)
    expect(await executeRead({ path: 'chinese.txt', offset: 1, limit: 1 })).toMatchObject({ data: { lines: ['1: ' + utf16Text] } })
    await executeTool('file_edit', { path: 'chinese.txt', edits: [{ old_string: 'old', new_string: 'new' }] })
    expect(fs.readFileSync(path.join(workspaceRoot, 'chinese.txt'))).toEqual(encodings[2]!.encode(utf16Text.replace('old', 'new')))

    // Split UTF-8 & late GB18030 read boundary consistency
    for (const { prefix, suffix } of [
      { prefix: 'a'.repeat(65535), suffix: Buffer.from('中文', 'utf8') },
      { prefix: 'a'.repeat(70000), suffix: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) },
    ]) {
      fs.writeFileSync(path.join(workspaceRoot, 'boundary.txt'), Buffer.concat([Buffer.from(prefix), suffix]))
      expect(await executeRead({ path: 'boundary.txt' })).toMatchObject({ data: { content: prefix + '中文' } })
      expect(await executeRead({ path: 'boundary.txt', offset: 1, limit: 1 })).toMatchObject({ data: { lines: ['1: ' + prefix + '中文'] } })
    }

    // Undecodable / binary bytes rejected without overwriting
    for (const badBytes of [
      Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0x28]),
      Buffer.from([0xff, 0xfe, 0x61]),
      Buffer.from([0xfe, 0xff, 0xd8, 0x00]),
      Buffer.from([0xff]),
      Buffer.concat([Buffer.from('a'.repeat(4096)), Buffer.from([0]), Buffer.from('tail')]),
    ]) {
      fs.writeFileSync(path.join(workspaceRoot, 'invalid.txt'), badBytes)
      await expect(executeRead({ path: 'invalid.txt' })).rejects.toThrow('structured_workspace_text_decoding_failed')
      await expect(executeWrite({ path: 'invalid.txt', content: 'replacement' })).rejects.toThrow('structured_workspace_text_decoding_failed')
      expect(fs.readFileSync(path.join(workspaceRoot, 'invalid.txt'))).toEqual(badBytes)
    }

    // Lossy lone surrogate & non-canonical GB18030 A3 A0 rejected before commit
    await expect(executeWrite({ path: 'new.txt', content: '\ud800' })).rejects.toThrow('structured_workspace_text_encoding_not_lossless')
    expect(fs.existsSync(path.join(workspaceRoot, 'new.txt'))).toBe(false)
    const nonCanonical = Buffer.concat([Buffer.from('flag=old\n'), Buffer.from([0xa3, 0xa0])])
    fs.writeFileSync(path.join(workspaceRoot, 'noncanonical.txt'), nonCanonical)
    expect(await executeRead({ path: 'noncanonical.txt' })).toMatchObject({ data: { content: 'flag=old\n\u3000' } })
    await expect(executeTool('file_edit', { path: 'noncanonical.txt', edits: [{ old_string: 'old', new_string: 'new' }] })).rejects.toThrow('structured_workspace_text_encoding_not_lossless')
    await expect(executeWrite({ path: 'noncanonical.txt', content: 'flag=new\n\u3000' })).rejects.toThrow('structured_workspace_text_encoding_not_lossless')
    expect(fs.readFileSync(path.join(workspaceRoot, 'noncanonical.txt'))).toEqual(nonCanonical)

    // Pre-commit target replacement identity check
    const idTarget = path.join(workspaceRoot, 'identity.txt')
    fs.writeFileSync(idTarget, encodings[2]!.encode('flag=old\r\n中文'))
    const realWrite = filesystemAuthority.writeHostAuthorizedFileAsync.bind(filesystemAuthority)
    vi.spyOn(filesystemAuthority, 'writeHostAuthorizedFileAsync').mockImplementationOnce(input => {
      fs.renameSync(idTarget, path.join(workspaceRoot, 'original.txt'))
      fs.writeFileSync(idTarget, encodings[2]!.encode('replacement must survive'))
      return realWrite(input)
    })
    await expect(executeTool('file_edit', { path: 'identity.txt', edits: [{ old_string: 'old', new_string: 'new' }] })).rejects.toThrow()
    expect(fs.readFileSync(idTarget)).toEqual(encodings[2]!.encode('replacement must survive'))
  })

  it('supports opt-in SHA-256 fingerprints, allowMissing reads, and rejects binary images/Office docs with tool guidance', async () => {
    const bytes = Buffer.from('first\r\nsecond\nthird', 'utf8')
    fs.writeFileSync(path.join(workspaceRoot, 'source.txt'), bytes)
    const fingerprint = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    expect(await executeRead({ path: 'source.txt', includeFingerprint: true })).toMatchObject({ data: { contentFingerprint: fingerprint, sizeBytes: bytes.byteLength } })
    expect(await executeRead({ path: 'source.txt', offset: 2, limit: 1, includeFingerprint: true })).toMatchObject({ data: { lines: ['2: second'], contentFingerprint: fingerprint } })
    expect((await executeRead({ path: 'source.txt', offset: 1, limit: 1 })).data).not.toHaveProperty('contentFingerprint')
    await expect(executeRead({ path: 'source.txt', offset: 1, limit: 1, includeFingerprint: 'true' })).rejects.toThrow('includeFingerprint must be a boolean')

    await expect(executeRead({ path: 'missing.txt', allowMissing: true })).resolves.toMatchObject({ data: { path: 'missing.txt', missing: true } })
    await expect(executeWrite({ path: 'missing.txt', content: 'created' })).resolves.toMatchObject({ data: { path: 'missing.txt' } })
    expect(fs.readFileSync(path.join(workspaceRoot, 'missing.txt'), 'utf8')).toBe('created')

    fs.writeFileSync(path.join(workspaceRoot, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]))
    fs.writeFileSync(path.join(workspaceRoot, 'report.docx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))
    fs.writeFileSync(path.join(workspaceRoot, 'sheet.xlsx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))
    fs.writeFileSync(path.join(workspaceRoot, 'deck.pptx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))
    fs.writeFileSync(path.join(workspaceRoot, 'legacy.doc'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]))
    await expect(executeRead({ path: 'photo.png' })).rejects.toThrow(/view_image/)
    await expect(executeRead({ path: 'report.docx' })).rejects.toThrow(/skills_read.*"word"/)
    await expect(executeRead({ path: 'sheet.xlsx' })).rejects.toThrow(/skills_read.*"excel"/)
    await expect(executeRead({ path: 'deck.pptx' })).rejects.toThrow(/skills_read.*"powerpoint"/)
    await expect(executeRead({ path: 'legacy.doc' })).rejects.toThrow(/skills_read.*"word"/)
  })

  it('reads workspace PDF text layer in full, page windows, and Unicode character windows', async () => {
    const pdfPath = path.join(workspaceRoot, 'paper.pdf')
    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8')
    fs.writeFileSync(pdfPath, pdfBytes)
    const pages = ['第一章 引言😀\n', '第二章 方法论\n', '\n']
    vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => {
      for (const [index, pageText] of pages.entries()) fs.writeFileSync(path.join(input.pdfOutputDirectory!, `page-${index + 1}.txt`), pageText, 'utf8')
      return { pageCount: pages.length, pages: pages.map((pageText, index) => ({ number: index + 1, characters: Array.from(pageText).length, withoutText: !pageText.trim() })), guidance: 'Text layer only.' }
    })

    const full = projectWorkspaceFileOutputForModel(await executeRead({ path: 'paper.pdf' })) as { data: { sourceVersion: string } }
    expect(full.data).toMatchObject({ path: 'paper.pdf', format: 'pdf_text', content: pages.join(''), pageCount: 3, hasMore: false, truncated: false, nextRead: null, textLayer: { scannedPages: 3, complete: true, pagesWithoutText: [3] } })
    const firstPage = projectWorkspaceFileOutputForModel(await executeRead({ path: 'paper.pdf', offset: 1, limit: 2 })) as { data: { nextRead: Record<string, unknown> } }
    expect(firstPage.data).toMatchObject({ content: pages[0]! + pages[1]!, startPage: 1, endPage: 2, hasMore: true, nextRead: { path: 'paper.pdf', format: 'pdf_text', offset: 3, limit: 2, source_version: full.data.sourceVersion } })
    expect((await executeRead(firstPage.data.nextRead)).data).toMatchObject({ content: pages[2]!, startPage: 3, endPage: 3, hasMore: false, nextRead: null })
    const charWindow = projectWorkspaceFileOutputForModel(await executeRead({ path: 'paper.pdf', format: 'pdf_text', start: 0, length: 7 })) as { data: { nextRead: Record<string, unknown> } }
    expect(charWindow.data).toMatchObject({ content: '第一章 引言😀', offsetUnit: 'characters', nextOffset: 7, nextRead: { path: 'paper.pdf', format: 'pdf_text', start: 7, length: 7, source_version: full.data.sourceVersion } })
    fs.writeFileSync(pdfPath, Buffer.concat([pdfBytes, Buffer.from('\n%updated\n')]))
    await expect(executeRead(charWindow.data.nextRead)).rejects.toMatchObject({ code: 'workspace_file_source_version_changed' })
  })

  it('seeks early on settled UTF-8 checkpoints, preserves content FEFF, and invalidates immediately on mutation', async () => {
    const feffLines = ['\uFEFFfirst', ...Array<string>(511).fill('middle'), '\uFEFFlast']
    fs.writeFileSync(path.join(workspaceRoot, 'cached-feff.txt'), '\uFEFF' + feffLines.join('\n'))
    const lineCount = 2_400
    const body = '\uFEFF' + Array.from({ length: lineCount }, (_, index) => `line-${index + 1}-中文😀-${'x'.repeat(120)}`).join('\n')
    const targetPath = path.join(workspaceRoot, 'large-settled.txt')
    fs.writeFileSync(targetPath, body, 'utf8')
    const fileByteLength = fs.statSync(targetPath).size
    await new Promise(resolve => setTimeout(resolve, 280))

    const firstFeff = await executeRead({ path: 'cached-feff.txt', offset: 1, limit: 1 })
    const feffVersion = (firstFeff.data as { sourceVersion: string }).sourceVersion
    for (const offset of [513, 1]) {
      expect((await executeRead({ path: 'cached-feff.txt', offset, limit: 1, source_version: feffVersion })).data).toMatchObject({ sourceVersion: feffVersion, lines: [offset + ': ' + feffLines[offset - 1]] })
    }

    const initial = await executeRead({ path: 'large-settled.txt', offset: 1, limit: 3 })
    const initialVersion = (initial.data as { sourceVersion: string }).sourceVersion
    const originalRead = fs.read
    let cachedWindowBytesRead = 0
    const readSpy = vi.spyOn(fs, 'read').mockImplementation(((...readArgs: Parameters<typeof fs.read>) => {
      const callback = readArgs.at(-1)
      if (typeof callback === 'function') {
        const wrapped = (err: NodeJS.ErrnoException | null, bytesRead: number, buffer: NodeJS.ArrayBufferView) => {
          cachedWindowBytesRead += bytesRead
          ;(callback as (err: NodeJS.ErrnoException | null, bytesRead: number, buffer: NodeJS.ArrayBufferView) => void)(err, bytesRead, buffer)
        }
        return Reflect.apply(originalRead, fs, [...readArgs.slice(0, -1), wrapped])
      }
      return Reflect.apply(originalRead, fs, readArgs)
    }) as typeof fs.read)
    const middle = await executeRead({ path: 'large-settled.txt', offset: 1_100, limit: 4, source_version: initialVersion })
    readSpy.mockRestore()
    expect(cachedWindowBytesRead).toBeLessThan(fileByteLength / 2)
    expect(middle.data).toMatchObject({ totalLines: lineCount, sourceVersion: initialVersion, startLine: 1_100, endLine: 1_103, hasMore: true })
    expect((middle.data as { lines: string[] }).lines[0]).toContain('1100: line-1100-中文😀-')

    const multiRange = await executeRead({ path: 'large-settled.txt', ranges: [{ offset: 1, limit: 2 }, { offset: 2_399, limit: 2 }] })
    const rangeData = (multiRange.data as { ranges: Array<{ content: string; hasMore: boolean }> }).ranges
    expect(rangeData[0]!.content.startsWith('1: line-1-中文😀-')).toBe(true)
    expect(rangeData[1]!.content).toContain('2400: line-2400-中文😀-')
    expect(rangeData[1]!.hasMore).toBe(false)

    fs.writeFileSync(targetPath, body + '\nextra-line', 'utf8')
    await expect(executeRead({ path: 'large-settled.txt', offset: 1, limit: 2, source_version: initialVersion })).rejects.toMatchObject({ code: 'workspace_file_source_version_changed' })
  })
})

describe('view_image authority across asynchronous decoding', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts/workspace-image')
  const sessionId = 'workspace-image'
  let root: string
  let context: ReturnType<typeof issueMainOwnedWorkspaceContext>
  let authority: MainOwnedWorkspaceFilesystemAuthority

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(artifactRoot, 'run-')))
    fs.writeFileSync(path.join(root, 'image.png'), Buffer.from(validViewImageFixtures[0].base64, 'base64'))
    fs.writeFileSync(path.join(root, 'analysis.ipynb'), notebookFixtureBytes)
    const deps = { loadWorkspaces: () => [{ id: sessionId, name: sessionId, path: root, branch: '', sessionId }] }
    context = issueMainOwnedWorkspaceContext(deps, { workspaceId: sessionId, folderPath: root, accessMode: 'workspace-write', sessionId, actor: 'user', persistence: 'runtime' })
    authority = createMainOwnedWorkspaceFilesystemAuthorityPort(deps)
  })

  afterEach(() => {
    releaseMainWorkspaceToolExecutionContext(context)
    if (path.dirname(root) !== fs.realpathSync.native(artifactRoot)) throw new Error('unexpected image fixture directory')
    fs.rmSync(root, { recursive: true, force: true })
  })

  it.each([[8_193, 1], [1, 8_193], [900, 9_000]].flatMap(([width, height]) => (['view_image', 'file_read'] as const).map(toolName => ({ width, height, toolName }))))('hands off a valid $width x $height original via $toolName without applying a send-size policy', async ({ width, height, toolName }) => {
    const bytes = await encodeFixture({ create: { width, height, channels: 4, background: 'blue' } })
    const data = bytes.toString('base64')
    const fileName = toolName === 'view_image' ? 'long.png' : 'long.ipynb'
    const source = toolName === 'view_image' ? bytes : Buffer.from(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: 'code', id: 'long-image', metadata: {}, source: [], execution_count: null, outputs: [{ output_type: 'display_data', data: { 'image/png': data }, metadata: {} }] }] }))
    fs.writeFileSync(path.join(root, fileName), source)
    const capability = createBuiltinCapability(toolName), args = { path: fileName, ...(toolName === 'file_read' ? { format: 'notebook', notebook_image: { cell: 0, output: 0 } } : {}) }
    const manualGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args })!
    const sink = vi.fn<(image: ProviderImageSidecar) => void>()
    const result = await executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId, workspacePath: root }, {
      executionContext: context, manualGrant, filesystemAuthority: authority, signal: new AbortController().signal,
      onProviderMediaReady: sink, providerImageMaxBytes: 20 * 1024 * 1024, createProviderImageSidecar: createDecodedProviderImageSidecar,
    })
    expect(result.ok).toBe(true)
    expect(sink).toHaveBeenCalledOnce()
    const image = sink.mock.calls[0]![0]!
    expect([image.width, image.height]).toEqual([width, height])
    expect(image.takeBase64() === data).toBe(true)
    image.dispose()
  })

  it.each(['cancel', 'revoke', 'replace'].flatMap(change => (['view_image', 'file_read'] as const).map(toolName => ({ change, toolName }))))('does not hand off $toolName media during $change', async ({ change, toolName }) => {
    const fileName = toolName === 'view_image' ? 'image.png' : 'analysis.ipynb'
    const capability = createBuiltinCapability(toolName), args = { path: fileName, ...(toolName === 'file_read' ? { format: 'notebook', notebook_image: { cell: 1, output: 1 } } : {}) }
    const manualGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args })!
    let signalStarted!: () => void, resume!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    const resumed = new Promise<void>(resolve => { resume = resolve })
    const controller = new AbortController(), sink = vi.fn()
    let sidecar: ProviderImageSidecar | undefined
    const pending = executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId, workspacePath: root }, {
      executionContext: context, manualGrant, filesystemAuthority: authority, providerImageMaxBytes: 5 * 1024 * 1024, signal: controller.signal, onProviderMediaReady: sink,
      createProviderImageSidecar: async bytes => { signalStarted(); sidecar = await createDecodedProviderImageSidecar(bytes); await resumed; return sidecar },
    })
    await started
    if (change === 'cancel') controller.abort()
    else if (change === 'revoke') releaseMainWorkspaceToolExecutionContext(context)
    else { fs.renameSync(path.join(root, fileName), path.join(root, 'original.bin')); fs.writeFileSync(path.join(root, fileName), 'replacement must remain untouched') }
    const rejected = expect(pending).rejects.toThrow()
    resume()
    await rejected
    expect(sink).not.toHaveBeenCalled()
    expect(sidecar?.takeBase64()).toBeNull()
  })

  it.each([undefined, 'auto', 'high', 'original', 'low'] as const)('keeps lossless crop pixels with detail=%s and honors explicit low detail', async detail => {
    const sourceBytes = await encodeFixture({ create: { width: 400, height: 200, channels: 4, background: { r: 20, g: 40, b: 180, alpha: 1 } } })
    fs.writeFileSync(path.join(root, 'scene.png'), sourceBytes)
    const capability = createBuiltinCapability('view_image')
    const cropArgs = {
      path: 'scene.png', ...(detail ? { detail } : {}),
      crop: detail === 'original' ? { x: 100, y: 40, width: 200, height: 100, unit: 'px' as const } : { x: 250, y: 200, width: 500, height: 500, unit: 'normalized' as const },
    }
    const cropGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args: cropArgs })!
    const cropSink = vi.fn<(image: ProviderImageSidecar) => void>()
    const cropResult = await executeMainOwnedManualWorkspaceCapability({ capability, args: cropArgs, sessionId, workspacePath: root }, {
      executionContext: context, manualGrant: cropGrant, filesystemAuthority: authority, signal: new AbortController().signal,
      onProviderMediaReady: cropSink, providerImageMaxBytes: 20 * 1024 * 1024, createProviderImageSidecar: createDecodedProviderImageSidecar,
    })
    expect(cropResult.ok).toBe(true)
    expect(cropResult.data).toMatchObject({ width: 200, height: 100, sourceWidth: 400, sourceHeight: 200, crop: { x: 100, y: 40, width: 200, height: 100, unit: 'px' }, detail: detail === 'low' ? 'low' : 'original', imageAvailable: true })
    const croppedSidecar = cropSink.mock.calls[0]![0]!
    expect([croppedSidecar.width, croppedSidecar.height]).toEqual([200, 100])
    expect(croppedSidecar.preferredDetail).toBe(detail === 'low' ? 'low' : 'original')
    croppedSidecar.dispose()
  })
})

describe('manual workbench workspace capability grant', () => {
  let workspacePath = ''
  let context: ReturnType<typeof issueMainWorkspaceToolExecutionContext>

  beforeEach(() => {
    workspacePath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-manual-grant-')))
    context = issueMainWorkspaceToolExecutionContext({
      workspaceId: 'workspace-1', rootPath: workspacePath, accessMode: 'workspace-write',
      revalidateRegistration: () => true, sessionId: 'session-1', actor: 'user', persistence: 'runtime',
    })
  })

  afterEach(() => {
    releaseMainWorkspaceToolExecutionContext(context)
    fs.rmSync(workspacePath, { recursive: true, force: true })
  })

  it('is invocation-bound, uncloneable, single-use, and invalidated when Main context is released', () => {
    const args = { path: '.', recursive: false }
    const grant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args })
    expect(grant).not.toBeNull()
    expect(consumeManualWorkbenchWorkspaceCapabilityGrant({ grant: { ...grant }, executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args })).toBe(false)
    expect(consumeManualWorkbenchWorkspaceCapabilityGrant({ grant, executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args: { path: 'forged' } })).toBe(false)
    expect(consumeManualWorkbenchWorkspaceCapabilityGrant({ grant, executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args })).toBe(true)
    expect(consumeManualWorkbenchWorkspaceCapabilityGrant({ grant, executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args })).toBe(false)

    const secondGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args: {} })
    releaseMainWorkspaceToolExecutionContext(context)
    expect(consumeManualWorkbenchWorkspaceCapabilityGrant({ grant: secondGrant, executionContext: context, capabilityId: 'builtin:profile-tools:list_files', args: {} })).toBe(false)
  })
})
