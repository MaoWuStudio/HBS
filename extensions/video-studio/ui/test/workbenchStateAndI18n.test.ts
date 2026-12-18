// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { circledNumber, formatDurationShortUs, formatTimecodeUs, gridName } from '../src/dom.ts'
import {
  SUPPORTED_VIDEO_STUDIO_LOCALES,
  applyVideoStudioEnvironmentLanguage,
  ensureVideoStudioLocaleLoaded,
  getVideoStudioLocale,
  isVideoStudioLocaleLoaded,
  resetVideoStudioI18nForTest,
  resolveVideoStudioLocale,
  setVideoStudioLocaleLoaderForTest,
  subscribeVideoStudioLocale,
  t,
  type VideoStudioLocale,
} from '../src/i18n.ts'
import {
  ASPECT_OPTIONS,
  CAMERA_PRESET_OPTIONS,
  CAPTION_STYLE_OPTIONS,
  LUT_OPTIONS,
  MOTION_TEMPLATE_CATALOG,
  RECIPE_CATEGORIES,
  RECIPE_LIBRARY,
  SEAM_TRANSITION_OPTIONS,
  STUDIO_RECIPES,
  applyDirectEditToIntent,
  applyResynthesizedTtsSentenceToIntent,
  buildStructuredIntentDraft,
  buildTtsSentenceWordTimings,
  bytesToBase64,
  computeTimelineRulerTicks,
  createInitialIntentForRecipe,
  filterSubjectsByKind,
  inferMediaMimeFromPath,
  isFromDesignSubject,
  matchTtsSentenceId,
  normalizeAudioMimeAndExt,
  parseDataUrlBase64,
  planTtsVoiceReference,
  snapTimeUs,
  stageConsentedVoiceReferenceMedia,
  toggleWordRemovedInIntent,
} from '../src/state.ts'
import { VIDEO_STUDIO_ENGLISH } from '../src/translations.ts'
import type { StudioDirectEdit, StudioIntentCapsule, StudioSubject } from '../src/types.ts'
import { buildDomainMenuLabels, type ContextMenuDomain } from '../src/views/contextMenu.ts'

