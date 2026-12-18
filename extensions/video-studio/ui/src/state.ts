// SPDX-License-Identifier: MPL-2.0
import type {
  StudioAspectPreset,
  StudioDirectEdit,
  StudioEditIntent,
  StudioIntentCapsule,
  StudioIntentClip,
  StudioSeamKind,
  StudioSubject,
  StudioTtsWordTiming,
  StudioVerbatimWord,
} from './types'
import { circledNumber, formatTimecodeUs, gridName } from './dom.ts'
import { t } from './i18n.ts'

export interface StudioRecipePreset {
  readonly id: string
  readonly title: string
  readonly category: keyof typeof RECIPE_CATEGORIES
  readonly icon: string
  readonly aspect: StudioAspectPreset
  readonly aspectLabel: string
  readonly spineKind: 'video_audio' | 'voiceover_recording' | 'chunked_tts'
  readonly captionStyle: string
  readonly summary: string
  readonly starterPrompt: string
}

export const RECIPE_CATEGORIES = {
  talking: '口播与评测',
  knowledge: '知识与新闻',
  live: '直播与竖屏',
  drama: '短剧与动效',
} as const

export const STUDIO_RECIPES: readonly StudioRecipePreset[] = [
  {
    id: 'tech-talking-head',
    title: '干货口播精剪',
    category: 'talking',
    icon: 'scissors',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'video_audio',
    captionStyle: 'clear',
    summary: '删水词重录 + 接缝试听串',
    starterPrompt: '请先分析主视频逐字稿，剔除超过 0.7s 的空白停顿与口癖水词，保留自然呼吸并加上克制浅白字幕。',
  },
  {
    id: 'hardware-benchmark-review',
    title: '游戏硬件横评',
    category: 'talking',
    icon: 'cpu',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'voiceover_recording',
    captionStyle: 'doc',
    summary: '自录实机 + 跑分 HTML 图表',
    starterPrompt: '请整理评测口播结构，在帧率与功耗结论处插入横向跑分对比动效卡，并自动同步当前主体品牌色。',
  },
  {
    id: 'news-highlight',
    title: '时政报道划线',
    category: 'knowledge',
    icon: 'highlighter',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'voiceover_recording',
    captionStyle: 'doc',
    summary: '外媒截图荧光笔推镜 + 数据折线',
    starterPrompt: '请用报道截图和配音整理重点，在引用处标记原文，并为关键数据添加折线图。',
  },
  {
    id: 'policy-voice-essay',
    title: '声纹文稿直出',
    category: 'knowledge',
    icon: 'audioLines',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'chunked_tts',
    captionStyle: 'gold',
    summary: '分句声纹 TTS + 网上素材池自动铺轨',
    starterPrompt: '请用分句声纹作主轨，按段落匹配素材池空镜，并在关键论据处挂入报道荧光笔推镜和趋势折线动效卡。',
  },
  {
    id: 'game-live-dual-9x16',
    title: '直播 9:16 双屏',
    category: 'live',
    icon: 'dualScreen',
    aspect: '9:16_dual',
    aspectLabel: '9:16 上下双屏',
    spineKind: 'video_audio',
    captionStyle: 'variety',
    summary: '高能五杀捞取 + 主播上 / 游戏下双屏',
    starterPrompt: '请优先筛选音频峰值和情绪事件高光片段，构造成 9:16 上下双屏布局并套用综艺弹跳花字。',
  },
  {
    id: 'beat-cut',
    title: '颜值鼓点卡点',
    category: 'live',
    icon: 'music',
    aspect: '9:16',
    aspectLabel: '9:16 竖屏',
    spineKind: 'video_audio',
    captionStyle: 'clear',
    summary: 'BGM 重拍吸合 + 清透 LUT + 剪映交接',
    starterPrompt: '请按背景音乐的重拍编排镜头切点，统一清透色调，并准备剪映草稿。',
  },
  {
    id: 'comedy-ai',
    title: '搞笑实拍+AI 整活',
    category: 'drama',
    icon: 'wand',
    aspect: '9:16',
    aspectLabel: '9:16 竖屏',
    spineKind: 'video_audio',
    captionStyle: 'variety',
    summary: '切口尾帧 I2V 续写 + 首尾帧变形转场',
    starterPrompt: '请按实拍段子的节奏保留笑点，在反转处标出待补画面和首尾帧转场。',
  },
  {
    id: 'short-drama-ai-bridge',
    title: '角色分镜 AI 短剧',
    category: 'drama',
    icon: 'film',
    aspect: '9:16',
    aspectLabel: '9:16 竖屏',
    spineKind: 'video_audio',
    captionStyle: 'ktv',
    summary: '复用 Design 主体库分级动态化',
    starterPrompt: '请按故事板拆出镜头节奏，缺失的转场空镜先留出待补画面槽，并帮我准备 BGM 自动闪避包络。',
  },
]

