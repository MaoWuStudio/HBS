// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { encode } from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as storage from '../../persistence/app-storage-paths'
import { decodeWorkspaceText } from '../../workspace/files/workspace-text-codec'
import {
  cleanupAbandonedGrepInputs,
  createStructuredSearchInputDirectory,
  finishGrepInputDirectoryCleanup,
  retireStructuredSearchInputDirectory,
} from './structured-search-input-directory'
import { writeStructuredSearchSnapshot } from './structured-search-snapshot'
import { runBoundedStructuredSearchProcess } from './structured-workspace-search'
import * as windowsCleanup from './windows-grep-input-cleanup'
import { GitignoreRuleStack, collectExplicitGitignoreTargets, shouldSkipGitignoreCandidate } from './workspace-gitignore'
import {
  createGlobDescendantMatcher,
  globExplicitlyTargetsIgnoredPath,
  globPatternToRegExp,
  normalizeGlobPath,
  shouldSkipDefaultGlobPath,
} from './workspace-glob-pattern'
import { GrepContentCapture, selectGrepContentRows } from './workspace-grep-content'
import { createRipgrepBufferPrefilter } from './workspace-grep-prefilter'
import { EncryptedGrepSpool } from './workspace-grep-spool'
import { StructuredSearchInputs } from './workspace-grep-temporary-files'

