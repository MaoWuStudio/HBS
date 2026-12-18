// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RATE_29_97, frameIndexToUs, usToNearestFrame } from '../../contracts-store/src/index.ts'
import type { EditIntent, MediaFactIndex, TimelineSegmentSource, VerbatimWord } from '../../contracts-store/src/index.ts'
import {
  buildExportCommand,
  buildFilterComplexScript,
  buildSeamAudition,
  compileTimeline,
  duckingEnvelope,
  exportMp4,
  formatSrt,
  morphSmoother,
  planSmartGop,
  protectSpeech,
} from '../src/index.ts'

function clip(clipId: string, sourceStartUs: number, sourceEndUs: number, assetId = 'a'): TimelineSegmentSource {
  return {
    clipId,
    assetId,
    sourceStartUs,
    sourceEndUs,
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
}

function fact(assetId = 'a', durationUs = 600_000_000, words: VerbatimWord[] = []): MediaFactIndex {
  return {
    assetId,
    streams: [
      { index: 0, kind: 'video', codec: 'h264', timeBase: { num: 1, den: 30_000 }, durationUs, width: 320, height: 180 },
      { index: 1, kind: 'audio', codec: 'aac', timeBase: { num: 1, den: 48_000 }, durationUs, sampleRate: 48_000, channels: 2 },
    ],
    keyframesUs: [],
    signals: { channelPeaks: [], roiMotion: [], beatGridUs: [] },
    transcript: { verbatimWords: words, displayWords: [] },
    acousticEvents: [],
  }
}

function word(wordId: string, startUs: number, endUs: number, text = wordId): VerbatimWord {
  return { wordId, sentenceId: 's', text, startUs, endUs, isFiller: false, isRepetition: false, isPause: false }
}

function intent(clips: TimelineSegmentSource[], extra: Partial<EditIntent> = {}): EditIntent {
  return {
    projectId: 'p',
    revision: 1,
    aspect: '16:9',
    recipeId: 'spoken',
    boundSubjectIds: [],
    spineSource: { kind: 'video_audio', assetId: 'a', hasCameraTrack: true },
    removedWordIds: [],
    clips,
    seams: [],
    overlays: [],
    bgmTracks: [],
    captionStyle: 'clear',
    loudnessTargetLufs: -16,
    bgmDuckingDb: -12,
    chapters: [],
    ...extra,
  }
}

function cuts(count: number) {
  let source = 0
  let seed = 712_897
  return Array.from({ length: count }, (_, i) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const length = 200_000 + (seed % 500_000)
    const c = clip('c' + i, source, source + length)
    source += length + 70_000
    return c
  })
}

const opts = { width: 320, height: 180 }
const input = [{ assetId: 'a', path: 'a.mp4', hasAudio: true, hasVideo: true }]