// Earlier presets remain selectable in the full library and resolvable by saved ID.
export const RECIPE_LIBRARY: readonly StudioRecipePreset[] = [
  ...STUDIO_RECIPES,
  {
    id: 'screen-demo-walkthrough',
    title: '产品演示录屏快剪',
    category: 'talking',
    icon: 'clapperboard',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'video_audio',
    captionStyle: 'doc',
    summary: '保留高光操作帧，在关键按钮处自动叠加推镜放大与章节角标。',
    starterPrompt: '请围绕录屏里的关键操作节点整理章节，剪去等待加载的空帧，在每个核心操作处加温和推镜。',
  },
  {
    id: 'podcast-clip-vertical',
    title: '播客金句竖屏切片',
    category: 'live',
    icon: 'mic',
    aspect: '9:16',
    aspectLabel: '9:16 竖屏',
    spineKind: 'video_audio',
    captionStyle: 'speaker',
    summary: '按说话人自动分色，提炼 60 秒高密度金句卡片，适合竖屏分发。',
    starterPrompt: '请从长播客中挑出观点最犀利的 60 秒片段，按说话人分色加字幕，并在开场插入 3 秒高能金句钩子。',
  },
  {
    id: 'timeline-history-doc',
    title: '事件时间轴纪录短片',
    category: 'knowledge',
    icon: 'layers',
    aspect: '16:9',
    aspectLabel: '16:9 横屏',
    spineKind: 'voiceover_recording',
    captionStyle: 'doc',
    summary: '配音解说搭配横向历史时间轴节点与章节角标，内置电影暗金调色。',
    starterPrompt: '请按时间节点梳理章节，在每个年份转折处插入横向时间轴动效卡，并套用暗金调色预设。',
  },
]

export interface StudioOptionItem {
  readonly id: string
  readonly name: string
  readonly hint?: string
}

export const ASPECT_OPTIONS: readonly { readonly id: StudioAspectPreset; readonly label: string }[] = [
  { id: '16:9', label: '16:9 横屏' },
  { id: '9:16', label: '9:16 竖屏' },
  { id: '9:16_dual', label: '9:16 双屏' },
  { id: '4:3', label: '4:3 复古' },
  { id: '1:1', label: '1:1 方形' },
]

export const LUT_OPTIONS: readonly StudioOptionItem[] = [
  { id: 'none', name: '原片色彩', hint: '不施加 LUT' },
  { id: 'clear', name: '通透自然', hint: '轻微提亮与对比' },
  { id: 'gold', name: '电影暗金', hint: '暗部冷青高光暖金' },
  { id: 'cold', name: '科技冷调', hint: '干净偏冷实验室感' },
  { id: 'pop', name: '综艺鲜明', hint: '高饱和轻快节奏' },
  { id: 'bw', name: '纪实黑白', hint: '高反差单色纪实' },
]

export const CAPTION_STYLE_OPTIONS: readonly StudioOptionItem[] = [
  { id: 'clear', name: '克制浅白', hint: '知识与录屏常用' },
  { id: 'doc', name: '纪录片底栏', hint: '稳重细字带弱底条' },
  { id: 'gold', name: '暗金重点', hint: '衬托财经与深度评测' },
  { id: 'ktv', name: '逐字弹跳', hint: '随当前词高亮推进' },
  { id: 'variety', name: '综艺双描边', hint: '切片与高能时刻' },
  { id: 'speaker', name: '说话人分色', hint: '双人访谈自动区分' },
]

export const CAMERA_PRESET_OPTIONS: readonly StudioOptionItem[] = [
  { id: 'none', name: '静止原位' },
  { id: 'slow_push', name: '缓慢推近' },
  { id: 'push', name: '重点推镜' },
  { id: 'pull', name: '拉远收尾' },
  { id: 'react', name: '情绪微弹' },
  { id: 'press', name: '重音压近' },
  { id: 'spring', name: '240Hz 弹簧' },
]

export const SEAM_TRANSITION_OPTIONS: readonly { readonly id: StudioSeamKind; readonly name: string; readonly hint: string }[] = [
  { id: 'hard', name: '硬切保保护区', hint: '零漂移 3–12ms 防爆音' },
  { id: 'j_cut', name: 'J-Cut 声先画后', hint: '下一句声音提前切入' },
  { id: 'l_cut', name: 'L-Cut 画先声留', hint: '上一句声音延展覆盖下镜' },
  { id: 'dissolve', name: '柔和叠化', hint: '适合转场与空镜衔接' },
  { id: 'ai_bridge', name: 'AI 首尾帧桥接', hint: '抽精准边界帧交 AI 补桥接' },
]

export interface MotionTemplateMeta {
  readonly templateId: string
  readonly title: string
  readonly useCase: string
  readonly icon: 'chart' | 'sliders' | 'quote' | 'layers' | 'subtitles' | 'sparkles'
}

