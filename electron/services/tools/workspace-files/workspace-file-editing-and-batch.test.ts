// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecoveryPolicyError } from '@shared/runtime/recoveryPolicy'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { FileBatchStore } from '../../persistence/database/file-batch-store'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { createHbsTurnPermissionState, resetTestHbsSessionSecurityInstances } from '../permissions/test-support/create-turn-permission-state'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { FileBatchService } from './file-batch-service'
import {
  applyFileEditOperationToContent,
  buildFrozenEditDiff,
  readFileEditOperations,
  type ParsedFileEditOperation,
} from './file-edit-text'
import {
  compatibleBooleanArg,
  compatibleIntegerArg,
  compatibleStringArg,
  strictIntegerArg,
} from './structured-tool-arguments'
import {
  WorkspacePathNotFoundError,
  collectPathSuggestions,
  pathNotFoundError,
} from './structured-workspace-path-support'
import { applyTextPatch, parseTextPatch, TextPatchMatchError } from './text-patch'

vi.mock('../permissions/session-security-instance', async () => (
  await import('../permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

describe('file edit parsing, replacement, diagnostics, and diff', () => {
  function operation(overrides: Partial<ParsedFileEditOperation> = {}): ParsedFileEditOperation {
    return { index: 0, oldText: 'old', newText: 'new', replaceAll: false, ...overrides }
  }

  function captureRecoveryError(run: () => unknown): RecoveryPolicyError {
    let thrown: unknown
    try { run() } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(RecoveryPolicyError)
    return thrown as RecoveryPolicyError
  }

  it.each([
    { name: 'reads a single edit in the canonical array', input: { path: 'notes.txt', edits: [{ old_string: 'old', new_string: 'new' }] }, expected: [operation()] },
    { name: 'preserves raw replacement whitespace', input: { edits: [{ old_string: ' old ', new_string: ' new ', replace_all: true }] }, expected: [operation({ oldText: ' old ', newText: ' new ', replaceAll: true })] },
    { name: 'accepts empty replacement and explicit false', input: { edits: [{ old_string: 'one', new_string: 'first', replace_all: false }, { old_string: 'two', new_string: '', replace_all: true }] }, expected: [operation({ index: 0, oldText: 'one', newText: 'first' }), operation({ index: 1, oldText: 'two', newText: '', replaceAll: true })] },
    { name: 'ignores own undefined optional keys', input: { path: 'notes.txt', patch: undefined, notebook: undefined, edits: [{ old_string: 'old', new_string: 'new', replace_all: undefined, extra: undefined }] }, expected: [operation()] },
  ])('readFileEditOperations $name', ({ input, expected }) => {
    expect(readFileEditOperations(input)).toEqual(expected)
  })

  it.each([
    { name: 'top-level replacement fields', input: { path: 'notes.txt', old_string: 'old', new_string: 'new' }, error: 'file_edit accepts only path and edits[]' },
    { name: 'mixed edits and top-level fields', input: { edits: [{ old_string: 'old', new_string: 'new' }], replace_all: false }, error: 'file_edit accepts only path and edits[]' },
    { name: 'missing or non-array edits', input: { path: 'notes.txt' }, error: 'file_edit args.edits must be an array' },
    { name: 'empty batch', input: { edits: [] }, error: 'file_edit requires non-empty args.edits' },
    { name: 'non-object entry', input: { edits: [null] }, error: 'file_edit edits[0] must be an object' },
    { name: 'empty old_string', input: { edits: [{ old_string: '', new_string: 'new' }] }, error: 'file_edit requires non-empty args.edits[0].old_string' },
    { name: 'missing new_string', input: { edits: [{ old_string: 'old' }] }, error: 'file_edit requires string args.edits[0].new_string' },
    { name: 'legacy aliases inside edits', input: { edits: [{ oldText: 'old', newText: 'new', replaceAll: true }] }, error: 'file_edit edits[0] accepts only old_string, new_string, and replace_all' },
    { name: 'non-boolean replace_all', input: { edits: [{ old_string: 'old', new_string: 'new', replace_all: 'true' }] }, error: 'file_edit args.edits[0].replace_all must be a boolean' },
  ])('readFileEditOperations rejects $name', ({ input, error }) => {
    expect(() => readFileEditOperations(input)).toThrow(error)
  })

  it.each([
    { name: 'preserves CRLF around multiline replacement', content: 'head\r\nold\r\ntext\r\ntail\r\n', edit: operation({ oldText: 'old\r\ntext', newText: 'new\r\ntext' }), expected: { content: 'head\r\nnew\r\ntext\r\ntail\r\n', matchCount: 1, replaced: 1 } },
    { name: 'accepts empty replacement', content: 'before-remove-after', edit: operation({ oldText: 'remove-', newText: '' }), expected: { content: 'before-after', matchCount: 1, replaced: 1 } },
    { name: 'replaces every literal match', content: 'old/old/old', edit: operation({ replaceAll: true }), expected: { content: 'new/new/new', matchCount: 3, replaced: 3 } },
    { name: 'uses split-join semantics for overlapping text', content: 'aaa', edit: operation({ oldText: 'aa', newText: 'b', replaceAll: true }), expected: { content: 'ba', matchCount: 1, replaced: 1 } },
    { name: 'matches regex punctuation literally', content: 'a.* / abc', edit: operation({ oldText: 'a.*', newText: '$&' }), expected: { content: '$& / abc', matchCount: 1, replaced: 1 } },
  ])('applyFileEditOperationToContent $name', ({ content, edit, expected }) => {
    expect(applyFileEditOperationToContent({ content, operation: edit, editCount: 1, relativePath: 'src/file.ts' })).toEqual(expected)
  })

  it.each(['$$', '$&', '$`', "$'", '$1 $<name> $HOME ${value}', '中文\r\n$$ $&\n😀', ''])('preserves replacement text %j in single and replace-all modes', newText => {
    for (const { content, replaceAll, expected, count } of [
      { content: 'before old after', replaceAll: false, expected: 'before ' + newText + ' after', count: 1 },
      { content: 'before old after', replaceAll: true, expected: 'before ' + newText + ' after', count: 1 },
      { content: 'before old middle old after', replaceAll: true, expected: 'before ' + newText + ' middle ' + newText + ' after', count: 2 },
    ]) {
      expect(applyFileEditOperationToContent({
        content, operation: operation({ newText, replaceAll }), editCount: 1, relativePath: 'src/file.ts',
      })).toEqual({ content: expected, matchCount: count, replaced: count })
    }
  })

  it.each([
    { name: 'batch no_change coordinates', content: 'same', edit: operation({ index: 2, oldText: 'same', newText: 'same' }), editCount: 4, expected: { code: 'no_change', kind: 'text_no_change', message: 'Replacement text is identical to the text to replace in src/file.ts for edits[2].', details: { toolName: 'file_edit', path: 'src/file.ts', editIndex: 2, editCount: 4 } } },
    { name: 'multiple matches without replace_all', content: 'old/old', edit: operation(), editCount: 1, expected: { code: 'multiple_matches', kind: 'text_multiple_matches', message: 'Text to replace matched 2 times in src/file.ts for edits[0].', details: { toolName: 'file_edit', path: 'src/file.ts', editIndex: 0, editCount: 1, matchCount: 2 } } },
    { name: 'overlapping candidate locations', content: '---', edit: operation({ oldText: '--', newText: 'X' }), editCount: 1, expected: { code: 'multiple_matches', kind: 'text_multiple_matches', message: 'Text to replace matched 2 times in src/file.ts for edits[0].', details: { toolName: 'file_edit', path: 'src/file.ts', editIndex: 0, editCount: 1, matchCount: 2 } } },
    { name: 'whitespace-only miss without hint', content: 'content', edit: operation({ oldText: '   ' }), editCount: 1, expected: { code: 'match_not_found', kind: 'text_match_not_found', message: 'Text to replace was not found in src/file.ts for edits[0].', details: { toolName: 'file_edit', path: 'src/file.ts', editIndex: 0, editCount: 1, matchCount: 0 } } },
  ])('reports recovery policy for $name', ({ content, edit, editCount, expected }) => {
    const error = captureRecoveryError(() => applyFileEditOperationToContent({ content, operation: edit, editCount, relativePath: 'src/file.ts' }))
    expect(error.code).toBe(expected.code)
    expect(error.message).toBe(expected.message)
    expect(error.policy).toMatchObject({
      code: expected.code, kind: expected.kind, scope: 'filesystem', severity: 'warning', retryable: true,
      action: 'refine_file_edit_then_retry', title: 'File edit did not apply', details: expected.details,
      ui: { nextStep: 'Correct the replacement arguments; read current file text when needed.' },
    })
  })

  it('preserves nearest-match coordinates and suggested read-tool semantics', () => {
    const error = captureRecoveryError(() => applyFileEditOperationToContent({
      content: 'alpha\r\nbeta\r\ngamma', operation: operation({ oldText: 'beta!' }), editCount: 1, relativePath: 'src/file.ts',
    }))
    expect(error.code).toBe('match_not_found')
    expect(error.policy.details).toMatchObject({
      toolName: 'file_edit', path: 'src/file.ts', matchCount: 0,
      nearestMatchHint: { startLine: 2, endLine: 2, lineCount: 1, similarity: 1, previewHash: expect.stringMatching(/^sha1:[a-f0-9]{40}$/) },
    })
    expect(error.policy.suggestedTools).toEqual([{ toolName: 'read', args: { path: 'src/file.ts', offset: 1, limit: 3 } }])
  })

  it.each([
    { name: 'literal escaped newlines', content: 'secret-header\nfirst line\nsecond line\nsecret-footer', oldText: 'first line\\nsecond line', expectedHint: { startLine: 2, endLine: 3, lineCount: 2, mismatchReason: 'literal_escaped_newline', oldStringLine: 1, oldStringColumn: 11 }, fragment: 'literal "\\n" escape sequence at line 1, column 11' },
    { name: 'over-escaped LaTeX backslashes', content: 'secret-header\n$\\text{灵力} \\le 15\\%$\nsecret-footer', oldText: '$\\\\text{灵力} \\\\le 15\\\\%$', expectedHint: { startLine: 2, endLine: 2, mismatchReason: 'over_escaped_backslashes', oldStringLine: 1, oldStringColumn: 2 }, fragment: 'over-escaped backslashes at line 1, column 2' },
    { name: 'over-escaped punctuation backslashes', content: 'secret-header\n灵根契合度 95%\nsecret-footer', oldText: '灵根契合度 95\\%', expectedHint: { startLine: 2, endLine: 2, mismatchReason: 'over_escaped_backslashes', oldStringLine: 1, oldStringColumn: 9 }, fragment: 'over-escaped backslashes at line 1, column 9' },
    { name: 'under-escaped backslashes', content: 'secret-header\nconst pattern = "\\\\d+"\nsecret-footer', oldText: 'const pattern = "\\d+"', expectedHint: { startLine: 2, endLine: 2, mismatchReason: 'under_escaped_backslashes', oldStringLine: 1, oldStringColumn: 19 }, fragment: 'under-escaped backslash at line 1, column 19' },
    { name: 'CRLF vs LF line-ending mismatches', content: 'secret-header\r\nalpha\r\nbeta\r\nsecret-footer', oldText: 'alpha\nbeta', expectedHint: { startLine: 2, endLine: 3, mismatchReason: 'line_ending_mismatch', oldStringLine: 1, oldStringColumn: 6 }, fragment: 'line-ending mismatch (CRLF vs LF) starting at line 1, column 6' },
    { name: 'indentation and horizontal whitespace mismatches', content: 'secret-header\n  if (ready) {\n    run()\n  }\nsecret-footer', oldText: '  if (ready) {\n  run()\n  }', expectedHint: { startLine: 2, endLine: 4, mismatchReason: 'whitespace_mismatch', oldStringLine: 2, oldStringColumn: 3 }, fragment: 'indentation or horizontal whitespace mismatch near line 2, column 3' },
  ])('diagnoses $name without leaking surrounding file content', ({ content, oldText, expectedHint, fragment }) => {
    const error = captureRecoveryError(() => applyFileEditOperationToContent({
      content, operation: operation({ oldText, newText: 'updated' }), editCount: 1, relativePath: 'docs/lore.md',
    }))
    expect(error.code).toBe('match_not_found')
    expect(error.policy.modelInstruction).toContain(fragment)
    expect(error.policy.details).toMatchObject({ nearestMatchHint: expectedHint })
    const serialized = JSON.stringify(error.policy)
    expect(serialized).not.toContain('secret-header')
    expect(serialized).not.toContain('secret-footer')
  })

  it('builds frozen diffs across CRLF, exact size limits, multi-hunk files, and truncated large previews', () => {
    expect(buildFrozenEditDiff('one\r\ntwo\r\n', 'one\r\nthree\r\n')).toMatchObject({ additions: 1, deletions: 1, truncated: false })
    expect(buildFrozenEditDiff('same', 'same')).toMatchObject({ additions: 0, deletions: 0, truncated: false })
    expect(buildFrozenEditDiff('a'.repeat(131073), '')).toEqual({ tooLarge: true })
    expect(buildFrozenEditDiff('', 'a'.repeat(131073))).toEqual({ tooLarge: true })
    expect(buildFrozenEditDiff('a'.repeat(131072), '')).toMatchObject({ additions: 0, deletions: 1, truncated: false })

    const baseLines = Array.from({ length: 500 }, (_, index) => `line-${index + 1}`)
    const nextLines = [...baseLines]
    nextLines[34] = 'line-35-edited'
    nextLines[410] = 'line-411-edited'
    nextLines.splice(412, 0, 'line-412-inserted')
    const diff = buildFrozenEditDiff(baseLines.join('\n'), nextLines.join('\n'))
    expect(diff).not.toEqual({ tooLarge: true })
    if (!('tooLarge' in diff)) {
      expect(diff).toMatchObject({ additions: 3, deletions: 2, truncated: false })
      expect(diff.lines.some(line => line.content === 'line-35-edited')).toBe(true)
      expect(diff.lines.some(line => line.content === 'line-412-inserted')).toBe(true)
    }

    const newLines = Array.from({ length: 600 }, (_, index) => `new-line-${index + 1}`)
    expect(buildFrozenEditDiff('', newLines.join('\n'))).toMatchObject({ additions: 600, deletions: 0, truncated: true, countsExact: true })
  })
})

describe('native text patch parsing and application', () => {
  it('handles terminal line endings, unterminated lines, context-free additions, and unified-diff rejection', () => {
    expect(applyTextPatch('beta\n', '@@\n beta\n+gamma\n')).toBe('beta\ngamma\n')
    expect(applyTextPatch('beta\r\n', '@@\r\n beta\r\n+gamma\r\n')).toBe('beta\r\ngamma\r\n')
    expect(applyTextPatch('beta\n\n', '@@\n beta\n \n+gamma\n')).toBe('beta\n\ngamma\n')
    expect(() => applyTextPatch('beta\n', '@@ -1 +1,2 @@\n beta\n+gamma')).toThrow('Use a bare @@')
    expect(applyTextPatch('-1 +1,2 @@\nbeta\n', '@@ -1 +1,2 @@\n-beta\n+gamma')).toBe('-1 +1,2 @@\ngamma\n')
    expect(applyTextPatch('last', '@@\n last\n+added')).toBe('last\nadded')
    expect(applyTextPatch('first\r\nlast', '@@\n last\n+added\n+end')).toBe('first\r\nlast\r\nadded\r\nend')
    expect(applyTextPatch('A\nB\n', '@@\n+C')).toBe('A\nB\nC\n')
    expect(applyTextPatch('A\r\nB', '@@\n+C\n@@\n-B\n+updated\n*** End of File\n@@\n+D')).toBe('A\r\nupdated\r\nC\r\nD')
    expect(applyTextPatch('A\nB\n', '@@ A\n+anchored')).toBe('A\nanchored\nB\n')
  })

  it('parses add/update/move/delete envelopes, large replacements, and rejects malformed or ambiguous hunks', () => {
    const [firstFile] = parseTextPatch('*** Begin Patch\n*** Update File: example.txt\n A\n-B\n+updated\n@@\n+C\n*** End Patch')
    if (firstFile?.kind !== 'update') throw new Error('Expected an update')
    expect(applyTextPatch('A\nB\n', firstFile.patch)).toBe('A\nupdated\nC\n')
    expect(applyTextPatch('A\n', '+B')).toBe('A\nB\n')
    expect(applyTextPatch('*** Begin Patch\nA\n', ' *** Begin Patch\n-A\n+B')).toBe('*** Begin Patch\nB\n')
    expect(() => applyTextPatch('A\n', '')).toThrow('Empty patch hunk')
    expect(() => applyTextPatch('A\n', 'bad header\n+A')).toThrow('Invalid patch hunk')

    const ambiguousInput = 'section\nfirst\nsection\nsecond\n'
    expect(() => applyTextPatch(ambiguousInput, '@@ section\n+added')).toThrow(expect.objectContaining({
      details: { reason: 'hunk_ambiguous', hunkIndex: 0, targetText: 'section', matchCount: 2 },
    }))
    expect(applyTextPatch(ambiguousInput, '@@ section\n second\n+added')).toBe(ambiguousInput + 'added\n')

    const inserted = 'new\n'.repeat(140_000)
    const [largeFile] = parseTextPatch('*** Begin Patch\n*** Update File: large.txt\n-old\n' + '+new\n'.repeat(140_000) + '*** End Patch')
    if (largeFile?.kind !== 'update') throw new Error('Expected an update')
    expect(applyTextPatch('before\nold\nafter\n', largeFile.patch)).toBe('before\n' + inserted + 'after\n')

    const files = parseTextPatch('*** Begin Patch\n*** Add File: new.txt\n+new\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n a\n-old\n+new\n@@\n-last\n+end\n*** End of File\n*** Delete File: old.txt\n*** End Patch')
    expect(files).toHaveLength(3)
    expect(files[1]).toMatchObject({ kind: 'update', destination: 'b.ts' })
    if (files[1]!.kind !== 'update') throw new Error('fixture')
    expect(applyTextPatch('a\r\nold\r\nmiddle\r\nlast\r\n', files[1]!.patch)).toBe('a\r\nnew\r\nmiddle\r\nend\r\n')
    expect(() => applyTextPatch('same\nsame\n', '@@\n-same\n+changed')).toThrow('ambiguous')
    expect(() => parseTextPatch('*** Begin Patch\n*** Add File: a\n+ok\n*** Update File: b\ninvalid\n*** End Patch')).toThrow('Invalid patch')
    expect(applyTextPatch('a\r\nb\nc\r\nd', '@@\n-b\n+B')).toBe('a\r\nB\nc\r\nd')
    expect(parseTextPatch('*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** End Patch')).toEqual([{ path: 'a', kind: 'update', patch: '', destination: 'b' }])
    expect(parseTextPatch('\n*** Begin Patch ***\n*** Add File: note.txt\n+hello\n*** End Patch ***\n')).toEqual([{ kind: 'add', path: 'note.txt', content: 'hello\n' }])
    expect(() => applyTextPatch('a\n', '*** Begin Patch ***\n-a\n+b\n*** End Patch ***')).toThrow('Unexpected *** Begin Patch envelope')
  })

  it('tolerates unique trailing-whitespace or indentation drift while preserving structured hunk diagnostics on misses', () => {
    expect(applyTextPatch('def run():   \n    value = 1\t\n    return value\n', '@@\n def run():\n-    value = 1\n+    value = 2\n     return value\n'))
      .toBe('def run():   \n    value = 2\n    return value\n')
    expect(applyTextPatch('class Box:\n    def get(self):\n        return 41\n', '@@ class Box:\n  def get(self):\n-    return 41\n+    return 42\n'))
      .toBe('class Box:\n    def get(self):\n    return 42\n')
    expect(applyTextPatch('function foo() {\n  return 1\n}\n', '@@ function foo() {\n function foo() {\n-  return 1\n+  return 2\n }\n'))
      .toBe('function foo() {\n  return 2\n}\n')
    expect(applyTextPatch('top\n\nbottom\n', '@@\n top\n\n-bottom\n+updated\n')).toBe('top\n\nupdated\n')

    let caught: unknown
    try {
      applyTextPatch('alpha\nbeta\ngamma\n', '@@\n alpha\n-beta\n+BETA\n@@\n-nonexistent_target_line\n+replacement\n')
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(TextPatchMatchError)
    expect((caught as TextPatchMatchError).details).toMatchObject({
      reason: 'hunk_not_found', hunkIndex: 1, targetText: 'nonexistent_target_line', matchCount: 0,
    })
  })
})

describe('structured workspace argument contracts and missing-path suggestions', () => {
  const testRoots: string[] = []

  afterEach(() => {
    for (const root of testRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('enforces strict bounds, own-property lookup, undefined handling, and canonical-vs-legacy conflict detection', () => {
    const inherited = Object.create({ limit: 4, max: 4, pattern: 'value', query: 'value', caseInsensitive: true, ignoreCase: true }) as Record<string, unknown>
    expect(strictIntegerArg(inherited, 'limit', 1, 10)).toBeNull()
    expect(compatibleIntegerArg(inherited, { canonicalKey: 'limit', legacyKeys: ['max'], minimum: 1, maximum: 10 })).toBeNull()
    expect(compatibleStringArg(inherited, 'pattern', ['query'])).toBeUndefined()
    expect(compatibleBooleanArg(inherited, 'caseInsensitive', ['ignoreCase'])).toBe(false)

    expect(strictIntegerArg({ limit: undefined }, 'limit', 1, 10)).toBeNull()
    expect(compatibleIntegerArg({ limit: undefined, max: ' 4 ' }, { canonicalKey: 'limit', legacyKeys: ['max'], minimum: 1, maximum: 10 })).toBe(4)
    expect(compatibleIntegerArg({ max: 40 }, { canonicalKey: 'limit', legacyKeys: ['max'], minimum: 1, maximum: 10 })).toBe(10)
    expect(compatibleStringArg({ pattern: undefined, query: ' value ' }, 'pattern', ['query'])).toBe('value')
    expect(compatibleBooleanArg({ caseInsensitive: undefined, ignoreCase: true }, 'caseInsensitive', ['ignoreCase'])).toBe(true)

    for (const bad of ['4', 4.5, 0, 11]) {
      expect(() => strictIntegerArg({ limit: bad }, 'limit', 1, 10)).toThrow('limit must be an integer between 1 and 10')
    }
    expect(() => compatibleIntegerArg({ max: '4.5' }, { canonicalKey: 'limit', legacyKeys: ['max'], minimum: 1, maximum: 10 })).toThrow('max must be an integer greater than or equal to 1')
    expect(() => compatibleIntegerArg({ max: 4, count: 5 }, { canonicalKey: 'limit', legacyKeys: ['max', 'count'], minimum: 1, maximum: 10 })).toThrow('max/count contain conflicting values')
    expect(() => compatibleIntegerArg({ limit: 4, max: 5 }, { canonicalKey: 'limit', legacyKeys: ['max'], minimum: 1, maximum: 10 })).toThrow('limit conflicts with a legacy argument')
    expect(() => compatibleStringArg({ pattern: ' ' }, 'pattern', ['query'])).toThrow('pattern must be a non-empty string')
    expect(() => compatibleStringArg({ pattern: 'one', query: 'two' }, 'pattern', ['query'])).toThrow('pattern conflicts with a legacy argument')
    expect(() => compatibleBooleanArg({ caseInsensitive: 'true' }, 'caseInsensitive', ['ignoreCase'])).toThrow('caseInsensitive must be a boolean')
    expect(() => compatibleBooleanArg({ caseInsensitive: true, ignoreCase: false }, 'caseInsensitive', ['ignoreCase'])).toThrow('caseInsensitive conflicts with a legacy argument')
  })

  it('suggests at most three matching entries from parent directory and formats plain path-not-found errors', () => {
    const parent = path.join(process.cwd(), '.tmp', 'test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'path-not-found-'))
    testRoots.push(root)
    const books = path.join(root, 'books')
    fs.mkdirSync(path.join(books, 'nested'), { recursive: true })
    for (const file of ['story.md', 'story.txt', 'story.yaml', 'story.json']) fs.writeFileSync(path.join(books, file), '')
    fs.writeFileSync(path.join(books, 'nested', 'story-old.txt'), '')

    const suggestions = collectPathSuggestions(root, 'books/story', { isExcluded: rel => rel.endsWith('.yaml') })
    expect(suggestions).toHaveLength(3)
    expect(suggestions).toEqual(expect.arrayContaining(['books/story.json', 'books/story.md', 'books/story.txt']))
    expect(suggestions).not.toContain('books/story.yaml')
    expect(suggestions).not.toContain('books/nested/story-old.txt')

    const singleRoot = fs.mkdtempSync(path.join(parent, 'path-not-found-'))
    testRoots.push(singleRoot)
    fs.mkdirSync(path.join(singleRoot, 'books'), { recursive: true })
    fs.writeFileSync(path.join(singleRoot, 'books', 'story.txt'), '')
    const error = pathNotFoundError('file_read', 'books/story', singleRoot, { isExcluded: () => false })
    expect(error).toBeInstanceOf(WorkspacePathNotFoundError)
    expect(error.message).toBe('File not found: books/story\n\nDid you mean one of these?\nbooks/story.txt')
    expect(error.suggestions).toEqual(['books/story.txt'])
    expect('policy' in error).toBe(false)
    expect('recovery' in error).toBe(false)
  })
})

describe('batch file operations through Main filesystem authority', () => {
  let root: string, db: Database.Database, context: ToolExecutionContext, state: Readonly<HbsTurnPermissionState>, authority: WorkspaceFilesystemAuthorityPort, service: FileBatchService, store: FileBatchStore
  const approve = vi.fn(), trash = vi.fn()
  const input = (id = 'call') => ({ context, permissionState: state, invocationId: id, assertCurrent: () => {}, approve })
  const moves = { items: [{ path: 'a.txt', destination_path: 'folder/a.txt' }, { path: 'b.txt', destination_path: 'renamed.txt' }] }

  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts/file-batch')
    fs.mkdirSync(parent, { recursive: true })
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'run-')))
    fs.writeFileSync(path.join(root, 'a.txt'), 'A')
    fs.writeFileSync(path.join(root, 'b.txt'), 'B')
    fs.mkdirSync(path.join(root, 'folder'))
    const workspaces = [{ id: 'w', name: 'w', branch: '', path: root, sessionId: 's' }]
    const dependencies = { loadWorkspaces: () => workspaces }
    context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'w', folderPath: root, accessMode: 'workspace-write', sessionId: 's', actor: 'main-agent', persistence: 'runtime' })
    authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const binding = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [root], registeredWorkspaces: workspaces, platform: process.platform })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's', turnId: 't', workspaceBinding: binding.binding, platform: process.platform, sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':workspace', modeId: 'request', approvalPolicy: 'on-request', approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    state = permission.state
    db = new Database(':memory:')
    db.exec("PRAGMA foreign_keys = ON; CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s')")
    store = new FileBatchStore(() => db)
    approve.mockReset().mockResolvedValue({ approved: true })
    trash.mockReset().mockImplementation(async (file: string) => fs.unlinkSync(file))
    service = new FileBatchService({ store, authority: () => authority, trash })
  })

  afterEach(() => {
    authority.releaseContext(context)
    db.close()
    resetTestHbsSessionSecurityInstances()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('returns the durable winner when a repeated invocation was already approved and moved the source', async () => {
    const approvals: Array<(result: { approved: boolean }) => void> = []
    approve.mockImplementation(() => new Promise(resolve => approvals.push(resolve)))
    const first = service.execute('file_move', moves, input('same'))
    const second = service.execute('file_move', moves, input('same'))
    await vi.waitFor(() => expect(approvals).toHaveLength(2))
    approvals[0]!({ approved: true })
    const committed = await first
    approvals[1]!({ approved: true })
    expect(committed.status).toBe('completed')
    expect(await second).toEqual(committed)
    expect(db.prepare('SELECT count(*) FROM file_operation_batches').pluck().get()).toBe(1)
  })

  it('prepares one approval for moves and renames, persists results and restores after service recreation', async () => {
    const output = await service.execute('file_move', moves, input())
    expect(output.status).toBe('completed')
    expect(approve).toHaveBeenCalledOnce()
    expect(output.items.map(item => item.operation)).toEqual(['move', 'rename'])
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false)
    const restart = new FileBatchService({ store: new FileBatchStore(() => db), authority: () => authority, trash })
    expect((await restart.undo(output.changeId!, 's')).status).toBe('undone')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A')
    expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('B')
    expect((await restart.undo(output.changeId!, 's')).status).toBe('undone')
    expect((await restart.execute('file_move', moves, input())).status).toBe('undone')
    expect(approve).toHaveBeenCalledOnce()
  })

  it.each(['empty', 'nonempty', 'replaced'] as const)('restores a move after restart and respects %s created directories', async variant => {
    const nested = path.join(root, 'folder', 'backup', 'role', 'expressions')
    const output = await service.execute('file_move', {
      items: [{ path: 'a.txt', destination_path: path.join(nested, 'a.txt') }, { path: 'b.txt', destination_path: path.join(nested, 'b.txt') }],
    }, input())
    expect(output.status, output.message).toBe('completed')
    expect(store.get(output.changeId!)?.createdDirectories).toHaveLength(3)
    const parent = path.dirname(nested)
    if (variant === 'nonempty') fs.writeFileSync(path.join(parent, 'later.txt'), 'keep')
    if (variant === 'replaced') {
      fs.renameSync(nested, path.join(root, 'original'))
      fs.mkdirSync(nested)
      for (const name of ['a.txt', 'b.txt']) fs.renameSync(path.join(root, 'original', name), path.join(nested, name))
    }
    const restart = new FileBatchService({ store: new FileBatchStore(() => db), authority: () => authority, trash })
    expect((await restart.undo(output.changeId!, 's')).status).toBe('undone')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A')
    expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('B')
    expect(fs.existsSync(nested)).toBe(variant === 'replaced')
    expect(fs.existsSync(path.join(root, 'folder', 'backup'))).toBe(variant !== 'empty')
    if (variant === 'nonempty') expect(fs.readFileSync(path.join(parent, 'later.txt'), 'utf8')).toBe('keep')
    expect(fs.existsSync(path.join(root, 'folder'))).toBe(true)
  })

  it('checks missing destination chains and validates all items before approval or any mutation', async () => {
    const link = path.join(root, 'outside')
    fs.symlinkSync(path.dirname(root), link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      for (const target of ['a.txt/child', 'outside/new/file', '../new/file', '.git/new/file', '.hongbaoshu/new/file', 'folder/.git/new/file']) {
        const result = await service.execute('file_move', { items: [{ path: 'a.txt', destination_path: 'untouched/a' }, { path: 'b.txt', destination_path: target }] }, input())
        expect(result.status).toBe('failed')
        if (target === 'a.txt/child') expect(result.message).toMatch(/ENOTDIR/i)
      }
    } finally { fs.unlinkSync(link) }
    expect((await service.execute('file_move', { items: [...moves.items, { path: 'missing', destination_path: 'other' }] }, input())).status).toBe('failed')
    expect((await service.execute('file_move', { items: [{ path: 'a.txt', destination_path: 'b.txt' }] }, input('occupied'))).message).toBe('file_move_destination_exists')
    expect((await service.execute('file_delete', { paths: ['folder'] }, input('folder'))).status).toBe('failed')
    expect(approve).not.toHaveBeenCalled()
    expect(trash).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(root, 'untouched'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(true)
  })

  it('preserves concurrent destinations, recovers partial prefixes, and detects post-move edits on files and directories', async () => {
    const target = path.join(root, 'new', 'a.txt')
    const raced = await service.execute('file_move', { items: [{ path: 'a.txt', destination_path: target }] }, { ...input('race'), onTargetStart: () => fs.writeFileSync(target, 'concurrent') })
    expect(raced.status).toBe('partial')
    expect(fs.readFileSync(target, 'utf8')).toBe('concurrent')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A')

    const rename = authority.renameHostAuthorizedPath
    let count = 0
    authority = { ...authority, renameHostAuthorizedPath: value => { if (++count === 2) throw new Error('disk_unavailable'); return rename(value) } }
    const partial = await service.execute('file_move', moves, input('prefix'))
    expect(partial.status).toBe('partial')
    expect(partial.items.map(item => item.state)).toEqual(['completed', 'failed'])
    authority = { ...authority, renameHostAuthorizedPath: rename }
    expect((await service.undo(partial.changeId!, 's')).status).toBe('undone')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A')

    const output = await service.execute('file_move', moves, input('conflict'))
    fs.writeFileSync(path.join(root, 'folder/a.txt'), 'edited later')
    const conflict = await service.undo(output.changeId!, 's')
    expect(conflict.status).toBe('partial')
    expect(conflict.message).toContain('file_batch_undo_conflict')
    expect(fs.readFileSync(path.join(root, 'folder/a.txt'), 'utf8')).toBe('edited later')
    expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('B')
  })

  it('retains unknown post-commit state without replay and rejects stale receipt writers', async () => {
    const rename = authority.renameHostAuthorizedPath
    const onTargetStart = vi.fn()
    let commits = 0
    authority = { ...authority, renameHostAuthorizedPath: value => { rename(value); commits++; throw new Error('post_commit_observation_unavailable') } }
    const execution = { ...input('unknown-commit'), onTargetStart }
    const output = await service.execute('file_move', moves, execution)
    expect(output.status).toBe('partial')
    expect(output.items.map(item => item.state)).toEqual(['unknown', 'pending'])
    expect(onTargetStart).toHaveBeenCalledOnce()
    const restart = new FileBatchService({ store: new FileBatchStore(() => db), authority: () => authority, trash })
    expect((await restart.execute('file_move', moves, execution)).items[0]!.state).toBe('unknown')
    expect(commits).toBe(1)

    // Restore a.txt for incremental writer test.
    fs.renameSync(path.join(root, 'folder/a.txt'), path.join(root, 'a.txt'))
    const reader = new FileBatchStore(() => db)
    let observed = false
    authority = {
      ...authority,
      renameHostAuthorizedPath: params => {
        if (!observed) {
          const inFlight = reader.find('s', 'incremental')!
          expect(inFlight.items.map(item => item.state)).toEqual(['unknown', 'pending'])
          store.save(store.get(inFlight.id)!, { item: 0 })
          expect(() => reader.save(inFlight, { item: 1 })).toThrow('identity_changed')
          const header = db.prepare('SELECT document_json FROM file_operation_batches WHERE id=?').pluck().get(inFlight.id) as string
          expect(header).not.toContain('a.txt')
          observed = true
        }
        return rename(params)
      },
    }
    const result = await service.execute('file_move', moves, input('incremental'))
    expect(observed).toBe(true)
    expect(result.status).toBe('partial')
    expect(reader.find('s', 'incremental')?.items.map(item => item.state)).toEqual(['unknown', 'pending'])
  })

  it('detects a changed descendant before undoing a full-access directory relocation', async () => {
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [root], registeredWorkspaces: [{ id: 'w', path: root, sessionId: 's' }], platform: process.platform })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const full = createHbsTurnPermissionState({
      sessionId: 's', turnId: 'directory', workspaceBinding: bound.binding, platform: process.platform, sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':danger-full-access', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 2, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (full.status !== 'ready') throw new Error(full.reasonCode)
    state = full.state
    fs.writeFileSync(path.join(root, 'folder/inside.md'), 'original')
    const output = await service.execute('file_move', { items: [{ path: 'folder', destination_path: 'moved-folder' }] }, input())
    expect(output.status, JSON.stringify(output)).toBe('completed')
    fs.writeFileSync(path.join(root, 'moved-folder/inside.md'), 'changed later')
    const result = await service.undo(output.changeId!, 's')
    expect(result.status).toBe('partial')
    expect(result.message).toContain('file_batch_undo_conflict')
    expect(fs.readFileSync(path.join(root, 'moved-folder/inside.md'), 'utf8')).toBe('changed later')
  })

  it('uses system-trash without undo and rejects denied, stale, overlapping, or virtual-path batches', async () => {
    approve.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'rejected' })
    expect((await service.execute('file_move', moves, input('denied'))).status).toBe('failed')
    approve.mockImplementationOnce(async () => { fs.writeFileSync(path.join(root, 'b.txt'), 'changed'); return { approved: true } })
    expect((await service.execute('file_move', moves, input('stale'))).message).toBe('file_batch_changed_since_review')
    expect((await service.execute('file_delete', { paths: ['a.txt', 'a.txt'] }, input('duplicate'))).message).toBe('file_batch_overlapping_paths')
    expect((await service.execute('file_delete', { paths: ['hongbaoshu://session/other'] }, input('virtual'))).message).toBe('app_resource_read_only')

    const output = await service.execute('file_delete', { paths: ['a.txt', 'b.txt'] }, input('trash'))
    expect(output).toMatchObject({ status: 'completed', trash: 'system' })
    expect(output.changeId).toBeUndefined()
    expect(trash.mock.calls.map(([file]) => path.basename(file))).toEqual(['a.txt', 'b.txt'])
    expect((await service.execute('file_delete', { paths: ['a.txt', 'b.txt'] }, input('trash'))).status).toBe('completed')
    expect(trash).toHaveBeenCalledTimes(2)
  })

  it('undoes a persisted legacy move batch without mode metadata while still rejecting pre-commit mode races and post-move edits', async () => {
    const stripLegacyModes = (batchId: string) => {
      const row = db.prepare('SELECT document_json AS json FROM file_operation_batches WHERE id = ?').get(batchId) as { json: string }
      const parsed = JSON.parse(row.json) as { rootIdentity: Record<string, unknown>; items: Array<{ before: Record<string, unknown>; after?: Record<string, unknown> }> }
      delete parsed.rootIdentity.mode
      for (const item of parsed.items) { delete item.before.mode; if (item.after) delete item.after.mode }
      const serialized = JSON.stringify(parsed)
      expect(serialized).not.toContain('"mode"')
      db.prepare('UPDATE file_operation_batches SET document_json = ? WHERE id = ?').run(serialized, batchId)
    }

    const racedMove = await service.execute('file_move', { items: [{ path: 'a.txt', destination_path: 'folder/a.txt' }] }, input('legacy-race'))
    expect(racedMove.status).toBe('completed')
    stripLegacyModes(racedMove.changeId!)
    const realRename = authority.renameHostAuthorizedPath
    authority = {
      ...authority,
      renameHostAuthorizedPath: renameInput => {
        expect(typeof renameInput.expectedSourceIdentity.mode).toBe('string')
        return realRename({ ...renameInput, expectedSourceIdentity: { ...renameInput.expectedSourceIdentity, mode: '0' } })
      },
    }
    const racedUndo = await new FileBatchService({ store: new FileBatchStore(() => db), authority: () => authority, trash }).undo(racedMove.changeId!, 's')
    expect(racedUndo.status).toBe('partial')
    expect(racedUndo.message).toMatch(/changed|identity/iu)
    authority = { ...authority, renameHostAuthorizedPath: realRename }
    fs.renameSync(path.join(root, 'folder/a.txt'), path.join(root, 'a.txt'))

    const legacyMove = await service.execute('file_move', moves, input('legacy-clean'))
    stripLegacyModes(legacyMove.changeId!)
    const upgradedService = new FileBatchService({ store: new FileBatchStore(() => db), authority: () => authority, trash })
    expect((await upgradedService.undo(legacyMove.changeId!, 's')).status).toBe('undone')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A')
    expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('B')

    const modifiedLegacyMove = await service.execute('file_move', { items: [{ path: 'b.txt', destination_path: 'renamed-b.txt' }] }, input('legacy-conflict'))
    stripLegacyModes(modifiedLegacyMove.changeId!)
    fs.writeFileSync(path.join(root, 'renamed-b.txt'), 'modified after upgrade')
    const conflictUndo = await upgradedService.undo(modifiedLegacyMove.changeId!, 's')
    expect(conflictUndo.status).toBe('partial')
    expect(conflictUndo.message).toContain('file_batch_undo_conflict')
  })
})