describe('zero-drift clock, seams and audition', () => {
  test('200 seeded jump cuts stay on one global NTSC frame and integer sample clock', () => {
    const t = compileTimeline(intent(cuts(201)), [fact()], { ...opts, fpsRate: RATE_29_97 })
    const samples = t.audioSegments.reduce((n, s) => n + s.endSample - s.startSample, 0)
    assert.ok(Math.abs((samples / 48_000) * 1e6 - t.totalDurationUs) < 1000)
    assert.equal(frameIndexToUs(usToNearestFrame(t.totalDurationUs, t.fpsRate), t.fpsRate), t.totalDurationUs)
    assert.equal(t.seams.length, 200)
    assert.deepEqual(t, compileTimeline(intent(cuts(201)), [fact()], { ...opts, fpsRate: RATE_29_97 }))
  })

  test('continuous splits skip both fades and ten discontinuities create a 24 second audition', () => {
    const clips = [
      clip('first', 0, 3e6),
      clip('continuous', 3e6, 6e6),
      ...Array.from({ length: 10 }, (_, i) => clip('jump' + i, 8e6 + i * 4e6, 11e6 + i * 4e6)),
    ]
    const t = compileTimeline(intent(clips), [fact()], opts)
    assert.ok(t.audioSegments[0]?.skipFadeOut)
    assert.ok(t.audioSegments[1]?.skipFadeIn)
    const audition = buildSeamAudition(t)
    assert.equal(audition.totalDurationUs, 24_000_000)
    assert.deepEqual(audition.markers.map(m => m.timeSec), Array.from({ length: 10 }, (_, i) => (2_400_000 * i + 1_200_000) / 1e6))
  })

  test('J/L cuts move only audio with physically bounded handles', () => {
    const clips = [clip('left', 0, 2e6), clip('right', 500_000, 2_500_000, 'b')]
    for (const kind of ['j_cut', 'l_cut'] as const) {
      const t = compileTimeline(
        intent(clips, { seams: [{ seamId: 's', kind, leftClipId: 'left', rightClipId: 'right', offsetUs: 800_000, preGuardUs: 90_000, postGuardUs: 120_000 }] }),
        [fact('a', 2_250_000), fact('b', 3e6)],
        opts,
      )
      const cut = kind === 'j_cut' ? 1_500_000 : 2_250_000
      assert.equal(t.videoSegments[1]?.outputStartUs, 2e6)
      assert.equal(t.audioSegments[0]?.outputEndUs, cut)
      assert.equal(t.audioSegments[1]?.outputStartUs, cut)
      assert.equal(t.totalDurationUs, 4e6)
      assert.equal(t.audioSegments[1]?.endSample, 192_000)
      assert.ok(t.audioSegments[1]!.sourceStartUs >= 0)
    }
  })
})

describe('speech guard and morphological smoothing', () => {
  test('asymmetric protection merges overlaps and clips at the physical edges', () => {
    assert.deepEqual(
      protectSpeech([{ startUs: 10_000, endUs: 40_000 }, { startUs: 120_000, endUs: 200_000 }, { startUs: 900_000, endUs: 980_000 }], 1_000_000),
      [{ startUs: 0, endUs: 320_000 }, { startUs: 810_000, endUs: 1_000_000 }],
    )
    assert.deepEqual(protectSpeech([{ startUs: 0, endUs: 0 }], 1), [])
    assert.throws(() => protectSpeech([{ startUs: 1, endUs: 0 }], 100))
  })

  test('short manual lead reports seam time and actual speech margin', () => {
    const clips = [clip('a1', 0, 1e6), clip('a2', 2e6, 3e6)]
    const seam = { seamId: 's', leftClipId: 'a1', rightClipId: 'a2', kind: 'hard' as const, offsetUs: 0, preGuardUs: 40_000, postGuardUs: 120_000 }
    const t = compileTimeline(intent(clips, { seams: [seam] }), [fact('a', 5e6, [word('w', 2_020_000, 2_500_000)])])
    assert.deepEqual(t.warnings, [{ code: 'tight_speech_guard', seamId: 's', outputTimeUs: 1e6, actualMarginUs: 20_000 }])
  })

  test('alternating 120ms islands and 100ms gaps converge to an idempotent result', () => {
    const source = Array.from({ length: 50 }, (_, i) => ({ startUs: i * 220_000, endUs: i * 220_000 + 120_000 }))
    const smooth = morphSmoother(source, 110_000, 130_000)
    assert.deepEqual(smooth, [{ startUs: 0, endUs: 10_900_000 }])
    assert.deepEqual(morphSmoother(smooth, 110_000, 130_000), smooth)
    assert.deepEqual(morphSmoother(source, 100_000, 130_000), [])
  })
})

