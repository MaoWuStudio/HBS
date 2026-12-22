// SPDX-License-Identifier: MPL-2.0
import type { HarnessSessionSnapshot, HarnessTool } from '@hongbaoshu/harness-core'
import { createHbsHarnessProgrammaticTools } from '../harness/chat/hbs-harness-programmatic-tools'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, readFileSync } from 'node:fs'
import { BrowserWindow, dialog } from 'electron'
import { updateConfig } from '../config/config-store'
import { CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL } from '@shared/workspace/chatStoredAttachmentPreview'
import { registerChatStoredAttachmentPreviewHandlers } from '../../ipc/chat/composer/chat-stored-attachment-preview-handler'
import { openIssuedWorkbenchMediaPreview } from '../workspace/media/workbench-media-preview-registry'
import type { BrowserWorkbenchActionRequest } from '@shared/browser/browserWorkbench'
import { createSession, closeDatabase } from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../persistence/database/hbs-harness-core-session-profile'
import { hasSessionAttachments, readSessionAttachments, readSessionFileAttachment } from '../persistence/database/session-file-attachments'
import { openChatStoredFile } from '../persistence/chat-stored-file'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { decodeLocalMedia, probeMediaReadSource } from '../workspace/media/media-read-source'
import { prepareAstraToolSource } from '../workspace/media/astra-local-source'
import { createHbsHarnessSessionReadToolBinding } from '../harness/chat/hbs-harness-workspace-runtime-tools'
import type { BrowserWorkbenchService } from './browser-workbench-service'

