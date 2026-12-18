// SPDX-License-Identifier: MPL-2.0
import type { PlanRevisionDto } from '../chat/workbenchProtocol'

export type PlanChangeExplainResultKind = 'applied' | 'rejected' | 'recorded'

export interface PlanChangeExplainQuery {
  limit?: number
  stepId?: string | null
  blockId?: string | null
  sessionId?: string | null
  agentId?: string | null
  actor?: PlanRevisionDto['actor'] | null
  result?: PlanChangeExplainResultKind | null
}

export interface PlanChangeExplainOperation {
  id?: string
  type: string
  action?: string
  stepId?: string
  blockId?: string
  summary?: string
}

export interface PlanChangeExplainEntry {
  revisionId: string
  planId: string
  action: string
  recordedAt: string
  actor: PlanRevisionDto['actor']
  result: PlanChangeExplainResultKind
  summary?: string
  mountId?: string
  sessionId?: string
  agentId?: string
  agentName?: string
  scopeKind?: string
  rootStepId?: string
  rootBlockId?: string
  baseRevisionId?: string
  nextRevisionId?: string
  authorId?: string
  authorName?: string
  authorRole?: string
  guardCode?: string
  guardMessage?: string
  operationIndex?: number
  operationType?: string
  stepIds: string[]
  blockIds: string[]
  operations: PlanChangeExplainOperation[]
}

export interface PlanChangeExplainResult {
  planId: string
  entries: PlanChangeExplainEntry[]
  summary: {
    total: number
    applied: number
    rejected: number
    filtered: number
  }
}
