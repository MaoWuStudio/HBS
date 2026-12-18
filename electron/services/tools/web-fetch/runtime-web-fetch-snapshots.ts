// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RuntimeWebFetchResult } from './runtime-web-fetch-runner'

type SnapshotText = { characters: number; sha256: string } & (
  | { filename: string; identity: string; byteLength: number }
  | { text: string }
)
type Snapshot = {
  metadata: Readonly<RuntimeWebFetchResult>
  directory?: string
  content: SnapshotText
  source: SnapshotText
  sourceTruncated: boolean
  sourceVersion: string
  sourceCursor: string
}
type Position = { snapshot: Snapshot; view: 'content' | 'source'; offset: number; characters: number }
type Scope = { positions: Map<string, Position>; snapshots: Set<Snapshot> }
const sessions = new Map<string, Scope>()

function identity(stats: fs.BigIntStats): string {
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.size, stats.nlink].join(':')
}

/** Capture files retain complete text; only the requested page is read back.
 * UTF-16 preserves source code units, including surrogate pairs across pages. */
function retainText(filename: string, text: string): SnapshotText {
  const descriptor = fs.openSync(filename, 'wx', 0o600)
  const digest = createHash('sha256')
  let characters = 0
  try {
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + 32 * 1024, text.length)
      const last = text.charCodeAt(end - 1)
      if (last >= 0xd800 && last <= 0xdbff && end < text.length) end += 1
      const chunk = text.slice(offset, end)
      fs.writeFileSync(descriptor, chunk, { encoding: 'utf16le' })
      digest.update(chunk)
      for (const _character of chunk) characters += 1
      offset = end
    }
    const stats = fs.fstatSync(descriptor, { bigint: true })
    return { filename, identity: identity(stats), byteLength: Number(stats.size), characters, sha256: digest.digest('hex') }
  } finally { fs.closeSync(descriptor) }
}

function readPage(text: SnapshotText, offset: number, maxChars: number) {
  if ('text' in text) {
    const start = offset / 2
    let units = start, count = 0
    for (const character of text.text.slice(start)) {
      if (count >= maxChars) break
      units += character.length
      count += 1
    }
    return { content: text.text.slice(start, units), offset: units * 2, count }
  }
  const descriptor = fs.openSync(text.filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  const chunks: string[] = []
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let count = 0
  try {
    if (identity(fs.fstatSync(descriptor, { bigint: true })) !== text.identity) throw new Error('web_fetch_snapshot_changed')
    while (offset < text.byteLength && count < maxChars) {
      const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, offset)
      if (!bytes) throw new Error('web_fetch_snapshot_changed')
      let chunk = buffer.toString('utf16le', 0, bytes)
      const last = chunk.charCodeAt(chunk.length - 1)
      if (offset + bytes < text.byteLength && last >= 0xd800 && last <= 0xdbff) chunk = chunk.slice(0, -1)
      let units = 0
      for (const character of chunk) {
        if (count >= maxChars) break
        units += character.length
        count += 1
      }
      chunks.push(chunk.slice(0, units))
      offset += units * 2
    }
    if (identity(fs.fstatSync(descriptor, { bigint: true })) !== text.identity) throw new Error('web_fetch_snapshot_changed')
    return { content: chunks.join(''), offset, count }
  } finally { fs.closeSync(descriptor) }
}

function point(scope: Scope, position: Position): string {
  const cursor = 'web-fetch:' + randomUUID()
  scope.positions.set(cursor, position)
  return cursor
}

function window(scope: Scope, position: Position, maxChars: number): RuntimeWebFetchResult {
  const { snapshot, view } = position
  const text = view === 'source' ? snapshot.source : snapshot.content
  const total = text.characters
  const { content, offset, count } = readPage(text, position.offset, maxChars)
  const end = position.characters + count
  const hasMore = end < total
  const next = hasMore ? point(scope, { snapshot, view, offset, characters: end }) : undefined
  return {
    ...snapshot.metadata,
    ...(view === 'source' && snapshot.metadata.reasonCode === 'web_fetch_no_readable_content'
      ? { ok: true, status: 'completed' as const, reasonCode: undefined, message: undefined, retryable: false, browserRecovery: undefined } : {}),
    excerpt: content,
    format: view === 'source' ? 'source' : snapshot.metadata.format,
    ...(snapshot.metadata.observation ? { observation: { ...snapshot.metadata.observation,
      ...(view === 'source' ? { representation: 'response_body' as const } : {}) } } : {}),
    sourceVersion: snapshot.sourceVersion,
    sourceTruncated: snapshot.sourceTruncated,
    contentRange: { start: position.characters, end, total },
    hasMore,
    truncated: hasMore || snapshot.sourceTruncated,
    ...(next ? { nextFetch: { url: snapshot.metadata.url!, cursor: next, maxChars } } : {}),
    ...(snapshot.sourceCursor ? { sourceFetch: { url: snapshot.metadata.url!, cursor: snapshot.sourceCursor, maxChars } } : {}),
  }
}

