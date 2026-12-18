// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { probeVideoEncoders, resolveMediaToolchain } from '../../media-facts/src/index.ts'
import { Engine } from '../src/mcp/engine.ts'
import type { ToolContext } from '../src/mcp/engine.ts'
import { mediaFacts } from '../src/mcp/tools/videoMediaFactsTool.ts'
import { workspace } from '../src/mcp/tools/videoWorkspaceTool.ts'
import { timeline } from '../src/mcp/tools/videoTimelineTool.ts'
import { deliver } from '../src/mcp/tools/videoDeliverTool.ts'

const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))

async function waitForJob(ctx: ToolContext, projectId: string, jobId: string, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = (await workspace(ctx, { action: 'get_job', projectId, jobId })) as {
      status: string
      result?: unknown
      errorMessage?: string
    }
    if (job.status === 'completed') return job
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new Error(`Job ${jobId} ended with ${job.status}: ${job.errorMessage ?? ''}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for job ${jobId}`)
}

function measureToneEnergyHz(pcm16Le: Buffer, sampleRate: number, targetHz: number): number {
  const sampleCount = Math.floor(pcm16Le.length / 2)
  if (sampleCount === 0) return 0
  const omega = (2 * Math.PI * targetHz) / sampleRate
  const coeff = 2 * Math.cos(omega)
  let sPrev = 0
  let sPrev2 = 0
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcm16Le.readInt16LE(i * 2) / 32768
    const s = sample + coeff * sPrev - sPrev2
    sPrev2 = sPrev
    sPrev = s
  }
  const power = sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2
  return Math.sqrt(Math.max(0, power)) / sampleCount
}

