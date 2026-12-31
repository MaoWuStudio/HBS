// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessFilePart, HarnessFileSlice } from '@hongbaoshu/harness-core'
import { createHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import { decideMediaCompatibility } from '@shared/workspace/mediaCompatibility'
import documentStructureReaderScript from '../../../scripts/extract_document_structure.py?raw'

const astraStorage = vi.hoisted(() => ({ root: '' }))
const processPort = vi.hoisted(() => ({ active: false, execFile: vi.fn(), spawn: vi.fn() }))

vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => astraStorage.root }))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (...args: Parameters<typeof actual.execFile>) => (
      processPort.active ? processPort.execFile(...args) : actual.execFile(...args)
    ),
    spawn: (...args: Parameters<typeof actual.spawn>) => (
      processPort.active ? processPort.spawn(...args) : actual.spawn(...args)
    ),
  }
})

import { retainChatStoredBytes } from '../../persistence/chat-stored-file'
import { prepareAstraToolSource, prepareLocalAstraSource } from './astra-local-source'
import { MediaToolingService } from './media-tooling'
import { issueSessionImagePreviewUrls } from './session-image-preview-capability'
import {
  issueWorkbenchMediaPreviewUrl,
  resetWorkbenchMediaPreviewRegistryForTests,
} from './workbench-media-preview-registry'
import { createWorkbenchMediaProtocolHandler } from './workbench-media-protocol'

const ffmpegAvailable = ['ffprobe', 'ffmpeg'].every(command => spawnSync(command, ['-version'], { windowsHide: true }).status === 0)

