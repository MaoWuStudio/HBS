// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type {
  DerivedArtifactRecord,
  ExtractionJobRecord,
  ListDerivedArtifactsInput,
  ListExtractionJobsInput,
  ListResourceUsagesInput,
  ListSourceResourcesInput,
  ResourceUsageRecord,
  SourceResourceRecord,
} from '@shared/workspace/workspaceResources'
import { getDb } from '../../persistence/database/app-database'
import { ensureResourceIndexSchema } from './resource-index-schema'

function stringifyObject(value?: Record<string, unknown> | null): string | null {
  if (!value) {
    return null
  }

  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function parseObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) {
    return null
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function stringifyStringArray(value?: string[] | null): string | null {
  if (!value) {
    return null
  }

  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function parseStringArray(raw: string | null | undefined): string[] | null {
  if (!raw) {
    return null
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : null
  } catch {
    return null
  }
}

function pushCondition(
  conditions: string[],
  values: Array<string | number | null>,
  clause: string,
  value: string | number | null | undefined,
) {
  if (value === undefined) {
    return
  }

  conditions.push(clause)
  values.push(value)
}

function mapSourceResourceRow(
  row: Omit<SourceResourceRecord, 'metadata'> & { metadata?: string | null },
): SourceResourceRecord {
  return {
    ...row,
    metadata: parseObject(row.metadata ?? null),
  }
}

function mapDerivedArtifactRow(
  row: Omit<DerivedArtifactRecord, 'metadata'> & { metadata?: string | null },
): DerivedArtifactRecord {
  return {
    ...row,
    metadata: parseObject(row.metadata ?? null),
  }
}

function mapExtractionJobRow(
  row: Omit<ExtractionJobRecord, 'inputSnapshot' | 'outputArtifactIds'> & {
    inputSnapshot?: string | null
    outputArtifactIds?: string | null
  },
): ExtractionJobRecord {
  return {
    ...row,
    inputSnapshot: parseObject(row.inputSnapshot ?? null),
    outputArtifactIds: parseStringArray(row.outputArtifactIds ?? null),
  }
}

function mapResourceUsageRow(
  row: Omit<ResourceUsageRecord, 'metadata'> & { metadata?: string | null },
): ResourceUsageRecord {
  return {
    ...row,
    metadata: parseObject(row.metadata ?? null),
  }
}

export function createResourceIndexStore(database: Database.Database) {
  ensureResourceIndexSchema(database)

  return {
    upsertSourceResource(record: SourceResourceRecord): void {
      database
        .prepare(`
          INSERT INTO resource_records
            (resource_id, workspace_id, project_path, relative_path, absolute_path, kind, mime_type, extension, byte_length, content_hash, origin, source_of_truth, created_at, updated_at, last_seen_at, deleted_at, metadata)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(resource_id) DO UPDATE SET
            workspace_id = excluded.workspace_id,
            project_path = excluded.project_path,
            relative_path = excluded.relative_path,
            absolute_path = excluded.absolute_path,
            kind = excluded.kind,
            mime_type = excluded.mime_type,
            extension = excluded.extension,
            byte_length = excluded.byte_length,
            content_hash = excluded.content_hash,
            origin = excluded.origin,
            source_of_truth = excluded.source_of_truth,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            last_seen_at = excluded.last_seen_at,
            deleted_at = excluded.deleted_at,
            metadata = excluded.metadata
        `)
        .run(
          record.resourceId,
          record.workspaceId ?? null,
          record.projectPath ?? null,
          record.relativePath,
          record.absolutePath,
          record.kind,
          record.mimeType,
          record.extension ?? null,
          record.byteLength,
          record.contentHash ?? null,
          record.origin,
          record.sourceOfTruth,
          record.createdAt,
          record.updatedAt,
          record.lastSeenAt ?? null,
          record.deletedAt ?? null,
          stringifyObject(record.metadata),
        )
    },

    getSourceResource(resourceId: string): SourceResourceRecord | null {
      const row = database
        .prepare(`
          SELECT resource_id as resourceId,
                 workspace_id as workspaceId,
                 project_path as projectPath,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 kind,
                 mime_type as mimeType,
                 extension,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 origin,
                 source_of_truth as sourceOfTruth,
                 created_at as createdAt,
                 updated_at as updatedAt,
                 last_seen_at as lastSeenAt,
                 deleted_at as deletedAt,
                 metadata
          FROM resource_records
          WHERE resource_id = ?
        `)
        .get(resourceId) as (Omit<SourceResourceRecord, 'metadata'> & { metadata?: string | null }) | undefined

      return row ? mapSourceResourceRow(row) : null
    },

    findSourceResourceByAbsolutePath(absolutePath: string): SourceResourceRecord | null {
      const row = database
        .prepare(`
          SELECT resource_id as resourceId,
                 workspace_id as workspaceId,
                 project_path as projectPath,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 kind,
                 mime_type as mimeType,
                 extension,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 origin,
                 source_of_truth as sourceOfTruth,
                 created_at as createdAt,
                 updated_at as updatedAt,
                 last_seen_at as lastSeenAt,
                 deleted_at as deletedAt,
                 metadata
          FROM resource_records
          WHERE absolute_path = ?
          ORDER BY updated_at DESC, resource_id ASC
          LIMIT 1
        `)
        .get(absolutePath) as (Omit<SourceResourceRecord, 'metadata'> & { metadata?: string | null }) | undefined

      return row ? mapSourceResourceRow(row) : null
    },

    listSourceResources(input?: ListSourceResourcesInput): SourceResourceRecord[] {
      const conditions: string[] = []
      const values: Array<string | number | null> = []

      pushCondition(conditions, values, 'workspace_id = ?', input?.workspaceId)
      pushCondition(conditions, values, 'project_path = ?', input?.projectPath)
      pushCondition(conditions, values, 'kind = ?', input?.kind)
      pushCondition(conditions, values, 'origin = ?', input?.origin)
      pushCondition(conditions, values, 'source_of_truth = ?', input?.sourceOfTruth)

      if (!input?.includeDeleted) {
        conditions.push('deleted_at IS NULL')
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      return database
        .prepare(`
          SELECT resource_id as resourceId,
                 workspace_id as workspaceId,
                 project_path as projectPath,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 kind,
                 mime_type as mimeType,
                 extension,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 origin,
                 source_of_truth as sourceOfTruth,
                 created_at as createdAt,
                 updated_at as updatedAt,
                 last_seen_at as lastSeenAt,
                 deleted_at as deletedAt,
                 metadata
          FROM resource_records
          ${whereClause}
          ORDER BY updated_at DESC, created_at DESC, resource_id ASC
        `)
        .all(...values)
        .map((row) => mapSourceResourceRow(
          row as Omit<SourceResourceRecord, 'metadata'> & { metadata?: string | null },
        ))
    },

    markSourceResourceDeleted(resourceId: string, deletedAt: string): void {
      database
        .prepare('UPDATE resource_records SET deleted_at = ?, updated_at = ? WHERE resource_id = ?')
        .run(deletedAt, deletedAt, resourceId)
    },

    deleteSourceResource(resourceId: string): void {
      database.prepare('DELETE FROM resource_records WHERE resource_id = ?').run(resourceId)
    },

    upsertDerivedArtifact(record: DerivedArtifactRecord): void {
      database
        .prepare(`
          INSERT INTO derived_artifacts
            (artifact_id, resource_id, kind, format, relative_path, absolute_path, byte_length, content_hash, producer, producer_version, status, summary, metadata, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(artifact_id) DO UPDATE SET
            resource_id = excluded.resource_id,
            kind = excluded.kind,
            format = excluded.format,
            relative_path = excluded.relative_path,
            absolute_path = excluded.absolute_path,
            byte_length = excluded.byte_length,
            content_hash = excluded.content_hash,
            producer = excluded.producer,
            producer_version = excluded.producer_version,
            status = excluded.status,
            summary = excluded.summary,
            metadata = excluded.metadata,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at
        `)
        .run(
          record.artifactId,
          record.resourceId,
          record.kind,
          record.format,
          record.relativePath ?? null,
          record.absolutePath ?? null,
          record.byteLength ?? null,
          record.contentHash ?? null,
          record.producer,
          record.producerVersion ?? null,
          record.status,
          record.summary ?? null,
          stringifyObject(record.metadata),
          record.createdAt,
          record.updatedAt,
        )
    },

    getDerivedArtifact(artifactId: string): DerivedArtifactRecord | null {
      const row = database
        .prepare(`
          SELECT artifact_id as artifactId,
                 resource_id as resourceId,
                 kind,
                 format,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 producer,
                 producer_version as producerVersion,
                 status,
                 summary,
                 metadata,
                 created_at as createdAt,
                 updated_at as updatedAt
          FROM derived_artifacts
          WHERE artifact_id = ?
        `)
        .get(artifactId) as (Omit<DerivedArtifactRecord, 'metadata'> & { metadata?: string | null }) | undefined

      return row ? mapDerivedArtifactRow(row) : null
    },

    getLatestDerivedArtifact(
      resourceId: string,
      kind?: ListDerivedArtifactsInput['kind'],
    ): DerivedArtifactRecord | null {
      const conditions = ['resource_id = ?']
      const values: Array<string | number | null> = [resourceId]

      if (kind) {
        conditions.push('kind = ?')
        values.push(kind)
      }

      const row = database
        .prepare(`
          SELECT artifact_id as artifactId,
                 resource_id as resourceId,
                 kind,
                 format,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 producer,
                 producer_version as producerVersion,
                 status,
                 summary,
                 metadata,
                 created_at as createdAt,
                 updated_at as updatedAt
          FROM derived_artifacts
          WHERE ${conditions.join(' AND ')}
          ORDER BY updated_at DESC, created_at DESC, artifact_id ASC
          LIMIT 1
        `)
        .get(...values) as (Omit<DerivedArtifactRecord, 'metadata'> & { metadata?: string | null }) | undefined

      return row ? mapDerivedArtifactRow(row) : null
    },

    listDerivedArtifacts(input?: ListDerivedArtifactsInput): DerivedArtifactRecord[] {
      const conditions: string[] = []
      const values: Array<string | number | null> = []

      pushCondition(conditions, values, 'resource_id = ?', input?.resourceId)
      pushCondition(conditions, values, 'kind = ?', input?.kind)
      pushCondition(conditions, values, 'status = ?', input?.status)
      pushCondition(conditions, values, 'producer = ?', input?.producer)

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      return database
        .prepare(`
          SELECT artifact_id as artifactId,
                 resource_id as resourceId,
                 kind,
                 format,
                 relative_path as relativePath,
                 absolute_path as absolutePath,
                 byte_length as byteLength,
                 content_hash as contentHash,
                 producer,
                 producer_version as producerVersion,
                 status,
                 summary,
                 metadata,
                 created_at as createdAt,
                 updated_at as updatedAt
          FROM derived_artifacts
          ${whereClause}
          ORDER BY updated_at DESC, created_at DESC, artifact_id ASC
        `)
        .all(...values)
        .map((row) => mapDerivedArtifactRow(
          row as Omit<DerivedArtifactRecord, 'metadata'> & { metadata?: string | null },
        ))
    },

    deleteDerivedArtifact(artifactId: string): void {
      database.prepare('DELETE FROM derived_artifacts WHERE artifact_id = ?').run(artifactId)
    },

    deleteDerivedArtifactsByResource(resourceId: string): void {
      database.prepare('DELETE FROM derived_artifacts WHERE resource_id = ?').run(resourceId)
    },

    upsertExtractionJob(record: ExtractionJobRecord): void {
      database
        .prepare(`
          INSERT INTO extraction_jobs
            (job_id, resource_id, job_kind, status, requested_by, request_context, toolchain, input_snapshot, output_artifact_ids, progress, message, error_code, error_message, created_at, started_at, finished_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(job_id) DO UPDATE SET
            resource_id = excluded.resource_id,
            job_kind = excluded.job_kind,
            status = excluded.status,
            requested_by = excluded.requested_by,
            request_context = excluded.request_context,
            toolchain = excluded.toolchain,
            input_snapshot = excluded.input_snapshot,
            output_artifact_ids = excluded.output_artifact_ids,
            progress = excluded.progress,
            message = excluded.message,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            created_at = excluded.created_at,
            started_at = excluded.started_at,
            finished_at = excluded.finished_at,
            updated_at = excluded.updated_at
        `)
        .run(
          record.jobId,
          record.resourceId,
          record.jobKind,
          record.status,
          record.requestedBy,
          record.requestContext ?? null,
          record.toolchain ?? null,
          stringifyObject(record.inputSnapshot),
          stringifyStringArray(record.outputArtifactIds),
          record.progress ?? null,
          record.message ?? null,
          record.errorCode ?? null,
          record.errorMessage ?? null,
          record.createdAt,
          record.startedAt ?? null,
          record.finishedAt ?? null,
          record.updatedAt,
        )
    },

    getExtractionJob(jobId: string): ExtractionJobRecord | null {
      const row = database
        .prepare(`
          SELECT job_id as jobId,
                 resource_id as resourceId,
                 job_kind as jobKind,
                 status,
                 requested_by as requestedBy,
                 request_context as requestContext,
                 toolchain,
                 input_snapshot as inputSnapshot,
                 output_artifact_ids as outputArtifactIds,
                 progress,
                 message,
                 error_code as errorCode,
                 error_message as errorMessage,
                 created_at as createdAt,
                 started_at as startedAt,
                 finished_at as finishedAt,
                 updated_at as updatedAt
          FROM extraction_jobs
          WHERE job_id = ?
        `)
        .get(jobId) as (Omit<ExtractionJobRecord, 'inputSnapshot' | 'outputArtifactIds'> & {
          inputSnapshot?: string | null
          outputArtifactIds?: string | null
        }) | undefined

      return row ? mapExtractionJobRow(row) : null
    },

    getLatestExtractionJob(
      resourceId: string,
      jobKind?: ListExtractionJobsInput['jobKind'],
    ): ExtractionJobRecord | null {
      const conditions = ['resource_id = ?']
      const values: Array<string | number | null> = [resourceId]

      if (jobKind) {
        conditions.push('job_kind = ?')
        values.push(jobKind)
      }

      const row = database
        .prepare(`
          SELECT job_id as jobId,
                 resource_id as resourceId,
                 job_kind as jobKind,
                 status,
                 requested_by as requestedBy,
                 request_context as requestContext,
                 toolchain,
                 input_snapshot as inputSnapshot,
                 output_artifact_ids as outputArtifactIds,
                 progress,
                 message,
                 error_code as errorCode,
                 error_message as errorMessage,
                 created_at as createdAt,
                 started_at as startedAt,
                 finished_at as finishedAt,
                 updated_at as updatedAt
          FROM extraction_jobs
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, updated_at DESC, job_id ASC
          LIMIT 1
        `)
        .get(...values) as (Omit<ExtractionJobRecord, 'inputSnapshot' | 'outputArtifactIds'> & {
          inputSnapshot?: string | null
          outputArtifactIds?: string | null
        }) | undefined

      return row ? mapExtractionJobRow(row) : null
    },

    listExtractionJobs(input?: ListExtractionJobsInput): ExtractionJobRecord[] {
      const conditions: string[] = []
      const values: Array<string | number | null> = []

      pushCondition(conditions, values, 'resource_id = ?', input?.resourceId)
      pushCondition(conditions, values, 'job_kind = ?', input?.jobKind)
      pushCondition(conditions, values, 'status = ?', input?.status)
      pushCondition(conditions, values, 'requested_by = ?', input?.requestedBy)

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      const limitClause = input?.limit ? `LIMIT ${Math.max(1, Math.trunc(input.limit))}` : ''
      return database
        .prepare(`
          SELECT job_id as jobId,
                 resource_id as resourceId,
                 job_kind as jobKind,
                 status,
                 requested_by as requestedBy,
                 request_context as requestContext,
                 toolchain,
                 input_snapshot as inputSnapshot,
                 output_artifact_ids as outputArtifactIds,
                 progress,
                 message,
                 error_code as errorCode,
                 error_message as errorMessage,
                 created_at as createdAt,
                 started_at as startedAt,
                 finished_at as finishedAt,
                 updated_at as updatedAt
          FROM extraction_jobs
          ${whereClause}
          ORDER BY created_at DESC, updated_at DESC, job_id ASC
          ${limitClause}
        `)
        .all(...values)
        .map((row) => mapExtractionJobRow(
          row as Omit<ExtractionJobRecord, 'inputSnapshot' | 'outputArtifactIds'> & {
            inputSnapshot?: string | null
            outputArtifactIds?: string | null
          },
        ))
    },

    deleteExtractionJob(jobId: string): void {
      database.prepare('DELETE FROM extraction_jobs WHERE job_id = ?').run(jobId)
    },

    deleteExtractionJobsByResource(resourceId: string): void {
      database.prepare('DELETE FROM extraction_jobs WHERE resource_id = ?').run(resourceId)
    },

    upsertResourceUsage(record: ResourceUsageRecord): void {
      database
        .prepare(`
          INSERT INTO resource_usages
            (usage_id, resource_id, owner_type, owner_id, usage_kind, block_id, created_at, updated_at, metadata)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(usage_id) DO UPDATE SET
            resource_id = excluded.resource_id,
            owner_type = excluded.owner_type,
            owner_id = excluded.owner_id,
            usage_kind = excluded.usage_kind,
            block_id = excluded.block_id,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            metadata = excluded.metadata
        `)
        .run(
          record.usageId,
          record.resourceId,
          record.ownerType,
          record.ownerId,
          record.usageKind,
          record.blockId ?? null,
          record.createdAt,
          record.updatedAt,
          stringifyObject(record.metadata),
        )
    },

    listResourceUsages(input?: ListResourceUsagesInput): ResourceUsageRecord[] {
      const conditions: string[] = []
      const values: Array<string | number | null> = []

      pushCondition(conditions, values, 'resource_id = ?', input?.resourceId)
      pushCondition(conditions, values, 'owner_type = ?', input?.ownerType)
      pushCondition(conditions, values, 'owner_id = ?', input?.ownerId)
      pushCondition(conditions, values, 'usage_kind = ?', input?.usageKind)

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      return database
        .prepare(`
          SELECT usage_id as usageId,
                 resource_id as resourceId,
                 owner_type as ownerType,
                 owner_id as ownerId,
                 usage_kind as usageKind,
                 block_id as blockId,
                 created_at as createdAt,
                 updated_at as updatedAt,
                 metadata
          FROM resource_usages
          ${whereClause}
          ORDER BY updated_at DESC, created_at DESC, usage_id ASC
        `)
        .all(...values)
        .map((row) => mapResourceUsageRow(
          row as Omit<ResourceUsageRecord, 'metadata'> & { metadata?: string | null },
        ))
    },

    deleteResourceUsage(usageId: string): void {
      database.prepare('DELETE FROM resource_usages WHERE usage_id = ?').run(usageId)
    },

    deleteResourceUsagesByOwner(ownerType: ResourceUsageRecord['ownerType'], ownerId: string): void {
      database.transaction(() => {
        database.prepare('DELETE FROM resource_usages WHERE owner_type = ? AND owner_id = ?').run(ownerType, ownerId)
        database.prepare('DELETE FROM resource_usage_projections WHERE owner_type = ? AND owner_id = ?').run(ownerType, ownerId)
      })()
    },

    replaceResourceUsageProjection(ownerType: ResourceUsageRecord['ownerType'], ownerId: string, fingerprint: string, project: () => void): void {
      database.transaction(() => {
        const applied = database.prepare('SELECT fingerprint FROM resource_usage_projections WHERE owner_type = ? AND owner_id = ?')
          .get(ownerType, ownerId) as { fingerprint: string } | undefined
        if (applied?.fingerprint === fingerprint) return
        database.prepare('DELETE FROM resource_usages WHERE owner_type = ? AND owner_id = ?').run(ownerType, ownerId)
        project()
        database.prepare(`INSERT INTO resource_usage_projections (owner_type, owner_id, fingerprint) VALUES (?, ?, ?)
          ON CONFLICT (owner_type, owner_id) DO UPDATE SET fingerprint = excluded.fingerprint`).run(ownerType, ownerId, fingerprint)
      })()
    },
  }
}

export type ResourceIndexStore = ReturnType<typeof createResourceIndexStore>

export function getResourceIndexStore(): ResourceIndexStore {
  return createResourceIndexStore(getDb())
}

export function initResourceIndexStore(): void {
  getResourceIndexStore()
}
