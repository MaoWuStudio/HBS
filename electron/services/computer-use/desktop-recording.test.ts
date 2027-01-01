// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../host/platform-composition', async (original) => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))

import * as appStoragePaths from '../persistence/app-storage-paths'
import * as sessionFileAttachments from '../persistence/database/session-file-attachments'
import * as configStore from '../config/config-store'
import { computerUseActionEvidence } from './computer-use-action-approval'
import { ComputerUseService } from './computer-use-service'
import { DesktopRecording } from './desktop-recording'
import { jsonSidecarResult, makeIdentity, makeSidecarClient, trackDesktopServices } from './test-support/desktop'

describe('Desktop recording ownership, handoff and checkpoints', () => {
  const services = trackDesktopServices()

  it('keeps legacy crop default and rejects invalid recording scopes and timing before native dispatch', async () => {
    const callTool = vi.fn(async () => jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('record')
    const inspect = (args: Record<string, unknown>) => service.executeTool({ toolName: 'inspect_visual', identity, args })
    expect(computerUseActionEvidence('inspect_visual', { action: 'record_clip', audio: 'system_exclude_hbs' }, null)).toMatchObject({
      kind: 'high_risk', riskReason: 'record_system_audio',
    })
    await inspect({ snapshot_id: 's1', target_ref: '@s1:1', _recording: { directory: 'untrusted' } })
    expect(callTool).toHaveBeenCalledWith('inspect_visual', expect.not.objectContaining({ _recording: expect.anything() }), expect.anything())
    for (const args of [{ action: 'record_clip', durationMs: 999 }, { action: 'record_clip', durationMs: 60001 },
      { action: 'record_start', maxDurationMs: 120001 }, { action: 'record_start', audio: 'mic' },
      { action: 'record_start', camera: 'usb', audio: 'process' }, { action: 'record_stop', durationMs: 1000 },
      { action: 'record_checkpoint', durationMs: 1000 }, { action: 'record_checkpoint', maxDurationMs: 999 },
      { action: 'record_checkpoint', region: [0, 0, 500, 500] }, { action: 'record_checkpoint', camera: 'usb' }]) {
      await expect(inspect(args)).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    }
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('allows only the owning Linux camera turn to checkpoint or finish without specifying the camera again', async () => {
    const { SessionCamera } = await import('./session-camera')
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const segment = { status: 'completed', source: 'camera', hasAudio: false }
    const checkpoint = vi.fn(async () => ({ ...segment, recordingActive: true }))
    const stop = vi.fn(async () => ({ ...segment, recordingActive: false }))
    const start = vi.spyOn(SessionCamera.prototype, 'start').mockResolvedValue(
      { checkpoint, stop } as unknown as Awaited<ReturnType<typeof SessionCamera.prototype.start>>)
    const sidecar = vi.fn()
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(sidecar) })
    services.push(service)
    const identity = makeIdentity('camera-turn')
    const inspect = (args: Record<string, unknown>, turnId = identity.turnId) => service.executeTool({
      toolName: 'inspect_visual', identity: { ...identity, turnId }, args,
    })
    try {
      expect(await inspect({ action: 'record_start', window_id: 'window' })).toMatchObject({ errorCode: 'desktop_recording_unavailable' })
      expect((await inspect({ action: 'record_start', camera: 'usb' })).ok).toBe(true)
      expect((await inspect({ action: 'record_checkpoint' }, 'other')).ok).toBe(false)
      expect(checkpoint).not.toHaveBeenCalled()
      expect(await inspect({ action: 'record_checkpoint' })).toMatchObject({ ok: true, data: { recordingActive: true } })
      expect(await inspect({ action: 'record_stop' })).toMatchObject({ ok: true, data: { recordingActive: false } })
      expect(start).toHaveBeenCalledOnce()
      expect(checkpoint).toHaveBeenCalledOnce()
      expect(stop).toHaveBeenCalledOnce()
      expect(sidecar).not.toHaveBeenCalled()
    } finally {
      start.mockRestore()
      platform.mockRestore()
    }
  })

  it.runIf(process.platform === 'win32').each([
    'handoff', 'stop-root', 'stop-child', 'stop-same-root', 'abort', 'steer-root', 'steer-child',
  ] as const)(
    'reserves the desktop until the previous goal recording is released (%s)', async mode => {
      const storage = vi.spyOn(appStoragePaths, 'resolveAppStorageBaseDir').mockReturnValue(os.tmpdir())
      const config = vi.spyOn(configStore, 'loadConfig').mockReturnValue({} as ReturnType<typeof configStore.loadConfig>)
      let release!: () => void
      const cleanup = new Promise<void>(resolve => { release = resolve })
      const sent: unknown[] = []
      const client = makeSidecarClient(async (name: string, args: Record<string, unknown>) => {
        if (name === 'inspect_visual') return jsonSidecarResult({ status: 'recording', window_id: args.window_id })
        sent.push(args.query)
        return jsonSidecarResult({ status: 'ok', windows: [] })
      })
      vi.mocked(client.notifyTurnEnded).mockImplementation(async reason => {
        if (reason === 'stop') await cleanup
      })
      const service = new ComputerUseService({ sidecarClient: client })
      services.push(service)
      const owner = makeIdentity(mode === 'stop-same-root' ? 'parent' : 'recording')
      const child = makeIdentity('parent', 'child')
      const controller = new AbortController()
      const list = (identity: DesktopControllerIdentity, signal?: AbortSignal) => service.executeTool({
        identity, toolName: 'window_manage', args: { op: 'list', query: identity.sessionId }, signal,
      })
      try {
        const start = await service.executeTool({ identity: owner, goalSignal: new AbortController().signal,
          toolName: 'inspect_visual', args: { action: 'record_start', window_id: 'hwnd:0x42', audio: 'none' } })
        expect(start.ok).toBe(true)
        if (mode !== 'stop-same-root') await service.finishTurn(owner.sessionId, owner.turnId)
        const cancel = vi.spyOn(DesktopRecording.prototype, 'cancel')
        const first = list(child, controller.signal)
        const nativeRelease = vi.mocked(client.notifyTurnEnded).mock.results.at(-1)?.value
        const cleanupRelease = cancel.mock.calls.at(-1)?.[1]
        cancel.mockRestore()
        expect(client.notifyTurnEnded).toHaveBeenCalledWith('stop', false)
        const next = Promise.allSettled([list(makeIdentity('next'))])
        if (mode === 'stop-root') await service.stop(child.rootSessionId)
        if (mode === 'stop-child' || mode === 'stop-same-root') await service.stop(child.sessionId)
        if (mode === 'abort') controller.abort(new Error('cancelled'))
        if (mode === 'steer-root') service.yieldToSteering(child.rootSessionId)
        if (mode === 'steer-child') service.yieldToSteering(child.sessionId)
        const pending = sent.slice()
        release()
        if (mode === 'handoff') {
          expect((await first).ok).toBe(true)
          expect(service.getState().sessionId).toBe(child.sessionId)
          await service.finishTurn(child.sessionId, child.turnId)
        } else if (mode === 'abort') {
          await expect(first).rejects.toThrow('cancelled')
        } else {
          await expect(first).rejects.toMatchObject({
            reasonCode: mode.startsWith('steer-') ? 'ERR_ACTION_SUPERSEDED' : 'computer_use_stopped_by_user',
            targetStarted: false,
          })
        }
        if (mode === 'stop-same-root') {
          expect((await list(owner)).ok).toBe(true)
          await service.finishTurn(owner.sessionId, owner.turnId)
        }
        expect(await next).toMatchObject([{ status: 'fulfilled', value: { ok: true } }])
        expect(pending).toEqual([])
        expect(nativeRelease).toBeInstanceOf(Promise)
        expect(cleanupRelease).toBe(nativeRelease)
        expect(sent).toEqual(mode === 'handoff' ? ['child', 'next'] : mode === 'stop-same-root' ? ['parent', 'next'] : ['next'])
      } finally {
        release()
        storage.mockRestore()
        config.mockRestore()
      }
    },
  )

  it.each(['turn', 'goal', 'end'] as const)('keeps only the authorized recording across checkpoints (%s)', async mode => {
    let recordDir = ''
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-cu-rec-'))
    const storageSpy = vi.spyOn(appStoragePaths, 'resolveAppStorageBaseDir').mockReturnValue(storageRoot)
    const configSpy = vi.spyOn(configStore, 'loadConfig').mockReturnValue({} as ReturnType<typeof configStore.loadConfig>)
    const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
    const retainSpy = vi.spyOn(sessionFileAttachments, 'retainSessionRecording').mockImplementation(async (_sessionId, source) => {
      const idx = retainSpy.mock.calls.length
      const attachmentId = `recording-${String(idx).padStart(32, 'a')}-mp4`
      return {
        attachmentId,
        attachmentUri: `hongbaoshu://attachment/${attachmentId}`,
        name: `${attachmentId}.mp4`,
        mimeType: 'video/mp4',
        byteLength: typeof source === 'object' && 'byteLength' in source ? source.byteLength : 0,
        sha256: `sha256:${String(idx).padStart(64, 'b')}`,
      }
    })
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => {
      if (args.action === 'record_start') {
        recordDir = (args._recording as { directory: string }).directory
        return jsonSidecarResult({ status: 'recording', maxDurationMs: 30000, window_id: 'hwnd:0x42' })
      }
      if (args.action === 'record_checkpoint') {
        fs.writeFileSync(path.join(recordDir, 'clip-1.mp4'), mp4Header)
        return jsonSidecarResult({
          status: 'completed', file: 'clip-1.mp4', segmentIndex: 1, recordingActive: true,
          window_id: 'hwnd:0x42', durationMs: 1200, width: 1280, height: 720, fps: 10,
          hasAudio: false, audioCapture: 'disabled', autoFinalized: false,
        })
      }
      if (args.action === 'record_stop') {
        fs.writeFileSync(path.join(recordDir, 'clip-2.mp4'), Buffer.concat([mp4Header, Buffer.from('seg2')]))
        return jsonSidecarResult({
          status: 'completed', file: 'clip-2.mp4', segmentIndex: 2, recordingActive: false,
          window_id: 'hwnd:0x42', durationMs: 1500, width: 1280, height: 720, fps: 10,
          hasAudio: false, audioCapture: 'disabled', autoFinalized: false,
        })
      }
      return jsonSidecarResult({ status: 'ok' })
    })
    const client = makeSidecarClient(callTool)
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const goal = new AbortController()
    const identity = makeIdentity('record-checkpoint')
    let turnId = identity.turnId
    let call = 0
    const inspect = (args: Record<string, unknown>) => service.executeTool({
      toolName: 'inspect_visual', identity: { ...identity, turnId, callId: 'capture-' + ++call }, args,
      ...(mode !== 'turn' && { goalSignal: goal.signal }),
    })
    try {
      const started = await inspect({ action: 'record_start', window_id: 'hwnd:0x42', audio: 'none' })
      expect(started.ok).toBe(true)
      expect(started.data).toMatchObject({ status: 'recording', maxDurationMs: 30000 })

      if (mode !== 'turn') {
        await service.finishTurn(identity.sessionId, turnId)
        expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false, true)
        expect(service.getState().status).toBe('idle')
        turnId = 'continued'
        if (mode === 'end') {
          goal.abort()
          await vi.waitFor(() => expect(fs.existsSync(recordDir)).toBe(false))
          expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('stop', false)
          expect(retainSpy).not.toHaveBeenCalled()
          return
        }
        expect((await inspect({ action: 'record_stop', window_id: 'hwnd:0x77' })).ok).toBe(false)
      }
      const seg1 = await inspect({ action: 'record_checkpoint', window_id: 'hwnd:0x42', maxDurationMs: 45000 })
      expect(seg1.ok).toBe(true)
      expect(seg1.data).toMatchObject({
        status: 'completed',
        source: 'window',
        recordingActive: true,
        segmentIndex: 1,
        autoFinalized: false,
        durationMs: 1200,
      })
      expect(fs.existsSync(path.join(recordDir, 'clip-1.mp4'))).toBe(false)
      expect(fs.existsSync(recordDir)).toBe(true)

      const seg2 = await inspect({ action: 'record_stop', window_id: 'hwnd:0x42' })
      expect(seg2.ok).toBe(true)
      expect(seg2.data).toMatchObject({
        status: 'completed',
        source: 'window',
        recordingActive: false,
        segmentIndex: 2,
        autoFinalized: false,
        durationMs: 1500,
      })
      expect(seg2.data.attachmentUri).not.toBe(seg1.data.attachmentUri)
      expect(fs.existsSync(recordDir)).toBe(false)
      expect(retainSpy).toHaveBeenCalledTimes(2)
    } finally {
      retainSpy.mockRestore()
      storageSpy.mockRestore()
      configSpy.mockRestore()
      fs.rmSync(storageRoot, { recursive: true, force: true })
    }
  })
})
