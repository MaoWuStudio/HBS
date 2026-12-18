// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DownloadItem } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserReviewCapture } from '@shared/browser/browserReview'
import type { TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'

const storageMocks = vi.hoisted(() => ({
  root: '',
  interceptConfig: false,
  document: { status: 'absent' } as Record<string, unknown>,
  write: vi.fn(),
}))

vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storageMocks.root }))
vi.mock('../config/config-file-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/config-file-persistence')>()
  return {
    ...actual,
    readConfigDocument: (...args: Parameters<typeof actual.readConfigDocument>) => (
      storageMocks.interceptConfig ? storageMocks.document as ReturnType<typeof actual.readConfigDocument> : actual.readConfigDocument(...args)
    ),
    writeConfigDocumentAtomically: (...args: Parameters<typeof actual.writeConfigDocumentAtomically>) => {
      if (!storageMocks.interceptConfig) return actual.writeConfigDocumentAtomically(...args)
      const [input] = args
      storageMocks.write(input)
      storageMocks.document = { status: 'valid', parsed: JSON.parse(input.contents) }
      return undefined as ReturnType<typeof actual.writeConfigDocumentAtomically>
    },
  }
})

import { AnnotationDraftAttachments } from '../persistence/annotation-draft-attachments'
import { multiFrameIcon } from '../tools/favicon/test-support/multiframe-ico.fixture'
import { BrowserAnnotationStore, browserReviewPageKey } from './browser-annotation-store'
import { getBrowserDevelopmentPort, installBrowserDevelopmentPort } from './browser-development-port'
import { BrowserDevelopmentServers } from './browser-development-servers'
import { BrowserDownloads } from './browser-downloads'
import { readBrowserFavicon, resolveOriginBrowserFavicon } from './browser-favicon'
import { BrowserHistory } from './browser-history'
import { saveBrowserLink } from './browser-link-download'
import { BrowserUserPreferencesStore } from './browser-user-preferences'

