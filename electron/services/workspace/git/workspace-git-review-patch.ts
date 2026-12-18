// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fsPromises from 'node:fs/promises'
import type { WorkspaceGitReviewPart } from '@shared/workspace/workspaceGitReview'

/** Node `fs.readFile` / `fs.readFileSync` hard single-Buffer I/O ceiling (`2 GiB - 1` bytes). */
export const MAX_GIT_REVIEW_INLINE_BUFFER_BYTES = 0x7fff_ffff
const OVERSIZED_SAMPLE_WINDOW_BYTES = 64 * 1024

export function gitReviewDigest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function sampleOversizedGitFileDigest(
  absolutePath: string,
  size: number,
  mtimeMs: number,
): Promise<string> {
  const handle = await fsPromises.open(absolutePath, 'r')
  try {
    const headLen = Math.min(size, OVERSIZED_SAMPLE_WINDOW_BYTES)
    const head = Buffer.allocUnsafe(headLen)
    const headRead = headLen > 0 ? (await handle.read(head, 0, headLen, 0)).bytesRead : 0
    const tailOffset = Math.max(0, size - OVERSIZED_SAMPLE_WINDOW_BYTES)
    const tailLen = tailOffset > 0 ? Math.min(size - tailOffset, OVERSIZED_SAMPLE_WINDOW_BYTES) : 0
    const tail = Buffer.allocUnsafe(tailLen)
    const tailRead = tailLen > 0 ? (await handle.read(tail, 0, tailLen, tailOffset)).bytesRead : 0
    return createHash('sha256')
      .update(`oversized:${size}:${Math.trunc(mtimeMs)}:`)
      .update(head.subarray(0, headRead))
      .update(tail.subarray(0, tailRead))
      .digest('hex')
  } finally {
    await handle.close()
  }
}

export function sampleOversizedGitFileDigestSync(
  absolutePath: string,
  size: number,
  mtimeMs: number,
): string {
  const fd = fsSync.openSync(absolutePath, 'r')
  try {
    const headLen = Math.min(size, OVERSIZED_SAMPLE_WINDOW_BYTES)
    const head = Buffer.allocUnsafe(headLen)
    const headRead = headLen > 0 ? fsSync.readSync(fd, head, 0, headLen, 0) : 0
    const tailOffset = Math.max(0, size - OVERSIZED_SAMPLE_WINDOW_BYTES)
    const tailLen = tailOffset > 0 ? Math.min(size - tailOffset, OVERSIZED_SAMPLE_WINDOW_BYTES) : 0
    const tail = Buffer.allocUnsafe(tailLen)
    const tailRead = tailLen > 0 ? fsSync.readSync(fd, tail, 0, tailLen, tailOffset) : 0
    return createHash('sha256')
      .update(`oversized:${size}:${Math.trunc(mtimeMs)}:`)
      .update(head.subarray(0, headRead))
      .update(tail.subarray(0, tailRead))
      .digest('hex')
  } finally {
    fsSync.closeSync(fd)
  }
}

function readQuotedGitPath(input: string, start: number): { path: string; next: number } {
  const bytes: number[] = []
  for (let index = start + 1; index < input.length; index += 1) {
    const character = input[index]
    if (character === '"') return { path: Buffer.from(bytes).toString('utf8'), next: index + 1 }
    if (character !== '\\') {
      const value = String.fromCodePoint(input.codePointAt(index)!)
      bytes.push(...Buffer.from(value, 'utf8')); index += value.length - 1
      continue
    }
    const octal = /^[0-7]{1,3}/u.exec(input.slice(index + 1))?.[0]
    if (octal) { bytes.push(Number.parseInt(octal, 8)); index += octal.length; continue }
    const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '\\': 92, '"': 34 }
    const escaped = escapes[input[++index]]
    if (escaped === undefined) throw new Error('workspace_git_diff_path_invalid')
    bytes.push(escaped)
  }
  throw new Error('workspace_git_diff_path_invalid')
}