describe('workspace gitignore, glob pattern, and ripgrep prefilter rules', () => {
  const root = path.resolve('/workspace/project')

  it('distinguishes anchored, mid-slash, directory-only, negated, and explicit gitignore targets', () => {
    const stack = new GitignoreRuleStack().extend(root, [
      '# comment', '/runtime/', 'dist/', 'dist/**', 'native/runtime-command-broker/target/',
      'docs/*audit*.md', 'docs/walkthrough.md', '!docs/keep-audit.md',
      '\\#literal-hash.txt', '\\!literal-bang.txt', 'trailing\\ ',
    ].join('\n'))

    expect(stack.evaluateDirect(path.join(root, 'runtime'), 'directory')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, 'runtime'), 'file')).toBe(false)
    expect(stack.evaluateDirect(path.join(root, 'shared/runtime'), 'directory')).toBe(false)
    expect(stack.evaluateDirect(path.join(root, 'packages/app/dist'), 'directory')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, 'packages/app/dist'), 'file')).toBe(false)
    expect(stack.evaluateDirect(path.join(root, 'native/runtime-command-broker/target'), 'directory')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, 'other/target'), 'directory')).toBe(false)
    expect(stack.evaluateDirect(path.join(root, 'docs/security-audit-2026.md'), 'file')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, 'docs/keep-audit.md'), 'file')).toBe(false)
    expect(stack.evaluateDirect(path.join(root, '#literal-hash.txt'), 'file')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, '!literal-bang.txt'), 'file')).toBe(true)
    expect(stack.evaluateDirect(path.join(root, 'trailing '), 'file')).toBe(true)

    const distTargets = collectExplicitGitignoreTargets(root, root, 'dist/**')
    expect(shouldSkipGitignoreCandidate({ stack, ceilingPath: root, candidateAbsolutePath: path.join(root, 'dist'), candidateKind: 'directory', explicitTargets: distTargets })).toBe(false)
    expect(shouldSkipGitignoreCandidate({ stack, ceilingPath: root, candidateAbsolutePath: path.join(root, 'dist/bundle.js'), candidateKind: 'file', explicitTargets: distTargets })).toBe(false)

    const docsWildcard = collectExplicitGitignoreTargets(root, root, 'docs/*.md')
    expect(shouldSkipGitignoreCandidate({ stack, ceilingPath: root, candidateAbsolutePath: path.join(root, 'docs/walkthrough.md'), candidateKind: 'file', explicitTargets: docsWildcard })).toBe(true)

    const exactDoc = collectExplicitGitignoreTargets(root, root, 'docs/walkthrough.md')
    expect(shouldSkipGitignoreCandidate({ stack, ceilingPath: root, candidateAbsolutePath: path.join(root, 'docs/walkthrough.md'), candidateKind: 'file', explicitTargets: exactDoc })).toBe(false)

    const nativeTargets = collectExplicitGitignoreTargets(root, path.join(root, 'native'))
    expect(shouldSkipGitignoreCandidate({ stack, ceilingPath: root, candidateAbsolutePath: path.join(root, 'native/runtime-command-broker/target'), candidateKind: 'directory', explicitTargets: nativeTargets })).toBe(true)
  })

  it('normalizes glob paths, matches character classes/wildcards/braces, prunes impossible descendants, and enforces default ignores', () => {
    expect(normalizeGlobPath('src\\nested\\file.ts')).toBe('src/nested/file.ts')
    expect(normalizeGlobPath('./src/file.ts')).toBe('src/file.ts')
    expect(normalizeGlobPath('././src/file.ts')).toBe('./src/file.ts')
    expect(normalizeGlobPath('../src/file.ts')).toBe('../src/file.ts')
    expect(normalizeGlobPath('')).toBe('')

    for (const [pattern, matches, misses] of [
      ['page-00[123].png', ['page-001.png', 'page-003.png'], ['page-004.png', 'page-00[123].png']],
      ['part-[a-c].txt', ['part-A.txt', 'part-c.txt'], ['part-d.txt']],
      ['part-[!0-9].txt', ['part-a.txt'], ['part-1.txt', 'part-/.txt']],
      ['part-[^0-9].txt', ['part-a.txt'], ['part-1.txt', 'part-/.txt']],
      ['file[[]1[]].txt', ['file[1].txt'], ['file1.txt']],
      ['{[a,b],x}.txt', ['a.txt', ',.txt', 'b.txt', 'x.txt'], ['ab.txt']],
      ['file[abc.txt', ['file[abc.txt'], ['filea.txt']],
      ['file[z-a].txt', ['file[z-a].txt'], ['filez.txt']],
      ['  ./SRC/*.TS  ', ['src/file.ts'], ['src/nested/file.ts']],
      ['**/*.ts', ['file.ts', 'src/nested/file.ts'], ['file.ts.bak']],
      ['file?.ts', ['file1.ts'], ['file/.ts']],
      ['src/{file.ts', ['src/{file.ts'], ['src/file.ts']],
      ['   ', [''], ['a']],
    ] as const) {
      const matcher = globPatternToRegExp(pattern)
      for (const name of matches) expect(matcher.test(name), `${pattern} should match ${name}`).toBe(true)
      for (const name of misses) expect(matcher.test(name), `${pattern} should miss ${name}`).toBe(false)
    }

    for (const [pattern, directory, expected] of [
      ['*', 'large', false], ['*.docx', 'large', false],
      ['src/*.ts', 'src', true], ['src/*.ts', 'other', false], ['src/*.ts', 'src/nested', false],
      ['{src*,tests}/*.ts', 'src-extra', true], ['{src*,tests}/*.ts', 'src-extra/nested', false],
      ['{src?,tests}/*.ts', 'src1', true], ['{src?,tests}/*.ts', 'src12', false],
      ['{pages-[12],other}/page-00[123].png', 'pages-2', true],
      ['folder[[]1]/page-001.png', 'folder[1]', true],
      ['{AGENTS.md,apps/*/package.json,docs/product/{reading,agent-chat}.md}', 'apps/reader', true],
      ['{AGENTS.md,apps/*/package.json,docs/product/{reading,agent-chat}.md}', 'apps/reader/src', false],
      ['{apps,packages}/**/{*Agent*,*session*}', 'apps/reader/src', true],
      ['{apps,packages}/**/{*Agent*,*session*}', 'scripts', false],
    ] as const) {
      expect(createGlobDescendantMatcher(pattern)(directory), `${pattern} @ ${directory}`).toBe(expected)
    }

    for (const [pattern, file] of [
      ['**/{*.ts,*.tsx}', 'src/nested/view.tsx'],
      ['{src/**/*.ts,tests/**/*.ts}', 'tests/nested/main.test.ts'],
      ['.\\{SRC*,TESTS}\\**\\*.TS', 'src/nested/main.ts'],
      ['src/{file[[]1]*.ts,other.ts}', 'src/file[1]-copy.ts'],
      ['src/{ spaced*.ts,other.ts}', 'src/ spaced file.ts'],
      ['src/{./*.ts,other.ts}', 'src/./file.ts'],
    ] as const) {
      expect(globPatternToRegExp(pattern).test(file)).toBe(true)
      const mayMatch = createGlobDescendantMatcher(pattern)
      const segments = file.split('/')
      for (let end = 1; end < segments.length; end += 1) expect(mayMatch(segments.slice(0, end).join('/'))).toBe(true)
    }

    expect(globExplicitlyTargetsIgnoredPath('.git', '**/*')).toBe(true)
    expect(globExplicitlyTargetsIgnoredPath('.hongbaoshu/memory', '')).toBe(true)
    expect(globExplicitlyTargetsIgnoredPath('NODE_MODULES/pkg', '**/*')).toBe(true)
    expect(globExplicitlyTargetsIgnoredPath('src', '../node_modules/pkg/**')).toBe(true)
    expect(globExplicitlyTargetsIgnoredPath('src', 'nested/node_modules')).toBe(false)
    expect(globExplicitlyTargetsIgnoredPath('.', '.hongbaoshu-worktrees/**')).toBe(false)
    expect(shouldSkipDefaultGlobPath('project/.git/config', false)).toBe(true)
    expect(shouldSkipDefaultGlobPath('.hongbaoshu/runtime/codex/cache.json', false)).toBe(true)
    expect(shouldSkipDefaultGlobPath('project\\NODE_MODULES\\pkg', false)).toBe(true)
    expect(shouldSkipDefaultGlobPath('project/.gitignore', false)).toBe(false)
    expect(shouldSkipDefaultGlobPath('.hongbaoshu-worktrees/task-1/index.ts', false)).toBe(false)
    expect(shouldSkipDefaultGlobPath('.hongbaoshu/memory/MEMORY.md', true)).toBe(false)
  })

  it('soundly prefilters alternation, inline (?i), Unicode case folding, quantifiers, and bails out on unconstrained patterns', () => {
    const exact = createRipgrepBufferPrefilter('gemini-2\\.5-pro|google-vertex', false)!
    expect(exact(Buffer.from('model: gemini-2.5-pro'))).toBe(true)
    expect(exact(Buffer.from('provider: google-vertex'))).toBe(true)
    expect(exact(Buffer.from('gemini-2X5-pro'))).toBe(false)

    const folded = createRipgrepBufferPrefilter('(?i)vertex|浏览器控制|插件', false)!
    expect(folded(Buffer.from('Google VERTEX endpoint'))).toBe(true)
    expect(folded(Buffer.from('开启浏览器控制工具'))).toBe(true)
    expect(folded(Buffer.from('unrelated'))).toBe(false)

    const unicodeFold = createRipgrepBufferPrefilter('kelvin|socket', true)!
    expect(unicodeFold(Buffer.from('unit \u212Aelvin'))).toBe(true)
    expect(unicodeFold(Buffer.from('web\u017Focket'))).toBe(true)

    const quant = createRipgrepBufferPrefilter('(alpha|beta).+gamma', false)!
    expect(quant(Buffer.from('beta---gamma'))).toBe(true)
    expect(quant(Buffer.from('beta only'))).toBe(false)
    expect(createRipgrepBufferPrefilter('abc?', false)!(Buffer.from('ab'))).toBe(true)
    expect(createRipgrepBufferPrefilter('ab+c', false)!(Buffer.from('abbbc'))).toBe(true)

    for (const bail of ['vertex|.*', 'vertex|a', '(?x)hello world', '\\Qliteral\\E', '(', '[unclosed']) {
      expect(createRipgrepBufferPrefilter(bail, false)).toBeNull()
    }
  })
})

