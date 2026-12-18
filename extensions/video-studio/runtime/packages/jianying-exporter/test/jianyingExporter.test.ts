// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { CompiledTimeline, MediaAssetRecord } from '../../contracts-store/src/index.ts'
import { exportJianyingDraft, validateDraftIntegrity } from '../src/index.ts'
import type { DraftContent, DraftMetaInfo } from '../src/index.ts'
import { captionPresets } from '../src/schema/nonVipPresets.ts'

async function fixture(t: TestContext) {
  const parent = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'video-draft-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bitmap = Buffer.alloc(54 + 16 * 3 * 9)
  bitmap.write('BM')
  bitmap.writeUInt32LE(bitmap.length, 2)
  bitmap.writeUInt32LE(54, 10)
  bitmap.writeUInt32LE(40, 14)
  bitmap.writeInt32LE(16, 18)
  bitmap.writeInt32LE(9, 22)
  bitmap.writeUInt16LE(1, 26)
  bitmap.writeUInt16LE(24, 28)
  bitmap.fill(180, 54)
  await writeFile(join(root, '画面.bmp'), bitmap)
  const wav = Buffer.alloc(44 + 16_000 * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  await writeFile(join(root, '原声.wav'), wav)
  const fpsRate = { num: 30000, den: 1001 }
  const image: MediaAssetRecord = {
    assetId: 'a',
    sourcePath: '画面.bmp',
    role: 'still',
    durationUs: 2_000_000,
    fpsRate,
    isVfr: false,
    rotationDeg: 0,
    sampleRate: 0,
    channels: 0,
    width: 16,
    height: 9,
  }
  const assets: MediaAssetRecord[] = [
    image,
    { ...image, assetId: 'voice', role: 'spine', width: 0, height: 0, sampleRate: 8000, channels: 1, sourcePath: '原声.wav' },
    { ...image, assetId: 'bgm', role: 'bgm', width: 0, height: 0, sampleRate: 8000, channels: 1, sourcePath: '原声.wav' },
  ]
  const segment = {
    segmentId: 'v',
    clipId: 'one',
    assetId: 'a',
    sourceStartUs: 0,
    sourceEndUs: 1_000_000,
    outputStartUs: 100_000,
    outputEndUs: 1_100_000,
  }
  const audio = {
    ...segment,
    segmentId: 's',
    assetId: 'voice',
    startSample: 800,
    endSample: 8800,
    fadeInUs: 3000,
    fadeOutUs: 12000,
    skipFadeIn: false,
    skipFadeOut: false,
    volumeDb: 0,
  }
  const timeline: CompiledTimeline = {
    projectId: 'p',
    intentRevision: 1,
    totalDurationUs: 1_200_000,
    fpsRate,
    sampleRate: 8000,
    width: 1080,
    height: 1920,
    aspect: '9:16_dual',
    videoSegments: [
      {
        ...segment,
        sameRunWithPrev: false,
        trackIndex: 0,
        effects: { dualScreenSplitRatio: 0.35, cameraPreset: 'slow_push', zoomScale: 1.08 },
      },
    ],
    audioSegments: [
      audio,
      {
        ...audio,
        segmentId: 'm',
        assetId: 'bgm',
        volumeDb: -3,
        duckingKeyframes: [
          { outputTimeUs: 100_000, gainDb: 0 },
          { outputTimeUs: 350_000, gainDb: -12 },
          { outputTimeUs: 1_100_000, gainDb: 0 },
        ],
      },
    ],
    subtitles: [
      {
        cueId: 'cue',
        clipId: 'one',
        wordIds: ['w', 'q'],
        outputStartUs: 100_000,
        outputEndUs: 900_000,
        text: '开场 🎬！',
        styleId: 'ktv',
        words: [
          { wordId: 'w', text: '开场', outputStartUs: 100_000, outputEndUs: 450_000 },
          { wordId: 'q', text: '🎬', outputStartUs: 500_000, outputEndUs: 900_000 },
        ],
      },
    ],
    seams: [],
    overlays: [],
    warnings: [],
  }
  const request = { timeline, assets, draftName: '时间线 / 初稿', outputRoot: join(root, 'drafts'), sourceRoot: root }
  return {
    root,
    request,
    async emit() {
      const receipt = await exportJianyingDraft(request)
      const content = JSON.parse(await readFile(join(receipt.draftDir, 'draft_content.json'), 'utf8')) as DraftContent
      const meta = JSON.parse(await readFile(join(receipt.draftDir, 'draft_meta_info.json'), 'utf8')) as DraftMetaInfo
      return { receipt, content, meta }
    },
  }
}

describe('draft integrity, concurrency and track layouts', () => {
  test('draft files are valid UTF-8 without a BOM, remain editable, and cross-reference live assets', async t => {
    const f = await fixture(t)
    const { content, meta, receipt } = await f.emit()
    const bytes = await readFile(join(receipt.draftDir, 'draft_content.json'))
    assert.equal(bytes[0], 0x7b)
    assert.ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('🎬'))
    assert.equal(meta.draft_root_path, f.request.outputRoot)
    assert.equal(meta.draft_fold_path, receipt.draftDir)
    assert.equal(meta.draft_name, f.request.draftName)
    assert.deepEqual(validateDraftIntegrity(content, meta), receipt.stats)
    for (const asset of [...content.materials.videos, ...content.materials.audios]) {
      assert.ok(isAbsolute(asset.path))
      assert.ok((await readFile(asset.path)).length > 0)
    }
    const v = content.tracks[0]!.segments[0]!
    v.extra_material_refs.push('00000000-0000-4000-8000-000000000000')
    assert.throws(() => validateDraftIntegrity(content, meta), /孤儿/)
    v.extra_material_refs.pop()
    v.material_id = content.materials.audios[0]!.id
    assert.throws(() => validateDraftIntegrity(content, meta), /对应类型/)
    v.material_id = content.materials.videos[0]!.id
    v.id = content.id
    assert.throws(() => validateDraftIntegrity(content, meta), /重复 UUID/)
  })

  test('concurrent same-name exports publish independently and failed exports leave no partial draft', async t => {
    const f = await fixture(t)
    const [first, second] = await Promise.all([f.emit(), f.emit()])
    assert.notEqual(first.receipt.draftDir, second.receipt.draftDir)
    const expected = [first.receipt.draftId, second.receipt.draftId].sort()
    assert.deepEqual((await readdir(f.request.outputRoot)).sort(), expected)
    await assert.rejects(exportJianyingDraft({ ...f.request, assets: [] }), /找不到素材/)
    await assert.rejects(exportJianyingDraft({ ...f.request, assets: f.request.assets.map(asset => ({ ...asset, sourcePath: 'missing' })) }))
    assert.deepEqual((await readdir(f.request.outputRoot)).sort(), expected)
  })

  test('an audio-only narration exports a real audio track with an empty canvas; denoise is reported', async t => {
    const f = await fixture(t)
    const input = f.request.timeline
    f.request.timeline = {
      ...input,
      videoSegments: [{ ...input.videoSegments[0]!, assetId: 'voice' }],
      audioSegments: [{ ...input.audioSegments[0]!, voiceDenoise: true }],
      subtitles: [],
    }
    const { content, receipt } = await f.emit()
    assert.deepEqual(content.tracks.map(track => track.type), ['audio'])
    assert.equal(content.materials.videos.length, 0)
    assert.equal(content.materials.audios.length, 1)
    assert.equal(content.duration, input.totalDurationUs)
    assert.ok(receipt.warnings.some(message => message.includes('人声降噪')))
  })

  test('a silent visual asset creates editable pictures without a spurious audio material', async t => {
    const f = await fixture(t)
    const input = f.request.timeline
    f.request.timeline = {
      ...input,
      aspect: '16:9',
      width: 1920,
      height: 1080,
      audioSegments: [{ ...input.audioSegments[0]!, assetId: 'a' }],
      subtitles: [],
    }
    const { content } = await f.emit()
    assert.deepEqual(content.tracks.map(track => track.type), ['video'])
    assert.equal(content.materials.audios.length, 0)
    assert.equal(content.materials.audio_fades.length, 0)
  })
})

