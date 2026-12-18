// SPDX-License-Identifier: Apache-2.0
export interface HbsDiscoverySettings {
  mode: 'independent' | 'on_demand' | 'proactive'
  workspacePaths: string[]
  sessionIds: string[]
  userOnly: boolean
  intervalMinutes: number
  /** Local time, HH:mm. Equal start and end means all day. */
  start: string
  end: string
}

export interface HbsDiscoveryCandidate {
  id: string
  revision: number
  title: string
  reason: string
  status: 'pending' | 'accepted' | 'ignored'
  updatedAt: number
  workspacePath: string | null
  sessionId: string
  messageId: string
  matterId?: string
  eligibleMatterIds?: string[]
  evidenceCount: number
}

export interface HbsDiscoverySnapshot {
  settings: HbsDiscoverySettings
  workspaces: string[]
  sessions: { id: string; title: string; workspacePath: string | null }[]
  candidates: HbsDiscoveryCandidate[]
  pending: number
  running: boolean
  reason?: string
  history?: { from: number; until: number; pending: number }
  opened?: { sessionId: string; messageId: string }
  lastRun?: { at: number; status: string; calls: number; suggestions: number; runId: string }
}

export type HbsDiscoveryAction =
  | { action: 'read'; sources?: boolean }
  | { action: 'cancelHistory' | 'retry' }
  | { action: 'configure'; settings: HbsDiscoverySettings }
  | { action: 'history'; from: number; until: number }
  | { action: 'accept' | 'ignore' | 'open'; id: string; revision: number; matterId?: string }