describe('BrowserAnnotationStore and draft attachment streaming', () => {
  const directories: string[] = []
  function fixture() {
    const directory = path.resolve('.tmp/test-artifacts', `browser-annotations-${randomUUID()}`)
    storageMocks.root = directory
    directories.push(directory)
    return { directory, store: new BrowserAnnotationStore(directory) }
  }
  const source = { kind: 'web' as const, url: 'https://example.com/page?mode=full#section', title: 'Source page', capturedAt: 1234, selector: '#article' }
  const pageKey = browserReviewPageKey(source.url)
  const capture: BrowserReviewCapture = { id: 'capture', tabId: 'tab', source, kind: 'selection', purpose: 'annotation', text: 'Original selection', screenshot: { type: 'image', name: 'selection.png', mimeType: 'image/png', content: Buffer.from('image original').toString('base64') } }

  afterEach(() => {
    vi.restoreAllMocks()
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })

  it('saves and reopens pasted attachments independently from an estimated memory quota', async () => {
    const { directory, store } = fixture()
    vi.spyOn(process, 'availableMemory').mockReturnValue(1)
    const content = Buffer.from('完整附件😀'.repeat(10000)).toString('base64')
    const id = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'kept', attachments: [{ type: 'file', name: 'original.txt', content }] }, capture)!
    const reopened = new BrowserAnnotationStore(directory)
    const attachment = reopened.list(pageKey)[0].attachments!.find(item => item.name === 'original.txt')!
    await expect(reopened.attachment(id, attachment.id)).resolves.toMatchObject({ content })
    const cancelled = new AbortController(); cancelled.abort(new Error('cancelled'))
    await expect(reopened.attachment(id, attachment.id, { retainOriginal: true, signal: cancelled.signal })).rejects.toThrow('cancelled')
    fs.writeFileSync(path.join(directory, 'attachments', `${attachment.blobId}.blob`), Buffer.alloc(attachment.byteLength, 1))
    await expect(reopened.attachment(id, attachment.id, { retainOriginal: true })).rejects.toThrow('browser_annotation_attachment_changed')
  })

  it('retains complete originals, replies and resolved annotations across a restart', async () => {
    const { directory, store } = fixture()
    const id = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'First comment' }, capture)!
    store.mutate(pageKey, { action: 'reply', annotationId: id, note: 'Follow-up', attachments: [{ type: 'file', name: 'evidence.txt', content: Buffer.from('retained original').toString('base64') }] })
    store.mutate(pageKey, { action: 'resolve', annotationId: id, resolved: true })
    const restarted = new BrowserAnnotationStore(directory)
    const [annotation] = restarted.list(pageKey)
    expect(annotation).toMatchObject({ id, quote: capture.text, note: 'First comment', resolved: true, source, replies: [{ note: 'Follow-up' }] })
    await expect(restarted.attachment(id, annotation.attachments![0].id)).resolves.toMatchObject(capture.screenshot!)
    await expect(restarted.attachment(id, annotation.replies![0].attachments![0].id)).resolves.toMatchObject({ name: 'evidence.txt', content: Buffer.from('retained original').toString('base64') })
    expect(restarted.list('https://example.com/page?mode=other#section')).toEqual([])
    expect(() => restarted.mutate('https://example.com/other', { action: 'delete', annotationId: id })).toThrow('browser_annotation_not_found')
  })

  it('preserves unknown fields and rejects future formats without overwriting their bytes', () => {
    const { directory, store } = fixture()
    const id = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'Comment' }, capture)!
    const filename = path.join(directory, 'annotations.json')
    const manifest = JSON.parse(fs.readFileSync(filename, 'utf8')) as { version: number; annotations: Array<Record<string, unknown>>; future?: unknown }
    manifest.future = { retained: true }
    manifest.annotations[0].futureAnnotation = ['retained']
    fs.writeFileSync(filename, JSON.stringify(manifest))
    store.mutate(pageKey, { action: 'update', annotationId: id, note: 'Edited comment' })
    expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toMatchObject({ future: { retained: true }, annotations: [{ futureAnnotation: ['retained'], note: 'Edited comment' }] })
    manifest.version = 2
    const future = JSON.stringify(manifest)
    fs.writeFileSync(filename, future)
    expect(() => store.mutate(pageKey, { action: 'delete', annotationId: id })).toThrow('browser_annotations_format_unsupported')
    expect(fs.readFileSync(filename, 'utf8')).toBe(future)
  })

  it('keeps distinct credential-bearing pages separate without retaining the original credential URL', () => {
    const { directory, store } = fixture()
    const firstKey = browserReviewPageKey('https://example.com/private?token=secret-a')
    const secondKey = browserReviewPageKey('https://example.com/private?token=secret-b')
    const selected = { ...capture, source: { ...source, url: 'https://example.com/private?[redacted]' } }
    const id = store.mutate(firstKey, { action: 'create', captureId: capture.id, note: 'Private page comment' }, selected)!
    expect(store.list(firstKey)).toHaveLength(1)
    expect(store.list(secondKey)).toEqual([])
    expect(store.matches(id, secondKey)).toBe(false)
    expect(fs.readFileSync(path.join(directory, 'annotations.json'), 'utf8')).not.toContain('secret-a')
  })

  it('keeps valid pages and attachments usable while preserving unrelated damaged and duplicate rows', async () => {
    const { directory, store } = fixture()
    const first = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'Valid' }, capture)!
    const duplicate = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'Another' }, capture)!
    const filename = path.join(directory, 'annotations.json')
    const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'))
    const damaged = [{ id: 'bad', unknown: 'retained' }, { id: duplicate }]
    fs.writeFileSync(filename, JSON.stringify({ ...manifest, annotations: [...manifest.annotations, ...damaged] }))
    const snapshot = store.snapshot(pageKey)
    expect(snapshot.annotations.map(row => row.id)).toEqual([first])
    expect(snapshot.issue).toBeTruthy()
    await expect(store.attachment(first, snapshot.annotations[0].attachments![0].id)).resolves.toMatchObject(capture.screenshot!)
    expect(() => store.mutate(pageKey, { action: 'delete', annotationId: duplicate })).toThrow('browser_annotation_not_found')
    store.mutate(pageKey, { action: 'update', annotationId: first, note: 'Edited' })
    expect(JSON.parse(fs.readFileSync(filename, 'utf8')).annotations.slice(1)).toEqual([manifest.annotations[1], ...damaged])
  })

  it('stores and streams originals larger than the former aggregate chat quota across a store reopen', async () => {
    const { directory, store } = fixture()
    fs.mkdirSync(directory, { recursive: true })
    const sourceFile = path.join(directory, 'local evidence.pdf'), output = path.join(directory, 'restored.pdf')
    const bytes = 43 * 1024 * 1024
    const descriptor = fs.openSync(sourceFile, 'wx')
    try { fs.ftruncateSync(descriptor, bytes); fs.writeSync(descriptor, Buffer.from('final source'), 0, 12, bytes - 12) }
    finally { fs.closeSync(descriptor) }
    const owner = new AbortController(), drafts = new AnnotationDraftAttachments()
    const target = { key: 'exact-capture', assertCurrent: () => owner.signal.throwIfAborted() }
    const result = await drafts.pick(owner.signal, target, [path.join(directory, 'missing'), sourceFile])
    expect(result.issues).toHaveLength(1)
    expect(result.drafts).toMatchObject([{ name: 'local evidence.pdf', byteLength: bytes }])
    const ids = result.drafts.map(item => item.id)
    const prepared = drafts.prepare(owner.signal, target, ids)
    expect(() => drafts.prepare(new AbortController().signal, target, ids)).toThrow('draft_not_found')
    expect(() => drafts.prepare(owner.signal, { ...target, key: 'other-capture' }, ids)).toThrow('draft_not_owned')
    const id = store.mutate(pageKey, { action: 'create', captureId: capture.id, note: 'full local evidence', attachmentDraftIds: ids }, capture, prepared)!
    drafts.committed(owner.signal, ids)
    owner.abort()
    const restarted = new BrowserAnnotationStore(directory)
    expect(restarted.list(pageKey)[0].attachments!.find(item => item.id === ids[0])).not.toHaveProperty('storedFile')
    await expect(restarted.saveAttachment(id, ids[0], output, () => {}, new AbortController().signal)).resolves.toEqual({ path: output })
    expect(fs.statSync(output).size).toBe(bytes)
    const restored = fs.openSync(output, 'r'), tail = Buffer.alloc(12)
    try { fs.readSync(restored, tail, 0, tail.length, bytes - tail.length) } finally { fs.closeSync(restored) }
    expect(tail.toString()).toBe('final source')
  })

  it('binds synthetic clipboard chunks to their owner and exact byte offsets and keeps their full image', async () => {
    fixture()
    const owner = new AbortController(), drafts = new AnnotationDraftAttachments(), target = { key: 'page', assertCurrent: () => owner.signal.throwIfAborted() }
    const length = HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES
    const draft = drafts.begin(owner.signal, target, 'clipboard.avif', 'image/avif', length + 2)
    expect(() => drafts.append(owner.signal, draft.id, 1, new ArrayBuffer(length))).toThrow('chunk_invalid')
    await expect(drafts.finish(owner.signal, draft.id)).rejects.toThrow('attachment_incomplete')
    drafts.append(owner.signal, draft.id, 0, new ArrayBuffer(length))
    drafts.append(owner.signal, draft.id, length, Uint8Array.of(1, 2).buffer)
    await expect(drafts.finish(owner.signal, draft.id)).resolves.toEqual(draft)
    const stored = drafts.prepare(owner.signal, target, [draft.id])[0]
    expect(stored).toMatchObject({ type: 'image', mimeType: 'image/avif', byteLength: length + 2 })
    owner.abort()
    await vi.waitFor(() => expect(fs.existsSync(path.join(storageMocks.root, 'chat-original-files', stored.storedFile!.id))).toBe(false))
  })
})

