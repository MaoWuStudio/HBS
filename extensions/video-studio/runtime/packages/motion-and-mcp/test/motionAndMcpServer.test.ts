// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'esbuild'
import { z } from 'zod'
import { parseCompiledTimeline, parseEditIntent } from '../../contracts-store/src/index.ts'
import { probeVideoEncoders, resolveMediaToolchain } from '../../media-facts/src/index.ts'
import {
  browserRasterizer,
  builtinTemplates,
  configureHtml,
  mergeParams,
  motionTokens,
  readSubject,
  validateMotionHtml,
} from '../src/index.ts'
import { Engine } from '../src/mcp/engine.ts'
import { compositeCard } from '../src/motion/offlineRgbaPipe.ts'
import { sdkShim } from '../src/motion/sdkShim.ts'

const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
const entry = fileURLToPath(new URL('../../../src/server.ts', import.meta.url))
const obj = z.record(z.string(), z.unknown())

describe('offline motion SDK, HTML validation and subject token injection', () => {
  const first = builtinTemplates.get('line-trend-chart')!

  test('structured diagnostics identify external resources, network calls and uncontrolled clocks', () => {
    for (const [extra, code] of [
      ['<script src="https://example.invalid/a.js"></script>', 'EXTERNAL_RESOURCE'],
      ['<link href="//example.invalid/font.css">', 'EXTERNAL_RESOURCE'],
      ['<style>body{background:url(https://example.invalid/bg)}</style>', 'EXTERNAL_RESOURCE'],
      ["<script>fetch('/api')</script>", 'UNSAFE_API'],
      ["<script>eval('x')</script>", 'UNSAFE_API'],
    ]) {
      const result = validateMotionHtml(first.html + extra)
      assert.equal(result.ok, false)
      assert.ok(result.errors.some(e => e.code === code))
    }
    assert.equal(validateMotionHtml('<html></html>').ok, false)
    assert.equal(validateMotionHtml(first.html + '<script>Date.now(); Math.random()</script>').warnings.length, 2)
  })

  test('seeded random is repeatable and seek pauses CSS animations at an absolute time', async () => {
    const animation = { currentTime: 0, pause() {} }
    const sandbox = {
      window: {},
      document: { getAnimations: () => [animation], documentElement: { style: { setProperty() {} } } },
    }
    runInNewContext(sdkShim, sandbox)
    const api = (
      sandbox.window as {
        __hbsStudio: { random: (s: number) => () => number; register(v: unknown): void; seek(n: number): Promise<void> }
      }
    ).__hbsStudio
    const a = api.random(19)
    const b = api.random(19)
    assert.deepEqual([a(), a(), a()], [b(), b(), b()])
    api.register({ schema: { fields: [] }, configure() {}, seek() {} })
    await api.seek(0.25)
    assert.equal(animation.currentTime, 250)
    await api.seek(0.5)
    await api.seek(0.25)
    assert.equal(animation.currentTime, 250)
  })

  test('six offline cards render identical RGBA pixels on non-monotonic repeated seeks', async () => {
    assert.equal(builtinTemplates.size, 6)
    for (const [name, card] of builtinTemplates) {
      const validated = validateMotionHtml(card.html)
      assert.deepEqual(validated.errors, [], name)
      assert.deepEqual(validated.schema, card.schema)
      const spec = { width: 320, height: 180, fps: 30, durationSec: 4 }
      const html = configureHtml(card.html, {}, mergeParams(card.schema, {}), spec)
      const renderer = await browserRasterizer(html, 320, 180)
      try {
        const hashes = new Map<number, string>()
        for (const time of [0.25, 0.5, 1, 0.5, 0.25, 1]) {
          const rgba = await renderer.render(time)
          assert.equal(rgba.length, spec.width * spec.height * 4)
          if (name === 'lower-third-badge') {
            assert.equal(rgba[3], 0)
            assert.ok(rgba.some((v, i) => i % 4 === 3 && v === 255))
          }
          const hash = createHash('sha256').update(rgba).digest('hex')
          if (hashes.has(time)) assert.equal(hash, hashes.get(time), name + ' at ' + time)
          hashes.set(time, hash)
        }
        assert.ok(new Set(hashes.values()).size > 1, '动画应随时间变化：' + name)
      } finally {
        await renderer.close()
      }
    }
  })

  test('workspace subjects, per-card overrides and user-edited table data produce self-contained HTML', async t => {
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'video-subject-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const subjectDir = join(dir, '.hbs', 'subjects', 'brand-gold')
    await mkdir(subjectDir, { recursive: true })
    await writeFile(
      join(subjectDir, 'subject.json'),
      JSON.stringify({ id: 'brand-gold', name: '金色', kind: 'brand', c1: '#e6b454', c2: '#1b1c22', tokens: { '--font-family': 'serif' } }),
    )
    const subject = await readSubject(dir, 'brand-gold')
    const tokens = motionTokens(subject, { '--motion-primary': '#00aaff' })
    assert.equal(tokens['--motion-primary'], '#00aaff')
    assert.equal(tokens['--motion-surface'], '#1b1c22')
    assert.equal(tokens['--motion-font-sans'], 'serif')
    const card = builtinTemplates.get('line-trend-chart')!
    const params = mergeParams(card.schema, { title: '</script><img src=x>', rows: [{ label: 'Q1', v: 10, v2: 15 }] })
    const configured = configureHtml(card.html, tokens, params, { width: 320, height: 180, fps: 30, durationSec: 4 })
    assert.ok(configured.includes('\\u003c/script\\u003e'))
    assert.ok(!configured.includes('</script><img src=x>'))
    assert.throws(() => motionTokens(subject, { '--motion-primary': 'url(https://example.invalid)' }))
    assert.throws(() => mergeParams(card.schema, { rows: [{ v: '数字' }] }))
    const patched = mergeParams(card.schema, { 'rows[0].v': 27 }, params)
    assert.deepEqual(patched.rows, [{ label: 'Q1', v: 27, v2: 15 }])
    assert.deepEqual(params.rows, [{ label: 'Q1', v: 10, v2: 15 }])
    await assert.rejects(readSubject(dir, '../other'))
  })
})