export async function verifyBrowserRecording(browser: BrowserWorkbenchService, url: string, stage: (label: string) => void,
  browserTool: HarnessTool, session: HarnessSessionSnapshot) {
  const sessionId = session.id
  createSession({ id: sessionId, title: 'Clips', createdAt: 1, updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  const tab = await browser.createSessionTab({ sessionId, url, workspaceId: '' })
  const tabId = tab.id
  const signal = new AbortController().signal
  const locator = { role: 'button', name: 'Tone' }
  const act = async (input: BrowserWorkbenchActionRequest) => {
    stage(input.action)
    const result = await browser.performAction({ ...input, tabId }, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.recording
  }
  const read = async (path: string) => {
    const turnId = randomUUID()
    const tools = await createHbsHarnessSessionReadToolBinding({
      sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
      providerMediaReadRoute: 'openai', sessionFileReadEnabled: false, sessionMediaReadEnabled: true,
    }).resolveTools({ sessionId, turnId, signal,
      session: { schemaVersion: 1, id: sessionId, revision: 1, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
        turns: [{ id: turnId, status: 'running', startedAt: 1, inputMessageId: 'user', outputMessageIds: [], runtimeId: 'runtime' }] },
    })
    const result = await tools[0]!.execute({ sessionId, turnId, signal, callId: randomUUID(), modelTurn: 1, arguments: { path } })
    assert.equal(result.status, 'completed', JSON.stringify(result.content))
    const file = result.content.find(part => part.type === 'file')
    assert.ok(file && file.type === 'file')
    return file
  }
  try {
    assert.equal(hasSessionAttachments(sessionId), false)
    const start = await act({ action: 'record_start', locator, muteOutput: true })
    assert.deepEqual(start, { status: 'recording', maxDurationMs: 30000 })
    const duplicate = await browser.performAction({ action: 'record_start', tabId })
    assert.equal(duplicate.ok, false)
    await act({ action: 'click', locator })
    await delay(1050)
    const clip = await act({ action: 'record_checkpoint', maxDurationMs: 25000 })
    assert.ok(clip?.status === 'completed')
    assert.equal(clip.recordingActive, true)
    assert.equal(clip.segmentIndex, 1)
    stage(JSON.stringify(clip))
    assert.equal(clip.audioCapture, 'captured')
    assert.equal(clip.hasAudio, true)
    assert.equal(clip.fps, 10)
    await act({ action: 'click', locator })
    await delay(1050)
    const second = await act({ action: 'record_stop' })
    assert.ok(second?.status === 'completed')
    assert.equal(second.recordingActive, false)
    assert.equal(second.segmentIndex, 2)
    assert.notEqual(second.attachmentId, clip.attachmentId)
    assert.equal(second.audioCapture, 'captured')
    assert.equal(second.hasAudio, true)
    assert.equal(hasSessionAttachments(sessionId), true)
    assert.ok(readSessionAttachments(sessionId).some(item => item.attachmentId === clip.attachmentId))
    assert.ok(readSessionAttachments(sessionId).some(item => item.attachmentId === second.attachmentId))
    assert.throws(() => readSessionFileAttachment('other-session', clip.attachmentUri))
    const file = await read(clip.attachmentUri)
    assert.ok(file.source.type === 'url')
    assert.equal(file.source.sha256, clip.sha256)
    const stored = readSessionFileAttachment(sessionId, { messageId: clip.attachmentId, attachmentIndex: 0 }).storedFile!
    const original = await openChatStoredFile(stored)
    try {
      const probe = await probeMediaReadSource(original.absolutePath, signal)
      assert.equal(probe.video.width, clip.width)
      assert.equal(probe.video.height, clip.height)
      assert.ok(Math.abs(clip.width / clip.height - 16 / 9) < 0.02)
      assert.ok(probe.duration >= 1 && Math.abs(probe.duration - clip.durationMs / 1000) < 0.15)
      const frames = await decodeLocalMedia('ffmpeg', ['-i', original.absolutePath, '-map', '0:v', '-vf', 'scale=1:1',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], signal)
      const reds = frames.filter((_, index) => index % 3 === 0)
      assert.ok(reds.length >= 5 && Math.max(...reds) - Math.min(...reds) > 40, 'DOM animation must be visible in the encoded crop')
      const samples = await decodeLocalMedia('ffmpeg', ['-i', original.absolutePath, '-map', '0:a', '-f', 's16le', 'pipe:1'], signal)
      let peak = 0
      for (let i = 0; i < samples.length; i += 2) peak = Math.max(peak, Math.abs(samples.readInt16LE(i)))
      assert.ok(peak > 1000, 'Decoded peak: ' + peak)
    } finally { await original.handle.close() }
    await act({ action: 'record_start', maxDurationMs: 1000, quality: 'low' })
    await delay(1250)
    const silent = await act({ action: 'record_stop' })
    assert.ok(silent?.status === 'completed')
    stage(JSON.stringify(silent))
    assert.equal(silent.autoFinalized, true)
    assert.equal(silent.audioCapture, 'silent_stripped')
    assert.equal(silent.hasAudio, false)
    assert.ok(Math.max(silent.width, silent.height) <= 720)
    const source = await openChatStoredFile(readSessionFileAttachment(sessionId, silent.attachmentUri).storedFile!)
    try { assert.equal((await probeMediaReadSource(source.absolutePath, signal)).hasAudio, false) }
    finally { await source.handle.close() }
    updateConfig({ mediaCapture: { defaultAudioScope: 'none', muteBrowserOutputWhileRecording: true } })
    const fixed = await act({ action: 'record_clip', locator, quality: 'high', durationMs: 1000 })
    assert.ok(fixed?.status === 'completed' && fixed.audioCapture === 'disabled' && fixed.fps === 20)
    updateConfig({ mediaCapture: { defaultAudioScope: 'system_exclude_hbs', muteBrowserOutputWhileRecording: true } })
    stage('run_code')
    const turnId = session.turns[0]!.id
    const readers = await createHbsHarnessSessionReadToolBinding({
      sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
      providerMediaReadRoute: 'openai', sessionFileReadEnabled: false, sessionMediaReadEnabled: true,
    }).resolveTools({ sessionId, turnId, session, signal })
    const leaves = [browserTool, ...readers]
    const program = createHbsHarnessProgrammaticTools(leaves).find(tool => tool.name === 'run_tool_script')!
    const code = `
      const tabId = ${JSON.stringify(tabId)}
      const locator = { role: 'button', name: 'Tone' }
      await tools.hbs.browser({ action: 'record_start', tabId, locator })
      await tools.hbs.browser({ action: 'click', tabId, locator })
      await tools.hbs.browser({ action: 'wait', tabId, waitMs: 1000 })
      const clip = (await tools.hbs.browser({ action: 'record_stop', tabId })).data
      return (await tools.hbs.media_read({ path: clip.attachmentUri })).data
    `
    const context = { sessionId, turnId, signal, modelTurn: 1 }
    const executed = await program.execute({ ...context, callId: randomUUID(), arguments: { code },
      invokeTool: async (call, childSignal) => leaves.find(tool => tool.name === call.name)!.execute({
        ...context, signal: childSignal ?? signal, callId: call.id, arguments: call.arguments ?? {},
      }),
    })
    assert.equal(executed.status, 'completed', JSON.stringify(executed.content))
    assert.ok(executed.content.some(part => part.type === 'file' && part.source.mediaType === 'video/webm'))
    stage('cancel')
    const count = readSessionAttachments(sessionId).length
    const cancelled = new AbortController()
    assert.ok((await browser.performAction({ action: 'record_start', tabId, audio: 'none' }, cancelled.signal)).ok)
    cancelled.abort()
    assert.equal((await browser.performAction({ action: 'record_stop', tabId })).ok, false)
    assert.equal(readSessionAttachments(sessionId).length, count)
    await act({ action: 'record_start', audio: 'none' })
    stage('navigation')
    await browser.open({ tabId, url: url + '?new-document' })
    assert.equal((await browser.performAction({ action: 'record_stop', tabId })).ok, false)
    assert.equal(readSessionAttachments(sessionId).length, count)
    await closeDatabase()
    assert.deepEqual(await read(clip.attachmentUri), file)
    stage('delivery-preview')
    let preview: ((payload: unknown) => unknown) | undefined
    registerChatStoredAttachmentPreviewHandlers({
      handle(channel, handler) {
        if (channel === CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL) preview = payload => handler({} as Electron.IpcMainInvokeEvent, payload)
      },
      window: () => null, assertCurrent: () => {},
    })
    const sourceId = { sessionId, messageId: clip.attachmentId, attachmentIndex: 0 }
    const loaded = await preview!(sourceId)
    assert.ok(loaded && typeof loaded === 'object' && 'revision' in loaded && 'url' in loaded && typeof loaded.url === 'string')
    assert.equal(loaded.revision, clip.sha256)
    const opened = await openIssuedWorkbenchMediaPreview(loaded.url)
    assert.ok(opened)
    try {
      assert.equal(opened.mimeType, 'video/webm')
      const bytes = readFileSync(opened.descriptor)
      assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), clip.sha256)
      const player = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } })
      try {
        await player.loadURL('about:blank')
        const duration: unknown = await player.webContents.executeJavaScript(`new Promise((resolve, reject) => {
          const media = document.createElement('video')
          media.muted = true
          media.onerror = () => reject(new Error('recording_decode_failed'))
          media.onloadedmetadata = () => { media.currentTime = 0.5 }
          media.onseeked = () => resolve(media.duration)
          media.src = "data:video/webm;base64,${bytes.toString('base64')}"
        })`)
        assert.ok(typeof duration === 'number' && Math.abs(duration - clip.durationMs / 1000) < 0.15)
      } finally { player.destroy() }
    } finally { closeSync(opened.descriptor) }
    await assert.rejects(Promise.resolve().then(() => preview!({ ...sourceId, sessionId: 'another-session' })))
    assert.equal((await prepareAstraToolSource(file, signal)).kind, 'video')
    await assert.rejects(prepareAstraToolSource({ ...file, source: { ...file.source, sha256: 'sha256:' + '0'.repeat(64) } }, signal))
  } finally { browser.closeTab(tabId); await closeDatabase() }
}