export const MOTION_TEMPLATE_CATALOG: readonly MotionTemplateMeta[] = [
  { templateId: 'line-trend-chart', title: '暗金双折线', useCase: '宏观数据与趋势曲线', icon: 'chart' },
  { templateId: 'bar-benchmark-compare', title: '横向跑分对比', useCase: '硬件帧率与性能横评', icon: 'sliders' },
  { templateId: 'quote-highlight-doc', title: '报道荧光笔推镜', useCase: '网页报道与研报高亮', icon: 'quote' },
  { templateId: 'timeline-milestones', title: '横向历史时间轴', useCase: '事件脉络节点推进', icon: 'layers' },
  { templateId: 'chapter-lower-third', title: '章节角标条', useCase: '段落标题与信源署名', icon: 'subtitles' },
  { templateId: 'callout-key-quote', title: '高能金句弹卡', useCase: '核心结论大字弹入', icon: 'sparkles' },
]

export function getRecipeById(recipeId: string): StudioRecipePreset {
  return RECIPE_LIBRARY.find(r => r.id === recipeId) ?? STUDIO_RECIPES[0]!
}

export function createInitialIntentForRecipe(
  projectId: string,
  revision: number,
  recipeId: string,
  boundSubjectIds: readonly string[] = [],
): StudioEditIntent {
  const recipe = getRecipeById(recipeId)
  return {
    projectId,
    revision,
    aspect: recipe.aspect,
    recipeId: recipe.id,
    boundSubjectIds: [...boundSubjectIds],
    spineSource: { kind: 'chunked_tts', sentences: [] },
    removedWordIds: [],
    clips: [],
    seams: [],
    overlays: [],
    bgmTracks: [],
    captionStyle: recipe.captionStyle,
    loudnessTargetLufs: -16,
    bgmDuckingDb: -12,
    chapters: [],
  }
}

export function toggleWordRemovedInIntent(intent: StudioEditIntent, wordId: string): StudioEditIntent {
  const exists = intent.removedWordIds.includes(wordId)
  const removedWordIds = exists
    ? intent.removedWordIds.filter(id => id !== wordId)
    : [...intent.removedWordIds, wordId]
  return { ...intent, removedWordIds }
}

function updateClipField(
  clips: readonly StudioIntentClip[],
  clipId: string,
  field: string,
  value: unknown,
): readonly StudioIntentClip[] {
  return clips.map(clip => {
    if (clip.clipId !== clipId) return clip
    switch (field) {
      case 'lutId':
        return { ...clip, lutId: value === null || value === 'none' ? null : String(value) }
      case 'lutIntensity':
        return { ...clip, lutIntensity: Math.max(0, Math.min(1, Number(value) || 0)) }
      case 'exposure':
        return { ...clip, exposure: Number(value) || 0 }
      case 'contrast':
        return { ...clip, contrast: Number(value) || 0 }
      case 'temperature':
        return { ...clip, temperature: Number(value) || 0 }
      case 'cameraPreset':
        return { ...clip, cameraPreset: String(value || 'none') }
      case 'zoomScale':
        return { ...clip, zoomScale: Math.max(0.5, Number(value) || 1) }
      case 'speed':
        return { ...clip, speed: Math.max(0.25, Math.min(4, Number(value) || 1)) }
      case 'volumeDb':
        return { ...clip, volumeDb: Math.max(-48, Math.min(12, Number(value) || 0)) }
      case 'muted':
        return { ...clip, muted: Boolean(value) }
      case 'voiceDenoise':
        return { ...clip, voiceDenoise: Boolean(value) }
      case 'dualScreenSplitRatio':
        return { ...clip, dualScreenSplitRatio: Math.max(0.2, Math.min(0.55, Number(value) || 0.35)) }
      case 'chromaKey':
        return value && typeof value === 'object'
          ? {
              ...clip,
              chromaKey: {
                color: String((value as Record<string, unknown>).color ?? '#00d600'),
                similarity: Number((value as Record<string, unknown>).similarity ?? 0.3),
                blend: Number((value as Record<string, unknown>).blend ?? 0.1),
              },
            }
          : (() => {
              const next = { ...clip }
              delete (next as { chromaKey?: unknown }).chromaKey
              return next
            })()
      default:
        return clip
    }
  })
}

export function applyDirectEditToIntent(
  intent: StudioEditIntent,
  pathKey: string,
  value: unknown,
): StudioEditIntent {
  if (pathKey === 'aspect' && typeof value === 'string') {
    return { ...intent, aspect: value as StudioAspectPreset }
  }
  if (pathKey === 'captionStyle' && typeof value === 'string') {
    return { ...intent, captionStyle: value }
  }
  if (pathKey === 'dualScreenSplitRatio') {
    const ratio = Math.max(0.2, Math.min(0.55, Number(value) || 0.35))
    return {
      ...intent,
      clips: intent.clips.map(clip => ({ ...clip, dualScreenSplitRatio: ratio })),
    }
  }
  if (pathKey.startsWith('clip.')) {
    const parts = pathKey.split('.')
    if (parts.length >= 3) {
      const clipId = parts[1]!
      const field = parts.slice(2).join('.')
      return { ...intent, clips: updateClipField(intent.clips, clipId, field, value) }
    }
  }
  if (pathKey.startsWith('seam.')) {
    const parts = pathKey.split('.')
    if (parts.length >= 3) {
      const seamId = parts[1]
      const field = parts[2]
      return {
        ...intent,
        seams: intent.seams.map(seam => {
          if (seam.seamId !== seamId) return seam
          if (field === 'kind') return { ...seam, kind: String(value) as StudioSeamKind }
          if (field === 'offsetUs') return { ...seam, offsetUs: Math.round(Number(value) || 0) }
          if (field === 'preGuardUs') return { ...seam, preGuardUs: Math.max(0, Math.round(Number(value) || 0)) }
          if (field === 'postGuardUs') return { ...seam, postGuardUs: Math.max(0, Math.round(Number(value) || 0)) }
          return seam
        }),
      }
    }
  }
  return intent
}

