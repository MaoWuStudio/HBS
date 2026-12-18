// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseCompiledTimeline, parseEditIntent, parseMediaAssetRecord } from '../../../contracts-store/src/index.ts'
import type { CompiledVideoSegment, MediaAssetRecord } from '../../../contracts-store/src/index.ts'
import { contentFor, DraftTracks, uuid } from '../schema/draftContent.ts'
import type { Materials, Segment } from '../schema/draftContent.ts'
import { metadataFor } from '../schema/draftMetaInfo.ts'
import { buildVideo } from '../builders/videoMaterialBuilder.ts'
import { splitVideo } from '../builders/dualScreen9x16Builder.ts'
import { applyCamera, keys } from '../builders/keyframeAndMaskBuilder.ts'
import { audioSegment } from '../builders/audioAndDuckingBuilder.ts'
import { subtitleSegments } from '../builders/textSegmentBuilder.ts'
import { locateDraftRoot } from './draftFolderLocator.ts'
import { record, validateDraftIntegrity } from './validateDraftIntegrity.ts'

function textValue(value: unknown, label: string) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('缺少 ' + label)
  return value
}

function grade(materials: Materials, segment: Segment, source: CompiledVideoSegment) {
  const e = source.effects
  const grading = [['KFTypeBrightness', e.exposure], ['KFTypeContrast', e.contrast], ['KFTypeTemperature', e.temperature]] as const
  for (const [property, value] of grading) {
    if (value) segment.common_keyframes.push(keys(property, [{ time: 0, value }]))
  }
  if (e.chromaKey) {
    const { color, similarity, blend } = e.chromaKey
    if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) throw new Error('无效的抠像颜色')
    const chroma = { id: uuid(), type: 'chroma', version: 'v2', color: color.length === 7 ? color + 'ff' : color,
      intensity_value: similarity, edge_smooth_value: blend, shadow_value: 0, spill_value: 0, should_transfer_color: true }
    materials.chromas.push(chroma)
    segment.extra_material_refs.push(chroma.id)
  }
}

