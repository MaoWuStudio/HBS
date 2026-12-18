// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { frameIndexToUs, parseCompiledTimeline, usToNearestFrame } from '../../../contracts-store/src/index.ts'
import type { CompiledTimeline } from '../../../contracts-store/src/index.ts'
import { formatSrt } from '../compiler/subtitleRemapper.ts'
import { buildFilterStreams, parseInputs } from './filterGraphBuilder.ts'
import type { RenderInput } from './filterGraphBuilder.ts'
import { planSmartGop } from './smartGopRenderer.ts'

const encoderSchema = z.enum(['h264_mf','h264_nvenc','h264_qsv','h264_amf','h264_videotoolbox','libopenh264'])
const settings = z.strictObject({
  ffmpegPath: z.string().min(1), encoder: encoderSchema, outputPath: z.string().min(1),
  ffprobePath: z.string().min(1).optional(), smartGopFacts: z.array(z.unknown()).optional(),
  subtitleMode: z.enum(['burn','track']).default('burn'),
  chapters: z.array(z.strictObject({ chapterId: z.string(), title: z.string(), startUs: z.int().nonnegative() })).optional(),
  lutFiles: z.record(z.string(),z.string()).optional(),
  signal: z.instanceof(AbortSignal).optional(), onProgress: z.custom<(pct: number) => void>(v => typeof v === 'function').optional(),
})
type Settings = z.output<typeof settings>

function inputArgs(inputs: readonly RenderInput[]) {
  return inputs.flatMap(i => ['-i', resolve(i.path)])
}

export function buildExportCommand(timeline: unknown, files: unknown, encoder: unknown, scriptPath: unknown, outputPath: unknown) {
  const t = parseCompiledTimeline(timeline)
  const inputs = parseInputs(files)
  return ['-nostdin','-hide_banner','-loglevel','error','-y', ...inputArgs(inputs),
    '-filter_complex_script', z.string().min(1).parse(scriptPath), '-map','[vout]','-map','[aout]',
    '-c:v',encoderSchema.parse(encoder),'-b:v','6M','-r',t.fpsRate.num + '/' + t.fpsRate.den,'-c:a','aac',
    '-ar',String(t.sampleRate),'-movflags','+faststart','-progress','pipe:1','-f','mp4',z.string().min(1).parse(outputPath)]
}

async function run(executable: string, args: string[], cwd: string, signal?: AbortSignal, line?: (s: string) => void, requireClean = false) {
  signal?.throwIfAborted()
  return await new Promise<string>((accept, reject) => {
    const child = spawn(executable, args, { cwd, signal, windowsHide: true, stdio: ['ignore','pipe','pipe'] })
    let stderr = ''
    let stdout = ''
    let pending = ''
    let failure: Error | undefined
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (!line) { stdout += chunk; return }
      const lines = (pending + chunk).split(/\r?\n/u)
      pending = lines.pop() ?? ''
      try { for (const item of lines) line(item) }
      catch (cause) { failure = cause instanceof Error ? cause : new Error(String(cause)); child.kill() }
    })
    child.once('error', error => { failure = error })
    child.once('close', code => {
      if (failure) reject(failure)
      else if (code !== 0 || requireClean && stderr.trim()) reject(new Error(basename(executable) + ' 退出码 ' + code + '\n' + stderr))
      else accept(stdout)
    })
  })
}

