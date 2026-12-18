// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { ChatAttachmentSource, ChatFileMetadata } from '@shared/chat/chatAttachmentSource'
import type { ChatUserTurnDraftAttachment, ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { withCheckedHostReadableFile, withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'
import { captureHostReadableFileIdentity, hostReadableFileRevision } from '../../sandbox/filesystem/host-authorized-file-mutation'
import { discardUnpublishedChatStoredFile, retainChatStoredFile } from '../../persistence/chat-stored-file'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { createWorkspaceFileCodec, type WorkspaceFileCodecPort } from './workspace-file-codec'

interface ChatFileReadInput {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  codec: Pick<WorkspaceFileCodecPort, 'detectMimeType' | 'inferFileKind' | 'decodeText'>
}

function metadata(input: ChatFileReadInput, descriptor: number, byteLength: number): ChatFileMetadata {
  const sample = Buffer.alloc(Math.min(byteLength, 512))
  const sampleBytes = fs.readSync(descriptor, sample, 0, sample.length, 0)
  const bytes = sample.subarray(0, sampleBytes)
  const mimeType = input.codec.detectMimeType(input.target.absolutePath, bytes)
  const kind = input.codec.inferFileKind(mimeType)
  const workspacePath = input.context.workspaceRoot ?? input.target.scopeRoot
  return {
    source: { workspacePath, relativePath: path.relative(workspacePath, input.target.absolutePath).replace(/\\/gu, '/') },
    name: path.basename(input.target.absolutePath),
    byteLength,
    mimeType,
    isText: kind === 'text' || mimeType === 'image/svg+xml'
      || (mimeType === 'application/octet-stream' && input.codec.decodeText(bytes) !== null),
  }
}

export function getChatFileMetadataAuthorized(input: ChatFileReadInput): ChatFileMetadata | null {
  try {
    const identity = captureHostReadableFileIdentity(input)
    return withCheckedHostReadableFile({
      context: input.context,
      target: input.target,
      expectedIdentity: identity,
      read: ({ descriptor, stats }) => ({ ...metadata(input, descriptor, stats.size), revision: hostReadableFileRevision(identity) }),
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

export function captureChatFileAttachmentAuthorized(input: ChatFileReadInput): ChatUserTurnDraftAttachment {
  return withCheckedHostReadableFile({
    context: input.context,
    target: input.target,
    read: ({ descriptor, stats }) => {
      const file = metadata(input, descriptor, stats.size)
      const image = (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(file.mimeType)
      const limit = image ? RUNTIME_PROMPT_IMAGE_MAX_BYTES : CHAT_USER_TURN_FILE_MAX_BYTES
      if (stats.size > limit) throw new Error(image ? 'chat_user_turn_image_bytes_exceeded' : 'chat_user_turn_file_bytes_exceeded')
      const bytes = Buffer.alloc(stats.size)
      let offset = 0
      while (offset < bytes.length) {
        const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset)
        if (!read) throw new Error('chat_attachment_source_changed')
        offset += read
      }
      return {
        type: image ? 'image' : 'file',
        name: file.name,
        mimeType: file.mimeType,
        content: bytes.toString('base64'),
        source: file.source,
      }
    },
  })
}

export async function retainChatFileAttachmentAuthorized(input: ChatFileReadInput): Promise<ChatUserTurnDraftAttachment> {
  let retained: ChatStoredFile | undefined
  try {
    return await withCheckedHostReadableFileAsync({
      context: input.context,
      target: input.target,
      read: async ({ descriptor, stats }) => {
        const file = metadata(input, descriptor, stats.size)
        if ((RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(file.mimeType) && stats.size <= RUNTIME_PROMPT_IMAGE_MAX_BYTES) return captureChatFileAttachmentAuthorized(input)
        retained = await retainChatStoredFile(descriptor, stats.size)
        return { type: 'file', name: file.name, mimeType: file.mimeType, source: file.source, content: '', storedFile: retained }
      },
    })
  } catch (error) {
    if (retained) await discardUnpublishedChatStoredFile(retained)
    throw error
  }
}

/** The pinned preload supplies this path only from a user-selected native File. */
export async function retainSelectedChatFileAttachment(sourcePath: string): Promise<ChatUserTurnDraftAttachment> {
  if (!path.isAbsolute(sourcePath)) throw new Error('chat_attachment_source_invalid')
  const filename = await fs.promises.realpath(sourcePath)
  const descriptor = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  let storedFile: ChatStoredFile | undefined
  try {
    const stats = await descriptor.stat({ bigint: true })
    if (!stats.isFile() || stats.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('chat_attachment_source_invalid')
    const sample = Buffer.alloc(512)
    const { bytesRead } = await descriptor.read(sample, 0, sample.length, 0)
    const codec = createWorkspaceFileCodec({ resolveWorkspacePath: () => { throw new Error('Selected file capture does not resolve workspace paths.') } })
    const mimeType = codec.detectMimeType(filename, sample.subarray(0, bytesRead))
    storedFile = await retainChatStoredFile(descriptor.fd, Number(stats.size))
    const current = await fs.promises.lstat(filename, { bigint: true })
    if (!current.isFile() || current.dev !== stats.dev || current.ino !== stats.ino || current.size !== stats.size
      || current.mtimeNs !== stats.mtimeNs || current.ctimeNs !== stats.ctimeNs) throw new Error('chat_attachment_source_changed')
    return { type: 'file', name: path.basename(sourcePath), mimeType, content: '', storedFile }
  } catch (error) {
    if (storedFile) await discardUnpublishedChatStoredFile(storedFile)
    throw error
  } finally {
    await descriptor.close()
  }
}

async function formatDirectoryQuote(input: {
  directoryPath: string
  displayPath: string
  labelName: string
  source?: ChatAttachmentSource
}): Promise<ChatUserTurnDraftQuote> {
  const entries = await fs.promises.readdir(input.directoryPath, { withFileTypes: true })
  const classified: Array<{ name: string; isDirectory: boolean }> = []
  for (const entry of entries) {
    let isDirectory = entry.isDirectory()
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = (await fs.promises.stat(path.join(input.directoryPath, entry.name))).isDirectory()
      } catch {
        isDirectory = false
      }
    }
    classified.push({ name: entry.name, isDirectory })
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  classified.sort((left, right) => (
    left.isDirectory === right.isDirectory
      ? collator.compare(left.name, right.name)
      : left.isDirectory ? -1 : 1
  ))
  const folderCount = classified.filter((entry) => entry.isDirectory).length
  const fileCount = classified.length - folderCount
  const header = `目录：${input.displayPath}（共 ${folderCount} 个子目录，${fileCount} 个文件）`
  const body = classified.length
    ? classified.map((entry) => entry.isDirectory ? `- [目录] ${entry.name}/` : `- [文件] ${entry.name}`).join('\n')
    : '（空目录）'
  return {
    sourceRole: 'user',
    scope: 'selection',
    sourceLabel: `${input.labelName}/`,
    ...(input.source ? { source: input.source } : {}),
    text: `${header}\n${body}`,
  }
}

function matchRegisteredWorkspaceSource(
  realDirectoryPath: string,
  workspaces: readonly { path: string }[],
): ChatAttachmentSource | undefined {
  let best: { root: string; relativePath: string } | undefined
  for (const workspace of workspaces) {
    if (!workspace.path.trim()) continue
    let root = workspace.path
    try {
      root = fs.realpathSync(workspace.path)
    } catch {
      root = path.resolve(workspace.path)
    }
    const compareLeft = process.platform === 'win32' ? root.toLowerCase() : root
    const compareRight = process.platform === 'win32' ? realDirectoryPath.toLowerCase() : realDirectoryPath
    if (compareRight === compareLeft) {
      return { workspacePath: workspace.path, relativePath: '.' }
    }
    const prefix = compareLeft.endsWith(path.sep) ? compareLeft : `${compareLeft}${path.sep}`
    if (!compareRight.startsWith(prefix)) continue
    const relativePath = path.relative(root, realDirectoryPath).replace(/\\/gu, '/')
    if (!relativePath || relativePath.startsWith('..')) continue
    if (!best || root.length > best.root.length) {
      best = { root: workspace.path, relativePath }
    }
  }
  return best ? { workspacePath: best.root, relativePath: best.relativePath } : undefined
}

/** Captures a user-selected or dropped directory into a structured composer quote; returns null when the path is not a directory. */
export async function captureChatDirectoryQuoteFromPath(
  sourcePath: string,
  registeredWorkspaces: readonly { path: string }[] = [],
): Promise<ChatUserTurnDraftQuote | null> {
  if (!path.isAbsolute(sourcePath)) throw new Error('chat_attachment_source_invalid')
  let realDirectoryPath: string
  let stats: fs.Stats
  try {
    realDirectoryPath = await fs.promises.realpath(sourcePath)
    stats = await fs.promises.stat(realDirectoryPath)
  } catch {
    return null
  }
  if (!stats.isDirectory()) return null
  const source = matchRegisteredWorkspaceSource(realDirectoryPath, registeredWorkspaces)
  const labelName = path.basename(sourcePath) || path.basename(realDirectoryPath) || realDirectoryPath
  const displayPath = source
    ? (source.relativePath === '.' ? labelName : source.relativePath)
    : realDirectoryPath
  return formatDirectoryQuote({ directoryPath: realDirectoryPath, displayPath, labelName, source })
}

export async function captureWorkspaceDirectoryQuoteAuthorized(input: {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
}): Promise<ChatUserTurnDraftQuote> {
  const stats = await fs.promises.stat(input.target.absolutePath)
  if (!stats.isDirectory()) throw new Error('chat_attachment_source_invalid')
  const workspacePath = input.context.workspaceRoot ?? input.target.scopeRoot
  const rawRelative = path.relative(workspacePath, input.target.absolutePath).replace(/\\/gu, '/')
  const relativePath = rawRelative || '.'
  const labelName = rawRelative ? path.basename(rawRelative) : (path.basename(workspacePath) || workspacePath)
  return formatDirectoryQuote({
    directoryPath: input.target.absolutePath,
    displayPath: rawRelative || labelName,
    labelName,
    source: { workspacePath, relativePath },
  })
}