export interface BuildIntentDraftInput {
  readonly projectTitle: string
  readonly projectId: string
  readonly aspect: StudioAspectPreset
  readonly playheadUs: number
  readonly capsules: readonly StudioIntentCapsule[]
  readonly directEdits: readonly StudioDirectEdit[]
  readonly extraInstruction?: string
  readonly boundSubjects?: readonly StudioSubject[]
}

export function buildStructuredIntentDraft(input: BuildIntentDraftInput): string {
  const nl = String.fromCharCode(10)
  const lines: string[] = []
  lines.push(
    t('[Video Studio 项目：{{title}} ({{projectId}}) · 画幅 {{aspect}} · 播放头 {{playhead}}]', {
      title: input.projectTitle,
      projectId: input.projectId,
      aspect: input.aspect,
      playhead: formatTimecodeUs(input.playheadUs),
    }),
  )
  if (input.boundSubjects && input.boundSubjects.length > 0) {
    const names = input.boundSubjects.map(s => `${s.name}(${s.kind})`).join(t('、'))
    lines.push(t('已绑定主体：{{names}}', { names }))
  }
  if (input.directEdits.length > 0) {
    lines.push(t('已确认直改（{{count}} 处，请保留勿覆盖）：', { count: input.directEdits.length }))
    for (const edit of input.directEdits.slice(-6)) {
      const tc = edit.timecodeLabel ? `@${edit.timecodeLabel} ` : ''
      lines.push(`- ${tc}${edit.targetLabel}: ${edit.fromLabel} -> ${edit.toLabel}`)
    }
  }
  if (input.capsules.length > 0) {
    lines.push(t('时空定位批注（{{count}} 条）：', { count: input.capsules.length }))
    for (const cap of input.capsules) {
      const badge = circledNumber(cap.seqNo)
      const locParts: string[] = [formatTimecodeUs(cap.timeUs)]
      if (cap.wordRange) {
        const range = cap.wordRange.startWordId === cap.wordRange.endWordId
          ? `#${cap.wordRange.startWordId}`
          : `#${cap.wordRange.startWordId}..#${cap.wordRange.endWordId}`
        locParts.push(range)
      }
      if (cap.shotId) locParts.push(`shot=${cap.shotId}`)
      if (cap.normRect) {
        const cx = cap.normRect.x + cap.normRect.w / 2
        const cy = cap.normRect.y + cap.normRect.h / 2
        locParts.push(
          t('画面{{region}} ({{x}}%,{{y}}%)', {
            region: gridName(cx, cy),
            x: Math.round(cx * 100),
            y: Math.round(cy * 100),
          }),
        )
      }
      lines.push(`${badge} [${cap.source} · ${locParts.join(' · ')}] ${cap.comment}`)
    }
  }
  const extra = input.extraInstruction?.trim()
  if (extra) {
    lines.push(extra)
  }
  return lines.join(nl)
}

export interface SnapTarget {
  readonly timeUs: number
  readonly kind: 'playhead' | 'seam' | 'word' | 'beat' | 'chapter'
}

export function snapTimeUs(
  candidateUs: number,
  targets: readonly SnapTarget[],
  thresholdUs: number,
): { readonly timeUs: number; readonly snapped: SnapTarget | null } {
  let best: SnapTarget | null = null
  let bestDist = thresholdUs + 1
  for (const target of targets) {
    const dist = Math.abs(target.timeUs - candidateUs)
    if (dist <= thresholdUs && dist < bestDist) {
      best = target
      bestDist = dist
    }
  }
  return best ? { timeUs: best.timeUs, snapped: best } : { timeUs: Math.max(0, Math.round(candidateUs)), snapped: null }
}

export function filterSubjectsByKind(
  subjects: readonly StudioSubject[],
  kind: 'all' | 'ds' | 'char' | 'brand' | 'voice',
  query = '',
): StudioSubject[] {
  const q = query.trim().toLowerCase()
  return subjects.filter(subject => {
    if (kind !== 'all' && subject.kind !== kind) return false
    if (!q) return true
    return (
      subject.name.toLowerCase().includes(q)
      || subject.id.toLowerCase().includes(q)
      || (subject.summary?.toLowerCase().includes(q) ?? false)
    )
  })
}

