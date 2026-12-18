// SPDX-License-Identifier: MPL-2.0
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Box, Camera, ChevronUp, Ellipsis, Grid2X2, Info, Maximize2, Minus, PanelRight, Pause, Play, Plus, Repeat, RotateCcw, Scan, TextQuote, X, Boxes } from 'lucide-react'
import type { ChatAttachmentSource, ChatSceneLocation } from '@shared/chat/chatAttachmentSource'
import type { ScenePacket } from '@shared/workspace/scenePreview'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { ActivityPreview, usePreviewVisible } from '@/features/chat/activity/ActivityPreview'
import { artifactFileContext } from '@/features/chat/attachments/deliveryPlayback'
import { FrameReview, type FrozenFrame } from '@/features/chat/attachments/FrameReview'
import { previewThumbnail } from '@/features/chat/attachments/previewThumbnail'
import { watchSceneReferences } from '@/features/chat/attachments/sceneReference'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import type { createViewport, SceneFrame } from '@/features/files/scene/sceneViewport'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeUi } from '../shell/PrototypeUi'
import './ScenePreview.css'

type Viewport = ReturnType<typeof createViewport>
/** Transient pose shared by the inline and enlarged viewers of one revision. */
export type SceneViewState = { thumbnail?: string; location?: ChatSceneLocation; grid?: boolean; rate?: number; loop?: boolean }
type Props = {
  viewState?: SceneViewState
  onExpand?: () => void
  onThumbnail?: (url: string) => void
  source: ChatAttachmentSource
  revision?: string
  visible: boolean
  target: ComposerInsertionTarget
  readOnly?: boolean
  context?: WorkspaceFileOperationContext | null
  onSide?: () => void
  onFiles?: (button: HTMLButtonElement) => void
  surface?: 'chat' | 'files' | 'dialog'
}
function useCaption() {
  const { locale, runtimeLocale } = useI18n()
  return (zh: string, en: string) => (runtimeLocale ?? locale).startsWith('zh') ? zh : en
}

function SceneDialog({ close, ...props }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const t = useCaption()
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: close })
  return createPortal(<dialog ref={dialog} aria-label={t('三维预览','3D preview')} className="hbs-scene-dialog">
    <button type="button" aria-label={t('关闭','Close')} onClick={close}><X size={18} /></button>
    <ScenePreview {...props} surface="dialog" />
  </dialog>, document.body)
}

export function SceneReferenceHost({ target, readOnly }: Pick<Props,'target'|'readOnly'>) {
  const [source, setSource] = useState<ChatAttachmentSource>()
  const { sessionId, scope } = target
  useEffect(() => watchSceneReferences({ sessionId, scope }, setSource), [sessionId, scope])
  return source && <SceneDialog source={source} visible target={target} readOnly={readOnly} close={() => setSource(undefined)} />
}

export function SceneDownloadRetry({ sessionId, messageId, callId, outputPath }: {
  sessionId: string; messageId: string; callId: string; outputPath?: unknown
}) {
  const { t } = useI18n()
  const [state, setState] = useState<'idle' | 'fetching' | 'failed'>('idle')
  const pending = useRef(false)
  const retry = async () => {
    if (pending.current) return
    pending.current = true
    setState('fetching')
    try {
      await window.workbench.retryModel3dDownload(sessionId, messageId, callId)
      setState('idle')
    } catch { setState('failed') }
    finally { pending.current = false }
  }
  const name = typeof outputPath === 'string' && outputPath.split(/[\\/]/u).pop()
  return <div className="hbs-scene-retry">
    <Box size={16} aria-hidden />
    <span>{name || t('messageList.toolActivity.model3d')}</span>
    {state === 'failed' && <small role="alert">{t('messageList.toolActivity.retryModel3dFailed')}</small>}
    <button type="button" disabled={state === 'fetching'} onClick={() => void retry()}>
      {t(state === 'fetching' ? 'messageList.toolActivity.receivingModel3d' : 'messageList.toolActivity.retryModel3dDownload')}
    </button>
  </div>
}

