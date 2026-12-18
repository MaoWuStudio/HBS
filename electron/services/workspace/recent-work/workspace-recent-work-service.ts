// SPDX-License-Identifier: MPL-2.0
import path from 'path'

import type {
  WorkspaceFileOperationContext,
  WorkspaceFileRecoveryRecord,
  WorkspacePathMutationResult,
  WorkspaceRecentWorkEntry,
  WorkspaceRecentWorkListOptions,
  WorkspaceRecentWorkListResult,
} from '@shared/workspace/workspaceFiles'
import {
  appendRecentWorkEntry as appendWorkspaceRecentWorkEntry,
  createRecentWorkEntryId as createWorkspaceRecentWorkEntryId,
  loadRecentWorkLedger as loadWorkspaceRecentWorkLedger,
} from '../sidecars/recent-work-ledger'

export interface WorkspaceRecentWorkServiceHost {
  normalizeRelativeEntryPath(relativePath: string): string
  isFileRecoveryRecordBeforeApplicable(record: WorkspaceFileRecoveryRecord): boolean
}

export class WorkspaceRecentWorkService {
  constructor(private readonly host: WorkspaceRecentWorkServiceHost) {}

  listRecentWorkItems(folderPath: string, options: WorkspaceRecentWorkListOptions = {}): WorkspaceRecentWorkListResult {
    const filteredItems = this.filterRecentWorkEntries(
      folderPath,
      this.loadRecentWorkLedger(folderPath)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
      options,
    )
    const limit = this.normalizeRecentWorkLimit(options.limit)
    return {
      items: typeof limit === 'number' ? filteredItems.slice(0, limit) : filteredItems,
      total: filteredItems.length,
      ...(typeof limit === 'number' ? { limit } : {}),
    }
  }

  private loadRecentWorkLedger(folderPath: string): WorkspaceRecentWorkEntry[] {
    return loadWorkspaceRecentWorkLedger(folderPath)
  }

  private createRecentWorkEntryId(kind: WorkspaceRecentWorkEntry['kind']): string {
    return createWorkspaceRecentWorkEntryId(kind)
  }

