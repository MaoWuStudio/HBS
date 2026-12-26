// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { useCreateBlockNote } from '@blocknote/react'
import { de, en, es, fr, it, ja, ko, pt, ru, zh, zhTW, type Dictionary } from '@blocknote/core/locales'
import { BlockNoteView } from '@blocknote/ariakit'
import '@blocknote/ariakit/style.css'
import { documentTextChange, HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES, type HbsAnnotationAttachmentDraft, type HbsDocumentAnchor, type HbsDocumentEntry, type HbsDocumentProposal, type HbsDocumentRelocation, type HbsDocumentSnapshot } from '@hongbaoshu/frontend-api/experimental'
import { applyPluginEnvironmentLanguageMessages, ensurePluginLocaleLoaded, getPluginLocaleRevision, resolvePluginLocale, subscribePluginLocale, translatePluginText, type PluginLocale } from '../../shared/plugin-i18n'
import { appRequest, documents, listen } from './bridge'
import { applyTextareaInput, blockSelection, blockSourceSelection, sourceSelection } from './sourceEditing'
import { DOCUMENTS_ENGLISH } from './translations'
import './style.css'

const BLOCKNOTE_DICTIONARIES: Readonly<Record<PluginLocale, Dictionary>> = {
  'zh-CN': zh,
  'zh-TW': zhTW,
  'en-US': en,
  'ja-JP': ja,
  'ko-KR': ko,
  'fr-FR': fr,
  'de-DE': de,
  'es-ES': es,
  'ru-RU': ru,
  'pt-BR': pt,
  'it-IT': it,
}

interface View {
  snapshot: HbsDocumentSnapshot
  text: string
  pendingText?: () => string
  projection: number
  composing: boolean
  sourceMode: boolean
  selection: HbsDocumentAnchor | null
  error?: string
  proposal?: HbsDocumentProposal
  aiCommand?: string
  saving?: Promise<void>
  capture?: () => Promise<string>
  navigation?: { requestId: string; anchor: HbsDocumentAnchor; annotationId?: string }
  navigationMessage?: string
  attachmentDrafts?: HbsAnnotationAttachmentDraft[]
  attachmentReading?: number
  attachmentError?: string
}
const id = () => crypto.randomUUID()
const title = (name: string) => name.replace(/\.md$/iu, '')
const DOC_TREE_DRAG_MIME = 'application/x-hbs-document-entry'

function readViewText(view: View): string {
  if (view.pendingText) {
    view.text = view.pendingText()
    view.pendingText = undefined
  }
  return view.text
}

function hasEdits(view: View): boolean {
  return Boolean(view.pendingText) || view.text !== view.snapshot.markdown
}

