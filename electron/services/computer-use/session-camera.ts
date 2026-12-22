// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, dialog } from 'electron'
import captureScript from '../browser/browser-recording-stream.js?raw'
import { finishSandboxCapture } from '../browser/browser-page-recorder'
import { retainSessionRecording } from '../persistence/database/session-file-attachments'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'

interface Device { deviceId: string; name: string }
export class SessionCamera {
  private grants = new Map<string, Map<string, string>>()
  private window?: BrowserWindow
  private active?: { sessionId: string; name: string }
  private revision = 0
  constructor(private changed: () => void) {}

  get status() {
    return [...this.grants].map(([sessionId, devices]) => ({
      sessionId, names: [...devices.values()], active: this.active?.sessionId === sessionId ? this.active.name : undefined,
    }))
  }

  revoke(sessionId?: string) {
    ++this.revision
    if (!sessionId || this.active?.sessionId === sessionId) this.release()
    if (sessionId) this.grants.delete(sessionId)
    else this.grants.clear()
    this.changed()
  }

  release() {
    const win = this.window
    this.window = undefined
    this.active = undefined
    if (win && !win.isDestroyed()) win.destroy()
    this.changed()
  }

  private async devices(signal: AbortSignal) {
    if (this.window) throw new Error('camera_busy')
    const win = this.window = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, webPreferences: {
      partition: 'hbs-camera', sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } })
    const host = win.webContents
    const partition = host.session
    if (!partition.protocol.isProtocolHandled('https')) partition.protocol.handle('https', () => new Response('<!doctype html>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; media-src blob:" },
    }))
    partition.setPermissionCheckHandler((wc, permission, _origin, details) => wc === host && details.isMainFrame === true
      && (String(permission) === 'videoCapture' || permission === 'media' && details.mediaType === 'video'))
    partition.setPermissionRequestHandler((wc, permission, respond, details) => {
      respond(this.active !== undefined && wc === host && permission === 'media' && details.isMainFrame === true
        && 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'video')
    })
    await win.loadURL('https://camera.invalid/')
    signal.throwIfAborted()
    const devices: unknown = await host.executeJavaScript(`navigator.mediaDevices.enumerateDevices().then(devices =>
      devices.filter(d => d.kind === 'videoinput').map(d => ({deviceId:d.deviceId, name:d.label})))`)
    if (!Array.isArray(devices)) throw new Error('camera_list_invalid')
    return devices.filter((d: unknown): d is Device => !!d && typeof d === 'object' && 'name' in d
      && typeof d.name === 'string' && !!d.name && 'deviceId' in d && typeof d.deviceId === 'string' && !!d.deviceId)
  }

  async list(signal: AbortSignal) {
    try { return await this.devices(signal) } finally { this.release() }
  }

  async start(sessionId: string, deviceId: string, quality: string, signal: AbortSignal) {
    const revision = this.revision
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const device = (await this.devices(signal)).find(d => d.deviceId === deviceId)
    signal.throwIfAborted()
    if (!device) throw new Error('camera_device_unavailable')
    const { name } = device
    const granted = this.grants.get(sessionId) ?? new Map<string, string>()
    if (granted.get(deviceId) !== name) {
      const result = await dialog.showMessageBox({ type: 'question', buttons: ['取消', '允许此会话使用'], defaultId: 0, cancelId: 0,
        title: '摄像头访问授权', message: '允许此会话录制「' + name + '」的画面？',
        detail: '仅限当前会话。片段会存为会话附件，可交给模型分析。可随时在顶部栏撤销。不会开启麦克风。', signal })
      if (result.response !== 1) throw new Error('camera_permission_denied')
    }
    signal.throwIfAborted()
    if (!this.window || revision !== this.revision || generation !== getMainSessionRuntimeAuthorityGeneration(sessionId)) throw new Error('camera_permission_revoked')
    granted.set(deviceId, name)
    this.grants.set(sessionId, granted)
    this.active = { sessionId, name }
    this.changed()
    const [fps, maxEdge] = quality === 'high' ? [20, 1920] : quality === 'low' ? [5, 720] : [10, 1280]
    const host = this.window.webContents
    await host.executeJavaScript(captureScript + '\nstartCapture(' + JSON.stringify({ cameraId: deviceId, fps, maxEdge, audio: false }) + ')', true)
    const assertActive = () => {
      if (this.window?.webContents !== host || revision !== this.revision || generation !== getMainSessionRuntimeAuthorityGeneration(sessionId)) {
        throw new Error('camera_permission_revoked')
      }
    }
    return {
      checkpoint: async (abort: AbortSignal) => {
        assertActive()
        const { bytes, stats } = await finishSandboxCapture(host, abort, false, 'checkpointCapture')
        assertActive()
        const file = await retainSessionRecording(sessionId, bytes, abort)
        return { status: 'completed', source: 'camera', recordingActive: true, ...file, width: stats.width, height: stats.height, fps,
          durationMs: stats.durationMs, hasAudio: false, audioCapture: 'disabled' }
      },
      stop: async (abort: AbortSignal) => {
        try {
          const { bytes, stats } = await finishSandboxCapture(host, abort, false, 'finishCapture')
          this.release()
          const file = await retainSessionRecording(sessionId, bytes, abort)
          return { status: 'completed', source: 'camera', recordingActive: false, ...file, width: stats.width, height: stats.height, fps,
            durationMs: stats.durationMs, hasAudio: false, audioCapture: 'disabled' }
        } finally { if (this.window?.webContents === host) this.release() }
      },
    }
  }
}
