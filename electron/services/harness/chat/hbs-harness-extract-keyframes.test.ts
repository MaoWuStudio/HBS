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
import { retainSessionRecording } from '../../persistence/database/session-file-attachments'
import {
  getMainSessionRuntimeAuthorityGeneration,
  revokeMainSessionRuntimeAuthority,
} from '../../persistence/session-runtime-authority-lifecycle'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import {
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessSessionReadToolBinding,
} from './hbs-harness-workspace-runtime-tools'
import { CORE_TURN_ID, useWorkspaceRuntimeToolsHarness } from './test-support/workspace-runtime-tools-harness'

const hasMediaTools = ['ffmpeg', 'ffprobe'].every(
  (cmd) => spawnSync(cmd, ['-version'], { windowsHide: true }).status === 0,
)

function makeSyntheticVideo(outputPath: string): void {
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=2',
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
        sessionFileReadEnabled: false,
        sessionMediaReadEnabled: false,
        sessionExtractKeyframesEnabled: true,
        providerImageMediaTypes: ['image/png'],
      })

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
