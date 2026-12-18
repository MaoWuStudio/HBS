// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'

/** A value is selected relative to the current object. Array items get their own scope. */
export type HbsBusinessValue =
  | { literal: HbsPluginJson }
  | {
      from: string
      optional?: boolean
      fallback?: HbsPluginJson
      values?: Record<string, HbsPluginJson>
      each?: HbsBusinessFields
      convert?: 'seconds-ms' | 'ms-seconds' | 'frames-ms'
      fps?: number
    }
export interface HbsBusinessFields {
  [key: string]: HbsBusinessValue | { fields: HbsBusinessFields }
}
export interface HbsCapabilityRequirement {
  id: string
  appId: string
  capability: string
  contractVersion: 1
  features?: string[]
  mediaTypes?: string[]
  localOnly?: boolean
}
export interface HbsCapabilityProvider {
  id: string
  capability: string
  contractVersion: 1
  version: string
  title: string
  purpose: string
  aliases?: string[]
  features?: string[]
  mediaTypes?: string[]
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  effects: ('read' | 'write' | 'network' | 'metered')[]
  /** Omit packageId for this package. A portable adapter names the target package, never its installation. */
  target:
    | { packageId?: string; version?: string; server: string; tool: string }
    | { inference: 'text.extract' | 'media.understand'; instruction: string }
  input?: HbsBusinessFields
  output?: HbsBusinessFields
  /** Fixtures are examples, never evidence of a local grant. */
  examples?: { input: HbsPluginJson; response: HbsPluginJson; expected: HbsPluginJson; arguments?: HbsPluginJson }[]
}
export type HbsCapabilityRequest =
  | { type: 'capability:list' }
  | { type: 'capability:inspect'; id: string }
  | { type: 'capability:run'; id: string; operationId: string; data: HbsPluginJson; leaseIds?: string[] }
  | { type: 'capability:status' | 'capability:cancel' | 'capability:ack'; operationId: string }
export interface HbsCapabilityReceipt {
  operationId: string
  status: 'running' | 'ready' | 'delivered' | 'cancelled' | 'failed' | 'unknown'
  value?: HbsPluginJson
  reason?: string
}
