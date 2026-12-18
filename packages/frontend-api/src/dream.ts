// SPDX-License-Identifier: Apache-2.0

/** Main owns the source, subject and destination. Learning never grants an execution capability. */
export interface HbsDreamPolicy {
  schedule: 'daily' | 'clock' | 'idle' | 'threshold' | 'manual'
  time: string
  timeZone: string
  minimum: number
  model: string
  localOnly: boolean
  prompt: string
  chat: boolean
  prediction: boolean
  facts: boolean
  preferences: boolean
  modules: boolean
  mountNew: boolean
  skills: boolean
}
export type HbsLearningKind = 'phrasing' | 'preference' | 'module' | 'skill' | 'persona'
export type HbsAssistantLearningRequest = { role: string } & (
  | { action: 'inspect' | 'run' }
  | { action: 'configure'; policy: HbsDreamPolicy; expectedRevision: number }
  | { action: 'defaults'; model: string; localOnly: boolean; expectedRevision: number }
  | { action: 'preview_preset'; id: string }
  | { action: 'persona'; title: string; text: string }
  | { key: string; expectedVersion: number } & (
    | { action: 'restore'; version: number }
    | { action: 'edit'; text: string }
    | { action: 'enable' | 'disable' | 'lock' | 'unlock' | 'preview_forget' }
    | { action: 'forget'; preview: string }
  )
)