export function isFromDesignSubject(subject: StudioSubject): boolean {
  const src = (subject.source ?? '').toLowerCase()
  return src.includes('design') || src.includes('hbs.design')
}

export interface RulerTickItem {
  readonly timeUs: number
  readonly xPx: number
  readonly major: boolean
  readonly label: string | null
}

export function computeTimelineRulerTicks(opts: {
  readonly totalDurationUs: number
  readonly pixelsPerSecond: number
  readonly viewportWidthPx: number
  readonly chapterXPositions: readonly number[]
  readonly rightReservedPx?: number
}): RulerTickItem[] {
  const totalSec = Math.max(1, opts.totalDurationUs / 1_000_000)
  const pps = Math.max(4, opts.pixelsPerSecond)
  const rawStep = 80 / pps
  const niceSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]
  const majorStepSec = niceSteps.find(step => step >= rawStep) ?? 300
  const minorStepSec = majorStepSec / 2
  const reservedRight = opts.rightReservedPx ?? 96
  const totalWidthPx = Math.max(opts.viewportWidthPx, totalSec * pps)
  const items: RulerTickItem[] = []

  for (let sec = 0; sec <= totalSec + 0.001; sec += minorStepSec) {
    const timeUs = Math.round(sec * 1_000_000)
    const xPx = Math.round(sec * pps)
    const major = Math.abs(sec / majorStepSec - Math.round(sec / majorStepSec)) < 0.01
    let label: string | null = null
    if (major) {
      const collidesChapter = opts.chapterXPositions.some(cx => Math.abs(cx - xPx) < 42)
      const collidesRightControl = xPx > totalWidthPx - reservedRight
      if (!collidesChapter && !collidesRightControl) {
        label = formatTimecodeUs(timeUs, false)
      }
    }
    items.push({ timeUs, xPx, major, label })
  }
  return items
}

export function basenameOfPath(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function parseDataUrlBase64(
  dataUrl: string,
): { readonly mimeType: string; readonly base64: string; readonly ext: string } | null {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/iu.exec(dataUrl.trim())
  if (!match?.[1] || !match[2]) return null
  const mimeType = match[1].toLowerCase()
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/gif' ? 'gif' : 'png'
  return { mimeType, base64: match[2].replace(/\s+/gu, ''), ext }
}

export function normalizeAudioMimeAndExt(
  rawMime: string | undefined,
  bytes?: Uint8Array,
): { readonly mimeType: string; readonly ext: string } {
  if (bytes && bytes.length >= 12) {
    const ascii4 = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)
    const ascii8_12 = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    const ascii4_8 = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!)
    if (ascii4 === 'RIFF' && ascii8_12 === 'WAVE') return { mimeType: 'audio/wav', ext: 'wav' }
    if (ascii4 === 'OggS') return { mimeType: 'audio/ogg', ext: 'ogg' }
    if (ascii4 === 'fLaC') return { mimeType: 'audio/flac', ext: 'flac' }
    if (ascii4_8 === 'ftyp') return { mimeType: 'audio/mp4', ext: 'm4a' }
    if (ascii4.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) {
      return { mimeType: 'audio/mpeg', ext: 'mp3' }
    }
    if (ascii4 === 'ADIF' || (bytes[0] === 0xff && (bytes[1]! & 0xf0) === 0xf0)) {
      return { mimeType: 'audio/aac', ext: 'aac' }
    }
  }
  const base = (rawMime ?? 'audio/wav').split(';')[0]?.trim().toLowerCase() || 'audio/wav'
  if (base === 'audio/mpeg' || base === 'audio/mp3') return { mimeType: 'audio/mpeg', ext: 'mp3' }
  if (base === 'audio/ogg') return { mimeType: 'audio/ogg', ext: 'ogg' }
  if (base === 'audio/mp4' || base === 'audio/m4a') return { mimeType: 'audio/mp4', ext: 'm4a' }
  if (base === 'audio/aac') return { mimeType: 'audio/aac', ext: 'aac' }
  if (base === 'audio/flac') return { mimeType: 'audio/flac', ext: 'flac' }
  return { mimeType: 'audio/wav', ext: 'wav' }
}

export function inferMediaMimeFromPath(filePath: string, role?: string): string {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  if (lower.endsWith('.flac')) return 'audio/flac'
  if (lower.endsWith('.aac')) return 'audio/aac'
  if (lower.endsWith('.m4a')) return 'audio/mp4'
  if (role === 'still') return 'image/png'
  if (role === 'bgm' || role === 'sfx') return 'audio/wav'
  return 'video/mp4'
}

function segmentTextWords(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('zh', { granularity: 'word' })
    const parts = Array.from(seg.segment(text), p => p.segment).filter(p => p.trim().length > 0)
    if (parts.length > 0) return parts
  }
  const fallback = text.trim().split(/\s+/u).filter(Boolean)
  return fallback.length ? fallback : [text.trim() || t('台词')]
}

