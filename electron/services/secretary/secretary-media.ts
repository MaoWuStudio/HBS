// SPDX-License-Identifier: MPL-2.0
import { shell } from 'electron'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { HbsAssistantAttachment } from '@hongbaoshu/frontend-api/plugin'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { collectChatDeliveredArtifacts, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { getMessagesByIds } from '../persistence/database/app-database'
import { projectRendererHistoryMessage } from '../persistence/renderer-message-page-read-model'
import { discardUnpublishedChatStoredFile, openChatStoredFile, retainChatStoredFile } from '../persistence/chat-stored-file'
import { issueWorkbenchMediaPreviewUrl } from '../workspace/media/workbench-media-preview-registry'
import { issueMainSessionDirectoryContext, resolveMainSessionExecutionDirectory } from '../tools/permissions/session-execution-directory'
import { tryIssueManagedGeneratedImageReadLease } from '../tools/image-generation/managed-generated-images-authority'
import { issueMainWorkspaceToolExecutionContext, releaseMainWorkspaceToolExecutionContext, resolvePathWithinToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { captureHostReadablePathIdentity, hostReadableFileRevision } from '../sandbox/filesystem/host-authorized-file-mutation'
import { withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { synthesizeSpeech } from '../voice/runtime-voice-service'
import { secretaryMediaChanged, secretaryReportOutputs, secretaryReportFiles } from './secretary-im'
import { autonomousSecretarySession } from './secretary-runtime'
import { required, record, type SecretaryStore } from './secretary-store'
import { stickerMime } from '../assets/sticker-mime'

const builtin = { ok: '收到', happy: '开心', thinking: '思考', sigh: '叹气', pat: '安慰', cheer: '加油', question: '疑惑', rest: '休息' }
export function stickerCatalog(store: SecretaryStore) {
  const local=store.db.prepare("SELECT s.id,s.name,COALESCE(p.tags,'') AS tags,COALESCE(NULLIF(p.caption,''),s.name) AS caption,p.animated FROM secretary_stickers s LEFT JOIN secretary_sticker_prefs p ON s.id=p.id WHERE COALESCE(p.hidden,0)=0 ORDER BY s.rowid").all()
  return [...Object.entries(builtin).map(([id,name])=>({id,name,tags:name,caption:name,animated:false})),...local.flatMap(row=>{
    if (!record(row) || typeof row.id!=='string' || typeof row.name!=='string') return []
    return [{id:row.id,name:row.name,tags:typeof row.tags==='string'?row.tags:'',caption:typeof row.caption==='string'?row.caption:row.name,animated:row.animated===1}]
  })]
}
export function saveBytes(store: SecretaryStore, bytes: Buffer) {
  const dir = path.join(store.root, 'media')
  fs.mkdirSync(dir, { recursive: true })
  const file = createHash('sha256').update(bytes).digest('hex')
  const target = path.join(dir, file)
  if (!fs.existsSync(target)) {
    const temp = target + '.' + randomUUID()
    fs.writeFileSync(temp, bytes, { mode: 0o600 })
    try { fs.renameSync(temp, target) } finally { fs.rmSync(temp, { force: true }) }
  }
  return file
}
export function importSticker(store: SecretaryStore, name: string, data: string) {
  const bytes = Buffer.from(data.split(',').at(-1) ?? '', 'base64')
  return registerSticker(store, name, bytes)
}
export async function registerSticker(store: SecretaryStore, name:string, bytes:Buffer, tags = '', caption=name) {
  const mime = stickerMime(bytes), file = saveBytes(store, bytes), id = 'local:' + file
  const {readImageSharpMetadata}=await import('../providers/assets/sharp-runtime')
  const animated=mime!=='image/png' && ((await readImageSharpMetadata(bytes)).pages ?? 1)>1
  store.db.transaction(() => {
    store.db.prepare('INSERT INTO secretary_stickers VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').run(id,name,file,mime)
    store.db.prepare('INSERT INTO secretary_sticker_prefs(id,tags,hidden,caption,animated) VALUES(?,?,0,?,?) ON CONFLICT(id) DO UPDATE SET tags=excluded.tags,hidden=0,caption=excluded.caption,animated=excluded.animated').run(id,tags,caption,Number(animated))
  })()
  void import('./secretary-sticker-vision').then(async({captionSticker})=>{
    const result=await captionSticker(bytes,store.profile().defaultModel)
    if(result && store.db.open) store.db.prepare('UPDATE secretary_sticker_prefs SET caption=?,tags=? WHERE id=? AND caption=?').run(result.caption,[tags,result.tags].filter(Boolean).join(' '),id,caption)
  }).catch(error=>console.warn('[Secretary] Sticker caption unavailable:',error instanceof Error?error.name:'error'))
  return { id, name, tags, caption, animated }
}
export function putRich(store: SecretaryStore, session: string, id: string, role: 'assistant' | 'user', kind: string, payload: unknown, at = Date.now()) {
  store.db.prepare('INSERT OR IGNORE INTO secretary_rich VALUES(?,?,?,?,?,?)').run(id, session, role, at, kind, JSON.stringify(payload))
  secretaryMediaChanged(session)
}
export function mediaUrl(store: SecretaryStore, file: string, mimeType: string) {
  if (!/^[0-9a-f]{64}$/u.test(file)) throw new Error('媒体已移除。')
  const absolutePath = path.join(store.root, 'media', file), fd = fs.openSync(absolutePath, 'r')
  try { return issueWorkbenchMediaPreviewUrl({ descriptor: fd, absolutePath, mimeType }) } finally { fs.closeSync(fd) }
}
export function stickerUrl(store: SecretaryStore, id: string) {
  if (Object.hasOwn(builtin, id)) return 'stickers/' + id + '.svg'
  const row = store.db.prepare('SELECT file,mime FROM secretary_stickers WHERE id=?').get(id) as { file: string; mime: string } | undefined
  if (!row) throw new Error('找不到表情。')
  return mediaUrl(store, row.file, row.mime)
}
export async function saveVoice(store: SecretaryStore, session: string, id: string, text: string) {
  if (store.db.prepare('SELECT id FROM secretary_rich WHERE id=? AND session=?').get(id, session)) return
  const result = await synthesizeSpeech({ sessionId: session, text })
  if (!result.ok || !result.audioBase64 || !result.mimeType) throw new Error(result.error || '未配置语音合成渠道，已保留文字。')
  const bytes = Buffer.from(result.audioBase64, 'base64'), file = saveBytes(store, bytes)
  let durationMs = 0
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') {
    let byteRate = 0, dataSize = 0
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const chunk = bytes.toString('ascii', offset, offset + 4), size = bytes.readUInt32LE(offset + 4)
      if (chunk === 'fmt ' && size >= 16 && offset + 24 <= bytes.length) byteRate = bytes.readUInt32LE(offset + 16)
      if (chunk === 'data') dataSize = Math.min(size, bytes.length - offset - 8)
      offset += 8 + size + (size % 2)
    }
    if (byteRate) durationMs = Math.round(1000 * dataSize / byteRate)
  }
  if (!durationMs) {
    const { MediaToolingService } = await import('../workspace/media/media-tooling')
    const metadata = await new MediaToolingService().probeMediaFile(path.join(store.root, 'media', file), 'audio').catch(() => null)
    durationMs = Math.round((metadata?.durationSeconds ?? 0) * 1000)
  }
  const original = store.db.prepare('SELECT timestamp FROM messages WHERE session_id=? AND id=?').get(session, id) as { timestamp: number } | undefined
  putRich(store, session, id, 'assistant', 'voice', { transcript: text, file, mimeType: result.mimeType, durationMs, played: false }, original?.timestamp)
}
export function voiceMedia(store: SecretaryStore, session: string, id: string, played = false, duration?: unknown) {
  const row = store.db.prepare("SELECT payload FROM secretary_rich WHERE session=? AND id=? AND kind='voice'").get(session, id) as { payload: string } | undefined
  if (!row) throw new Error('语音条不可用。')
  const voice = JSON.parse(row.payload)
  if (played) {
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) voice.durationMs = Math.round(duration)
    store.db.prepare('UPDATE secretary_rich SET payload=? WHERE session=? AND id=?').run(JSON.stringify({ ...voice, played: true }), session, id)
    return null
  }
  return mediaUrl(store, voice.file, voice.mimeType)
}

