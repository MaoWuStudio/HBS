// SPDX-License-Identifier: MPL-2.0
import { execFile, spawn } from 'child_process'
import { mediaEditArgs } from './media-edit'
import type { WorkspaceMediaEdit } from '@shared/workspace/mediaEdit'
import { terminateOwnedChildProcessTree } from '../../sandbox/command/owned-child-process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { createInterface } from 'node:readline'
import path from 'path'
import chatAttachmentReaderScript from '../../../scripts/read_chat_attachment.py?raw'
import documentStructureReaderScript from '../../../scripts/extract_document_structure.py?raw'
import { buildCompatibleMediaTranscodePlan } from '@shared/workspace/mediaTranscode'
import type {
  WorkspaceDocumentStructureResult,
  WorkspaceFileOpenKind,
  WorkspaceKeyframeExtractionResult,
  WorkspaceKeyframeFrame,
  WorkspaceKeyframeMode,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaStreamDiagnostics,
  WorkspaceMediaTranscodeResult,
  WorkspaceTextExtractionProfile,
  WorkspaceTextExtractionResult,
} from '@shared/workspace/workspaceFiles'

type OptionalBinaryName = 'ffprobe' | 'ffmpeg' | 'whisper' | 'tesseract' | 'ocrmypdf' | 'python' | 'python3' | 'py'

interface ProcessResult {
  stdout: string
  stderr: string
  exitCode: number
  failure?: string
}

interface FfprobeFormatPayload {
  format_name?: string
  format_long_name?: string
  duration?: string
  bit_rate?: string
}

interface FfprobeStreamPayload {
  codec_type?: string
  codec_name?: string
  codec_long_name?: string
  profile?: string
  bit_rate?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  sample_rate?: string
  channels?: number
  channel_layout?: string
}

interface FfprobePayload {
  format?: FfprobeFormatPayload
  streams?: FfprobeStreamPayload[]
}

const MEDIA_PROCESS_MAX_BUFFER = 512 * 1024 * 1024
const MEDIA_DIAGNOSTIC_TAIL_BYTES = 64 * 1024
const CODEC_LABELS: Record<string, string> = {
  h264: 'H.264',
  hevc: 'HEVC',
  h265: 'HEVC',
  vp9: 'VP9',
  vp8: 'VP8',
  av1: 'AV1',
  aac: 'AAC',
  mp3: 'MP3',
  opus: 'Opus',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  pcm_s16le: 'PCM S16LE',
  pcm_s24le: 'PCM S24LE',
}

function parseOptionalNumber(value?: string | number | null) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }

  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseFrameRate(value?: string | null) {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }

  const normalized = value.trim()
  if (!normalized || normalized === '0/0') {
    return null
  }

  if (!normalized.includes('/')) {
    return parseOptionalNumber(normalized)
  }

  const [numeratorRaw, denominatorRaw] = normalized.split('/', 2)
  const numerator = Number(numeratorRaw)
  const denominator = Number(denominatorRaw)
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null
  }

  const result = numerator / denominator
  return Number.isFinite(result) ? result : null
}

function formatCodecLabel(codecName?: string | null, profile?: string | null) {
  if (!codecName) {
    return null
  }

  const baseLabel = CODEC_LABELS[codecName.toLowerCase()] ?? codecName.toUpperCase()
  return profile ? `${baseLabel} (${profile})` : baseLabel
}

function createStreamDiagnostics(stream?: FfprobeStreamPayload | null): WorkspaceMediaStreamDiagnostics | null {
  if (!stream) {
    return null
  }

  const codecName = typeof stream.codec_name === 'string' ? stream.codec_name : null
  const profile = typeof stream.profile === 'string' ? stream.profile : null
  const avgFrameRate = parseFrameRate(stream.avg_frame_rate)
  const fallbackFrameRate = parseFrameRate(stream.r_frame_rate)

  return {
    codecName,
    codecLabel: formatCodecLabel(codecName, profile),
    codecLongName: typeof stream.codec_long_name === 'string' ? stream.codec_long_name : null,
    profile,
    bitRate: parseOptionalNumber(stream.bit_rate),
    frameRate: avgFrameRate ?? fallbackFrameRate,
    width: typeof stream.width === 'number' && Number.isFinite(stream.width) ? stream.width : null,
    height: typeof stream.height === 'number' && Number.isFinite(stream.height) ? stream.height : null,
    sampleRate: parseOptionalNumber(stream.sample_rate),
    channels: typeof stream.channels === 'number' && Number.isFinite(stream.channels) ? stream.channels : null,
    channelLayout: typeof stream.channel_layout === 'string' ? stream.channel_layout : null,
  }
}

export function parseFfprobeMediaDiagnostics(
  payload: FfprobePayload,
  openKind: Extract<WorkspaceFileOpenKind, 'audio' | 'video'>,
  toolAvailability: { ffprobeAvailable: boolean; ffmpegAvailable: boolean },
): WorkspaceMediaDiagnostics {
  const format = payload.format ?? {}
  const streams = Array.isArray(payload.streams) ? payload.streams : []
  const videoStream = streams.find((stream) => stream.codec_type === 'video') ?? null
  const audioStream = streams.find((stream) => stream.codec_type === 'audio') ?? null

  return {
    source: 'ffprobe',
    ffprobeAvailable: toolAvailability.ffprobeAvailable,
    ffmpegAvailable: toolAvailability.ffmpegAvailable,
    containerName: typeof format.format_name === 'string' ? format.format_name : null,
    containerDetail: typeof format.format_long_name === 'string'
      ? format.format_long_name
      : typeof format.format_name === 'string'
        ? format.format_name
        : null,
    durationSeconds: parseOptionalNumber(format.duration),
    bitRate: parseOptionalNumber(format.bit_rate),
    video: openKind === 'video' ? createStreamDiagnostics(videoStream) : createStreamDiagnostics(videoStream),
    audio: createStreamDiagnostics(audioStream),
    transcodePlan: buildCompatibleMediaTranscodePlan(openKind),
    error: null,
  }
}

