// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import type { AppConfig } from '../config/config-store'
import { openChatStoredFile } from '../persistence/chat-stored-file'
import { readSessionFileAttachment } from '../persistence/database/session-file-attachments'
import { issueMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { revalidateMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { resolveMainHbsSessionWorkspaceBinding } from '../tools/permissions/session-workspace-root-selection'
import { getWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-port'

export async function prepareVoiceReferenceAudio(filename: string, sessionId: string | undefined, config: AppConfig,
  metadata: Record<string,unknown> | null, signal?: AbortSignal) {
  if (!sessionId) throw new Error('参考音频需要当前会话。')
  if (isChatAttachmentReadAddress(filename)) {
    const file = readSessionFileAttachment(sessionId, filename)
    if (!file.storedFile || !file.mimeType?.startsWith('audio/')) throw new Error('请选择会话中的音频原件。')
    const opened = await openChatStoredFile(file.storedFile)
    return { absolutePath: opened.absolutePath, dispose: () => opened.handle.close() }
  }
  const binding = resolveMainHbsSessionWorkspaceBinding({ sessionId, allowSessionDirectory:true, registeredWorkspaces:config.workspaces ?? [],
    workspaceCollectionId:metadata?.preferredWorkspaceCollectionId, workspaceCollections:config.workspaceCollections,
    legacyRootSelectorToken:metadata?.preferredWorkspaceId, legacyPathSelectors:[metadata?.preferredWorkspacePath,metadata?.preferredProjectPath] })
  if (!binding) throw new Error('参考音频不可用。')
  const authority = getWorkspaceFilesystemAuthorityPort()
  for (const root of binding.roots) {
    const context = issueMainWorkspaceToolExecutionContext({ sessionId, workspaceId:root.workspaceId,rootPath:root.canonicalPath,accessMode:'read-only',
      revalidateRegistration:() => revalidateMainHbsWorkspaceBinding(binding) })
    try {
      const source = authority.resolvePathWithinToolExecutionContext(context, filename, 'read')
      const identity = authority.captureHostReadableFileIdentity({ context,target:source })
      return await authority.createHostReadableFileSnapshot({ context,source,expectedSourceIdentity:identity,maxBytes:Number(identity.byteLength),
        fileExtension:path.extname(filename), ...(signal && {signal}) })
    } catch { signal?.throwIfAborted() } finally { releaseMainWorkspaceToolExecutionContext(context) }
  }
  throw new Error('参考音频不可用。')
}

/** Resolve only the user's saved workspace reference, never a path from a tool or a remote session. */
export async function readLiveVoiceReference(
  filename: string | undefined, sessionId: string | undefined, config: AppConfig,
  metadata: Record<string, unknown> | null, signal: AbortSignal,
) {
  if (!filename) return
  if (!path.isAbsolute(filename)) throw new Error('MAP 参考音频需要当前工作区内 WAV 文件的绝对路径。')
  const file = await prepareVoiceReferenceAudio(filename, sessionId, config, metadata, signal)
  try {
    const wav = await readFile(file.absolutePath, { signal })
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE'
      || wav.toString('ascii', 12, 16) !== 'fmt ' || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000) {
      throw new Error('请使用 16 kHz 单声道 WAV 参考音频。')
    }
    return wav.toString('base64')
  } finally { await file.dispose() }
}
