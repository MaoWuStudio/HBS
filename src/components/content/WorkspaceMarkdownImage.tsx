// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useState, type ComponentProps } from 'react'
import { ImageOff } from 'lucide-react'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreviewByKey,
  loadCachedWorkspaceImagePreview,
  recordWorkspaceImageDimensions,
} from '@/features/chat/attachments/workspaceImagePreviewCache'

const WorkbenchMediaLightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({ default: module.WorkbenchMediaLightbox })))

/** A local Markdown image is read by the Host from the document's own workspace. */
export function WorkspaceMarkdownImage({ workspacePath, relativePath, alt, context, width, height, title }: { workspacePath: string; relativePath: string; alt: string; context?: WorkspaceFileOperationContext | null } & Pick<ComponentProps<'img'>, 'width' | 'height' | 'title'>) {
  const cacheKey = buildWorkspaceImageCacheKey(workspacePath, relativePath)
  const cached = getCachedWorkspaceImagePreview(cacheKey)
  const [result, setResult] = useState<{ key: string; src?: string; byteLength?: number; mimeType?: string; error?: string } | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const key = JSON.stringify([workspacePath, relativePath, context])
  useEffect(() => {
    let active = true
    if (!window.workbench?.readWorkspaceFile) { setResult({ key, error: '当前环境无法读取本地图片。' }); return }
    const syncCached = getCachedWorkspaceImagePreview(cacheKey)
    if (syncCached) {
      setResult({ key, src: syncCached.src, byteLength: syncCached.byteLength, mimeType: syncCached.mimeType })
      return
    }
    void loadCachedWorkspaceImagePreview({ workspacePath, relativePath, context }).then((loaded) => {
      if (!active) return
      setResult({ key, ...(loaded?.src ? { src: loaded.src, byteLength: loaded.byteLength, mimeType: loaded.mimeType } : { error: '此文件无法作为图片预览。' }) })
    }).catch((failure) => { if (active) setResult({ key, error: failure instanceof Error ? failure.message : '图片读取失败。' }) })
    return () => { active = false }
  }, [cacheKey, workspacePath, relativePath, context, key])
  const current = result?.key === key ? result : null
  const effectiveSrc = current?.src ?? cached?.src
  if (!effectiveSrc) {
    return <span className="message__blocked-image" role="img" aria-label={alt} data-hbs-tooltip={current?.error ?? '正在读取图片…'}><ImageOff size={14} /><span>{alt}</span></span>
  }
  const fileName = relativePath.split(/[\\/]/u).pop() || alt
  const resolvedWidth = width ?? cached?.naturalWidth
  const resolvedHeight = height ?? cached?.naturalHeight
  return <>
    <img
      className="message__markdown-image"
      src={effectiveSrc}
      alt={alt}
      width={resolvedWidth}
      height={resolvedHeight}
      title={title}
      loading={cached ? 'eager' : 'lazy'}
      decoding={cached ? 'sync' : 'async'}
      onLoad={(event) => {
        const img = event.currentTarget
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          recordWorkspaceImageDimensions(cacheKey, img.naturalWidth, img.naturalHeight)
        }
      }}
      onError={() => {
        invalidateWorkspaceImagePreviewByKey(cacheKey)
      }}
      onClick={() => setLightboxOpen(true)}
      style={{ cursor: 'zoom-in' }}
    />
    {lightboxOpen && (
      <Suspense fallback={null}>
        <WorkbenchMediaLightbox
          items={[{
            id: `${workspacePath}:${relativePath}`,
            kind: 'image',
            name: fileName,
            src: effectiveSrc,
            mimeType: current?.mimeType ?? cached?.mimeType,
            byteLength: current?.byteLength ?? cached?.byteLength,
            workspaceSource: { workspacePath, relativePath },
          }]}
          onClose={() => setLightboxOpen(false)}
        />
      </Suspense>
    )}
  </>
}
