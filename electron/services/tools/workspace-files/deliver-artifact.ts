// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sceneFormat } from '@shared/workspace/scenePreview'
import {
  isDeliveryMarkers, isDeliveryTime, ARTIFACT_DELIVERY_RESULT_TYPE,
  type ChatArtifactDeliveryResult,
  type ChatDeliveredArtifact,
} from '@shared/chat/chatArtifactDelivery'
import { detectPreviewMimeTypeFromSignature, inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { withCheckedHostReadableFile } from '../../sandbox/filesystem/host-authorized-file-read'
import { hostReadableFileRevision } from '../../sandbox/filesystem/host-authorized-file-mutation'
import { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector } from '../../workspace/files/workspace-text-codec'
import type { MainOwnedWorkspaceFilesystemAuthority } from './main-owned-workspace-capability-executor'

// Only the optional five-line card preview is bounded. The original file remains
// addressable regardless of its size and is never copied into the tool result.
const CARD_PREVIEW_BYTES = 16 * 1024

function artifactKind(filePath: string): ChatDeliveredArtifact['kind'] {
  if (sceneFormat(filePath)) return 'scene'
  const extension = path.extname(filePath).toLowerCase()
  if (['.md', '.markdown', '.mdx'].includes(extension)) return 'md'
  if (['.pdf', '.doc', '.docx', '.odt', '.rtf', '.txt'].includes(extension)) return 'doc'
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.tif', '.tiff', '.avif'].includes(extension)) return 'image'
  if (['.mp4', '.webm', '.mov', '.mkv', '.m4v', '.ogv'].includes(extension)) return 'video'
  if (['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus'].includes(extension)) return 'audio'
  return 'file'
}

function envelope(artifact: ChatDeliveredArtifact): ChatArtifactDeliveryResult {
  return { type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact }
}

/** Invoked after the normal Host tool admission and permission checks. */
export function deliverArtifact(input: {
  args: Readonly<Record<string, unknown>>
  context: Readonly<ToolExecutionContext>
  authority: Pick<MainOwnedWorkspaceFilesystemAuthority, 'resolvePathWithinToolExecutionContext' | 'captureHostReadablePathIdentity'>
  signal?: AbortSignal
}): ChatArtifactDeliveryResult {
  if (input.signal?.aborted) throw new Error('artifact_delivery_cancelled')
  if (typeof input.args.path !== 'string' || !input.args.path.trim()) throw new Error('artifact_delivery_path_required')
  if (input.args.name != null && typeof input.args.name !== 'string') throw new Error('artifact_delivery_name_invalid')
  const targetPath = input.args.path.trim()
  const name = typeof input.args.name === 'string' ? input.args.name.trim() : ''
  const { durationSec, markers, posterPath } = input.args
  if (durationSec !== undefined && !isDeliveryTime(durationSec) || markers !== undefined && !isDeliveryMarkers(markers)) throw new Error('artifact_delivery_metadata_invalid')
  let poster: Pick<ChatDeliveredArtifact, 'posterPath' | 'posterRevision'> | undefined
  if (posterPath !== undefined) {
    if (typeof posterPath !== 'string' || !posterPath.trim()) throw new Error('artifact_delivery_poster_invalid')
    const target = input.authority.resolvePathWithinToolExecutionContext(input.context, posterPath, 'read')
    const identity = input.authority.captureHostReadablePathIdentity({ context: input.context, target, allowedKinds: ['file'] })
    withCheckedHostReadableFile({ context: input.context, target, expectedIdentity: identity, read: ({ descriptor, stats }) => {
      const sample = Buffer.alloc(Math.min(stats.size, CARD_PREVIEW_BYTES))
      fs.readSync(descriptor, sample, 0, sample.length, 0)
      const mime = inferPreviewMimeTypeFromPath(target.absolutePath)
      const detected = detectPreviewMimeTypeFromSignature(sample)
      if (!(detected?.startsWith('image/') && detected === mime || mime === 'image/bmp' && sample.toString('ascii', 0, 2) === 'BM'
        || mime === 'image/svg+xml' && /^\s*(?:<\?xml[^?]*\?>\s*)?<svg(?:\s|>)/u.test(sample.toString('utf8')))) throw new Error('artifact_delivery_poster_invalid')
    } })
    poster = { posterPath: target.absolutePath, posterRevision: hostReadableFileRevision(identity) }
  }
  const media = { ...poster, ...(durationSec !== undefined && { durationSec }), ...(markers !== undefined && { markers }) }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(targetPath)) {
    const url = new URL(targetPath)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('artifact_delivery_url_unsupported')
    return envelope({
      id: `artifact-${createHash('sha256').update(url.href).digest('hex')}`,
      kind: 'web', ...media, path: url.href, name: name || url.hostname,
    })
  }
  const target = input.authority.resolvePathWithinToolExecutionContext(input.context, targetPath, 'read')
  const identity = input.authority.captureHostReadablePathIdentity({ context: input.context, target, allowedKinds: ['file'] })
  const kind = artifactKind(target.absolutePath)
  return withCheckedHostReadableFile({
    context: input.context,
    target,
    expectedIdentity: identity,
    validateResolvedPath: (resolvedPath) => {
      if (input.signal?.aborted) throw new Error('artifact_delivery_cancelled')
      input.authority.resolvePathWithinToolExecutionContext(input.context, resolvedPath.absolutePath, 'read')
    },
    read: ({ descriptor, stats, resolvedPath }) => {
      const revision = hostReadableFileRevision(identity)
      const artifact: ChatDeliveredArtifact = {
        id: `artifact-${createHash('sha256').update(`${resolvedPath.absolutePath}\0${revision}`).digest('hex')}`,
        kind, ...media,
        ...(kind === 'scene' && sceneFormat(resolvedPath.absolutePath) === 'glb' && { mimeType: 'model/gltf-binary' }),
        ...(kind === 'audio' || kind === 'video' ? { mimeType: inferPreviewMimeTypeFromPath(resolvedPath.absolutePath) } : {}),
        path: resolvedPath.absolutePath,
        name: name || path.basename(resolvedPath.absolutePath),
        ...(input.context.workspaceRoot ? { workspacePath: input.context.workspaceRoot } : {}),
        byteLength: stats.size,
        revision,
      }
      if (kind === 'md' || path.extname(target.absolutePath).toLowerCase() === '.txt') {
        const buffer = Buffer.alloc(Math.min(stats.size, CARD_PREVIEW_BYTES))
        const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0)
        const prefix = buffer.subarray(0, bytes)
        const complete = bytes === stats.size
        const detector = createWorkspaceTextEncodingDetector(prefix)
        detector.write(prefix)
        const encoding = detector.end({ complete })
        // Preview decoding never changes or blocks delivery of the original.
        if (encoding) {
          const text = createWorkspaceTextDecoder(encoding).decode(prefix, { stream: !complete })
          artifact.previewText = text.split(/\r\n|\n|\r/u).slice(0, 5).join('\n')
          if (complete) artifact.lineCount = text ? text.split(/\r\n|\n|\r/u).length - (/\r?\n$/u.test(text) ? 1 : 0) : 0
        }
      }
      return envelope(artifact)
    },
  })
}
