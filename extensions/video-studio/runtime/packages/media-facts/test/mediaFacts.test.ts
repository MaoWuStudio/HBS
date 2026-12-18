// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase, ProjectRepo } from '../../contracts-store/src/index.ts'
import {
  SubtitleEvidence,
  alignTtsSentences,
  analyzeMedia,
  buildDualTranscript,
  computeWaveformPeaksFromStream,
  detectAudioPeaks,
  detectBeatGrid,
  extractBoundaryFrame,
  generateProxy,
  listedVideoEncoders,
  measureMotion,
  parseProbeMetadata,
  probeMedia,
  probeVideoEncoders,
  resolveMediaToolchain,
  splitShots,
} from '../src/index.ts'
import type { GrayFrame } from '../src/signals/roiMotionDetector.ts'
import { commandText } from '../src/toolchain/process.ts'
import { installLockedToolchain } from '../src/toolchain/resolver.ts'

describe('dual transcript builder', () => {
  test('disfluencies, repeated starts and original event spans survive timestamped ASR', () => {
    const list = ['嗯', '这个', '面板', '它', '那个', '这个', '面板', '它', '不对', '我', '重说', '一遍', 'um', '好了']
    const raw = {
      words: list.map((word, i) => ({ word, startMs: i * 100, endMs: (i + 1) * 100, speaker: 'A' })),
      acousticEvents: [
        { kind: '<|LAUGHTER|>', startMs: 50, endMs: 200 },
        { kind: 'scream', startMs: 1000, endMs: 1050 },
        { kind: 'crowd_chant', startMs: 0, endMs: 100 },
        { kind: 'applause' },
      ],
    }
    const { transcript, acousticEvents, unmappedAcousticEvents } = buildDualTranscript(raw)
    assert.deepEqual(transcript.verbatimWords.filter(w => w.isFiller).map(w => w.text), ['嗯', '那个', 'um'])
    assert.deepEqual(transcript.verbatimWords.filter(w => w.isRepetition).map(w => w.text), ['这个', '面板', '它'])
    assert.deepEqual(transcript.displayWords.map(w => w.text), ['这个', '面板', '它', '好了'])
    assert.deepEqual(acousticEvents.map(e => [e.kind, e.wordIds]), [['laughter', ['w1', 'w2']], ['scream', ['w11']]])
    assert.equal(unmappedAcousticEvents.length, 2)
    assert.deepEqual(unmappedAcousticEvents[0], { raw: raw.acousticEvents[2], wordIds: ['w1'] })
    assert.equal(acousticEvents.length + unmappedAcousticEvents.length, raw.acousticEvents.length)
  })

  test('inline acoustic tags, segment-only transcripts and TTS timing anchors', () => {
    const inline = buildDualTranscript({ words: [{ word: 'hi', startMs: 0, endMs: 10 }, { word: '<|LAUGHTER|>', startMs: 10, endMs: 20 }] })
    assert.deepEqual(inline.acousticEvents[0]?.wordIds, ['w1'])
    const segment = buildDualTranscript({ segments: [{ text: 'Hello there', startMs: 200, endMs: 1200 }] })
    assert.equal(segment.transcript.verbatimWords[0]?.startUs, 200000)
    assert.equal(segment.transcript.verbatimWords.at(-1)?.endUs, 1200000)
    const tts = alignTtsSentences([
      { sentenceId: '1', text: '第一句', durationUs: 400000, breathPauseUs: 50000 },
      { sentenceId: '2', text: 'yes', durationUs: 300000, wordTimings: [{ text: 'yes', startUs: 50000, endUs: 250000 }] },
    ])
    assert.equal(tts.verbatimWords.at(-1)?.startUs, 500000)
    assert.equal(tts.verbatimWords.at(-1)?.endUs, 700000)
    assert.throws(() => alignTtsSentences([{ sentenceId: 'x', text: 'y', durationUs: 1, wordTimings: [{ text: 'y', startUs: 1, endUs: 2 }] }]))
  })

  test('asset-scoped IDs are stable across reanalysis and disjoint across media', () => {
    const raw = { words: [{ word: 'hey', startMs: 0, endMs: 70 }], acousticEvents: [{ kind: 'speech_burst', startMs: 0, endMs: 70 }] }
    const a = buildDualTranscript(raw, 'a')
    const b = buildDualTranscript(raw, 'b')
    const word = a.transcript.verbatimWords[0]!
    assert.notEqual(word.wordId, b.transcript.verbatimWords[0]!.wordId)
    assert.notEqual(word.sentenceId, b.transcript.verbatimWords[0]!.sentenceId)
    assert.notEqual(a.acousticEvents[0]!.id, b.acousticEvents[0]!.id)
    assert.deepEqual(a.transcript.displayWords[0]!.sourceWordIds, [word.wordId])
    assert.deepEqual(a.acousticEvents[0]!.wordIds, [word.wordId])
    assert.deepEqual(buildDualTranscript(raw, 'a'), a)
    const tts = alignTtsSentences(
      [{ sentenceId: '1', text: 'sound', durationUs: 250000, wordTimings: [{ word: 'sound', startMs: 50, endMs: 120 }] }],
      'sample',
    )
    assert.deepEqual(tts.verbatimWords.map(w => [w.startUs, w.endUs]), [[50000, 120000]])
  })
})

