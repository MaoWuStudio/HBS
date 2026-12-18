// SPDX-License-Identifier: MPL-2.0
import type { BrowserControlActivity } from './browserControlPlugin'

export interface BrowserControlSessionActivity {
  connectionId?: string
  serverId?: string
  control?: import('./browserPresentation').BrowserControlState
  capabilities?: { live: boolean; input: boolean; handoff: boolean; stablePages?: boolean }
  sessionId: string
  engine: 'headless'
  connected: boolean
  activity: BrowserControlActivity
  tabs: { id: string; title: string; url: string; active: boolean; documentRevision?: number; faviconUrl?: string; privatePage?: boolean }[]
  screenshotTabId?: string
  controlledTabId?: string
  screenshotDataUrl?: string
  screenshotAt?: number
}

export interface BrowserControlObservation {
  serverId?: string
  connectionId?: string
  turnId?: string
  callId?: string
  rootSessionId?: string
  taskId?: string
  executionId?: string
  sessionId: string
  phase: 'started' | 'completed' | 'failed' | 'closed'
  toolName: string
  at: number
  result?: unknown
  error?: string
}