describe('MCP engine durability and single-file stdio integration', () => {
  test('long work receives a durable running receipt before the worker starts', async t => {
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'video-b5-queue-'))
    const engine = new Engine(dir)
    t.after(async () => {
      await engine.close()
      await rm(dir, { recursive: true, force: true })
    })
    const grants = { projects: [], leases: [] }
    engine.create(grants, { projectId: 'p', title: '调度' })
    let started = false
    const start = performance.now()
    const job = engine.launch(engine.access(grants, 'p'), 'check', {}, async ({ signal }) => {
      started = true
      signal.throwIfAborted()
      return { ok: true }
    })
    const elapsed = performance.now() - start
    t.diagnostic('SQLite 入队并返回 running 回执 ' + elapsed.toFixed(2) + ' ms')
    assert.equal(job.status, 'running')
    assert.equal(started, false)
    assert.equal(engine.jobs.get(job.jobId)?.status, 'running')
    engine.cancel(engine.access(grants, 'p'), job.jobId)
    await new Promise<void>(r => setImmediate(r))
    assert.equal(engine.job('p', job.jobId).status, 'cancelled')
  })

  test('closing a detached session drains accepted work; a new engine can read its result', async t => {
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'video-b5-reconnect-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const e = new Engine(dir)
    const grants = { projects: [], leases: [] }
    e.create(grants, { projectId: 'p', title: '后台任务' })
    const job = e.launch(e.access(grants, 'p'), 'render', {}, async w => {
      await wait(10)
      w.signal.throwIfAborted()
      return { ready: true }
    })
    await e.close()
    const reopened = new Engine(dir)
    try {
      assert.deepEqual(reopened.job('p', job.jobId).result, { ready: true })
      assert.ok(reopened.events('p').some(event => event.payload.status === 'completed'))
      assert.deepEqual(reopened.events('p'), [])
    } finally {
      await reopened.close()
    }
  })

  test('single-file stdio service imports leased media, restores edits and delivers real playable files and an editable draft', async t => {
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'video-b5-mcp-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }))
    const hostDir = join(dir, 'workspace')
    const dataDir = join(dir, 'plugin-data')
    await mkdir(hostDir)
    const tools = await resolveMediaToolchain({
      pluginDataDir: dataDir,
      envPath: process.env.HBS_VIDEO_B2_TOOL_BIN ?? process.env.PATH,
    })
    const [encoder] = await probeVideoEncoders(tools.ffmpegPath)
    assert.ok(encoder)
    const file = join(dir, '采访.mp4')
    execFileSync(
      tools.ffmpegPath,
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x90:rate=20:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-c:v',
        encoder,
        '-c:a',
        'aac',
        file,
      ],
      { windowsHide: true },
    )
    const composite = join(dir, 'composite.mp4')
    const rgba = Buffer.alloc(160 * 90 * 4)
    for (let y = 0; y < 90; y++) {
      for (let x = 0; x < 80; x++) {
        const i = 4 * (y * 160 + x)
        rgba[i + 1] = 255
        rgba[i + 3] = 255
      }
    }
    await compositeCard(
      { render: async () => rgba, close: async () => {} },
      { width: 160, height: 90, durationUs: 200000, fpsRate: { num: 20, den: 1 } },
      tools.ffmpegPath,
      file,
      composite,
      encoder,
    )
    const sample = execFileSync(tools.ffmpegPath, [
      '-v',
      'error',
      '-i',
      composite,
      '-vf',
      'crop=8:8:12:12,scale=1:1',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ])
    assert.ok(sample[1]! > 220 && sample[0]! < 35 && sample[2]! < 35)
    const bundle = join(dir, 'server.cjs')
    await build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node22',
      logLevel: 'silent',
    })
    const client = new Client({ name: 'video-studio-check', version: '1.0.0' })
    const env = Object.fromEntries(Object.entries(process.env).filter((v): v is [string, string] => v[1] !== undefined))
    env.PATH = dirname(tools.ffmpegPath) + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH ?? '')
    if (process.platform === 'win32') {
      delete env.Path
      delete env.path
    }
    env.PLUGIN_DATA = dataDir
    const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], env, stderr: 'pipe' })
    const stderr: string[] = []
    transport.stderr?.on('data', s => stderr.push(String(s)))
    try {
      await client.connect(transport)
      assert.equal(client.getServerVersion()?.name, 'video-engine')
      const list = await client.listTools()
      assert.deepEqual(list.tools.map(t => t.name).sort(), [
        'video_deliver',
        'video_media_facts',
        'video_timeline_compile',
        'video_workspace',
      ])
      const slots = {
        hbsWorkspaceSlots: {
          slotIds: ['video.studio'],
          projects: [{ id: 'p', name: '示例', slotIds: ['video.studio'], roots: [hostDir] }],
        },
      }
      const leaseInfo = await stat(file)
      const leases = {
        ...slots,
        hbsFileLeases: [
          {
            leaseId: 'one',
            path: file,
            name: '采访.mp4',
            size: leaseInfo.size,
            mtimeMs: leaseInfo.mtimeMs,
            mimeType: 'video/mp4',
            access: 'read',
          },
        ],
      }
      const ws = 'video_workspace'
      const media = 'video_media_facts'
      const timeline = 'video_timeline_compile'
      const deliver = 'video_deliver'
      const call = async (
        name: string,
        action: string,
        params: Record<string, unknown> = {},
        meta: Record<string, unknown> = slots,
      ) => {
        const r = await client.callTool({ name, arguments: { action, projectId: 'p', ...params }, _meta: meta })
        if (r.isError) throw Error(JSON.stringify(r.content))
        return obj.parse(r.structuredContent)
      }
      let lastRevision = 0
      function checkEvent(result: Record<string, unknown>) {
        const [event] = z
          .array(
            z.object({
              topic: z.literal('video-studio.changed'),
              revision: z.int(),
              payload: z.object({ projectId: z.literal('p') }),
            }),
          )
          .parse(result._hbsEvents)
        assert.ok(event && event.revision >= lastRevision)
        lastRevision = event.revision
      }
      const jobResult = async (receipt: Record<string, unknown>) => {
        checkEvent(receipt)
        const running = z.object({ jobId: z.string(), status: z.literal('running') }).parse(receipt.value)
        for (;;) {
          const r = await call(ws, 'get_job', { jobId: running.jobId })
          const job = z
            .object({ status: z.string(), errorMessage: z.string().nullable(), result: z.unknown() })
            .parse(r.value)
          if (job.status === 'completed') {
            checkEvent(r)
            return r
          }
          if (job.status !== 'running' && job.status !== 'queued') throw Error(job.errorMessage ?? job.status)
          await wait(15)
        }
      }
      checkEvent(await call(ws, 'create_project', { title: '端到端验收' }))
      assert.deepEqual((await call(ws, 'get_project'))._hbsEvents, [])
      await assert.rejects(call(ws, 'get_project', {}, {}), /解除挂载/)
      await assert.rejects(call(media, 'ingest_leased_file', { leaseId: 'one', path: file }), /未声明/)
      await assert.rejects(call(media, 'ingest_leased_file', { leaseId: 'one', _meta: leases }), /未声明/)
      await assert.rejects(call(media, 'ingest_leased_file', { leaseId: 'one' }), /租约/)
      await jobResult(await call(media, 'ingest_leased_file', { leaseId: 'one', assetId: 'video', role: 'spine' }, leases))
      await jobResult(await call(media, 'start_proxy_job', { assetId: 'video' }))
      const files = z
        .object({
          assetFiles: z.array(
            z.object({
              source: z.object({ relativePath: z.string(), rootIndex: z.literal(0), slotId: z.literal('video.studio') }),
              proxy: z.object({ relativePath: z.string() }),
            }),
          ),
        })
        .parse((await call(ws, 'get_project')).value).assetFiles
      assert.ok((await stat(join(hostDir, files[0]!.source.relativePath))).isFile())
      assert.ok((await stat(join(hostDir, files[0]!.proxy.relativePath))).isFile())
      await jobResult(await call(media, 'extract_boundary_frame', { assetId: 'video', ptsUs: 500000 }))
      assert.ok(obj.parse((await call(media, 'build_waveform', { assetId: 'video' })).value).waveformPeaksPath)
      assert.ok(Array.isArray(obj.parse((await call(media, 'analyze_signals', { assetId: 'video' })).value).roiMotion))
      assert.ok(Array.isArray(obj.parse((await call(media, 'split_broll_shots', { assetId: 'video' })).value).shots))
      assert.equal(typeof obj.parse((await call(media, 'detect_burned_subtitles', { assetId: 'video' })).value).hasBurnedInSubtitles, 'boolean')
      await jobResult(await call(media, 'probe_asset', { assetId: 'video' }))
      const initial = parseEditIntent((await call(timeline, 'get_intent')).value)
      const clip = {
        assetId: 'video',
        sourceStartUs: 0,
        sourceEndUs: 500000,
        speed: 1,
        volumeDb: 0,
        muted: false,
        voiceDenoise: false,
        lutId: null,
        lutIntensity: 0,
        exposure: 0,
        contrast: 0,
        temperature: 0,
        cameraPreset: 'none',
        zoomScale: 1,
        status: 'ready',
      }
      const intent = {
        ...initial,
        spineSource: { kind: 'video_audio', assetId: 'video', hasCameraTrack: true },
        clips: [
          { ...clip, clipId: 'c1' },
          { ...clip, clipId: 'c2', sourceStartUs: 1000000, sourceEndUs: 1500000 },
        ],
      }
      const commit = await call(timeline, 'commit_intent', { intent, turnId: 'one' })
      checkEvent(commit)
      const current = parseEditIntent(obj.parse(commit.value).intent)
      const edit = (from: string, to: string) => ({
        pathKey: 'caption',
        targetLabel: '字幕',
        timecodeLabel: '0',
        fromLabel: from,
        toLabel: to,
        fromValue: from,
        toValue: to,
      })
      await call(ws, 'push_direct_edit', { edit: edit('a', 'b') })
      const middle = obj.parse((await call(ws, 'push_direct_edit', { edit: edit('b', 'c') })).value)
      await call(ws, 'push_direct_edit', { edit: edit('c', 'd') })
      assert.deepEqual((await call(ws, 'undo_direct_edit', { editId: middle.editId })).value, { restore: null })
      assert.deepEqual(obj.parse((await call(ws, 'undo_direct_edit')).value).restore, { pathKey: 'caption', value: 'b' })
      await call(timeline, 'commit_intent', { intent: { ...current, clips: [] }, turnId: 'two' })
      await call(timeline, 'rollback_turn', { turnId: 'two' })
      const options = { width: 160, height: 90, fpsRate: { num: 20, den: 1 }, sampleRate: 48000 }
      const compiled = parseCompiledTimeline((await call(timeline, 'compile_timeline', { options })).value)
      assert.equal(compiled.totalDurationUs, 1000000)
      assert.equal(compiled.audioSegments.reduce((s, a) => s + a.endSample - a.startSample, 0), 48000)
      const capsule = obj.parse((await call(ws, 'upsert_capsule', { capsule: { source: 'timeline', timeUs: 5, comment: '剪掉停顿' } })).value)
      const updated = obj.parse(
        (
          await call(ws, 'upsert_capsule', {
            capsuleId: capsule.capsuleId,
            capsule: { source: 'timeline', timeUs: 7, comment: '保留气口' },
          })
        ).value,
      )
      assert.equal(updated.seqNo, 1)
      assert.equal(updated.comment, '保留气口')
      assert.equal(z.array(z.unknown()).parse((await call(ws, 'list_capsules')).value).length, 1)
      assert.deepEqual((await call(ws, 'delete_capsule', { capsuleId: capsule.capsuleId })).value, { deleted: true })
      const subjectDir = join(hostDir, '.hbs', 'subjects', 'night')
      await mkdir(subjectDir, { recursive: true })
      await writeFile(join(subjectDir, 'subject.json'), JSON.stringify({ id: 'night', name: '夜航', kind: 'brand', c1: '#5AC8FA', c2: '#121416' }))
      assert.equal(z.object({ subjects: z.array(z.unknown()) }).parse((await call(ws, 'list_subjects')).value).subjects.length, 1)
      assert.deepEqual(parseEditIntent((await call(ws, 'bind_subjects', { subjectIds: ['night'] })).value).boundSubjectIds, ['night'])
      const submittedAt = performance.now()
      const draftReceipt = await call(deliver, 'export_jianying_draft', { options })
      t.diagnostic('已连接 stdio 草稿任务提交往返 ' + (performance.now() - submittedAt).toFixed(2) + ' ms')
      const draft = await jobResult(draftReceipt)
      assert.equal(draft.type, 'hbs.artifact_delivery')
      const draftFile = z.object({ path: z.string(), kind: z.literal('file') }).parse(draft.artifact)
      const content = JSON.parse(await readFile(draftFile.path, 'utf8'))
      const metadata = JSON.parse(await readFile(join(dirname(draftFile.path), 'draft_meta_info.json'), 'utf8'))
      assert.equal(metadata.draft_id, content.id)
      assert.equal(metadata.tm_duration, compiled.totalDurationUs)
      const reel = await jobResult(await call(deliver, 'build_seam_audition_plan', { options }))
      const wave = z
        .object({
          kind: z.literal('audio'),
          path: z.string(),
          revision: z.string(),
          markers: z.array(z.object({ timeSec: z.number(), label: z.string() })),
        })
        .parse(reel.artifact)
      const preview = z.object({ preview: z.object({ slot: z.object({ id: z.literal('p'), relativePath: z.string() }) }) }).parse(reel.value)
      assert.equal(join(hostDir, preview.preview.slot.relativePath), wave.path)
      assert.equal(wave.markers.length, 1)
      assert.equal((await readFile(wave.path)).toString('ascii', 0, 4), 'RIFF')
      assert.equal(wave.revision, 'sha256:' + createHash('sha256').update(await readFile(wave.path)).digest('hex'))
      await call(timeline, 'register_motion_card', { templateId: 'lower-third-badge', cardId: 'card' })
      await call(timeline, 'patch_motion_card_params', { cardId: 'card', paramsPatch: { name: '演示' } })
      const patchedCard = z.object({ cards: z.array(z.object({ params: z.object({ name: z.string() }) })) }).parse((await call(ws, 'get_project')).value)
      assert.equal(patchedCard.cards[0]!.params.name, '演示')
      const baseline = parseEditIntent((await call(timeline, 'get_intent')).value)
      await call(timeline, 'commit_intent', {
        intent: {
          ...baseline,
          overlays: [
            {
              overlayId: 'over',
              kind: 'motion_card',
              motionCardId: 'card',
              anchorStartWordId: 'w1',
              anchorEndWordId: 'w2',
              fallbackStartUs: 200000,
              fallbackEndUs: 600000,
              fitMode: 'trim',
              fadeInUs: 0,
              fadeOutUs: 0,
            },
          ],
        },
      })
      const cancelledReceipt = await call(deliver, 'start_mp4_export_job', { options })
      const cancelledId = obj.parse(cancelledReceipt.value).jobId
      await call(ws, 'cancel_job', { jobId: cancelledId })
      const receipt = await call(deliver, 'start_mp4_export_job', { options })
      const movie = await jobResult(receipt)
      const art = z.object({ kind: z.literal('video'), path: z.string(), durationSec: z.number(), revision: z.string() }).parse(movie.artifact)
      assert.equal(art.revision, 'sha256:' + createHash('sha256').update(await readFile(art.path)).digest('hex'))
      assert.equal(art.durationSec, 1)
      const frames = execFileSync(
        tools.ffprobePath,
        ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', art.path],
        { encoding: 'utf8' },
      )
      assert.equal(Number(frames.trim()), 20)
      const cardDraft = await jobResult(await call(deliver, 'export_jianying_draft', { options }))
      const cardDraftPath = z.object({ path: z.string() }).parse(cardDraft.artifact).path
      const editable = z.object({ materials: z.object({ videos: z.array(z.object({ path: z.string() })) }) }).parse(JSON.parse(await readFile(cardDraftPath, 'utf8')))
      const layer = editable.materials.videos.find(v => v.path.endsWith('.mov'))
      assert.ok(layer)
      const colorFormat = execFileSync(
        tools.ffprobePath,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', layer.path],
        { encoding: 'utf8' },
      )
      assert.equal(colorFormat.trim(), 'argb')
      const cancelled = obj.parse((await call(ws, 'get_job', { jobId: cancelledId })).value)
      assert.equal(cancelled.status, 'cancelled')
      const proposal = obj.parse(
        (await call(deliver, 'build_creator_draft_proposal', { jobId: obj.parse(receipt.value).jobId, title: '采访', platform: '创作者后台' })).value,
      )
      assert.equal(proposal.type, 'action-proposals:create')
      t.diagnostic('单文件 server.cjs ' + (await stat(bundle)).size + ' 字节；MP4 20 帧 / 1 秒，48,000 采样，1 枚试听标记')
    } catch (error) {
      t.diagnostic(stderr.join(''))
      throw error
    } finally {
      await client.close()
    }
  })
})
