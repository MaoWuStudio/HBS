// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { frameIndexToUs, parseCompiledTimeline, usToAudioSampleSpan, usToNearestFrame } from '../../../contracts-store/src/index.ts'
import type { CompiledAudioSegment, CompiledTimeline, CompiledVideoSegment } from '../../../contracts-store/src/index.ts'

const inputSchema = z.strictObject({ assetId: z.string().min(1), path: z.string().min(1), hasVideo: z.boolean(),
  hasAudio: z.boolean(), isStill: z.boolean().optional() })
export type RenderInput = z.output<typeof inputSchema>
export function parseInputs(value: unknown) {
  const inputs = inputSchema.array().parse(value)
  if (new Set(inputs.map(i => i.assetId)).size !== inputs.length) throw new Error('导出素材标识重复')
  return inputs
}
const graphOptions = z.strictObject({ subtitleFile: z.string().optional(), lutFiles: z.record(z.string(), z.string()).optional() })
const seconds = (us: number) => (us / 1e6).toFixed(6)
const fps = (t: CompiledTimeline) => t.fpsRate.num + '/' + t.fpsRate.den
function filterFilename(path: string) {
  const value = path.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\''")
  return "'" + value + "'"
}

function cover(w: number, h: number) {
  return `scale=${w}:${h}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${w}:${h},setsar=1`
}

function cameraExpression(preset: string, zoom: number, frames: number) {
  const p = 'min(on/' + Math.max(1,frames - 1) + ',1)'
  const ease = `if(lt(${p},0.5),4*pow(${p},3),1-pow(2-2*${p},3)/2)`
  let scale: string
  let x = 'iw/2-iw/zoom/2'
  let y = 'ih/2-ih/zoom/2'
  switch (preset) {
    case 'none': scale = String(zoom); break
    case 'slow_push': scale = `1+(${zoom}-1)*(1-pow(1-${p},3))`; break
    case 'push': scale = `${zoom}*(1+0.14*${ease})`; break
    case 'pull': scale = `${zoom}*(1.14-0.14*${ease})`; break
    case 'react': scale = `${zoom}*if(gte(${p},0.5),1.35,1)`; break
    case 'press':
      scale = `${zoom}*(1+0.2*${ease})`
      x += `+iw*0.06*${ease}/zoom`
      y += `+ih*0.03*${ease}/zoom`
      break
    case 'spring': {
      const q = `min(${p}*3,1)`
      scale = `${zoom}*(1+0.1*(1-cos(${q}*PI*2.5)*exp(-${q}*3)))`
      break
    }
    default: throw new Error('未知运镜预设：' + preset)
  }
  return `zoompan=z='${scale}':x='${x}':y='${y}':d=1`
}