function createFallbackDiagnostics(
  openKind: Extract<WorkspaceFileOpenKind, 'audio' | 'video'>,
  toolAvailability: { ffprobeAvailable: boolean; ffmpegAvailable: boolean },
  error?: string | null,
): WorkspaceMediaDiagnostics {
  return {
    source: 'runtime',
    ffprobeAvailable: toolAvailability.ffprobeAvailable,
    ffmpegAvailable: toolAvailability.ffmpegAvailable,
    transcodePlan: buildCompatibleMediaTranscodePlan(openKind),
    error: error ?? null,
  }
}

function buildTranscodeOutputPath(inputPath: string, extension: string) {
  const directory = path.dirname(inputPath)
  const basename = path.basename(inputPath, path.extname(inputPath))
  const normalizedExtension = extension.startsWith('.') ? extension : `.${extension}`

  let attempt = 0
  while (true) {
    const suffix = attempt === 0 ? '.workbench-compatible' : `.workbench-compatible-${attempt + 1}`
    const candidate = path.join(directory, `${basename}${suffix}${normalizedExtension}`)
    if (!existsSync(candidate)) {
      return candidate
    }
    attempt += 1
  }
}

function buildVideoTranscodeArgs(inputPath: string, outputPath: string) {
  return [
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-sn',
    '-dn',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    outputPath,
  ]
}

function buildAudioTranscodeArgs(inputPath: string, outputPath: string) {
  return [
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:a:0',
    '-vn',
    '-c:a',
    'libmp3lame',
    '-q:a',
    '2',
    outputPath,
  ]
}

function extractTextExcerpt(text: string, maxLength = 220) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return ''
  }
  return normalized.length > maxLength
    ? `${normalized.slice(0, Math.max(maxLength - 3, 1))}...`
    : normalized
}

function readExtractedTextFile(absolutePath: string) {
  const text = readFileSync(absolutePath, 'utf-8').trim()
  return {
    text,
    excerpt: extractTextExcerpt(text),
    charCount: text.length,
  }
}

function readJsonFile<T>(absolutePath: string): T | null {
  try {
    return JSON.parse(readFileSync(absolutePath, 'utf-8')) as T
  } catch {
    return null
  }
}

interface WhisperJsonSegment {
  start?: number
  end?: number
  text?: string
}

interface WhisperJsonPayload {
  text?: string
  segments?: WhisperJsonSegment[]
}

function readWhisperJsonFile(absolutePath: string) {
  const payload = readJsonFile<WhisperJsonPayload>(absolutePath)
  const segments = Array.isArray(payload?.segments)
    ? payload.segments.filter((segment): segment is WhisperJsonSegment => Boolean(segment))
    : []
  return {
    payload,
    segmentCount: segments.length,
    excerpt: extractTextExcerpt(typeof payload?.text === 'string' ? payload.text : segments.map((segment) => segment.text ?? '').join(' ')),
  }
}

interface TesseractTsvWord {
  text: string
  confidence: number | null
  left: number
  top: number
  width: number
  height: number
}

interface TesseractTsvLine {
  pageNumber: number
  blockNumber: number
  paragraphNumber: number
  lineNumber: number
  text: string
  confidence: number | null
  left: number
  top: number
  width: number
  height: number
  words: TesseractTsvWord[]
}

interface TesseractTsvPage {
  pageNumber: number
  text: string
  lines: TesseractTsvLine[]
}

interface TesseractStructuredOcrPayload {
  pages: TesseractTsvPage[]
  text: string
  lineCount: number
  wordCount: number
}

