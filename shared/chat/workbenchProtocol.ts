// SPDX-License-Identifier: MPL-2.0
import type { RendererSessionHistoryMutationResult } from './rendererMessagePage'
import type { SessionInfo } from './workbenchMessageProtocol'
import type { PlanStep, PlanStepDto } from '../plans/planProtocol'
import type {
  ToolExecutionOwnerRef,
  ToolExecutionPersistence,
} from '../tools/toolExecutionContext'
import type {
  ProjectRef,
  RunPosture,
  SessionWorkContext,
  VerificationRef,
  WorkArtifactRef,
  WriteBackCandidate,
} from '../workspace/workContext'

// ---------------------------------------------------------------------------
// Plan 系统
// ---------------------------------------------------------------------------

export type PlanOperationKind =
  | 'create'
  | 'list'
  | 'focus'
  | 'manage'
  | 'step'
  | 'reorder'
  | 'approval';

/**
 * Renderer-owned correlation binding for the legacy fire-and-forget Plan bridge.
 * Main does not grant authority from this value; the Renderer uses it only to
 * ensure an asynchronous response returns to the session/project that issued it.
 */
export interface PlanOperationOwner {
  sessionId: string | null;
  projectPath: string | null;
  operationId: string;
  generation: number;
  kind: PlanOperationKind;
}

export interface PlanMetadataDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  scope: 'global' | 'session';
  status: 'draft' | 'pending_approval' | 'active' | 'paused' | 'completed' | 'archived';
  source: 'ai_generated' | 'user_created' | 'template';
  sessionId?: string;
  projectPath?: string;
  projectRef?: ProjectRef;
  runPosture?: RunPosture;
  workContext?: SessionWorkContext;
  persistence?: ToolExecutionPersistence;
  ownerRef?: ToolExecutionOwnerRef;
  targetRefs?: WorkArtifactRef[];
  contextRefs?: WorkArtifactRef[];
  verificationRefs?: VerificationRef[];
  writeBackCandidates?: WriteBackCandidate[];
}

export type PlanDocumentFormat = 'blocknote';

export interface PlanDocumentDto {
  format: PlanDocumentFormat;
  blocks: unknown[];
  markdown?: string;
  updatedAt: string;
}

export type PlanMediaKind = 'image' | 'video' | 'audio' | 'file';

export interface PlanDocumentResourceUsageDto {
  blockId: string;
  resourceId?: string;
  kind: PlanMediaKind;
  relativePath: string;
  usageKind?: 'embed' | 'attachment' | 'reference';
}

export interface PlanImportMediaPayload {
  planId: string;
  fileName?: string;
  mimeType?: string;
  data?: ArrayBuffer | Uint8Array;
}

export interface PlanImportedMediaDto {
  resourceId?: string;
  resourceIndexIssue?: string;
  planId: string;
  kind: PlanMediaKind;
  fileName: string;
  mimeType: string;
  byteLength: number;
  projectPath: string;
  relativePath: string;
  absolutePath: string;
}

/** Plan 视图 — 包含完整元数据 */
export interface Plan {
  id: string;
  title: string;
  status: 'draft' | 'pending_approval' | 'active' | 'paused' | 'completed' | 'archived';
  steps: PlanStep[];
  progress: number; // 0-100
  tags?: string[];
  createdAt: number;
  updatedAt: number;
  context?: string;
  successCriteria?: string[];
  document?: PlanDocumentDto;
  scope?: string;
  source?: string;
  sessionId?: string;
  projectPath?: string;
  projectRef?: ProjectRef;
  runPosture?: RunPosture;
  workContext?: SessionWorkContext;
  persistence?: ToolExecutionPersistence;
  ownerRef?: ToolExecutionOwnerRef;
  targetRefs?: WorkArtifactRef[];
  contextRefs?: WorkArtifactRef[];
  verificationRefs?: VerificationRef[];
  writeBackCandidates?: WriteBackCandidate[];
}

/** Plan 步骤 — 保留服务器全量字段 */
export interface PlanUpdatePayload {
  steps: PlanStepDto[];
  metadata?: PlanMetadataDto;
  context?: string;
  successCriteria?: string[];
  document?: PlanDocumentDto;
  resourceIndexIssue?: string;
  revisionHistoryIssue?: string;
  operationOwner?: PlanOperationOwner;
}