  private normalizeRecentWorkLimit(limit: number | null | undefined): number | null {
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
      return null
    }
    return Math.max(1, Math.round(limit))
  }

  private normalizeRecentWorkFilterSet<T extends string>(value: T | T[] | null | undefined): Set<T> | null {
    if (Array.isArray(value)) {
      const values = value.filter((item): item is T => typeof item === 'string' && item.length > 0)
      return values.length > 0 ? new Set(values) : null
    }
    return typeof value === 'string' && value.length > 0 ? new Set([value]) : null
  }

  private normalizeRecentWorkFilterPath(folderPath: string, value: string | null | undefined): string | null {
    if (typeof value !== 'string' || !value.trim()) {
      return null
    }

    const trimmedValue = value.trim()
    if (path.isAbsolute(trimmedValue)) {
      const rootPath = path.resolve(folderPath)
      const absolutePath = path.resolve(trimmedValue)
      if (absolutePath === rootPath) {
        return ''
      }
      const normalizedRoot = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`
      if (!absolutePath.startsWith(normalizedRoot)) {
        return null
      }
      return this.host.normalizeRelativeEntryPath(path.relative(rootPath, absolutePath))
    }

    return this.host.normalizeRelativeEntryPath(trimmedValue)
  }

  private recentWorkPathMatches(candidate: string | null | undefined, targetPath: string, includeDescendants: boolean): boolean {
    const normalizedCandidate = this.host.normalizeRelativeEntryPath(candidate ?? '')
    if (targetPath === '') {
      return true
    }
    if (!normalizedCandidate) {
      return false
    }
    return normalizedCandidate === targetPath
      || (includeDescendants && normalizedCandidate.startsWith(`${targetPath}/`))
  }

  private recentWorkEntryMatchesPath(
    entry: WorkspaceRecentWorkEntry,
    targetPath: string,
    includeDescendants: boolean,
  ): boolean {
    if (this.recentWorkPathMatches(entry.path, targetPath, includeDescendants)) {
      return true
    }
    if (this.recentWorkPathMatches(entry.previousPath, targetPath, includeDescendants)) {
      return true
    }
    return entry.affectedPaths?.some((affectedPath) => (
      this.recentWorkPathMatches(affectedPath.path, targetPath, includeDescendants)
      || this.recentWorkPathMatches(affectedPath.previousPath, targetPath, includeDescendants)
    )) ?? false
  }

  private filterRecentWorkEntries(
    folderPath: string,
    entries: WorkspaceRecentWorkEntry[],
    options: WorkspaceRecentWorkListOptions,
  ): WorkspaceRecentWorkEntry[] {
    const kindSet = this.normalizeRecentWorkFilterSet(options.kind)
    const operationSet = this.normalizeRecentWorkFilterSet(options.operation)
    const actorSet = this.normalizeRecentWorkFilterSet(options.actor)
    const sourceSet = this.normalizeRecentWorkFilterSet(options.source)
    const targetPath = this.normalizeRecentWorkFilterPath(folderPath, options.path)
    const includeDescendants = options.includeDescendants === true

    return entries.filter((entry) => {
      if (kindSet && !kindSet.has(entry.kind)) {
        return false
      }
      if (operationSet && (!entry.operation || !operationSet.has(entry.operation))) {
        return false
      }
      if (actorSet && (!entry.actor || !actorSet.has(entry.actor))) {
        return false
      }
      if (sourceSet && (!entry.source || !sourceSet.has(entry.source))) {
        return false
      }
      if (options.sessionId && entry.sessionId !== options.sessionId) {
        return false
      }
      if (options.workspaceId && entry.workspaceId !== options.workspaceId) {
        return false
      }
      if (options.operationGroupId && entry.operationGroupId !== options.operationGroupId) {
        return false
      }
      if (options.toolCallId && entry.toolCallId !== options.toolCallId) {
        return false
      }
      if (targetPath !== null && !this.recentWorkEntryMatchesPath(entry, targetPath, includeDescendants)) {
        return false
      }
      return true
    })
  }

  private createRecentWorkContextFields(
    context?: WorkspaceFileOperationContext | null,
  ): Pick<WorkspaceRecentWorkEntry, 'actor' | 'source' | 'sessionId' | 'workspaceId' | 'operationGroupId' | 'toolCallId'> {
    return {
      ...(context?.actor ? { actor: context.actor } : {}),
      ...(context?.source ? { source: context.source } : {}),
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.workspaceId ? { workspaceId: context.workspaceId } : {}),
      ...(context?.operationGroupId ? { operationGroupId: context.operationGroupId } : {}),
      ...(context?.toolCallId ? { toolCallId: context.toolCallId } : {}),
    }
  }

  private appendRecentWorkEntry(folderPath: string, entry: WorkspaceRecentWorkEntry) {
    try {
      appendWorkspaceRecentWorkEntry(folderPath, entry)
    } catch {
      // Recent work is an index layer; file operations must not fail because it cannot be updated.
    }
  }

  private summarizePathMutation(result: WorkspacePathMutationResult): string {
    if (result.previousPath && result.previousPath !== result.path) {
      return `${result.operation}: ${result.previousPath} -> ${result.path}`
    }
    return `${result.operation}: ${result.path}`
  }

  recordPathMutationRecentWork(
    folderPath: string,
    result: WorkspacePathMutationResult,
    context?: WorkspaceFileOperationContext | null,
  ) {
    this.appendRecentWorkEntry(folderPath, {
      id: this.createRecentWorkEntryId('file-operation'),
      workspacePath: path.resolve(folderPath),
      kind: 'file-operation',
      createdAt: new Date().toISOString(),
      ...this.createRecentWorkContextFields(context),
      operation: result.operation,
      path: result.path,
      absolutePath: result.absolutePath,
      entryKind: result.kind,
      previousPath: result.previousPath ?? null,
      previousAbsolutePath: result.previousAbsolutePath ?? null,
      permanent: result.permanent === true,
      recoveryId: result.recoveryId ?? null,
      affectedPaths: result.affectedPaths,
      summary: this.summarizePathMutation(result),
    })
  }

  recordFileRecoverySnapshotRecentWork(folderPath: string, record: WorkspaceFileRecoveryRecord) {
    this.appendRecentWorkEntry(folderPath, {
      id: this.createRecentWorkEntryId('file-recovery-snapshot'),
      workspacePath: path.resolve(folderPath),
      kind: 'file-recovery-snapshot',
      createdAt: record.createdAt,
      actor: record.actor ?? null,
      source: record.source ?? null,
      sessionId: record.sessionId ?? null,
      workspaceId: record.workspaceId ?? null,
      operationGroupId: record.operationGroupId ?? null,
      toolCallId: record.toolCallId ?? null,
      operation: record.operation,
      path: record.path,
      absolutePath: record.absolutePath,
      entryKind: record.kind,
      recoveryId: record.id,
      recoveryAvailable: this.host.isFileRecoveryRecordBeforeApplicable(record),
      byteLength: record.byteLength ?? null,
      fileCount: record.fileCount ?? null,
      summary: this.host.isFileRecoveryRecordBeforeApplicable(record)
        ? `${record.operation} snapshot: ${record.path}`
        : record.unavailableReason ?? `${record.operation} snapshot unavailable`,
    })
  }

  recordFileRecoveryRestoreRecentWork(
    folderPath: string,
    record: WorkspaceFileRecoveryRecord,
    result: WorkspacePathMutationResult,
  ) {
    this.appendRecentWorkEntry(folderPath, {
      id: this.createRecentWorkEntryId('file-recovery-restore'),
      workspacePath: path.resolve(folderPath),
      kind: 'file-recovery-restore',
      createdAt: new Date().toISOString(),
      actor: record.actor ?? null,
      source: record.source ?? null,
      sessionId: record.sessionId ?? null,
      workspaceId: record.workspaceId ?? null,
      operationGroupId: record.operationGroupId ?? null,
      toolCallId: record.toolCallId ?? null,
      operation: 'restore',
      path: result.path,
      absolutePath: result.absolutePath,
      entryKind: result.kind,
      previousPath: record.path,
      previousAbsolutePath: record.absolutePath,
      recoveryId: record.id,
      recoveryAvailable: true,
      summary: `${record.operation} snapshot restored: ${result.path}`,
    })
  }

  recordFileRecoveryRedoRecentWork(
    folderPath: string,
    record: WorkspaceFileRecoveryRecord,
    result: WorkspacePathMutationResult,
  ) {
    this.appendRecentWorkEntry(folderPath, {
      id: this.createRecentWorkEntryId('file-recovery-redo'),
      workspacePath: path.resolve(folderPath),
      kind: 'file-recovery-redo',
      createdAt: new Date().toISOString(),
      actor: record.actor ?? null,
      source: record.source ?? null,
      sessionId: record.sessionId ?? null,
      workspaceId: record.workspaceId ?? null,
      operationGroupId: record.operationGroupId ?? null,
      toolCallId: record.toolCallId ?? null,
      operation: 'redo',
      path: result.path,
      absolutePath: result.absolutePath,
      entryKind: result.kind,
      previousPath: record.path,
      previousAbsolutePath: record.absolutePath,
      recoveryId: record.id,
      recoveryAvailable: true,
      summary: `${record.operation} snapshot redone: ${result.path}`,
    })
  }

  recordFileRecoveryClearRecentWork(
    folderPath: string,
    deleted: number,
    context?: WorkspaceFileOperationContext | null,
  ) {
    this.appendRecentWorkEntry(folderPath, {
      id: this.createRecentWorkEntryId('file-recovery-clear'),
      workspacePath: path.resolve(folderPath),
      kind: 'file-recovery-clear',
      createdAt: new Date().toISOString(),
      ...this.createRecentWorkContextFields(context),
      operation: 'clear-file-recovery',
      itemCount: deleted,
      summary: `cleared ${deleted} file recovery record${deleted === 1 ? '' : 's'}`,
    })
  }
}
