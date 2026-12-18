// SPDX-License-Identifier: MPL-2.0
import { validateGeneratedGlb } from '@shared/workspace/scenePreview'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HbsPluginModalityProvider } from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import type { JsonObject } from '@hongbaoshu/harness-core'
import { getExtensionManager } from './extension-manager-instance'
import { pluginMcpId } from './extension-mcp'
import { createHostMcpAssetProvenance, resolveHostMcpServerToolBinding, revalidateHostMcpServerToolBinding } from '../harness/mcp/mcp-host-asset-registry'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import { decodePluginMedia, mediaMime, validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { openExtensionFile } from './extension-files'

type Kind = HbsPluginModalityProvider['modalities'][number]
export function modalityProviderCandidates(kind: Kind) {
  const manager = getExtensionManager()
  return manager.readWorkbenchInstallations().flatMap(item => {
    if (!item.installed || !item.enabled || !item.manifest.contributes.modalityProviders?.length) return []
    try {
      const keys = manager.ownedServiceKeys(item.id)
      return item.manifest.contributes.modalityProviders.filter(p => p.modalities.includes(kind) && keys.includes(p.mcpServer))
        .map(provider => ({ channelId: 'plugin:' + item.manifest.id + ':' + provider.id, installationId: item.id, provider }))
    } catch { return [] }
  })
}

/** This only inspects the binding. No server process, credentials or tool calls are acquired. */
export function pluginModalityIssue(kind: Kind, channelId: string, model?: string, files: readonly string[] = []) {
  const matches = modalityProviderCandidates(kind).filter(item => item.channelId === channelId)
  if (matches.length !== 1) return 'missing_channel'
  const { installationId, provider } = matches[0]
  if (model && provider.models?.length && !provider.models.some(entry =>
    entry.id === model && (!entry.modalities || entry.modalities.includes(kind)))) return 'missing_model'
  if (files.some(key => key === 'firstFrame' || key === 'lastFrame') && provider.capabilities?.firstLastFrameVideo === false ||
    files.some(key => key === 'sourceImage' || key.startsWith('reference') && key !== 'referenceAudio') && provider.capabilities?.imageReferences === false ||
    files.includes('referenceAudio') && provider.capabilities?.voiceCloning === false) return 'unsupported_input'
  try {
    const { asset } = resolveHostMcpServerToolBinding({ sessionId: 'extension-modality:' + installationId, serverId: pluginMcpId(installationId, provider.mcpServer) })
    if (!asset.enabled || asset.metadata?.extensionId !== installationId) return 'missing_channel'
    if (files.length && asset.transport !== 'stdio') return 'unsupported_input'
  } catch { return 'missing_channel' }
}

export interface GeneratedModalityFile {
  path: string
  mimeType: string
  byteLength: number
  poster?: { path: string; mimeType: string; byteLength: number }
}

async function copyGeneratedFile(directory: string, name: string, target: string, mimeType: string, family: string, signal: AbortSignal) {
  if (!mimeType.startsWith(family + '/') || !['model/gltf-binary','video/mp4','video/webm','video/quicktime','image/png','image/jpeg','image/webp','audio/wav','audio/mpeg','audio/ogg','audio/mp4','audio/flac','audio/aac'].includes(mimeType)) throw new Error('多模态输出类型无效。')
  const opened = await openExtensionFile(directory, name)
  try {
    const identity = await opened.handle.stat({ bigint: true })
    if (identity.nlink !== 1n || !identity.size) throw new Error('多模态输出文件无效。')
    const prefix = Buffer.alloc(64)
    const { bytesRead } = await opened.handle.read(prefix, 0, prefix.length, 0)
    validateKnownMediaBytes(prefix.subarray(0, bytesRead), mimeType)
    await fs.writeFile(target, opened.handle.createReadStream({ start: 0, autoClose: false }), { flag: 'wx', mode: 0o600, signal })
    const after = await opened.handle.stat({ bigint: true })
    if (after.ctimeNs !== identity.ctimeNs || after.size !== identity.size) throw new Error('多模态输出文件已变更。')
    return { path: target, mimeType, byteLength: Number(identity.size) }
  } finally { await opened.handle.close() }
}

export async function callModalityProvider<T>(input: {
  kind: Kind; channelId: string; args: JsonObject; files: Readonly<Record<string, string>>; signal: AbortSignal
  beforeSubmit?: () => void
}, consume: (metadata: Record<string, unknown>, media?: GeneratedModalityFile) => Promise<T>) {
  const issue = pluginModalityIssue(input.kind, input.channelId, typeof input.args.model === 'string' ? input.args.model : undefined, Object.keys(input.files))
  if (issue) throw new Error(issue)
  const candidate = modalityProviderCandidates(input.kind).find(item => item.channelId === input.channelId)
  if (!candidate) throw new Error('多模态提供方未启用。')
  const sessionId = 'extension-modality:' + candidate.installationId
  const binding = resolveHostMcpServerToolBinding({ sessionId, serverId: pluginMcpId(candidate.installationId, candidate.provider.mcpServer) })
  const current = () => binding.asset.enabled && binding.asset.metadata?.extensionId === candidate.installationId && revalidateHostMcpServerToolBinding(binding)
  if (!current()) throw new Error('多模态服务不可用。')
  input.signal.throwIfAborted()
  const local = binding.asset.transport === 'stdio'
  if (!local && Object.keys(input.files).length) throw new Error('远程服务不支持本地文件输入。')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-modality-'))
  const outputPath = path.join(directory, 'output')
  try {
    const inputFiles: Record<string,string> = {}
    for (const [key, source] of Object.entries(input.files)) {
      const filename = path.join(directory, 'input-' + Object.keys(inputFiles).length + path.extname(source))
      await fs.copyFile(source, filename, fs.constants.COPYFILE_EXCL)
      await fs.chmod(filename, 0o400)
      input.signal.throwIfAborted()
      inputFiles[key] = filename
    }
    input.signal.throwIfAborted()
    if (!current()) throw new Error('多模态服务已变更。')
    input.beforeSubmit?.()
    const response = await callManagedMcpTool(binding.asset, 'hbs_modality_' + input.kind, input.args, {
      signal: input.signal, hostAssetProvenance: createHostMcpAssetProvenance(binding), session: { sessionId, identity: sessionId, isCurrent: current },
      ...(local && { requestMeta: { hbsModalityIo: { inputFiles, outputPath, posterPath: path.join(directory, 'poster') } } }),
    })
    input.signal.throwIfAborted()
    if (!current() || !response.ok || response.isError || !isJsonObject(response.result)) throw new Error('多模态服务调用失败。')
    const metadata = response.result.structuredContent
    if (!isJsonObject(metadata)) throw new Error('多模态响应无效。')
    if (input.kind === 'stt') return await consume(metadata)
    if (metadata.base64 !== undefined) await fs.writeFile(outputPath, decodePluginMedia(metadata.base64), { flag: 'wx', mode: 0o600 })
    const filename = local && typeof metadata.mediaPath === 'string' ? path.resolve(directory, metadata.mediaPath) : outputPath
    if (path.dirname(filename) !== directory) throw new Error('多模态输出路径无效。')
    const mimeType = typeof metadata.mimeType === 'string' ? metadata.mimeType : mediaMime(filename)
    if (!mimeType) throw new Error('多模态输出类型无效。')
    const copy = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-generated-'))
    try {
      const file: GeneratedModalityFile = await copyGeneratedFile(directory, path.basename(filename), path.join(copy,'media'), mimeType,
        input.kind === 'tts' ? 'audio' : input.kind === 'model3d' ? 'model' : input.kind, input.signal)
      if (input.kind === 'model3d') validateGeneratedGlb(await fs.readFile(file.path, { signal: input.signal }))
      if (input.kind === 'video' && typeof metadata.posterPath === 'string') {
        const poster = path.resolve(directory, metadata.posterPath)
        if (path.dirname(poster) !== directory) throw new Error('视频封面路径无效。')
        file.poster = await copyGeneratedFile(directory, path.basename(poster), path.join(copy,'poster'),
          typeof metadata.posterMimeType === 'string' ? metadata.posterMimeType : mediaMime(poster) ?? 'image/png', 'image', input.signal)
      }
      if (!current()) throw new Error('多模态服务已变更。')
      input.signal.throwIfAborted()
      return await consume(metadata, file)
    } finally { await fs.rm(copy, { recursive: true, force: true }) }
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
}