describe('structured search process result windows', () => {
  const run = (source: string, countMode: 'rg-json-matches' | 'nul-paths' | 'lines', maxResults: number) =>
    runBoundedStructuredSearchProcess({ executablePath: process.execPath, argv: ['-e', source], cwd: process.cwd(), countMode, maxResults })

  afterEach(() => vi.useRealTimers())

  it('delivers streaming records, preserves final unterminated records, and propagates parser failures', async () => {
    const input = { executablePath: process.execPath, argv: ['-e', 'process.stdout.write("one\\ntwo\\nthree\\n")'], cwd: process.cwd(), maxResults: 1 }
    const consumed: string[] = []
    expect(await runBoundedStructuredSearchProcess({ ...input, consumeRecord: line => { consumed.push(line); return line === 'two' } }))
      .toEqual({ output: '', limited: true, truncationReason: 'result-limit' })
    expect(consumed).toEqual(['one', 'two'])
    await expect(runBoundedStructuredSearchProcess({ ...input, consumeRecord: () => { throw new Error('bad record') } })).rejects.toThrow('bad record')

    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    const records: string[] = []
    const finished = runBoundedStructuredSearchProcess({
      executablePath: process.execPath, argv: ['-e', 'process.stdout.write("a\\nb\\nc")'], cwd: process.cwd(), maxResults: 10,
      async consumeRecord(record) {
        records.push(record)
        if (record === 'a') { enter(); await gate }
        if (record === 'c') throw new Error('final record failed')
        return false
      },
    })
    try { await entered; expect(records).toEqual(['a']) } finally { release() }
    await expect(finished).rejects.toThrow('final record failed')
    expect(records).toEqual(['a', 'b', 'c'])
  })

  it('honors absent default deadline, explicit timeout, long non-overflow timeout, and user cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const slow = run('setTimeout(() => process.stdout.write("observed\\n"), 100)', 'lines', 10)
    await vi.advanceTimersByTimeAsync(30_001)
    expect(await slow).toEqual({ output: 'observed\n', limited: false })

    const hanging = { executablePath: process.execPath, argv: ['-e', 'setInterval(() => {}, 1000)'], cwd: process.cwd(), maxResults: 10 }
    const timed = runBoundedStructuredSearchProcess({ ...hanging, timeoutMs: 50 })
    await vi.advanceTimersByTimeAsync(51)
    expect(await timed).toMatchObject({ limited: true, truncationReason: 'timeout' })

    const controller = new AbortController()
    const cancelled = runBoundedStructuredSearchProcess({ ...hanging, signal: controller.signal })
    const assertion = expect(cancelled).rejects.toMatchObject({ code: 'ABORT_ERR' })
    controller.abort()
    await assertion

    vi.useRealTimers()
    expect(await runBoundedStructuredSearchProcess({
      executablePath: process.execPath, argv: ['-e', 'setTimeout(() => process.stdout.write("observed\\n"), 50)'],
      cwd: process.cwd(), maxResults: 10, timeoutMs: 3_000_000_000,
    })).toEqual({ output: 'observed\n', limited: false })
  })

  it('handles rg-json match limits, NUL-delimited filenames with newlines, and genuine process errors', async () => {
    const records = ['begin', 'match', 'context', 'match', 'context', 'match'].map(type => JSON.stringify({ type }))
    expect(await run(`process.stdout.write(${JSON.stringify(records.join('\n') + '\n')})`, 'rg-json-matches', 1))
      .toEqual({ output: records.slice(0, 4).join('\n') + '\n', limited: true, truncationReason: 'result-limit' })

    const names = ['line\nbreak-中文.txt', 'second-😀.txt', 'not-needed.txt']
    expect(await run(`process.stdout.write(${JSON.stringify(names.join('\0') + '\0')})`, 'nul-paths', 1))
      .toEqual({ output: names.slice(0, 2).join('\0') + '\0', limited: true, truncationReason: 'result-limit' })
    expect(await run(`process.stdout.write(${JSON.stringify(names.slice(0, 2).join('\0') + '\0')})`, 'nul-paths', 2))
      .toEqual({ output: names.slice(0, 2).join('\0') + '\0', limited: false })

    await expect(run('process.stdout.write("observed\\n"); process.stderr.write("genuine search failure"); process.exitCode = 2', 'lines', 10))
      .rejects.toMatchObject({ status: 2, stderr: 'genuine search failure' })
  })
})