test('Flows 1–4 runtime integration: atomic bootstrap, persisted transcript facts, TTS swap export, and durable still image export', async t => {
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'video-f3-flows-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }))

  const dataDir = join(dir, 'plugin-data')
  const pluginMediaDir = join(dataDir, 'media')
  await mkdir(pluginMediaDir, { recursive: true })

  const tools = await resolveMediaToolchain({
    pluginDataDir: dataDir,
    envPath: process.env.HBS_VIDEO_B2_TOOL_BIN ?? process.env.PATH,
  })
  const [encoder] = await probeVideoEncoders(tools.ffmpegPath)
  assert.ok(encoder, 'FFmpeg H.264 encoder required for integration verification')

  // Generate synthetic fixtures:
  // 1) Primary MP4 video (1.5s, 440Hz tone)
  const primaryMp4 = join(dir, 'primary.mp4')
  execFileSync(
    tools.ffmpegPath,
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.5',
      '-c:v', encoder, '-c:a', 'aac', primaryMp4,
    ],
    { windowsHide: true },
  )
  // 2) Second MP4 video (1.0s) to verify autoBootstrap does not duplicate primary clip
  const secondMp4 = join(dir, 'second.mp4')
  execFileSync(
    tools.ffmpegPath,
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=25:d=1.0',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=1.0',
      '-c:v', encoder, '-c:a', 'aac', secondMp4,
    ],
    { windowsHide: true },
  )
  // 3) Old TTS WAV (440 Hz, 1.2s) and New TTS WAV (1320 Hz, 1.5s) in plugin-data/media
  const oldWavName = 'tts-old-440hz.wav'
  const newWavName = 'tts-new-1320hz.wav'
  execFileSync(
    tools.ffmpegPath,
    ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2', '-c:a', 'pcm_s16le', join(pluginMediaDir, oldWavName)],
    { windowsHide: true },
  )
  execFileSync(
    tools.ffmpegPath,
    ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1320:sample_rate=48000:duration=1.5', '-c:a', 'pcm_s16le', join(pluginMediaDir, newWavName)],
    { windowsHide: true },
  )
  // 4) Distinctive solid vivid magenta PNG (#FF00CC, 160x90) in plugin-data/media
  const stillPngName = 'browser-capture-magenta.png'
  execFileSync(
    tools.ffmpegPath,
    ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xFF00CC:s=160x90:d=0.1', '-frames:v', '1', join(pluginMediaDir, stillPngName)],
    { windowsHide: true },
  )

  const primaryStat = await stat(primaryMp4)
  const secondStat = await stat(secondMp4)
  const grants: ToolContext['grants'] = {
    projects: [],
    leases: [
      { leaseId: 'lease-primary', path: primaryMp4, name: 'primary.mp4', size: primaryStat.size, mtimeMs: primaryStat.mtimeMs },
      { leaseId: 'lease-second', path: secondMp4, name: 'second.mp4', size: secondStat.size, mtimeMs: secondStat.mtimeMs },
    ],
  }

  // ---- FLOW 1: Detached ingest + reopen -> exactly 1 primary clip & 1 proxy job, zero duplicates ----
  {
    const engine1 = new Engine(dataDir)
    const ctx1: ToolContext = { engine: engine1, grants }
    await workspace(ctx1, { action: 'create_project', projectId: 'p-flow1', title: 'Flow 1 Test' })
    const job1 = (await mediaFacts(ctx1, {
      action: 'ingest_leased_file',
      projectId: 'p-flow1',
      leaseId: 'lease-primary',
      role: 'spine',
      autoBootstrap: true,
    })) as { jobId: string }
    assert.ok(job1.jobId)

    // Close engine immediately while ingest (and its chained proxy job) are running -> Engine.close() drains both
    await engine1.close()

    // Reopen fresh Engine (simulating workbench reopen)
    const engine2 = new Engine(dataDir)
    const ctx2: ToolContext = { engine: engine2, grants }
    try {
      const intentAfterReopen = (await timeline(ctx2, { action: 'get_intent', projectId: 'p-flow1' })) as unknown as {
        clips: Array<{ assetId: string }>
        spineSource: { kind: string }
      }
      assert.equal(intentAfterReopen.clips.length, 1, 'first primary clip must be appended exactly once')
      assert.equal(intentAfterReopen.spineSource.kind, 'video_audio')

      const jobsAfterReopen = (await workspace(ctx2, { action: 'list_jobs', projectId: 'p-flow1' })) as Array<{
        kind: string
        status: string
      }>
      const proxyJobs = jobsAfterReopen.filter(j => j.kind === 'start_proxy_job')
      assert.equal(proxyJobs.length, 1, 'proxy job must be launched exactly once')
      assert.equal(proxyJobs[0]?.status, 'completed')

      // Repeated refreshes & ingesting a second spine file with autoBootstrap:true must NOT duplicate first clip
      const reopen = async () => await workspace({ ...ctx2, grants: { projects: [], leases: [] } },
        { action: 'get_project', projectId: 'p-flow1' }) as { assetFiles: { pluginMediaUrl?: string; pluginProxyUrl?: string }[] }
      const first = (await reopen()).assetFiles[0]!
      assert.match(first.pluginMediaUrl!, /^\/__plugin-data\/media\/studio-[a-f0-9]+\.mp4$/u)
      assert.ok(first.pluginProxyUrl)
      assert.equal((await stat(join(dataDir, first.pluginMediaUrl!.slice('/__plugin-data/'.length)))).size, primaryStat.size)
      assert.deepEqual((await reopen()).assetFiles[0], first)
      const job2 = (await mediaFacts(ctx2, {
        action: 'ingest_leased_file',
        projectId: 'p-flow1',
        leaseId: 'lease-second',
        role: 'spine',
        autoBootstrap: true,
      })) as { jobId: string }
      await waitForJob(ctx2, 'p-flow1', job2.jobId)

      const intentAfterSecond = (await timeline(ctx2, { action: 'get_intent', projectId: 'p-flow1' })) as unknown as {
        clips: Array<{ assetId: string }>
      }
      assert.equal(intentAfterSecond.clips.length, 1, 'second autoBootstrap must not append duplicate clip')
    } finally {
      await engine2.close()
    }
  }

  // ---- FLOW 2: Persisted verbatimWords, displayWords & acousticEvents survive brand-new Engine reopen ----
  {
    const engine1 = new Engine(dataDir)
    const ctx1: ToolContext = { engine: engine1, grants }
    await workspace(ctx1, { action: 'create_project', projectId: 'p-flow2', title: 'Flow 2 Transcript' })
    const job = (await mediaFacts(ctx1, {
      action: 'ingest_leased_file',
      projectId: 'p-flow2',
      leaseId: 'lease-primary',
      role: 'spine',
      autoBootstrap: true,
      assetId: 'asset-asr-1',
    })) as { jobId: string }
    await waitForJob(ctx1, 'p-flow2', job.jobId)

    await mediaFacts(ctx1, {
      action: 'build_dual_transcript',
      projectId: 'p-flow2',
      assetId: 'asset-asr-1',
      asrResult: {
        words: [
          { word: '嗯', startMs: 0, endMs: 180, speaker: '主持' },
          { word: '欢迎', startMs: 200, endMs: 500, speaker: '主持' },
          { word: '欢迎', startMs: 520, endMs: 800, speaker: '主持' },
          { word: '来到', startMs: 820, endMs: 1100, speaker: '主持' },
          { word: '工作坊', startMs: 1120, endMs: 1450, speaker: '主持' },
        ],
        acousticEvents: [
          { kind: 'laughter', startMs: 500, endMs: 900, confidence: 0.94 },
          { kind: 'scream', startMs: 1100, endMs: 1400, confidence: 0.88 },
        ],
      },
    })
    await engine1.close()

    const engine2 = new Engine(dataDir)
    const ctx2: ToolContext = { engine: engine2, grants }
    try {
      const restored = (await mediaFacts(ctx2, {
        action: 'get_facts',
        projectId: 'p-flow2',
        assetId: 'asset-asr-1',
      })) as unknown as {
        transcript: {
          verbatimWords: Array<{ text: string; isFiller: boolean; isRepetition: boolean }>
          displayWords: Array<{ text: string }>
        }
        acousticEvents: Array<{ kind: string; confidence: number }>
      }
      assert.equal(restored.transcript.verbatimWords.length, 5)
      assert.equal(restored.transcript.verbatimWords[0]?.isFiller, true)
      assert.equal(restored.transcript.verbatimWords[1]?.isRepetition, true)
      assert.deepEqual(
        restored.transcript.displayWords.map(w => w.text),
        ['欢迎', '来到', '工作坊'],
      )
      assert.deepEqual(
        restored.acousticEvents.map(e => e.kind),
        ['laughter', 'scream'],
      )
    } finally {
      await engine2.close()
    }
  }

  // ---- FLOW 3: chunked_tts sentence edit replaces mediaAssetId, clips[], wordTimings, anchors & exported audio ----
  {
    const engine = new Engine(dataDir)
    const ctx: ToolContext = { engine, grants }
    try {
      await workspace(ctx, { action: 'create_project', projectId: 'p-flow3', title: 'Flow 3 TTS Swap' })
      const oldIngest = (await mediaFacts(ctx, {
        action: 'ingest_plugin_media',
        projectId: 'p-flow3',
        fileName: oldWavName,
        role: 'spine',
        assetId: 'tts-old',
      })) as { asset: { assetId: string; durationUs: number } }
      const oldDur = oldIngest.asset.durationUs
      assert.ok(oldDur > 1_000_000)

      const oldFacts = (await mediaFacts(ctx, {
        action: 'build_dual_transcript',
        projectId: 'p-flow3',
        assetId: 'tts-old',
        ttsSentences: [
          {
            sentenceId: 's1',
            text: '旧版配音',
            durationUs: oldDur,
            breathPauseUs: 0,
            wordTimings: [
              { wordId: '7:tts-old:w1', text: '旧版', startUs: 0, endUs: Math.round(oldDur / 2) },
              { wordId: '7:tts-old:w2', text: '配音', startUs: Math.round(oldDur / 2), endUs: oldDur },
            ],
          },
        ],
      })) as unknown as { transcript: { verbatimWords: Array<{ wordId: string; text: string; startUs: number; endUs: number }> } }

      const stillIngest = (await mediaFacts(ctx, {
        action: 'ingest_plugin_media',
        projectId: 'p-flow3',
        fileName: stillPngName,
        role: 'still',
        assetId: 'still-ov',
      })) as { asset: { assetId: string } }

      const baseIntent = (await timeline(ctx, { action: 'get_intent', projectId: 'p-flow3' })) as Record<string, unknown>
      const oldWords = oldFacts.transcript.verbatimWords
      await timeline(ctx, {
        action: 'commit_intent',
        projectId: 'p-flow3',
        summary: '初始分句声纹',
        intent: {
          ...baseIntent,
          spineSource: {
            kind: 'chunked_tts',
            sentences: [
              {
                sentenceId: 's1',
                text: '旧版配音',
                voiceProfileId: 'vp-1',
                mediaAssetId: 'tts-old',
                durationUs: oldDur,
                breathPauseUs: 0,
                wordTimings: oldWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs })),
              },
            ],
          },
          clips: [
            {
              clipId: 'clip-s1',
              assetId: 'tts-old',
              sourceStartUs: 0,
              sourceEndUs: oldDur,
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
            },
          ],
          overlays: [
            {
              overlayId: 'ov-anchor',
              kind: 'image',
              anchorStartWordId: oldWords[0]!.wordId,
              anchorEndWordId: oldWords[oldWords.length - 1]!.wordId,
              fallbackStartUs: 0,
              fallbackEndUs: oldDur,
              assetId: stillIngest.asset.assetId,
              fitMode: 'trim',
              fadeInUs: 0,
              fadeOutUs: 0,
            },
          ],
        },
      })

      // Now resynthesize with NEW 1320 Hz audio fixture
      const newIngest = (await mediaFacts(ctx, {
        action: 'ingest_plugin_media',
        projectId: 'p-flow3',
        fileName: newWavName,
        role: 'spine',
        assetId: 'tts-new',
      })) as { asset: { assetId: string; durationUs: number } }
      const newDur = newIngest.asset.durationUs
      const newFacts = (await mediaFacts(ctx, {
        action: 'build_dual_transcript',
        projectId: 'p-flow3',
        assetId: 'tts-new',
        ttsSentences: [
          {
            sentenceId: 's1',
            text: '新版高音改字',
            durationUs: newDur,
            breathPauseUs: 0,
            wordTimings: [
              { wordId: '7:tts-new:w1', text: '新版', startUs: 0, endUs: Math.round(newDur / 3) },
              { wordId: '7:tts-new:w2', text: '高音', startUs: Math.round(newDur / 3), endUs: Math.round((newDur * 2) / 3) },
              { wordId: '7:tts-new:w3', text: '改字', startUs: Math.round((newDur * 2) / 3), endUs: newDur },
            ],
          },
        ],
      })) as unknown as { transcript: { verbatimWords: Array<{ wordId: string; text: string; startUs: number; endUs: number }> } }
      const newWords = newFacts.transcript.verbatimWords

      const latestIntent = (await timeline(ctx, { action: 'get_intent', projectId: 'p-flow3' })) as Record<string, unknown>
      await timeline(ctx, {
        action: 'commit_intent',
        projectId: 'p-flow3',
        summary: '替换新声纹并维护锚点',
        intent: {
          ...latestIntent,
          spineSource: {
            kind: 'chunked_tts',
            sentences: [
              {
                sentenceId: 's1',
                text: '新版高音改字',
                voiceProfileId: 'vp-1',
                mediaAssetId: 'tts-new',
                durationUs: newDur,
                breathPauseUs: 0,
                wordTimings: newWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs })),
              },
            ],
          },
          clips: [
            {
              clipId: 'clip-s1',
              assetId: 'tts-new',
              sourceStartUs: 0,
              sourceEndUs: newDur,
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
            },
          ],
          overlays: [
            {
              overlayId: 'ov-anchor',
              kind: 'image',
              anchorStartWordId: newWords[0]!.wordId,
              anchorEndWordId: newWords[newWords.length - 1]!.wordId,
              fallbackStartUs: 0,
              fallbackEndUs: newDur,
              assetId: stillIngest.asset.assetId,
              fitMode: 'trim',
              fadeInUs: 0,
              fadeOutUs: 0,
            },
          ],
        },
      })

      const compiled = (await timeline(ctx, { action: 'compile_timeline', projectId: 'p-flow3' })) as unknown as {
        audioSegments: Array<{ assetId: string }>
        overlays: Array<{ outputStartUs: number; outputEndUs: number }>
        warnings: Array<{ code: string }>
      }
      assert.equal(compiled.audioSegments[0]?.assetId, 'tts-new')
      assert.equal(compiled.warnings.filter(w => w.code === 'overlay_anchor_removed').length, 0)
      assert.equal(compiled.overlays.length, 1)
      assert.ok(compiled.overlays[0]!.outputEndUs >= newDur - 50_000)

      // Export MP4 and assert acoustic energy is at 1320 Hz (new audio), NOT 440 Hz (old audio)
      const exportJob = (await deliver(ctx, {
        action: 'start_mp4_export_job',
        projectId: 'p-flow3',
        title: 'flow3-tts-swap',
      })) as { jobId: string }
      const doneExport = await waitForJob(ctx, 'p-flow3', exportJob.jobId)
      const outputMp4 = ((doneExport.result as { artifact: { path: string } }).artifact).path
      const pcm = execFileSync(
        tools.ffmpegPath,
        ['-v', 'error', '-i', outputMp4, '-ss', '0.2', '-t', '0.8', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'],
        { windowsHide: true },
      )
      const e440 = measureToneEnergyHz(pcm, 48_000, 440)
      const e1320 = measureToneEnergyHz(pcm, 48_000, 1320)
      t.diagnostic(`Flow 3 exported MP4 tone energy: 440Hz=${e440.toFixed(4)}, 1320Hz=${e1320.toFixed(4)}`)
      assert.ok(e1320 > e440 * 8 && e1320 > 0.05, `Expected dominant 1320Hz audio (got 440Hz=${e440}, 1320Hz=${e1320})`)
    } finally {
      await engine.close()
    }
  }

  // ---- FLOW 4: Durable still image survives reopen, joins timeline, and renders into exported MP4 ----
  {
    const engine1 = new Engine(dataDir)
    const ctx1: ToolContext = { engine: engine1, grants }
    await workspace(ctx1, { action: 'create_project', projectId: 'p-flow4', title: 'Flow 4 Still Image' })
    const ingested = (await mediaFacts(ctx1, {
      action: 'ingest_plugin_media',
      projectId: 'p-flow4',
      fileName: stillPngName,
      role: 'still',
      assetId: 'still-browser-1',
    })) as { asset: { assetId: string; width: number; height: number; role: string }; pluginMediaUrl: string }
    assert.equal(ingested.asset.role, 'still')
    assert.equal(ingested.asset.width, 160)
    assert.equal(ingested.asset.height, 90)
    assert.equal(ingested.pluginMediaUrl, '/__plugin-data/media/' + stillPngName)
    await engine1.close()

    // Reopen fresh Engine and verify still asset + pluginMediaUrl survive reopen and export cleanly
    const engine2 = new Engine(dataDir)
    const ctx2: ToolContext = { engine: engine2, grants }
    try {
      const detail = (await workspace(ctx2, { action: 'get_project', projectId: 'p-flow4' })) as {
        assets: Array<{ assetId: string; role: string }>
        assetFiles: Array<{ assetId: string; pluginMediaUrl?: string }>
      }
      assert.equal(detail.assets.length, 1)
      assert.equal(detail.assets[0]?.role, 'still')
      assert.equal(detail.assetFiles[0]?.pluginMediaUrl, '/__plugin-data/media/' + stillPngName)

      const baseIntent = (await timeline(ctx2, { action: 'get_intent', projectId: 'p-flow4' })) as Record<string, unknown>
      await timeline(ctx2, {
        action: 'commit_intent',
        projectId: 'p-flow4',
        summary: '添加网页截图静帧到时间线',
        intent: {
          ...baseIntent,
          spineSource: { kind: 'video_audio', assetId: 'still-browser-1', hasCameraTrack: true },
          clips: [
            {
              clipId: 'clip-still-1',
              assetId: 'still-browser-1',
              sourceStartUs: 0,
              sourceEndUs: 2_000_000,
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
            },
          ],
        },
      })

      const exportJob = (await deliver(ctx2, {
        action: 'start_mp4_export_job',
        projectId: 'p-flow4',
        title: 'flow4-still-export',
      })) as { jobId: string }
      const doneExport = await waitForJob(ctx2, 'p-flow4', exportJob.jobId)
      const receipt = await workspace(ctx2, { action: 'get_job', projectId: 'p-flow4', jobId: exportJob.jobId }) as {
        preview: { slot: null; url: string }
      }
      assert.equal(receipt.preview.slot, null)
      assert.match(receipt.preview.url, /^\/__plugin-data\/media\/studio-[a-f0-9]+\.mp4$/u)
      const outputMp4 = ((doneExport.result as { artifact: { path: string } }).artifact).path
      const rgb = execFileSync(
        tools.ffmpegPath,
        ['-v', 'error', '-ss', '0.8', '-i', outputMp4, '-vf', 'crop=16:16:64:32,scale=1:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { windowsHide: true },
      )
      const [r, g, b] = [rgb[0]!, rgb[1]!, rgb[2]!]
      t.diagnostic(`Flow 4 exported MP4 pixel RGB=(${r}, ${g}, ${b})`)
      assert.ok(r > 200 && g < 50 && b > 160, `Expected vivid magenta frame in exported MP4, got RGB=(${r},${g},${b})`)
    } finally {
      await engine2.close()
    }
  }
})