describe.skipIf(!ffmpegAvailable)('local and versioned Astra media sources', () => {
  const signal = new AbortController().signal

  it('ignores MP3 artwork and crops the displayed corner of rotated silent videos', async () => {
    const root = '.tmp/test-artifacts/astra63'
    await fs.promises.mkdir(root, { recursive: true })
    const dir = await fs.promises.mkdtemp(path.join(root, 'orientation-'))
    const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', ...args], { windowsHide: true })
    try {
      const cover = path.join(dir, 'album.mp3')
      ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'lavfi', '-i', 'color=red:s=64x48:d=1',
        '-map', '0:a', '-map', '1:v', '-frames:v', '1', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic', cover)
      const audio = { kind: 'audio' as const, index: 0, name: 'album.mp3' }
      expect(await prepareLocalAstraSource(cover, 'album', audio, signal)).toMatchObject({ kind: 'audio' })
      const raw = path.join(dir, 'corners.mp4')
      ffmpeg('-f', 'lavfi', '-i', 'color=black:s=64x48:r=5:d=1,drawbox=0:0:32:24:red:fill,drawbox=32:0:32:24:green:fill,drawbox=0:24:32:24:blue:fill',
        '-c:v', 'mpeg4', raw)
      for (const [angle, expected] of [[0, 0], [90, 1], [180, -1], [270, 2]]) {
        const filePath = path.join(dir, angle + '.mp4')
        ffmpeg('-display_rotation:v:0', String(angle), '-i', raw, '-c', 'copy', filePath)
        const source = await prepareLocalAstraSource(filePath, 'id', { kind: 'video', index: 0, name: 'v.mp4', intervals: [{ start: 0, end: 1 }] }, signal)
        if (source.kind !== 'video') throw Error('expected video')
        expect(source.metadata).toMatchObject({ width: angle % 180 ? 48 : 64, height: angle % 180 ? 64 : 48, has_audio: false })
        const result = await source.extract(0, 1, { fps: 1, crop: { x: 2, y: 2, width: 16, height: 16 }, size: { width: 4, height: 4 } }, false, signal)
        const png = Buffer.from(result.frames![0].image_url.split(',')[1], 'base64')
        const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true, input: png })
        expect(rgb).toHaveLength(48)
        expect(rgb.subarray(0, 3).findIndex(v => v > 80)).toBe(expected)
      }
    } finally { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })

  it('decodes a cropped half-open local selection and isolated audio, never falls back to cloud STT', async () => {
    const root = '.tmp/test-artifacts/astra63'
    await fs.promises.mkdir(root, { recursive: true })
    const dir = await fs.promises.mkdtemp(path.join(root, 'media-'))
    const video = path.join(dir, 'clip.mp4')
    const audio = path.join(dir, 'track.wav')
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10:duration=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-c:a', 'aac', video,
        '-map', '1:a', audio], { windowsHide: true })
      const source = await prepareLocalAstraSource(video, 'id', { kind: 'video', index: 0, name: 'clip.mp4', intervals: [{ start: 0.5, end: 1.5 }] }, signal)
      if (source.kind !== 'video') throw Error('expected video')
      expect(source.metadata).toMatchObject({ width: 64, height: 48, source_fps: 10, has_audio: true })
      const output = await source.extract(0.5, 1.5, { fps: 2, crop: { x: 10, y: 10, width: 24, height: 24 }, size: { width: 16, height: 16 } }, true, signal)
      expect(output.frames?.map(frame => frame.timestamp_seconds)).toEqual([0.5, 1])
      const png = Buffer.from(output.frames![0].image_url.split(',')[1], 'base64')
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([16, 16])
      expect(output.audio?.start_seconds).toBe(0.5)
      expect(output.audio?.audio_url).toMatch(/^data:audio\/wav;base64,UklG/)
      const native = await prepareLocalAstraSource(audio, 'audio', { kind: 'audio', index: 0, name: 'track.wav' }, signal)
      expect(native).toMatchObject({ kind: 'audio', seconds: 2 })
      const transcribe = vi.spyOn(MediaToolingService.prototype, 'transcribeMediaFile').mockResolvedValue({
        kind: 'transcript', sourcePath: '', ok: false, toolAvailable: false, producer: 'whisper', message: 'unavailable', profile: 'timed',
      })
      await expect(prepareLocalAstraSource(video, 'id', { kind: 'transcript', index: 0, name: 'clip.mp4', keywords: ['word'] }, signal)).rejects.toThrow('Whisper')
      expect(transcribe).toHaveBeenCalledOnce()
      await expect(source.extract(0, 1, undefined, true, AbortSignal.abort())).rejects.toHaveProperty('name', 'AbortError')
    } finally {
      vi.restoreAllMocks()
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  describe('versioned OpenAI media_read sources', () => {
    beforeEach(async () => {
      const root = '.tmp/test-artifacts/astra63'
      await fs.promises.mkdir(root, { recursive: true })
      astraStorage.root = await fs.promises.mkdtemp(path.join(root, 'version-'))
    })

    afterEach(async () => {
      await fs.promises.rm(astraStorage.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })

    async function capture(color: string, slice?: HarnessFileSlice) {
      const filePath = path.join(astraStorage.root, 'render.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=64x48:r=5:d=1`,
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=stereo:d=1', '-c:v', 'mpeg4', '-c:a', 'aac', filePath], { windowsHide: true })
      const file = await retainChatStoredBytes(await fs.promises.readFile(filePath), signal)
      const part: HarnessFilePart = {
        type: 'file', name: 'render.mp4', slice,
        source: { type: 'url', url: createHbsStoredFileContentUrl(file, 'openai'), mediaType: 'video/mp4' },
      }
      return { file, part }
    }

    it('keeps the original bytes across overwrite, scopes track and interval, rejects replacement and foreign URLs', async () => {
      const first = await capture('red')
      const second = await capture('blue')
      const v1 = await prepareAstraToolSource(first.part, signal)
      const v2 = await prepareAstraToolSource(second.part, signal)
      if (v1.kind !== 'video' || v2.kind !== 'video') throw Error('expected video')
      expect(v1.id).not.toBe(v2.id)
      expect(v1.metadata.has_audio).toBe(true)
      const frame = await v1.extract(0, 1, { fps: 1 }, false, signal)
      const next = await v2.extract(0, 1, { fps: 1 }, false, signal)
      expect(frame.frames![0].image_url).not.toBe(next.frames![0].image_url)
      const repeat = await prepareAstraToolSource(first.part, signal)
      expect(repeat).toMatchObject({ id: v1.id })
      await expect(prepareAstraToolSource({ ...first.part, slice: { video: {
        contentLayers: ['frames'], startOffsetSeconds: 0.2, endOffsetSeconds: 0.8,
      } } }, signal)).resolves.toMatchObject({ kind: 'video', metadata: { has_audio: false }, intervals: [{ start: 0.2, end: 0.8 }] })
      const sound = await prepareAstraToolSource({ ...first.part, slice: { video: {
        contentLayers: ['audio'], startOffsetSeconds: 0.5,
      } } }, signal)
      expect(sound).toMatchObject({ kind: 'audio', seconds: 0.5 })
      if (sound.kind !== 'audio') throw Error('expected audio')
      const wav = Buffer.from(sound.url.split(',')[1], 'base64')
      expect(wav.readUInt16LE(22)).toBe(1)
      expect(wav.readUInt32LE(24)).toBe(16000)
      expect(wav.subarray(wav.indexOf('data') + 8).every(byte => byte === 0)).toBe(true)
      await expect(prepareAstraToolSource({ ...first.part, source: { type: 'url', mediaType: 'video/mp4',
        url: createHbsStoredFileContentUrl(first.file, 'google') } }, signal)).rejects.toThrow('版本不可用')
      await expect(v1.extract(0, 1, { fps: 1 }, false, AbortSignal.abort())).rejects.toHaveProperty('name', 'AbortError')
      await fs.promises.writeFile(path.join(astraStorage.root, 'chat-original-files', first.file.id), 'replaced')
      await expect(v1.extract(0, 1, { fps: 1 }, false, signal)).rejects.toThrow('original_unavailable')
      await expect(prepareAstraToolSource(first.part, signal)).rejects.toThrow('original_unavailable')
    })
  })
})

describe('MediaToolingService subprocess transport and discovery', () => {
  const artifactParent = path.resolve('.tmp/test-artifacts')
  let directory = ''

  function mediaChild() {
    return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), exitCode: null, signalCode: null })
  }

  function successfulConversion() {
    processPort.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = mediaChild()
      queueMicrotask(() => {
        fs.writeFileSync(args.at(-1)!, 'converted fixture')
        child.stdout.end(); child.stderr.end(); child.emit('close', 0, null)
      })
      return child
    })
  }

  beforeEach(() => {
    processPort.active = true
    processPort.execFile.mockReset()
    processPort.spawn.mockReset()
    processPort.execFile.mockImplementation((_command, _args, _options, callback: (error: Error | null, stdout: string, stderr: string) => void) => callback(null, 'python\n', ''))
    fs.mkdirSync(artifactParent, { recursive: true })
    directory = fs.mkdtempSync(path.join(artifactParent, 'document-structure-'))
  })

  afterEach(() => {
    processPort.active = false
    vi.useRealTimers()
    vi.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it.runIf(process.platform !== 'win32')('finds an installed python3 when python has no alias', async () => {
    processPort.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (command === 'which') {
        if (args[0] === 'python3') callback(null, '/usr/bin/python3\n', '')
        else callback(Object.assign(new Error('not found'), { code: 1 }), '', '')
        return
      }
      expect(command).toBe('/usr/bin/python3')
      expect(args).not.toContain('-3')
      callback(null, '{"entries":[]}', '')
    })
    await expect(new MediaToolingService().readChatAttachmentDocument({
      absolutePath: path.resolve('original.zip'), format: 'zip_entries', offset: 0, length: 5, signal: new AbortController().signal,
    })).resolves.toEqual({ entries: [] })
  })

  it.each(['-report.txt', '--entry-output=elsewhere', 'word/中文 report.xml'])('preserves the exact ZIP entry %s as option data', async entry => {
    const received: string[][] = []
    processPort.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (command === 'where' || command === 'which') { callback(null, 'python\n', ''); return }
      received.push(args)
      expect(args.filter(argument => argument.startsWith('--entry='))).toEqual([`--entry=${entry}`])
      expect(args).not.toContain('--entry')
      callback(null, JSON.stringify({ entry, byteLength: 5, base64: 'aGVsbG8=', offset: 0, nextOffset: null }), '')
    })
    const service = new MediaToolingService()
    for (const format of ['zip_entry_text', 'zip_entry_bytes'] as const) {
      const result = await service.readChatAttachmentDocument({
        absolutePath: path.resolve('.tmp/test-artifacts/attachment-protocol/original.zip'),
        entryOutputPath: path.resolve('.tmp/test-artifacts/attachment-protocol/entry.bin'),
        format, entry, offset: 0, length: 5, signal: new AbortController().signal,
      })
      expect(result).toMatchObject({ entry })
    }
    expect(received).toHaveLength(2)
  })

  it('preserves the local subprocess failure code and cause', async () => {
    processPort.execFile.mockImplementation((command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (command === 'where' || command === 'which') { callback(null, 'python\n', ''); return }
      callback(Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 'partial', '')
    })
    await expect(new MediaToolingService().readChatAttachmentDocument({ absolutePath: path.resolve('original.zip'), format: 'zip_entries', offset: 0, length: 100, signal: new AbortController().signal }))
      .rejects.toThrow('[ERR_CHILD_PROCESS_STDIO_MAXBUFFER] stdout maxBuffer length exceeded')
  })

  it('reports a helper exit with its real stderr without returning the embedded helper program', async () => {
    processPort.execFile.mockImplementation((command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (command === 'where' || command === 'which') { callback(null, 'python\n', ''); return }
      callback(Object.assign(new Error('Command failed: python -c PRIVATE_HELPER_SOURCE'), { code: 1 }), '', 'BadZipFile: File is not a zip file')
    })
    const failure = await new MediaToolingService().readChatAttachmentDocument({ absolutePath: path.resolve('original.zip'), format: 'zip_entries', offset: 0, length: 100, signal: new AbortController().signal }).catch(error => error as Error)
    expect(String(failure)).toContain('BadZipFile: File is not a zip file')
    expect(String(failure)).toContain('code 1')
    expect(String(failure)).not.toContain('PRIVATE_HELPER_SOURCE')
  })

  it('does not infer a playback failure from an unavailable probe', () => {
    const input = {
      openKind: 'video' as const, extension: '.mp4', mimeType: 'video/mp4',
      diagnostics: { source: 'runtime' as const, ffprobeAvailable: true, ffmpegAvailable: true, error: 'probe failed' },
    }
    expect(decideMediaCompatibility(input).recommendedAction).toBe('keep-original')
    expect(decideMediaCompatibility({ ...input, inlinePlaybackFailed: true }).recommendedAction).toBe('create-compatible-copy')
  })

  it('completes slow FFprobe diagnostics with a structured result beyond the former buffer limit', async () => {
    vi.useFakeTimers()
    processPort.execFile.mockImplementation((_command, args, options, callback) => {
      expect(options).not.toHaveProperty('timeout')
      callback(null, `${args[0]}\n`, '')
    })
    processPort.spawn.mockImplementation((command: string, args: string[], options: Record<string, unknown>) => {
      expect(command).toBe('ffprobe')
      expect(args).toContain('-show_entries')
      expect(options).not.toHaveProperty('timeout')
      expect(options).not.toHaveProperty('maxBuffer')
      const child = mediaChild()
      setTimeout(() => {
        child.stdout.write(Buffer.alloc(10 * 1024 * 1024 + 1, 32))
        child.stdout.end(JSON.stringify({ format: { duration: '60' }, streams: [{ codec_type: 'video', codec_name: 'h264' }] }))
        child.stderr.end()
        child.emit('close', 0, null)
      }, 15_001)
      return child
    })
    const result = new MediaToolingService().probeMediaFile(path.join(directory, 'source.mov'), 'video')
    await vi.advanceTimersByTimeAsync(15_001)
    await expect(result).resolves.toMatchObject({ source: 'ffprobe', durationSeconds: 60, video: { codecName: 'h264' }, error: null })
  })

  it('rediscovers a previously missing or relocated tool in the same service', async () => {
    let executable: string | null = null
    processPort.execFile.mockImplementation((_command, _args, _options, callback) => (
      executable ? callback(null, `${executable}\n`, '') : callback(Object.assign(new Error('not found'), { code: 1 }), '', '')
    ))
    successfulConversion()
    const service = new MediaToolingService()
    const source = path.join(directory, 'source.mov'), output = path.join(directory, 'output.mp4')
    fs.writeFileSync(source, 'original fixture')
    await expect(service.transcodeCompatibleCopy(source, 'video', output)).resolves.toMatchObject({ ok: false, message: 'ffmpeg unavailable' })
    expect(processPort.spawn).not.toHaveBeenCalled()
    executable = path.join(directory, 'ffmpeg.exe')
    await expect(service.transcodeCompatibleCopy(source, 'video', output)).resolves.toMatchObject({ ok: true })
    expect(processPort.spawn.mock.calls.at(-1)?.[0]).toBe(executable)
    executable = path.join(directory, 'updated-ffmpeg.exe')
    await expect(service.transcodeCompatibleCopy(source, 'video', output)).resolves.toMatchObject({ ok: true })
    expect(processPort.spawn.mock.calls.at(-1)?.[0]).toBe(executable)
    expect(processPort.execFile).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(source, 'utf8')).toBe('original fixture')
  })

  it('waits for slow discovery and cancels only the requesting operation', async () => {
    vi.useFakeTimers()
    processPort.execFile.mockImplementation((_command, _args, options, callback) => {
      expect(options).not.toHaveProperty('timeout')
      const done = setTimeout(() => {
        options.signal?.removeEventListener('abort', cancel)
        callback(null, 'ffmpeg\n', '')
      }, 6_000)
      const cancel = () => { clearTimeout(done); callback(Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }), '', '') }
      options.signal?.addEventListener('abort', cancel, { once: true })
    })
    successfulConversion()
    const service = new MediaToolingService(), stopped = new AbortController(), active = new AbortController()
    const source = path.join(directory, 'source.mov')
    const cancelled = service.transcodeCompatibleCopy(source, 'video', path.join(directory, 'stopped.mp4'), stopped.signal)
    const checked = expect(cancelled).rejects.toThrow('user stopped')
    const continuing = service.transcodeCompatibleCopy(source, 'video', path.join(directory, 'active.mp4'), active.signal)
    stopped.abort(new Error('user stopped'))
    await checked
    expect(processPort.spawn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6_001)
    await expect(continuing).resolves.toMatchObject({ ok: true })
    expect(active.signal.aborted).toBe(false)
    expect(processPort.execFile).toHaveBeenCalledTimes(2)
    expect(processPort.spawn).toHaveBeenCalledOnce()
    expect(fs.existsSync(path.join(directory, 'stopped.mp4'))).toBe(false)
  })

  it('does not start discovery for an already cancelled operation', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled before lookup'))
    await expect(new MediaToolingService().transcodeCompatibleCopy(path.join(directory, 'source.mov'), 'video', path.join(directory, 'output.mp4'), controller.signal))
      .rejects.toThrow('cancelled before lookup')
    expect(processPort.execFile).not.toHaveBeenCalled()
    expect(processPort.spawn).not.toHaveBeenCalled()
  })

  it.each([
    { extension: 'pdf', producer: 'pypdf', count: { pageCount: 1 } },
    { extension: 'pptx', producer: 'python-pptx', count: { slideCount: 1 } },
  ])('converts $extension without helper files in the launch directory', async ({ extension, producer, count }) => {
    const source = path.join(directory, `source.${extension}`)
    const outputJson = path.join(directory, 'structure.json')
    const outputMarkdown = path.join(directory, 'structure.md')
    const markdown = '# Document\n\n保留正文\n'
    fs.writeFileSync(source, 'immutable source fixture')
    processPort.spawn.mockImplementation((_command: string, args: string[], options: Record<string, unknown>) => {
      expect(options).not.toHaveProperty('timeout')
      expect(options).not.toHaveProperty('maxBuffer')
      expect(args.slice(0, 5)).toEqual(['-I', '-X', 'utf8', '-c', documentStructureReaderScript])
      expect(args.slice(5)).toEqual(['--input', source, '--json-output', outputJson, '--md-output', outputMarkdown])
      const child = mediaChild()
      setImmediate(() => {
        child.stderr.write(Buffer.alloc(11 * 1024 * 1024, 120))
        fs.writeFileSync(outputJson, JSON.stringify({ producer, ...count, sectionCount: 1, excerpt: '保留正文' }))
        fs.writeFileSync(outputMarkdown, markdown)
        child.stderr.end()
        child.stdout.end()
        child.emit('close', 0, null)
      })
      return child
    })
    vi.spyOn(process, 'cwd').mockReturnValue(directory)
    expect(fs.existsSync(path.join(directory, 'electron', 'scripts'))).toBe(false)

    const result = await new MediaToolingService().convertDocumentStructure(source, outputJson, outputMarkdown)

    expect(result).toMatchObject({ ok: true, producer, ...count, sectionCount: 1, excerpt: '保留正文', toolAvailable: true,
      sourcePath: source, outputAbsolutePath: outputMarkdown, structuredOutputAbsolutePath: outputJson })
    expect(fs.readFileSync(outputMarkdown, 'utf8')).toBe(markdown)
    expect(fs.readFileSync(source, 'utf8')).toBe('immutable source fixture')
  })

  it('returns the parser failure without reporting output or exposing the embedded helper', async () => {
    const source = path.join(directory, 'invalid.pdf')
    const outputJson = path.join(directory, 'structure.json')
    const outputMarkdown = path.join(directory, 'structure.md')
    fs.writeFileSync(source, 'invalid but unchanged')
    processPort.spawn.mockImplementation(() => {
      const child = mediaChild()
      setImmediate(() => {
        child.stderr.end('PdfReadError: invalid PDF')
        child.stdout.end()
        child.emit('close', 1, null)
      })
      return child
    })
    vi.spyOn(process, 'cwd').mockReturnValue(directory)

    const result = await new MediaToolingService().convertDocumentStructure(source, outputJson, outputMarkdown)

    expect(result).toEqual({ ok: false, sourcePath: source, producer: null, toolAvailable: true, message: 'PdfReadError: invalid PDF' })
    expect(fs.existsSync(outputJson)).toBe(false)
    expect(fs.existsSync(outputMarkdown)).toBe(false)
    expect(fs.readFileSync(source, 'utf8')).toBe('invalid but unchanged')
  })

  it('waits for the helper to close after cancellation before returning control', async () => {
    const controller = new AbortController()
    const child = mediaChild()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    processPort.spawn.mockImplementation(() => { started(); return child })
    let settled = false
    const result = new MediaToolingService().convertDocumentStructure(
      path.join(directory, 'source.pdf'), path.join(directory, 'structure.json'), path.join(directory, 'structure.md'), controller.signal,
    ).finally(() => { settled = true })
    await ready
    controller.abort(new Error('owner closed'))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(child.kill).toHaveBeenCalledOnce()
    expect(settled).toBe(false)
    child.emit('close', null, 'SIGTERM')
    await expect(result).rejects.toThrow('owner closed')
  })

  it.skipIf(process.platform !== 'win32')('terminates the owned Windows helper tree before settling cancellation', async () => {
    const controller = new AbortController()
    const child = Object.assign(mediaChild(), { pid: 12_345 })
    let completeTermination!: (error: Error | null) => void
    processPort.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, stdout?: string, stderr?: string) => void) => {
      if (command === 'where' || command === 'which') { callback(null, 'python\n', ''); return }
      expect(path.basename(command).toLowerCase()).toBe('taskkill.exe')
      expect(args).toEqual(['/PID', String(child.pid), '/T', '/F'])
      completeTermination = callback
    })
    let onStart!: () => void
    const started = new Promise<void>(resolve => { onStart = resolve })
    processPort.spawn.mockImplementation(() => { onStart(); return child })
    let settled = false
    const operation = new MediaToolingService().convertDocumentStructure(
      path.join(directory, 'source.pdf'), path.join(directory, 'structure.json'), path.join(directory, 'structure.md'), controller.signal,
    ).finally(() => { settled = true })
    await Promise.race([started, operation])
    controller.abort(new Error('owner closed'))
    child.emit('close', null, 'SIGTERM')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    expect(child.kill).not.toHaveBeenCalled()
    completeTermination(null)
    await expect(operation).rejects.toThrow('owner closed')
  })
})

