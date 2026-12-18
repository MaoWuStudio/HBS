// SPDX-License-Identifier: MPL-2.0

export const model3dViewNames = ['front', 'left', 'right', 'back', 'top', 'bottom', 'left_front', 'right_front'] as const

// No host upload or fetching. Only public links explicitly supplied for this generation.
function validateViews(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'front') || Object.keys(value).length < 2) {
    throw new Error('多视图需要正视图及至少一个其他视角。')
  }
  for (const [key, source] of Object.entries(value)) {
    if (!model3dViewNames.some(view => view === key)) throw new Error('3D 参考图视角无效。')
    const url = typeof source === 'string' && URL.canParse(source) ? new URL(source) : undefined
    const host = url?.hostname.replace(/\.+$/u, '') ?? ''
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || url.search
      || !host.includes('.') || host.includes(':') || /^[.\d]+$/u.test(host)
      || /\.(?:local|localhost|internal|lan|home\.arpa)$/iu.test(host)) {
      throw new Error('多视图仅接受无凭据、无查询参数的公开 HTTPS 图片链接。')
    }
  }
}

/** Provider-independent checks. Individual protocols validate supported sizes and texture limits. */
export function validateModel3dArgs(args: Readonly<Record<string, unknown>>): void {
  for (const key of ['prompt', 'sourceImage', 'channelId', 'model', 'outputPath', 'title']) {
    const value = args[key]
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.includes('\0'))) {
      throw new Error('3D 模型参数无效。')
    }
  }
  if ([args.prompt, args.sourceImage, args.viewUrls].filter(value => value !== undefined).length !== 1) {
    throw new Error('请选择文字、单张参考图或多视图中的一种。')
  }
  if (args.viewUrls !== undefined) validateViews(args.viewUrls)
  if (typeof args.outputPath === 'string' && !args.outputPath.toLowerCase().endsWith('.glb')) throw new Error('请使用 .glb 输出路径。')
  if (args.mode !== undefined && args.mode !== 'textured' && args.mode !== 'geometry'
    || args.delivery !== undefined && args.delivery !== 'auto' && args.delivery !== 'file_only'
    || args.faceCount !== undefined && (typeof args.faceCount !== 'number' || !Number.isSafeInteger(args.faceCount) || args.faceCount < 1)
    || args.pbr !== undefined && typeof args.pbr !== 'boolean'
    || args.textureResolution !== undefined && !['2k', '4k', '8k'].some(value => value === args.textureResolution)) {
    throw new Error('3D 模型参数无效。')
  }
  if (args.mode === 'geometry' && (args.pbr === true || args.textureResolution !== undefined)) {
    throw new Error('白模不支持纹理选项。')
  }
}
