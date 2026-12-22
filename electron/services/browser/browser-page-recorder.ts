// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { BrowserWindow, type WebContents } from 'electron'
import type { BrowserAutomationSignal } from '@shared/browser/browserControlPlugin'
import type { BrowserRecordingResult, BrowserWorkbenchActionRequest, BrowserWorkbenchBounds } from '@shared/browser/browserWorkbench'
import { mediaCapturePreferences } from '@shared/settings/mediaCapture'
import { loadConfig } from '../config/config-store'
import { retainSessionRecording } from '../persistence/database/session-file-attachments'
import captureScript from './browser-recording-stream.js?raw'
import { finalizeWebm } from './browser-recording-webm'

const qualities = {
  low: { maxEdge: 720, fps: 5 },
  medium: { maxEdge: 1280, fps: 10 },
  high: { maxEdge: 1920, fps: 20 },
}

type Completed = Extract<BrowserRecordingResult, { status: 'completed' }>
interface Capture {
  settled?: boolean
  cancel(): void
  checkpoint?: (nextMaxDurationMs?: number) => Promise<Completed>
  finish?: (auto: boolean) => Promise<Completed>
}
const captures = new WeakMap<WebContents, Capture>()

export function cancelBrowserRecording(page: WebContents) {
  captures.get(page)?.cancel()
}

function readStats(input: unknown) {
  if (!input || typeof input !== 'object') throw new Error('browser_recording_invalid')
  const { size, width, height, durationMs, audioCapture } = input as Record<string, unknown>
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0
    || typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0
    || typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0
    || (audioCapture !== 'captured' && audioCapture !== 'disabled' && audioCapture !== 'silent_stripped' && audioCapture !== 'unavailable')) {
    throw new Error('browser_recording_invalid')
  }
  return { size, width, height, durationMs, audioCapture } as const
}

export async function finishSandboxCapture(
  host: WebContents,
  signal: AbortSignal,
  audio: boolean,
  fn: 'finishCapture' | 'checkpointCapture' = 'finishCapture',
) {
  const stats = readStats(await host.executeJavaScript(fn + '()'))
  const buffer = Buffer.allocUnsafe(stats.size)
  for (let offset = 0; offset < stats.size;) {
    signal.throwIfAborted()
    const bytes: unknown = await host.executeJavaScript('readChunk(' + offset + ')')
    if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength || offset + bytes.byteLength > stats.size) throw new Error('browser_recording_chunk_invalid')
    buffer.set(new Uint8Array(bytes), offset)
    offset += bytes.byteLength
  }
  const audioCapture = audio && stats.audioCapture === 'disabled' ? 'unavailable' : stats.audioCapture
  return { stats, audioCapture, bytes: finalizeWebm(buffer, stats.durationMs, audioCapture === 'silent_stripped') }
}

/** Only the Host-created page in this private partition can ask for this single WebFrameMain.
 * Chromium's local echo flag suppresses playback downstream of the captured digital stream. */
