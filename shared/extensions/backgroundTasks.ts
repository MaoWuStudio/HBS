// SPDX-License-Identifier: MPL-2.0
import type { HbsBackgroundRun, HbsBackgroundTask, HbsBackgroundTrigger } from '@hongbaoshu/frontend-api/plugin'

export interface BackgroundRoute {
  source?: string
  localOnly?: boolean
  available: boolean
  reason?: string
  provider?: string
  model?: string
  adapter?: string
  revision: string
}

export interface BackgroundTaskInfo extends HbsBackgroundTask {
  installationId: string
  packageId: string
  pluginTitle: string
  enabled: boolean
  suspension?: 'disabled' | 'dependency' | 'changed' | 'removed' | 'uninstalled' | 'unverified'
  archived?: boolean
  authorized: boolean
  paused: boolean
  revision: number
  binding: string
  allowed: HbsBackgroundTrigger[]
  localOnly: boolean
  notify: boolean
  nextRunAt?: number
  sourceCount: number
  route?: BackgroundRoute
  runs: (HbsBackgroundRun & { requests?: number; tokens?: number; model?: string; provider?: string;
    jobId?: string; stepId?: string; adapter?: string })[]
}

export type BackgroundCommand =
  | { action: 'list' | 'catalog' }
  | ({ installationId: string; taskId: string; version: string; binding: string; expectedRevision: number } & (
      | {
          action: 'grant'
          triggers: HbsBackgroundTrigger[]
          localOnly?: boolean
          notify?: boolean
          at?: string
          everyMs?: number
        }
      | { action: 'run' | 'pause' | 'resume' | 'revoke' | 'clear' | 'restore' | 'erase' }
      | { action: 'cancel' | 'check' | 'retry'; runId: string; runRevision: number }
    ))
