// SPDX-License-Identifier: MPL-2.0
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import type { LocalGenerationModel } from '@shared/contracts/localRuntime'
import { VideoGenerationError } from './video-lifecycle'

function invalid(message: string): never {
  throw new VideoGenerationError('video_invalid_media', message)
}

/** Names, not paths, are persisted in the generation receipt. */
export function videoInputKind(name: string) {
  if (name === 'previousVideo' || /^referenceVideo\d+$/u.test(name)) return 'video'
  if (/^referenceAudio\d+$/u.test(name)) return 'audio'
  return 'image'
}

/** vLLM-Omni takes one conditioning clip or ordered reference uploads, not a Muse continuation. */
export function acceptsVllmReferences(model: LocalGenerationModel | undefined, names: readonly string[]) {
  return model?.enabled && model.kind === 'video' && model.media?.protocol === 'vllm-videos'
    && names.every(name => /^reference(?:Video)?\d+$/u.test(name))
}

export function videoInputMime(name: string, path: string) {
  const mime = inferPreviewMimeTypeFromPath(path)
  switch (videoInputKind(name)) {
    case 'video':
      if (mime !== 'video/mp4' && mime !== 'video/quicktime') invalid('请选择 MP4 或 MOV 视频。')
      break
    case 'audio':
      if (!['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/flac', 'audio/mp4'].includes(mime)) {
        invalid('请选择 MP3、WAV、OGG、FLAC 或 M4A 音频。')
      }
      break
    case 'image':
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) invalid('请选择 PNG、JPEG 或 WebP 参考图。')
  }
  return mime
}

export function videoInputs(args: Readonly<Record<string, unknown>>) {
  const inputs: Record<string, string> = {}
  function add(name: string, path: unknown) {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) invalid('请提供可读取的素材路径。')
    inputs[name] = path
  }
  if (args.firstFramePath !== undefined) add('firstFrame', args.firstFramePath)
  if (args.lastFramePath !== undefined) add('lastFrame', args.lastFramePath)
  for (const [field, prefix] of [
    ['referenceImagePaths', 'reference'], ['referenceVideoPaths', 'referenceVideo'], ['referenceAudioPaths', 'referenceAudio'],
  ] as const) {
    const paths = args[field]
    if (paths === undefined || (field === 'referenceImagePaths' && paths === null)) continue
    if (!Array.isArray(paths)) invalid('参考素材需要使用路径列表。')
    // Reference clip counts are provider-specific. Muse validates them before encoding.
    if (prefix === 'referenceAudio' && paths.length > 5) invalid('Muse Video 2 的参考音频最多 5 段。')
    for (const [index, path] of paths.entries()) add(prefix + index, path)
  }
  if (args.previousVideoPath !== undefined) add('previousVideo', args.previousVideoPath)
  return inputs
}
