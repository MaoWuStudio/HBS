// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, onTestFinished, vi } from 'vitest'
import * as search from '../../tools/web-search/runtime-web-search-provider-settings'
import * as config from '../../config/config-store'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../../config/config-store'

const isolatedStorage = vi.hoisted(() => ({ baseDir: '' }))
export { isolatedStorage }

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => {
    if (!isolatedStorage.baseDir) {
      throw new Error('Test app storage has not been initialized')
    }
    return isolatedStorage.baseDir
  },
}))

import { closeDatabase, initDatabase } from '../../persistence/database/app-database'
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle } from '../runtime-voice-service'
import { LiveVoiceSessionManager } from '../live-voice-session-service'

export const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')
export type WsCallbacks = Parameters<ConnectVoiceWebSocket>[2]

export interface MockSocketRecord {
  url: string
  protocol?: string
  headers: Record<string, string>
  sent: Array<Record<string, unknown>>
  closed: boolean
  callbacks: WsCallbacks
  serverSendJson: (payload: Record<string, unknown>) => void
}

export function createMockWebSocketHarness(
  onClientPayload?: (socket: MockSocketRecord, payload: Record<string, unknown>) => void,
  onOpened?: (socket: MockSocketRecord) => void,
) {
  const sockets: MockSocketRecord[] = []
  const connectWebSocket: ConnectVoiceWebSocket = (
    url: string,
    headers: Record<string, string>,
    callbacks: WsCallbacks,
    protocol,
  ): VoiceWebSocketHandle => {
    const record: MockSocketRecord = {
      url,
      ...(protocol && { protocol }),
      headers,
      sent: [],
      closed: false,
      callbacks,
      serverSendJson: (payload) => {
        callbacks.message(JSON.stringify(payload))
      },
    }
    sockets.push(record)
    queueMicrotask(() => {
      if (record.closed) return
      callbacks.opened()
      if (!record.closed) onOpened?.(record)
    })
    return {
      send: (data: string) => {
        const parsed = JSON.parse(data) as Record<string, unknown>
        record.sent.push(parsed)
        onClientPayload?.(record, parsed)
      },
      close: (code, reason) => {
        if (!record.closed) {
          record.closed = true
          callbacks.closed(code ?? 1000, reason ?? '')
        }
      },
    }
  }
  return { sockets, connectWebSocket }
}

export function createAutoHandshakeWebSocketHarness() {
  return createMockWebSocketHarness((sock, payload) => {
    if ('setup' in payload) {
      queueMicrotask(() => {
        sock.serverSendJson({ setupComplete: {} })
      })
    }
    if (payload.type === 'session.update') {
      queueMicrotask(() => {
        sock.serverSendJson({ type: 'session.updated' })
      })
    }
  })
}

export const bothProviders: AppConfig = {
  activeMode: 'api',
  providers: {
    google: { apiKey: 'test-google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
    openai: { apiKey: 'test-openai', baseUrl: 'https://api.openai.com/v1' },
  },
  voiceSettings: { live: { channelId: 'openai', execution: 'openai' } },
}

export function createOpenAiLiveConfig(
  overrides: {
    apiKey?: string
    openaiModel?: string
    openaiVoice?: string
  } = {},
): AppConfig {
  return {
    activeMode: 'api',
    providers: {
      openai: {
        apiKey: overrides.apiKey ?? 'sk-openai-live',
        baseUrl: 'https://api.openai.com/v1',
      },
    },
    voiceSettings: {
      live: {
        execution: 'openai',
        openaiModel: overrides.openaiModel ?? 'gpt-realtime-2.1',
      },
      ...(overrides.openaiVoice ? { textToSpeech: { openaiVoice: overrides.openaiVoice } } : {}),
    },
  }
}

export function createGoogleLiveConfig(
  overrides: {
    apiKey?: string
    googleModel?: string
    liveExecution?: 'google' | 'auto'
    speechToText?: NonNullable<AppConfig['voiceSettings']>['speechToText']
  } = {},
): AppConfig {
  return {
    activeMode: 'api',
    providers: {
      google: {
        apiKey: overrides.apiKey ?? 'AIza-gemini-live',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      },
    },
    voiceSettings: {
      ...(overrides.speechToText ? { speechToText: overrides.speechToText } : {}),
      live: {
        execution: overrides.liveExecution ?? 'google',
        googleModel: overrides.googleModel ?? 'gemini-3.8-live',
      },
    },
  }
}

export async function startDictation(provider: 'openai' | 'google') {
  const manager = new LiveVoiceSessionManager()
  const events: LiveVoiceEventDto[] = []
  const executeTool = vi.fn()
  const harness = createMockWebSocketHarness((sock, payload) => {
    if (payload.type === 'session.update') sock.serverSendJson({ type: 'session.updated' })
    if (payload.setup) sock.serverSendJson({ setupComplete: {} })
  })
  const started = await manager.startSession({ mode: 'dictation', provider }, {
    configSnapshot: bothProviders,
    connectWebSocket: harness.connectWebSocket,
    onEvent: (event) => events.push(event),
    executeTool,
  })
  expect(started.ok).toBe(true)
  const callId = started.callId!
  const sock = harness.sockets[0]!
  const send = () => manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: 16_000 })
  return { manager, events, sock, executeTool, callId, send, receive: sock.serverSendJson }
}

export async function withIsolatedVoiceDatabase<T>(
  prefix: string,
  run: (runDirectory: string) => Promise<T>,
): Promise<T> {
  mkdirSync(ARTIFACT_ROOT, { recursive: true })
  const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, prefix))
  const cleanupTarget = path.resolve(runDirectory)
  if (path.dirname(cleanupTarget) !== ARTIFACT_ROOT) {
    throw new Error('Unexpected SQLite fixture cleanup target')
  }
  isolatedStorage.baseDir = runDirectory
  try {
    initDatabase()
    return await run(runDirectory)
  } finally {
    await closeDatabase()
    isolatedStorage.baseDir = ''
    await rm(cleanupTarget, { recursive: true, force: true })
  }
}

/** Only for fixtures with an injected, isolated web_search executor. */
export function enableMockVoiceSearch() {
  const load = vi.spyOn(config, 'loadRuntimeWebSearchProviderSettingsFromConfig')
    .mockImplementation(search.createDefaultRuntimeWebSearchProviderSettings)
  const enabled = vi.spyOn(search, 'isRuntimeWebSearchProviderEnabled').mockReturnValue(true)
  onTestFinished(() => {
    enabled.mockRestore()
    load.mockRestore()
  })
}

export function installLiveVoiceCleanup(): void {
  afterEach(() => closeDatabase())
}