describe('workbench media protocol', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let runDirectory = ''

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    runDirectory = fs.mkdtempSync(path.join(artifactRoot, 'workbench-media-protocol-test-'))
  })

  afterEach(async () => {
    resetWorkbenchMediaPreviewRegistryForTests()
    const target = path.resolve(runDirectory)
    if (path.dirname(target) !== artifactRoot) throw new Error('Unexpected media-protocol fixture cleanup target')
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    runDirectory = ''
  })

  function createPreview(contents = '0123456789') {
    fs.mkdirSync(runDirectory, { recursive: true })
    const filePath = path.join(runDirectory, 'preview.txt')
    fs.writeFileSync(filePath, contents)
    const descriptor = fs.openSync(filePath, 'r')
    try {
      return {
        filePath,
        url: issueWorkbenchMediaPreviewUrl({ descriptor, absolutePath: filePath }),
      }
    } finally {
      fs.closeSync(descriptor)
    }
  }

  it('allows PDF byte reads only for the configured renderer origin and keeps range and identity checks', async () => {
    const preview = createPreview()
    const handle = createWorkbenchMediaProtocolHandler('http://127.0.0.1:5173')
    const own = await handle(new Request(preview.url, { headers: { origin: 'http://127.0.0.1:5173', range: 'bytes=2-5' } }))
    expect(own.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173')
    expect(own.headers.get('access-control-expose-headers')).toContain('Content-Range')
    await expect(own.text()).resolves.toBe('2345')
    const other = await handle(new Request(preview.url, { headers: { origin: 'https://example.com' } }))
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
    await other.arrayBuffer()
    const packaged = await createWorkbenchMediaProtocolHandler('null')(new Request(preview.url, { headers: { origin: 'null' } }))
    expect(packaged.headers.get('access-control-allow-origin')).toBe('null')
    await packaged.arrayBuffer()
    fs.writeFileSync(preview.filePath, 'changed')
    expect((await handle(new Request(preview.url, { headers: { origin: 'http://127.0.0.1:5173' } }))).status).toBe(404)
  })

  it('supplies a readable PDF filename without exposing cache paths or writing unescaped header values', async () => {
    const filePath = path.join(runDirectory, 'preview.pdf')
    fs.writeFileSync(filePath, '%PDF-1.7\ncontent')
    const descriptor = fs.openSync(filePath, 'r')
    let url: string
    try { url = issueWorkbenchMediaPreviewUrl({ descriptor, absolutePath: filePath, displayName: path.join('private', '报告 终稿.pdf') }) }
    finally { fs.closeSync(descriptor) }
    expect(url).toContain(`/${encodeURIComponent('报告 终稿.pdf')}`)
    const response = await createWorkbenchMediaProtocolHandler()(new Request(url))
    expect(response.headers.get('content-disposition')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('报告 终稿.pdf')}`)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    await expect(response.text()).resolves.toBe('%PDF-1.7\ncontent')
    expect((await createWorkbenchMediaProtocolHandler()(new Request(url.replace(encodeURIComponent('报告 终稿.pdf'), 'another.pdf')))).status).toBe(404)
  })

  it('serves session CAS bytes only to the configured origin, including the packaged file origin', async () => {
    const owner = new AbortController()
    const open = vi.fn(async (variant: 'original' | 'thumbnail') => new Blob(
      [variant === 'original' ? '0123456789' : 'small'], { type: 'image/png' },
    ))
    const input = { owner: owner.signal, sessionId: 'private session', messageId: 'private message', digest: 'digest', isCurrent: () => true, open }
    try {
      const urls = issueSessionImagePreviewUrls(input)
      expect(issueSessionImagePreviewUrls(input)).toEqual(urls)
      expect(issueSessionImagePreviewUrls({ ...input, sessionId: 'different session' }).src).not.toBe(urls.src)
      expect(urls.src).not.toContain('private')
      const renderer = 'http://127.0.0.1:5173'
      const handle = createWorkbenchMediaProtocolHandler(renderer)
      for (const headers of [new Headers(), new Headers({ origin: 'https://foreign.test' }), new Headers({ origin: 'null' })]) {
        expect((await handle(new Request(urls.src, { headers }))).status).toBe(404)
      }
      const withOrigin = { headers: { origin: renderer } }
      expect((await handle(new Request(urls.src + '?path=forbidden', withOrigin))).status).toBe(404)
      expect(open).toHaveBeenCalledTimes(0)
      const full = await handle(new Request(urls.src, { headers: { origin: renderer, range: 'bytes=2-5' } }))
      expect(full.status).toBe(206)
      expect(full.headers.get('content-range')).toBe('bytes 2-5/10')
      expect(full.headers.get('content-type')).toBe('image/png')
      expect(full.headers.get('cache-control')).toContain('immutable')
      expect(full.headers.get('access-control-allow-origin')).toBe(renderer)
      await expect(full.text()).resolves.toBe('2345')

      const invalid = await handle(new Request(urls.src, { headers: { origin: renderer, range: 'bytes=10-20' } }))
      expect(invalid.status).toBe(416)
      const packaged = createWorkbenchMediaProtocolHandler('null', 'file://')
      const head = await packaged(new Request(urls.thumbnailSrc, { method: 'HEAD', headers: { origin: 'file://' } }))
      expect(head.headers.get('access-control-allow-origin')).toBe('file://')
      expect(head.headers.get('content-length')).toBe('5')
      expect(head.body).toBeNull()
      expect(open.mock.calls.map(([variant]) => variant)).toEqual(['original', 'original', 'thumbnail'])

      owner.abort()
      expect((await handle(new Request(urls.src, withOrigin))).status).toBe(404)
      expect((await handle(new Request(urls.thumbnailSrc, withOrigin))).status).toBe(404)
    } finally { owner.abort() }
  })

  it('rechecks ownership after opening an image and keeps capabilities stable throughout a long session', async () => {
    const owner = new AbortController()
    let current = true
    let resolve: (image: Blob) => void = () => {}
    const pending = new Promise<Blob>(done => { resolve = done })
    const open = vi.fn(() => pending)
    const input = { owner: owner.signal, sessionId: 's', messageId: 'm', digest: 'd', isCurrent: () => current, open }
    try {
      const urls = issueSessionImagePreviewUrls(input)
      for (let i = 0; i < 600; i++) issueSessionImagePreviewUrls({ ...input, messageId: String(i) })
      const handle = createWorkbenchMediaProtocolHandler('null')
      const read = () => handle(new Request(urls.src, { headers: { origin: 'null' } }))
      const response = read()
      expect(open).toHaveBeenCalledTimes(1)
      current = false
      resolve(new Blob(['pixels'], { type: 'image/png' }))
      expect((await response).status).toBe(404)
      expect((await read()).status).toBe(404)
      expect(open).toHaveBeenCalledTimes(1)
    } finally { owner.abort() }
  })

  it('streams only a Main-issued opaque preview capability', async () => {
    const preview = createPreview()
    const response = await createWorkbenchMediaProtocolHandler()(new Request(preview.url))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-length')).toBe('10')
    await expect(response.text()).resolves.toBe('0123456789')

    const forged = await createWorkbenchMediaProtocolHandler()(
      new Request('hbs-media://preview/00000000-0000-4000-8000-000000000000'),
    )
    expect(forged.status).toBe(404)
  })

  it('closes the already-opened file on early and in-flight request aborts', async () => {
    const preview = createPreview('a'.repeat(256 * 1024))
    const streams = vi.spyOn(fs, 'createReadStream')
    try {
      for (const alreadyAborted of [false, true]) {
        const controller = new AbortController()
        if (alreadyAborted) controller.abort()
        const response = await createWorkbenchMediaProtocolHandler()(new Request(preview.url, { signal: controller.signal }))
        const stream = streams.mock.results.at(-1)!.value
        const closed = new Promise<void>((resolve) => stream.once('close', resolve))
        controller.abort()
        await expect(response.arrayBuffer()).rejects.toThrow()
        await closed
        expect(stream.closed).toBe(true)
      }
    } finally { streams.mockRestore() }
  })

  it('supports a bounded single byte range and rejects invalid ranges', async () => {
    const preview = createPreview()
    const response = await createWorkbenchMediaProtocolHandler()(new Request(preview.url, {
      headers: { range: 'bytes=2-5' },
    }))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
    await expect(response.text()).resolves.toBe('2345')

    const invalid = await createWorkbenchMediaProtocolHandler()(new Request(preview.url, {
      headers: { range: 'bytes=99-100' },
    }))
    expect(invalid.status).toBe(416)
  })

  it('fails closed after the selected file identity changes', async () => {
    const preview = createPreview()
    fs.rmSync(preview.filePath)
    fs.writeFileSync(preview.filePath, 'replacement')

    const response = await createWorkbenchMediaProtocolHandler()(new Request(preview.url))
    expect(response.status).toBe(404)
  })

  it('bounds hundreds of issued preview tokens while retaining the newest capability', async () => {
    fs.mkdirSync(runDirectory, { recursive: true })
    const filePath = path.join(runDirectory, 'bounded-preview.png')
    fs.writeFileSync(filePath, 'preview')
    const descriptor = fs.openSync(filePath, 'r')
    let urls: string[]
    try {
      urls = Array.from({ length: 600 }, () => (
        issueWorkbenchMediaPreviewUrl({ descriptor, absolutePath: filePath })
      ))
    } finally {
      fs.closeSync(descriptor)
    }

    expect((await createWorkbenchMediaProtocolHandler()(new Request(urls[0]!))).status).toBe(404)
    const newest = await createWorkbenchMediaProtocolHandler()(new Request(urls.at(-1)!))
    expect(newest.status).toBe(200)
    await expect(newest.text()).resolves.toBe('preview')
  })

  it('allows packaged file:// CORS on ordinary workspace preview capabilities while denying foreign origins', async () => {
    const preview = createPreview('pixel-bytes')
    const packaged = createWorkbenchMediaProtocolHandler('null', 'file://')
    const allowed = await packaged(new Request(preview.url, { headers: { origin: 'file://' } }))
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('file://')
    await allowed.arrayBuffer()
    const denied = await packaged(new Request(preview.url, { headers: { origin: 'https://foreign.test' } }))
    expect(denied.status).toBe(200)
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
    await denied.arrayBuffer()
  })
})
