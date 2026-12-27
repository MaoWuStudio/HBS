// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { sceneFormat, sceneResourceUris, type ScenePacket } from '@shared/workspace/scenePreview'
import { resolvePathWithinToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { captureHostReadableFileIdentity, hostReadableFileRevision } from '../../sandbox/filesystem/host-authorized-file-mutation'
import { withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'

const readBytes = promisify(readFile)
/** Resolve every buffer and image through the same workspace authority as the model. */
export async function readWorkspaceScene(context: ToolExecutionContext, relativePath: string, expected?: unknown): Promise<ScenePacket> {
  const format = sceneFormat(relativePath)
  if (!format) throw new Error('scene_format_unsupported')
  const hash = createHash('sha256')
  async function load(file: string, expectedRevision?: unknown) {
    const target = resolvePathWithinToolExecutionContext(context, file, 'read')
    const identity = captureHostReadableFileIdentity({ context, target })
    const revision = hostReadableFileRevision(identity)
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error('scene_version_changed')
    const bytes = await withCheckedHostReadableFileAsync({ context, target, expectedIdentity: identity,
      read: ({ descriptor }) => readBytes(descriptor) })
    hash.update(revision)
    return { revision, bytes }
  }
  const { revision, bytes } = await load(relativePath, expected)
  const resources: ScenePacket['resources'] = []
  if (format === 'glb' || format === 'gltf') {
    for (const uri of sceneResourceUris(bytes, format === 'glb')) {
      if (context.workspaceId?.startsWith('session-directory:')) throw new Error('scene_external_resource')
      const child = await load(path.join(path.dirname(relativePath), decodeURIComponent(uri)))
      resources.push({ uri, bytes: child.bytes })
    }
  }
  return { format, revision, bytes, resources, bundleRevision: hash.digest('hex') }
}
