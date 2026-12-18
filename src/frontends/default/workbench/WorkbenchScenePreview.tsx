// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { WorkspaceFileNode, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { ScenePreview, type SceneViewState } from '../content/ScenePreview'
import { useWorkspaceMediaSiblings } from './useWorkspaceMediaSiblings'

const Lightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then(m => ({ default: m.WorkbenchMediaLightbox })))

export function WorkbenchScenePreview({ source, target, context, treeNodes, visible, onSelectSibling }: {
  source: { workspacePath: string; relativePath: string }
  target: ComposerInsertionTarget
  context?: WorkspaceFileOperationContext | null
  treeNodes?: readonly WorkspaceFileNode[]
  visible: boolean
  onSelectSibling: (path: string) => void
}) {
  const siblings = useWorkspaceMediaSiblings({
    workspacePath: source.workspacePath, filePath: source.relativePath, kind: 'scene',
    treeNodes, operationContext: context, onSelectSibling,
  })
  const [pose] = useState<SceneViewState>({})
  const [gallery, setGallery] = useState<{ index: number; entries: (typeof siblings.siblings[number] & { view: SceneViewState })[] }>()
  const last = useRef('')
  useEffect(() => { if (!visible) setGallery(undefined) }, [visible])
  const close = () => {
    setGallery(undefined)
    if (last.current) siblings.goTo(last.current)
  }
  return <>
    <ScenePreview source={source} context={context} target={target} visible={visible && !gallery}
      surface="files" viewState={pose} onExpand={() => {
        last.current = ''
        setGallery({
          index: siblings.currentIndex,
          entries: siblings.siblings.map((entry, index) => ({ ...entry, view: index === siblings.currentIndex ? pose : {} })),
        })
      }} />
    {gallery && visible && <Suspense fallback={null}>
      <Lightbox hideOpenInWorkbench initialIndex={gallery.index} onClose={close}
        onActiveItemChange={entry => { last.current = entry.workspaceSource?.relativePath ?? '' }}
        items={gallery.entries.map(entry => {
          const workspaceSource = { workspacePath: source.workspacePath, relativePath: entry.path }
          return {
            id: entry.path, name: entry.name, kind: 'scene', workspaceSource,
            posterUrl: entry.view.thumbnail,
            renderScene: onThumbnail => <ScenePreview onThumbnail={onThumbnail} key={entry.path} surface="dialog" source={workspaceSource} context={context}
              viewState={entry.view} target={target} visible />,
          }
        })} />
    </Suspense>}
  </>
}