describe('structured search snapshot encoding and prefiltering', () => {
  const parent = path.resolve('.tmp/test-artifacts/structured-search-snapshot')
  let root: string
  let inputs: StructuredSearchInputs

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'run-'))
    inputs = new StructuredSearchInputs(root)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await inputs.clear()
    if (path.dirname(root) !== parent) throw new Error('Unexpected snapshot fixture path')
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('releases both inputs on late transcode failure and preserves existing files on EEXIST', async () => {
    const source = path.join(root, 'source')
    const bytes = Buffer.concat([Buffer.alloc(145_000, 0x61), encode('中文', 'gb18030')])
    fs.writeFileSync(source, bytes)
    const fd = fs.openSync(source, 'r')
    const create = inputs.create.bind(inputs)
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    const spy = vi.spyOn(inputs, 'create').mockImplementation(async name => {
      const handle = await create(name)
      if (name.endsWith('.utf8')) vi.spyOn(handle, 'write').mockRejectedValueOnce(failure)
      return handle
    })
    try {
      await expect(writeStructuredSearchSnapshot({ descriptor: fd, inputs, name: 'snapshot' })).rejects.toBe(failure)
      expect(fs.readdirSync(root)).toEqual(['source'])
      expect(fs.readFileSync(source)).toEqual(bytes)
    } finally {
      spy.mockRestore()
      fs.closeSync(fd)
    }

    fs.writeFileSync(path.join(root, 'snapshot'), 'other owner')
    const fd2 = fs.openSync(source, 'r')
    try {
      await expect(writeStructuredSearchSnapshot({ descriptor: fd2, inputs, name: 'snapshot' })).rejects.toMatchObject({ code: 'EEXIST' })
      await inputs.clear()
      expect(fs.readFileSync(path.join(root, 'snapshot'), 'utf8')).toBe('other owner')
    } finally { fs.closeSync(fd2) }
  })

  it.each([
    { name: 'empty', bytes: Buffer.alloc(0) },
    { name: 'small Unicode UTF-8', bytes: Buffer.from('needle 中文 😀\n') },
    { name: 'UTF-8 across chunks', bytes: Buffer.from('a'.repeat(65535) + '中文😀'.repeat(20_000)) },
    { name: 'NUL inside prefix guard', bytes: Buffer.from('a'.repeat(8191) + '\0' + 'needle'.repeat(20_000)) },
    { name: 'NUL outside prefix guard', bytes: Buffer.from('a'.repeat(8192) + '\0' + 'needle'.repeat(20_000)) },
    { name: 'control density inside prefix', bytes: Buffer.from('a'.repeat(1024) + '\x01'.repeat(200) + 'needle'.repeat(20_000)) },
    { name: 'late NUL in valid UTF-8', bytes: Buffer.from('a'.repeat(100_000) + '\0needle') },
    { name: 'late control density', bytes: Buffer.from('a'.repeat(100_000) + '\x01\x02\x03'.repeat(30_000)) },
    { name: 'late UTF-16-looking bytes', bytes: Buffer.concat([Buffer.alloc(100_000, 0x61), Buffer.from('needle'.repeat(20_000), 'utf16le')]) },
    { name: 'late GB18030 fallback', bytes: Buffer.concat([Buffer.alloc(100_000, 0x61), encode('中文𠮷', 'gb18030')]) },
    { name: 'incomplete UTF-8 at EOF', bytes: Buffer.concat([Buffer.alloc(100_000, 0x61), Buffer.from([0xe4, 0xb8])]) },
    { name: 'invalid trailing byte', bytes: Buffer.concat([Buffer.alloc(100_000, 0x61), Buffer.from([0xff])]) },
    { name: 'large UTF-8 BOM with content FEFF', bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('\ufeffneedle中文\n'.repeat(10_000))]) },
    { name: 'large UTF-16 BOM', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('needle中文\n'.repeat(10_000), 'utf16le')]) },
    { name: 'large UTF-16 without BOM', bytes: Buffer.from('needle中文\n'.repeat(10_000), 'utf16le') },
    { name: 'large GB18030', bytes: encode('needle中文𠮷\n'.repeat(10_000), 'gb18030') },
    { name: 'binary prefix', bytes: Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(100_000, 0x61)]) },
  ])('preserves full-detector classification and bytes for $name', async ({ bytes }) => {
    const source = path.join(root, 'source')
    fs.writeFileSync(source, bytes)
    const descriptor = fs.openSync(source, 'r')
    try {
      const expected = decodeWorkspaceText(bytes)
      const result = await writeStructuredSearchSnapshot({ descriptor, inputs, name: 'snapshot' })
      expect(result.binary).toBe(expected === null)
      expect(fs.readFileSync(path.join(root, result.name))).toEqual(expected ? Buffer.from(expected.content, 'utf8') : bytes)
      expect(fs.readdirSync(root).sort()).toEqual([result.name, 'source'].sort())
      await inputs.clear()
      expect(fs.readdirSync(root)).toEqual(['source'])
    } finally { fs.closeSync(descriptor) }
  })

  it.each([
    { name: 'UTF-8 BOM', bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('needle中文\n'.repeat(10_000))]) },
    { name: 'UTF-16 BOM', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('needle中文\n'.repeat(10_000), 'utf16le')]) },
    { name: 'GB18030', bytes: encode('needle中文𠮷\n'.repeat(10_000), 'gb18030') },
  ])('writes only the final O_EXCL/TEMPORARY snapshot for large $name text', async ({ bytes }) => {
    const source = path.join(root, 'source')
    const snapshotPath = path.join(root, 'snapshot')
    fs.writeFileSync(source, bytes)
    const descriptor = fs.openSync(source, 'r')
    const open = vi.spyOn(fs.promises, 'open')
    try {
      expect(await writeStructuredSearchSnapshot({ descriptor, inputs, name: 'snapshot' })).toEqual({ name: 'snapshot', binary: false })
      expect(open.mock.calls.map(([file]) => String(file))).toEqual([snapshotPath])
      const flags = Number(open.mock.calls[0]![1])
      expect(flags & fs.constants.O_EXCL).toBe(fs.constants.O_EXCL)
      if (process.platform === 'win32') {
        const temporary = Number(Reflect.get(fs.constants, 'UV_FS_O_TEMPORARY'))
        expect(flags & temporary).toBe(temporary)
      }
      expect(fs.readFileSync(snapshotPath)).toEqual(Buffer.from(decodeWorkspaceText(bytes)!.content, 'utf8'))
    } finally { fs.closeSync(descriptor) }
  })

  it('prefilters >64KiB text and binary files in memory without creating temp snapshots on misses', async () => {
    const createSpy = vi.spyOn(inputs, 'create')
    for (const [index, sample] of [
      { bytes: Buffer.from('x'.repeat(200_000)), expected: { name: null, binary: false } },
      { bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(150_000, 0x62)]), expected: { name: null, binary: true } },
    ].entries()) {
      const source = path.join(root, `miss-${index}`)
      fs.writeFileSync(source, sample.bytes)
      const fd = fs.openSync(source, 'r')
      try {
        expect(await writeStructuredSearchSnapshot({ descriptor: fd, inputs, name: `snap-miss-${index}`, mayContainMatch: p => p.includes(Buffer.from('needle')) })).toEqual(sample.expected)
      } finally { fs.closeSync(fd) }
    }
    expect(createSpy).not.toHaveBeenCalled()

    const hitSource = path.join(root, 'hit-binary')
    fs.writeFileSync(hitSource, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(150_000, 0x62), Buffer.from('needle')]))
    const hitFd = fs.openSync(hitSource, 'r')
    try {
      expect(await writeStructuredSearchSnapshot({ descriptor: hitFd, inputs, name: 'snap-hit', mayContainMatch: p => p.includes(Buffer.from('needle')) })).toEqual({ name: 'snap-hit', binary: true })
      expect(createSpy).toHaveBeenCalledTimes(1)
    } finally { fs.closeSync(hitFd) }
  })
})

