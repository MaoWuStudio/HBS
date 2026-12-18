// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { describe, test } from 'node:test'
import { VideoStudioBridge, formatTimeRangeQuoteText } from '../src/bridge.ts'
import { resolveExport, sameMedia } from '../src/managedMedia.ts'
import { createHbsRangeMp4Source, selectPreviewAssetStream } from '../src/playback/rangeMp4Source.ts'
import type {
  HbsMediaPreviewEvent,
  HbsPluginFileLease,
  HbsWorkspaceSlotsSnapshot,
  VideoStudioChangedEvent,
} from '../src/types.ts'

describe('VideoStudioBridge host protocol and managed media', () => {
  interface PostedMessage {
    readonly message: Record<string, unknown>
    readonly targetOrigin: string
  }

  function createFakeBrowserEnv() {
    const listeners = new Set<(event: MessageEvent<unknown>) => void>()
    const posted: PostedMessage[] = []
    const styleProps = new Map<string, string>()
    const dataset: Record<string, string> = {}

    const fakeParent = {
      postMessage(message: unknown, targetOrigin: string) {
        posted.push({ message: message as Record<string, unknown>, targetOrigin })
      },
    }

    const fakeWindow = {
      addEventListener(type: string, fn: (event: MessageEvent<unknown>) => void) {
        if (type === 'message') listeners.add(fn)
      },
      removeEventListener(type: string, fn: (event: MessageEvent<unknown>) => void) {
        if (type === 'message') listeners.delete(fn)
      },
    }

    const fakeDocument = {
      documentElement: {
        dataset,
        style: {
          setProperty(name: string, value: string) {
            styleProps.set(name, value)
          },
        },
      },
    }

    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevParent = (globalThis as Record<string, unknown>).parent
    const prevDocument = (globalThis as Record<string, unknown>).document

    Object.assign(globalThis, { window: fakeWindow, parent: fakeParent, document: fakeDocument })

    const dispatchFromHost = (data: unknown, source: unknown = fakeParent) => {
      const event = { data, source } as MessageEvent<unknown>
      for (const listener of listeners) listener(event)
    }

    const restore = () => {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
      if (prevParent === undefined) delete (globalThis as Record<string, unknown>).parent
      else (globalThis as Record<string, unknown>).parent = prevParent
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDocument
    }

    return { posted, styleProps, dataset, fakeParent, dispatchFromHost, restore }
  }

  test('VideoStudioBridge validates source, syncs ui-environment, enforces per-project monotonic revisions, and handles workbench events', () => {
    const env = createFakeBrowserEnv()
    try {
      let readyCount = 0
      const changedEvents: VideoStudioChangedEvent[] = []
      const slotSnapshots: HbsWorkspaceSlotsSnapshot[] = []
      const droppedBatches: HbsPluginFileLease[][] = []
      const previewEvents: HbsMediaPreviewEvent[] = []
      let lastRoute: { params: Record<string, string>; active: boolean } | null = null

      const bridge = new VideoStudioBridge({
        onReady: () => {
          readyCount += 1
        },
        onRouteContext: (params, active) => {
          lastRoute = { params, active }
        },
        onChanged: event => {
          changedEvents.push(event)
        },
        onWorkspaceSlotsChanged: snapshot => {
          slotSnapshots.push(snapshot)
        },
        onFileLeasesDropped: leases => {
          droppedBatches.push(leases)
        },
        onMediaPreviewEvent: event => {
          previewEvents.push(event)
        },
        onError: () => {},
      })

      env.dispatchFromHost({ channel: 'hbs:app-ready', capabilities: { pluginServiceV1: 'read-write' } }, {})
      assert.equal(readyCount, 0)
      assert.equal(bridge.ready, false)

      env.dispatchFromHost({
        channel: 'hbs:app-ready',
        capabilities: {
          pluginServiceV1: 'read-write',
          fileLeasesV1: 'read-write',
          workspaceSlotsV1: 'read-write',
          modalityV1: ['tts', 'stt', 'image', 'video'],
          mediaPreviewV1: 'read-write',
          browserV1: 'read-write',
          actionProposalsV1: 'read-write',
          conversationDraftsV1: 'attach-references',
        },
        workspaceId: 'ws-1',
        workspaceName: '测试工作区',
      })
      assert.equal(readyCount, 1)
      assert.equal(bridge.ready, true)
      assert.equal(bridge.hasPluginService(), true)
      assert.equal(bridge.hasModality('tts'), true)
      assert.equal(bridge.hasModality('live-voice'), false)

      env.dispatchFromHost({
        channel: 'hbs:ui-environment',
        theme: 'dark',
        language: 'zh-CN',
        tokens: { '--app-bg': '#0F1115', '--accent': '#D6764E', ignoredKey: 'nope' },
      })
      assert.equal(env.dataset.theme, 'dark')
      assert.equal(env.styleProps.get('--app-bg'), '#0F1115')
      assert.equal(env.styleProps.get('--accent'), '#D6764E')
      assert.equal(env.styleProps.has('ignoredKey'), false)

      env.dispatchFromHost({
        channel: 'hbs:app-context',
        context: { active: true, queryParams: { projectId: 'p-1', bad: 123 } },
      })
      assert.deepEqual(lastRoute, { params: { projectId: 'p-1' }, active: true })

      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'pluginServiceV1',
        value: { server: 'video-engine', topic: 'video-studio.changed', revision: 5, payload: { projectId: 'p-1' } },
      })
      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'pluginServiceV1',
        value: { server: 'video-engine', topic: 'video-studio.changed', revision: 4, payload: { projectId: 'p-1' } },
      })
      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'pluginServiceV1',
        value: { server: 'video-engine', topic: 'video-studio.changed', revision: 5, payload: { projectId: 'p-1' } },
      })
      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'pluginServiceV1',
        value: { server: 'video-engine', topic: 'video-studio.changed', revision: 1, payload: { projectId: 'p-2' } },
      })
      assert.equal(changedEvents.length, 2)
      assert.equal(changedEvents[0]?.projectId, 'p-1')
      assert.equal(changedEvents[0]?.revision, 5)
      assert.equal(changedEvents[1]?.projectId, 'p-2')
      assert.equal(changedEvents[1]?.revision, 1)

      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'workspaceSlotsV1',
        value: {
          slotId: 'video.studio',
          activeProjectId: 'proj-a',
          panelOpen: true,
          items: [
            {
              id: 'proj-a',
              name: '项目 A',
              rootCount: 1,
              primaryPathLabel: 'F:/demo',
              pathSummary: 'F:/demo',
              available: true,
              pinned: false,
            },
          ],
        },
      })
      assert.equal(slotSnapshots.length, 1)
      assert.equal(slotSnapshots[0]?.activeProjectId, 'proj-a')

      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'fileLeasesV1',
        value: {
          type: 'dropped',
          leases: [
            {
              leaseId: 'lease-1',
              name: 'clip.mp4',
              size: 4096,
              mtimeMs: 1_700_000_000_000,
              mimeType: 'video/mp4',
              streamUrl: 'hbs-extension://tok/__file-lease/lease-1?lease=n',
            },
          ],
        },
      })
      assert.equal(droppedBatches.length, 1)
      assert.equal(droppedBatches[0]?.[0]?.leaseId, 'lease-1')

      env.dispatchFromHost({
        channel: 'hbs:workbench-changed',
        capability: 'mediaPreviewV1',
        value: {
          type: 'quote',
          sessionId: 'sess-1',
          itemId: 'item-1',
          timeRange: { startSec: 12.5, endSec: 18, label: '高光转折' },
        },
      })
      assert.equal(previewEvents.length, 1)
      assert.equal(previewEvents[0]?.type, 'quote')

      bridge.destroy()
    } finally {
      env.restore()
    }
  })

  test('VideoStudioBridge request wrappers emit aligned host postMessage envelopes', async () => {
    const env = createFakeBrowserEnv()
    try {
      const bridge = new VideoStudioBridge({
        onReady: () => {},
        onRouteContext: () => {},
        onChanged: () => {},
        onError: () => {},
      })

      const replyLast = (value: unknown) => {
        const last = env.posted[env.posted.length - 1]
        assert.ok(last)
        env.dispatchFromHost({
          channel: 'hbs:app-result',
          requestId: last.message.requestId,
          result: { ok: true, value },
        })
      }

      const listPromise = bridge.callVideoEngine('video_workspace', 'list_projects')
      assert.deepEqual(env.posted[0]?.message, {
        channel: 'hbs:app',
        type: 'plugin-service:call',
        requestId: '1',
        server: 'video-engine',
        tool: 'video_workspace',
        args: { action: 'list_projects' },
      })
      replyLast({ structuredContent: { ok: true, value: [{ projectId: 'p-1', title: 'Demo', revision: 1 }] } })
      assert.deepEqual(await listPromise, [{ projectId: 'p-1', title: 'Demo', revision: 1 }])

      const urlPromise = bridge.resolveSlotAssetUrl({ id: 'proj-1', relativePath: 'media/source.mp4' })
      assert.deepEqual(env.posted[1]?.message, {
        channel: 'hbs:app',
        type: 'workspace-slots:request',
        requestId: '2',
        action: { type: 'resolve-asset-url', id: 'proj-1', relativePath: 'media/source.mp4', slotId: 'video.studio' },
      })
      replyLast('hbs-extension://tok/__slot-asset/proj-1/0/media/source.mp4?lease=n')
      assert.equal(await urlPromise, 'hbs-extension://tok/__slot-asset/proj-1/0/media/source.mp4?lease=n')

      const quotePromise = bridge.quoteTimeRange(
        { startSec: 12.5, endSec: 18, label: '高光片段', assetLabel: '主轨' },
        'side',
      )
      assert.equal(env.posted[2]?.message.type, 'conversation-drafts:insert-text')
      assert.equal(env.posted[2]?.message.destination, 'side')
      assert.equal(env.posted[2]?.message.text, '[主轨 · 00:12.5–00:18 · 高光片段]')
      replyLast({ scope: 'side', sessionId: 's-1', status: 'delivered' })
      assert.equal((await quotePromise).status, 'delivered')

      const proposalPromise = bridge.proposeCreatorDraft({
        type: 'action-proposals:create',
        title: '送至创作者草稿箱',
        summary: 'bilibili · Demo',
        actionLabel: '创建平台草稿',
        payload: { kind: 'creator-draft', projectId: 'p-1', platform: 'bilibili' },
      })
      assert.equal(env.posted[3]?.message.type, 'action-proposals:create')
      assert.equal(env.posted[3]?.message.actionLabel, '创建平台草稿')
      replyLast({ proposalId: 'prop-1' })
      await proposalPromise

      const media = {
        url: 'hbs-extension://tok/__plugin-data/media/clip.mp4',
        name: 'Movie',
        byteLength: 2048,
        revision: 'sha256:' + 'a'.repeat(64),
      }
      const delivery = bridge.attachMediaExport(media)
      assert.deepEqual(env.posted.at(-1)?.message, {
        type: 'conversation-drafts:attach-media',
        destination: 'side',
        channel: 'hbs:app',
        requestId: '5',
        ...media,
      })
      replyLast({ scope: 'side', sessionId: 's-1', status: 'delivered' })
      assert.equal((await delivery).status, 'delivered')

      assert.equal(formatTimeRangeQuoteText({ startSec: 65 }), '[01:05]')
      assert.throws(() => formatTimeRangeQuoteText({ startSec: 10, endSec: 5 }))

      bridge.destroy()
    } finally {
      env.restore()
    }
  })

  test('relink compares complete streams independent of chunk boundaries and resolves only host-scoped slot exports', async t => {
    let last = 4
    let mode: 'stream' | 'head' = 'stream'
    let status = 404
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (mode === 'head') {
        return new Response(null, { status, headers: { 'content-length': '4' } })
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            const chunks = url === 'original' ? [[1], [2, 3, 4]] : [[1, 2], [3], [last]]
            for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk))
            controller.close()
          },
        }),
      )
    })
    const file = { name: 'source.mp4', size: 4, leaseId: 'new', streamUrl: 'new', mimeType: 'video/mp4', mtimeMs: 1 }
    assert.equal(await sameMedia('original', file), true)
    last = 5
    assert.equal(await sameMedia('original', file), false)
    assert.equal(await sameMedia('original', { ...file, size: 5 }), false)

    const slot = { id: 'project', slotId: 'video.studio', rootIndex: 0, relativePath: 'delivery/track.wav' }
    const job = {
      jobId: 'job',
      projectId: 'project',
      status: 'completed',
      kind: 'build_seam_audition_plan',
      result: { artifact: { path: 'another/track.wav', name: 'Track', kind: 'audio', byteLength: 4 } },
    }
    let scoped = false
    const bridge = {
      callVideoEngine: async () => (scoped ? { ...job, preview: { slot } } : job),
      resolveSlotAssetUrl: async (input: unknown) => {
        assert.deepEqual(input, slot)
        return 'hbs-extension://document/__slot-asset/delivery/track.wav?lease=issued'
      },
    } as unknown as VideoStudioBridge
    await assert.rejects(resolveExport(bridge, 'project', 'job'))
    scoped = true
    await assert.rejects(resolveExport(bridge, 'other', 'job'))
    mode = 'head'
    await assert.rejects(resolveExport(bridge, 'project', 'job'))
    status = 200
    const media = await resolveExport(bridge, 'project', 'job')
    assert.equal(media.path, slot.relativePath)
    assert.equal(media.mimeType, 'audio/wav')
  })
})

