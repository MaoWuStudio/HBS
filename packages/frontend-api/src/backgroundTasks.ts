// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'

export type HbsBackgroundTrigger = 'manual' | 'event' | 'schedule'
export type HbsBackgroundCapability =
  | 'text.generate'
  | 'text.extract'
  | 'media.understand'
  | 'document.ocr'
  | 'image.generate'
  | 'image.edit'
  | 'video.generate'
  | 'model3d.generate'
  | 'speech.synthesize'
  | 'speech.transcribe'

/** Only the host can grant execution, choose a model and subscribe to local notifications. */
export interface HbsBackgroundTask {
  id: string
  version: string
  title: string
  description: string
  appId: string
  triggers: HbsBackgroundTrigger[]
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  mediaTypes?: string[]
  capability?: HbsBackgroundCapability
  /** Exact id of a consumesCapabilities declaration, subject to a separate background grant. */
  publicCapability?: string
  instruction?: string
  /** Local to this installation. Never registered as a chat tool. */
  customCapability?: string
  service?: { server: string; start: string; resume?: string; query?: string; cancel?: string }
}

export interface HbsBackgroundSource {
  objectId: string
  revision: number
  data: HbsPluginJson
  leaseIds?: string[]
}

export type HbsBackgroundRequest =
  | { type: 'background:list' }
  | { type: 'background:inspect'; taskId: string }
  | { type: 'background:put' | 'background:event'; taskId: string; source: HbsBackgroundSource }
  | { type: 'background:run'; taskId: string; objectId: string }
  | { type: 'background:ack'; taskId: string; deliveryId: string }
  | { type: 'background:cancel'; taskId: string; runId: string; expectedRevision: number }

export type HbsBackgroundStatus =
  | 'queued'
  | 'submitting'
  | 'waiting'
  | 'computing'
  | 'delivering'
  | 'ready'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'stopping'
  | 'unknown'
  | 'unchanged'
  | 'superseded'
export interface HbsBackgroundRun {
  id: string
  revision: number
  objectId: string
  sourceRevision: number
  trigger: HbsBackgroundTrigger
  status: HbsBackgroundStatus
  createdAt: number
  updatedAt: number
  progress?: number
  reason?: string
  deliveryId?: string
  result?: HbsPluginJson
}
/** Static configuration only. Never includes credentials or other installations. */
export interface HbsBackgroundInspection {
  id: string
  version: string
  capability?: string
  publicCapability?: string
  customCapability?: string
  enabled: boolean
  authorized: boolean
  paused: boolean
  available: boolean
  reason?: string
  route?: { source?: string; provider?: string; model?: string; localOnly?: boolean }
}
export interface HbsBackgroundListing {
  id: string
  version: string
  authorized: boolean
  paused: boolean
  triggers: HbsBackgroundTrigger[]
  runs: HbsBackgroundRun[]
}

/** tools/call structuredContent, only for the exact operations declared in service. */
export type HbsBackgroundStep =
  | { status: 'unchanged' | 'cancelled' }
  | { status: 'completed'; result: HbsPluginJson; deliveryId?: string }
  | { status: 'running'; jobId: string; progress: number; pollAfterMs: number }
  | { status: 'needs_inference'; jobId: string; stepId: string; data: HbsPluginJson }