describe.skipIf(process.platform !== 'win32')('Windows grep input directories', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let fixture: string, profile: string

  const binding = async (p: string) => ({
    name: path.basename(p), rootId: await windowsCleanup.captureGrepDirectoryId(path.dirname(p)), id: await windowsCleanup.captureGrepDirectoryId(p),
  })
  async function allocateForPid(pid: number): Promise<string> {
    const dir = await createStructuredSearchInputDirectory()
    const { rootId, id } = await binding(dir)
    const target = path.join(path.dirname(dir), windowsCleanup.windowsGrepDirectoryName(pid, rootId, id))
    fs.renameSync(dir, target)
    return target
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    fixture = fs.mkdtempSync(path.join(parent, 'grep-cleanup-'))
    profile = path.join(fixture, "用户's profile [1]")
    fs.mkdirSync(profile)
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(profile)
  })

  afterEach(async () => {
    await finishGrepInputDirectoryCleanup()
    vi.restoreAllMocks()
    if (path.dirname(fixture) !== parent) throw new Error('Invalid grep test directory')
    fs.rmSync(fixture, { recursive: true, force: true })
  })

  it('two cleaners remove only empty directories of known dead owners in their profile', async () => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(fixture)
    const live = await createStructuredSearchInputDirectory(), root = path.dirname(live)
    const exited = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
    expect(exited.status).toBe(0)
    const empty = await allocateForPid(exited.pid), nonempty = await allocateForPid(exited.pid)
    const legacy = path.join(fixture, 'hbs-structured-search-AbCd12')
    const foreign = path.join(fixture, 'other-profile', 'grep-input-v1-win32', path.basename(empty))
    const unknown = path.join(root, 'hbs-structured-search-AbCd12')
    const unbound = path.join(root, 'hbs-structured-search-' + exited.pid + '-' + randomUUID())
    const provisional = path.join(root, '.alloc-' + randomUUID())
    const inaccessible = await allocateForPid(4)
    for (const p of [legacy, foreign, unknown, unbound, provisional]) fs.mkdirSync(p, { recursive: true })
    fs.writeFileSync(path.join(nonempty, 'other'), 'keep')
    const junction = await allocateForPid(exited.pid)
    fs.rmdirSync(junction)
    fs.symlinkSync(foreign, junction, 'junction')
    const kill = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 4) throw Object.assign(new Error(), { code: 'EPERM' })
      if (pid === exited.pid) throw Object.assign(new Error(), { code: 'ESRCH' })
      return kill(pid, signal)
    })
    await Promise.all([cleanupAbandonedGrepInputs(), cleanupAbandonedGrepInputs()])
    expect(fs.existsSync(empty)).toBe(false)
    for (const p of [live, nonempty, legacy, foreign, unknown, unbound, provisional, inaccessible]) expect(fs.statSync(p).isDirectory()).toBe(true)
    expect(fs.readFileSync(path.join(nonempty, 'other'), 'utf8')).toBe('keep')
    expect(fs.lstatSync(junction).isSymbolicLink()).toBe(true)
    fs.unlinkSync(junction)
  }, 20_000)

  it('refuses changed leaf identities, redirected parents/ancestors, same-name replacements, and relocated children', async () => {
    const leaf = await createStructuredSearchInputDirectory(), root = path.dirname(leaf)
    const candidate = await binding(leaf), rootId = candidate.rootId
    const other = await createStructuredSearchInputDirectory(), otherId = await windowsCleanup.captureGrepDirectoryId(other)
    fs.renameSync(leaf, leaf + '-original')
    fs.renameSync(other, leaf)
    await windowsCleanup.removeEmptyWindowsGrepDirectories(root, rootId, [candidate])
    expect(fs.existsSync(leaf)).toBe(true)
    fs.renameSync(root, root + '-original')
    fs.symlinkSync(root + '-original', root, 'junction')
    await windowsCleanup.removeEmptyWindowsGrepDirectories(root, rootId, [{ name: candidate.name, id: otherId }])
    expect(fs.existsSync(leaf)).toBe(true)
    fs.unlinkSync(root)
    fs.renameSync(root + '-original', root)

    const exited = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
    const abandoned = await allocateForPid(exited.pid), active = await createStructuredSearchInputDirectory()
    for (const p of [abandoned, active]) { fs.renameSync(p, p + '-original'); fs.mkdirSync(p) }
    await retireStructuredSearchInputDirectory(active)
    await Promise.all([cleanupAbandonedGrepInputs(), finishGrepInputDirectoryCleanup()])
    for (const p of [abandoned, active]) expect(fs.statSync(p).isDirectory()).toBe(true)

    const child = await allocateForPid(exited.pid)
    fs.renameSync(root, root + '-retired')
    fs.mkdirSync(root)
    fs.renameSync(path.join(root + '-retired', path.basename(child)), child)
    await cleanupAbandonedGrepInputs()
    expect(fs.statSync(child).isDirectory()).toBe(true)

    // Start the ancestor-redirect case under the original, secured root.
    // The replacement just tested has unrelated inherited Windows permissions.
    fs.renameSync(root, root + '-replacement')
    fs.renameSync(root + '-retired', root)
    const leaf2 = await createStructuredSearchInputDirectory(), root2 = path.dirname(leaf2)
    const cand2 = await binding(leaf2)
    fs.renameSync(profile, profile + '-moved')
    fs.symlinkSync(profile + '-moved', profile, 'junction')
    await windowsCleanup.removeEmptyWindowsGrepDirectories(root2, cand2.rootId, [cand2])
    expect(fs.existsSync(leaf2)).toBe(true)
  }, 20_000)

  it('batches concurrent retirements and rechecks existing root DACL before creating queries', async () => {
    const [first, second, third] = await Promise.all(Array.from({ length: 3 }, () => createStructuredSearchInputDirectory()))
    let enter!: () => void, resume!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { resume = done })
    const groups: string[][] = []
    const spy = vi.spyOn(windowsCleanup, 'removeEmptyWindowsGrepDirectories').mockImplementation(async (_root, _id, children) => {
      groups.push(children.map(child => child.name).sort())
      if (groups.length === 1) { enter(); await gate }
    })
    await retireStructuredSearchInputDirectory(first!)
    await entered
    try {
      await Promise.all([retireStructuredSearchInputDirectory(second!), retireStructuredSearchInputDirectory(third!)])
      expect(groups).toEqual([[path.basename(first!)]])
    } finally { resume(); await finishGrepInputDirectoryCleanup(); spy.mockRestore() }
    expect(groups[1]).toEqual([path.basename(second!), path.basename(third!)].sort())

    const root = path.dirname(first!)
    const acl = (...args: string[]) => execFileSync('icacls.exe', [root, ...args], { windowsHide: true })
    acl('/grant', '*S-1-1-0:(RX)')
    try {
      await expect(createStructuredSearchInputDirectory()).rejects.toThrow()
    } finally { acl('/remove:g', '*S-1-1-0') }
    expect(path.dirname(await createStructuredSearchInputDirectory())).toBe(root)
  })
})