describe('9:16 dual-screen, text styles, masks, UUIDs and audio keyframes', () => {
  test('35:65 split uses distinct four-corner crops, centers, mask twins and a blurred canvas', async t => {
    const { content } = await (await fixture(t)).emit()
    const [upper, lower] = content.materials.videos
    assert.ok(upper && lower)
    assert.equal(upper.path, lower.path)
    assert.notEqual(upper.id, lower.id)
    assert.notDeepEqual(upper.crop, lower.crop)
    const tracks = content.tracks.filter(track => track.type === 'video')
    assert.equal(tracks.length, 2)
    for (const [i, video] of [upper, lower].entries()) {
      const crop = video.crop
      for (const n of Object.values(crop)) assert.ok(n >= 0 && n <= 1)
      const fraction = i === 0 ? 0.35 : 0.65
      const aspect = ((crop.upper_right_x - crop.upper_left_x) * video.width) / ((crop.lower_left_y - crop.upper_left_y) * video.height)
      assert.ok(Math.abs(aspect - 1080 / (1920 * fraction)) < 1e-10)
      const segment = tracks[i]!.segments[0]!
      assert.equal(segment.material_id, video.id)
      assert.equal(segment.clip?.transform.y, i === 0 ? 0.65 : -0.35)
      assert.ok(segment.common_keyframes.some(key => key.property_type === 'KFTypeScaleX'))
    }
    assert.equal(tracks[1]!.segments[0]!.volume, 0)
    assert.ok(content.materials.canvases.some(v => v.type === 'canvas_blur' && v.blur === 0.375))
    assert.deepEqual(content.materials.common_mask.map(m => m.id), content.materials.masks.map(m => m.id))
  })

  test('six local free caption styles cover every character including UTF-16 pairs and punctuation', async t => {
    const f = await fixture(t)
    f.request.timeline = {
      ...f.request.timeline,
      subtitles: Object.keys(captionPresets).map((styleId, i) => ({
        ...f.request.timeline.subtitles[0]!,
        cueId: String(i),
        styleId,
        speakerId: '讲解者',
      })),
    }
    const { content, meta } = await f.emit()
    assert.equal(Object.keys(captionPresets).length, 6)
    for (const preset of Object.values(captionPresets)) {
      assert.equal(preset.isVip, false)
      assert.equal(preset.is_vip, false)
    }
    for (const raw of content.materials.texts) {
      const text = JSON.parse(raw.content) as { text: string; styles: { range: [number, number] }[] }
      let cursor = 0
      for (const style of text.styles) {
        assert.equal(style.range[0], cursor)
        assert.ok(style.range[1] > style.range[0] && style.range[1] <= text.text.length)
        cursor = style.range[1]
      }
      assert.equal(cursor, text.text.length)
      assert.equal(raw.is_vip, false)
    }
    assert.ok(
      content.materials.texts.some(raw =>
        JSON.parse(raw.content).styles.some((style: { range: number[] }) => style.range[0] === 3 && style.range[1] === 5),
      ),
    )
    content.materials.common_mask.pop()
    assert.throws(() => validateDraftIntegrity(content, meta), /蒙版双写/)
  })

  test('invalid nested paid styles and gaps in caption ranges are rejected', async t => {
    const { content, meta } = await (await fixture(t)).emit()
    const text = content.materials.texts[0]!
    text.content = JSON.stringify({ text: '文字', styles: [{ range: [0, 2], is_vip: true }] })
    assert.throws(() => validateDraftIntegrity(content, meta), /付费/)
    text.content = JSON.stringify({ text: '文字', styles: [{ range: [1, 2] }] })
    assert.throws(() => validateDraftIntegrity(content, meta), /范围/)
  })

  test('all entities have independent v4 IDs and integer microsecond time ranges', async t => {
    const f = await fixture(t)
    const { content, meta } = await f.emit()
    const ids = new Set<string>()
    function inspect(node: unknown) {
      if (node === null || typeof node !== 'object') return
      for (const [field, value] of Object.entries(node)) {
        if (field === 'common_mask') continue // mirrors legacy mask entities
        if (field === 'id') {
          assert.match(value, /^[A-F0-9]{8}-[A-F0-9]{4}-4[A-F0-9]{3}-[89AB][A-F0-9]{3}-[A-F0-9]{12}$/)
          assert.ok(!ids.has(value))
          ids.add(value)
        }
        if (field.endsWith('_timerange')) {
          for (const n of Object.values(value)) assert.ok(typeof n === 'number' && n >= 0 && Number.isSafeInteger(n))
        }
        inspect(value)
      }
    }
    inspect(content)
    assert.equal(content.fps, 30000 / 1001)
    assert.equal(meta.tm_duration, content.duration)
    assert.equal(meta.draft_id, content.id)
    const second = await f.emit()
    assert.ok(!ids.has(second.content.id))
    assert.ok(!ids.has(second.content.tracks[0]!.id))
    content.tracks[0]!.segments[0]!.target_timerange.start = 0.1
    assert.throws(() => validateDraftIntegrity(content, meta), /非负整数/)
  })

  test('BGM keyframe times are local and represent combined dB gain; primary audio carries edge fades', async t => {
    const { content } = await (await fixture(t)).emit()
    const tracks = content.tracks.filter(x => x.type === 'audio')
    assert.equal(tracks.length, 2)
    const bgm = tracks.find(track => track.name === '背景音乐')!.segments[0]!
    const points = bgm.common_keyframes.find(k => k.property_type === 'KFTypeVolume')!.keyframe_list
    assert.deepEqual(points.map(p => p.time_offset), [0, 250_000, 1_000_000])
    assert.equal(points[1]!.values[0], 10 ** (-15 / 20))
    const main = tracks.find(track => track.name === '原声')!.segments[0]!
    const fade = content.materials.audio_fades.find(x => main.extra_material_refs.includes(x.id))!
    assert.equal(fade.fade_in_duration, 3000)
    assert.equal(fade.fade_out_duration, 12000)
    assert.equal(content.tracks.find(x => x.type === 'video')!.segments[0]!.volume, 0)
  })
})
