// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  computeSeamAuditionWindow,
  evaluateAudioSegmentGain,
  evaluateDuckingGainDb,
  type CompiledAudioSegmentLike,
} from '../src/playback/audioScheduler.ts'
import {
  FANCY_CAPTION_PRESETS,
  resolveActiveCaptionState,
  resolveSpeakerColor,
  type CaptionCueInput,
} from '../src/playback/fancyCaptionClip.ts'
import {
  buildMotionCardSrcdoc,
  computeActiveMotionCards,
  sanitizeMotionTokens,
  type MotionCardDescriptor,
} from '../src/playback/htmlMotionClip.ts'
import {
  computeFrameDurationUs,
  createAssetStreamResolverFromMap,
  createTimelinePlayer,
  findActiveAudioSegments,
  findActiveVideoSegments,
  stepPlayheadByFrames,
  type CompiledTimelineLike,
  type DecodableVideoClip,
} from '../src/playback/timelinePlayer.ts'
import {
  DUAL_SCREEN_MAX_RATIO,
  DUAL_SCREEN_MIN_RATIO,
  LUT_PRESETS,
  clampDualScreenSplitRatio,
  computeDualScreenGeometry,
  evaluateCameraTransform,
  parseHexColorToRgb,
  resolveEffectUniforms,
  rgbToHsv,
} from '../src/playback/webglEffects.ts'

