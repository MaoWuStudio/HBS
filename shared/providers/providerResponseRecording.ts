// SPDX-License-Identifier: MPL-2.0
export const GEMINI_RESPONSE_RECORDING_METADATA_KEY = 'geminiRawResponseRecordingV1'
export const PROVIDER_RESPONSE_RECORDING_CHANNELS = {
  get: 'provider:response-recording:get',
  set: 'provider:response-recording:set',
  open: 'provider:response-recording:open',
} as const

export interface ProviderResponseRecordingRequest { sessionId: string }
export interface SetProviderResponseRecordingRequest extends ProviderResponseRecordingRequest { enabled: boolean }
export type ProviderResponseRecordingStatus = 'recording' | 'complete' | 'interrupted' | 'stopped' | 'failed'
export interface ProviderResponseRecordingState {
  sessionId: string
  supported: boolean
  enabled: boolean
  directory: string
  activeRequests: number
  lastRecording?: { id: string; status: ProviderResponseRecordingStatus; requestId?: string; recordedBytes: number }
  lastError?: string
}