export async function verifyWindowRecording(win: BrowserWindow, stage: (s: string) => void) {
  const { ComputerUseService } = await import('../computer-use/computer-use-service')
  const service = new ComputerUseService({ pathOptions: { isPackaged: false, moduleDir: process.argv[3] } })
  const sessionId = 'window-test'
  const identity = { sessionId, rootSessionId: sessionId, callId: 'local', turnId: 'turn', actor: 'main-agent' as const, label: 'test' }
  createSession({ id: sessionId, title: 'Fixture', createdAt: 1, updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  const window_id = 'hwnd:0x' + win.getNativeWindowHandle().readBigUInt64LE().toString(16)
  const inspect = (args: Record<string, unknown>) => service.executeTool({ toolName: 'inspect_visual', args, identity, approvedHostWindowId: window_id })
  try {
    // On the hosted runner keep the test HWND on its virtual desktop. Some
    // Windows builds reject off-screen tool windows in CreateForWindow.
    // On interactive developer machines keep the fixture out of view.
    if (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted') {
      win.setPosition(0, 0)
    } else {
      win.setSkipTaskbar(true)
      win.setPosition(-30000, -30000)
    }
    win.showInactive()
    await win.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => resolve(true)))")
    stage('WGC start')
    const first = await inspect({ action: 'record_start', window_id, quality: 'low', maxDurationMs: 1000, audio: 'process' })
    assert.ok(first.ok, JSON.stringify(first.data))
    await delay(1350)
    stage('WGC automatic finalization')
    const clip = await inspect({ action: 'record_stop', window_id })
    assert.ok(clip.ok, JSON.stringify(clip.data))
    assert.equal(clip.data.autoFinalized, true)
    assert.equal(clip.data.audioCapture, 'disabled')
    assert.equal(clip.data.mimeType, 'video/mp4')
    assert.ok(typeof clip.data.attachmentUri === 'string')
    const file = readSessionFileAttachment(sessionId, clip.data.attachmentUri)
    assert.equal(file.storedFile?.sha256, clip.data.sha256)
  } finally { win.hide(); await service.shutdown(); await closeDatabase() }
}