describe('BrowserDownloads and explicit link saving', () => {
  const directories: string[] = []
  const artifactsParent = path.resolve('.tmp/test-artifacts')
  function root(prefix = 'browser-downloads-') {
    fs.mkdirSync(artifactsParent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(artifactsParent, prefix))
    directories.push(directory)
    return directory
  }
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      if (path.dirname(directory) === artifactsParent) fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  function item(filename = 'result.txt') {
    let destination = '', paused = false
    const emitter = Object.assign(new EventEmitter(), {
      getFilename: () => filename, getURL: () => 'https://example.com/download?token=secret', getMimeType: () => 'text/plain', getTotalBytes: () => 7, getReceivedBytes: () => 7,
      setSavePath: (value: string) => { destination = value }, isPaused: () => paused, canResume: () => paused,
      pause: () => { paused = true }, resume: () => { paused = false }, cancel: () => { emitter.emit('done', {}, 'cancelled') },
      finish: () => { fs.writeFileSync(destination, 'payload'); emitter.emit('done', {}, 'completed') },
    })
    return { native: emitter as unknown as DownloadItem, emitter }
  }

  it('keeps named download artifacts and metadata across restarts without overwriting duplicate names', () => {
    const directory = root(), downloads = new BrowserDownloads(directory)
    const first = item(), second = item()
    const a = downloads.add(first.native, { tabId: 'a', sessionId: 'session-a' })
    const b = downloads.add(second.native, { tabId: 'b', sessionId: 'session-b' })
    first.emitter.finish(); second.emitter.finish()
    expect(a.path).not.toBe(b.path)
    expect(fs.readFileSync(a.path!, 'utf8')).toBe('payload')
    const restored = new BrowserDownloads(directory)
    expect(restored.list(undefined, 'session-a')).toEqual([expect.objectContaining({ id: a.id, state: 'completed', canResume: false })])
    expect(restored.list('b')).toHaveLength(1)
    expect(restored.list()[0].sourceUrl).not.toContain('secret')
  })

  it('pauses, resumes and cancels only the selected active download and retains completed files', () => {
    const downloads = new BrowserDownloads(root()), first = item(), second = item()
    const a = downloads.add(first.native, { tabId: 'a', sessionId: 's' })
    const b = downloads.add(second.native, { tabId: 'b', sessionId: 's' })
    expect(downloads.control(a.id, 'pause')).toMatchObject({ paused: true, canResume: true })
    expect(downloads.control(a.id, 'resume')).toMatchObject({ paused: false })
    expect(downloads.control(a.id, 'cancel')).toMatchObject({ state: 'cancelled' })
    expect(downloads.list('b')[0].state).toBe('in_progress')
    second.emitter.finish(); downloads.cancelActive()
    expect(downloads.list('b')[0].state).toBe('completed')
    expect(fs.existsSync(b.path!)).toBe(true)
  })

  it('protects its metadata filename and leaves unknown future records untouched', () => {
    const directory = root(), downloads = new BrowserDownloads(directory), file = item('Download.JSON')
    const entry = downloads.add(file.native, { tabId: 'a', sessionId: 's' })
    file.emitter.finish()
    expect(entry.safeFileName).toBe('file-Download.JSON')
    const metadata = path.join(directory, entry.id, 'download.json')
    const future = JSON.stringify({ schemaVersion: 2, unknown: 'retained' })
    fs.writeFileSync(metadata, future)
    expect(new BrowserDownloads(directory).list()).toEqual([])
    expect(fs.readFileSync(metadata, 'utf8')).toBe(future)
    expect(fs.readFileSync(entry.path!, 'utf8')).toBe('payload')
  })

  it('saves new files in the selected directory, preserves duplicate files and restores their real paths', () => {
    const directory = root(), destination = root(), downloads = new BrowserDownloads(directory), first = item(), second = item()
    fs.writeFileSync(path.join(destination, 'result.txt'), 'existing user file')
    const a = downloads.add(first.native, { tabId: 'a', sessionId: 's' }, { directory: destination, ask: false })
    const b = downloads.add(second.native, { tabId: 'b', sessionId: 's' }, { directory: destination, ask: false })
    first.emitter.finish(); second.emitter.finish()
    expect(path.basename(a.path!)).toBe('result (1).txt')
    expect(path.basename(b.path!)).toBe('result (2).txt')
    expect(a).toMatchObject({ safeFileName: 'result (1).txt', originalFileName: 'result.txt' })
    expect(b.safeFileName).toBe('result (2).txt')
    expect(fs.readFileSync(path.join(destination, 'result.txt'), 'utf8')).toBe('existing user file')
    const restored = new BrowserDownloads(directory)
    expect(restored.list().map(row => row.path).sort()).toEqual([a.path, b.path].sort())
    restored.remove(new Set([a.id, b.id]))
    expect(new BrowserDownloads(directory).list()).toEqual([])
    expect(fs.readFileSync(a.path!, 'utf8')).toBe('payload')
    expect(fs.readFileSync(b.path!, 'utf8')).toBe('payload')
  })

  it('delegates ask-before-saving to the native dialog and retains legacy files on record removal', () => {
    const downloads = new BrowserDownloads(root()), destination = path.join(root(), 'chosen.txt'), file = item()
    const options: unknown[] = []
    Object.assign(file.emitter, { setSaveDialogOptions: (input: unknown) => options.push(input), getSavePath: () => destination })
    const entry = downloads.add(file.native, { tabId: 'a', sessionId: 's' }, { directory: path.dirname(destination), ask: true })
    expect(entry.path).toBeUndefined()
    expect(options).toEqual([expect.objectContaining({ defaultPath: path.join(path.dirname(destination), 'result.txt') })])
    fs.writeFileSync(destination, 'picked'); file.emitter.emit('done', {}, 'completed')
    expect(downloads.list()[0]).toMatchObject({ path: destination, state: 'completed' })

    const legacyDir = root(), legacyDownloads = new BrowserDownloads(legacyDir), legacyFile = item(), legacyEntry = legacyDownloads.add(legacyFile.native, { tabId: 'a', sessionId: 's' })
    legacyFile.emitter.finish()
    fs.writeFileSync(path.join(legacyDir, legacyEntry.id, 'download.json'), JSON.stringify({ schemaVersion: 1, entry: legacyEntry }))
    const restored = new BrowserDownloads(legacyDir)
    expect(restored.list()[0].path).toBe(legacyEntry.path)
    restored.remove(new Set([legacyEntry.id]))
    expect(fs.readFileSync(legacyEntry.path!, 'utf8')).toBe('payload')
  })

  it('completes and controls a download even when the history location cannot be written', () => {
    const metadata = path.join(root(), 'blocked'), destination = root(), file = item()
    fs.writeFileSync(metadata, 'metadata directory unavailable')
    const downloads = new BrowserDownloads(metadata)
    const entry = downloads.add(file.native, { tabId: 'a', sessionId: 's' }, { directory: destination, ask: false })
    expect(downloads.loadIssue).toBeTruthy()
    expect(entry.error).toContain('下载记录未保存')
    expect(downloads.control(entry.id, 'pause').paused).toBe(true)
    file.emitter.finish()
    expect(downloads.list()[0]).toMatchObject({ state: 'completed', path: path.join(destination, 'result.txt') })
    downloads.remove(new Set([entry.id]))
    expect(downloads.list()).toEqual([])
    expect(fs.readFileSync(entry.path!, 'utf8')).toBe('payload')
    expect(fs.readFileSync(metadata, 'utf8')).toBe('metadata directory unavailable')
  })

  it('streams explicit link downloads atomically, cleans up failures/aborts and accepts empty 204 responses', async () => {
    const directory = root('link-download-')
    const request = (destination: string, fetch: typeof globalThis.fetch, signal = new AbortController().signal) => ({ url: 'https://example.com/file', destination, fetch, signal })
    const destination = path.join(directory, 'selected.bin'); fs.writeFileSync(destination, 'old file')
    const fetch = vi.fn(async () => new Response(new Uint8Array([0, 1, 2, 255])))
    expect(await saveBrowserLink(request(destination, fetch))).toEqual({ path: destination })
    expect([...fs.readFileSync(destination)]).toEqual([0, 1, 2, 255])
    expect(fs.readdirSync(directory)).toEqual(['selected.bin'])
    expect(fetch).toHaveBeenCalledWith('https://example.com/file', expect.objectContaining({ credentials: 'include', redirect: 'follow' }))

    const bodyErrDest = path.join(directory, 'selected.txt'); fs.writeFileSync(bodyErrDest, 'keep this')
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.error(new Error('body failed')) } })
    await expect(saveBrowserLink(request(bodyErrDest, vi.fn(async () => new Response(body))))).rejects.toThrow('body failed')
    expect(fs.readFileSync(bodyErrDest, 'utf8')).toBe('keep this')

    const httpErrDest = path.join(directory, 'no-file')
    await expect(saveBrowserLink(request(httpErrDest, vi.fn(async () => new Response('missing', { status: 404 }))))).rejects.toThrow('http_404')
    expect(fs.existsSync(httpErrDest)).toBe(false)

    const abortDest = path.join(directory, 'keep.txt'); fs.writeFileSync(abortDest, 'original')
    const controller = new AbortController()
    const stream = new ReadableStream({ start(s) { s.enqueue(new Uint8Array([1])) } })
    const saving = saveBrowserLink(request(abortDest, vi.fn(async () => new Response(stream)), controller.signal))
    controller.abort()
    await expect(saving).rejects.toThrow()
    expect(fs.readFileSync(abortDest, 'utf8')).toBe('original')

    const emptyDest = path.join(directory, 'empty')
    await saveBrowserLink(request(emptyDest, vi.fn(async () => new Response(null, { status: 204 }))))
    expect(fs.statSync(emptyDest).size).toBe(0)
  })
})