/** --no-renames emits the same path on both sides, including quoted/control-character paths. */
export function splitWorkspaceGitDiff(diffText: string): Map<string, string> {
  const result = new Map<string, string>()
  const headers: Array<{ index: number; value: string | null }> = []
  // Git uses LF records. JavaScript multiline anchors also match CR/U+2028/U+2029 inside file content.
  for (let start = 0; start < diffText.length;) {
    const end = diffText.indexOf('\n', start)
    if (end < 0) break
    const line = diffText.slice(start, end)
    if (line.startsWith('diff --git ')) headers.push({ index: start, value: line.slice(11) })
    else if (line.startsWith('Submodule ') || line.startsWith('* Unmerged path ')) headers.push({ index: start, value: null })
    start = end + 1
  }
  for (const [index, header] of headers.entries()) {
    const value = header.value
    if (value === null) continue
    let left: string, right: string
    if (value.startsWith('"')) {
      const first = readQuotedGitPath(value, 0)
      if (value[first.next] !== ' ' || value[first.next + 1] !== '"') throw new Error('workspace_git_diff_path_invalid')
      const second = readQuotedGitPath(value, first.next + 1)
      if (second.next !== value.length) throw new Error('workspace_git_diff_path_invalid')
      left = first.path; right = second.path
    } else {
      const length = (value.length - 5) / 2
      left = value.slice(0, length + 2); right = value.slice(length + 3)
    }
    if (!left.startsWith('a/') || right !== `b/${left.slice(2)}`) throw new Error('workspace_git_diff_path_invalid')
    const path = left.slice(2), part = diffText.slice(header.index, headers[index + 1]?.index ?? diffText.length)
    result.set(path, (result.get(path) ?? '') + part)
  }
  return result
}

export function describeGitReviewPart(diffText: string): WorkspaceGitReviewPart {
  const lines = diffText.split('\n')
  const firstHunk = lines.findIndex((line) => line.startsWith('@@ '))
  const prefix = firstHunk < 0 ? '' : lines.slice(0, firstHunk)
    .filter((line) => !line.startsWith('old mode ') && !line.startsWith('new mode '))
    .join('\n') + '\n'
  const hunks: WorkspaceGitReviewPart['hunks'] = []
  let current: string[] | null = null
  let additions = 0
  let deletions = 0
  const finish = () => {
    if (!current) return
    const patch = prefix + current.join('\n').replace(/\n*$/u, '\n')
    hunks.push({ id: gitReviewDigest(patch), header: current[0], patch })
  }
  for (const line of firstHunk < 0 ? [] : lines.slice(firstHunk)) {
    if (line.startsWith('@@ ')) { finish(); current = [line] }
    else current?.push(line)
    if (line.startsWith('+')) additions += 1
    if (line.startsWith('-')) deletions += 1
  }
  finish()
  return { diffText, hunks, additions, deletions }
}

function quoteGitDiffPath(value: string): string {
  return `"${value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, '\\n').replace(/\r/gu, '\\r').replace(/\t/gu, '\\t')}"`
}

export function createBinaryUntrackedGitDiff(relativePath: string): string {
  const a = quoteGitDiffPath(`a/${relativePath}`)
  const b = quoteGitDiffPath(`b/${relativePath}`)
  return `diff --git ${a} ${b}\nnew file mode 100644\nBinary files /dev/null and ${b} differ\n`
}

export function createUntrackedGitDiff(relativePath: string, bytes: Buffer): string {
  const a = quoteGitDiffPath(`a/${relativePath}`)
  const b = quoteGitDiffPath(`b/${relativePath}`)
  const text = bytes.toString('utf8')
  if (bytes.includes(0) || !Buffer.from(text, 'utf8').equals(bytes)) return createBinaryUntrackedGitDiff(relativePath)
  if (bytes.length === 0) return `diff --git ${a} ${b}\nnew file mode 100644\nindex 0000000..e69de29\n`
  const hasFinalNewline = text.endsWith('\n')
  const lines = text.split('\n')
  if (hasFinalNewline) lines.pop()
  return `diff --git ${a} ${b}\nnew file mode 100644\n--- /dev/null\n+++ ${b}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n${hasFinalNewline ? '' : '\\ No newline at end of file\n'}`
}