/**
 * Builds backend-valid `wordTimings` (`{ wordId, text, startUs, endUs }`) aligned to
 * `text` and clamped strictly within `[0, durationUs]` in non-decreasing order.
 */
export function buildTtsSentenceWordTimings(opts: {
  readonly assetId: string
  readonly text: string
  readonly durationUs: number
  readonly hostWordTimings?: readonly { readonly word: string; readonly startMs: number; readonly endMs: number }[]
}): readonly StudioTtsWordTiming[] {
  const safeDuration = Math.max(1, Math.round(opts.durationUs))
  const prefix = `${opts.assetId.length}:${opts.assetId}:`
  const text = opts.text.trim() || t('台词')

  if (opts.hostWordTimings && opts.hostWordTimings.length > 0) {
    let charPos = 0
    let prevEndUs = 0
    const matched: StudioTtsWordTiming[] = []
    let allAligned = true
    for (let i = 0; i < opts.hostWordTimings.length; i += 1) {
      const item = opts.hostWordTimings[i]!
      const token = item.word.trim()
      if (!token) continue
      const idx = text.toLowerCase().indexOf(token.toLowerCase(), charPos)
      if (idx < 0) {
        allAligned = false
        break
      }
      const rawStart = Math.max(prevEndUs, Math.min(safeDuration, Math.round(item.startMs * 1000)))
      const rawEnd = Math.max(rawStart, Math.min(safeDuration, Math.round(item.endMs * 1000)))
      matched.push({
        wordId: `${prefix}w${matched.length + 1}`,
        text: text.slice(idx, idx + token.length),
        startUs: rawStart,
        endUs: rawEnd,
      })
      charPos = idx + token.length
      prevEndUs = rawEnd
    }
    if (allAligned && matched.length > 0) {
      return matched
    }
  }

  const parts = segmentTextWords(text)
  const weights = parts.map(p => Math.max(1, Array.from(p).length))
  const totalWeight = weights.reduce((acc, w) => acc + w, 0)
  let accWeight = 0
  return parts.map((part, idx) => {
    const startUs = Math.round((safeDuration * accWeight) / totalWeight)
    accWeight += weights[idx]!
    const endUs = idx === parts.length - 1 ? safeDuration : Math.max(startUs, Math.round((safeDuration * accWeight) / totalWeight))
    return {
      wordId: `${prefix}w${idx + 1}`,
      text: part,
      startUs,
      endUs,
    }
  })
}

export function matchTtsSentenceId(candidateId: string, spineSentenceId: string): boolean {
  return candidateId === spineSentenceId || candidateId.endsWith(`:${spineSentenceId}`)
}

export type VoiceSubjectRecord = Extract<StudioSubject, { kind: 'voice' }>

export type TtsVoiceReferencePlan =
  | { readonly mode: 'builtin' }
  | { readonly mode: 'blocked_unconsented'; readonly subject: VoiceSubjectRecord; readonly reason: string }
  | {
      readonly mode: 'consented_reference'
      readonly subject: VoiceSubjectRecord
      readonly slotRelativePaths: readonly string[]
      readonly referenceText: string
    }

/**
 * Builds safe workspace-relative candidate paths for a consented voice subject's
 * `referenceMediaPath` so the UI can fetch bytes through `workspace-slots:resolve-asset-url`
 * and upload them via `plugin-service:store-media` (never passing raw workspace paths into
 * `ExtensionModalityBridge.withInputFiles`).
 */
export function buildVoiceReferenceSlotPaths(subjectId: string, rawReferenceMediaPath: string): readonly string[] {
  const normalized = rawReferenceMediaPath.trim().replaceAll('\\', '/')
  if (!normalized) return []
  if (
    normalized.startsWith('/')
    || /^[a-zA-Z]:/u.test(normalized)
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(normalized)
    || /[<>:"|?*\u0000-\u001f]/u.test(normalized)
  ) {
    return []
  }
  const clean = normalized.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!clean) return []
  const segments = clean.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || /[. ]$/u.test(seg))) {
    return []
  }
  const safeSubjectId = subjectId.trim()
  const candidates: string[] = []
  if (safeSubjectId && !/[\\/]/u.test(safeSubjectId) && safeSubjectId !== '.' && safeSubjectId !== '..') {
    if (!clean.startsWith('.hbs/subjects/')) {
      candidates.push(`.hbs/subjects/${safeSubjectId}/${clean}`)
    }
  }
  if (!candidates.includes(clean)) {
    candidates.push(clean)
  }
  return candidates
}

/**
 * Resolves how a TTS call should handle `voiceProfileId`:
 * - Ordinary built-in voices (no matching `voice` subject): call TTS without reference media.
 * - Explicitly unconsented `voice` subject (`consentVerified !== true`): block reference voice use.
 * - Consented `voice` subject (`consentVerified === true`): stage workspace audio into plugin media
 *   and use only the returned `plugin-service:store-media` receipt `fileName`.
 */