describe('word-anchored overlays, subtitles and ducking', () => {
  test('removing a 4.5 second opening moves anchored footage and motion card by exactly 4,500,000 us', () => {
    const clips = [clip('one', 0, 4_500_000), clip('two', 5e6, 7e6), clip('three', 8e6, 12e6)]
    const facts = [
      fact('a', 12e6, [word('intro', 0, 4_500_000), word('middle', 5e6, 6e6), word('w088', 8_200_000, 9_200_000)]),
      fact('b', 920_000),
    ]
    const base = {
      anchorStartWordId: 'w088',
      anchorEndWordId: 'w088',
      fallbackStartUs: 0,
      fallbackEndUs: 1e6,
      fitMode: 'trim' as const,
      fadeInUs: 0,
      fadeOutUs: 0,
    }
    const overlays = [
      { ...base, overlayId: 'overlay', kind: 'broll' as const, assetId: 'b' },
      { ...base, overlayId: 'motion', kind: 'motion_card' as const, motionCardId: 'html-card' },
    ]
    const first = compileTimeline(intent(clips, { overlays }), facts, opts)
    const removed = compileTimeline(intent(clips, { overlays, removedWordIds: ['intro'] }), facts, opts)
    assert.deepEqual(removed.overlays.map((o, i) => first.overlays[i]!.outputStartUs - o.outputStartUs), [4_500_000, 4_500_000])
    assert.equal(removed.overlays[0]?.fitMode, 'slow_0_8x')
    assert.equal(removed.videoSegments.find(v => v.trackIndex === 1)?.speed, 0.8)
    const hidden = compileTimeline(intent(clips, { overlays, removedWordIds: ['w088'] }), facts, opts)
    assert.equal(hidden.overlays.length, 0)
    assert.equal(hidden.warnings.filter(w => w.code === 'overlay_anchor_removed').length, 2)
  })

  test('the hook and the body retain distinct timings for the same source words and display text', () => {
    const clips = [clip('hook', 0, 3e6), clip('interlude', 5e6, 122e6), clip('body', 0, 3e6)]
    const words = [word('a', 100_000, 500_000, '第'), word('b', 700_000, 900_000, '一')]
    const f = {
      ...fact('a', 130e6, words),
      transcript: { verbatimWords: words, displayWords: [{ wordId: 'n', text: '第一', sourceWordIds: ['a', 'b'] }] },
    }
    const t = compileTimeline(intent(clips), [f], opts)
    assert.deepEqual(t.subtitles.map(s => [s.clipId, s.outputStartUs, s.outputEndUs, s.text]), [
      ['hook', 100_000, 900_000, '第一'],
      ['body', 120_100_000, 120_900_000, '第一'],
    ])
    assert.match(formatSrt(t.subtitles), /00:02:00,100 --> 00:02:00,900/u)
    assert.deepEqual(t.subtitles[1]?.wordIds, ['a', 'b'])
  })

  test('ducking ramps intersect smoothly, with absolute keys clipped to music start/end', () => {
    const keys = duckingEnvelope([{ startUs: 1e6, endUs: 2e6 }, { startUs: 2_300_000, endUs: 3e6 }], 0, 4e6)
    assert.deepEqual(keys.map(k => [k.outputTimeUs, k.gainDb]), [
      [0, 0],
      [750_000, 0],
      [1e6, -12],
      [2e6, -12],
      [2_175_000, -6],
      [2_300_000, -12],
      [3e6, -12],
      [3_350_000, 0],
      [4e6, 0],
    ])
    assert.deepEqual(duckingEnvelope([{ startUs: 0, endUs: 2e6 }], 500_000, 1e6), [
      { outputTimeUs: 500_000, gainDb: -12 },
      { outputTimeUs: 1e6, gainDb: -12 },
    ])
  })

  test('music follows VAD through trimmed, accelerated and muted clips, with transcript fallback on older facts', () => {
    const clips = [{ ...clip('fast', 1e6, 5e6), speed: 2 }, { ...clip('muted', 1e6, 5e6), muted: true }]
    const edit = intent(clips, { bgmTracks: [{ assetId: 'bgm', startUs: 0, endUs: 6e6, volumeDb: -3 }] })
    const background = fact('bgm', 6e6)
    const run = (source: ReturnType<typeof fact>) => compileTimeline(edit, [source, background], opts).audioSegments.at(-1)!.duckingKeyframes
    const old = fact('a', 5e6, [word('speech', 2e6, 3e6)])
    const expected = duckingEnvelope([{ startUs: 500_000, endUs: 1e6 }], 0, 6e6)
    assert.deepEqual(run(old), expected)
    const untranscribed = fact('a', 5e6)
    assert.deepEqual(run({ ...untranscribed, signals: { ...untranscribed.signals, speechSpansUs: [{ startUs: 2e6, endUs: 3e6 }] } }), expected)
    assert.deepEqual(run({ ...old, signals: { ...old.signals, speechSpansUs: [] } }), duckingEnvelope([], 0, 6e6))
  })
})