export function ScenePreview(props: Props) {
  const { notify } = usePrototypeUi()
  return <SceneSurface {...props} notify={notify} />
}

export function EmbeddedScenePreview({ name, load, onThumbnail, state }: {
  name: string; load: () => Promise<ScenePacket>; onThumbnail: (url: string) => void; state: SceneViewState
}) {
  return <SceneSurface loadPacket={load} name={name} notify={() => {}} surface="dialog" readOnly visible
    target={{ scope: 'main' }} onThumbnail={onThumbnail} viewState={state} />
}

function SceneSurface({ source, loadPacket, name: suppliedName, notify, revision, visible, target, readOnly, context, onSide, onFiles, viewState, onExpand, onThumbnail, surface = 'chat' }: Omit<Props, 'source'> & {
  source?: ChatAttachmentSource; name?: string; notify: (message: string, type: 'info') => void; loadPacket?: () => Promise<ScenePacket>
}) {
  const t = useCaption()
  const root = useRef<HTMLDivElement>(null)
  const mount = useRef<HTMLDivElement>(null)
  const viewport = useRef<Viewport | null>(null)
  const [state, setState] = useState<SceneFrame>()
  const [thumb, setThumb] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [detail, setDetail] = useState(false)
  const [more, setMore] = useState(false)
  const [compact, setCompact] = useState(false)
  const detailPanel = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (detail && compact) detailPanel.current?.querySelector('input')?.focus({ preventScroll: true })
  }, [detail, compact])
  const dismissDetails = () => {
    setMore(false)
    setDetail(false)
    if (compact) moreButton.current?.focus({ preventScroll: true })
  }
  const ownState = useRef<SceneViewState>({})
  const shared = viewState ?? ownState.current
  const [grid, setGrid] = useState(shared.grid ?? true)
  const [loop, setLoop] = useState(shared.loop ?? false)
  const [rate, setRate] = useState(shared.rate ?? 1)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [review, setReview] = useState<FrozenFrame>()
  const [enlarged, setEnlarged] = useState<ChatSceneLocation>()
  const { relativePath, workspacePath, scene } = source ?? { relativePath: suppliedName ?? '', workspacePath: '', scene: undefined }
  const sessionId = target.sessionId ?? undefined
  const name = relativePath.split(/[\\/]/u).pop() || relativePath
  const active = usePreviewVisible(root, visible && !collapsed && !enlarged)
  const snapshot = useRef(scene)
  const [mark, setMark] = useState(scene?.region)
  const params = useRef({ context, rate, grid, onThumbnail })
  params.current = { context, rate, grid, onThumbnail }
  const labels = { perspective: t('透视','Perspective'), top: t('俯视','Top'), front: t('正视','Front'), right: t('右视','Right'), quad: t('四视图','Quad') }
  const objectName = (item: {name: string; type: string}, index: number) => item.name || item.type + ' ' + (index + 1)
  const selected = (node: number) => {
    const item = viewport.current?.nodes[node]
    return item ? objectName(item, node) : t('整个场景','Scene')
  }
  const fold = () => {
    const view = viewport.current
    if (view) setThumb(previewThumbnail(view.capture(), 160, 96) ?? '')
    setCollapsed(true)
  }
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => setCompact(entries[0].contentRect.width < 520))
    observer.observe(root.current!)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const canvas = document.createElement('canvas')
    canvas.tabIndex = 0
    canvas.setAttribute('aria-label', name)
    canvas.setAttribute('aria-keyshortcuts', 'Space + - 0 f')
    const container = mount.current!
    container.appendChild(canvas)
    setError('')
    const bookmark = shared.location ?? snapshot.current
    const current = { workspacePath, relativePath }
    const load = async () => {
      const [packet, { loadSceneAsset, disposeScene }, engine] = await Promise.all([
        loadPacket ? loadPacket() : window.workbench.readWorkspaceScene(workspacePath, relativePath, params.current.context ?? artifactFileContext(current, sessionId), revision ?? bookmark?.revision),
        import('@/features/files/scene/sceneAsset'),
        import('@/features/files/scene/sceneViewport'),
      ])
      if (cancelled) return
      if (bookmark && packet.bundleRevision !== bookmark.bundleRevision) throw new Error('scene_version_changed')
      const { revision: assetRevision, bundleRevision } = packet
      const asset = await loadSceneAsset(packet)
      if (cancelled) { disposeScene(asset); return }
      try {
        let firstFrame = true
        const view = engine.createViewport(canvas, asset, frame => {
          snapshot.current = { ...view.position(), revision: assetRevision, bundleRevision }
          if (bookmark?.region && (frame.time !== bookmark.time || frame.node !== bookmark.node || frame.view !== bookmark.view || frame.zoom !== bookmark.zoom)) setMark(undefined)
          shared.location = snapshot.current
          if (firstFrame) {
            firstFrame = false
            shared.thumbnail ??= previewThumbnail(canvas)
            if (shared.thumbnail) params.current.onThumbnail?.(shared.thumbnail)
          }
          setState(frame)
        }, () => { if (surface === 'chat') fold() })
        viewport.current = view
        if (bookmark) view.restore(bookmark)
        const rate = shared.rate ?? params.current.rate, grid = shared.grid ?? params.current.grid
        setLoop(shared.loop ?? false)
        view.loop(shared.loop ?? false)
        setRate(rate)
        setGrid(grid)
        view.rate(rate)
        view.grid(grid)
      } catch (failure) {
        disposeScene(asset)
        throw failure
      }
    }
    void load().catch(failure => { if (!cancelled) setError(String(failure)) })
    return () => {
      cancelled = true
      viewport.current?.dispose()
      viewport.current = null
      container.removeChild(canvas)
    }
  }, [active, attempt, name, relativePath, workspacePath, revision, sessionId, surface, shared, loadPacket])
  const view = viewport.current
  const act = async (action: 'quote' | 'capture' | 'expand' | 'review') => {
    const bookmark = snapshot.current
    if (!view || !bookmark || !source) return
    view.seek(view.position().time)
    const location = { ...bookmark, ...view.position() }
    if (action === 'expand') {
      shared.location = location
      if (onExpand) onExpand()
      else setEnlarged(location)
      return
    }
    try {
      const preview = action === 'capture' || action === 'review' ? view.capture().toDataURL('image/png') : ''
      const current = await window.workbench.readWorkspaceScene(workspacePath, relativePath, context ?? artifactFileContext(source, sessionId), location.revision)
      if (viewport.current !== view) return
      if (current.bundleRevision !== location.bundleRevision) throw new Error('scene_version_changed')
      if (action === 'capture') {
        insertComposerReference({ kind: 'attachment', attachment: { type: 'image', mimeType: 'image/png', name: name + '.png', preview, content: preview.split(',')[1] } }, target)
      } else {
        const quote = {
          sourceRole: 'assistant' as const, scope: 'selection' as const, source: { workspacePath, relativePath, scene: location }, sourceLabel: name,
          text: [name, selected(location.node), labels[location.view], ...(location.clip < 0 ? [] : [view.clips[location.clip]?.name || '#' + (location.clip + 1), location.time.toFixed(3) + ' s'])].join(' · '),
        }
        if (action === 'review') setReview({ url: preview, quote, target })
        else insertComposerReference({ kind: 'quote', quote }, target)
      }
    } catch { notify(t('模型或关联资源已变化，请重新打开。','The model or its resources changed. Reopen the file.'), 'info') }
  }
  const button = (title: string, icon: ReactNode, click: () => void, pressed?: boolean) => <button type="button" data-hbs-tooltip={title} aria-label={title} onClick={click} aria-pressed={pressed}>{icon}</button>
  const ready = state && view && !error
  const status = error ? t('无法预览','Unavailable') : !state ? t('正在加载','Loading') : state.duration ? (state.time.toFixed(2) + ' / ' + state.duration.toFixed(2) + ' s') : t('三维模型','3D model')
  const header = surface === 'chat' && <div className="hbs-scene-heading">
    {collapsed && thumb ? <img src={thumb} alt="" /> : <Box />}
    <strong data-hbs-tooltip={workspacePath ? workspacePath.replace(/[\\/]$/u, '') + '/' + relativePath : relativePath}>{name}</strong><small>{status}</small>
    {onSide && button(t('侧栏打开','Open in sidebar'), <PanelRight />, onSide)}
    {onFiles && <button type="button" aria-label={t('文件操作','File actions')} onClick={e => onFiles(e.currentTarget)}><Ellipsis /></button>}
    {button(collapsed ? t('展开','Expand') : t('收起','Collapse'), <ChevronUp style={{ transform: collapsed ? 'rotate(180deg)' : undefined }} />, () => collapsed ? setCollapsed(false) : fold())}
  </div>
  const controls = ready && <>
    {button(t('线框','Wireframe'), <Boxes />, () => view.wireframe(!state.wire), state.wire)}
    {button(t('详情','Details'), <Info />, () => setDetail(!detail), detail)}
    {!readOnly && button(t('框选画面并批注','Annotate a region'), <Scan />, () => void act('review'))}
    {!readOnly && button(t('截图到草稿','Capture frame'), <Camera />, () => void act('capture'))}
    {!readOnly && button(t('引用视角','Quote view'), <TextQuote />, () => void act('quote'))}
    {surface !== 'dialog' && button(t('放大查看','Expand preview'), <Maximize2 />, () => void act('expand'))}
  </>
  const minus = button(t('缩小','Zoom out'), <Minus />, () => view?.magnify(1 / 1.2))
  const plus = button(t('放大','Zoom in'), <Plus />, () => view?.magnify(1.2))
  const toolbar = ready && <>
    <div className="hbs-activity-island">
      {state.view !== 'quad' && <ThemedSelect aria-label={t('视角','View')} value={state.view} onChange={e => view.setView(e.target.value as SceneFrame['view'])}>
        {Object.entries(labels).filter(([id]) => id !== 'quad').map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </ThemedSelect>}
      {button(labels.quad, <><Grid2X2 />{!compact && labels.quad}</>, () => view.setView(state.view === 'quad' ? 'perspective' : 'quad'), state.view === 'quad')}
      {compact ? <button ref={moreButton} type="button" aria-label={t('更多','More')} aria-expanded={more}
        onClick={() => { setMore(!more); setDetail(false) }}><Ellipsis /></button> : controls}
    </div>
    <div className="hbs-activity-island">
      <ThemedSelect aria-label={t('选择部件','Select object')} value={state.node} onChange={e => view.select(Number(e.target.value))}>
        <option value="-1">{t('整个场景','Scene')}</option>
        {view.nodes.map((item, i) => <option key={item.uuid} value={i}>{objectName(item,i)}</option>)}
      </ThemedSelect>
      {!compact && minus}
      {button(t('适合窗口','Fit to view'), Math.round(state.zoom * 100) + '%', () => view.focus())}
      {!compact && plus}
    </div>
    {compact && more && !detail && <div className="hbs-activity-island hbs-scene-actions">{controls}{minus}{plus}</div>}
    {detail && <div className="hbs-activity-island hbs-scene-detail" ref={detailPanel}>
      <strong>{selected(state.node)}</strong>
      <span>{t('尺寸（场景单位）','Size (scene units)')} · {view.dimensions().map(n => Number(n.toPrecision(4))).join(' × ')}</span>
      <span>{view.nodes.length} {t('个对象','objects')} · {view.triangles.toLocaleString()} {t('个三角面','triangles')}</span>
      <label><input type="checkbox" checked={grid} onChange={e => { shared.grid = e.target.checked; setGrid(e.target.checked); view.grid(e.target.checked) }} /> {t('网格','Grid')}</label>
      {button(t('聚焦','Focus'), t('聚焦','Focus'), () => { view.focus(state.node); dismissDetails() })}
      {compact && button(t('关闭','Close'), t('关闭','Close'), dismissDetails)}
    </div>}
  </>
  const timeline = ready && !!state.duration && <>
    {button(state.playing ? t('暂停','Pause') : t('播放','Play'), state.playing ? <Pause /> : <Play />, () => view.play())}
    {button(t('循环播放','Loop'), <Repeat />, () => {
      shared.loop = !loop
      view.loop(!loop)
      setLoop(!loop)
    }, loop)}
    {!compact && <span>{state.time.toFixed(2)} s</span>}
    <input type="range" min={0} max={state.duration} step="any" value={state.time} aria-label={t('动画时间','Time')} onChange={e => view.seek(e.target.valueAsNumber)} />
    {view.clips.length > 1 && <ThemedSelect aria-label={t('动画','Clip')} value={state.clip} onChange={e => view.chooseClip(Number(e.target.value))}>
      {view.clips.map((item,i) => <option key={i} value={i}>{item.name || '#' + (i + 1)}</option>)}
    </ThemedSelect>}
    <ThemedSelect aria-label={t('倍速','Speed')} value={rate} onChange={e => { shared.rate = Number(e.target.value); setRate(Number(e.target.value)); view.rate(Number(e.target.value)) }}>
      {[.25,.5,1,2].map(n => <option value={n} key={n}>{n}×</option>)}
    </ThemedSelect>
  </>
  return <div className="hbs-scene" ref={root} data-surface={surface} data-preview-menu-open={detail || more}
    onKeyDown={e => {
      if (e.key === 'Escape' && (detail || more)) { e.preventDefault(); e.stopPropagation(); dismissDetails(); return }
      if (!view || !(e.target instanceof HTMLCanvasElement) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === ' ' && state?.duration) view.play()
      else if (e.key === '+' || e.key === '=') view.magnify(1.2)
      else if (e.key === '-') view.magnify(1 / 1.2)
      else if (e.key === '0') view.focus()
      else if (e.key.toLowerCase() === 'f') view.focus(state?.node)
      else return
      e.preventDefault()
      e.stopPropagation()
    }}>
    <ActivityPreview phase={error ? 'failed' : collapsed ? 'settled' : state?.playing ? 'running' : 'ready'}
      header={header} label={name} toolbar={toolbar} timeline={timeline} compact={collapsed} pinned={detail || more}>
      <div ref={mount} className="hbs-scene-mount" onPointerDown={() => { setMark(undefined); setDetail(false); setMore(false) }} />
      {ready && mark && <span className="hbs-review-mark" style={{ left: mark.x*100+'%', top: mark.y*100+'%', width: mark.width*100+'%', height: mark.height*100+'%' }} />}
      {error ? <div className="hbs-scene-center" role="alert">
        {error.includes('scene_version_changed') ? t('此版本已失效','Version unavailable') : t('无法显示模型，请检查格式、关联文件和图形加速。','Check the format, resources and graphics acceleration.')}
        {button(t('重试','Retry'), <RotateCcw />, () => setAttempt(v => v + 1))}
      </div> : !ready ? <div className="hbs-scene-center" role="status">{t('正在加载模型…','Loading model…')}</div>
        : state.view === 'quad' && <div className="hbs-scene-quad">{[labels.top, labels.perspective, labels.front, labels.right].map(l => <div key={l}><span>{l}</span></div>)}</div>}
    </ActivityPreview>
    {review && visible && !readOnly && <FrameReview frame={review} close={() => setReview(undefined)} />}
    {enlarged && visible && <SceneDialog viewState={shared} source={{ workspacePath, relativePath, scene: enlarged }} context={context} visible target={target} readOnly={readOnly} close={() => setEnlarged(undefined)} />}
  </div>
}