export async function verifyCamera(stage: (s: string) => void) {
  const { ComputerUseService } = await import('../computer-use/computer-use-service')
  const service = new ComputerUseService()
  const sessionId = 'camera-test'
  const identity = { sessionId, rootSessionId: sessionId, callId: 'cam', turnId: 'turn', actor: 'main-agent' as const, label: 'test' }
  createSession({ id: sessionId, title: 'Camera', createdAt: 1, updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  const inspect = (args: Record<string, unknown>) => service.executeTool({ toolName: 'inspect_visual', args, identity })
  const original = dialog.showMessageBox
  let prompts = 0
  try {
    stage('enumeration')
    const listed = await inspect({ camera: 'list' })
    assert.ok(Array.isArray(listed.data.devices) && listed.data.devices.length > 0, JSON.stringify(listed.data))
    const device = listed.data.devices[0]
    assert.ok(device.name && device.deviceId)
    dialog.showMessageBox = (async (options: Electron.MessageBoxOptions) => {
      assert.ok(options.message.includes(device.name))
      return { response: ++prompts === 1 ? 0 : 1, checkboxChecked: false }
    }) as typeof original
    stage('camera permission')
    const camera = device.deviceId
    const denied = await inspect({ camera, action: 'record_start' })
    assert.equal(denied.errorCode, 'camera_permission_denied')
    assert.equal(service.getState().cameras?.length, 0)
    const started = await inspect({ camera, action: 'record_start', quality: 'low' })
    assert.ok(started.ok, JSON.stringify(started.data))
    assert.equal(started.data.maxDurationMs, 30000)
    assert.equal(service.getState().cameras?.[0]?.active, device.name)
    await delay(1100)
    stage('camera stop')
    const stop = await inspect({ action: 'record_stop' })
    assert.ok(stop.ok && stop.data.attachmentUri && stop.data.hasAudio === false, JSON.stringify(stop.data))
    assert.equal(service.getState().cameras?.[0]?.active, undefined)
    await inspect({ camera, action: 'record_start' })
    assert.equal(prompts, 2)
    await service.revokeCamera(sessionId)
    assert.equal(service.getState().cameras?.length, 0)
    assert.equal((await inspect({ action: 'record_stop' })).ok, false)
    assert.equal(readSessionAttachments(sessionId).length, 1)
  } finally { dialog.showMessageBox = original; await service.shutdown(); await closeDatabase() }
}