function parseTesseractConfidence(value: string | undefined) {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseTesseractInteger(value: string | undefined) {
  if (typeof value !== 'string' || !value.trim()) {
    return 0
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function parseTesseractTsvFile(absolutePath: string): TesseractStructuredOcrPayload {
  const raw = readFileSync(absolutePath, 'utf-8')
  const lines = raw.split(/\r?\n/).filter(Boolean)
  if (lines.length <= 1) {
    return {
      pages: [],
      text: '',
      lineCount: 0,
      wordCount: 0,
    }
  }

  const headers = lines[0].split('\t')
  const rows = lines.slice(1).map((line) => {
    const columns = line.split('\t')
    const row: Record<string, string> = {}
    headers.forEach((header, index) => {
      row[header] = columns[index] ?? ''
    })
    return row
  })

  const lineMap = new Map<string, TesseractTsvLine>()
  for (const row of rows) {
    if (row.level !== '5') {
      continue
    }
    const text = (row.text ?? '').trim()
    if (!text) {
      continue
    }

    const word: TesseractTsvWord = {
      text,
      confidence: parseTesseractConfidence(row.conf),
      left: parseTesseractInteger(row.left),
      top: parseTesseractInteger(row.top),
      width: parseTesseractInteger(row.width),
      height: parseTesseractInteger(row.height),
    }
    const key = [
      row.page_num ?? '0',
      row.block_num ?? '0',
      row.par_num ?? '0',
      row.line_num ?? '0',
    ].join(':')
    const current = lineMap.get(key)
    if (current) {
      current.words.push(word)
      current.text = `${current.text} ${text}`.trim()
      current.left = Math.min(current.left, word.left)
      current.top = Math.min(current.top, word.top)
      const right = Math.max(current.left + current.width, word.left + word.width)
      const bottom = Math.max(current.top + current.height, word.top + word.height)
      current.width = right - current.left
      current.height = bottom - current.top
      const confidences = current.words
        .map((entry) => entry.confidence)
        .filter((value): value is number => typeof value === 'number')
      current.confidence = confidences.length > 0
        ? Math.round((confidences.reduce((sum, value) => sum + value, 0) / confidences.length) * 100) / 100
        : null
      continue
    }

    lineMap.set(key, {
      pageNumber: parseTesseractInteger(row.page_num),
      blockNumber: parseTesseractInteger(row.block_num),
      paragraphNumber: parseTesseractInteger(row.par_num),
      lineNumber: parseTesseractInteger(row.line_num),
      text,
      confidence: word.confidence,
      left: word.left,
      top: word.top,
      width: word.width,
      height: word.height,
      words: [word],
    })
  }

  const orderedLines = [...lineMap.values()].sort((left, right) => (
    left.pageNumber - right.pageNumber
    || left.blockNumber - right.blockNumber
    || left.paragraphNumber - right.paragraphNumber
    || left.lineNumber - right.lineNumber
  ))
  const pageMap = new Map<number, TesseractTsvPage>()
  for (const line of orderedLines) {
    const page = pageMap.get(line.pageNumber) ?? {
      pageNumber: line.pageNumber,
      text: '',
      lines: [],
    }
    page.lines.push(line)
    page.text = page.text ? `${page.text}\n${line.text}` : line.text
    pageMap.set(line.pageNumber, page)
  }

  const pages = [...pageMap.values()].sort((left, right) => left.pageNumber - right.pageNumber)
  return {
    pages,
    text: pages.map((page) => page.text).filter(Boolean).join('\n\n').trim(),
    lineCount: orderedLines.length,
    wordCount: orderedLines.reduce((sum, line) => sum + line.words.length, 0),
  }
}

function writeStructuredJsonFile(absolutePath: string, payload: Record<string, unknown>) {
  writeFileSync(absolutePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8')
}

function parseKeyframeShowinfo(stderr: string) {
  const matches = [...stderr.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)]
  return matches
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value) && value >= 0)
}

function listExtractedFramePaths(directory: string) {
  if (!existsSync(directory)) {
    return []
  }
  return readdirSync(directory)
    .filter((entry) => /\.(png|jpg|jpeg)$/i.test(entry))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }))
    .map((entry) => path.join(directory, entry))
}

export class MediaToolingService {
  async inspectOcrEngine(pdf: boolean, signal?: AbortSignal) {
    if (!pdf) return !!await this.resolveOptionalBinary('tesseract', signal)
    if (await this.resolveOptionalBinary('ocrmypdf', signal)) return true
    const python = await this.resolvePythonCommand(signal)
    if (!python) return false
    const probe = await this.runProcess(python.command, [...python.argsPrefix, '-c',
      'import importlib.util,sys;sys.exit(importlib.util.find_spec("ocrmypdf") is None)'], signal)
    return probe.exitCode === 0
  }

