// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const ownedStorage = vi.hoisted(() => ({ root: '' }))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => ownedStorage.root }))
vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('../../extensions/builtin-module-manager', async (original) => ({
  ...await original<typeof import('../../extensions/builtin-module-manager')>(),
  isBuiltinModuleEnabled: () => false,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { closeDatabase, createSessionOnly, initDatabase } from '../../persistence/database/app-database'
import { locateRecordingChanges } from './extract-keyframes'
import { discardUnpublishedChatStoredFile, retainChatStoredBytes } from '../../persistence/chat-stored-file'
import { retainSessionRecording } from '../../persistence/database/session-file-attachments'
import {
  getMainSessionRuntimeAuthorityGeneration,
  revokeMainSessionRuntimeAuthority,
} from '../../persistence/session-runtime-authority-lifecycle'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import {
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessSessionReadToolBinding,
} from './workspace-runtime-tools'
import { CORE_TURN_ID, useWorkspaceRuntimeToolsHarness } from './test-support/workspace-runtime-tools-harness'

const hasMediaTools = ['ffmpeg', 'ffprobe'].every(
  (cmd) => spawnSync(cmd, ['-version'], { windowsHide: true }).status === 0,
)

function makeSyntheticVideo(outputPath: string, rate = 10): void {
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=96x64:rate=${rate}:duration=2`,
    '-c:v', 'mpeg4', outputPath,
  ], { windowsHide: true })
}

describe('extract_keyframes Harness tool executor', () => {
  const harness = useWorkspaceRuntimeToolsHarness({
    afterEach: async () => {
      await closeDatabase()
      vi.mocked(runProgrammaticCode).mockReset()
    },
  })

  const resolverFor = (sessionId: string) => ({
    ...harness.resolverContext(),
    sessionId,
    session: Object.freeze({ ...harness.sessionSnapshot(), id: sessionId }),
  })
  const executionFor = (sessionId: string, args: JsonObject, callId: string) => ({
    ...harness.toolExecutionContext(args, { callId }),
    sessionId,
  })

  it.skipIf(!hasMediaTools)('flags omitted change pairs without reading images into context', async () => {
    ownedStorage.root = path.join(harness.workspaceRoot, 'kf-limited-storage')
    const file = path.join(harness.workspaceRoot, 'many-changes.mp4')
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=20:d=4',
      '-vf', "drawbox=0:0:64:64:white:fill:enable='eq(mod(n,8),4)'", '-c:v', 'mpeg4', file,
    ], { windowsHide: true })
    const signal = new AbortController().signal
    const stored = await retainChatStoredBytes(fs.readFileSync(file), signal, 'video')
    try {
      const result = await locateRecordingChanges(stored, signal)
      expect(result).toMatchObject({ frameCount: 80, limited: true })
      expect(result.pairs.length).toBeGreaterThan(0)
      expect(result.pairs.length).toBeLessThan(20)
    } finally {
      await discardUnpublishedChatStoredFile(stored)
    }
  })

  it.skipIf(!hasMediaTools)('locates small transitions without images and returns their actual adjacent frames on a non-grid seek', async () => {
    ownedStorage.root = path.join(harness.workspaceRoot, 'kf-pair-storage')
    const file = 'changes.mp4'
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=20:d=2',
      '-vf', "drawbox=20:20:22:22:white:fill:enable='between(n,9,26)'", '-c:v', 'mpeg4', path.join(harness.workspaceRoot, file),
    ], { windowsHide: true })
    const { binding } = harness.createBinding(['extract_keyframes'], undefined, { providerImageMediaTypes: ['image/jpeg'] })
    const tool = await harness.resolveTool(binding, 'extract_keyframes')
    const controller = new AbortController()
    const stored = await retainChatStoredBytes(fs.readFileSync(path.join(harness.workspaceRoot, file)), controller.signal, 'video')
    try {
      expect(await locateRecordingChanges(stored, controller.signal)).toEqual({
        pairs: [[0.4, 0.45], [1.3, 1.35]], frameCount: 40, limited: false,
      })
      controller.abort()
      await expect(locateRecordingChanges(stored, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await discardUnpublishedChatStoredFile(stored)
    }
    const args = { path: file, start_sec: 0.371, end_sec: 1.6, max_frames: 4 }
    const locate = await tool.execute(harness.toolExecutionContext({ ...args, times_only: true }))
    expect(locate.status, JSON.stringify(locate.content)).toBe('completed')
    expect(locate.content).toHaveLength(1)
    const receipt = JSON.parse((locate.content[0] as { text: string }).text)
    const frames = [0.4, 0.45, 1.3, 1.35].map((timestampSec, i) => ({ index: i + 1, timestampSec }))
    expect(receipt).toMatchObject({ timesOnly: true, mode: 'scene', frames })
    const result = await tool.execute(harness.toolExecutionContext({ ...args, source_version: receipt.sourceVersion }, { callId: 'pairs' }))
    expect(result.status, JSON.stringify(result.content)).toBe('completed')
    expect(JSON.parse((result.content[0] as { text: string }).text).frames).toMatchObject(frames)
    expect(result.content.filter(p => p.type === 'image')).toHaveLength(4)
  })

  it.skipIf(!hasMediaTools)('keeps the 150ms frame when sampling a 20fps source on its own grid', async () => {
    ownedStorage.root = path.join(harness.workspaceRoot, 'kf-grid-storage')
    makeSyntheticVideo(path.join(harness.workspaceRoot, 'grid.mp4'), 20)
    const { binding } = harness.createBinding(['extract_keyframes'], undefined, { providerImageMediaTypes: ['image/jpeg'] })
    const tool = await harness.resolveTool(binding, 'extract_keyframes')
    const result = await tool.execute(harness.toolExecutionContext({
      path: 'grid.mp4', mode: 'interval', start_sec: 0.5, end_sec: 1.05, interval_sec: 0.05, max_frames: 12,
    }))
    const receipt = JSON.parse((result.content[0] as { text: string }).text)
    expect(receipt.frames.map((frame: { timestampSec: number }) => frame.timestampSec))
      .toEqual([0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1])
  })

  it.skipIf(!hasMediaTools)(
    'extracts timestamped keyframes from a workspace video and cleans up temporary staged copies',
    async () => {
      ownedStorage.root = path.join(harness.workspaceRoot, 'kf-workspace-storage')
      const relPath = 'demo.mp4'
      makeSyntheticVideo(path.join(harness.workspaceRoot, relPath))

      const { binding } = harness.createBinding(['extract_keyframes'], undefined, {
        providerImageMediaTypes: ['image/jpeg', 'image/png'],
      })
      const tool = await harness.resolveTool(binding, 'extract_keyframes')
      const result = await tool.execute(harness.toolExecutionContext({
        path: relPath,
        mode: 'interval',
        interval_sec: 0.7,
        max_frames: 3,
      }))

      expect(result.status, JSON.stringify(result.content)).toBe('completed')
      const images = result.content.filter((part) => part.type === 'image')
      expect(images.length).toBeGreaterThanOrEqual(2)
      expect(images.length).toBeLessThanOrEqual(3)
      const receipt = JSON.parse((result.content[0] as { type: 'text'; text: string }).text) as {
        path: string
        sourceVersion: string
        frameCount: number
        frames: Array<{ index: number; timestampSec: number; mediaType: string; width: number; height: number }>
      }
      expect(receipt.path).toBe(relPath)
      expect(receipt.sourceVersion).toMatch(/^sha256:[a-f0-9]{64}$/u)
      expect(receipt.frameCount).toBe(images.length)
      expect(receipt.frames[0]).toMatchObject({ index: 1, mediaType: 'image/jpeg', width: 96, height: 64 })
      // 10 fps source: retain the actual 0.4/0.5 second frames, not the requested grid.
      const range = { path: relPath, mode: 'interval', start_sec: 0.35, end_sec: 0.6, interval_sec: 0.05, source_version: receipt.sourceVersion }
      const window = await tool.execute(harness.toolExecutionContext(range, { callId: 'window' }))
      expect(window.status, JSON.stringify(window.content)).toBe('completed')
      expect(JSON.parse((window.content[0] as { text: string }).text).frames).toMatchObject([
        { timestampSec: 0.4 }, { timestampSec: 0.5 },
      ])
      const stale = await tool.execute(harness.toolExecutionContext({ ...range, source_version: 'stale' }, { callId: 'stale' }))
      expect(stale.status).toBe('failed')
      expect(stale.content).toMatchObject([{ text: expect.stringContaining('changed') }])
      expect(fs.readdirSync(path.join(ownedStorage.root, 'chat-original-files'))).toEqual([])
    },
  )

  it.skipIf(!hasMediaTools)(
    'extracts same-turn session recordings via hongbaoshu://attachment/<id> inside run_code, enforces cross-session isolation, and rejects revoked authority',
    async () => {
      const dbRoot = path.join(harness.workspaceRoot, 'kf-session-db')
      ownedStorage.root = dbRoot
      fs.mkdirSync(dbRoot, { recursive: true })
      initDatabase()
      try {
      const now = Date.now()
      const sessionA = 'session-kf-a'
      const sessionB = 'session-kf-b'
      createSessionOnly({ id: sessionA, title: 'Session A', createdAt: now, updatedAt: now })
      createSessionOnly({ id: sessionB, title: 'Session B', createdAt: now, updatedAt: now })
      const videoPath = path.join(harness.workspaceRoot, 'clip.mp4')
      makeSyntheticVideo(videoPath)
      const recording = await retainSessionRecording(
        sessionA,
        fs.readFileSync(videoPath),
        new AbortController().signal,
        'mp4',
      )

      const generationA = getMainSessionRuntimeAuthorityGeneration(sessionA)
      const sessionBindingA = createHbsHarnessSessionReadToolBinding({
        sessionId: sessionA,
        turnId: CORE_TURN_ID,
        runtimeAuthorityGeneration: generationA,
        sessionFileReadEnabled: true,
        sessionMediaReadEnabled: false,
        sessionExtractKeyframesEnabled: true,
        providerImageMediaTypes: ['image/png'],
      })

      const reader = (await sessionBindingA.resolveTools(resolverFor(sessionA))).find(tool => tool.name === 'read')!
      const source = { path: recording.attachmentUri }
      for (const format of ['metadata', 'media']) {
        const result = await reader.execute(executionFor(sessionA, { ...source, format }, 'video-' + format))
        expect(result.status).toBe(format === 'metadata' ? 'completed' : 'failed')
        expect(result.content).toMatchObject([{ text: expect.stringContaining('extract_keyframes') }])
        expect(JSON.stringify(result.content)).not.toContain('media_read')
      }

      vi.mocked(runProgrammaticCode).mockImplementationOnce(async ({ executeTool, signal }) => {
        const res = await executeTool('extract_keyframes', {
          path: recording.attachmentUri,
          mode: 'scene',
          max_frames: 4,
        }, signal, 'hbs')
        return { status: 'completed', value: res, logs: [], pendingCalls: 0 }
      })

      const programmatic = createHbsHarnessProgrammaticToolBinding(sessionBindingA, true)
      let secondRequest: HarnessModelRequest | undefined
      let sampleCount = 0
      const core = createHarnessCore({
        resolveTools: programmatic.resolveTools,
        model: {
          async *stream(request) {
            sampleCount += 1
            if (sampleCount === 1) {
              const args: JsonObject = { code: 'return await tools.hbs.extract_keyframes({ path: uri })' }
              yield {
                type: 'tool_call',
                call: {
                  id: 'call-kf-script',
                  name: 'run_tool_script',
                  arguments: args,
                  argumentsJson: JSON.stringify(args),
                },
              }
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            secondRequest = request
            yield { type: 'text_delta', delta: 'Observed keyframes.' }
            yield { type: 'done' }
          },
        },
      })
      let terminal = ''
      let completedMetadata: Readonly<Record<string, unknown>> | undefined
      for await (const event of core.runTurn({
        sessionId: sessionA,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Inspect recorded clip keyframes.' }],
      })) {
        if (event.type === 'tool_result' && event.call.name === 'run_tool_script') completedMetadata = event.result.metadata
        terminal = event.type
      }
      expect(terminal).toBe('turn_completed')
      expect(completedMetadata).toMatchObject({ protectedImage: true })
      const toolResultMessage = secondRequest?.messages.find((message) => message.role === 'tool')
      expect(toolResultMessage?.toolResult?.status).toBe('completed')
      const forwardedImages = toolResultMessage?.content.filter((part) => part.type === 'image') ?? []
      expect(forwardedImages.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(toolResultMessage?.content[0])).toContain(recording.sha256)

      // Cross-session isolation: session B cannot read session A's recording attachment.
      const sessionBindingB = createHbsHarnessSessionReadToolBinding({
        sessionId: sessionB,
        turnId: CORE_TURN_ID,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionB),
        sessionFileReadEnabled: false,
        sessionMediaReadEnabled: false,
        sessionExtractKeyframesEnabled: true,
        providerImageMediaTypes: ['image/png'],
      })
      const toolB = (await sessionBindingB.resolveTools(resolverFor(sessionB)))
        .find((tool) => tool.name === 'extract_keyframes')!
      const foreign = await toolB.execute(executionFor(
        sessionB,
        { path: recording.attachmentUri },
        'call-kf-foreign',
      ))
      expect(foreign.status).toBe('failed')

      // Authority revocation guard.
      const toolA = (await sessionBindingA.resolveTools(resolverFor(sessionA)))
        .find((tool) => tool.name === 'extract_keyframes')!
      revokeMainSessionRuntimeAuthority(sessionA, 'context_reset')
      const revoked = await toolA.execute(executionFor(
        sessionA,
        { path: recording.attachmentUri },
        'call-kf-revoked',
      ))
      expect(revoked.status).toBe('failed')
      } finally {
        await closeDatabase()
      }
    },
  )
})