export async function exportJianyingDraft(input: unknown) {
  const request = record(input)
  const timeline = parseCompiledTimeline(request.timeline)
  const draftName = textValue(request.draftName, '草稿名称')
  const intent = request.intent === undefined ? null : parseEditIntent(request.intent)
  if (intent && (timeline.projectId !== intent.projectId || timeline.intentRevision !== intent.revision)) throw new Error('剪辑意图与编译版本不匹配')
  const root = await locateDraftRoot(request.outputRoot)
  const sourceRoot = request.sourceRoot === undefined ? process.cwd() : textValue(request.sourceRoot, '素材根目录')
  if (!Array.isArray(request.assets)) throw new TypeError('assets 必须是素材列表')
  const assets = new Map<string, MediaAssetRecord>()
  for (const raw of request.assets) {
    const asset = parseMediaAssetRecord(raw)
    if (assets.has(asset.assetId)) throw new Error('素材标识重复 ' + asset.assetId)
    assets.set(asset.assetId, asset)
  }
  const paths = new Set<string>()
  const getAsset = (id: string) => {
    const asset = assets.get(id)
    if (!asset) throw new Error('找不到素材 ' + id)
    return asset
  }
  const mediaPath = (asset: MediaAssetRecord) => {
    const path = resolve(sourceRoot, asset.sourcePath)
    paths.add(path)
    return path
  }
  const clips = new Map(intent?.clips.map(clip => [clip.clipId, clip]))
  const content = contentFor(timeline, draftName, Date.now() * 1000)
  const { materials } = content
  const visuals = new DraftTracks()
  const audio = new DraftTracks()
  const captions = new DraftTracks()
  const warnings = new Set<string>()
  const byStart = (a: { outputStartUs: number }, b: { outputStartUs: number }) => a.outputStartUs - b.outputStartUs
  const pictured = new Set(timeline.videoSegments.map(s => s.clipId))
  const overlays = new Map(timeline.overlays.map(o => [o.overlayId, o]))
  for (const overlay of timeline.overlays) {
    if (!pictured.has(overlay.overlayId)) throw new Error('覆叠层缺少编译后的画面素材 ' + overlay.overlayId)
  }
  const transitions = new Map(timeline.seams.filter(seam => seam.kind === 'dissolve').map(seam => [seam.leftClipId + '/' + seam.outputTimeUs, seam]))
  for (const source of [...timeline.videoSegments].sort(byStart)) {
    const asset = getAsset(source.assetId)
    // Audio-only narration uses the editor's empty canvas beneath its overlays.
    if (asset.width === 0 || asset.height === 0) continue
    const path = mediaPath(asset)
    const split = timeline.aspect === '9:16_dual' && source.trackIndex === 0
    const ratio = source.effects.dualScreenSplitRatio ?? clips.get(source.clipId)?.dualScreenSplitRatio ?? 0.35
    const segments = split ? splitVideo(materials, timeline, source, asset, path, ratio) : [buildVideo(materials, source, asset, path)]
    if (source.effects.lutId && (source.effects.lutIntensity ?? 1) > 0) warnings.add('需在剪映中重新应用 LUT ' + source.effects.lutId)
    for (const [i, segment] of segments.entries()) {
      applyCamera(segment, source, timeline.fpsRate)
      grade(materials, segment, source)
      const overlay = overlays.get(source.clipId)
      if (overlay && (overlay.fadeInUs || overlay.fadeOutUs)) {
        const start = overlay.outputStartUs
        const end = overlay.outputEndUs
        const times = [source.outputStartUs, source.outputEndUs, start + overlay.fadeInUs, end - overlay.fadeOutUs]
        // Intersecting fades peak where the two gain ramps cross.
        if (overlay.fadeInUs + overlay.fadeOutUs > end - start) {
          times.push(start + Math.round((end - start) * (overlay.fadeInUs / (overlay.fadeInUs + overlay.fadeOutUs))))
        }
        const within = [...new Set(times)].filter(t => t >= source.outputStartUs && t <= source.outputEndUs).sort((a, b) => a - b)
        segment.common_keyframes.push(keys('KFTypeAlpha', within.map(time => ({
          time: time - source.outputStartUs, value: Math.max(0, Math.min(1, overlay.fadeInUs ? (time - start) / overlay.fadeInUs : 1,
            overlay.fadeOutUs ? (end - time) / overlay.fadeOutUs : 1)),
        }))))
      }
      const seam = transitions.get(source.clipId + '/' + source.outputEndUs)
      if (seam) {
        const transition = { id: uuid(), type: 'transition', name: '叠化', effect_id: '322577', resource_id: '6724845717472416269',
          duration: Math.abs(seam.offsetUs) || 500_000, is_overlap: true, platform: 'all', category_id: '', category_name: '', is_vip: false }
        materials.transitions.push(transition)
        segment.extra_material_refs.push(transition.id)
      }
      visuals.add(source.trackIndex * 2 + i, 'video', split ? (i === 0 && ratio > 0 ? '上屏' : '下屏') : '画面', segment)
    }
  }
  for (const source of [...timeline.audioSegments].sort(byStart)) {
    const asset = getAsset(source.assetId)
    if (asset.channels === 0 || asset.sampleRate === 0) continue
    const path = mediaPath(asset)
    const clip = clips.get(source.clipId)
    const bgm = asset.role === 'bgm' || source.duckingKeyframes !== undefined
    const muted = source.muted ?? clip?.muted ?? false
    const duration = source.outputEndUs - source.outputStartUs
    const inferredSpeed = duration > 0 ? (source.sourceEndUs - source.sourceStartUs) / duration : 1
    const speed = source.speed ?? clip?.speed ?? inferredSpeed
    if (source.voiceDenoise ?? clip?.voiceDenoise) warnings.add('需在剪映中重新应用人声降噪 ' + source.clipId)
    audio.add(bgm ? 1 : 0, 'audio', bgm ? '背景音乐' : '原声', audioSegment(materials, source, asset, path, muted, speed))
  }
  for (const cue of [...timeline.subtitles].sort(byStart)) {
    for (const segment of subtitleSegments(materials, cue)) captions.add(0, 'text', '字幕', segment)
  }
  content.tracks = [...visuals.ordered(), ...audio.ordered(), ...captions.ordered()]
  content.tracks.forEach((track, layer) => {
    for (const segment of track.segments) {
      segment.render_index = layer
      segment.track_render_index = layer
    }
  })
  // The display name may contain separators, reserved device names or match another draft.
  const draftDir = join(root, content.id)
  const meta = metadataFor(content, root, draftDir)
  const stats = validateDraftIntegrity(content, meta)
  for (const path of paths) {
    if (!(await stat(path)).isFile()) throw new Error('素材不是本地文件 ' + path)
  }
  await mkdir(root, { recursive: true })
  const stage = await mkdtemp(join(root, '.video-draft-'))
  try {
    await writeFile(join(stage, 'draft_content.json'), JSON.stringify(content), { encoding: 'utf8', flag: 'wx' })
    await writeFile(join(stage, 'draft_meta_info.json'), JSON.stringify(meta), { encoding: 'utf8', flag: 'wx' })
    await rename(stage, draftDir)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
  return { draftDir, draftId: content.id, draftName, stats, warnings: [...warnings] }
}