  async probeMediaFile(
    absolutePath: string,
    openKind: Extract<WorkspaceFileOpenKind, 'audio' | 'video'>,
    signal?: AbortSignal,
  ): Promise<WorkspaceMediaDiagnostics> {
    const [ffprobePath, ffmpegPath] = await Promise.all([
      this.resolveOptionalBinary('ffprobe', signal),
      this.resolveOptionalBinary('ffmpeg', signal),
    ])
    const toolAvailability = {
      ffprobeAvailable: Boolean(ffprobePath),
      ffmpegAvailable: Boolean(ffmpegPath),
    }

    if (!ffprobePath) {
      return createFallbackDiagnostics(openKind, toolAvailability)
    }

    const result = await this.runMediaProcess(ffprobePath, [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_entries',
      'format=format_name,format_long_name,duration,bit_rate:stream=codec_type,codec_name,codec_long_name,profile,bit_rate,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels,channel_layout',
      absolutePath,
    ], signal, { collectStdout: true })
    signal?.throwIfAborted()

    if (result.exitCode !== 0) {
      return createFallbackDiagnostics(
        openKind,
        toolAvailability,
        result.stderr.trim() || result.failure || 'ffprobe failed',
      )
    }

    try {
      const parsed = JSON.parse(result.stdout) as FfprobePayload
      return parseFfprobeMediaDiagnostics(parsed, openKind, toolAvailability)
    } catch (error) {
      return createFallbackDiagnostics(
        openKind,
        toolAvailability,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  async editMediaCopy(input: string, kind: 'video' | 'audio', edit: WorkspaceMediaEdit, output: string, signal?: AbortSignal) {
    const ffmpeg = await this.resolveOptionalBinary('ffmpeg', signal)
    if (!ffmpeg) throw new Error('ffmpeg_unavailable')
    const probe = await this.probeMediaFile(input, kind, signal)
    const result = await this.runMediaProcess(ffmpeg, mediaEditArgs(input, output, kind, edit, probe), signal)
    signal?.throwIfAborted()
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.failure || 'media_edit_failed')
    const checked = await this.probeMediaFile(output, output.endsWith('.mp4') ? 'video' : 'audio', signal)
    if (!checked.durationSeconds || (output.endsWith('.mp4') ? !checked.video : !checked.audio)) throw new Error('media_empty_result')
  }

  async transcodeCompatibleCopy(
    absolutePath: string,
    openKind: Extract<WorkspaceFileOpenKind, 'audio' | 'video'>,
    outputAbsolutePath?: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceMediaTranscodeResult> {
    const ffmpegPath = await this.resolveOptionalBinary('ffmpeg', signal)
    const transcodePlan = buildCompatibleMediaTranscodePlan(openKind)

    if (!ffmpegPath || !transcodePlan) {
      return {
        ok: false,
        message: 'ffmpeg unavailable',
        formatLabel: transcodePlan?.label,
      }
    }

    const outputPath = outputAbsolutePath
      ? path.resolve(outputAbsolutePath)
      : buildTranscodeOutputPath(absolutePath, transcodePlan.extension)
    const args = openKind === 'video'
      ? buildVideoTranscodeArgs(absolutePath, outputPath)
      : buildAudioTranscodeArgs(absolutePath, outputPath)

    const result = await this.runMediaProcess(ffmpegPath, args, signal)
    if (result.exitCode !== 0) {
      return {
        ok: false,
        message: result.stderr.trim() || result.stdout.trim() || 'ffmpeg failed',
        formatLabel: transcodePlan.label,
      }
    }

    return {
      ok: true,
      outputAbsolutePath: outputPath,
      formatLabel: transcodePlan.label,
      message: transcodePlan.description,
    }
  }

  async transcribeMediaFile(
    absolutePath: string,
    outputAbsolutePath: string,
    options?: { profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'timed'>; signal?: AbortSignal },
  ): Promise<WorkspaceTextExtractionResult> {
    const whisperPath = await this.resolveOptionalBinary('whisper', options?.signal)
    const pythonCommand = whisperPath ? null : await this.resolvePythonCommand(options?.signal)
    if (!whisperPath && !pythonCommand) {
      return {
        ok: false,
        kind: 'transcript',
        sourcePath: absolutePath,
        producer: 'whisper',
        toolAvailable: false,
        profile: options?.profile ?? 'timed',
        message: 'whisper unavailable',
      }
    }

    const outputDir = path.dirname(outputAbsolutePath)
    const sourceBaseName = path.basename(absolutePath, path.extname(absolutePath))
    const intermediateOutputPath = path.join(outputDir, `${sourceBaseName}.txt`)
    const intermediateVttPath = path.join(outputDir, `${sourceBaseName}.vtt`)
    const intermediateJsonPath = path.join(outputDir, `${sourceBaseName}.json`)
    const intermediateSrtPath = path.join(outputDir, `${sourceBaseName}.srt`)
    const intermediateTsvPath = path.join(outputDir, `${sourceBaseName}.tsv`)
    const targetBasePath = outputAbsolutePath.replace(/\.txt$/i, '')
    const targetVttPath = `${targetBasePath}.vtt`
    const targetJsonPath = `${targetBasePath}.json`
    mkdirSync(outputDir, { recursive: true })

    for (const candidate of [
      intermediateOutputPath,
      intermediateVttPath,
      intermediateJsonPath,
      intermediateSrtPath,
      intermediateTsvPath,
      outputAbsolutePath,
      targetVttPath,
      targetJsonPath,
    ]) {
      if (existsSync(candidate)) {
        rmSync(candidate, { force: true })
      }
    }

    const profile = options?.profile ?? 'timed'
    const command = whisperPath ?? pythonCommand?.command ?? ''
    const args = [
      ...(whisperPath ? [] : [...(pythonCommand?.argsPrefix ?? []), '-m', 'whisper']),
      absolutePath,
      '--task',
      'transcribe',
      '--output_format',
      'all',
      '--output_dir',
      outputDir,
      '--fp16',
      'False',
      '--verbose',
      'False',
      ...(profile === 'timed' ? ['--word_timestamps', 'True'] : []),
    ]
    const result = await this.runMediaProcess(command, args, options?.signal)

    if (result.exitCode !== 0) {
      return {
        ok: false,
        kind: 'transcript',
        sourcePath: absolutePath,
        producer: 'whisper',
        toolAvailable: true,
        profile,
        message: result.stderr.trim() || result.stdout.trim() || 'whisper failed',
      }
    }

    if (!existsSync(intermediateOutputPath)) {
      return {
        ok: false,
        kind: 'transcript',
        sourcePath: absolutePath,
        producer: 'whisper',
        toolAvailable: true,
        profile,
        message: 'whisper did not produce a transcript file',
      }
    }

    if (intermediateOutputPath !== outputAbsolutePath) {
      renameSync(intermediateOutputPath, outputAbsolutePath)
    }
    if (existsSync(intermediateVttPath)) {
      renameSync(intermediateVttPath, targetVttPath)
    }
    if (existsSync(intermediateJsonPath)) {
      renameSync(intermediateJsonPath, targetJsonPath)
    }
    if (existsSync(intermediateSrtPath)) {
      rmSync(intermediateSrtPath, { force: true })
    }
    if (existsSync(intermediateTsvPath)) {
      rmSync(intermediateTsvPath, { force: true })
    }

    const extracted = readExtractedTextFile(outputAbsolutePath)
    const transcriptJson = existsSync(targetJsonPath)
      ? readWhisperJsonFile(targetJsonPath)
      : null
    return {
      ok: true,
      kind: 'transcript',
      sourcePath: absolutePath,
      producer: 'whisper',
      toolAvailable: true,
      profile,
      outputAbsolutePath,
      structuredOutputAbsolutePath: existsSync(targetJsonPath) ? targetJsonPath : undefined,
      subtitleAbsolutePath: existsSync(targetVttPath) ? targetVttPath : undefined,
      text: extracted.text,
      excerpt: extracted.excerpt,
      charCount: extracted.charCount,
      segmentCount: transcriptJson?.segmentCount,
      message: profile === 'timed'
        ? 'Transcribed with whisper and segment timestamps'
        : 'Transcribed with whisper',
    }
  }

  async extractImageOcrText(
    absolutePath: string,
    outputAbsolutePath: string,
    options?: { profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'advanced'>; signal?: AbortSignal },
  ): Promise<WorkspaceTextExtractionResult> {
    const tesseractPath = await this.resolveOptionalBinary('tesseract', options?.signal)
    if (!tesseractPath) {
      return {
        ok: false,
        kind: 'ocr',
        sourcePath: absolutePath,
        producer: 'tesseract',
        toolAvailable: false,
        profile: options?.profile ?? 'advanced',
        message: 'tesseract unavailable',
      }
    }

    const profile = options?.profile ?? 'advanced'
    const outputBasePath = outputAbsolutePath.replace(/\.txt$/i, '')
    const actualOutputPath = `${outputBasePath}.txt`
    const structuredOutputPath = `${outputBasePath}.json`
    const tsvOutputPath = `${outputBasePath}.tsv`
    mkdirSync(path.dirname(actualOutputPath), { recursive: true })
    if (existsSync(actualOutputPath)) {
      rmSync(actualOutputPath, { force: true })
    }
    if (existsSync(structuredOutputPath)) {
      rmSync(structuredOutputPath, { force: true })
    }
    if (existsSync(tsvOutputPath)) {
      rmSync(tsvOutputPath, { force: true })
    }

    const attempts: string[][] = [
      [absolutePath, outputBasePath, '-l', 'eng+chi_sim'],
      [absolutePath, outputBasePath],
    ]
    let lastFailure: ProcessResult | null = null
    let extractedText: ReturnType<typeof readExtractedTextFile> | null = null

    for (const args of attempts) {
      const result = await this.runMediaProcess(tesseractPath, args, options?.signal)
      if (result.exitCode === 0 && existsSync(actualOutputPath)) {
        extractedText = readExtractedTextFile(actualOutputPath)
        break
      }
      lastFailure = result
    }

    if (!extractedText) {
      return {
        ok: false,
        kind: 'ocr',
        sourcePath: absolutePath,
        producer: 'tesseract',
        toolAvailable: true,
        profile,
        message: lastFailure?.stderr.trim() || lastFailure?.stdout.trim() || 'tesseract failed',
      }
    }

    if (profile === 'advanced') {
      const structuredAttempts: string[][] = [
        [absolutePath, outputBasePath, '-l', 'eng+chi_sim', 'tsv'],
        [absolutePath, outputBasePath, 'tsv'],
      ]
      for (const args of structuredAttempts) {
        const result = await this.runMediaProcess(tesseractPath, args, options?.signal)
        if (result.exitCode === 0 && existsSync(tsvOutputPath)) {
          const payload = parseTesseractTsvFile(tsvOutputPath)
          writeStructuredJsonFile(structuredOutputPath, {
            profile: 'advanced',
            producer: 'tesseract',
            ...payload,
          })
          rmSync(tsvOutputPath, { force: true })
          if (existsSync(actualOutputPath)) {
            const extracted = readExtractedTextFile(actualOutputPath)
            return {
              ok: true,
              kind: 'ocr',
              sourcePath: absolutePath,
              producer: 'tesseract',
              toolAvailable: true,
              profile,
              outputAbsolutePath: actualOutputPath,
              structuredOutputAbsolutePath: structuredOutputPath,
              text: extractedText.text,
              excerpt: extractedText.excerpt,
              charCount: extractedText.charCount,
              message: 'Structured OCR extracted with Tesseract TSV',
            }
          }
          break
        }
      }
    }

    return {
      ok: true,
      kind: 'ocr',
      sourcePath: absolutePath,
      producer: 'tesseract',
      toolAvailable: true,
      profile,
      outputAbsolutePath: actualOutputPath,
      text: extractedText.text,
      excerpt: extractedText.excerpt,
      charCount: extractedText.charCount,
      message: profile === 'advanced'
        ? 'OCR extracted with Tesseract (structured output unavailable)'
        : 'OCR extracted with Tesseract',
    }
  }

  async extractPdfOcrText(
    absolutePath: string,
    outputTextAbsolutePath: string,
    outputPdfAbsolutePath: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceTextExtractionResult> {
    const ocrmypdfPath = await this.resolveOptionalBinary('ocrmypdf', signal)
    const pythonCommand = ocrmypdfPath ? null : await this.resolvePythonCommand(signal)
    if (!ocrmypdfPath && !pythonCommand) {
      return {
        ok: false,
        kind: 'ocr',
        sourcePath: absolutePath,
        producer: 'ocrmypdf',
        toolAvailable: false,
        message: 'ocrmypdf unavailable',
      }
    }

    mkdirSync(path.dirname(outputTextAbsolutePath), { recursive: true })
    mkdirSync(path.dirname(outputPdfAbsolutePath), { recursive: true })
    if (existsSync(outputTextAbsolutePath)) {
      rmSync(outputTextAbsolutePath, { force: true })
    }
    if (existsSync(outputPdfAbsolutePath)) {
      rmSync(outputPdfAbsolutePath, { force: true })
    }

    const attempts: string[][] = [
      [
        absolutePath,
        outputPdfAbsolutePath,
        '--sidecar',
        outputTextAbsolutePath,
        '--skip-text',
        '--optimize',
        '0',
        '-l',
        'eng+chi_sim',
      ],
      [
        absolutePath,
        outputPdfAbsolutePath,
        '--sidecar',
        outputTextAbsolutePath,
        '--skip-text',
        '--optimize',
        '0',
      ],
    ]
    let lastFailure: ProcessResult | null = null

    for (const args of attempts) {
      const result = await this.runMediaProcess(
        ocrmypdfPath ?? pythonCommand?.command ?? '',
        ocrmypdfPath ? args : [...(pythonCommand?.argsPrefix ?? []), '-m', 'ocrmypdf', ...args],
        signal,
      )
      if (result.exitCode === 0 && existsSync(outputTextAbsolutePath) && existsSync(outputPdfAbsolutePath)) {
        const extracted = readExtractedTextFile(outputTextAbsolutePath)
        return {
          ok: true,
          kind: 'ocr',
          sourcePath: absolutePath,
          producer: 'ocrmypdf',
          toolAvailable: true,
          outputAbsolutePath: outputTextAbsolutePath,
          searchablePdfAbsolutePath: outputPdfAbsolutePath,
          text: extracted.text,
          excerpt: extracted.excerpt,
          charCount: extracted.charCount,
          message: args.includes('eng+chi_sim')
            ? 'OCR extracted with OCRmyPDF (eng+chi_sim)'
            : 'OCR extracted with OCRmyPDF',
        }
      }
      lastFailure = result
    }

    return {
      ok: false,
      kind: 'ocr',
      sourcePath: absolutePath,
      producer: 'ocrmypdf',
      toolAvailable: true,
      message: lastFailure?.stderr.trim() || lastFailure?.stdout.trim() || 'ocrmypdf failed',
    }
  }

  async extractKeyframes(
    absolutePath: string,
    outputDirectory: string,
    options?: {
      mode?: WorkspaceKeyframeMode
      intervalSeconds?: number
      signal?: AbortSignal
    },
  ): Promise<WorkspaceKeyframeExtractionResult> {
    const ffmpegPath = await this.resolveOptionalBinary('ffmpeg', options?.signal)
    if (!ffmpegPath) {
      return {
        ok: false,
        sourcePath: absolutePath,
        producer: 'ffmpeg',
        toolAvailable: false,
        mode: options?.mode ?? 'scene',
        message: 'ffmpeg unavailable',
      }
    }

    mkdirSync(outputDirectory, { recursive: true })
    for (const existingFramePath of listExtractedFramePaths(outputDirectory)) {
      rmSync(existingFramePath, { force: true })
    }

    const mode = options?.mode ?? 'scene'
    const intervalSeconds = Math.max(1, Math.trunc(options?.intervalSeconds ?? 10))
    const outputPattern = path.join(outputDirectory, 'frame-%03d.jpg')
    const args = mode === 'scene'
      ? [
          '-y',
          '-i',
          absolutePath,
          '-vf',
          "select='gt(scene,0.35)',showinfo",
          '-vsync',
          'vfr',
          '-q:v',
          '3',
          outputPattern,
        ]
      : [
          '-y',
          '-i',
          absolutePath,
          '-vf',
          `fps=1/${intervalSeconds},showinfo`,
          '-q:v',
          '3',
          outputPattern,
        ]
    let timestamps: number[] = []
    const result = await this.runMediaProcess(ffmpegPath, args, options?.signal, { onStderrLine: line => {
      for (const timestamp of parseKeyframeShowinfo(line)) timestamps.push(timestamp)
    },
    })

    let frameAbsolutePaths = listExtractedFramePaths(outputDirectory)

    if (frameAbsolutePaths.length === 0 && mode === 'scene') {
      const fallbackArgs = [
        '-y',
        '-ss',
        '0',
        '-i',
        absolutePath,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        path.join(outputDirectory, 'frame-001.jpg'),
      ]
      const fallbackResult = await this.runMediaProcess(ffmpegPath, fallbackArgs, options?.signal)
      if (fallbackResult.exitCode === 0) {
        frameAbsolutePaths = listExtractedFramePaths(outputDirectory)
        timestamps = frameAbsolutePaths.length > 0 ? [0] : []
      }
    }

    if (result.exitCode !== 0 && frameAbsolutePaths.length === 0) {
      return {
        ok: false,
        sourcePath: absolutePath,
        producer: 'ffmpeg',
        toolAvailable: true,
        mode,
        message: result.stderr.trim() || result.stdout.trim() || 'ffmpeg keyframe extraction failed',
      }
    }

    const frames: WorkspaceKeyframeFrame[] = frameAbsolutePaths.map((frameAbsolutePath, index) => {
      const stats = statSync(frameAbsolutePath)
      return {
        index: index + 1,
        timestampSeconds: timestamps[index] ?? 0,
        absolutePath: frameAbsolutePath,
        relativePath: path.basename(frameAbsolutePath),
        width: null,
        height: null,
      }
    })

    return {
      ok: true,
      sourcePath: absolutePath,
      producer: 'ffmpeg',
      toolAvailable: true,
      mode,
      frameCount: frames.length,
      frameAbsolutePaths,
      frames,
      message: mode === 'scene'
        ? `Extracted ${frames.length} scene keyframes`
        : `Extracted ${frames.length} interval keyframes`,
    }
  }

  async convertDocumentStructure(
    absolutePath: string,
    outputJsonAbsolutePath: string,
    outputMarkdownAbsolutePath: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDocumentStructureResult> {
    const pythonCommand = await this.resolvePythonCommand(signal)
    if (!pythonCommand) {
      return {
        ok: false,
        sourcePath: absolutePath,
        producer: null,
        toolAvailable: false,
        message: 'python unavailable',
      }
    }

    mkdirSync(path.dirname(outputJsonAbsolutePath), { recursive: true })
    mkdirSync(path.dirname(outputMarkdownAbsolutePath), { recursive: true })
    for (const candidate of [outputJsonAbsolutePath, outputMarkdownAbsolutePath]) {
      if (existsSync(candidate)) {
        rmSync(candidate, { force: true })
      }
    }

    const result = await this.runMediaProcess(
      pythonCommand.command,
      [
        ...pythonCommand.argsPrefix,
        '-I', '-X', 'utf8', '-c', documentStructureReaderScript,
        '--input',
        absolutePath,
        '--json-output',
        outputJsonAbsolutePath,
        '--md-output',
        outputMarkdownAbsolutePath,
      ],
      signal,
    )

    if (result.exitCode !== 0 || !existsSync(outputJsonAbsolutePath) || !existsSync(outputMarkdownAbsolutePath)) {
      return {
        ok: false,
        sourcePath: absolutePath,
        producer: null,
        toolAvailable: true,
        message: result.stderr.trim() || result.stdout.trim() || 'document structure conversion failed',
      }
    }

    const payload = readJsonFile<Record<string, unknown>>(outputJsonAbsolutePath) ?? {}
    const markdown = readFileSync(outputMarkdownAbsolutePath, 'utf-8')
    const producerRaw = typeof payload.producer === 'string' ? payload.producer : 'runtime'
    const producer = producerRaw === 'pypdf' || producerRaw === 'python-pptx'
      ? producerRaw
      : 'runtime'

    return {
      ok: true,
      sourcePath: absolutePath,
      producer,
      toolAvailable: true,
      outputAbsolutePath: outputMarkdownAbsolutePath,
      structuredOutputAbsolutePath: outputJsonAbsolutePath,
      pageCount: typeof payload.pageCount === 'number' ? payload.pageCount : undefined,
      slideCount: typeof payload.slideCount === 'number' ? payload.slideCount : undefined,
      sectionCount: typeof payload.sectionCount === 'number' ? payload.sectionCount : undefined,
      excerpt: typeof payload.excerpt === 'string' && payload.excerpt.trim()
        ? payload.excerpt.trim()
        : extractTextExcerpt(markdown),
      message: 'Document structure converted to markdown and json',
    }
  }

  /** Fixed PDF/ZIP helper over a disposable private copy; archive names never become paths. */
  async readChatAttachmentDocument(input: Readonly<{
    absolutePath: string
    format: 'pdf_text' | 'zip_entries' | 'zip_entry_text' | 'zip_entry_bytes'
    offset: number
    length: number
    entry?: string
    entryOutputPath?: string
    pdfOutputDirectory?: string
    pdfStartPage?: number
    signal: AbortSignal
  }>): Promise<unknown> {
    const buildArgs = (argsPrefix: readonly string[]) => [
      ...argsPrefix, '-I', '-X', 'utf8', '-c', chatAttachmentReaderScript, '--input', input.absolutePath, '--format', input.format,
      '--offset', String(input.offset), '--length', String(input.length),
      ...(input.entry === undefined ? [] : [`--entry=${input.entry}`]),
      ...(input.entryOutputPath === undefined ? [] : ['--entry-output', input.entryOutputPath]),
      ...(input.pdfOutputDirectory === undefined ? [] : ['--pdf-output-directory', input.pdfOutputDirectory, '--pdf-start-page', String(input.pdfStartPage ?? 0)]),
    ]
    let python = await this.resolvePythonCommand(input.signal)
    let usedManagedPython = false
    if (!python) {
      python = await this.resolveManagedDocumentPythonCommand(input.signal)
      usedManagedPython = Boolean(python)
    }
    if (!python) throw new Error('Attachment document reader requires an installed Python interpreter. The original remains available through format=bytes.')
    let result = await this.runProcess(python.command, buildArgs(python.argsPrefix), input.signal)
    input.signal.throwIfAborted()
    if (
      result.exitCode !== 0
      && !usedManagedPython
      && input.format === 'pdf_text'
      && /No module named ['"]?pypdf['"]?/i.test(result.stderr)
    ) {
      const managedPython = await this.resolveManagedDocumentPythonCommand(input.signal)
      if (managedPython && managedPython.command !== python.command) {
        result = await this.runProcess(managedPython.command, buildArgs(managedPython.argsPrefix), input.signal)
        input.signal.throwIfAborted()
      }
    }
    if (result.exitCode !== 0) throw new Error(`${result.failure ?? 'Attachment document projection failed.'}${result.stderr.trim() ? `\n${result.stderr.trim()}` : ''}\nThe original remains available through format=bytes.`)
    return JSON.parse(result.stdout) as unknown
  }

  private async resolveManagedDocumentPythonCommand(signal?: AbortSignal): Promise<{ command: string; argsPrefix: string[] } | null> {
    signal?.throwIfAborted()
    try {
      const { getDocumentRuntimeService } = await import('../files/document-runtime')
      const runtime = await getDocumentRuntimeService().prepare()
      signal?.throwIfAborted()
      return { command: runtime.python, argsPrefix: [] }
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  private async resolvePythonCommand(signal?: AbortSignal): Promise<{ command: string; argsPrefix: string[] } | null> {
    const pythonPath = await this.resolveOptionalBinary('python', signal)
      ?? (process.platform !== 'win32' ? await this.resolveOptionalBinary('python3', signal) : null)
    if (pythonPath) {
      return {
        command: pythonPath,
        argsPrefix: [],
      }
    }

    const pyPath = await this.resolveOptionalBinary('py', signal)
    if (pyPath) {
      return {
        command: pyPath,
        argsPrefix: process.platform === 'win32' ? ['-3'] : [],
      }
    }

    return null
  }

  private async resolveOptionalBinary(binaryName: OptionalBinaryName, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted()
    // Availability belongs to this operation: installs, removals and failed
    // lookups must be observable on retry without restarting the Host.
    const locator = process.platform === 'win32' ? 'where' : 'which'
    const result = await this.runProcess(locator, [binaryName], signal)
    signal?.throwIfAborted()
    if (result.exitCode !== 0) {
      return null
    }

    const match = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)

    return match ?? null
  }

  private async runMediaProcess(command: string, args: string[], signal?: AbortSignal, options?: { collectStdout?: boolean; onStderrLine?: (line: string) => void }): Promise<ProcessResult> {
    signal?.throwIfAborted()
    // Product output lives in staging files. Drain verbose helper logs and keep
    // their diagnostic tail without using log volume to terminate the job.
    const tail = (previous: Buffer, chunk: Buffer) => chunk.length >= MEDIA_DIAGNOSTIC_TAIL_BYTES
      ? chunk.subarray(chunk.length - MEDIA_DIAGNOSTIC_TAIL_BYTES)
      : Buffer.concat([previous.subarray(Math.max(0, previous.length + chunk.length - MEDIA_DIAGNOSTIC_TAIL_BYTES)), chunk])
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...process.env, PYTHONUTF8: process.env.PYTHONUTF8 || '1' },
      })
      let stdout: Buffer = Buffer.alloc(0)
      const structuredOutput: Buffer[] = []
      let stderr: Buffer = Buffer.alloc(0)
      let failure: string | undefined
      let cancellation: Promise<void> | undefined
      const cancel = () => { cancellation ??= terminateOwnedChildProcessTree(child).catch(() => undefined) }
      child.on('error', error => { failure = error.message })
      child.stdout.on('data', (chunk: Buffer) => {
        if (options?.collectStdout) structuredOutput.push(chunk)
        else stdout = tail(stdout, chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => { stderr = tail(stderr, chunk) })
      if (options?.onStderrLine) createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', options.onStderrLine)
      child.once('close', (code, exitSignal) => {
        signal?.removeEventListener('abort', cancel)
        if (signal?.aborted) {
          void Promise.resolve(cancellation).then(() => reject(signal.reason))
        } else {
          const message = failure ?? (exitSignal ? `Process ended with signal ${exitSignal}.` : undefined)
          try {
            const output = options?.collectStdout ? Buffer.concat(structuredOutput) : stdout
            resolve({ stdout: output.toString('utf8'), stderr: stderr.toString('utf8') || message || '', exitCode: code ?? 1, ...(message ? { failure: message } : {}) })
          } catch (error) { reject(error) }
        }
      })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
  }

  private runProcess(command: string, args: string[], signal?: AbortSignal): Promise<ProcessResult> {
    return new Promise((resolve) => {
      const options: Parameters<typeof execFile>[2] = {
        windowsHide: true,
        ...(signal === undefined ? {} : { signal }),
        maxBuffer: MEDIA_PROCESS_MAX_BUFFER,
        env: {
          ...process.env,
          PYTHONUTF8: process.env.PYTHONUTF8 || '1',
        },
      }
      execFile(command, args, options, (error, stdout, stderr) => {
        // execFile's generic failure includes the entire command and embedded
        // helper source. Keep the actual exit/signal and stderr as the cause.
        const cause = error?.message.startsWith('Command failed:')
          ? error.signal ? `Process ended with signal ${error.signal}.` : `Process exited with code ${error.code ?? 'unknown'}.`
          : error?.message
        resolve({
          stdout: typeof stdout === 'string' ? stdout : stdout?.toString('utf8') ?? '',
          stderr: typeof stderr === 'string' ? stderr : stderr?.toString('utf8') ?? '',
          exitCode: error ? ((error as NodeJS.ErrnoException).code && Number.isFinite(Number((error as NodeJS.ErrnoException).code))
            ? Number((error as NodeJS.ErrnoException).code)
            : 1) : 0,
          ...(error ? { failure: `${error.code != null ? `[${error.code}] ` : ''}${cause}` } : {}),
        })
      })
    })
  }
}
