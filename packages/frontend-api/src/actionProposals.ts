// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'
import type { HbsAssistantExtensionDecision, HbsAssistantWorkProposal } from './assistantHub.js'

export interface HbsEditableDraft {
  to?: string
  cc?: string
  subject?: string
  body?: string
  fields?: readonly { key: string; label: string; value: string; multiline?: boolean }[]
}
export interface HbsProposalBatchItem {
  id: string
  label: string
  detail?: string
  defaultSelected?: boolean
}
export interface HbsProposalEdits {
  draftPatch?: HbsEditableDraft
  selectedItemIds?: readonly string[]
}
export type HbsActionProposalsRequest =
  | {
      type: 'action-proposals:create'
      title: string
      summary: string
      actionLabel: string
      payload: HbsPluginJson
      editableDraft?: HbsEditableDraft
      batchItems?: readonly HbsProposalBatchItem[]
    }
  | { type: 'action-proposals:list' | 'action-proposals:decisions' }
  | ({ type: 'action-proposals:resolve'; proposalId: string; action: 'confirm' | 'dismiss' } & HbsProposalEdits)
  | { type: 'action-proposals:ack'; proposalId: string }
export type HbsActionProposalsResponse =
  | HbsAssistantWorkProposal
  | { items: HbsAssistantWorkProposal[] }
  | { decisions: HbsAssistantExtensionDecision[] }
  | { ok: true }