describe('BrowserHistory persistence and favicon extraction', () => {
  const directories: string[] = []
  function fixture() {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(parent, 'browser-history-')); directories.push(directory)
    const filename = path.join(directory, 'history.json')
    return { filename, history: new BrowserHistory(filename) }
  }
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      if (path.dirname(directory) === path.resolve('.tmp/test-artifacts')) fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('retains visits, final titles and local destinations across restarts and preserves malformed or future files', () => {
    const { filename, history } = fixture()
    const first = history.visit({ url: 'https://example.com/a?q=one#part', title: '', sessionId: 'a', workspaceId: 'w' })
    history.title(first, 'Final title')
    const second = history.visit({ url: 'https://example.com/b', title: 'B', sessionId: 'b', workspaceId: 'w' })
    const localUrl = pathToFileURL(path.join(path.dirname(filename), 'selected.html')).href
    history.visit({ url: localUrl, title: 'Local document', sessionId: null, workspaceId: null })
    const restored = new BrowserHistory(filename)
    expect(restored.list()).toEqual([
      expect.objectContaining({ url: localUrl }),
      expect.objectContaining({ id: second }),
      expect.objectContaining({ id: first, title: 'Final title', url: 'https://example.com/a?q=one#part' }),
    ])
    restored.remove(new Set([first]))
    expect(new BrowserHistory(filename).list().map(row => row.id)).toContain(second)
    expect(fs.existsSync(`${filename}.bak`)).toBe(false)

    const future = JSON.stringify({ schemaVersion: 2, entries: [], unknown: 'keep' })
    fs.writeFileSync(filename, future)
    expect(() => history.visit({ url: 'https://example.com/', title: '', sessionId: null, workspaceId: null })).toThrow('history_unreadable')
    expect(fs.readFileSync(filename, 'utf8')).toBe(future)
  })

  it('keeps unrelated visits usable and leaves malformed or ambiguous rows intact on writes', () => {
    const { filename, history } = fixture()
    const valid = { url: 'https://example.com/', title: '', sessionId: null, workspaceId: null }
    const id = history.visit(valid)
    const document = JSON.parse(fs.readFileSync(filename, 'utf8'))
    const damaged = [{ id: 'bad', url: 'invalid' }, { ...document.entries[0], id: 'ambiguous' }, { id: 'ambiguous' }]
    fs.writeFileSync(filename, JSON.stringify({ ...document, entries: [...document.entries, ...damaged] }))
    const next = history.visit(valid)
    history.title(id, 'updated')
    expect(history.snapshot()).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ id, title: 'updated' })]), issue: expect.any(String) })
    history.remove(new Set([id, 'ambiguous']))
    expect(history.list().map(row => row.id)).toEqual([next])
    expect(JSON.parse(fs.readFileSync(filename, 'utf8')).entries.slice(1)).toEqual(damaged)
  })

  it('persists shared host favicons, deduplicates transport icons and coalesces rapid writes until flushSync', () => {
    const { filename, history } = fixture()
    const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const first = history.visit({ url: 'https://www.bilibili.com/video/BV1', title: 'Bilibili', sessionId: null, workspaceId: null })
    const second = history.visit({ url: 'https://bilibili.com/', title: 'Home', sessionId: null, workspaceId: null })
    expect(history.favicon(first, 'https://remote.example/tracker.png')).toBe(false)
    expect(history.faviconForHost('bilibili.com', icon)).toBe(true)
    const restored = new BrowserHistory(filename).list()
    expect(restored.find(row => row.id === first)?.faviconUrl).toBe(icon)
    expect(restored.find(row => row.id === second)?.faviconUrl).toBe(icon)
    const persisted = JSON.parse(fs.readFileSync(filename, 'utf8')) as { hostFavicons?: Record<string, string>; entries: Array<Record<string, unknown>> }
    expect(persisted.hostFavicons?.['bilibili.com']).toBe(icon)
    expect(persisted.entries.every(entry => !('faviconUrl' in entry))).toBe(true)
    expect(new BrowserHistory(filename).snapshotForTransport().rows.filter(row => row.faviconUrl === icon)).toHaveLength(1)
    expect(history.faviconForHost('bilibili.com', icon)).toBe(false)

    const coalescedFile = fixture().filename
    const coalesced = new BrowserHistory(coalescedFile, { persistMode: 'coalesced', coalesceMs: 5000 })
    const id = coalesced.visit({ url: 'https://github.com/login', title: 'Redirecting', sessionId: null, workspaceId: null })
    expect(coalesced.title(id, 'Sign in to GitHub')).toBe(true)
    expect(coalesced.title(id, 'Sign in to GitHub')).toBe(false)
    expect(coalesced.favicon(id, icon)).toBe(true)
    expect(fs.existsSync(coalescedFile)).toBe(false)
    coalesced.flushSync()
    expect(new BrowserHistory(coalescedFile).list()[0]).toMatchObject({ id, title: 'Sign in to GitHub', faviconUrl: icon })
  })

  it('extracts a compact 32px frame from oversized .ico files and falls back to bounded <head> icon scanning', async () => {
    const icon = multiFrameIcon([256, 32])
    const encoded = await readBrowserFavicon('https://www.bilibili.com/favicon.ico', async () => new Response(icon.bytes, { status: 200, headers: { 'content-type': 'image/vnd.microsoft.icon' } }))
    expect(encoded).toMatch(/^data:image\/(?:png|x-icon);base64,/u)
    const output = Buffer.from(encoded!.split(',')[1]!, 'base64')
    if (encoded!.startsWith('data:image/x-icon;')) {
      expect(output.readUInt16LE(4)).toBe(1)
      expect(output.subarray(22).equals(icon.target)).toBe(true)
    } else {
      expect([output.readUInt32BE(16), output.readUInt32BE(20)]).toEqual([32, 32])
    }

    const tinyGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    const html = '<!doctype html><html><head><link rel="icon" type="image/gif" sizes="32x32" href="https://cdn.example.com/assets/brand-logo.gif"></head><body>App</body></html>'
    const resolved = await resolveOriginBrowserFavicon('https://www.example.com/chat/123', async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://www.example.com/favicon.ico') return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
      if (url === 'https://www.example.com/') return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (url === 'https://cdn.example.com/assets/brand-logo.gif') return new Response(tinyGif, { status: 200, headers: { 'content-type': 'image/gif' } })
      return new Response('Unexpected', { status: 500 })
    })
    expect(resolved).toMatch(/^data:image\/(?:png|gif);base64,/u)

    const visited: string[] = []
    let cancelled = false
    const oversizedHtml = '<head>' + '页'.repeat(24_000) + '<link rel="icon" href="/late.png"></head>'
    const bounded = await resolveOriginBrowserFavicon('https://reader.example/article', async input => {
      const url = String(input); visited.push(url)
      if (url.endsWith('/favicon.ico')) return new Response(null, { status: 404 })
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(oversizedHtml)) },
        cancel() { cancelled = true },
      }), { headers: { 'content-type': 'text/html' } })
    })
    expect(bounded).toBeUndefined()
    expect(visited).toEqual(['https://reader.example/favicon.ico', 'https://reader.example/'])
    expect(cancelled).toBe(true)
  })
})

