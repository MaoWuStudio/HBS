// SPDX-License-Identifier: MPL-2.0
import { validateGeneratedGlb } from '@shared/workspace/scenePreview'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { HbsPluginMediaReceipt, HbsPluginServiceEvent } from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import { inspectMcpServer } from '../tools/mcp/mcp-server-inspector'
import { ensureExtensionDirectory, openExtensionFile, renameExtensionPath, requireExtensionDirectory } from './extension-files'

export function safeMediaName(value: unknown): string {
  if (typeof value !== 'string' || !value || /[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(value) || value.includes('..') || /^[.]|[. ]$/u.test(value)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value)) throw new Error('Invalid plugin media file name.')
  return value
}

const formats = [
  ['model/gltf-binary', 'glb', (b: Buffer) => b.length >= 20 && b.toString('ascii', 0, 4) === 'glTF' && b.readUInt32LE(4) === 2],
  ['image/png', 'png', (b: Buffer) => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
  ['image/jpeg', 'jpg', (b: Buffer) => b.subarray(0, 3).toString('hex') === 'ffd8ff'],
  ['image/webp', 'webp', (b: Buffer) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
  ['image/gif', 'gif', (b: Buffer) => /^GIF8[79]a/u.test(b.toString('latin1', 0, 6))],
  ['image/svg+xml', 'svg', (b: Buffer) => /^\s*(?:<\?xml[^?]*\?>\s*)?<svg(?:\s|>)/u.test(b.toString('utf8'))],
  ['audio/wav', 'wav', (b: Buffer) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE'],
  ['audio/mpeg', 'mp3', (b: Buffer) => b.toString('latin1', 0, 3) === 'ID3' || b[0] === 255 && (b[1] & 224) === 224],
  ['audio/ogg', 'ogg', (b: Buffer) => b.toString('latin1', 0, 4) === 'OggS'],
  ['video/quicktime', 'mov', (b: Buffer) => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(b.toString('latin1', 4, 8))],
  ['video/x-matroska', 'mkv', (b: Buffer) => b.subarray(0, 4).toString('hex') === '1a45dfa3'],
  ['audio/mp4', 'm4a', (b: Buffer) => b.toString('latin1', 4, 8) === 'ftyp'],
  ['audio/aac', 'aac', (b: Buffer) => b.toString('latin1', 0, 4) === 'ADIF' || b[0] === 0xff && (b[1] & 0xf0) === 0xf0],
  ['audio/flac', 'flac', (b: Buffer) => b.toString('latin1', 0, 4) === 'fLaC'],
  ['video/mp4', 'mp4', (b: Buffer) => b.toString('latin1', 4, 8) === 'ftyp'],
  ['video/webm', 'webm', (b: Buffer) => b.subarray(0, 4).toString('hex') === '1a45dfa3'],
] as const

export function validateKnownMediaBytes(bytes: Buffer, mime: string) {
  const base = mime.split(';')[0]!.trim().toLowerCase()
  const format = formats.find(([type]) => type === base || base === 'audio/webm' && type === 'video/webm' || base === 'audio/mp4' && type === 'video/mp4')
  if (format && !format[2](bytes)) throw new Error('Media type does not match the file.')
}

export function mediaMime(name: string) {
  const suffix = path.extname(name).slice(1).toLowerCase()
  return formats.find(([, ext]) => ext === (suffix === 'jpeg' ? 'jpg' : suffix))?.[0]
}

export function decodePluginMedia(value: unknown) {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw new Error('Invalid base64 media.')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64').replace(/=+$/u, '') !== value.replace(/=+$/u, '')) throw new Error('Invalid base64 media.')
  return bytes
}

export async function writePluginMedia(root: string, installationId: string, bytes: Buffer, mimeType: unknown, assertCurrent: () => void): Promise<HbsPluginMediaReceipt> {
  const format = formats.find(([mime]) => mime === mimeType)
  if (!format || !format[2](bytes)) throw new Error('Media type does not match the file.')
  if (format[0] === 'model/gltf-binary') validateGeneratedGlb(bytes)
  const mediaId = createHash('sha256').update(bytes).digest('hex')
  const fileName = mediaId + '.' + format[1]
  const anchor = await requireExtensionDirectory(root)
  let directory = anchor
  for (const part of ['data', installationId, 'mcp', 'media']) {
    directory = path.join(directory, part)
    assertCurrent()
    await ensureExtensionDirectory(directory, anchor)
  }
  const temporary = path.join(directory, '.write-' + randomUUID())
  await fs.writeFile(temporary, bytes, { flag: 'wx' })
  try {
    await requireExtensionDirectory(directory, anchor)
    await renameExtensionPath(temporary, path.join(directory, fileName), assertCurrent)
  } finally { await fs.rm(temporary, { force: true }) }
  return { mediaId, fileName, mimeType: format[0], byteLength: bytes.byteLength, url: '/__plugin-data/media/' + fileName }
}

export function openPluginMedia(root: string, installationId: string, name: string) {
  return openExtensionFile(root, ['data', installationId, 'mcp', 'media', safeMediaName(name)].join('/'))
}

export async function callPluginService(input: {
  server: string; serverId: string; installationId: string; readOnly: boolean; readOnlyTools?: readonly string[]; signal: AbortSignal
  fileLeases?(): ReturnType<import('./extension-file-leases').ExtensionFileLeases['metadata']>
  workspaceSlots?(): ReturnType<typeof import('./extension-workspace-files').pluginWorkspaceMetadata>
  background?: { runId:string; taskId:string }
  tool: unknown; args: unknown; assertCurrent(): void; publish(event: HbsPluginServiceEvent): void
}) {
  const { tool, args = {} } = input
  if (typeof tool !== 'string' || !tool.trim() || !isJsonObject(args)) throw new Error('Invalid service tool request.')
  const { createHostMcpAssetProvenance, resolveHostMcpServerToolBinding, revalidateHostMcpServerToolBinding }
    = await import('../harness/mcp/mcp-host-asset-registry')
  input.assertCurrent()
  const sessionId = 'extension-service:' + input.installationId
  const binding = resolveHostMcpServerToolBinding({ serverId: input.serverId, sessionId })
  let assertMountsCurrent: (() => void) | undefined
  const current = () => { input.assertCurrent(); assertMountsCurrent?.(); if (binding.asset.metadata?.extensionId !== input.installationId || !binding.asset.enabled || !revalidateHostMcpServerToolBinding(binding)) throw new Error('Plugin service binding expired.') }
  const options = { signal: input.signal, hostAssetProvenance: createHostMcpAssetProvenance(binding), session: {
    sessionId, identity: sessionId, isCurrent: () => { try { current(); return true } catch { return false } },
  } }
  current()
  if (input.readOnly && !input.readOnlyTools?.includes(tool)) {
    const inspection = await inspectMcpServer(binding.asset, { ...options, assertCurrent: current, discoverPrompts: false, discoverResources: false })
    if (!inspection.ok) throw new Error(inspection.errors.join('\n') || 'Plugin service discovery failed.')
    if (!inspection.tools.some(item => item.name === tool && item.annotations?.readOnlyHint === true)) throw new Error('Tool requires write access.')
  }
  current()
  const sanitized = { ...args }
  delete sanitized.hbsFileLeases
  delete sanitized.hbsWorkspaceSlots
  if (isJsonObject(sanitized._meta)) {
    const meta = { ...sanitized._meta }
    delete meta.hbsFileLeases
    delete meta.hbsWorkspaceSlots
    sanitized._meta = meta
  }
  const stdio = binding.asset.transport === 'stdio'
  const slots = stdio ? await input.workspaceSlots?.() : undefined
  const fileLeases = stdio ? await input.fileLeases?.() : undefined
  assertMountsCurrent = slots?.assertCurrent
  current()
  const result = await callManagedMcpTool(binding.asset, tool, sanitized, { ...options, requestMeta: { ...(input.background && { hbsBackgroundTask:input.background }),
    ...(stdio && { hbsFileLeases: fileLeases ?? [], hbsWorkspaceSlots: slots?.metadata ?? { slotIds: [], projects: [] } }) } })
  current()
  if (!result.ok) throw new Error(result.errors.join('\n') || 'Plugin service call failed.')
  const response = result.result
  const content = isJsonObject(response) ? response.structuredContent : undefined
  if (!result.isError && isJsonObject(content) && Array.isArray(content._hbsEvents)) {
    for (const event of content._hbsEvents) {
      if (!isJsonObject(event) || typeof event.topic !== 'string' || !event.topic || !Object.hasOwn(event, 'payload')) continue
      if (event.revision !== undefined && typeof event.revision !== 'number') continue
      input.publish({ server: input.server, topic: event.topic, payload: event.payload, ...(typeof event.revision === 'number' ? { revision: event.revision } : {}) })
    }
  }
  return response
}