describe('visual shot split and burned-subtitle detection', () => {
  function frame(value: number, ptsUs: number): GrayFrame {
    return { pixels: new Uint8Array(160 * 100).fill(value), width: 160, height: 100, ptsUs }
  }

  test('three full-frame hard cuts split three exact PTS boundaries, retaining a real representative frame', () => {
    let prev: GrayFrame | undefined
    const motion = Array.from({ length: 80 }, (_, i) => {
      const next = frame([0, 80, 160, 240][Math.floor(i / 20)]!, i * 40000)
      const result = measureMotion(next, prev)
      prev = next
      return result
    })
    assert.equal(motion[0]!.isBlack, true)
    const shots = splitShots('source', motion, 3200000)
    assert.deepEqual(shots.map(s => s.startUs), [0, 800000, 1600000, 2400000])
    assert.ok(shots.every(s => s.representativePtsUs! >= s.startUs && s.representativePtsUs! < s.endUs && s.avgMotion === 0))
    assert.deepEqual(splitShots('short', motion.slice(0, 2), 80000), [])
  })

  test('only persistent bottom-band strokes trigger the hard-subtitle crop hint', () => {
    const clean = new SubtitleEvidence()
    const text = new SubtitleEvidence()
    const flash = new SubtitleEvidence()
    for (let i = 0; i < 10; i++) {
      const f = frame(70 + i * 2, i * 100000)
      clean.add(f)
      if (i) flash.add(f)
      for (let y = 85; y <= 93; y++) for (let x = 18 + i; x < 143; x += 3) f.pixels[y * 160 + x] = 235
      text.add(f)
      if (!i) flash.add(f)
    }
    assert.equal(clean.result().hasBurnedInSubtitles, false)
    assert.equal(flash.result().hasBurnedInSubtitles, false)
    assert.equal(text.result().hasBurnedInSubtitles, true)
    assert.ok(text.result().recommendedBottomCropRatio >= 0.14 && text.result().recommendedBottomCropRatio <= 0.18)
  })
})

describe('streaming waveform and audio signals', () => {
  async function* chunks(buffer: Buffer, step: number) {
    for (let pos = 0; pos < buffer.length; pos += step) yield buffer.subarray(pos, pos + step)
  }

  test('sixty minutes of streaming PCM has constant working memory and complete multirate output', async t => {
    const second = Buffer.alloc(48_000)
    second.writeInt16LE(30_000, 0)
    async function* seconds(length: number) {
      for (let i = 0; i < length; i++) yield second
    }
    await computeWaveformPeaksFromStream(seconds(20), 1, () => {})
    const initial = process.memoryUsage.rss()
    let peak = initial
    async function* monitored() {
      for await (const block of seconds(3600)) {
        yield block
        peak = Math.max(peak, process.memoryUsage.rss())
      }
    }
    const counts = await computeWaveformPeaksFromStream(monitored(), 1, () => {})
    assert.deepEqual(counts, { 240: 864000, 24: 86400, 4: 14400 })
    t.diagnostic('60 分钟 PCM RSS 增量 ' + (peak - initial) + ' 字节')
    assert.ok(peak - initial < 24 * 1024 * 1024)
  })

  test('fragmented bytes and partial windows preserve min/max and sample-weighted RMS', async () => {
    const pcm = Buffer.alloc(202)
    for (let i = 0; i < 100; i++) pcm.writeInt16LE(-32768, i * 2)
    pcm.writeInt16LE(32767, 200)
    const output: number[][] = []
    await computeWaveformPeaksFromStream(chunks(pcm, 3), 1, (rate, min, max, rms) => output.push([rate, min, max, rms]))
    assert.deepEqual(output[0], [240, -32768, -32768, 32768])
    assert.deepEqual(output[1], [240, 32767, 32767, 32767])
    assert.deepEqual(output.at(-1), [4, -32768, 32767, 32768])
    await assert.rejects(computeWaveformPeaksFromStream(chunks(Buffer.alloc(3), 2), 1, () => {}))
  })

  test('separate stereo peaks retain a right-only or left-only signal and exact span boundaries', async () => {
    for (const active of [0, 1]) {
      const pcm = Buffer.alloc(48_000 * 4)
      for (let i = 0; i < 24_000; i++) pcm.writeInt16LE(16000, i * 4 + active * 2)
      const data = await detectAudioPeaks(chunks(pcm, 113), 2, 48000, { num: 30000, den: 1001 })
      assert.equal(data.channelPeaks[active]!.length, 30)
      assert.ok(data.channelPeaks[active]![0]! > 0.4)
      assert.equal(Math.max(...data.channelPeaks[1 - active]!), 0)
      assert.equal(data.speechSpansUs[0]!.startUs, 0)
      assert.equal(data.silenceSpansUs.at(-1)!.endUs, 1_000_000)
      assert.equal(data.silenceSpansUs[0]!.startUs, data.speechSpansUs[0]!.endUs)
    }
  })

  test('spectral flux finds separated kick attacks while silence produces an empty beat grid', async () => {
    const pcm = Buffer.alloc(48_000 * 2)
    const rate = 24_000
    assert.deepEqual(await detectBeatGrid(chunks(pcm, 503), 1, rate), [])
    for (const t of [0.25, 0.75, 1.25, 1.75]) {
      for (let i = 0; i < 1200; i++) {
        pcm.writeInt16LE(Math.round(23000 * Math.exp(-i / 300) * Math.sin((i * 2 * Math.PI * 100) / rate)), (t * rate + i) * 2)
      }
    }
    const beats = await detectBeatGrid(chunks(pcm, 503), 1, rate)
    for (const target of [250000, 750000, 1250000, 1750000]) assert.ok(beats.some(b => Math.abs(b - target) < 60_000))
  })
})