describe('BrowserUserPreferencesStore validation and fault isolation', () => {
  beforeEach(() => {
    storageMocks.interceptConfig = true
    storageMocks.root = 'F:/profile'
    storageMocks.document = { status: 'absent' }
    storageMocks.write.mockClear()
  })
  afterEach(() => {
    storageMocks.interceptConfig = false
  })

  it('preserves existing login behavior and unknown stored fields while editing one preference', () => {
    const store = new BrowserUserPreferencesStore('F:/profile/browser-preferences.json', () => 'en-US')
    expect(store.get()).toEqual({ searchEngine: 'google', autoFitWidth: false, requireOsAuthForAutofill: process.platform === 'win32' || process.platform === 'darwin', retainSession: true, openLinksInPanel: true, allowedOrigins: [] })
    const selected = process.platform === 'win32' ? 'F:/selected/index.html' : '/selected/index.html'
    storageMocks.document = { status: 'valid', parsed: { schemaVersion: 1, retainSession: true, openLinksInPanel: true, allowedOrigins: [], localFiles: [selected], futurePreference: { exact: 'kept' } } }
    store.set({ retainSession: false, allowedOrigins: ['https://EXAMPLE.com/'] })
    expect(storageMocks.document).toMatchObject({ parsed: { retainSession: false, allowedOrigins: ['https://example.com'], localFiles: [selected], futurePreference: { exact: 'kept' } } })
    expect(store.hasLocalFile(selected)).toBe(true)
    expect(store.hasLocalFile(selected.toUpperCase())).toBe(process.platform === 'win32')
    expect(store.hasLocalFile(path.resolve('unselected', 'secrets.txt'))).toBe(false)
  })

  it('does not overwrite unsupported versions or invalid site rules and retains download preferences', () => {
    const store = new BrowserUserPreferencesStore('F:/profile/browser-preferences.json')
    expect(() => store.set({ allowedOrigins: ['https://example.com/private'] })).toThrow('不包含路径')
    expect(() => store.set({ allowedOrigins: ['file:///C:/private.txt'] })).toThrow()
    expect(storageMocks.write).not.toHaveBeenCalled()
    store.set({ downloadDirectory: path.resolve('chosen-downloads'), askBeforeDownload: true })
    store.set({ openLinksInPanel: false })
    expect(store.get()).toMatchObject({ downloadDirectory: path.resolve('chosen-downloads'), askBeforeDownload: true, retainSession: true })
    storageMocks.write.mockClear()
    storageMocks.document = { status: 'valid', parsed: { schemaVersion: 2, future: true } }
    expect(() => store.set({ openLinksInPanel: false })).toThrow('version_unsupported')
    expect(storageMocks.write).not.toHaveBeenCalled()
  })

  it('uses healthy site and file grants while preserving malformed sibling settings', () => {
    const file = path.resolve('existing.html'), picked = path.resolve('picked.html')
    const invalidOrigins = ['https://invalid.example/private', { unknown: true }]
    const raw = { schemaVersion: 1, retainSession: 'invalid', openLinksInPanel: false,
      allowedOrigins: ['https://allowed.example', ...invalidOrigins], localFiles: [file, { malformed: true }] }
    storageMocks.document = { status: 'valid', parsed: raw }
    const store = new BrowserUserPreferencesStore('F:/profile/browser-preferences.json')
    expect(store.get()).toMatchObject({ allowedOrigins: ['https://allowed.example'], retainSession: true, openLinksInPanel: false, unavailable: ['retainSession', 'allowedOrigins'] })
    expect(store.websitePolicy()).toEqual({ origins: ['https://allowed.example'], restricted: true })
    expect(store.hasLocalFile(file)).toBe(true)
    expect(store.hasLocalFile(picked)).toBe(false)
    store.grantLocalFile(picked)
    store.set({ askBeforeDownload: false, downloadDirectory: path.resolve('downloads') })
    expect(storageMocks.document.parsed).toMatchObject({ ...raw, localFiles: [...raw.localFiles, picked], askBeforeDownload: false })
    expect(store.hasLocalFile(picked)).toBe(true)
    expect(() => store.set({ allowedOrigins: ['https://new.example', 'https://invalid.example/private'] })).toThrow()
    store.set({ allowedOrigins: [] })
    expect(store.websitePolicy()).toEqual({ origins: [], restricted: false })
    expect(storageMocks.document.parsed).toMatchObject({ unreadableAllowedOrigins: invalidOrigins, retainSession: 'invalid' })
  })

  it.each([{ allowedOrigins: ['invalid'] }, { allowedOrigins: { unknown: true } }])('never treats an unreadable website policy as unrestricted (%j)', ({ allowedOrigins }) => {
    const raw = { schemaVersion: 1, retainSession: true, openLinksInPanel: true, allowedOrigins, localFiles: [] }
    storageMocks.document = { status: 'valid', parsed: raw }
    const store = new BrowserUserPreferencesStore('F:/profile/browser-preferences.json')
    expect(store.websitePolicy()).toEqual({ origins: [], restricted: true })
    expect(store.set({ openLinksInPanel: false })).toMatchObject({ openLinksInPanel: false, unavailable: ['allowedOrigins'] })
    expect(storageMocks.document.parsed).toMatchObject({ allowedOrigins })
  })

  it.each(['zh', 'ZH-CN', 'zh-TW', 'zh-HK', 'en-GB', 'fr'])('projects healthy and damaged fields independently for %s', locale => {
    const store = new BrowserUserPreferencesStore('prefs.json', () => locale)
    const searchEngine = /^zh/i.test(locale) ? 'bing' : 'google'
    expect(store.get()).toMatchObject({ searchEngine, autoFitWidth: false })
    expect(store.get().unavailable).toBeUndefined()
    const parsed = { schemaVersion: 1, retainSession: true, openLinksInPanel: true, allowedOrigins: [], searchEngine: 'future', autoFitWidth: 0 }
    storageMocks.document = { status: 'valid', parsed }
    expect(store.set({ askBeforeDownload: true })).toMatchObject({ searchEngine, autoFitWidth: false, unavailable: ['searchEngine', 'autoFitWidth'] })
    expect(storageMocks.document.parsed).toMatchObject(parsed)
    for (const engine of ['google', 'baidu', 'bing', 'duckduckgo'] as const) {
      store.set({ searchEngine: engine, autoFitWidth: true })
      expect(store.get()).toMatchObject({ searchEngine: engine, autoFitWidth: true })
      expect(store.get().unavailable).toBeUndefined()
    }
  })
})