describe('rangeMp4Source HTTP Range streaming and preview stream selection', () => {
  async function startRangeServer(bytes: Uint8Array) {
    const ranges: string[] = []
    const server = http.createServer((req, res) => {
      const range = req.headers.range
      if (typeof range === 'string') {
        ranges.push(range)
        const match = /^bytes=(\d+)-(\d*)$/u.exec(range.trim())
        if (!match) {
          res.writeHead(416, { 'content-range': `bytes */${bytes.byteLength}` })
          res.end()
          return
        }
        const start = Number(match[1])
        const end = match[2] ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1
        if (start > end || start >= bytes.byteLength) {
          res.writeHead(416, { 'content-range': `bytes */${bytes.byteLength}` })
          res.end()
          return
        }
        const slice = bytes.subarray(start, end + 1)
        res.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
          'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
          'content-length': String(slice.byteLength),
        })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(bytes.byteLength) })
      res.end(bytes)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return {
      url: `http://127.0.0.1:${address.port}/sample.mp4`,
      ranges,
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
    }
  }

  function patternByte(index: number): number {
    return ((index >>> 16) ^ (index >>> 8) ^ index) & 0xff
  }

  test('createHbsRangeMp4Source reads exact byte slices via reader.read(size, { at }) with LRU caching and eviction', async () => {
    const payload = new Uint8Array(64 * 1024)
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 31 + 7) & 0xff
    }
    const server = await startRangeServer(payload)
    try {
      const source = createHbsRangeMp4Source(server.url, payload.byteLength, {
        prefetchChunkBytes: 8 * 1024,
        maxCacheBytes: 16 * 1024,
      })
      assert.equal(source.kind, 'file')
      assert.equal(await source.getSize(), payload.byteLength)

      const reader = await source.createReader()
      const sliceA = new Uint8Array(await reader.read(1024, { at: 500 }))
      assert.deepEqual(sliceA, payload.subarray(500, 1524))
      assert.equal(source.stats().networkRequests, 1)

      const sliceB = new Uint8Array(await reader.read(2048, { at: 2000 }))
      assert.deepEqual(sliceB, payload.subarray(2000, 4048))
      assert.equal(source.stats().networkRequests, 1)
      assert.equal(source.stats().cacheHits, 1)

      const cross = new Uint8Array(await reader.read(4096, { at: 7000 }))
      assert.deepEqual(cross, payload.subarray(7000, 11096))
      assert.equal(source.stats().networkRequests, 2)

      const seq = new Uint8Array(await reader.read(512))
      assert.deepEqual(seq, payload.subarray(11096, 11608))

      const far = new Uint8Array(await reader.read(1024, { at: 32 * 1024 }))
      assert.deepEqual(far, payload.subarray(32 * 1024, 32 * 1024 + 1024))
      assert.ok(source.stats().cachedBytes <= 16 * 1024)

      const tail = new Uint8Array(await reader.read(4096, { at: payload.byteLength - 300 }))
      assert.equal(tail.byteLength, 300)
      assert.deepEqual(tail, payload.subarray(payload.byteLength - 300))

      const empty = new Uint8Array(await reader.read(1024, { at: payload.byteLength }))
      assert.equal(empty.byteLength, 0)

      await reader.close()
      assert.equal(source.stats().cachedBytes, 0)
    } finally {
      await server.close()
    }
  })

  test('createHbsRangeMp4Source fulfills > 30 MiB non-EOF reads via paged requests with zero short read; only EOF short-reads', async () => {
    const MiB = 1024 * 1024
    const totalSize = 36 * MiB
    const pageSize = 1 * MiB
    const maxCacheBytes = 4 * MiB
    const requestedLengths: number[] = []

    const source = createHbsRangeMp4Source('hbs-extension://tok/__file-lease/big36m?lease=1', totalSize, {
      prefetchChunkBytes: pageSize,
      maxCacheBytes,
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers)
        const range = headers.get('range') ?? ''
        const match = /^bytes=(\d+)-(\d+)$/u.exec(range)
        assert.ok(match, `Expected Range header, got: ${range}`)
        const start = Number(match[1])
        const end = Math.min(totalSize - 1, Number(match[2]))
        const len = end - start + 1
        requestedLengths.push(len)
        const buf = new Uint8Array(len)
        for (let i = 0; i < len; i += 1) buf[i] = patternByte(start + i)
        return new Response(buf, {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${totalSize}`, 'content-length': String(len) },
        })
      },
    })

    const reader = await source.createReader()
    const header = new Uint8Array(await reader.read(4096, { at: 0 }))
    assert.equal(header.byteLength, 4096)
    assert.equal(source.stats().cachedBytes, pageSize)

    const readOffset = 512 * 1024 + 123
    const readSize = 32 * MiB
    const result = new Uint8Array(await reader.read(readSize, { at: readOffset }))
    assert.equal(result.byteLength, readSize)
    assert.ok(requestedLengths.length >= 32)
    assert.ok(requestedLengths.every(len => len <= pageSize))
    assert.ok(source.stats().cacheHits >= 1)
    assert.ok(source.stats().cachedBytes <= maxCacheBytes)

    for (const rel of [0, 1, 512 * 1024 - 123, pageSize, 16 * MiB, 31 * MiB + 777, readSize - 1]) {
      assert.equal(result[rel], patternByte(readOffset + rel), `Mismatch at relative offset ${rel}`)
    }

    const eofSlice = new Uint8Array(await reader.read(8 * MiB, { at: 35 * MiB }))
    assert.equal(eofSlice.byteLength, 1 * MiB)
    assert.equal(eofSlice[0], patternByte(35 * MiB))
    assert.equal(eofSlice[eofSlice.byteLength - 1], patternByte(totalSize - 1))

    await reader.close()
    source.close()
  })

  test('createHbsRangeMp4Source streams HTTP 200 responses that ignore Range without buffering the whole video', async () => {
    const MiB = 1024 * 1024
    const simulatedFileSize = 100 * MiB
    const streamChunkSize = 16 * 1024
    let producedBytes = 0
    let streamCancelled = false
    let requestAborted = false

    const source = createHbsRangeMp4Source('hbs-extension://tok/__file-lease/no-range?lease=1', simulatedFileSize, {
      prefetchChunkBytes: 64 * 1024,
      maxCacheBytes: 256 * 1024,
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          requestAborted = true
        })
        let emittedOffset = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emittedOffset >= simulatedFileSize) {
              controller.close()
              return
            }
            const len = Math.min(streamChunkSize, simulatedFileSize - emittedOffset)
            const chunk = new Uint8Array(len)
            for (let i = 0; i < len; i += 1) chunk[i] = patternByte(emittedOffset + i)
            emittedOffset += len
            producedBytes += len
            controller.enqueue(chunk)
          },
          cancel() {
            streamCancelled = true
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(simulatedFileSize) },
        })
      },
    })

    const reader = await source.createReader()
    const offset = 128 * 1024
    const size = 64 * 1024
    const slice = new Uint8Array(await reader.read(size, { at: offset }))
    assert.equal(slice.byteLength, size)
    for (const rel of [0, 123, 32768, size - 1]) assert.equal(slice[rel], patternByte(offset + rel))
    assert.equal(streamCancelled, true)
    assert.equal(requestAborted, true)
    assert.ok(producedBytes <= 256 * 1024, `Expected <= 256 KiB produced from 100 MiB stream, got ${producedBytes}`)

    await reader.close()
    source.close()
  })

  test('createHbsRangeMp4Source reads real MP4 boxes over HTTP 206, enforces errors/AbortSignal/host blocking, and selects proxy/original stream', async () => {
    const samplePath = path.resolve('.tmp/test-artifacts/video-b234-dec11/source.mp4')
    let realMp4: Uint8Array
    try {
      realMp4 = new Uint8Array(await fs.readFile(samplePath))
    } catch {
      realMp4 = new Uint8Array(128 * 1024)
      realMp4.set([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0)
    }
    const server = await startRangeServer(realMp4)
    try {
      const source = createHbsRangeMp4Source(server.url, realMp4.byteLength, {
        prefetchChunkBytes: 32 * 1024,
        maxCacheBytes: 128 * 1024,
      })
      const reader = await source.createReader()
      const full = new Uint8Array(await reader.read(30 * 1024 * 1024, { at: 0 }))
      assert.equal(full.byteLength, realMp4.byteLength)
      assert.equal(new TextDecoder().decode(full.subarray(4, 8)), 'ftyp')
      assert.deepEqual(full, realMp4)
      assert.ok(server.ranges.every(r => r.startsWith('bytes=')))
      await reader.close()
      source.close()
      assert.equal(source.stats().closed, true)
    } finally {
      await server.close()
    }

    const source500 = createHbsRangeMp4Source('hbs-extension://token-1/__file-lease/abc?lease=1', 4096, {
      fetchImpl: async () => new Response(null, { status: 500 }),
    })
    const r500 = await source500.createReader()
    await assert.rejects(() => r500.read(128, { at: 0 }), /状态码 500/)
    await r500.close()

    const ac = new AbortController()
    const sourceAbort = createHbsRangeMp4Source('hbs-extension://token-1/__file-lease/abc?lease=1', 4096, {
      signal: ac.signal,
      fetchImpl: async () => new Response(new Uint8Array(1024), { status: 206 }),
    })
    const rAbort = await sourceAbort.createReader()
    ac.abort()
    await assert.rejects(() => rAbort.read(64, { at: 0 }), { name: 'AbortError' })
    assert.equal(sourceAbort.stats().cachedBytes, 0)

    const externalOrigin = ['https', '://example.com/video.mp4'].join('')
    assert.throws(() => createHbsRangeMp4Source(externalOrigin, 1024), /禁止访问外部网络地址/)

    const asset = {
      assetId: 'asset-main',
      originalStreamUrl: 'hbs-extension://tok/__file-lease/orig?lease=1',
      originalByteLength: 420_000_000,
      proxyStreamUrl: 'hbs-extension://tok/__slot-asset/proj/0/proxies/main_480p.mp4?lease=2',
      proxyByteLength: 8_500_000,
    }
    const proxyMode = selectPreviewAssetStream(asset, 'proxy')
    assert.equal(proxyMode.usedProxy, true)
    assert.equal(proxyMode.streamUrl, asset.proxyStreamUrl)
    assert.equal(proxyMode.byteLength, asset.proxyByteLength)

    const originalMode = selectPreviewAssetStream(asset, 'original')
    assert.equal(originalMode.usedProxy, false)
    assert.equal(originalMode.streamUrl, asset.originalStreamUrl)

    const fallbackOriginal = selectPreviewAssetStream(
      { assetId: 'asset-broll', originalStreamUrl: 'hbs-extension://tok/__file-lease/broll?lease=3', originalByteLength: 12_000_000 },
      'proxy',
    )
    assert.equal(fallbackOriginal.usedProxy, false)
  })
})