describe('toolchain resolution and media probing', () => {
  async function fixture(t: TestContext) {
    const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(join(root, 'video-facts-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  test('only supported advertised H.264 encoders are returned in platform priority order', () => {
    const list = ['other_encoder', 'h264_mf', 'h264_qsv', 'libopenh264', 'h264_amf', 'h264_nvenc', 'h264_videotoolbox']
      .map(name => ' V....D ' + name + ' codec')
      .join('\n')
    assert.deepEqual(listedVideoEncoders(list, 'win32'), ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf', 'libopenh264'])
    assert.deepEqual(listedVideoEncoders(list, 'darwin'), ['h264_videotoolbox', 'libopenh264'])
  })

  test('verify archive digest before extraction, clean failure and reuse authenticated content offline', async t => {
    const dir = await fixture(t)
    const src = join(dir, 'sample')
    const cache = join(dir, 'cache')
    await mkdir(src)
    await writeFile(join(src, 'engine'), 'fixture A')
    await writeFile(join(src, 'probe'), 'fixture B')
    await commandText('tar', ['-cf', join(dir, 'source.tar'), '-C', src, 'engine', 'probe'])
    const bytes = await readFile(join(dir, 'source.tar'))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const lock = { url: 'https://fixture.invalid/source.tar', sha256, ffmpeg: 'engine', ffprobe: 'probe' }
    const corrupt = async () =>
      (async function* () {
        yield Buffer.from('corrupted')
      })()
    await assert.rejects(installLockedToolchain(cache, lock, corrupt), /SHA-256/)
    assert.deepEqual(await readdir(cache), [])
    const download = async () =>
      (async function* () {
        yield bytes.subarray(0, 5)
        yield bytes.subarray(5)
      })()
    const installed = await installLockedToolchain(cache, lock, download)
    assert.equal(await readFile(installed.ffmpegPath, 'utf8'), 'fixture A')
    await writeFile(installed.ffprobePath, 'changed')
    const repaired = await installLockedToolchain(cache, lock, async () => {
      throw new Error('unexpected network')
    })
    assert.equal(await readFile(repaired.ffprobePath, 'utf8'), 'fixture B')
  })

  test('metadata preserves rational frame rate, signed orientation, channel layout and precise duration', () => {
    const meta = parseProbeMetadata({
      format: { start_time: '1.000000', duration: '14400.012345' },
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'h264',
          width: 1280,
          height: 720,
          time_base: '1/90000',
          r_frame_rate: '60/1',
          avg_frame_rate: '30000/1001',
          side_data_list: [{ rotation: -90 }],
        },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000', channel_layout: 'stereo', time_base: '1/48000' },
      ],
    })
    assert.equal(meta.durationUs, 14_400_012_345)
    assert.equal(meta.rotationDeg, -90)
    assert.equal(meta.channelLayout, 'stereo')
    assert.deepEqual(meta.fpsRate, { num: 30000, den: 1001 })
    assert.equal(meta.isVfr, true)
  })

  test('real variable-frame-rate media produces exact PTS, PCM facts, pixel-sized stills and a CFR proxy', async t => {
    const dir = await fixture(t)
    const missing = new Error('No local LGPL binaries')
    let tools
    try {
      tools = await resolveMediaToolchain({
        pluginDataDir: dir,
        envPath: process.env.HBS_VIDEO_B2_TOOL_BIN ?? process.env.PATH,
        downloadImpl: async () => {
          throw missing
        },
      })
    } catch (error) {
      if (error !== missing || process.env.HBS_VIDEO_B2_TOOL_BIN) throw error
      t.skip(missing.message)
      return
    }
    const source = join(dir, 'fixture.mkv')
    await commandText(tools.ffmpegPath, [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x96:rate=10:duration=2',
      '-itsoffset',
      '0.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1.5',
      '-vf',
      "select='not(eq(n,3)+eq(n,6))'",
      '-af',
      'pan=stereo|c0=c0|c1=0*c0',
      '-fps_mode',
      'vfr',
      '-c:v',
      'ffv1',
      '-c:a',
      'pcm_s16le',
      source,
    ])
    const meta = await probeMedia(tools, source)
    assert.equal(meta.isVfr, true)
    assert.deepEqual(meta.ptsUs.slice(0, 6), [0, 100000, 200000, 400000, 500000, 700000])
    assert.equal(meta.keyframesUs[0], 0)
    const { asset, facts } = await analyzeMedia({
      toolchain: tools,
      sourcePath: source,
      assetId: 'a',
      role: 'broll',
      outputDir: dir,
      asrResult: { words: [{ word: '开始', startMs: 600, endMs: 900 }], acousticEvents: [{ kind: 'doorbell', startMs: 620, endMs: 640 }] },
    })
    assert.equal(asset.width, 160)
    assert.deepEqual(facts.keyframesUs, meta.keyframesUs)
    assert.equal(facts.signals.roiMotion.length, 18)
    assert.ok(Math.max(...facts.signals.channelPeaks[0]!) > 0.1)
    assert.equal(facts.signals.channelPeaks[0]![0], 0)
    assert.ok(facts.signals.speechSpansUs![0]!.startUs >= 300_000)
    assert.equal(facts.signals.silenceSpansUs![0]!.startUs, 0)
    assert.equal(Math.max(...facts.signals.channelPeaks[1]!), 0)
    const db = openDatabase(join(dir, 'facts.sqlite'))
    try {
      const repo = new ProjectRepo(db)
      repo.createProject({ projectId: 'p', title: '转写与信号' })
      repo.saveAsset('p', asset)
      repo.saveFactIndex('p', facts)
      const saved = repo.getFactIndex('p', 'a')!
      assert.deepEqual(saved.signals.speechSpansUs, facts.signals.speechSpansUs)
      assert.deepEqual(saved.signals.silenceSpansUs, facts.signals.silenceSpansUs)
      assert.deepEqual(saved.unmappedAcousticEvents, [
        { raw: { kind: 'doorbell', startMs: 620, endMs: 640 }, wordIds: [saved.transcript.verbatimWords[0]!.wordId] },
      ])
    } finally {
      db.close()
    }
    assert.ok(facts.waveformPeaksPath)
    const waveform = JSON.parse(await readFile(facts.waveformPeaksPath, 'utf8'))
    assert.equal(waveform.levels[0].count, 480)
    const still = await extractBoundaryFrame(tools, source, join(dir, 'boundary.png'), 400000)
    const png = await readFile(still)
    assert.equal(png.readUInt32BE(16), 160)
    assert.equal(png.readUInt32BE(20), 96)
    const checksum = async (args: string[]) =>
      (await commandText(tools.ffmpegPath, ['-v', 'error', ...args, '-an', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'hash', '-'])).trim()
    assert.equal(await checksum(['-i', still]), await checksum(['-i', source, '-vf', "select='eq(n,3)'"]))
    const encoders = await probeVideoEncoders(tools.ffmpegPath)
    if (!encoders.length) {
      t.diagnostic('本机没有可运行的 H.264 编码器')
      return
    }
    const progress: number[] = []
    const proxy = await generateProxy(tools, source, join(dir, 'proxy.mp4'), encoders[0], n => progress.push(n))
    const output = await probeMedia(tools, proxy)
    assert.deepEqual(output.fpsRate, { num: 30, den: 1 })
    assert.ok(output.height <= 480 && progress.length > 0)
    assert.ok(output.streams.some(s => s.codec === 'aac'))
    const cancelled = AbortSignal.abort()
    await assert.rejects(generateProxy(tools, source, join(dir, 'cancelled.mp4'), encoders[0], undefined, cancelled))
  })
})