function Editor({ view, locale, uiText, onInput, onSelection, onProjection, onHistory }: {
  view: View; locale: PluginLocale; uiText: (source: string, params?: Record<string, string | number>) => string
  onInput: (value: string | (() => string)) => void; onSelection: (selection: HbsDocumentAnchor | null) => void
  onProjection: () => void; onHistory: (redo: boolean) => void
}) {
  const dictionary = BLOCKNOTE_DICTIONARIES[locale] ?? en
  const editor = useCreateBlockNote({ disableExtensions: ['history'], dictionary }, [dictionary])
  const loading = useRef(false), generation = useRef(0), prefix = useRef('')
  const [sourceMode, setSourceMode] = useState(view.sourceMode)
  const [readyProjection, setReadyProjection] = useState(0)
  const sourceEditor = useRef<HTMLTextAreaElement>(null)
  const current = useRef(view); current.current = view
  useEffect(() => {
    const sequence = ++generation.current
    const raw = readViewText(view)
    prefix.current = /^(---\r?\n[\s\S]*?\r?\n---\r?\n)/u.exec(raw)?.[0] ?? ''
    loading.current = true
    void (async () => {
      const body = raw.slice(prefix.current.length)
      const blocks = await editor.tryParseMarkdownToBlocks(body)
      if (sequence !== generation.current) return
      editor.replaceBlocks(editor.document, blocks.length ? blocks : [{ type: 'paragraph' }])
      const roundTrip = await editor.blocksToMarkdownLossy(editor.document)
      if (sequence !== generation.current) return
      const source = roundTrip.trimEnd() !== body.trimEnd()
      view.sourceMode = source; setSourceMode(source); loading.current = false; setReadyProjection(value => value + 1)
    })().catch(error => { view.error = String(error); view.sourceMode = true; setSourceMode(true); loading.current = false; onProjection() })
    return () => { generation.current++ }
  }, [editor, view.projection])
  useEffect(() => {
    const target = view.navigation, textarea = sourceEditor.current
    if (target) readViewText(view)
    if (loading.current || !target || target.annotationId || view.text.slice(target.anchor.from, target.anchor.to) !== target.anchor.quote) return
    if (sourceMode && textarea) {
      const offset = (position: number) => view.text.slice(0, position).replace(/\r\n?/gu, '\n').length
      textarea.focus(); textarea.setSelectionRange(offset(target.anchor.from), offset(target.anchor.to)); textarea.scrollIntoView({ block: 'center' })
      return
    }
    let active = true
    const observed = view.text
    void blockSourceSelection(editor, observed, target.anchor, prefix.current).then(selection => {
      if (!active || view.navigation !== target || view.pendingText || view.text !== observed) return
      if (!selection) { view.navigationMessage = uiText('已打开来源文档；当前编辑模式无法精确定位此选区，原文仍保留。'); onProjection(); return }
      const start = editor.prosemirrorView.domAtPos(selection.from), end = editor.prosemirrorView.domAtPos(selection.to)
      editor.prosemirrorView.focus()
      globalThis.getSelection()?.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
      ;(start.node.parentElement ?? editor.prosemirrorView.dom).scrollIntoView({ block: 'center' })
    }).catch(error => { if (active) { view.navigationMessage = uiText('来源定位未完成：{{error}}', { error: String(error) }); onProjection() } })
    return () => { active = false }
  }, [editor, sourceMode, readyProjection, uiText, view.navigation?.requestId])
  const captureCurrent = () => sourceMode ? readViewText(view) : prefix.current + editor.blocksToMarkdownLossy(editor.document)
  view.capture = async () => view.composing ? captureCurrent() : readViewText(view)
  const select = async () => {
    const quote = editor.getSelectedText()
    // Keep the captured range while focus moves into the annotation/AI fields.
    if (!quote) return
    const observed = editor.prosemirrorState, text = readViewText(current.current)
    const anchor = await blockSelection(editor, text, prefix.current)
    if (editor.prosemirrorState === observed && current.current.text === text) onSelection(anchor)
  }
  return <div className="document-editor" onCompositionStart={() => { view.composing = true }} onCompositionEnd={() => { view.composing = false; onInput(captureCurrent()) }}
    onKeyDownCapture={event => {
      if ((event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y')) {
        event.preventDefault(); event.stopPropagation(); onHistory(event.shiftKey || event.key.toLowerCase() === 'y')
      }
    }}>
    <button className="source-toggle" onClick={() => { readViewText(view); view.navigation = undefined; view.sourceMode = !sourceMode; setSourceMode(!sourceMode); if (sourceMode) { view.projection++; onProjection() } }}>{uiText(sourceMode ? '原文编辑' : '块编辑')}</button>
    {sourceMode ? <textarea ref={sourceEditor} aria-label={uiText('Markdown 正文')} value={view.text} spellCheck={false} onChange={event => onInput(applyTextareaInput(view.text, event.target.value))}
      onSelect={event => { const { selectionStart, selectionEnd } = event.currentTarget; const selection = sourceSelection(view.text, selectionStart, selectionEnd); if (selection) onSelection(selection) }}
      onMouseUp={event => { const { selectionStart, selectionEnd } = event.currentTarget; const selection = sourceSelection(view.text, selectionStart, selectionEnd); if (selection) onSelection(selection) }} />
      : <BlockNoteView editor={editor} onSelectionChange={() => { void select() }} onChange={() => {
        if (loading.current) return
        const blocks = editor.document, frontmatter = prefix.current
        onInput(() => frontmatter + editor.blocksToMarkdownLossy(blocks))
      }} />}
  </div>
}

function App() {
  const [locale, setLocale] = useState<PluginLocale>(() => resolvePluginLocale(document.documentElement.lang))
  const localeRevision = useSyncExternalStore(subscribePluginLocale, getPluginLocaleRevision, getPluginLocaleRevision)
  const localeRef = useRef(locale)
  localeRef.current = locale
  useEffect(() => {
    void ensurePluginLocaleLoaded(locale)
  }, [locale])
  const uiText = useCallback(
    (source: string, params?: Record<string, string | number>) => {
      void localeRevision
      return translatePluginText(locale, source, DOCUMENTS_ENGLISH, params)
    },
    [locale, localeRevision],
  )
  const uiTextNow = (source: string, params?: Record<string, string | number>) =>
    translatePluginText(localeRef.current, source, DOCUMENTS_ENGLISH, params)
  const colonSep = () => (localeRef.current === 'zh-CN' || localeRef.current === 'zh-TW' || localeRef.current === 'ja-JP' ? '：' : ': ')
  const [entries, setEntries] = useState<readonly HbsDocumentEntry[]>([])
  const [catalogIssues, setCatalogIssues] = useState<readonly { path: string }[]>([])
  const [active, setActiveState] = useState<string | null>(null), [parentId, setParentId] = useState<string | null>(null)
  const [workspace, setWorkspace] = useState(''), [error, setError] = useState(''), [closing, setClosing] = useState(false)
  const [relocationIssues, setRelocationIssues] = useState<readonly string[]>([])
  const [entryName, setEntryName] = useState(''), [note, setNote] = useState(''), [instruction, setInstruction] = useState('')
  const [menu, setMenu] = useState(false)
  const [draggedEntryId, setDraggedEntryId] = useState<string | null>(null)
  const [dropFolderId, setDropFolderId] = useState<string | 'root' | null>(null)
  const [sidebarFileDrag, setSidebarFileDrag] = useState(false)
  const [emptyFileDrag, setEmptyFileDrag] = useState(false)
  const [annotationFileDrag, setAnnotationFileDrag] = useState(false)
  useEffect(() => {
    if (!draggedEntryId && !dropFolderId && !sidebarFileDrag && !emptyFileDrag && !annotationFileDrag) return
    const clearAll = () => {
      setDraggedEntryId(null)
      setDropFolderId(null)
      setSidebarFileDrag(false)
      setEmptyFileDrag(false)
      setAnnotationFileDrag(false)
    }
    let scheduled = false
    const scheduleReset = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        clearAll()
      })
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') clearAll() }
    const onMouseMove = (event: MouseEvent) => { if (event.buttons === 0) clearAll() }
    window.addEventListener('dragend', scheduleReset, true)
    window.addEventListener('drop', scheduleReset, true)
    window.addEventListener('blur', clearAll)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousemove', onMouseMove, { passive: true })
    return () => {
      window.removeEventListener('dragend', scheduleReset, true)
      window.removeEventListener('drop', scheduleReset, true)
      window.removeEventListener('blur', clearAll)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousemove', onMouseMove)
    }
  }, [annotationFileDrag, draggedEntryId, dropFolderId, emptyFileDrag, sidebarFileDrag])
  const [, refresh] = useReducer(value => value + 1, 0)
  const views = useRef(new Map<string, View>()).current
  const activeViewId = useRef<string | null>(null)
  const setActive = (id: string | null) => {
    const previous = activeViewId.current && views.get(activeViewId.current)
    if (previous && id !== activeViewId.current) readViewText(previous)
    activeViewId.current = id
    setActiveState(id)
  }
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>()).current
  const stopped = useRef(false)
  const navigationEpoch = useRef(0)
  const actionTail = useRef<Promise<unknown>>(Promise.resolve())
  const reloadCatalog = async () => {
    const catalog = await documents('catalog.list', {})
    setEntries(catalog.entries); setCatalogIssues(catalog.issues)
  }
  const report = (failure: unknown) => { setError(failure instanceof Error ? failure.message : String(failure)); refresh() }
  const run = (work: () => Promise<unknown>) => { setError(''); setRelocationIssues([]); actionTail.current = actionTail.current.then(work, work).catch(report) }
  const acceptRelocation = (entry: HbsDocumentRelocation) => {
    setEntries(current => current.map(previous => previous.id === entry.id ? entry : previous))
    setRelocationIssues(entry.issues ?? [])
    setMenu(false)
  }
  const accept = (view: View, snapshot: HbsDocumentSnapshot, project = false) => {
    const dirty = readViewText(view) !== view.snapshot.markdown
    if (dirty && snapshot.markdown !== view.snapshot.markdown) {
      view.error = uiTextNow('文档已改变，未提交输入仍保留；请核对或保存为恢复草稿。'); refresh(); return
    }
    view.snapshot = snapshot; if (!dirty) view.text = snapshot.markdown; view.error = undefined
    if (project) view.projection++
    refresh()
  }
  const commit = async (documentId: string, save = true, drain = true) => {
    const view = views.get(documentId)
    if (!view || view.snapshot.readOnlyReason || view.composing || stopped.current) return
    clearTimeout(timers.get(documentId)); timers.delete(documentId)
    while (view.saving) await view.saving
    const operation = async () => {
      while (!view.composing && !stopped.current) {
        const text = readViewText(view), before = view.snapshot
        if (text !== before.markdown) {
          view.snapshot = await documents('editing.transact', { documentId, expectedRevision: before.revision, commandId: id(), edits: documentTextChange(before.markdown, text) })
        }
        if (save && !stopped.current) view.snapshot = await documents('editing.flush', { documentId })
        if (!drain || (!view.pendingText && view.text === text)) break
      }
      view.error = undefined; refresh()
    }
    view.saving = operation().catch(failure => { view.error = failure instanceof Error ? failure.message : String(failure); refresh(); throw failure }).finally(() => { view.saving = undefined; refresh() })
    await view.saving
  }
  const closeTab = async (key: string, item: View) => {
    if (item.composing && item.capture) {
      item.text = await item.capture()
      item.pendingText = undefined
      item.composing = false
    }
    await commit(key)
    discardViewAttachments(item)
    views.delete(key)
    if (activeViewId.current === key) setActive([...views.keys()][0] ?? null)
    refresh()
  }
  const open = async (documentId: string, sourceNavigation?: number) => {
    const epoch = sourceNavigation ?? ++navigationEpoch.current
    if (!views.has(documentId)) {
      const snapshot = await documents('editing.open', { documentId })
      if (epoch !== navigationEpoch.current || stopped.current) return
      views.set(documentId, { snapshot, text: snapshot.markdown, projection: 0, composing: false, sourceMode: false, selection: null })
    }
    if (epoch !== navigationEpoch.current || stopped.current) return
    setActive(documentId); refresh()
    return views.get(documentId)!
  }
  const openSource = async (documentId: string, referenceId: string) => {
    const epoch = ++navigationEpoch.current
    const resolved = await documents('references.resolve', { referenceId })
    if (epoch !== navigationEpoch.current || stopped.current) return
    if (resolved.reference.documentId !== documentId || resolved.status === 'unavailable') throw new Error(uiTextNow('来源文档当前不可用，引用原文仍保留。'))
    const target = await open(documentId, epoch)
    if (!target) return
    const snapshot = await documents('editing.read', { documentId })
    if (epoch !== navigationEpoch.current || stopped.current) return
    target.navigation = undefined
    const location = resolved.location
    if (target.composing || target.saving || hasEdits(target)) target.navigationMessage = uiTextNow('来源文档有未提交输入，已保留当前草稿；暂未定位引用。')
    else {
      accept(target, snapshot, snapshot.markdown !== target.snapshot.markdown)
      if (location?.status === 'exact' && snapshot.revision === location.revision && !snapshot.externalChanged) {
        const annotationId = snapshot.annotations.find(item => item.id === location.annotationId && item.visibility === 'visible')?.id
        target.navigation = { requestId: id(), anchor: location.anchor, ...(annotationId ? { annotationId } : {}) }
        target.navigationMessage = undefined
      } else target.navigationMessage = !location || location.status === 'unrecorded'
        ? uiTextNow('已打开来源文档；此旧引用未记录选区位置。')
        : uiTextNow('已打开来源文档；原文已改变，未自动定位旧选区。')
    }
    refresh()
  }
  useEffect(() => listen(event => {
    if (event.channel === 'hbs:app-ready') { setWorkspace(String(event.workspaceName ?? '')); void reloadCatalog().catch(report) }
    if (event.channel === 'hbs:app-close-cancelled') { stopped.current = false; setClosing(false); setError(uiTextNow('关闭未完成，当前文档和输入仍保留。')) }
    if (event.channel === 'hbs:ui-environment' && event.tokens && typeof event.tokens === 'object') {
      for (const [key, value] of Object.entries(event.tokens)) if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
      document.documentElement.dataset.theme = String(event.theme ?? 'light')
      const nextLanguage = String(event.language ?? 'zh-CN')
      applyPluginEnvironmentLanguageMessages(nextLanguage, (event as { languageMessages?: unknown }).languageMessages)
      document.documentElement.lang = nextLanguage
      setLocale(resolvePluginLocale(nextLanguage))
    }
    if (event.channel === 'hbs:app-context' && event.context && typeof event.context === 'object' && 'documentId' in event.context && typeof event.context.documentId === 'string') {
      const navigation = 'sourceNavigation' in event.context ? event.context.sourceNavigation : undefined
      if (navigation && typeof navigation === 'object' && 'referenceId' in navigation && typeof navigation.referenceId === 'string') void openSource(event.context.documentId, navigation.referenceId).catch(report)
      else void open(event.context.documentId).catch(report)
    }
    if (event.channel === 'hbs:documents-changed') {
      void reloadCatalog().catch(report)
      const eventData = event.event && typeof event.event === 'object' && !Array.isArray(event.event)
        ? event.event as Record<string, unknown>
        : {}
      const changedDocumentId = typeof eventData.documentId === 'string' ? eventData.documentId : undefined
      const candidates = changedDocumentId ? [views.get(changedDocumentId)] : [...views.values()]
      for (const view of candidates) if (view && !view.composing && !view.saving && !hasEdits(view)) {
        const observed = view.snapshot
        void documents('editing.read', { documentId: view.snapshot.entry.id }).then(snapshot => {
          if (!view.saving && !view.composing && view.snapshot === observed && !hasEdits(view) && view.text === observed.markdown) accept(view, snapshot, snapshot.markdown !== observed.markdown)
        }).catch(report)
      }
    }
    if (event.channel === 'hbs:app-closing') {
      stopped.current = true; navigationEpoch.current++; setClosing(true)
      for (const timer of timers.values()) clearTimeout(timer)
      void Promise.allSettled([...views].map(async ([documentId, view]) => {
        const [markdownResult] = await Promise.allSettled([
          Promise.resolve().then(() => view.capture?.() ?? readViewText(view)),
          Promise.resolve(view.saving).catch(() => undefined),
        ])
        if (markdownResult.status === 'rejected') report(markdownResult.reason)
        const markdown = markdownResult.status === 'fulfilled' ? markdownResult.value : readViewText(view)
        return { documentId, baseRevision: view.snapshot.revision, markdown }
      }))
        .then(settled => {
          const pending = settled.flatMap(entry => {
            if (entry.status === 'fulfilled') return [entry.value]
            report(entry.reason)
            return []
          })
          parent.postMessage({ channel: 'hbs:app-close-result', requestId: event.requestId,
            pending: pending.filter(item => item.markdown !== views.get(item.documentId)?.snapshot.markdown) }, '*')
        })
        .catch(error => {
          report(error)
          parent.postMessage({ channel: 'hbs:app-close-result', requestId: event.requestId, pending: [] }, '*')
        })
    }
  }), [])
  useEffect(() => () => { for (const timer of timers.values()) clearTimeout(timer) }, [])
  const view = active ? views.get(active) : undefined
  useEffect(() => {
    const annotationId = view?.navigation?.annotationId
    if (!annotationId) return
    const annotation = document.querySelector<HTMLElement>(`[data-document-annotation="${CSS.escape(annotationId)}"]`)
    annotation?.focus(); annotation?.scrollIntoView({ block: 'center' })
  }, [active, view?.navigation?.requestId])
  const folders = useMemo(() => entries.filter(entry => entry.kind === 'folder' && !entry.trashed), [entries])
  const history = async (redo: boolean) => {
    if (!active || !view) return
    await commit(active, false)
    accept(view, await documents(redo ? 'history.redo' : 'history.undo', { documentId: active, expectedRevision: view.snapshot.revision, commandId: id() }), true)
    await commit(active)
  }
  const create = async (kind: 'document' | 'folder') => {
    const name = entryName.trim() || uiTextNow(kind === 'folder' ? '新目录' : '未命名')
    const entry = await documents('catalog.create', { parentId, kind, name: kind === 'document' && !/\.md$/iu.test(name) ? `${name}.md` : name, commandId: id() })
    setEntryName(''); await reloadCatalog()
    if (kind === 'document') await open(entry.id)
    else setParentId(entry.id)
  }
  const importDroppedDocuments = async (files: readonly File[], targetParentId: string | null) => {
    const issues: string[] = []
    let lastOpenedId: string | null = null
    for (const file of files) {
      if (!/\.(md|markdown|txt)$/iu.test(file.name)) {
        issues.push(uiTextNow('{{name}}：仅支持导入 .md、.markdown 或 .txt 文本文件', { name: file.name }))
        continue
      }
      try {
        const content = await file.text()
        const stem = file.name.replace(/\.(md|markdown|txt)$/iu, '').trim() || uiTextNow('未命名')
        const created = await documents('catalog.create', {
          parentId: targetParentId,
          kind: 'document',
          name: `${stem}.md`,
          commandId: id(),
        })
        let snapshot = await documents('editing.open', { documentId: created.id })
        if (content !== snapshot.markdown) {
          snapshot = await documents('editing.transact', {
            documentId: created.id,
            expectedRevision: snapshot.revision,
            commandId: id(),
            edits: documentTextChange(snapshot.markdown, content),
          })
          snapshot = await documents('editing.flush', { documentId: created.id })
        }
        views.set(created.id, {
          snapshot,
          text: snapshot.markdown,
          projection: 0,
          composing: false,
          sourceMode: false,
          selection: null,
        })
        lastOpenedId = created.id
      } catch (failure) {
        issues.push(`${file.name}${colonSep()}${failure instanceof Error ? failure.message : String(failure)}`)
      }
    }
    await reloadCatalog()
    if (lastOpenedId) {
      navigationEpoch.current++
      setActive(lastOpenedId)
    }
    if (issues.length > 0) setError(issues.join('\n'))
    refresh()
  }
  const moveTreeEntry = async (entryId: string, targetParentId: string | null) => {
    const sourceEntry = entries.find(item => item.id === entryId)
    if (!sourceEntry || sourceEntry.trashed || entryId === targetParentId) return
    if (targetParentId) {
      const targetFolder = entries.find(item => item.id === targetParentId && item.kind === 'folder' && !item.trashed)
      if (!targetFolder) return
      if (sourceEntry.kind === 'folder' && (targetFolder.path === sourceEntry.path || targetFolder.path.startsWith(`${sourceEntry.path}/`))) {
        return
      }
    }
    if (views.has(entryId)) await commit(entryId)
    acceptRelocation(await documents('catalog.move', { entryId, parentId: targetParentId, commandId: id() }))
    await reloadCatalog()
  }
  const capture = async (annotationId?: string) => {
    if (!active || !view) throw new Error(uiTextNow('请先打开文档。'))
    await commit(active, false)
    const annotation = annotationId ? view.snapshot.annotations.find(item => item.id === annotationId) : undefined
    const anchor = annotation ? annotation.anchor ?? (view.selection?.quote === annotation.quote ? view.selection : null) : view.selection
    if (!anchor) throw new Error(uiTextNow('请先选择文档原文；无法直接定位的格式内容可在原文模式选择。'))
    return { documentId: active, expectedRevision: view.snapshot.revision, anchor, ...(annotationId ? { annotationId } : {}) }
  }
  const reference = async (destination: 'main' | 'side', annotationId?: string) => {
    const reference = await documents('references.capture', await capture(annotationId))
    await appRequest('conversation-drafts:attach-reference', { referenceId: reference.id, destination })
  }
  const annotate = async () => {
    const input = await capture()
    const target = view!, attachmentDraftIds = target.attachmentDrafts?.map(item => item.id) ?? []
    if (target.attachmentReading) return
    accept(target, await documents('annotations.create', { ...input, commandId: id(), note, attachmentDraftIds }))
    target.attachmentDrafts = target.attachmentDrafts?.filter(item => !attachmentDraftIds.includes(item.id))
    setNote(''); refresh()
  }
  const discardAttachment = (draftId: string) => { void documents('attachments.stage', { action: 'discard', id: draftId }).catch(() => {}) }
  const discardViewAttachments = (target: View) => { for (const item of target.attachmentDrafts ?? []) discardAttachment(item.id) }
  const stageAttachments = async (documentId: string, target: View, files: readonly File[]) => {
    const current = () => !stopped.current && views.get(documentId) === target
    target.attachmentReading = (target.attachmentReading ?? 0) + files.length
    target.attachmentError = undefined
    refresh()
    for (const file of files) {
      if (!current()) return
      let draftId: string | undefined
      try {
        const draft = await documents('attachments.stage', { action: 'begin', documentId, name: file.name, byteLength: file.size, ...(file.type ? { mimeType: file.type } : {}) })
        if (!draft) throw new Error(uiTextNow('未能创建附件草稿。'))
        draftId = draft.id
        for (let offset = 0; offset < file.size; offset += HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES) {
          if (!current()) { discardAttachment(draftId); return }
          const bytes = await file.slice(offset, offset + HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES).arrayBuffer()
          if (!current()) { discardAttachment(draftId); return }
          await documents('attachments.stage', { action: 'append', id: draftId, offset, bytes })
        }
        const ready = await documents('attachments.stage', { action: 'finish', id: draftId })
        if (!current()) { discardAttachment(draftId); return }
        if (!ready) throw new Error(uiTextNow('附件尚未完整读取。'))
        target.attachmentDrafts = [...target.attachmentDrafts ?? [], ready]
      } catch (error) {
        if (draftId) discardAttachment(draftId)
        if (current()) target.attachmentError = [target.attachmentError, `${file.name}${colonSep()}${String(error)}`].filter(Boolean).join('\n')
      } finally {
        target.attachmentReading = (target.attachmentReading ?? 1) - 1
        if (current()) refresh()
      }
    }
  }
  const generate = async () => {
    if (!view) return
    const input = await capture(), commandId = id(), target = view
    target.aiCommand = commandId; refresh()
    try { target.proposal = await documents('editing.propose', { ...input, instruction, commandId }); refresh() }
    finally { target.aiCommand = undefined; refresh() }
  }
  const hasFiles = (dt: DataTransfer | null | undefined) => Boolean(dt && ((dt.files?.length ?? 0) > 0 || Array.from(dt.types ?? []).includes('Files')))
  const hasDocTreeDrag = (dt: DataTransfer | null | undefined) => Boolean(dt && Array.from(dt.types ?? []).includes(DOC_TREE_DRAG_MIME))
  const listSep = locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja-JP' ? '、' : ', '
  return <div className="documents" inert={closing || undefined}>
    <aside className={['document-sidebar', sidebarFileDrag && !dropFolderId ? 'drop-target' : ''].filter(Boolean).join(' ')} onDragOver={event => {
      if (draggedEntryId || !hasFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setSidebarFileDrag(true)
    }} onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setSidebarFileDrag(false)
      }
    }} onDrop={event => {
      setSidebarFileDrag(false)
      if (draggedEntryId) return
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      run(() => importDroppedDocuments(files, parentId))
    }}>
      <header><span>▤</span><strong>{uiText('文档')}</strong><small>{workspace}</small></header>
      {catalogIssues.length > 0 && <div role="status" className="error">{uiText('部分目录无法完整读取，其他文档仍可使用。')}{catalogIssues.map(issue => issue.path || uiText('工作区根目录')).join(listSep)}</div>}
      <nav aria-label={uiText('文档目录')}><button className={[!parentId ? 'selected' : '', dropFolderId === 'root' ? 'drop-target' : ''].filter(Boolean).join(' ')} onClick={() => setParentId(null)} onDragOver={event => {
        if (!draggedEntryId && !hasDocTreeDrag(event.dataTransfer)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setDropFolderId('root')
      }} onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          if (dropFolderId === 'root') setDropFolderId(null)
        }
      }} onDrop={event => {
        const entryId = draggedEntryId || event.dataTransfer?.getData(DOC_TREE_DRAG_MIME)
        setDropFolderId(null)
        setDraggedEntryId(null)
        if (!entryId) return
        event.preventDefault()
        event.stopPropagation()
        run(() => moveTreeEntry(entryId, null))
      }}>{uiText('所有文档')}</button>
        {entries.map(entry => <div className={['tree-row', entry.kind === 'folder' && dropFolderId === entry.id ? 'drop-target' : ''].filter(Boolean).join(' ')} key={entry.id} style={{ paddingLeft: 10 + (entry.path.split('/').length - 1) * 14 }} draggable={!entry.trashed} onDragStart={event => {
          if (entry.trashed) { event.preventDefault(); return }
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData(DOC_TREE_DRAG_MIME, entry.id)
          setDraggedEntryId(entry.id)
        }} onDragEnd={() => { setDraggedEntryId(null); setDropFolderId(null) }} onDragOver={entry.kind === 'folder' && !entry.trashed ? event => {
          const isInternal = Boolean(draggedEntryId || hasDocTreeDrag(event.dataTransfer))
          const isExternalFiles = !isInternal && hasFiles(event.dataTransfer)
          if (!isInternal && !isExternalFiles) return
          if (isInternal && draggedEntryId === entry.id) {
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
            setDropFolderId(null)
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = isInternal ? 'move' : 'copy'
          setSidebarFileDrag(false)
          setDropFolderId(entry.id)
        } : undefined} onDragLeave={entry.kind === 'folder' ? event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            if (dropFolderId === entry.id) setDropFolderId(null)
          }
        } : undefined} onDrop={entry.kind === 'folder' && !entry.trashed ? event => {
          const internalId = draggedEntryId || event.dataTransfer?.getData(DOC_TREE_DRAG_MIME)
          setDropFolderId(null)
          setDraggedEntryId(null)
          setSidebarFileDrag(false)
          if (internalId) {
            event.preventDefault()
            event.stopPropagation()
            run(() => moveTreeEntry(internalId, entry.id))
            return
          }
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (!files.length) return
          event.preventDefault()
          event.stopPropagation()
          run(() => importDroppedDocuments(files, entry.id))
        } : undefined}>
          <button className={entry.id === active || entry.id === parentId ? 'selected' : ''} disabled={entry.trashed}
            onClick={() => entry.kind === 'folder' ? setParentId(entry.id) : run(() => open(entry.id))}>{entry.trashed ? '⌫' : entry.kind === 'folder' ? '▾' : '▤'} {title(entry.name)}</button>
          {entry.trashed && <button aria-label={uiText('恢复 {{name}}', { name: title(entry.name) })} onClick={() => run(async () => { await documents('catalog.restore', { entryId: entry.id, commandId: id() }); await reloadCatalog() })}>{uiText('恢复')}</button>}
        </div>)}
      </nav>
      <footer><input aria-label={uiText('新文档或目录名称')} placeholder={uiText('名称')} value={entryName} onChange={event => setEntryName(event.target.value)} />
        <div><button onClick={() => run(() => create('document'))}>{uiText('＋ 新建文档')}</button><button onClick={() => run(() => create('folder'))}>{uiText('新目录')}</button></div>
      </footer>
    </aside>
    <main>
      <div className="document-tabs" role="tablist">{[...views].map(([key, item]) => <button role="tab" key={key} aria-selected={active === key} onClick={() => { navigationEpoch.current++; setActive(key) }}>
        {title(entries.find(entry => entry.id === key)?.name ?? item.snapshot.entry.name)}{hasEdits(item) || item.snapshot.dirty ? ' ·' : ''}
        <span role="button" aria-label={uiText('关闭 {{name}}', { name: title(item.snapshot.entry.name) })} onClick={event => { event.stopPropagation(); run(() => closeTab(key, item)) }}> ×</span>
      </button>)}<button aria-label={uiText('新建文档')} onClick={() => run(() => create('document'))}>＋</button>
        <span className="spacer" />{view && !view.snapshot.readOnlyReason && <button aria-label={uiText('页面菜单')} onClick={() => setMenu(!menu)}>•••</button>}
      </div>
      {(error || view?.error) && <div className="document-error" role="alert">{error || view?.error}</div>}
      {relocationIssues.length > 0 && <div className="document-error" role="status">{relocationIssues.join(' · ')}</div>}
      {view?.navigationMessage && <div role="status">{view.navigationMessage}</div>}
      {view ? <>
        {view.snapshot.readOnlyReason ? <div className="document-error" role="status">{view.snapshot.readOnlyReason} {uiText('当前显示磁盘上的只读原文。')}</div> : <div className="document-toolbar"><small>{uiText(view.snapshot.externalChanged ? '外部文件已改变' : view.saving ? '保存中…' : hasEdits(view) || view.snapshot.dirty ? '未保存' : '已保存')}</small>
          <button onClick={() => run(() => commit(active!))}>{uiText('保存')}</button><button disabled={!view.snapshot.canUndo && !hasEdits(view)} onClick={() => run(() => history(false))}>{uiText('撤销')}</button>
          <button disabled={!view.snapshot.canRedo} onClick={() => run(() => history(true))}>{uiText('重做')}</button>
          <button onClick={() => run(() => reference('side'))}>{uiText('引用到侧会话')}</button><button onClick={() => run(() => reference('main'))}>{uiText('引用到主会话')}</button>
        </div>}
        {menu && !view.snapshot.readOnlyReason && <div className="document-menu">
          <input aria-label={uiText('页面名称')} placeholder={uiText('新名称')} value={entryName} onChange={event => setEntryName(event.target.value)} />
          <button onClick={() => run(async () => { await commit(active!); acceptRelocation(await documents('catalog.rename', { entryId: active!, name: /\.md$/iu.test(entryName) ? entryName : `${entryName}.md`, commandId: id() })) })}>{uiText('重命名')}</button>
          <select aria-label={uiText('移动目标目录')} value={parentId ?? ''} onChange={event => setParentId(event.target.value || null)}><option value="">{uiText('根目录')}</option>{folders.map(folder => <option key={folder.id} value={folder.id}>{folder.path}</option>)}</select>
          <button onClick={() => run(async () => { await commit(active!); acceptRelocation(await documents('catalog.move', { entryId: active!, parentId, commandId: id() })) })}>{uiText('移动')}</button>
          <button onClick={() => run(async () => { await commit(active!); const copySuffix = uiText('副本'); const entry = await documents('catalog.duplicate', { entryId: active!, parentId, name: `${title(view.snapshot.entry.name)} ${copySuffix}.md`, commandId: id() }); await reloadCatalog(); await open(entry.id); setMenu(false) })}>{uiText('创建副本')}</button>
          <button onClick={() => run(async () => { await commit(active!); await documents('catalog.trash', { entryId: active!, commandId: id() }); discardViewAttachments(view); views.delete(active!); setActive([...views.keys()][0] ?? null); await reloadCatalog(); setMenu(false) })}>{uiText('移到回收站')}</button>
          <button onClick={() => run(async () => { await appRequest('workbench:open-instance'); setMenu(false) })}>{uiText('在侧工作面打开')}</button>
          <button onClick={() => run(async () => {
            await documents('editing.checkpoint', { documentId: active!, baseRevision: view.snapshot.revision, markdown: readViewText(view), commandId: id() })
            const current = await documents('editing.read', { documentId: active! })
            const next = current.externalChanged ? await documents('editing.reload', { documentId: active!, expectedRevision: current.revision, commandId: id() }) : current
            view.text = view.snapshot.markdown; accept(view, next, true)
          })}>{uiText('读取当前版本并保留草稿')}</button>
        </div>}
        <section className="documents-body">{[...views].map(([key, item]) => <div key={key} hidden={active !== key}>
          <h1>{title(entries.find(entry => entry.id === key)?.name ?? item.snapshot.entry.name)}</h1>
          {item.snapshot.recoveredDrafts.map((draft, index) => <div key={draft.id}><button onClick={() => run(async () => accept(item,
            await documents('editing.recover', { documentId: key, expectedRevision: item.snapshot.revision, commandId: id(), recoveryId: draft.id }), true))}>{uiText('恢复草稿 {{index}}', { index: index + 1 })}</button>
            <details><summary>{uiText('查看恢复草稿原文')}</summary><textarea aria-label={uiText('恢复草稿原文 {{index}}', { index: index + 1 })} readOnly value={draft.markdown} /></details></div>)}
          {item.snapshot.readOnlyReason ? <div className="document-editor"><textarea aria-label={uiText('Markdown 正文')} value={item.text} readOnly /></div>
            : <Editor view={item} locale={locale} uiText={uiText} onProjection={refresh} onSelection={selection => { item.selection = selection }} onHistory={redo => run(() => history(redo))}
              onInput={value => {
                if (stopped.current) return
                const wasPending = Boolean(item.pendingText)
                if (typeof value === 'function') item.pendingText = value
                else { item.pendingText = undefined; item.text = value }
                if (!wasPending || typeof value === 'string') refresh()
                clearTimeout(timers.get(key))
                if (!item.composing) timers.set(key, setTimeout(() => run(() => commit(key, true, false)), 900))
              }} />}
        </div>)}</section>
        {!view.snapshot.readOnlyReason && <section className={['document-annotations', annotationFileDrag ? 'drop-target' : ''].filter(Boolean).join(' ')} aria-label={uiText('批注与 AI 修改')} onDragOver={event => {
          if (!hasFiles(event.dataTransfer)) return
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
          setAnnotationFileDrag(true)
        }} onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            setAnnotationFileDrag(false)
          }
        }} onDrop={event => {
          setAnnotationFileDrag(false)
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (!files.length || !active) return
          event.preventDefault()
          event.stopPropagation()
          void stageAttachments(active, view, files)
        }}>
          {view.snapshot.annotationError && <p role="alert">{uiText('批注暂不可读取，原数据已保留：{{error}}', { error: view.snapshot.annotationError })}</p>}
          <div><input aria-label={uiText('批注内容')} placeholder={uiText('为选区添加批注…')} value={note} onChange={event => setNote(event.target.value)} /><button disabled={Boolean(view.attachmentReading)} onClick={() => run(annotate)}>{uiText('添加批注')}</button>
            <label className="attachment-picker">{uiText('附件')}<input aria-label={uiText('批注附件')} type="file" multiple onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''
              if (files.length && active) void stageAttachments(active, view, files)
            }} /></label>
            {view.attachmentReading ? <small role="status">{uiText('正在读取 {{count}} 个附件…', { count: view.attachmentReading })}</small> : null}
            {view.attachmentError && <small role="alert">{view.attachmentError}</small>}
            {view.attachmentDrafts?.map(item => <button type="button" key={item.id} aria-label={uiText('移除附件 {{name}}', { name: item.name })} onClick={() => {
              discardAttachment(item.id); view.attachmentDrafts = view.attachmentDrafts?.filter(draft => draft.id !== item.id); refresh()
            }}>{item.name} ×</button>)}
          </div>
          {view.snapshot.annotations.filter(annotation => annotation.visibility === 'visible').map(annotation => <article key={annotation.id} tabIndex={-1} data-document-annotation={annotation.id}><blockquote>{annotation.quote}</blockquote><p>{annotation.note}{annotation.resolved ? uiText(' · 已解决') : ''}</p>
            {annotation.replies.map(reply => <p key={reply.id}>↳ {reply.note}</p>)}
            {[...annotation.attachments, ...annotation.replies.flatMap(reply => reply.attachments ?? [])].map(item => <button type="button" key={item.id} aria-label={uiText('另存附件 {{name}}', { name: item.name })} onClick={() => {
              void documents('attachments.save', { documentId: active!, annotationId: annotation.id, attachmentId: item.id }).catch(report)
            }}>{item.name}</button>)}
            <button onClick={() => run(async () => accept(view, await documents('annotations.update', { documentId: active!, expectedRevision: view.snapshot.revision, commandId: id(), annotationId: annotation.id, reply: note })))}>{uiText('回复')}</button>
            <button onClick={() => run(async () => accept(view, await documents('annotations.update', { documentId: active!, expectedRevision: view.snapshot.revision, commandId: id(), annotationId: annotation.id, resolved: !annotation.resolved })))}>{uiText(annotation.resolved ? '恢复批注' : '解决')}</button>
            <button onClick={() => run(() => reference('side', annotation.id))}>{uiText('批注引用到侧会话')}</button>
          </article>)}
          <div><input aria-label={uiText('AI 修改要求')} placeholder={uiText('修改选区的要求')} value={instruction} onChange={event => setInstruction(event.target.value)} /><button disabled={Boolean(view.aiCommand)} onClick={() => run(async () => { void generate().catch(report) })}>{uiText('生成修改提案')}</button>
            {view.aiCommand && <button onClick={() => run(() => documents('editing.cancelProposal', { commandId: view.aiCommand! }))}>{uiText('取消')}</button>}
          </div>
          {view.proposal && <article><pre>{view.proposal.output}</pre><button onClick={() => run(async () => { const snapshot = await documents('editing.applyProposal', { documentId: active!, expectedRevision: view.snapshot.revision, proposalId: view.proposal!.id, commandId: id() }); accept(view, snapshot, true); await commit(active!) })}>{uiText('应用提案')}</button></article>}
        </section>}
      </> : <div className={['document-empty', emptyFileDrag ? 'drop-target' : ''].filter(Boolean).join(' ')} onDragOver={event => {
        if (!hasFiles(event.dataTransfer)) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setEmptyFileDrag(true)
      }} onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setEmptyFileDrag(false)
        }
      }} onDrop={event => {
        setEmptyFileDrag(false)
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (!files.length) return
        event.preventDefault()
        event.stopPropagation()
        run(() => importDroppedDocuments(files, parentId))
      }}>{uiText('打开一篇文档，新建文档，或拖入 .md / .txt 文件导入。')}</div>}
    </main>
  </div>
}
createRoot(document.getElementById('root')!).render(<App />)
