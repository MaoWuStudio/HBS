// SPDX-License-Identifier: MPL-2.0
import { collectChatDeliveredUiArtifacts } from '@shared/chat/chatUiArtifactDelivery'
import fs from 'node:fs'
import { readStoredUiArtifactToolCalls } from '../gen-ui/gen-ui-state-store'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { getMessagesByIds } from '../persistence/database/app-database'
import { openChatStoredFile } from '../persistence/chat-stored-file'
import { issueMainSessionDirectoryContext, resolveMainSessionExecutionDirectory } from '../tools/permissions/session-execution-directory'
import { releaseMainWorkspaceToolExecutionContext, resolvePathWithinToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { captureHostReadablePathIdentity } from '../sandbox/filesystem/host-authorized-file-mutation'
import { tryIssueManagedGeneratedImageReadLease } from '../tools/image-generation/managed-generated-images-authority'
import { attachmentMedia, registerSticker } from './secretary-media'
import { required, type SecretaryStore } from './secretary-store'

type Params = Record<string,unknown>
async function readStickerFile(store:SecretaryStore, session:string, input:Params) {
  if (input.messageId) {
    const media = await attachmentMedia(store,session,required(input.messageId),input.index ?? 0)
    if ('url' in media && !('storedFile' in media)) {
      const opened = await (await import('../workspace/media/workbench-media-preview-registry')).openIssuedWorkbenchMediaPreview(media.url)
      if (!opened) throw new Error('交付文件已变更。')
      try { return await new Promise<Buffer>((resolve,reject) => fs.readFile(opened.descriptor, (error, data) => error ? reject(error) : resolve(data))) }
      finally { fs.closeSync(opened.descriptor) }
    }
    if (!('storedFile' in media)) throw new Error('请选择本地图片或视频。')
    const opened = await openChatStoredFile(media.storedFile)
    try { return await opened.handle.readFile() } finally { await opened.handle.close() }
  }
  const requestedPath = required(input.path)
  const lease = tryIssueManagedGeneratedImageReadLease({ requestedPath, sessionId:session })
  const context = lease?.context ?? issueMainSessionDirectoryContext(resolveMainSessionExecutionDirectory(session,{create:false}),{sessionId:session,accessMode:'read-only'})
  try {
    const target = lease?.target ?? resolvePathWithinToolExecutionContext(context,requestedPath,'read')
    const expectedIdentity = captureHostReadablePathIdentity({context,target,allowedKinds:['file']})
    return await withCheckedHostReadableFileAsync({context,target,expectedIdentity,read:({descriptor}) => new Promise<Buffer>((resolve,reject)=>fs.readFile(descriptor,(error,data)=>error?reject(error):resolve(data)))})
  } finally { releaseMainWorkspaceToolExecutionContext(context) }
}
export async function makeSticker(store:SecretaryStore, session:string, input:Params) {
  const name = required(input.name)
  let bytes:Buffer
  if (input.action === 'create_from_prompt' || input.action==='create_animated_from_prompt') {
    const { generateSecretaryAvatar } = await import('./secretary-avatar')
    const animated=input.action==='create_animated_from_prompt' || input.animated===true
    const prompt=required(input.prompt)
    const image = await generateSecretaryAvatar(session,animated?'Draw a 2 by 2 sprite sheet of four equal square panels, no gutters, text or borders. Show four sequential phases of the same small motion by the same character, in reading order, identical framing on a clean solid background. '+prompt:prompt,true)
    const { fitGeneratedSticker, animatedSecretarySticker }=await import('./secretary-sticker-image')
    bytes=animated?animatedSecretarySticker(image.avatar):fitGeneratedSticker(image.avatar)
  } else bytes = await readStickerFile(store,session,input)
  return registerSticker(store,name,bytes,typeof input.tags==='string'?input.tags:'',typeof input.prompt==='string'?input.prompt:name)
}
export function messageReference(store:SecretaryStore, session:string, id:string) {
  const visible = store.db.prepare("SELECT 1 FROM messages WHERE session_id=? AND id=? AND is_complete=1 AND role IN ('user','assistant') AND "+PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE).get(session,id)
  const row = visible ? getMessagesByIds(session,[id],{imageRead:'references'})[0] : undefined
  const rich = store.db.prepare('SELECT role,kind,payload FROM secretary_rich WHERE session=? AND id=?').get(session,id) as {role:string;kind:string;payload:string}|undefined
  if ((!row && !rich) || store.db.prepare('SELECT 1 FROM secretary_message_flags WHERE session=? AND id=? AND hidden=1').get(session,id)) throw new Error('消息已移除。')
  const data = rich && JSON.parse(rich.payload)
  const rawText = String(data?.transcript ?? data?.text ?? data?.name ?? row?.content ?? '[通话]').trim()
  const uiTitle = !rawText && row?.toolCalls
    ? collectChatDeliveredUiArtifacts(readStoredUiArtifactToolCalls(row.toolCalls))[0]?.title
    : undefined
  return {id,role:rich?.role ?? row!.role,text:rawText || uiTitle || '[附件]'}
}
export function toggleReaction(store:SecretaryStore,session:string,id:string,actor:string,symbol:string) {
  const target = messageReference(store,session,id)
  if (!['ok','happy','cheer','pat','question'].includes(symbol) || actor!=='user' && target.role!=='user') throw new Error('此消息不支持该表态。')
  const args = [session,id,actor,symbol]
  store.db.transaction(() => {
    if (!store.db.prepare('DELETE FROM secretary_reactions WHERE session=? AND id=? AND actor=? AND symbol=?').run(...args).changes)
      store.db.prepare('INSERT INTO secretary_reactions VALUES(?,?,?,?)').run(...args)
  })()
  return {ok:true,id,actor,symbol,active:Boolean(store.db.prepare('SELECT 1 FROM secretary_reactions WHERE session=? AND id=? AND actor=? AND symbol=?').get(...args))}
}