export function planTtsVoiceReference(
  voiceProfileId: string,
  subjects: readonly StudioSubject[],
): TtsVoiceReferencePlan {
  const voiceSubject = subjects.find(
    (s): s is VoiceSubjectRecord => s.kind === 'voice' && s.voiceProfileId === voiceProfileId,
  )
  if (!voiceSubject) {
    return { mode: 'builtin' }
  }
  if (voiceSubject.consentVerified !== true) {
    return {
      mode: 'blocked_unconsented',
      subject: voiceSubject,
      reason: t('声纹「{{name}}」尚未完成授权校验，已阻止使用该参考声纹。', { name: voiceSubject.name }),
    }
  }
  return {
    mode: 'consented_reference',
    subject: voiceSubject,
    slotRelativePaths: buildVoiceReferenceSlotPaths(voiceSubject.id, voiceSubject.referenceMediaPath),
    referenceText: voiceSubject.referenceText,
  }
}

export interface StageVoiceReferenceDeps {
  readonly hasWorkspaceSlots: () => boolean
  readonly resolveSlotAssetUrl: (input: { readonly id: string; readonly rootIndex?: number; readonly relativePath: string }) => Promise<string>
  readonly storePluginMedia: (input: { readonly name: string; readonly mimeType: string; readonly base64: string }) => Promise<{ readonly fileName: string }>
  readonly fetchImpl?: typeof fetch
}

/**
 * Reads a consented voice subject's workspace reference audio via `workspace-slots:resolve-asset-url`,
 * uploads it through `plugin-service:store-media`, and returns the host-issued plugin media `fileName`.
 * Never falls back to returning raw workspace `referenceMediaPath`.
 */
export async function stageConsentedVoiceReferenceMedia(opts: {
  readonly deps: StageVoiceReferenceDeps
  readonly slotProjectId: string | null
  readonly subject: VoiceSubjectRecord
  readonly slotRelativePaths: readonly string[]
  readonly cache?: Map<string, string>
}): Promise<string> {
  if (opts.subject.consentVerified !== true) {
    throw new Error(t('声纹「{{name}}」尚未完成授权校验，禁止上传参考音频。', { name: opts.subject.name }))
  }
  const cacheKey = `${opts.slotProjectId ?? ''}|${opts.subject.id}|${opts.subject.referenceMediaPath}`
  const cached = opts.cache?.get(cacheKey)
  if (cached) return cached

  if (!opts.slotProjectId || !opts.deps.hasWorkspaceSlots()) {
    throw new Error(t('已授权声纹「{{name}}」需要先挂载工作区槽位，才能将参考音频纳入插件媒体。', { name: opts.subject.name }))
  }
  if (opts.slotRelativePaths.length === 0) {
    throw new Error(
      t('已授权声纹「{{name}}」的参考音频路径无效：{{path}}', {
        name: opts.subject.name,
        path: opts.subject.referenceMediaPath,
      }),
    )
  }

  const fetchFn = opts.deps.fetchImpl ?? fetch
  let lastError: unknown = null
  for (const relativePath of opts.slotRelativePaths) {
    try {
      const url = await opts.deps.resolveSlotAssetUrl({
        id: opts.slotProjectId,
        rootIndex: 0,
        relativePath,
      })
      const resp = await fetchFn(url)
      if (!resp.ok) {
        lastError = new Error(`HTTP ${resp.status}`)
        continue
      }
      const bytes = new Uint8Array(await resp.arrayBuffer())
      if (bytes.byteLength === 0) {
        lastError = new Error(t('参考音频文件为空'))
        continue
      }
      const { mimeType, ext } = normalizeAudioMimeAndExt(
        resp.headers.get('content-type') ?? undefined,
        bytes,
      )
      const safeId =
        opts.subject.id.replace(/[^a-zA-Z0-9_-]+/gu, '-').replace(/^[.-]+|[.-]+$/gu, '') || 'voice'
      const receipt = await opts.deps.storePluginMedia({
        name: `voice-ref-${safeId}.${ext}`,
        mimeType,
        base64: bytesToBase64(bytes),
      })
      if (!receipt.fileName || /[\\/]/u.test(receipt.fileName)) {
        throw new Error(t('宿主未返回有效的插件媒体文件名。'))
      }
      opts.cache?.set(cacheKey, receipt.fileName)
      return receipt.fileName
    } catch (error) {
      lastError = error
    }
  }
  if (lastError instanceof Error) {
    throw new Error(
      t('无法将已授权声纹「{{name}}」的参考音频纳入插件媒体（{{path}}）（{{detail}}）', {
        name: opts.subject.name,
        path: opts.subject.referenceMediaPath,
        detail: lastError.message,
      }),
    )
  }
  throw new Error(
    t('无法将已授权声纹「{{name}}」的参考音频纳入插件媒体（{{path}}）', {
      name: opts.subject.name,
      path: opts.subject.referenceMediaPath,
    }),
  )
}