describe('grep content encrypted spool storage', () => {
  const MiB = 1024 * 1024
  const source = { path: 'a.txt', displayPath: 'a.txt', key: 'source', kind: 'file' as const, binary: false }
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string
  const captures: GrepContentCapture[] = []

  const capture = (scope = { residentGrepBytes: 0 }) => { const c = new GrepContentCapture(scope); captures.push(c); return c }
  const append = (content: GrepContentCapture, text: string, columns = text.length) => {
    const body = Buffer.from(text)
    return content.append({ kind: 'match', matchStart: true, source, line: content.rows.length + 1, columns, length: body.length, body })
  }
  const observeOpen = (onOpen: (handle: FileHandle) => void) => {
    const open = fs.promises.open.bind(fs.promises)
    return vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => { const h = await open(...args); onOpen(h); return h })
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'grep-spool-'))
    vi.spyOn(storage, 'resolveAppStorageBaseDir').mockReturnValue(root)
  })

  afterEach(async () => {
    if (path.dirname(root) !== parent) throw new Error('Unexpected fixture directory')
    try {
      await Promise.all(captures.splice(0).map(content => content.dispose()))
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      vi.restoreAllMocks()
      fs.rmdirSync(root)
    }
  })

  it('charges concurrently admitted bodies to their session and returns the reservation on retirement', async () => {
    const scope = { residentGrepBytes: 0 }, open = observeOpen(() => {})
    const text = 'a'.repeat(MiB)
    const small = Array.from({ length: 16 }, () => capture(scope))
    await Promise.all(small.map(content => append(content, text)))
    expect(scope.residentGrepBytes).toBe(16 * MiB)
    expect(open).not.toHaveBeenCalled()
    await Promise.all([append(capture(scope), text), append(capture(scope), text)])
    expect(open).toHaveBeenCalledTimes(2)
    await append(capture(), text)
    await small[0]!.dispose()
    await small[0]!.dispose()
    await append(capture(scope), text)
    expect(open).toHaveBeenCalledTimes(2)
    expect(scope.residentGrepBytes).toBe(16 * MiB)
  })

  it.each(['finish', 'retire'])('lets a concurrent capture use migrated bytes when the producer will %s', async outcome => {
    const scope = { residentGrepBytes: 0 }, moving = capture(scope), line = 'x'.repeat(MiB)
    await Promise.all(Array.from({ length: 4 }, () => append(capture(scope), line.repeat(3))))
    for (let i = 0; i < 3; i++) await append(moving, line)
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    const open = vi.spyOn(fs.promises, 'open')
    const write = EncryptedGrepSpool.prototype.append
    let transferred = 0
    vi.spyOn(EncryptedGrepSpool.prototype, 'append').mockImplementation(async function (this: EncryptedGrepSpool, bytes) {
      const offset = await write.call(this, bytes)
      if (++transferred === 3) { enter(); await gate }
      return offset
    })
    const migration = append(moving, line)
    try {
      await entered
      expect(scope.residentGrepBytes).toBe(13 * MiB)
      await append(capture(scope), line.repeat(2))
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      if (outcome === 'retire') await moving.dispose()
      release()
      if (outcome === 'retire') await expect(migration).rejects.toThrow('grep_snapshot_unavailable')
      else await migration
    }
    expect(scope.residentGrepBytes).toBe(14 * MiB)
  })

  it('packs admitted rows, authenticates complete blocks at Unicode splits, and cancels waiting readers on retirement', async () => {
    const scope = { residentGrepBytes: 0 }, content = capture(scope)
    let file!: FileHandle
    observeOpen(handle => { file = handle })
    const lead = 'a'.repeat(65535), marker = 'private-old-context'
    const tail = '🙂' + marker + 'x'.repeat(4 * MiB - lead.length - 4 - marker.length)
    await append(content, lead)
    await append(content, tail, tail.length - 1)
    await content.seal()
    expect(scope.residentGrepBytes).toBe(0)
    expect((await file.stat()).size).toBe(4 * MiB + 64 * 16)
    const bytes = Buffer.alloc(65536 + 16)
    await file.read(bytes, 0, bytes.length, 0)
    expect(bytes.includes('aaaaaaaa')).toBe(false)
    const read = (limit: number, position?: { byte: number; column: number }) =>
      selectGrepContentRows(content, 1, position, 1, limit).disclose(() => {}, new AbortController().signal)
    const first = await read(1)
    expect(first.rows[0]).toMatchObject({ text: '🙂', startColumn: 1, endColumn: 1, lineComplete: false })
    expect((await read(marker.length, first.nextPosition)).rows[0]).toMatchObject({ text: marker })
    await file.write(bytes, 0, bytes.length, bytes.length)
    await expect(read(1)).rejects.toThrow()

    const readerCapture = capture()
    await append(readerCapture, 's'.repeat(4 * MiB))
    await readerCapture.seal()
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(done => { enter = done })
    const gate = new Promise<void>(done => { release = done })
    const origRead = file.read.bind(file)
    vi.spyOn(file, 'read').mockImplementationOnce(async (...args: Parameters<typeof origRead>) => {
      const res = await origRead(...args); enter(); await gate; return res
    })
    const rejectedRead = expect(selectGrepContentRows(readerCapture, 0, undefined, 1, 5).disclose(() => {}, new AbortController().signal)).rejects.toThrow('grep_snapshot_unavailable')
    try { await entered; await readerCapture.dispose(); await rejectedRead; expect(readerCapture.rows).toHaveLength(0) } finally { release() }
  })

  it('releases waiting writers suspended during spool promotion on retirement', async () => {
    const promoScope = { residentGrepBytes: 0 }, promo = capture(promoScope)
    let wEnter!: () => void, wRelease!: () => void, writes = 0
    const wEntered = new Promise<void>(done => { wEnter = done })
    const wGate = new Promise<void>(done => { wRelease = done })
    observeOpen(handle => {
      const origWrite = handle.write.bind(handle)
      vi.spyOn(handle, 'write').mockImplementation(async (...args: Parameters<typeof origWrite>) => {
        writes++; const res = await origWrite(...args); wEnter(); await wGate; return res
      })
    })
    await append(promo, 'a'.repeat(MiB))
    const rejectedWrite = expect(append(promo, 'b'.repeat(3 * MiB))).rejects.toThrow('grep_snapshot_unavailable')
    try {
      await wEntered
      expect(writes).toBe(1)
      await promo.dispose()
      await rejectedWrite
      expect(promoScope.residentGrepBytes).toBe(0)
      expect(writes).toBe(1)
    } finally { wRelease() }
  })
})
