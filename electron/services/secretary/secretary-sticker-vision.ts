// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {resolveExecutionRoute} from '@shared/providers/executionRoute'
import {resolveApiProviderConfig} from '../routing/api-provider-config'
import {ProviderManager} from '../ai/provider-manager'
import {resolveProviderVisionCapability} from '../providers/capabilities/provider-vision-capability'
import {loadConfig} from '../config/config-store'
import {getExtensionManager} from '../extensions/extension-manager-instance'
import {transformImageWithSharp} from '../providers/assets/sharp-runtime'
import {secretaryModelCatalog} from './secretary-routing'
import {record,type SecretaryStore} from './secretary-store'

async function stickerPng(bytes:Buffer, thumbnail=false) {
  const png=await transformImageWithSharp({buffer:bytes,...(thumbnail?{resize:{width:256,height:256,fit:'inside' as const,withoutEnlargement:true}}:{}),
    format:{kind:'png',compressionLevel:6}},new AbortController().signal)
  return png.toString('base64')
}
export async function inspectStickerImage(store:SecretaryStore,id:string) {
  if(/^local:[0-9a-f]{64}$/u.test(id)) return stickerPng(await fs.readFile(path.join(store.root,'media',id.slice(6))))
  const manager=getExtensionManager()
  const url=id.includes('/')?await manager.readAssistantSticker(id):manager.readSecretarySticker(id)
  if(!url)throw new Error('表情图片不可用。')
  return stickerPng(Buffer.from(url.slice(url.indexOf(',')+1),'base64'))
}

export async function captionSticker(bytes:Buffer,preferred?:string) {
  const {models}=secretaryModelCatalog(),config=loadConfig()
  const options=models.filter(m=>{
    const endpoint=config.providers[m.provider]?.baseUrl
    return (endpoint===undefined || typeof endpoint==='string') && resolveProviderVisionCapability({provider:m.provider,model:m.modelId,endpoint})==='supported'
  })
  const selected=options.find(m=>/flash|mini|lite|haiku/iu.test(m.modelId)) ?? options.find(m=>m.id===preferred) ?? options[0]
  if(!selected)return
  const route=resolveExecutionRoute({backendType:'native_agent',apiProvider:selected.provider,model:selected.modelId})
  const sessionId='sticker-caption-'+randomUUID()
  if(route?.kind!=='direct_model')return
  const providerConfig=resolveApiProviderConfig(route.providerId,selected.modelId,config,sessionId)
  if(!providerConfig)return
  const manager=new ProviderManager()
  let lease:ReturnType<typeof manager.acquireHarnessCoreSessionModelLease>|undefined
  try {
    manager.configureForExecutionRoute(route,{providerConfig,sessionId,persistedState:null})
    lease=manager.acquireHarnessCoreSessionModelLease({sessionId,executionRoute:route,model:selected.modelId})
    if(!lease.model)return
    let text=''
    for await(const event of lease.model.stream({sessionId,turnId:sessionId,modelId:selected.modelId,
      systemPrompt:'用一句简短中文描述表情中的形象、动作和适用情境，附情绪标签。只输出 JSON 对象，caption 和 tags 均为字符串。',
      messages:[{role:'user',content:[{type:'image',source:{type:'base64',mediaType:'image/png',data:await stickerPng(bytes,true)}}]}],
      cacheHint:{key:sessionId,stablePrefixMessageCount:0},context:[],tools:[],signal:new AbortController().signal})){
      if(event.type==='error')throw new Error('表情视觉索引暂不可用。')
      if(event.type==='text_delta')text+=event.delta
    }
    const value:unknown=JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gu,''))
    if(record(value) && typeof value.caption==='string' && value.caption.trim() && typeof value.tags==='string')return {caption:value.caption,tags:value.tags}
  } finally {lease?.release();manager.destroyAll()}
}
