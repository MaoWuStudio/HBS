// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { getDb, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import type { AppConfig } from '../../config/config-store'
import { deliverArtifact } from '../workspace-files/deliver-artifact'
import { fingerprint } from './image-journal'
import { issueManagedGeneratedImageWriteLease } from './managed-generated-images-authority'
import type { ImageGenerationToolExecutionInput, ImageGenerationToolResultData } from './runtime-image-generation-service'

/** A missing route must not hide local results. Keep normal tool and workspace permissions. */
export function hasImageSteps(sessionId?: string) {
  if (!sessionId) return false
  try {
    const db = getDb()
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='generated_image_steps'").get()) return false
    return !!db.prepare("SELECT 1 FROM generated_image_steps WHERE session_id=? AND instance=? AND phase<>'failed' LIMIT 1")
      .get(sessionId, getSessionSecurityInstanceId(sessionId))
  } catch { return false }
}

export function recoverImageStep(input: ImageGenerationToolExecutionInput, id: string, config: AppConfig): ImageGenerationToolResultData {
  const journal = input.tracking?.transfer.journal
  if (!journal || (!/^[a-f0-9]{64}$/u.test(id) && id !== 'latest' && id !== 'latest_pending')) throw new Error('image_step_missing')
  const step = journal.recover(id)
  if (path.isAbsolute(step.target) || step.target.split(/[\\/]/u).includes('..')
      || !/\.(png|jpg|jpeg|gif|webp|svg|zip)$/iu.test(step.target)) throw new Error('image_step_target_invalid')
  const lease = step.managed ? issueManagedGeneratedImageWriteLease({
    sessionId: input.sessionId, relativeOutputPath: step.target, config,
  }) : undefined
  try {
    const context = lease?.context ?? input.executionContext
    const authority = input.filesystemAuthority
    const target = lease?.target ?? authority.resolvePathWithinToolExecutionContext(context, step.target, 'read')
    if (fingerprint(target.absolutePath) !== step.destination) throw new Error('image_step_destination_changed')
    let existing
    try {
      existing = authority.captureHostReadableFileIdentity({ context, target })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    input.signal?.throwIfAborted()
    if (existing) {
      const bytes = authority.readHostReadableFile({ context, target, expectedIdentity: existing, maxBytes: Number(existing.byteLength) })
      if (fingerprint(bytes) !== step.digest) throw new Error('image_step_output_changed')
    } else {
      if (!step.staged || (!lease && input.readOnlySandbox)) throw new Error('image_step_output_unavailable')
      const writable = lease?.target ?? authority.resolvePathWithinToolExecutionContext(context, step.target, 'write')
      authority.writeHostAuthorizedFile({ context, target: writable, expectedIdentity: null, content: step.staged,
        ...(!lease && input.onFileMutationTargetStart && { onTargetStart: input.onFileMutationTargetStart }) })
    }
    const delivery = deliverArtifact({ context, authority, args: { path: step.target } })
    journal.delivered(step.id, step.partial)
    const generation = step.generation && { ...step.generation, result: { ...step.generation.result, stepId: step.id, recovered: true } }
    return { ...delivery, status: 'completed', stepId: step.id, relativePath: step.target,
      artifact: { ...delivery.artifact, ...(generation && { generation }) },
      ...(step.files && { files: step.files, ...(step.expected && { expected: step.expected }) }),
      ...(step.partial && { partial: true, reasonCode: 'image_output_incomplete', message: '仅从本地恢复现有文件。原交付不完整或未通过规格核验，未重新请求。' }) }
  } finally { lease?.release() }
}