async function readDeliveredFile<T>(session: string, artifact: ChatDeliveredArtifact, filename: string, revision: string | undefined,
  read: (descriptor: number, size: number) => Promise<T>) {
  const managed = artifact.kind === 'image' && filename === artifact.path ? tryIssueManagedGeneratedImageReadLease({ requestedPath: filename, sessionId: session }) : null
  const recordedDelivery = !managed && revision && (artifact.workspacePath || autonomousSecretarySession(session))
  const root = recordedDelivery ? path.dirname(filename) : undefined
  const context = managed?.context ?? (root
    ? issueMainWorkspaceToolExecutionContext({ workspaceId: 'delivery:' + artifact.id, rootPath: root, sessionId: session, accessMode: 'read-only',
        revalidateRegistration: () => path.isAbsolute(filename) && path.relative(filename, fs.realpathSync.native(filename)) === '' })
    : issueMainSessionDirectoryContext(resolveMainSessionExecutionDirectory(session, { create: false }), { sessionId: session, accessMode: 'read-only' }))
  try {
    const target = managed?.target ?? resolvePathWithinToolExecutionContext(context, filename, 'read')
    const identity = captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
    if (revision && hostReadableFileRevision(identity) !== revision) throw new Error('交付文件已变更。')
    return await withCheckedHostReadableFileAsync({ context, target, expectedIdentity: identity, read: ({ descriptor, stats }) => read(descriptor, stats.size) })
  } finally { releaseMainWorkspaceToolExecutionContext(context) }
}