describe('workbench recipes, intent editing, timeline snapping and TTS staging', () => {
  test('createInitialIntentForRecipe initializes defaults and toggleWordRemovedInIntent toggles idempotently', () => {
    assert.equal(new Set(RECIPE_LIBRARY.map(r => r.id)).size, RECIPE_LIBRARY.length)
    for (const id of ['screen-demo-walkthrough', 'podcast-clip-vertical', 'timeline-history-doc', ...STUDIO_RECIPES.map(r => r.id)]) {
      assert.equal(createInitialIntentForRecipe('p', 0, id).recipeId, id)
    }

    const intent = createInitialIntentForRecipe('proj-1', 0, 'game-live-dual-9x16', ['sub-1'])
    assert.equal(intent.aspect, '9:16_dual')
    assert.equal(intent.captionStyle, 'variety')
    assert.deepEqual(intent.boundSubjectIds, ['sub-1'])
    assert.equal(intent.loudnessTargetLufs, -16)
    assert.equal(intent.bgmDuckingDb, -12)

    const removed = toggleWordRemovedInIntent(intent, 'w012')
    assert.deepEqual(removed.removedWordIds, ['w012'])
    assert.deepEqual(toggleWordRemovedInIntent(removed, 'w012').removedWordIds, [])
  })

  test('applyDirectEditToIntent updates clip effects, aspect, dual split ratio, caption style, and seams', () => {
    const base = createInitialIntentForRecipe('proj-1', 2, 'game-live-dual-9x16')
    const withClip = {
      ...base,
      clips: [
        {
          clipId: 'c1',
          assetId: 'a1',
          sourceStartUs: 0,
          sourceEndUs: 5_000_000,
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
          dualScreenSplitRatio: 0.35,
          status: 'ready' as const,
        },
      ],
      seams: [
        {
          seamId: 's1',
          leftClipId: 'c1',
          rightClipId: 'c2',
          kind: 'hard' as const,
          offsetUs: 0,
          preGuardUs: 90_000,
          postGuardUs: 120_000,
        },
      ],
    }

    let next = applyDirectEditToIntent(withClip, 'clip.c1.lutId', 'gold')
    next = applyDirectEditToIntent(next, 'clip.c1.exposure', 0.35)
    next = applyDirectEditToIntent(next, 'dualScreenSplitRatio', 0.42)
    next = applyDirectEditToIntent(next, 'captionStyle', 'ktv')
    next = applyDirectEditToIntent(next, 'seam.s1.kind', 'j_cut')
    next = applyDirectEditToIntent(next, 'seam.s1.preGuardUs', 170_000)

    assert.equal(next.clips[0]?.lutId, 'gold')
    assert.equal(next.clips[0]?.exposure, 0.35)
    assert.equal(next.clips[0]?.dualScreenSplitRatio, 0.42)
    assert.equal(next.captionStyle, 'ktv')
    assert.equal(next.seams[0]?.kind, 'j_cut')
    assert.equal(next.seams[0]?.preGuardUs, 170_000)
  })

  test('buildStructuredIntentDraft serializes circled capsules, grid coordinates, word ranges, and direct edits using LF', () => {
    const capsules: StudioIntentCapsule[] = [
      {
        capsuleId: 'cap-1',
        projectId: 'proj-1',
        seqNo: 1,
        status: 'draft',
        source: 'monitor',
        timeUs: 4_200_000,
        comment: '把这个角标放大一点',
        normRect: { x: 0.72, y: 0.08, w: 0.12, h: 0.12 },
      },
      {
        capsuleId: 'cap-2',
        projectId: 'proj-1',
        seqNo: 2,
        status: 'draft',
        source: 'transcript',
        timeUs: 9_500_000,
        comment: '这里切入工厂空镜',
        wordRange: { startWordId: 'w088', endWordId: 'w091' },
      },
      {
        capsuleId: 'cap-3',
        projectId: 'proj-1',
        seqNo: 3,
        status: 'draft',
        source: 'timeline',
        timeUs: 15_000_000,
        shotId: 'clip-03',
        comment: 'AI 延展补帧 +2.0s',
      },
    ]
    const directEdits: StudioDirectEdit[] = [
      {
        seq: 1,
        editId: 'e1',
        projectId: 'proj-1',
        pathKey: 'dualScreenSplitRatio',
        targetLabel: '9:16 双屏分割线',
        timecodeLabel: '00:04.2',
        fromValue: 0.35,
        toValue: 0.44,
        fromLabel: '35%',
        toLabel: '44%',
        createdAt: 1,
      },
    ]

    const raw = buildStructuredIntentDraft({
      projectTitle: '测试切片',
      projectId: 'proj-1',
      aspect: '9:16_dual',
      playheadUs: 4_200_000,
      capsules,
      directEdits,
      extraInstruction: '保持当前直改不变',
    })

    assert.equal(raw.includes('\r'), false)
    assert.ok(raw.includes('① [monitor · 00:04.2 · 画面右上 (78%,14%)] 把这个角标放大一点'))
    assert.ok(raw.includes('② [transcript · 00:09.5 · #w088..#w091] 这里切入工厂空镜'))
    assert.ok(raw.includes('③ [timeline · 00:15.0 · shot=clip-03] AI 延展补帧 +2.0s'))
    assert.ok(raw.includes('已确认直改（1 处，请保留勿覆盖）：'))
    assert.ok(raw.includes('保持当前直改不变'))
  })

  test('timeline snapping, ruler tick collision avoidance, subject filters and UI formatting helpers', () => {
    const targets = [
      { timeUs: 1_000_000, kind: 'playhead' as const },
      { timeUs: 3_500_000, kind: 'seam' as const },
      { timeUs: 4_200_000, kind: 'word' as const },
      { timeUs: 5_000_000, kind: 'beat' as const },
      { timeUs: 8_000_000, kind: 'chapter' as const },
    ]
    const hit = snapTimeUs(3_560_000, targets, 100_000)
    assert.equal(hit.timeUs, 3_500_000)
    assert.equal(hit.snapped?.kind, 'seam')
    const miss = snapTimeUs(6_200_000, targets, 100_000)
    assert.equal(miss.timeUs, 6_200_000)
    assert.equal(miss.snapped, null)

    const ticks = computeTimelineRulerTicks({
      totalDurationUs: 30_000_000,
      pixelsPerSecond: 30,
      viewportWidthPx: 900,
      chapterXPositions: [300],
      rightReservedPx: 110,
    })
    assert.ok(ticks.filter(tick => Math.abs(tick.xPx - 300) < 42).every(tick => tick.label === null))
    assert.ok(ticks.filter(tick => tick.xPx > 900 - 110).every(tick => tick.label === null))
    assert.ok(ticks.some(tick => tick.label === '00:00'))

    const subjects: StudioSubject[] = [
      { id: 'brand-gold', kind: 'brand', name: '暗金财经', source: 'hbs.design', c1: '#D6764E' },
      {
        id: 'voice-mo',
        kind: 'voice',
        name: '陈墨 v2',
        voiceProfileId: 'vp-mo',
        consentVerified: true,
        referenceMediaPath: 'ref.wav',
        referenceText: '参考文本',
        styles: ['播报'],
      },
    ]
    assert.equal(isFromDesignSubject(subjects[0]!), true)
    assert.equal(isFromDesignSubject(subjects[1]!), false)
    assert.equal(filterSubjectsByKind(subjects, 'voice').length, 1)
    assert.equal(filterSubjectsByKind(subjects, 'all', '暗金').length, 1)

    assert.equal(circledNumber(1), '①')
    assert.equal(formatTimecodeUs(65_400_000), '01:05.4')
    assert.equal(formatDurationShortUs(75_000_000), '1分15秒')
    assert.equal(gridName(0.5, 0.5), '中央')
    assert.equal(gridName(0.1, 0.9), '左下')
    const domains: ContextMenuDomain[] = ['pool', 'words', 'board', 'boardGen', 'boardSlot', 'layer', 'clip', 'seam', 'ruler', 'blank']
    for (const domain of domains) assert.ok(buildDomainMenuLabels(domain).length > 0)
  })

  test('buildTtsSentenceWordTimings and applyResynthesizedTtsSentenceToIntent update timings, clips and overlay anchors', () => {
    const timings = buildTtsSentenceWordTimings({
      assetId: 'asset-new',
      text: '今天天气真好',
      durationUs: 1_500_000,
      hostWordTimings: [
        { word: '今天', startMs: 0, endMs: 500 },
        { word: '天气', startMs: 500, endMs: 1100 },
        { word: '真好', startMs: 1100, endMs: 1800 },
      ],
    })
    assert.deepEqual(timings, [
      { wordId: '9:asset-new:w1', text: '今天', startUs: 0, endUs: 500_000 },
      { wordId: '9:asset-new:w2', text: '天气', startUs: 500_000, endUs: 1_100_000 },
      { wordId: '9:asset-new:w3', text: '真好', startUs: 1_100_000, endUs: 1_500_000 },
    ])

    const fallback = buildTtsSentenceWordTimings({
      assetId: 'asset-new',
      text: '全新台词测试',
      durationUs: 1_200_000,
      hostWordTimings: [{ word: '无关词', startMs: 0, endMs: 400 }],
    })
    assert.ok(fallback.length >= 2)
    assert.equal(fallback[0]?.startUs, 0)
    assert.equal(fallback[fallback.length - 1]?.endUs, 1_200_000)
    assert.ok(fallback.every(w => w.wordId.startsWith('9:asset-new:w') && w.text.length > 0 && w.endUs >= w.startUs))

    const base = createInitialIntentForRecipe('proj-tts', 3, 'policy-voice-essay')
    const intent = {
      ...base,
      spineSource: {
        kind: 'chunked_tts' as const,
        sentences: [
          {
            sentenceId: 's1',
            text: '旧版本第一句',
            voiceProfileId: 'vp-1',
            mediaAssetId: 'old-wav',
            durationUs: 2_000_000,
            breathPauseUs: 150_000,
            wordTimings: [
              { wordId: '7:old-wav:w1', text: '旧版本', startUs: 0, endUs: 1_000_000 },
              { wordId: '7:old-wav:w2', text: '第一句', startUs: 1_000_000, endUs: 2_000_000 },
            ],
          },
        ],
      },
      clips: [
        {
          clipId: 'clip-s1',
          assetId: 'old-wav',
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
          status: 'ready' as const,
        },
      ],
      overlays: [
        {
          overlayId: 'ov-1',
          kind: 'motion_card' as const,
          anchorStartWordId: '7:old-wav:w1',
          anchorEndWordId: '7:old-wav:w2',
          fallbackStartUs: 0,
          fallbackEndUs: 2_000_000,
          motionCardId: 'card-1',
          fitMode: 'trim' as const,
          fadeInUs: 200_000,
          fadeOutUs: 200_000,
        },
      ],
      removedWordIds: ['7:old-wav:w1', '9:other-wav:w1'],
    }
    const oldWords = [
      { wordId: '7:old-wav:w1', sentenceId: '7:old-wav:s1', text: '旧版本', startUs: 0, endUs: 1_000_000, isFiller: false, isRepetition: false, isPause: false },
      { wordId: '7:old-wav:w2', sentenceId: '7:old-wav:s1', text: '第一句', startUs: 1_000_000, endUs: 2_000_000, isFiller: false, isRepetition: false, isPause: false },
    ]
    const newWords = [
      { wordId: '7:new-wav:w1', sentenceId: '7:new-wav:s1', text: '新版本', startUs: 0, endUs: 900_000, isFiller: false, isRepetition: false, isPause: false },
      { wordId: '7:new-wav:w2', sentenceId: '7:new-wav:s1', text: '改字', startUs: 900_000, endUs: 1_800_000, isFiller: false, isRepetition: false, isPause: false },
      { wordId: '7:new-wav:w3', sentenceId: '7:new-wav:s1', text: '重配', startUs: 1_800_000, endUs: 2_600_000, isFiller: false, isRepetition: false, isPause: false },
    ]
    const newWordTimings = newWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs }))
    const updated = applyResynthesizedTtsSentenceToIntent({
      intent,
      sentenceId: '7:old-wav:s1',
      newText: '新版本改字重配',
      newAssetId: 'new-wav',
      newDurationUs: 2_600_000,
      newWordTimings,
      oldWords,
      newWords,
    })

    assert.equal(updated.spineSource.kind, 'chunked_tts')
    if (updated.spineSource.kind === 'chunked_tts') {
      assert.equal(updated.spineSource.sentences[0]?.mediaAssetId, 'new-wav')
      assert.equal(updated.spineSource.sentences[0]?.text, '新版本改字重配')
      assert.equal(updated.spineSource.sentences[0]?.durationUs, 2_600_000)
      assert.deepEqual(updated.spineSource.sentences[0]?.wordTimings, newWordTimings)
    }
    assert.equal(updated.clips[0]?.assetId, 'new-wav')
    assert.equal(updated.clips[0]?.sourceEndUs, 2_600_000)
    assert.equal(updated.overlays[0]?.anchorStartWordId, '7:new-wav:w1')
    assert.equal(updated.overlays[0]?.anchorEndWordId, '7:new-wav:w3')
    assert.equal(updated.overlays[0]?.fallbackEndUs, 2_600_000)
    assert.deepEqual(updated.removedWordIds, ['9:other-wav:w1'])
  })

  test('media data URL/mime helpers and TTS voice reference consent gate & staging', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const b64 = bytesToBase64(pngBytes)
    assert.deepEqual(parseDataUrlBase64(`data:image/png;base64,${b64}`), { mimeType: 'image/png', base64: b64, ext: 'png' })
    assert.equal(parseDataUrlBase64('data:text/plain;base64,SGVsbG8='), null)
    assert.deepEqual(normalizeAudioMimeAndExt('audio/mpeg; charset=binary'), { mimeType: 'audio/mpeg', ext: 'mp3' })
    assert.deepEqual(normalizeAudioMimeAndExt(undefined), { mimeType: 'audio/wav', ext: 'wav' })
    assert.equal(inferMediaMimeFromPath('/tmp/capture.png', 'still'), 'image/png')
    assert.equal(inferMediaMimeFromPath('/tmp/voice.wav', 'spine'), 'audio/wav')
    assert.equal(inferMediaMimeFromPath('/tmp/clip.mp4', 'spine'), 'video/mp4')
    assert.equal(matchTtsSentenceId('7:old-wav:s1', 's1'), true)
    assert.equal(matchTtsSentenceId('s1', 's1'), true)
    assert.equal(matchTtsSentenceId('7:old-wav:s2', 's1'), false)

    const consentedSubject = {
      id: 'voice-ok',
      kind: 'voice' as const,
      name: '已授权声纹',
      voiceProfileId: 'vp-ok',
      consentVerified: true,
      referenceMediaPath: 'voices/ref.wav',
      referenceText: '已授权参考词',
      styles: ['自然'],
    }
    const unconsentedSubject = {
      ...consentedSubject,
      id: 'voice-no',
      name: '未授权声纹',
      voiceProfileId: 'vp-no',
      consentVerified: false,
    }
    const subjects: StudioSubject[] = [consentedSubject, unconsentedSubject]

    assert.deepEqual(planTtsVoiceReference('alloy-builtin', subjects), { mode: 'builtin' })
    assert.equal(planTtsVoiceReference('vp-no', subjects).mode, 'blocked_unconsented')
    const consented = planTtsVoiceReference('vp-ok', subjects)
    assert.equal(consented.mode, 'consented_reference')
    if (consented.mode === 'consented_reference') {
      assert.deepEqual(consented.slotRelativePaths, ['.hbs/subjects/voice-ok/voices/ref.wav', 'voices/ref.wav'])
      assert.equal(consented.referenceText, '已授权参考词')
    }

    const wavHeader = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20])
    let resolveCount = 0
    let storeCount = 0
    const cache = new Map<string, string>()
    const deps = {
      hasWorkspaceSlots: () => true,
      resolveSlotAssetUrl: async (input: { readonly id: string; readonly rootIndex?: number; readonly relativePath: string }) => {
        resolveCount += 1
        assert.equal(input.id, 'proj-mounted')
        return `hbs-extension://tok/__slot-asset/${input.relativePath}`
      },
      storePluginMedia: async (input: { readonly name: string; readonly mimeType: string; readonly base64: string }) => {
        storeCount += 1
        assert.equal(input.mimeType, 'audio/wav')
        assert.equal(input.base64, bytesToBase64(wavHeader))
        return { fileName: 'deadbeef01234567.wav' }
      },
      fetchImpl: (async () => new Response(wavHeader, { status: 200, headers: { 'content-type': 'audio/wav' } })) as typeof fetch,
    }

    assert.equal(
      await stageConsentedVoiceReferenceMedia({
        deps,
        slotProjectId: 'proj-mounted',
        subject: consentedSubject,
        slotRelativePaths: ['.hbs/subjects/voice-ok/voices/ref.wav', 'voices/ref.wav'],
        cache,
      }),
      'deadbeef01234567.wav',
    )
    assert.equal(resolveCount, 1)
    assert.equal(storeCount, 1)

    // Second call reuses cache
    assert.equal(
      await stageConsentedVoiceReferenceMedia({
        deps,
        slotProjectId: 'proj-mounted',
        subject: consentedSubject,
        slotRelativePaths: ['.hbs/subjects/voice-ok/voices/ref.wav', 'voices/ref.wav'],
        cache,
      }),
      'deadbeef01234567.wav',
    )
    assert.equal(storeCount, 1)

    await assert.rejects(
      stageConsentedVoiceReferenceMedia({
        deps,
        slotProjectId: 'proj-mounted',
        subject: unconsentedSubject,
        slotRelativePaths: ['.hbs/subjects/voice-no/voices/ref.wav'],
      }),
      /尚未完成授权校验/u,
    )
    assert.equal(storeCount, 1)

    const badPlan = planTtsVoiceReference('vp-bad', [{ ...consentedSubject, id: 'voice-bad', voiceProfileId: 'vp-bad', referenceMediaPath: '../escape.wav' }])
    assert.equal(badPlan.mode, 'consented_reference')
    if (badPlan.mode === 'consented_reference') {
      assert.deepEqual(badPlan.slotRelativePaths, [])
      await assert.rejects(
        stageConsentedVoiceReferenceMedia({
          deps,
          slotProjectId: 'proj-mounted',
          subject: badPlan.subject,
          slotRelativePaths: badPlan.slotRelativePaths,
        }),
        /参考音频路径无效/u,
      )
    }
  })
})