function metadata(chapters: NonNullable<Settings['chapters']>, duration: number) {
  const sorted = [...chapters].sort((a,b) => a.startUs - b.startUs)
  return ';FFMETADATA1\n' + sorted.map((c,i) => {
    const end = sorted[i + 1]?.startUs ?? duration
    if (end <= c.startUs || end > duration) throw new RangeError('章节区间与输出时间线不符：' + c.chapterId)
    const title = c.title.replaceAll('\\','\\\\').replace(/[=;#\n]/gu, c => '\\' + c)
    return `[CHAPTER]\nTIMEBASE=1/1000000\nSTART=${c.startUs}\nEND=${end}\ntitle=${title}\n`
  }).join('')
}

const inspectedStream = z.object({ codec_name: z.string(), width: z.int(), height: z.int(), pix_fmt: z.string(),
  avg_frame_rate: z.string(), r_frame_rate: z.string(), nb_read_frames: z.string().optional() })
async function inspectVideo(probe: string, path: string, dir: string, signal: AbortSignal | undefined, count: boolean) {
  const response = await run(probe, ['-v','error','-select_streams','v:0', ...(count ? ['-count_frames'] : []),
    '-show_entries','stream=codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate,nb_read_frames','-of','json',path], dir, signal)
  return z.object({ streams: z.array(inspectedStream).length(1) }).parse(JSON.parse(response)).streams[0]!
}

async function smartVideo(t: CompiledTimeline, inputs: RenderInput[], opt: Settings, cwd: string) {
  if (!opt.smartGopFacts) return { copied: false, reason: undefined }
  if (!opt.ffprobePath) throw new Error('GOP 拼接校验需要 ffprobePath')
  const pieces = planSmartGop(t,opt.smartGopFacts)
  if (!pieces.some(p => p.mode === 'copy')) return { copied: false, reason: '没有可复制的完整 GOP' }
  // Mixed transformed cuts use the complete filter pipeline, preserving effects and geometry.
  if (t.videoSegments.some(s => s.trackIndex > 0 || s.speed !== undefined && s.speed !== 1 ||
    s.cropNorm || s.transform || s.effects.lutId || s.effects.chromaKey || s.effects.dualScreenSplitRatio !== undefined ||
    s.effects.exposure || s.effects.contrast || s.effects.temperature || s.effects.zoomScale && s.effects.zoomScale !== 1 ||
    s.effects.cameraPreset && s.effects.cameraPreset !== 'none') || t.subtitles.length || t.overlays.length ||
    t.seams.some(s => s.kind === 'dissolve' || s.kind === 'ai_bridge') || t.aspect === '9:16_dual') {
    return { copied: false, reason: '工程包含合成或非直剪画面' }
  }
  const sources = new Map(inputs.map(i => [i.assetId,resolve(i.path)]))
  const rate = t.fpsRate.num + '/' + t.fpsRate.den
  for (const id of new Set(pieces.map(p => p.assetId))) {
    const path = sources.get(id)
    if (!path) throw new Error('缺少 GOP 源素材：' + id)
    const stream = await inspectVideo(opt.ffprobePath,path,cwd,opt.signal,false)
    const matches = (rate: string) => {
      const [num, den] = rate.split('/').map(Number)
      return num !== undefined && den !== undefined && den > 0 && num * t.fpsRate.den === den * t.fpsRate.num
    }
    if (stream.codec_name !== 'h264' || stream.width !== t.width || stream.height !== t.height || stream.pix_fmt !== 'yuv420p' ||
        !matches(stream.avg_frame_rate) || !matches(stream.r_frame_rate)) {
      return { copied: false, reason: '源编码、几何或帧率与目标不兼容' }
    }
  }
  let outputUs = 0
  const concat: string[] = []
  for (const [i,piece] of pieces.entries()) {
    const duration = piece.sourceEndUs - piece.sourceStartUs
    const n = usToNearestFrame(outputUs + duration,t.fpsRate) - usToNearestFrame(outputUs,t.fpsRate)
    outputUs += duration
    if (!n) continue
    const name = 'gop-' + i + '.mp4'
    await run(opt.ffmpegPath,['-nostdin','-hide_banner','-loglevel','error','-y','-ss',(piece.sourceStartUs/1e6).toFixed(6),
      '-i',sources.get(piece.assetId)!,'-map','0:v:0','-an','-frames:v',String(n),
      ...(piece.mode === 'copy' ? ['-c:v','copy'] : ['-c:v',opt.encoder,'-b:v','6M','-r',rate]),name],cwd,opt.signal)
    const check = await inspectVideo(opt.ffprobePath,name,cwd,opt.signal,true)
    if (Number(check.nb_read_frames) !== n) return { copied: false, reason: '切片解码帧数与时间线不一致' }
    concat.push("file '" + name + "'")
  }
  await writeFile(join(cwd,'pieces.ffconcat'),'ffconcat version 1.0\n' + concat.join('\n') + '\n')
  return { copied: true, reason: undefined }
}

export async function exportMp4(timeline: unknown, inputFiles: unknown, options: unknown) {
  const t = parseCompiledTimeline(timeline)
  const inputs = parseInputs(inputFiles)
  const opt = settings.parse(options)
  opt.signal?.throwIfAborted()
  const outputPath = resolve(opt.outputPath)
  await mkdir(dirname(outputPath), { recursive: true })
  const temp = await mkdtemp(join(dirname(outputPath),'.video-export-'))
  try {
    const subtitleFile = t.subtitles.length ? 'captions.srt' : undefined
    if (subtitleFile) await writeFile(join(temp,subtitleFile),formatSrt(t.subtitles),'utf8')
    const lutFiles: Record<string,string> = Object.create(null)
    for (const [i,[key,value]] of Object.entries(opt.lutFiles ?? {}).entries()) {
      const name = 'lut-' + i + '.cube'
      await copyFile(value,join(temp,name))
      lutFiles[key] = name
    }
    const graph = buildFilterStreams(t,inputs,{ lutFiles,...(subtitleFile && opt.subtitleMode === 'burn' ? { subtitleFile } : {}) })
    const smart = await smartVideo(t,inputs,opt,temp)
    const rendered = join(temp,'output.mp4')
    const script = join(temp,'render.ffscript')
    await writeFile(script, (smart.copied ? graph.audio : graph.video + ';\n' + graph.audio) + '\n','utf8')
    const args = buildExportCommand(t,inputs,opt.encoder,script,rendered)
    let nextInput = inputs.length
    if (smart.copied) {
      args.splice(args.indexOf('-filter_complex_script'),0,'-f','concat','-safe','1','-i','pieces.ffconcat')
      args[args.indexOf('[vout]')] = nextInput++ + ':v:0'
      args[args.indexOf('-c:v') + 1] = 'copy'
      args.splice(args.indexOf('-b:v'),2)
      args.splice(args.indexOf('-r'),2)
    }
    if (opt.chapters?.length) {
      await writeFile(join(temp,'chapters.txt'),metadata(opt.chapters,t.totalDurationUs),'utf8')
      args.splice(args.indexOf('-filter_complex_script'),0,'-f','ffmetadata','-i','chapters.txt')
      args.splice(args.indexOf('-movflags'),0,'-map_chapters',String(nextInput++))
    }
    if (subtitleFile && opt.subtitleMode === 'track') {
      args.splice(args.indexOf('-filter_complex_script'),0,'-f','srt','-i',subtitleFile)
      args.splice(args.indexOf('-movflags'),0,'-map',nextInput + ':s:0','-c:s','mov_text')
    }
    let last = 0
    opt.onProgress?.(0)
    await run(opt.ffmpegPath,args,temp,opt.signal,line => {
      const match = /^out_time_us=(\d+)$/u.exec(line)
      if (!match) return
      const progress = Math.min(99,Math.floor(Number(match[1]) * 100 / t.totalDurationUs))
      if (progress > last) { last = progress; opt.onProgress?.(last) }
    })
    if (smart.copied && opt.ffprobePath) {
      let frame = 0
      await run(opt.ffprobePath,['-v','error','-select_streams','v:0','-show_frames',
        '-show_entries','frame=best_effort_timestamp_time','-of','compact=p=0:nk=1',rendered],temp,opt.signal,line => {
        const match = /^(-?\d+\.\d+)(?:\||$)/u.exec(line)
        if (!match) return
        if (Math.abs(Number(match[1]) * 1e6 - frameIndexToUs(frame++,t.fpsRate)) > 1000) {
          throw new Error('GOP 拼接后的视频帧时间与时间线不一致')
        }
      },true)
      if (frame !== usToNearestFrame(t.totalDurationUs,t.fpsRate)) throw new Error('GOP 拼接后的解码帧数与时间线不一致')
    }
    opt.signal?.throwIfAborted()
    await rename(rendered,outputPath)
    opt.onProgress?.(100)
    return { outputPath, totalDurationUs: t.totalDurationUs, smartRendered: smart.copied,
      ...(smart.reason ? { smartRenderReason: smart.reason } : {}) }
  } finally {
    await rm(temp,{ recursive: true, force: true })
  }
}