describe('BrowserDevelopmentServers and workspace-scoped development port', () => {
  function portFixture() {
    const sessions: TerminalWorkbenchSession[] = []
    const listeners = new Set<(state: TerminalWorkbenchState) => void>()
    const getState = () => ({ enabled: true, revision: 1, sessions })
    const terminals = {
      getState,
      create: vi.fn(async (input: { cwd?: string; title?: string }, authority?: { assertCurrent(): void }) => {
        authority?.assertCurrent()
        sessions.push({ id: `terminal-${sessions.length}`, title: input.title!, cwd: input.cwd!, shell: 'pwsh', status: 'running', createdAt: 1, outputBytes: 2, exitCode: null, error: null, canClose: true })
        return getState()
      }),
      readOutput: vi.fn(async (id: string, offset: number) => ({ id, offset, nextOffset: offset + 2, totalBytes: 2, data: new Uint8Array([79, 75]) })),
      subscribe: (listener: (state: TerminalWorkbenchState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const source = JSON.stringify({ scripts: { dev: 'vite' }, hongbaoshu: { previewServers: { '前端预览': 'dev' } } })
    const readPackage = vi.fn(async (scope: ExtensionWorkbenchScope) => ({ workspacePath: scope.workspacePath!, source }))
    const servers = new BrowserDevelopmentServers(() => terminals)
    installBrowserDevelopmentPort({ servers, terminals: () => terminals, readPackage, isEnabled: () => true })
    const scope = (workspacePath: string, controller = new AbortController()): ExtensionWorkbenchScope => ({ installationId: 'bound-installation', sessionId: 'session', workspaceId: 'workspace', workspacePath, access: 'read-write', signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() })
    return { terminals, readPackage, source, scope, listeners, sessions, port: getBrowserDevelopmentPort(), publish: () => { for (const listener of listeners) listener(getState()) } }
  }

  it('lists only explicitly configured preview services backed by existing package scripts and prevents duplicate starts', async () => {
    const emptyOwner = new BrowserDevelopmentServers(() => undefined)
    const baseScripts = { dev: 'vite', 'dev:api': 'node server.mjs', build: 'tsc', check: 'eslint .', 'benchmark:ui': 'node bench.mjs' }
    expect(emptyOwner.list('F:/project', JSON.stringify({ scripts: baseScripts }))).toEqual([])
    expect(emptyOwner.list('F:/project', JSON.stringify({ scripts: baseScripts, hongbaoshu: { previewServers: { API: 'dev:api', '前端预览': 'dev', Missing: 'missing', Invalid: false, Inherited: 'toString' } } })).map(({ name }) => name)).toEqual(['API', '前端预览'])

    const sessions: TerminalWorkbenchSession[] = []
    const create = vi.fn(async (input: { title?: string; cwd?: string; command?: string }) => {
      sessions.push({ id: 'terminal-1', title: input.title!, cwd: input.cwd!, shell: 'pwsh.exe', status: 'running', createdAt: 1, outputBytes: 0, exitCode: null, error: null, canClose: true })
      return { enabled: true, revision: 1, sessions }
    })
    const owner = new BrowserDevelopmentServers(() => ({ create, getState: () => ({ enabled: true, revision: 1, sessions }) }))
    const script = "dev'$(unsafe)"
    const hongbaoshu = { previewServers: { '前端预览': script } }
    const scripts = { [script]: 'vite --port 5179', build: 'tsc' }
    const source = JSON.stringify({ packageManager: 'pnpm@10.0.0', scripts, hongbaoshu })
    const [selected] = owner.list('F:/project', source)
    expect(selected).toMatchObject({ name: '前端预览', port: 5179 })
    const first = owner.start('F:/project', source, selected.id)
    const duplicate = owner.start('F:/project', source, selected.id)
    await expect(owner.start('F:/project', JSON.stringify({ scripts }), selected.id)).rejects.toThrow('定义已经变化')
    await expect(Promise.all([first, duplicate])).resolves.toEqual([{ terminalId: 'terminal-1' }, { terminalId: 'terminal-1' }])
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toMatchObject({ cwd: 'F:/project', title: '开发服务 · 前端预览', command: expect.stringContaining("'dev''$(unsafe)'") })
    expect(create.mock.calls[0][0].command).not.toContain('vite')
    expect(owner.list('F:/project', source).find((entry) => entry.id === selected.id)).toMatchObject({ terminalId: 'terminal-1', status: 'running' })
    await expect(owner.start('F:/project', JSON.stringify({ packageManager: 'pnpm@10.0.0', scripts: { [script]: 'changed script' }, hongbaoshu }), selected.id)).rejects.toThrow('定义已经变化')
    expect(create).toHaveBeenCalledOnce()
  })

  it('scopes output and events to the bound workspace, rechecks bound lifetimes and blocks read-only launches', async () => {
    const f = portFixture(), a = f.scope('F:/a'), b = f.scope('F:/b')
    const first = await f.port.start(a, (await f.port.list(a))[0].id)
    const other = await f.port.start(b, (await f.port.list(b))[0].id)
    const events = vi.fn(), unsubscribe = f.port.subscribe(a, events)
    f.publish()
    expect(events.mock.calls.at(-1)?.[0].sessions.map((item: TerminalWorkbenchSession) => item.id)).toEqual([first.terminalId])
    expect(await f.port.readOutput(a, first.terminalId, 0)).toMatchObject({ data: [79, 75] })
    await expect(f.port.readOutput(a, other.terminalId, 0)).rejects.toThrow('out_of_scope')
    await expect(f.port.readOutput(a, 'ordinary-user-terminal', 0)).rejects.toThrow('out_of_scope')
    expect(f.terminals.readOutput).toHaveBeenCalledOnce()
    unsubscribe()
    expect(f.listeners.size).toBe(0)

    const f2 = portFixture(), controller = new AbortController(), scope = f2.scope('F:/a', controller)
    const selected = (await f2.port.list(scope))[0]
    f2.readPackage.mockImplementationOnce(async () => { controller.abort(new Error('view_closed')); return { workspacePath: 'F:/a', source: f2.source } })
    await expect(f2.port.start(scope, selected.id)).rejects.toThrow('view_closed')
    expect(f2.terminals.create).not.toHaveBeenCalled()
    const next = new AbortController(), active = f2.scope('F:/a', next)
    const started = await f2.port.start(active, (await f2.port.list(active))[0].id)
    const listener = vi.fn(); f2.port.subscribe(active, listener)
    f2.terminals.readOutput.mockImplementationOnce(async (id, offset) => { next.abort(new Error('view_closed')); return { id, offset, nextOffset: offset + 1, totalBytes: 1, data: new Uint8Array([79]) } })
    await expect(f2.port.readOutput(active, started.terminalId, 0)).rejects.toThrow('view_closed')
    expect(f2.listeners.size).toBe(0)
    f2.publish()
    expect(listener).not.toHaveBeenCalled()

    const f3 = portFixture(), readonlyScope = { ...f3.scope('F:/a'), access: 'read' as const }
    const scripts = await f3.port.list(readonlyScope)
    await expect(f3.port.start(readonlyScope, scripts[0].id)).rejects.toThrow('read_only')
    expect(f3.terminals.create).not.toHaveBeenCalled()
  })
})