type CaptureInput = {
  result: RuntimeWebFetchResult
  content: string
  source: string
  sourceTruncated: boolean
  maxChars: number
}

function retainInMemory(text: string): SnapshotText {
  let characters = 0
  for (const _character of text) characters += 1
  return { text, characters, sha256: createHash('sha256').update(text).digest('hex') }
}

/** Bind retention before awaiting the fetch, so a retired session cannot be
 * resurrected by a late response. Cursors retain captures, never network work. */
export function prepareRuntimeWebFetchSnapshot(sessionId: string): (input: CaptureInput) => RuntimeWebFetchResult {
  const scope = sessions.get(sessionId) ?? { positions: new Map<string, Position>(), snapshots: new Set<Snapshot>() }
  sessions.set(sessionId, scope)
  return input => {
    if (sessions.get(sessionId) !== scope) return input.result
    const { excerpt: _excerpt, ...metadata } = input.result
    let directory: string | undefined
    let source: SnapshotText, content: SnapshotText
    try {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-web-fetch-'))
      source = retainText(path.join(directory, 'source'), input.source)
      content = input.content === input.source ? source : retainText(path.join(directory, 'content'), input.content)
    } catch {
      if (directory) {
        try { fs.rmSync(directory, { recursive: true, force: true }) } catch { /* An unpublished capture stays in the OS temporary directory. */ }
      }
      directory = undefined
      // A cache write failure must not invalidate a completed HTTP capture.
      source = retainInMemory(input.source)
      content = input.content === input.source ? source : retainInMemory(input.content)
    }
    const snapshot: Snapshot = {
      metadata: Object.freeze(metadata),
      directory,
      content,
      source,
      sourceTruncated: input.sourceTruncated,
      sourceVersion: 'sha256:' + source.sha256,
      sourceCursor: '',
    }
    scope.snapshots.add(snapshot)
    if (input.result.format === 'markdown') {
      snapshot.sourceCursor = point(scope, { snapshot, view: 'source', offset: 0, characters: 0 })
    }
    try { return window(scope, { snapshot, view: 'content', offset: 0, characters: 0 }, input.maxChars) }
    catch {
      // The completed response is still owned here if its first cache read fails.
      snapshot.source = retainInMemory(input.source)
      snapshot.content = input.content === input.source ? snapshot.source : retainInMemory(input.content)
      return window(scope, { snapshot, view: 'content', offset: 0, characters: 0 }, input.maxChars)
    }
  }
}

export function readRuntimeWebFetchSnapshot(input: {
  sessionId?: string
  cursor: unknown
  url: string
  maxChars: number
}): RuntimeWebFetchResult {
  const fail = (reasonCode: string, message: string): RuntimeWebFetchResult => ({
    ok: false, status: 'failed', reasonCode, message, url: input.url, fetchedAt: new Date().toISOString(),
  })
  if (typeof input.cursor !== 'string' || !/^web-fetch:[a-f0-9-]{36}$/.test(input.cursor)) {
    return fail('web_fetch_cursor_invalid', 'Use the cursor returned in nextFetch or sourceFetch.')
  }
  const scope = input.sessionId ? sessions.get(input.sessionId) : undefined
  const position = scope?.positions.get(input.cursor)
  if (!scope || !position) {
    return fail('web_fetch_snapshot_unavailable', 'Snapshot unavailable (e.g. after app restart). Only previously returned ranges may remain in tool history. Unread pages are unavailable. Fetch without a cursor for a new version and do not splice versions.')
  }
  if (position.snapshot.metadata.url !== input.url) {
    return fail('web_fetch_snapshot_url_mismatch', 'Use the URL returned with this snapshot cursor.')
  }
  try { return window(scope, position, input.maxChars) }
  catch { return fail('web_fetch_snapshot_unavailable', 'Snapshot changed or unavailable. Retained tool history covers only previously returned ranges. Fetch without a cursor for a new version. Fetch the URL without a cursor to capture a new version.') }
}

export function clearRuntimeWebFetchSnapshotsForSession(sessionId: string): void {
  const scope = sessions.get(sessionId)
  sessions.delete(sessionId)
  if (!scope) return
  scope.positions.clear()
  for (const snapshot of scope.snapshots) {
    if (!snapshot.directory) continue
    try { fs.rmSync(snapshot.directory, { recursive: true, force: true }) } catch { /* A busy capture can be reclaimed by the OS temp cleanup. */ }
  }
  scope.snapshots.clear()
}

export function clearAllRuntimeWebFetchSnapshots(): void {
  for (const sessionId of sessions.keys()) clearRuntimeWebFetchSnapshotsForSession(sessionId)
}