/**
 * Replaces a `chunked_tts` sentence's audio asset (`mediaAssetId`), updates the corresponding
 * spine `clips[]` entry (the actual playback/export source), saves backend `{ wordId, text, startUs, endUs }`
 * timings, and remaps overlay `word_id` anchors that targeted the replaced sentence asset.
 */
export function applyResynthesizedTtsSentenceToIntent(opts: {
  readonly intent: StudioEditIntent
  readonly sentenceId: string
  readonly newText: string
  readonly newAssetId: string
  readonly newDurationUs: number
  readonly newWordTimings: readonly StudioTtsWordTiming[]
  readonly oldWords: readonly StudioVerbatimWord[]
  readonly newWords: readonly StudioVerbatimWord[]
  readonly styleHint?: string
}): StudioEditIntent {
  if (opts.intent.spineSource.kind !== 'chunked_tts') return opts.intent
  const target = opts.intent.spineSource.sentences.find(s => matchTtsSentenceId(opts.sentenceId, s.sentenceId))
  if (!target) return opts.intent

  const oldAssetId = target.mediaAssetId
  const safeDurationUs = Math.max(1, Math.round(opts.newDurationUs))

  const nextSentences = opts.intent.spineSource.sentences.map(s =>
    s.sentenceId === target.sentenceId
      ? {
          ...s,
          text: opts.newText,
          mediaAssetId: opts.newAssetId,
          durationUs: safeDurationUs,
          ...(opts.styleHint !== undefined ? { styleHint: opts.styleHint } : {}),
          wordTimings: opts.newWordTimings,
        }
      : s,
  )

  let clipReplaced = false
  const nextClips: StudioIntentClip[] = opts.intent.clips.map(clip => {
    if (clip.assetId === oldAssetId) {
      clipReplaced = true
      return {
        ...clip,
        assetId: opts.newAssetId,
        sourceStartUs: 0,
        sourceEndUs: safeDurationUs,
      }
    }
    return clip
  })
  if (!clipReplaced) {
    nextClips.push({
      clipId: `clip-${target.sentenceId}-${opts.newAssetId.slice(0, 6)}`,
      assetId: opts.newAssetId,
      sourceStartUs: 0,
      sourceEndUs: safeDurationUs,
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
      ...(opts.intent.aspect === '9:16_dual' ? { dualScreenSplitRatio: 0.35 } : {}),
      status: 'ready',
    })
  }

  const oldWordIndex = new Map<string, number>()
  opts.oldWords.forEach((w, idx) => oldWordIndex.set(w.wordId, idx))
  const oldPrefix = `${oldAssetId.length}:${oldAssetId}:`
  const oldCount = Math.max(1, opts.oldWords.length)
  const newCount = opts.newWords.length

  const mapAnchorWord = (wordId: string, isEnd: boolean): string => {
    if (newCount === 0) return wordId
    const idx = oldWordIndex.get(wordId)
    if (idx !== undefined) {
      if (oldCount === 1) return isEnd ? opts.newWords[newCount - 1]!.wordId : opts.newWords[0]!.wordId
      const ratio = idx / (oldCount - 1)
      const mappedIdx = Math.max(0, Math.min(newCount - 1, Math.round(ratio * (newCount - 1))))
      return opts.newWords[mappedIdx]!.wordId
    }
    if (wordId.startsWith(oldPrefix)) {
      return isEnd ? opts.newWords[newCount - 1]!.wordId : opts.newWords[0]!.wordId
    }
    return wordId
  }

  const nextOverlays = opts.intent.overlays.map(ov => {
    const startId = mapAnchorWord(ov.anchorStartWordId, false)
    let endId = mapAnchorWord(ov.anchorEndWordId, true)
    if (startId !== ov.anchorStartWordId || endId !== ov.anchorEndWordId) {
      const startIdx = opts.newWords.findIndex(w => w.wordId === startId)
      const endIdx = opts.newWords.findIndex(w => w.wordId === endId)
      if (startIdx >= 0 && endIdx >= 0 && endIdx < startIdx) {
        endId = startId
      }
      const startWord = opts.newWords[Math.max(0, startIdx)]
      const endWord = opts.newWords[Math.max(0, endIdx >= startIdx ? endIdx : startIdx)]
      return {
        ...ov,
        anchorStartWordId: startId,
        anchorEndWordId: endId,
        ...(startWord && endWord
          ? { fallbackStartUs: startWord.startUs, fallbackEndUs: Math.max(startWord.endUs, endWord.endUs) }
          : {}),
      }
    }
    return ov
  })

  const nextRemovedWordIds = opts.intent.removedWordIds.filter(
    wid => !oldWordIndex.has(wid) && !wid.startsWith(oldPrefix),
  )

  return {
    ...opts.intent,
    spineSource: { ...opts.intent.spineSource, sentences: nextSentences },
    clips: nextClips,
    overlays: nextOverlays,
    removedWordIds: nextRemovedWordIds,
  }
}