export interface PlanRevisionDto {
  id: string;
  planId: string;
  action: string;
  recordedAt: string;
  actor: 'user' | 'agent' | 'system';
  summary?: string;
  metadata?: PlanRevisionMetadataDto;
  snapshot: PlanUpdatePayload;
}

export interface PlanRevisionOperationDto {
  id?: string;
  type: string;
  action?: string;
  stepId?: string;
  blockId?: string;
  summary?: string;
}

export interface PlanRevisionGuardDto {
  code: string;
  message: string;
}

export interface PlanRevisionMetadataDto {
  kind?: 'plan.writeback';
  result?: 'applied' | 'rejected';
  mountId?: string;
  sessionId?: string;
  agentId?: string;
  agentName?: string;
  scopeKind?: string;
  rootStepId?: string;
  rootBlockId?: string;
  baseRevisionId?: string;
  nextRevisionId?: string;
  authorId?: string;
  authorName?: string;
  authorRole?: string;
  operationIndex?: number;
  operationType?: string;
  guard?: PlanRevisionGuardDto;
  requestedOperations?: PlanRevisionOperationDto[];
  appliedOperations?: PlanRevisionOperationDto[];
}

export interface PlanApprovalPayload {
  planId: string;
  metadata: PlanMetadataDto;
  steps: PlanStepDto[];
  context?: string;
  successCriteria?: string[];
  document?: PlanDocumentDto;
  operationOwner?: PlanOperationOwner;
}

export interface PlanApprovalResponsePayload {
  planId: string;
  approved: boolean;
  feedback?: string;
  operationOwner?: PlanOperationOwner;
}

export interface PlanManagePayload {
  planId: string;
  action: 'pause' | 'resume' | 'complete' | 'archive' | 'delete' | 'add_step' | 'remove_step' | 'reorder' | 'update';
  payload?: unknown;
  operationOwner?: PlanOperationOwner;
}

export interface PlanManageResultPayload {
  planId: string;
  success: boolean;
  action: string;
  message?: string;
  operationOwner?: PlanOperationOwner;
}

export interface PlanStepEditPayload {
  planId: string;
  stepId: string;
  field: PlanStepEditField;
  newValue?: string;
  value?: PlanStepEditValue;
  actor?: 'user' | 'agent' | 'system';
  operationOwner?: PlanOperationOwner;
}

export type PlanStepEditField =
  | 'title'
  | 'description'
  | 'status'
  | 'affectedFiles'
  | 'targetRefs'
  | 'contextRefs'
  | 'verificationRefs'
  | 'notes'
  | 'acceptanceCriteria'
  | 'dependencies'
  | 'priority'
  | 'annotation_add'
  | 'annotation_edit'
  | 'annotation_delete';

export interface PlanAnnotationAddValue {
  content: string;
  priority?: 'normal' | 'notice' | 'important';
  authorId?: string;
  authorName?: string;
  authorRole?: string;
  targetRefs?: WorkArtifactRef[];
  parentAnnotationId?: string | null;
}

export interface PlanAnnotationEditValue {
  annotationId: string;
  content: string;
  priority?: 'normal' | 'notice' | 'important';
  targetRefs?: WorkArtifactRef[] | null;
}

export interface PlanAnnotationDeleteValue {
  annotationId: string;
}

export type PlanStepEditValue =
  | string
  | string[]
  | number
  | null
  | WorkArtifactRef[]
  | VerificationRef[]
  | PlanAnnotationAddValue
  | PlanAnnotationEditValue
  | PlanAnnotationDeleteValue;

export interface PlanStepMovePayload {
  planId: string;
  stepId: string;
  newParentStepId?: string | null;
  newIndex?: number | null;
  operationOwner?: PlanOperationOwner;
}

export interface PlanListRequestPayload {
  scope?: 'global' | 'session' | null;
  sessionId?: string;
  planId?: string;
  projectPath?: string | null;
  operationOwner?: PlanOperationOwner;
}

export interface PlanSummaryDto {
  id: string;
  title: string;
  scope: string;
  status: string;
  recordAvailable?: boolean;
  totalSteps: number;
  completedSteps: number;
  updatedAt: string;
  contextSnippet?: string;
  source?: string;
  sessionId?: string;
  projectPath?: string;
  priority?: number;
  tagHints?: string[];
}

export interface PlanListPayload {
  plans: PlanSummaryDto[];
  focus?: PlanUpdatePayload | null;
  source?: 'ui_request' | 'tool_result' | string;
  sessionId?: string;
  projectPath?: string | null;
  operationOwner?: PlanOperationOwner;
}

