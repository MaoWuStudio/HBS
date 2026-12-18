// SPDX-License-Identifier: MPL-2.0
import { runRuntimeImageGeneration } from '../tools/image-generation/runtime-image-generation-service'
import { getWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-port'

export async function generateSecretaryAvatar(sessionId: string, prompt: string, sticker = false) {
  let avatar: string | undefined
  const outcome = await runRuntimeImageGeneration({
    sessionId, args: { prompt: (sticker ? 'Square chibi reaction sticker, expressive centered character, clean silhouette, no lettering. ' : 'Square static profile portrait, centered character, no text. ') + prompt, size: '1024x1024', aspectRatio: '1:1', outputFormat: 'png' },
    executionContext: { contextId: sessionId, sessionId, actor: sticker ? 'main-agent' : 'user', runPosture: 'normal-task', persistence: 'session' },
    filesystemAuthority: getWorkspaceFilesystemAuthorityPort(), readOnlySandbox: true,
    onProviderMediaReady(image) {
      try { const data = image.takeBase64(); if (data) avatar = 'data:' + image.mediaType + ';base64,' + data } finally { image.dispose() }
    },
  })
  if (outcome.status !== 'completed') {
    if (outcome.reasonCode === 'image_generation_provider_unconfigured' || outcome.reasonCode === 'image_generation_disabled') throw new Error('尚未启用生图渠道。可以上传本地图片，或选择下方预设形象。')
    throw new Error(outcome.message)
  }
  if (!avatar) throw new Error('生成结果无法作为静态头像预览。')
  return { avatar }
}