describe('filter graph, smart GOP planning and MP4 export', () => {
  test('201 discontinuous audio clips trim by sample and retain both constant-duration edges', () => {
    const t = compileTimeline(intent(cuts(201)), [fact()], opts)
    const graph = buildFilterComplexScript(t, input)
    assert.equal(graph.match(/atrim=start_sample=/gu)?.length, 201)
    assert.equal(graph.match(/afade=t=/gu)?.length, 402)
    assert.ok(!graph.includes('acrossfade'))
    assert.match(graph, /loudnorm=I=-16:TP=-1\.5/u)
    const command = buildExportCommand(t, input, 'h264_mf', 'job.ffscript', 'output.mp4')
    assert.equal(command[command.indexOf('-movflags') + 1], '+faststart')
    assert.ok(command.includes('-filter_complex_script'))
    assert.ok(buildExportCommand(t, input, 'h264_videotoolbox', 'job.ffscript', 'output.mp4').includes('h264_videotoolbox'))
  })

  test('copy only complete GOPs between cut edges; LUT or split screen requires encoding', () => {
    const c = clip('c', 200_000, 3_500_000)
    const f = { ...fact('a', 4e6), keyframesUs: [0, 1e6, 2e6, 3e6] }
    const t = compileTimeline(intent([c]), [f], opts)
    assert.deepEqual(planSmartGop(t, [f]).map(p => [p.mode, p.sourceStartUs, p.sourceEndUs]), [
      ['encode', 200_000, 1e6],
      ['copy', 1e6, 3e6],
      ['encode', 3e6, 3_500_000],
    ])
    for (const effects of [{ lutId: 'film', lutIntensity: 1 }, { dualScreenSplitRatio: 0.35 }]) {
      const filtered = compileTimeline(intent([{ ...c, ...effects }]), [f], opts)
      assert.deepEqual(planSmartGop(filtered, [f]).map(p => p.mode), ['encode'])
    }
  })

  test('renderers report pending transitions by seam ID while compiled timelines keep the events', async () => {
    const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
    mkdirSync(root, { recursive: true })
    const dir = mkdtempSync(join(root, 'b3-seams-'))
    try {
      for (const kind of ['hard', 'j_cut', 'l_cut', 'dissolve', 'ai_bridge'] as const) {
        const seam = {
          seamId: 'seam-42',
          leftClipId: 'left',
          rightClipId: 'right',
          kind,
          offsetUs: 150_000,
          preGuardUs: 90_000,
          postGuardUs: 120_000,
        }
        const t = compileTimeline(intent([clip('left', 0, 1e6), clip('right', 2e6, 3e6)], { seams: [seam] }), [fact()], opts)
        assert.equal(t.seams[0]?.kind, kind)
        if (kind === 'dissolve' || kind === 'ai_bridge') {
          const message = new RegExp('seam-42.*' + (kind === 'dissolve' ? '叠化' : 'AI 桥接'))
          assert.throws(() => buildFilterComplexScript(t, input), message)
          await assert.rejects(exportMp4(t, input, { ffmpegPath: 'unused', encoder: 'libopenh264', outputPath: join(dir, 'result.mp4') }), message)
        } else {
          assert.match(buildFilterComplexScript(t, input), /\[vout\]/u)
        }
      }
      assert.deepEqual(readdirSync(dir), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const ffmpeg = process.env.HBS_VIDEO_TEST_FFMPEG
  const ffprobe = process.env.HBS_VIDEO_TEST_FFPROBE
  test('real decoded cuts, subtitles, chapters, smart copy and abort cleanup', { skip: !ffmpeg || !ffprobe }, async () => {
    const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
    mkdirSync(root, { recursive: true })
    const dir = mkdtempSync(join(root, 'b3-render-'))
    try {
      const source = join(dir, 'a.mp4')
      const generate = spawnSync(
        ffmpeg!,
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=320x180:rate=30:duration=4',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000:duration=4',
          '-c:v',
          'libopenh264',
          '-b:v',
          '600k',
          '-g',
          '30',
          '-c:a',
          'aac',
          source,
        ],
        { encoding: 'utf8' },
      )
      assert.equal(generate.status, 0, generate.stderr)
      const f = { ...fact('a', 4e6), keyframesUs: [0, 1e6, 2e6, 3e6] }
      const cutsList = [clip('c', 200_000, 3_500_000)]
      const t = compileTimeline(intent(cutsList), [f], opts)
      const files = [{ ...input[0]!, path: source }]
      const output = join(dir, 'smart.mp4')
      const base = { ffmpegPath: ffmpeg!, ffprobePath: ffprobe!, encoder: 'libopenh264', outputPath: output }
      const progress: number[] = []
      const result = await exportMp4(t, files, { ...base, smartGopFacts: [f], onProgress: (p: number) => progress.push(p) })
      assert.equal(result.smartRendered, true, result.smartRenderReason)
      assert.equal(progress[0], 0)
      assert.equal(progress.at(-1), 100)
      function frameHashes(path: string) {
        const frames = spawnSync(ffmpeg!, ['-v', 'error', '-xerror', '-i', path, '-map', '0:v:0', '-an', '-f', 'framemd5', '-'], { encoding: 'utf8' })
        assert.equal(frames.status, 0, frames.stderr)
        return frames.stdout
          .split(/\r?\n/u)
          .filter(s => /^0,/u.test(s))
          .map(s => s.split(',').at(-1)?.trim())
      }
      assert.deepEqual(frameHashes(output).slice(24, 84), frameHashes(source).slice(30, 90))
      const withTitles = compileTimeline(intent(cutsList), [fact('a', 4e6, [word('title', 400_000, 1_200_000, 'Start')])], opts)
      const normal = join(dir, 'captions.mp4')
      await exportMp4(withTitles, files, { ...base, outputPath: normal, chapters: [{ chapterId: 'c1', title: '开幕', startUs: 0 }] })
      const subbed = join(dir, 'switchable.mp4')
      await exportMp4(withTitles, files, {
        ...base,
        outputPath: subbed,
        subtitleMode: 'track',
        chapters: [{ chapterId: 'c1', title: '开幕', startUs: 0 }],
      })
      const subtitle = spawnSync(ffprobe!, ['-v', 'error', '-select_streams', 's:0', '-show_entries', 'stream=codec_name', '-of', 'default=nk=1:nw=1', subbed], {
        encoding: 'utf8',
      })
      assert.equal(subtitle.stdout.trim(), 'mov_text')
      const extracted = spawnSync(ffmpeg!, ['-v', 'error', '-i', subbed, '-map', '0:s:0', '-f', 'srt', '-'], { encoding: 'utf8' })
      assert.equal(extracted.status, 0, extracted.stderr)
      assert.match(extracted.stdout, /00:00:00,200 --> 00:00:01,000\r?\nStart/u)
      const camera = compileTimeline(
        intent([{ ...clip('p', 0, 1e6), cameraPreset: 'press' }], { bgmTracks: [{ assetId: 'a', startUs: 0, endUs: 1e6, volumeDb: -3 }] }),
        [fact('a', 4e6, [word('speech', 300_000, 650_000)])],
        opts,
      )
      await exportMp4(camera, files, { ...base, outputPath: join(dir, 'camera-music.mp4') })
      for (const path of [output, normal]) {
        const verify = spawnSync(
          ffprobe!,
          ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames,duration:chapter=start_time', '-of', 'json', path],
          { encoding: 'utf8' },
        )
        assert.equal(verify.status, 0, verify.stderr)
        assert.equal(verify.stderr, '')
        const info = JSON.parse(verify.stdout) as { streams: { codec_type: string; nb_read_frames: string; duration: string }[]; chapters?: unknown[] }
        assert.equal(Number(info.streams.find(s => s.codec_type === 'video')?.nb_read_frames), 99)
        assert.ok(Math.abs(Number(info.streams.find(s => s.codec_type === 'audio')?.duration) - 3.3) < 0.001)
        if (path === normal) assert.equal(info.chapters?.length, 1)
      }
      const before = readFileSync(output)
      await assert.rejects(exportMp4(t, files, { ...base, signal: AbortSignal.abort() }))
      assert.deepEqual(readFileSync(output), before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
