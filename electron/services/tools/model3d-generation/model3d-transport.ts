// SPDX-License-Identifier: MPL-2.0
import { requestCompatibleMedia } from '../video-generation/video-transport'
import type { VideoRequest } from '../video-generation/video-request'
import { requestHunyuanModel3d } from './hunyuan-3d'

/** Both first submission and recovery resolve the same protocol and credential identity. */
export function requestModel3d(input: VideoRequest) {
  if (input.channelId === 'tencent_hunyuan') return requestHunyuanModel3d(input)
  const runtime = input.config.providers[input.channelId]?.localRuntime
  if (runtime?.engine !== 'generation' || runtime.generationProtocol !== 'model3d') throw new Error('模型未配置本机 3D 协议。')
  return requestCompatibleMedia(input, 'model3d')
}