export async function recordBrowserPage(
  page: WebContents, sessionId: string, request: BrowserWorkbenchActionRequest,
  signal: AbortSignal, turn: BrowserAutomationSignal | undefined,
  prepare: () => Promise<{ viewport: { width: number; height: number }; rect: BrowserWorkbenchBounds; release(): void }>,
): Promise<BrowserRecordingResult> {
  const previous = captures.get(page)
  if (request.action === 'record_stop') {
    if (!previous?.finish) throw new Error('browser_recording_not_started')
    signal.addEventListener('abort', previous.cancel, { once: true })
    try { return await previous.finish(false) }
    finally {
      signal.removeEventListener('abort', previous.cancel)
      if (captures.get(page) === previous) captures.delete(page)
    }
  }
  if (request.action === 'record_checkpoint') {
    if (!previous?.checkpoint) throw new Error('browser_recording_not_started')
    signal.addEventListener('abort', previous.cancel, { once: true })
    try { return await previous.checkpoint(request.maxDurationMs) }
    finally {
      signal.removeEventListener('abort', previous.cancel)
      if (previous.settled && captures.get(page) === previous) captures.delete(page)
    }
  }
  if (previous && !previous.settled) throw new Error('browser_recording_already_started')
  signal.throwIfAborted()
  turn?.throwIfAborted()
  const preferences = mediaCapturePreferences(loadConfig(['mediaCapture']).mediaCapture)
  const audio = request.audio ? request.audio === 'tab' : preferences.defaultAudioScope !== 'none'
  const mute = request.muteOutput ?? preferences.muteBrowserOutputWhileRecording
  const clip = request.action === 'record_clip'
  const duration = clip ? request.durationMs ?? 5000 : request.maxDurationMs ?? 30000
  const quality = qualities[request.quality ?? 'medium']
  const abort = new AbortController()
  const receiver = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true,
    webPreferences: { partition: 'capture-' + randomUUID(), sandbox: true, nodeIntegration: false,
      contextIsolation: true, backgroundThrottling: false },
  })
  const host = receiver.webContents
  const partition = host.session
  const beforeMute = page.isAudioMuted()
  let forcedMute = false
  const suppressWithoutTap = () => {
    if (mute && !beforeMute && !page.isDestroyed()) { page.setAudioMuted(true); forcedMute = true }
  }
  let disposed = false
  let release: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let result: Promise<Completed> | undefined
  let rejectClip: ((error: Error) => void) | undefined
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearTimeout(timer)
    partition.setDisplayMediaRequestHandler(null)
    partition.protocol.unhandle('https')
    if (!receiver.isDestroyed()) receiver.destroy()
    if (forcedMute && !page.isDestroyed()) page.setAudioMuted(beforeMute)
    release?.()
    release = undefined
  }
  const detach = () => {
    page.removeListener('destroyed', cancel)
    page.removeListener('render-process-gone', cancel)
    page.removeListener('did-start-navigation', navigate)
    signal.removeEventListener('abort', cancel)
    turn?.removeEventListener('abort', cancel)
  }
  function cancel() {
    if (captures.get(page) !== capture) return
    captures.delete(page)
    abort.abort()
    detach()
    dispose()
    rejectClip?.(new Error('browser_recording_cancelled'))
  }
  function navigate(details: Electron.WebContentsDidStartNavigationEventParams) {
    if (details.isMainFrame && !details.isSameDocument) cancel()
  }
  const capture: Capture = { cancel }
  captures.set(page, capture)
  page.once('destroyed', cancel)
  page.once('render-process-gone', cancel)
  page.on('did-start-navigation', navigate)
  signal.addEventListener('abort', cancel, { once: true })
  turn?.addEventListener('abort', cancel, { once: true })
  try {
    const surface = await prepare()
    if (abort.signal.aborted) { surface.release(); abort.signal.throwIfAborted() }
    release = surface.release
    const frame = page.mainFrame
    partition.protocol.handle('https', () => new Response('<!doctype html><title>HBS</title>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src blob:; media-src blob:" },
    }))
    await receiver.loadURL('https://capture.invalid/')
    const start = async (includeAudio: boolean) => {
      abort.signal.throwIfAborted()
      if (!includeAudio) suppressWithoutTap()
      partition.setDisplayMediaRequestHandler((req, respond) => {
        if (abort.signal.aborted || host.isDestroyed() || page.isDestroyed() || req.frame !== host.mainFrame || !req.videoRequested || frame !== page.mainFrame) return respond(null)
        respond({ video: frame, ...(includeAudio && req.audioRequested ? { audio: frame, enableLocalEcho: !mute } : {}) })
      })
      const options = { viewport: surface.viewport, rect: surface.rect, ...quality, audio: includeAudio }
      const tapped: unknown = await host.executeJavaScript(captureScript + '\nstartCapture(' + JSON.stringify(options) + ')', true)
      if (typeof tapped !== 'boolean') throw new Error('browser_recording_stream_invalid')
      if (includeAudio && !tapped) suppressWithoutTap()
    }
    try { await start(audio) } catch (error) {
      abort.signal.throwIfAborted()
      if (!audio) throw error
      await receiver.loadURL('https://capture.invalid/')
      await start(false)
    }
    partition.setDisplayMediaRequestHandler(null)
    abort.signal.throwIfAborted()
    let opChain: Promise<unknown> = Promise.resolve()
    const runExclusive = <T>(work: () => Promise<T>): Promise<T> => {
      const next = opChain.then(work, work)
      opChain = next.then(() => undefined, () => undefined)
      return next
    }
    let segmentIndex = 0
    let currentDuration = duration
    let timerGen = 0
    const armTimer = (ms: number) => {
      clearTimeout(timer)
      const gen = ++timerGen
      timer = setTimeout(() => {
        if (timerGen === gen) void finish(true).catch(() => { /* record_stop retrieves the same result or error */ })
      }, ms)
    }
    const save = async (auto: boolean): Promise<Completed> => {
      ++timerGen
      clearTimeout(timer)
      try {
        const { stats, bytes, audioCapture } = await finishSandboxCapture(host, abort.signal, audio, 'finishCapture')
        dispose()
        const file = await retainSessionRecording(sessionId, bytes, abort.signal)
        return { status: 'completed', recordingActive: false, segmentIndex: ++segmentIndex, ...file, durationMs: stats.durationMs, width: stats.width, height: stats.height,
          fps: quality.fps, hasAudio: audioCapture === 'captured', audioCapture, ...(auto ? { autoFinalized: true } : {}) }
      } finally { dispose(); detach(); capture.settled = true }
    }
    const finish = (auto: boolean) => result ??= runExclusive(() => save(auto))
    const checkpoint = (nextMaxDurationMs?: number) => runExclusive(async (): Promise<Completed> => {
      if (result) return await result
      ++timerGen
      clearTimeout(timer)
      if (nextMaxDurationMs !== undefined) currentDuration = nextMaxDurationMs
      const { stats, bytes, audioCapture } = await finishSandboxCapture(host, abort.signal, audio, 'checkpointCapture')
      const file = await retainSessionRecording(sessionId, bytes, abort.signal)
      if (!disposed) armTimer(currentDuration)
      return { status: 'completed', recordingActive: true, segmentIndex: ++segmentIndex, ...file, durationMs: stats.durationMs, width: stats.width, height: stats.height,
        fps: quality.fps, hasAudio: audioCapture === 'captured', audioCapture }
    })
    capture.finish = finish
    capture.checkpoint = checkpoint
    if (clip) {
      return await new Promise<Completed>((resolve, reject) => {
        rejectClip = reject
        timer = setTimeout(() => { void finish(false).then(resolve, reject) }, duration)
      }).finally(() => { if (captures.get(page) === capture) captures.delete(page) })
    }
    signal.removeEventListener('abort', cancel)
    armTimer(currentDuration)
    return { status: 'recording', maxDurationMs: currentDuration }
  } catch (error) {
    cancel()
    throw error
  }
}