export async function retainSecretaryAttachments(items: HbsAssistantAttachment[], open: ExtensionWorkbenchScope['openFileLease'], assertCurrent?: () => void) {
  const files: ChatUserTurnDraftAttachment[] = []
  try {
    for (const item of items) {
      if (item.leaseId === undefined) {
        files.push(item)
        continue
      }
      if (!open) throw new Error('附件租约不可用。')
      const lease = await open(item.leaseId)
      try {
        const storedFile = await retainChatStoredFile(lease.handle.fd, Number(lease.size), lease.signal)
        files.push({ type: 'file', name: path.basename(lease.absolutePath), mimeType: lease.mime, content: '', storedFile })
        await lease.check()
      } finally { await lease.handle.close() }
    }
    assertCurrent?.()
    return files
  } catch (error) {
    await Promise.all(files.flatMap(file => file.storedFile ? [discardUnpublishedChatStoredFile(file.storedFile)] : []))
    throw error
  }
}

export async function attachmentMedia(store: SecretaryStore, session: string, id: string, index: unknown): Promise<{ external: string } | { url: string; name: string; mimeType: string; posterUrl?: string } | { url: string; name: string; mimeType: string; storedFile: NonNullable<ReturnType<typeof readChatStoredFile>> }> {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new Error('附件无效。')
  const row = getMessagesByIds(session, [id])[0]
  const raw = !row && store.db.prepare("SELECT json_extract(payload,?) FROM secretary_rich WHERE session=? AND id=? AND kind='text'")
    .pluck().get('$.files[' + index + ']',session,id)
  const asset: unknown = typeof raw === 'string' ? JSON.parse(raw) : null
  const retained = record(asset) ? readChatStoredFile(asset.storedFile) : null
  const richAttachment = retained && record(asset) && typeof asset.name === 'string'
    ? { storedFile: retained, name: asset.name, mimeType: typeof asset.mimeType === 'string' ? asset.mimeType : undefined, content: '' } : undefined
  const local = record(asset) && typeof asset.file === 'string' && /^[0-9a-f]{64}$/u.test(asset.file) && typeof asset.name === 'string'
    ? {name:asset.name, file:asset.file} : undefined
  if (!row?.isComplete && !local && !richAttachment) throw new Error('消息尚不可用。')
  const msg = row ? projectRendererHistoryMessage(session,row) : {attachments:[],toolCalls:[]}
  const attachment = msg.attachments?.[index] ?? richAttachment
  const delivered = collectChatDeliveredArtifacts(msg.toolCalls ?? [])
  const artifact = delivered[index - (msg.attachments?.length ?? 0)]
  if (!attachment && !artifact && !local) {
    const source = secretaryReportFiles(session, id)[index - (msg.attachments?.length ?? 0) - delivered.length]
    if (source) return attachmentMedia(store, source.session, source.messageId, source.index)
    throw new Error('附件已移除。')
  }
  if (!attachment && artifact?.kind === 'web') return { external: artifact.path }
  const name = local?.name ?? attachment?.name ?? artifact.name, mimeType = attachment?.mimeType || inferPreviewMimeTypeFromPath(artifact?.path ?? name)
  if (artifact?.revision && (artifact.kind === 'video' || artifact.kind === 'audio' || artifact.kind === 'file' && /^(video|audio)\//u.test(mimeType))) {
    const preview = (filename: string, revision: string, displayName: string) =>
      readDeliveredFile(session, artifact, filename, revision, async descriptor => issueWorkbenchMediaPreviewUrl({
        descriptor, absolutePath: filename, mimeType: inferPreviewMimeTypeFromPath(filename), displayName,
      }))
    const url = await preview(artifact.path, artifact.revision, path.basename(artifact.path))
    const posterUrl = artifact.posterPath && artifact.posterRevision ? await preview(artifact.posterPath, artifact.posterRevision, path.basename(artifact.posterPath)) : undefined
    return { url, mimeType, name, ...(posterUrl && { posterUrl }) }
  }
  let stored = attachment?.storedFile
  if (!stored) {
    const key = JSON.stringify([session, id, index, artifact?.revision ?? ''])
    const cached = store.db.prepare('SELECT payload FROM secretary_attachment_cache WHERE id=?').get(key) as { payload: string } | undefined
    stored = cached && readChatStoredFile(JSON.parse(cached.payload)) || undefined
    if (!stored) {
      if (attachment || local) {
        const file = local?.file ?? saveBytes(store,Buffer.from(required(attachment?.content),'base64'))
        const filename = path.join(store.root,'media',file)
        const fd = fs.openSync(filename, 'r')
        try { stored = await retainChatStoredFile(fd, fs.fstatSync(fd).size) } finally { fs.closeSync(fd) }
      } else {
        stored = await readDeliveredFile(session, artifact, artifact.path, artifact.revision, (descriptor, size) => retainChatStoredFile(descriptor, size))
      }
      const write = store.db.prepare('INSERT OR IGNORE INTO secretary_attachment_cache VALUES(?,?)').run(key, JSON.stringify(stored))
      if (!write.changes) {
        const prior = store.db.prepare('SELECT payload FROM secretary_attachment_cache WHERE id=?').get(key) as { payload: string }
        const winner = readChatStoredFile(JSON.parse(prior.payload))
        if (winner) { await discardUnpublishedChatStoredFile(stored); stored = winner }
      }
    }
  }
  const opened = await openChatStoredFile(stored)
  try {
    const streamType = /^(?:audio|video|image)\/[a-zA-Z0-9.+-]+$/u.test(mimeType) ? mimeType : 'application/octet-stream'
    const url = issueWorkbenchMediaPreviewUrl({ descriptor: opened.handle.fd, absolutePath: opened.absolutePath, displayName: name, mimeType: streamType })
    return { url, name, mimeType, storedFile: stored }
  } finally { await opened.handle.close() }
}

/** The caller supplies only registered roots belonging to the actual message owner. */
export async function secretaryFileReference(session: string, messageId: string, candidate: string,
  workspace: (owner: string) => readonly string[], action?: 'reveal' | 'preview', expectedRevision?: string, assertCurrent?: () => void) {
  const miss = { candidate, resolved: false as const }
  if (!candidate.trim() || candidate.includes('\0') || candidate.split(/[\\/]/u).includes('..')) return miss
  const report = secretaryReportOutputs(session, messageId)
  const owner = report?.source ?? session
  const messages = report?.messages ?? getMessagesByIds(session, [messageId], { imageRead: 'references' })
  if (!messages.some(row => row.isComplete && (row.role === 'user' || row.role === 'assistant'))) return miss
  const artifacts = messages.flatMap(row => collectChatDeliveredArtifacts(projectRendererHistoryMessage(owner, row).toolCalls ?? []))
  const use = async (filename: string, descriptor: number, size: number, revision: string) => {
    assertCurrent?.()
    if (expectedRevision !== undefined && expectedRevision !== revision) return miss
    const displayName = path.basename(filename), mimeType = inferPreviewMimeTypeFromPath(filename)
    const kind = mimeType.startsWith('video/') ? 'video' : mimeType.startsWith('audio/') ? 'audio' : mimeType.startsWith('image/') ? 'image' : 'file'
    if (action === 'reveal') {
      shell.showItemInFolder(filename)
      return { ok: true }
    }
    if (action === 'preview') return { name: displayName, mimeType, byteLength: size,
      url: issueWorkbenchMediaPreviewUrl({ descriptor, absolutePath: filename, displayName, mimeType: kind === 'file' ? 'application/octet-stream' : mimeType }) }
    return { candidate, resolved: true, displayName, displayPath: filename, revision, mimeType, byteLength: size, kind }
  }
  for (const artifact of artifacts) {
    if (artifact.kind === 'web' || !artifact.revision || !path.isAbsolute(candidate) || path.relative(artifact.path, candidate) !== '') continue
    try {
      const revision = artifact.revision
      return await readDeliveredFile(owner, artifact, artifact.path, revision, (fd, size) => use(artifact.path, fd, size, revision))
    } catch { return miss }
  }
  let registered: readonly string[] = []
  try { registered = workspace(owner) } catch { /* A missing workspace does not invalidate private files. */ }
  const roots = [...registered]
  try { roots.push(resolveMainSessionExecutionDirectory(owner, { create: false }).canonicalPath) } catch { /* No private directory yet. */ }
  for (const root of roots) {
    const filename = path.resolve(root, candidate), relative = path.relative(root, filename)
    if (!relative || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) continue
    let context: ReturnType<typeof issueMainWorkspaceToolExecutionContext> | undefined
    try {
      context = issueMainWorkspaceToolExecutionContext({ workspaceId: 'secretary:' + owner, rootPath: root, sessionId: owner, accessMode: 'read-only',
        revalidateRegistration: () => (!registered.includes(root) || workspace(owner).includes(root)) && path.relative(root, fs.realpathSync.native(root)) === '' })
      const target = resolvePathWithinToolExecutionContext(context, filename, 'read')
      const identity = captureHostReadablePathIdentity({ context, target, allowedKinds: ['file'] })
      return await withCheckedHostReadableFileAsync({ context, target, expectedIdentity: identity,
        read: ({ descriptor, stats }) => use(filename, descriptor, stats.size, hostReadableFileRevision(identity)) })
    } catch { /* Try another authorized root. */ } finally { if (context) releaseMainWorkspaceToolExecutionContext(context) }
  }
  return miss
}