describe('timeline player and audio scheduler', () => {
  function createSampleTimeline(): CompiledTimelineLike {
    return {
      projectId: 'proj-1',
      intentRevision: 3,
      totalDurationUs: 6_000_000,
      fpsRate: { num: 30, den: 1 },
      sampleRate: 48_000,
      width: 1280,
      height: 720,
      aspect: '16:9',
      videoSegments: [
        {
          segmentId: 'v0',
          clipId: 'c0',
          assetId: 'asset-a',
          sourceStartUs: 1_000_000,
          sourceEndUs: 4_000_000,
          outputStartUs: 0,
          outputEndUs: 3_000_000,
          sameRunWithPrev: false,
          trackIndex: 0,
          effects: { lutId: 'gold', lutIntensity: 0.8 },
        },
        {
          segmentId: 'v1',
          clipId: 'c1',
          assetId: 'asset-b',
          sourceStartUs: 500_000,
          sourceEndUs: 6_500_000,
          outputStartUs: 3_000_000,
          outputEndUs: 6_000_000,
          sameRunWithPrev: false,
          trackIndex: 0,
          speed: 2,
          effects: { cameraPreset: 'push', zoomScale: 1 },
        },
        {
          segmentId: 'v-ov',
          clipId: 'ov-1',
          assetId: 'asset-ov',
          sourceStartUs: 0,
          sourceEndUs: 2_000_000,
          outputStartUs: 2_000_000,
          outputEndUs: 4_000_000,
          sameRunWithPrev: false,
          trackIndex: 1,
          effects: {},
        },
      ],
      audioSegments: [
        {
          segmentId: 'a0',
          clipId: 'c0',
          assetId: 'asset-a',
          sourceStartUs: 1_000_000,
          sourceEndUs: 4_000_000,
          outputStartUs: 0,
          outputEndUs: 3_000_000,
          startSample: 0,
          endSample: 144_000,
          fadeInUs: 3_000,
          fadeOutUs: 3_000,
          skipFadeIn: false,
          skipFadeOut: false,
          volumeDb: 0,
        },
        {
          segmentId: 'bgm0',
          clipId: 'bgm',
          assetId: 'asset-bgm',
          sourceStartUs: 0,
          sourceEndUs: 6_000_000,
          outputStartUs: 0,
          outputEndUs: 6_000_000,
          startSample: 0,
          endSample: 288_000,
          fadeInUs: 100_000,
          fadeOutUs: 100_000,
          skipFadeIn: false,
          skipFadeOut: false,
          volumeDb: -6,
          duckingKeyframes: [
            { outputTimeUs: 0, gainDb: 0 },
            { outputTimeUs: 750_000, gainDb: 0 },
            { outputTimeUs: 1_000_000, gainDb: -12 },
            { outputTimeUs: 3_000_000, gainDb: -12 },
            { outputTimeUs: 3_350_000, gainDb: 0 },
            { outputTimeUs: 6_000_000, gainDb: 0 },
          ],
        },
      ],
      subtitles: [],
      overlays: [
        {
          overlayId: 'ov-1',
          kind: 'broll',
          anchorStartWordId: 'w1',
          anchorEndWordId: 'w2',
          fallbackStartUs: 2_000_000,
          fallbackEndUs: 4_000_000,
          outputStartUs: 2_000_000,
          outputEndUs: 4_000_000,
          assetId: 'asset-ov',
          fitMode: 'trim',
          fadeInUs: 400_000,
          fadeOutUs: 400_000,
        },
      ],
      seams: [
        {
          seamId: 'seam-1',
          leftClipId: 'c0',
          rightClipId: 'c1',
          kind: 'hard',
          offsetUs: 0,
          preGuardUs: 90_000,
          postGuardUs: 120_000,
          outputTimeUs: 3_000_000,
        },
      ],
    }
  }

  test('findActiveVideoSegments and findActiveAudioSegments address cuts, speeds, track order and overlay fades accurately', () => {
    const tl = createSampleTimeline()

    const at22 = findActiveVideoSegments(tl, 2_200_000)
    assert.deepEqual(
      at22.map(m => m.segment.segmentId),
      ['v0', 'v-ov'],
    )
    assert.equal(at22[0]?.sourceTimeUs, 3_200_000)
    assert.equal(at22[1]?.sourceTimeUs, 200_000)
    assert.equal(at22[1]?.opacity, 0.5)

    const at40 = findActiveVideoSegments(tl, 4_000_000)
    assert.equal(at40.length, 1)
    assert.equal(at40[0]?.segment.segmentId, 'v1')
    assert.equal(at40[0]?.sourceTimeUs, 2_500_000)

    const audio15 = findActiveAudioSegments(tl, 1_500_000)
    assert.deepEqual(
      audio15.map(a => a.segment.segmentId),
      ['a0', 'bgm0'],
    )
  })

  test('evaluateDuckingGainDb and evaluateAudioSegmentGain match -12 dB envelope and qsin fades', () => {
    const tl = createSampleTimeline()
    const bgm = tl.audioSegments[1]! as CompiledAudioSegmentLike

    assert.ok(Math.abs(evaluateDuckingGainDb(bgm.duckingKeyframes, 875_000) - -6) < 1e-6)
    assert.equal(evaluateDuckingGainDb(bgm.duckingKeyframes, 2_000_000), -12)
    const gainAt2s = evaluateAudioSegmentGain(bgm, 2_000_000)
    assert.ok(Math.abs(gainAt2s - Math.pow(10, -18 / 20)) < 1e-6)
    assert.equal(evaluateAudioSegmentGain(bgm, 0), 0)
  })

  test('stepPlayheadByFrames and computeSeamAuditionWindow handle rational NTSC FPS and edge clamping', () => {
    assert.equal(computeFrameDurationUs({ num: 30, den: 1 }), 33_333)
    assert.equal(computeFrameDurationUs({ num: 30_000, den: 1001 }), 33_367)

    const stepped = stepPlayheadByFrames(0, 3, { num: 30, den: 1 }, 6_000_000)
    assert.equal(stepped, 100_000)
    assert.equal(stepPlayheadByFrames(stepped, -5, { num: 30, den: 1 }, 6_000_000), 0)

    const midWindow = computeSeamAuditionWindow(3_000_000, 6_000_000, 1.5)
    assert.equal(midWindow.startUs, 1_500_000)
    assert.equal(midWindow.endUs, 4_500_000)

    const edgeWindow = computeSeamAuditionWindow(500_000, 6_000_000, 1.5)
    assert.equal(edgeWindow.startUs, 0)
    assert.equal(edgeWindow.endUs, 2_000_000)
  })

  test('createTimelinePlayer supports seekUs, stepFrame, auditionSeam ±1.5s auto-pause and proxy/original hot switch', async () => {
    const tl = createSampleTimeline()
    const createdStreams: string[] = []
    const destroyedStreams: string[] = []
    const tickedTimes: Array<{ assetId: string; timeUs: number }> = []

    const assets = new Map([
      [
        'asset-a',
        {
          assetId: 'asset-a',
          originalStreamUrl: 'hbs-extension://tok/__file-lease/a-orig?lease=1',
          originalByteLength: 50_000_000,
          proxyStreamUrl: 'hbs-extension://tok/__slot-asset/p/0/proxies/a_480p.mp4?lease=2',
          proxyByteLength: 2_000_000,
        },
      ],
      [
        'asset-b',
        {
          assetId: 'asset-b',
          originalStreamUrl: 'hbs-extension://tok/__file-lease/b-orig?lease=3',
          originalByteLength: 60_000_000,
        },
      ],
      [
        'asset-ov',
        {
          assetId: 'asset-ov',
          originalStreamUrl: 'hbs-extension://tok/__file-lease/ov-orig?lease=4',
          originalByteLength: 10_000_000,
        },
      ],
      [
        'asset-bgm',
        {
          assetId: 'asset-bgm',
          originalStreamUrl: 'hbs-extension://tok/__file-lease/bgm-orig?lease=5',
          originalByteLength: 4_000_000,
        },
      ],
    ])

    let fakeNowMs = 0
    const auditionEnded: Array<{ startUs: number; endUs: number }> = []
    const playStates: boolean[] = []

    const player = createTimelinePlayer({
      initialPreviewMode: 'proxy',
      now: () => {
        fakeNowMs += 50
        return fakeNowMs
      },
      onPlayStateChange: p => playStates.push(p),
      onSeamAuditionEnded: win => auditionEnded.push({ startUs: win.startUs, endUs: win.endUs }),
      clipFactory: stream => {
        createdStreams.push(stream.streamUrl)
        const meta = { duration: 10_000_000, width: 1280, height: 720, audioSampleRate: 48_000, audioChanCount: 2 }
        const clip: DecodableVideoClip = {
          ready: Promise.resolve(meta),
          meta,
          async tick(timeUs) {
            tickedTimes.push({ assetId: stream.assetId, timeUs })
            return { audio: [], state: 'success' }
          },
          destroy() {
            destroyedStreams.push(stream.streamUrl)
          },
        }
        return { clip }
      },
    })

    try {
      const resolver = createAssetStreamResolverFromMap(assets)
      await player.loadTimeline(tl, resolver)
      assert.equal(player.getState().loadedClipCount, 4)
      assert.ok(createdStreams.includes('hbs-extension://tok/__slot-asset/p/0/proxies/a_480p.mp4?lease=2'))

      await player.seekUs(3_500_000)
      assert.equal(player.getState().playheadUs, 3_500_000)
      assert.ok(tickedTimes.some(t => t.assetId === 'asset-b' && t.timeUs === 1_500_000))

      const nextUs = await player.stepFrame(1)
      assert.equal(nextUs, 3_533_333)
      const prevUs = await player.stepFrame(-1)
      assert.equal(prevUs, 3_500_000)

      await player.setPreviewMode('original')
      assert.equal(player.getState().previewMode, 'original')
      assert.equal(player.getState().playheadUs, 3_500_000)
      assert.ok(createdStreams.includes('hbs-extension://tok/__file-lease/a-orig?lease=1'))
      assert.deepEqual(destroyedStreams, ['hbs-extension://tok/__slot-asset/p/0/proxies/a_480p.mp4?lease=2'])

      player.setPlaybackRate(2)
      const win = await player.auditionSeam(3_000_000, 0.2)
      assert.equal(win.startUs, 2_800_000)
      assert.equal(win.endUs, 3_200_000)

      const deadline = Date.now() + 2000
      while (auditionEnded.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      assert.equal(auditionEnded.length, 1)
      assert.deepEqual(auditionEnded[0], { startUs: 2_800_000, endUs: 3_200_000 })
      assert.equal(player.getState().playing, false)
      assert.equal(player.getState().playheadUs, 3_200_000)
      assert.equal(playStates.at(-1), false)
    } finally {
      player.destroy()
      assert.equal(player.getState().loadedClipCount, 0)
    }
  })
})

describe('fancy captions and HTML motion cards', () => {
  const sampleSubtitles: readonly CaptionCueInput[] = [
    {
      cueId: 'cue-1',
      clipId: 'clip-1',
      wordIds: ['w1', 'w2', 'w3'],
      outputStartUs: 1_000_000,
      outputEndUs: 3_000_000,
      text: '你好，鸿宝书 工作坊！',
      words: [
        { wordId: 'w1', text: '你好', outputStartUs: 1_000_000, outputEndUs: 1_500_000 },
        { wordId: 'w2', text: '鸿宝书', outputStartUs: 1_600_000, outputEndUs: 2_300_000 },
        { wordId: 'w3', text: '工作坊', outputStartUs: 2_300_000, outputEndUs: 3_000_000 },
      ],
      styleId: 'ktv',
      speakerId: 'speaker-a',
    },
  ]

  test('resolveActiveCaptionState locates active KTV word, preserves punctuation spans and applies brand primary highlight', () => {
    assert.equal(resolveActiveCaptionState(sampleSubtitles, 500_000, 1080), null)
    assert.equal(resolveActiveCaptionState(sampleSubtitles, 3_000_000, 1080), null)

    const state = resolveActiveCaptionState(sampleSubtitles, 1_950_000, 1080, {
      brandPrimaryColor: '#5AC8FA',
      fontScale: 1.2,
      bottomSafeAreaPercent: 18,
    })
    assert.ok(state)
    assert.equal(state.activeWordId, 'w2')
    assert.equal(state.activeWordIndex, 1)
    assert.equal(state.brandPrimaryColor, '#5AC8FA')
    assert.ok(Math.abs(state.bottomSafeAreaRatio - 0.18) < 1e-6)
    assert.equal(state.spans.map(s => s.text).join(''), '你好，鸿宝书 工作坊！')

    const activeSpan = state.spans.find(s => s.wordId === 'w2')
    assert.ok(activeSpan)
    assert.equal(activeSpan.isActive, true)
    assert.equal(activeSpan.color, '#5AC8FA')
    assert.ok(activeSpan.scale > 1.0)
    assert.ok(activeSpan.offsetYRatio < 0)

    const pastSpan = state.spans.find(s => s.wordId === 'w1')
    assert.ok(pastSpan)
    assert.equal(pastSpan.isPast, true)
    assert.equal(pastSpan.isActive, false)
  })

  test('resolveActiveCaptionState applies deterministic speaker colors and non-VIP preset styling rules', () => {
    assert.deepEqual(Object.keys(FANCY_CAPTION_PRESETS).sort(), ['clear', 'doc', 'gold', 'ktv', 'speaker', 'variety'])
    for (const preset of Object.values(FANCY_CAPTION_PRESETS)) {
      assert.equal(preset.isVip, false)
    }

    const colorA1 = resolveSpeakerColor('speaker-a')
    assert.equal(colorA1, resolveSpeakerColor('speaker-a'))
    assert.ok(['#FFDE4D', '#66E6FF', '#FFA6DB', '#A6FFA8'].includes(colorA1))

    const speakerState = resolveActiveCaptionState(sampleSubtitles, 1_200_000, 1080, {
      styleId: 'speaker',
      brandPrimaryColor: '#B0542F',
    })
    assert.ok(speakerState)
    assert.equal(speakerState.style.id, 'speaker')
    assert.equal(speakerState.speakerColor, colorA1)
    assert.equal(speakerState.spans.find(s => s.wordId === 'w3')?.color, colorA1)
    assert.equal(speakerState.spans.find(s => s.wordId === 'w1')?.color, '#B0542F')

    const docState = resolveActiveCaptionState(sampleSubtitles, 1_200_000, 1080, {
      styleId: 'doc',
      bottomSafeAreaPercent: 99,
    })
    assert.ok(docState)
    assert.equal(docState.bottomSafeAreaRatio, 0.4)
    assert.equal(docState.spans.find(s => s.wordId === 'w1')?.underline, true)

    const varietyState = resolveActiveCaptionState(sampleSubtitles, 1_200_000, 1080, { styleId: 'variety' })
    assert.equal(varietyState?.style.strokes.length, 2)

    const goldState = resolveActiveCaptionState(sampleSubtitles, 1_200_000, 1080, { styleId: 'gold' })
    assert.equal(goldState?.style.leftAccentBar, true)
    assert.ok(goldState?.style.backgroundColor)
  })

  test('HTML motion card tokens, active fade/z-order schedule and offline srcdoc CSP escaping', () => {
    const safe = sanitizeMotionTokens({
      '--motion-primary': '#B0542F',
      '--motion-surface': '#171b20',
      '--motion-bad': 'red; background: url(https://evil.example/a.png)',
      '--other-token': '#fff',
    })
    assert.deepEqual(safe, { '--motion-primary': '#B0542F', '--motion-surface': '#171b20' })

    const cards: readonly MotionCardDescriptor[] = [
      {
        overlayId: 'ov-top',
        motionCardId: 'card-top',
        outputStartUs: 1_000_000,
        outputEndUs: 5_000_000,
        fadeInUs: 500_000,
        fadeOutUs: 500_000,
        html: '<html><body></body></html>',
        params: { title: 'A' },
        zIndex: 2,
      },
      {
        overlayId: 'ov-base',
        motionCardId: 'card-base',
        outputStartUs: 1_000_000,
        outputEndUs: 3_000_000,
        html: '<html><body></body></html>',
        params: { title: 'B' },
        zIndex: 1,
      },
    ]

    assert.equal(computeActiveMotionCards(cards, 999_999).length, 0)
    const atFadeIn = computeActiveMotionCards(cards, 1_250_000)
    assert.deepEqual(
      atFadeIn.map(item => item.card.overlayId),
      ['ov-base', 'ov-top'],
    )
    assert.equal(atFadeIn[1]?.localSec, 0.25)
    assert.equal(atFadeIn[1]?.opacity, 0.5)

    const atFadeOut = computeActiveMotionCards(cards, 4_750_000)
    assert.equal(atFadeOut.length, 1)
    assert.equal(atFadeOut[0]?.card.overlayId, 'ov-top')
    assert.equal(atFadeOut[0]?.localSec, 3.75)
    assert.equal(atFadeOut[0]?.opacity, 0.5)

    const srcdoc = buildMotionCardSrcdoc({
      html: '<!doctype html><html><body><div id="root"></div></body></html>',
      params: { title: '利率与算力</script><img onerror=1>' },
      tokens: { '--motion-primary': '#5AC8FA' },
      viewport: { width: 1920, height: 1080, fps: 30, durationSec: 4 },
      initialLocalSec: 1.5,
      channelToken: 'tok-123',
    })
    assert.ok(srcdoc.includes('default-src &apos;none&apos;'))
    assert.ok(srcdoc.includes('window.__hbsStudio'))
    assert.ok(srcdoc.includes('--motion-primary:#5AC8FA'))
    assert.ok(srcdoc.includes('hbs:motion-card'))
    assert.ok(srcdoc.includes('snapshot-result'))
    assert.ok(srcdoc.includes('buildSnapshotSvg'))
    assert.ok(!srcdoc.includes('</script><img'))
    assert.ok(srcdoc.includes('\\u003c/script\\u003e'))
  })
})

describe('WebGL effects, camera presets and 9:16 dual-screen geometry', () => {
  test('resolveEffectUniforms linearly blends all 6 LUT presets and maps exposure/contrast/temperature 1:1 with backend', () => {
    const ctx = { srcWidth: 1920, srcHeight: 1080, dstWidth: 1920, dstHeight: 1080, progress: 0 }

    const identity = resolveEffectUniforms({}, ctx)
    assert.equal(identity.isIdentity, true)
    assert.equal(identity.lutId, 'none')
    assert.equal(identity.exposureGain, 1)
    assert.equal(identity.contrastGain, 1)
    assert.equal(identity.temperatureShift, 0)

    for (const id of ['none', 'clear', 'gold', 'cold', 'pop', 'bw'] as const) {
      assert.ok(LUT_PRESETS[id])
      const half = resolveEffectUniforms({ lutId: id, lutIntensity: 0.5 }, ctx)
      const full = resolveEffectUniforms({ lutId: id, lutIntensity: 1 }, ctx)
      assert.ok(Math.abs(half.lutSaturation - (1 + (LUT_PRESETS[id].sat - 1) * 0.5)) < 1e-6)
      assert.ok(Math.abs(full.lutSaturation - LUT_PRESETS[id].sat) < 1e-6)
      assert.ok(Math.abs(full.lutGrayscale - LUT_PRESETS[id].gray) < 1e-6)
    }

    const graded = resolveEffectUniforms({ exposure: 1, contrast: 0.25, temperature: 0.8 }, ctx)
    assert.equal(graded.isIdentity, false)
    assert.ok(Math.abs(graded.exposureGain - 2) < 1e-6)
    assert.ok(Math.abs(graded.contrastGain - 1.25) < 1e-6)
    assert.ok(Math.abs(graded.temperatureShift - Math.tanh(0.8)) < 1e-6)
  })

  test('evaluateCameraTransform matches backend filterGraphBuilder.ts formulas for all 6 camera presets', () => {
    assert.ok(Math.abs(evaluateCameraTransform('push', 1.1, 1).scale - 1.1 * 1.14) < 1e-6)
    assert.ok(Math.abs(evaluateCameraTransform('pull', 1, 0).scale - 1.14) < 1e-6)
    assert.ok(Math.abs(evaluateCameraTransform('pull', 1, 1).scale - 1.0) < 1e-6)
    assert.equal(evaluateCameraTransform('react', 1, 0.49).scale, 1)
    assert.equal(evaluateCameraTransform('react', 1, 0.5).scale, 1.35)

    const pressEnd = evaluateCameraTransform('press', 1, 1)
    assert.ok(Math.abs(pressEnd.scale - 1.2) < 1e-6)
    assert.ok(Math.abs(pressEnd.offsetX - 0.06 / 1.2) < 1e-6)
    assert.ok(Math.abs(pressEnd.offsetY - 0.03 / 1.2) < 1e-6)

    assert.ok(evaluateCameraTransform('spring', 1, 0.2).scale > 1.0)
    const expectedSpringEnd = 1 + 0.1 * (1 - Math.cos(Math.PI * 2.5) * Math.exp(-3))
    assert.ok(Math.abs(evaluateCameraTransform('spring', 1, 1).scale - expectedSpringEnd) < 1e-6)
  })

  test('chromaKey color parsing and 9:16_dual split geometry clamp and mirror backend layout', () => {
    assert.deepEqual(parseHexColorToRgb('#00ff00'), [0, 1, 0])
    assert.deepEqual(parseHexColorToRgb('0x00FF00'), [0, 1, 0])
    const hsv = rgbToHsv(0, 1, 0)
    assert.ok(Math.abs(hsv[0] - 1 / 3) < 1e-6)
    assert.equal(hsv[1], 1)
    assert.equal(hsv[2], 1)

    const uniforms = resolveEffectUniforms(
      { chromaKey: { color: '#00e020', tolerance: 0.22, blend: 0.09, despill: 0.7 } },
      { srcWidth: 1280, srcHeight: 720, dstWidth: 1280, dstHeight: 720 },
    )
    assert.equal(uniforms.chromaKey.enabled, true)
    assert.equal(uniforms.chromaKey.similarity, 0.22)
    assert.equal(uniforms.chromaKey.blend, 0.09)
    assert.equal(uniforms.chromaKey.despill, 0.7)
    assert.throws(() => parseHexColorToRgb('not-a-color'), /色键颜色格式无效/)

    assert.equal(clampDualScreenSplitRatio(0.05), DUAL_SCREEN_MIN_RATIO)
    assert.equal(clampDualScreenSplitRatio(0.88), DUAL_SCREEN_MAX_RATIO)
    assert.equal(clampDualScreenSplitRatio(0.35), 0.35)

    const geom = computeDualScreenGeometry(1920, 1080, 1080, 1920, 0.35, { enabled: true })
    assert.equal(geom.enabled, true)
    assert.equal(geom.splitRatio, 0.35)
    assert.ok(geom.topUvRect.y >= 0 && geom.topUvRect.y + geom.topUvRect.h <= 0.35 + 1e-6)
    assert.ok(geom.bottomUvRect.y >= 0.35 - 1e-6 && geom.bottomUvRect.y + geom.bottomUvRect.h <= 1 + 1e-6)
    assert.ok(geom.blurRadiusNorm > 0)

    const swapped = computeDualScreenGeometry(1920, 1080, 1080, 1920, 0.35, { enabled: true, swapped: true })
    assert.ok(swapped.topUvRect.y >= 0.35 - 1e-6)
    assert.ok(swapped.bottomUvRect.y + swapped.bottomUvRect.h <= 0.35 + 1e-6)
  })
})