describe('Video Studio 11-locale i18n and manifest coverage', () => {
  const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
  const EXTENSION_ROOT = path.resolve(TEST_DIR, '../..')
  const UI_I18N_DIR = path.join(EXTENSION_ROOT, 'ui/i18n')
  const LAZY_LOCALES: readonly VideoStudioLocale[] = SUPPORTED_VIDEO_STUDIO_LOCALES.filter(
    (locale): locale is VideoStudioLocale => locale !== 'zh-CN' && locale !== 'en-US',
  )

  function extractPlaceholders(template: string): string[] {
    return [...template.matchAll(/\{\{([^}]+)\}\}/g)]
      .map(match => match[1]?.trim() ?? '')
      .sort()
  }

  function findCorruptedCodePoint(text: string): string | null {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code === 0xfffd) return 'U+FFFD replacement character'
      if (code >= 0xe000 && code <= 0xf8ff) return `Private Use Area U+${code.toString(16).toUpperCase()}`
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(i + 1)
        if (!(low >= 0xdc00 && low <= 0xdfff)) return 'unpaired high surrogate'
        i += 1
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return 'unpaired low surrogate'
      }
    }
    return null
  }

  test('resolveVideoStudioLocale normalizes all 11 supported HBS locales and regional tags', () => {
    const cases: Array<[string | undefined, VideoStudioLocale]> = [
      [undefined, 'zh-CN'],
      ['zh-CN', 'zh-CN'],
      ['zh_Hans', 'zh-CN'],
      ['zh-TW', 'zh-TW'],
      ['zh-HK', 'zh-TW'],
      ['zh-Hant-MO', 'zh-TW'],
      ['en-US', 'en-US'],
      ['en-GB', 'en-US'],
      ['ja', 'ja-JP'],
      ['ko-KR', 'ko-KR'],
      ['fr-CA', 'fr-FR'],
      ['de-AT', 'de-DE'],
      ['es-MX', 'es-ES'],
      ['ru', 'ru-RU'],
      ['pt-PT', 'pt-BR'],
      ['it-CH', 'it-IT'],
      ['sv-SE', 'en-US'],
    ]
    for (const [raw, expected] of cases) assert.equal(resolveVideoStudioLocale(raw), expected)
  })

  test('i18n keeps zh-CN/en-US zero-fetch, loads lazy locales, and applies host overrides', async () => {
    resetVideoStudioI18nForTest()
    let loadCalls = 0
    let notifications = 0
    const unsubscribe = subscribeVideoStudioLocale(() => {
      notifications += 1
    })
    setVideoStudioLocaleLoaderForTest(async locale => {
      loadCalls += 1
      const file = path.join(UI_I18N_DIR, `${locale}.json`)
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
    })

    try {
      assert.equal(getVideoStudioLocale(), 'zh-CN')
      assert.equal(t('视频'), '视频')
      assert.equal(t('{{mins}}分{{secs}}秒', { mins: 1, secs: '15' }), '1分15秒')

      applyVideoStudioEnvironmentLanguage('en-US')
      await ensureVideoStudioLocaleLoaded('en-US')
      assert.equal(loadCalls, 0)
      assert.equal(t('视频'), VIDEO_STUDIO_ENGLISH['视频'])

      assert.equal(isVideoStudioLocaleLoaded('ja-JP'), false)
      applyVideoStudioEnvironmentLanguage('ja-JP')
      await ensureVideoStudioLocaleLoaded('ja-JP')
      assert.equal(loadCalls, 1)
      assert.equal(isVideoStudioLocaleLoaded('ja-JP'), true)
      assert.ok(notifications >= 2)
      assert.notEqual(t('视频'), '视频')

      applyVideoStudioEnvironmentLanguage('ja-JP', { '视频': 'カスタム動画' })
      assert.equal(t('视频'), 'カスタム動画')
    } finally {
      unsubscribe()
      resetVideoStudioI18nForTest()
    }
  })

  test('10-locale UI JSON catalogs, state catalogs and plugin.json manifest have complete aligned coverage', () => {
    const sourceKeys = Object.keys(VIDEO_STUDIO_ENGLISH)
    assert.ok(sourceKeys.length > 0, 'VIDEO_STUDIO_ENGLISH must be non-empty')

    const enJsonPath = path.join(UI_I18N_DIR, 'en-US.json')
    assert.equal(fs.existsSync(enJsonPath), true, 'ui/i18n/en-US.json must exist')
    assert.deepEqual(JSON.parse(fs.readFileSync(enJsonPath, 'utf8')), VIDEO_STUDIO_ENGLISH)

    for (const locale of LAZY_LOCALES) {
      const localePath = path.join(UI_I18N_DIR, `${locale}.json`)
      assert.equal(fs.existsSync(localePath), true, `ui/i18n/${locale}.json must exist`)
      const catalog = JSON.parse(fs.readFileSync(localePath, 'utf8')) as Record<string, string>
      assert.equal(Object.keys(catalog).length, sourceKeys.length, `${locale} key count mismatch`)

      for (const [zhSource, enTemplate] of Object.entries(VIDEO_STUDIO_ENGLISH)) {
        const localized = catalog[zhSource]
        assert.equal(typeof localized, 'string', `${locale}:${zhSource} missing`)
        assert.ok(localized && localized.trim().length > 0, `${locale}:${zhSource} empty`)
        assert.deepEqual(extractPlaceholders(localized), extractPlaceholders(enTemplate), `${locale}:${zhSource} placeholder mismatch`)
        assert.equal(findCorruptedCodePoint(localized), null, `${locale}:${zhSource} corrupted codepoint`)
      }
    }

    const catalogStrings = new Set<string>([
      ...Object.values(RECIPE_CATEGORIES),
      ...STUDIO_RECIPES.flatMap(r => [r.title, r.aspectLabel, r.summary, r.starterPrompt]),
      ...RECIPE_LIBRARY.flatMap(r => [r.title, r.aspectLabel, r.summary, r.starterPrompt]),
      ...ASPECT_OPTIONS.map(o => o.label),
      ...LUT_OPTIONS.map(o => o.name),
      ...CAPTION_STYLE_OPTIONS.map(o => o.name),
      ...CAMERA_PRESET_OPTIONS.map(o => o.name),
      ...SEAM_TRANSITION_OPTIONS.map(o => o.name),
      ...MOTION_TEMPLATE_CATALOG.flatMap(m => [m.title, m.useCase]),
    ])
    for (const entry of catalogStrings) {
      assert.ok(Object.prototype.hasOwnProperty.call(VIDEO_STUDIO_ENGLISH, entry), `Missing state catalog key in VIDEO_STUDIO_ENGLISH: ${entry}`)
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_ROOT, 'plugin.json'), 'utf8')) as {
      extensions?: { 'com.hongbaoshu'?: { i18n?: Record<string, Record<string, string>> } }
    }
    const manifestI18n = manifest.extensions?.['com.hongbaoshu']?.i18n ?? {}
    const enBundle = manifestI18n['en-US']
    assert.ok(enBundle, 'plugin.json must contain en-US i18n bundle')
    const expectedKeys = Object.keys(enBundle).sort()
    assert.ok(expectedKeys.length >= 12)

    for (const locale of ['en-US', ...LAZY_LOCALES]) {
      const bundle = manifestI18n[locale]
      assert.ok(bundle, `plugin.json missing locale ${locale}`)
      assert.deepEqual(Object.keys(bundle).sort(), expectedKeys, `plugin.json key mismatch for ${locale}`)
      for (const [key, value] of Object.entries(bundle)) {
        assert.ok(typeof value === 'string' && value.trim().length > 0, `plugin.json empty ${locale}:${key}`)
        assert.equal(findCorruptedCodePoint(value), null, `plugin.json corrupted codepoint ${locale}:${key}`)
      }
    }
  })
})