function makeVisual(lines: string[], t: CompiledTimeline, s: CompiledVideoSegment, input: RenderInput, inputIndex: number,
  i: number, frames: number, options: z.output<typeof graphOptions>) {
  const e = s.effects
  let label = '[v' + i + 'base]'
  const rate = fps(t)
  if (input.hasVideo) {
    const trim = input.isStill ? 'trim=end_frame=1' : `trim=start=${seconds(s.sourceStartUs)}:end=${seconds(s.sourceEndUs)}`
    const crop = s.cropNorm
    const filters = ['setpts=PTS-STARTPTS', trim, 'setpts=(PTS-STARTPTS)/' + (s.speed ?? 1)]
    if (crop) filters.push(`crop=iw*${crop.w}:ih*${crop.h}:iw*${crop.x}:ih*${crop.y}`)
    lines.push(`[${inputIndex}:v:0]${filters.join(',')}${label}`)
  } else {
    lines.push(`color=black:s=${t.width}x${t.height}:r=${rate}:d=${seconds(s.outputEndUs - s.outputStartUs)}${label}`)
  }
  if (s.trackIndex === 0 && (t.aspect === '9:16_dual' || e.dualScreenSplitRatio !== undefined)) {
    const ratio = e.dualScreenSplitRatio ?? 0.5
    const top = Math.round(t.height * ratio / 2) * 2
    const bottom = t.height - top
    if (top > 0 && bottom > 0) {
      lines.push(`${label}split=2[vt${i}][vb${i}]`)
      lines.push(`[vt${i}]crop=iw:ih*${ratio}:0:0,${cover(t.width, top)}[vtop${i}]`)
      lines.push(`[vb${i}]crop=iw:ih*(1-${ratio}):0:ih-oh,${cover(t.width,bottom)}[vbottom${i}]`)
      label = '[vstack' + i + ']'
      lines.push(`[vtop${i}][vbottom${i}]vstack=2${label}`)
    }
  }
  if (e.lutId && e.lutIntensity !== 0) {
    const file = options.lutFiles?.[e.lutId]
    if (!file) throw new Error('缺少调色文件：' + e.lutId)
    lines.push(`${label}split[vo${i}][vl${i}]`)
    lines.push(`[vl${i}]lut3d=file=${filterFilename(file)}:interp=trilinear[vc${i}]`)
    label = '[vblend' + i + ']'
    lines.push(`[vo${i}][vc${i}]blend=all_mode=normal:all_opacity=${1 - (e.lutIntensity ?? 1)}${label}`)
  }
  const filters = []
  if (e.exposure) filters.push('exposure=exposure=' + e.exposure)
  if (e.contrast) filters.push(`lutyuv=y='clip((val-128)*${1 + e.contrast}+128,0,255)'`)
  if (e.temperature) filters.push(`colorbalance=rm=${Math.tanh(e.temperature)}:bm=${-Math.tanh(e.temperature)}`)
  if (e.chromaKey) {
    if (!/^(?:#|0x)?[a-f\d]{6}$/iu.test(e.chromaKey.color)) throw new Error('色键颜色无效')
    filters.push(`chromakey=0x${e.chromaKey.color.replace(/^(?:#|0x)/iu, '')}:${Math.max(0.01,e.chromaKey.similarity)}:${e.chromaKey.blend}`)
  }
  filters.push(cover(t.width,t.height), 'tpad=stop_mode=clone:stop_duration=' + seconds(s.outputEndUs - s.outputStartUs + frameIndexToUs(2,t.fpsRate)),
    'fps=' + rate)
  const zoom = e.zoomScale ?? 1
  if (zoom !== 1 || (e.cameraPreset && e.cameraPreset !== 'none')) {
    filters.push(cameraExpression(e.cameraPreset ?? 'none',zoom,frames) + `:s=${t.width}x${t.height}:fps=${rate}`)
  }
  filters.push('trim=end_frame=' + frames, 'setpts=PTS-STARTPTS', 'setsar=1', s.trackIndex > 0 ? 'format=yuva420p' : 'format=yuv420p')
  if (s.trackIndex > 0) {
    const overlay = t.overlays.find(o => o.overlayId === s.clipId && o.outputStartUs <= s.outputStartUs && o.outputEndUs >= s.outputEndUs)
    if (overlay?.fadeInUs && overlay.outputStartUs === s.outputStartUs) filters.push('fade=in:st=0:d=' + seconds(overlay.fadeInUs) + ':alpha=1')
    if (overlay?.fadeOutUs && overlay.outputEndUs === s.outputEndUs) filters.push('fade=out:st=' +
      seconds(Math.max(0,s.outputEndUs - s.outputStartUs - overlay.fadeOutUs)) + ':d=' + seconds(overlay.fadeOutUs) + ':alpha=1')
  }
  const output = '[vpiece' + i + ']'
  lines.push(label + filters.join(',') + output)
  return output
}

function tempoFilters(rate: number) {
  const result = []
  while (rate < 0.5) { result.push('atempo=0.5'); rate *= 2 }
  while (rate > 2) { result.push('atempo=2'); rate /= 2 }
  if (rate !== 1) result.push('atempo=' + rate)
  return result
}
function gainExpression(s: CompiledAudioSegment) {
  const keys = s.duckingKeyframes ?? []
  function expression(first: number, last: number): string {
    if (last <= first) {
      const a = keys[first]
      const b = keys[first + 1]
      if (!a || !b) return String(a?.gainDb ?? 0)
      if (b.outputTimeUs <= a.outputTimeUs) throw new Error('闪避关键帧时间必须递增')
      const start = seconds(a.outputTimeUs - s.outputStartUs)
      const length = seconds(b.outputTimeUs - a.outputTimeUs)
      return `${a.gainDb}+(${b.gainDb}-${a.gainDb})*clip((t-${start})/${length},0,1)`
    }
    const mid = Math.floor((first + last) / 2)
    const boundary = seconds(keys[mid + 1]!.outputTimeUs - s.outputStartUs)
    return `if(lt(t,${boundary}),${expression(first,mid)},${expression(mid + 1,last)})`
  }
  const expr = expression(0,keys.length - 1)
  return `volume='pow(10,(${s.volumeDb}+${expr})/20)':eval=frame`
}

export function buildFilterStreams(input: unknown, inputFiles: unknown, settings: unknown = {}) {
  const t = parseCompiledTimeline(input)
  for (const seam of t.seams) {
    if (seam.kind === 'dissolve' || seam.kind === 'ai_bridge') {
      const name = seam.kind === 'dissolve' ? '叠化' : 'AI 桥接'
      throw new Error(`接缝 ${seam.seamId} 的${name}尚未渲染。请先将转场合成为时间线片段，再导出 MP4。`)
    }
  }
  const files = parseInputs(inputFiles)
  const opts = graphOptions.parse(settings)
  const indices = new Map(files.map((file,index) => [file.assetId,index]))
  function lookup(id: string) {
    const index = indices.get(id)
    if (index === undefined) throw new Error('缺少导出素材：' + id)
    return { index, file: files[index]! }
  }
  const visuals = [...t.videoSegments]
  for (const o of t.overlays) {
    if (visuals.some(v => v.trackIndex > 0 && v.clipId === o.overlayId && v.outputStartUs >= o.outputStartUs && v.outputEndUs <= o.outputEndUs)) continue
    const assetId = o.assetId ?? o.motionCardId
    if (!assetId) throw new Error('缺少覆叠素材：' + o.overlayId)
    lookup(assetId)
    visuals.push({ segmentId: 'layer-' + visuals.length, clipId: o.overlayId, assetId, sourceStartUs: 0,
      sourceEndUs: o.outputEndUs - o.outputStartUs, outputStartUs: o.outputStartUs, outputEndUs: o.outputEndUs,
      sameRunWithPrev: false, trackIndex: 1 + t.overlays.indexOf(o), effects: {} })
  }
  const lines: string[] = []
  const primary: string[] = []
  const layers: { label: string; segment: CompiledVideoSegment; startFrame: number }[] = []
  for (const [i, s] of visuals.entries()) {
    const start = usToNearestFrame(s.outputStartUs,t.fpsRate)
    const count = usToNearestFrame(s.outputEndUs,t.fpsRate) - start
    if (!count) continue
    const { index, file } = lookup(s.assetId)
    const label = makeVisual(lines, t, s, file, index, i, count, opts)
    if (s.trackIndex === 0) primary.push(label)
    else layers.push({ label, segment: s, startFrame: start })
  }
  if (!primary.length) throw new Error('时间线没有可导出的画面')
  lines.push(primary.join('') + `concat=n=${primary.length}:v=1:a=0,settb=AVTB,setpts=N*${t.fpsRate.den}/(${t.fpsRate.num}*TB)[main]`)
  let video = '[main]'
  for (const [i, layer] of layers.sort((a,b) => a.segment.trackIndex - b.segment.trackIndex).entries()) {
    const start = frameIndexToUs(layer.startFrame,t.fpsRate)
    lines.push(layer.label + `settb=AVTB,setpts=PTS+${start}[layer${i}]`)
    lines.push(video + `[layer${i}]overlay=eof_action=pass:repeatlast=0:enable='gte(t,${seconds(start)})'[mixed${i}]`)
    video = `[mixed${i}]`
  }
  lines.push(video + (opts.subtitleFile ? 'subtitles=filename=' + filterFilename(opts.subtitleFile) + ',' : '') + 'format=yuv420p[vout]')
  const videoGraph = lines.splice(0).join(';\n')
  const mainAudio: string[] = []
  const music: string[] = []
  let hasRealAudioSource = false
  for (const [i,s] of t.audioSegments.entries()) {
    const { index, file } = lookup(s.assetId)
    const count = s.endSample - s.startSample
    if (count <= 0) continue
    const span = usToAudioSampleSpan(s.sourceStartUs,s.sourceEndUs,t.sampleRate)
    const source = file.hasAudio && !s.muted
    if (source) hasRealAudioSource = true
    const filters = source ? ['asetpts=PTS-STARTPTS', 'aresample=' + t.sampleRate,
      `atrim=start_sample=${span.startSample}:end_sample=${span.endSample}`, 'asetpts=PTS-STARTPTS',
      ...tempoFilters(s.speed ?? 1)] : ['anullsrc=r=' + t.sampleRate + ':cl=stereo', 'atrim=end_sample=' + count]
    if (source && s.voiceDenoise) filters.push('afftdn')
    filters.push('aformat=sample_fmts=fltp:channel_layouts=stereo', 'apad=whole_len=' + count, 'atrim=end_sample=' + count,
      'asetpts=N/SR/TB')
    const fadeIn = Math.min(count,usToAudioSampleSpan(0,s.fadeInUs,t.sampleRate).sampleCount)
    const fadeOut = Math.min(count,usToAudioSampleSpan(0,s.fadeOutUs,t.sampleRate).sampleCount)
    if (!s.skipFadeIn && fadeIn) filters.push(`afade=t=in:ss=0:ns=${fadeIn}:curve=qsin`)
    if (!s.skipFadeOut && fadeOut) filters.push(`afade=t=out:ss=${count - fadeOut}:ns=${fadeOut}:curve=qsin`)
    if (s.volumeDb !== 0 || s.duckingKeyframes) filters.push(gainExpression(s))
    if (s.duckingKeyframes && s.startSample) filters.push('adelay=delays=' + s.startSample + 'S:all=1')
    const label = '[apiece' + i + ']'
    lines.push((source ? `[${index}:a:0]` : '') + filters.join(',') + label)
    if (s.duckingKeyframes) music.push(label)
    else mainAudio.push(label)
  }
  const samples = usToAudioSampleSpan(0,t.totalDurationUs,t.sampleRate).endSample
  lines.push(mainAudio.length ? mainAudio.join('') + `concat=n=${mainAudio.length}:v=0:a=1[voice]`
    : `anullsrc=r=${t.sampleRate}:cl=stereo,atrim=end_sample=${samples}[voice]`)
  const mix = music.length ? '[voice]' + music.join('') + 'amix=inputs=' + (music.length + 1) + ':normalize=0:duration=first,' : '[voice]'
  const loudness = hasRealAudioSource ? 'loudnorm=I=-16:TP=-1.5:LRA=11,' : ''
  lines.push(mix + `${loudness}aresample=${t.sampleRate},apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB[aout]`)
  return { video: videoGraph, audio: lines.join(';\n') }
}

export function buildFilterComplexScript(input: unknown, inputFiles: unknown, settings: unknown = {}) {
  const graph = buildFilterStreams(input, inputFiles, settings)
  return graph.video + ';\n' + graph.audio + '\n'
}