export interface PlanMutationResultPayload {
  update: PlanUpdatePayload | null;
  list: PlanListPayload;
}

export interface PlanUpdateMutationResultPayload extends PlanMutationResultPayload {
  update: PlanUpdatePayload;
}

export interface PlanCreateMutationResultPayload extends PlanUpdateMutationResultPayload {
  planId: string;
}

export type TrashItemKind = 'plan' | 'session' | (string & {});

export interface TrashItemDto {
  id: string;
  kind: TrashItemKind;
  entityId: string;
  title: string;
  deletedAt: string;
  updatedAt?: string;
  projectPath?: string;
  scope?: string;
  status?: string;
  summary?: string;
  recordAvailable?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TrashListPayload {
  kind?: TrashItemKind | 'all' | null;
  projectPath?: string | null;
}

export interface TrashListResultPayload {
  items: TrashItemDto[];
  sourceIssues?: Array<{ kind: 'plan' | 'session' | 'worktree'; message: string }>;
}

export interface TrashRestorePayload {
  itemId: string;
  kind?: TrashItemKind | null;
}

export interface TrashPermanentDeletePayload {
  itemId: string;
  kind?: TrashItemKind | null;
}

export interface TrashTemporarySessionsDeletePayload {
  sessionIds?: string[];
  includeActive?: boolean;
  includeTrashed?: boolean;
}

export interface TrashMutationResultPayload {
  item: TrashItemDto | null;
  items: TrashItemDto[];
  list?: PlanListPayload;
}

export interface TrashTemporarySessionsDeleteResultPayload extends TrashMutationResultPayload {
  deleted: number;
  activeDeleted: number;
  trashedDeleted: number;
  deletedSessionIds: string[];
}

export interface SessionArchiveBatchRequest {
  readonly operation: 'archive' | 'restore' | 'auto'
  readonly entries: readonly { sessionId: string; trashItemId?: string; expectedArchivedAt?: number }[]
}

export interface SessionArchiveBatchResult {
  readonly changedAt: number
  readonly changedIds: string[]
  readonly restoredSessions: SessionInfo[]
  readonly recoveredHistories?: RendererSessionHistoryMutationResult[]
  readonly failures: { sessionId: string; message: string }[]
}

export interface SessionTrashPayload {
  sessionId: string;
}

export interface TrashSettingsDto {
  trashRootPath: string | null;
  resolvedRootPath: string;
  autoCleanupDays: number | null;
  fileRecoveryMaxRecords: number;
  temporarySessionRetentionDays: number | null;
  temporarySessionMaxActive: number | null;
}

export interface TrashSettingsUpdatePayload {
  trashRootPath?: string | null;
  autoCleanupDays?: number | null;
  fileRecoveryMaxRecords?: number | null;
  temporarySessionRetentionDays?: number | null;
  temporarySessionMaxActive?: number | null;
}

export type SessionArchiveReason = 'manual' | 'auto';

export interface ArchiveSettingsDto {
  autoArchiveDays: number | null;
}

export interface ArchiveSettingsUpdatePayload {
  autoArchiveDays?: number | null;
}

export type { WebSearchProviderId, WebSearchProviderStatus, WebSearchProviderSettingsDto, WebSearchSettingsDto, WebSearchConnectionTestCategory, WebSearchConnectionTestDto, WebSearchProviderSettingsUpdatePayload, WebSearchSettingsUpdatePayload } from '../contracts/webSearch'

export interface PlanCreatePayload {
  title: string;
  steps: Array<{
    title: string;
    index: number;
    description?: string;
    affectedFiles?: string[];
    targetRefs?: WorkArtifactRef[];
    contextRefs?: WorkArtifactRef[];
    verificationRefs?: VerificationRef[];
    acceptanceCriteria?: string;
    dependencies?: string[];
    notes?: string;
    priority?: number;
    parentStepId?: string | null;
  }>;
  context?: string;
  successCriteria?: string[];
  scope?: 'global' | 'session';
  sessionId?: string;
  projectPath?: string;
  document?: PlanDocumentDto;
  targetRefs?: WorkArtifactRef[];
  contextRefs?: WorkArtifactRef[];
  verificationRefs?: VerificationRef[];
  operationOwner?: PlanOperationOwner;
}
