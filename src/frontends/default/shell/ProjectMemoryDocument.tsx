// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Code2, Eye } from 'lucide-react'
import type { ProjectMemoryStatus } from '@shared/workspace/projectMemory'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { MonacoCodePane } from '@/features/files/components/MonacoCodePane'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from './PrototypeUi'
import { ProjectMemoryFileButton } from './ProjectMemoryFileButton'
import '@/features/files/components/CodeViewer.css'
import './ProjectMemoryDocument.css'

interface LoadedMemoryDocument {
  exists: boolean
  content: string
  absolutePath: string
  sourceVersion: string | null
  legacyModifiedAt: number | null
}

/** Uses the same document window as prompts/skills and persists through the Host project-memory owner without pre-creating empty files. */
export function ProjectMemoryDocument({ status, onClose }: { status: ProjectMemoryStatus; onClose: () => void }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const [doc, setDoc] = useState<LoadedMemoryDocument | null>(null)
  const [content, setContent] = useState('')
  const [mode, setMode] = useState<'source' | 'preview'>(status.status === 'missing' ? 'source' : 'preview')
  const [busy, setBusy] = useState<'read' | 'save' | null>('read')
  const [error, setError] = useState('')
  const active = useRef(true)
  const pending = useRef(false)
  const closing = useRef(false)
  const revision = useRef(0)
  const selector = useMemo(() => ({
    workspaceId: status.workspaceId,
    ...(status.sessionId ? { sessionId: status.sessionId } : {}),
  }), [status.sessionId, status.workspaceId])
  const context = useMemo(() => buildWorkspaceFileOperationContext({
    workspace: { id: status.workspaceId, path: status.workspacePath, kind: status.sessionId ? 'worktree' : 'main', sessionId: status.sessionId },
    source: 'files-view',
    bindSession: false,
  }), [status])
  const dirty = Boolean(doc && (doc.exists ? content !== doc.content : content.length > 0))
  const fallbackAbsolutePath = status.storagePath ?? `${status.workspacePath.replace(/[\\/]+$/u, '')}/${status.relativePath}`
  const load = useCallback(async () => {
    const request = ++revision.current
    setBusy('read'); setError('')
    try {
      if (typeof window.workbench.readProjectMemoryDocument === 'function') {
        const snapshot = await window.workbench.readProjectMemoryDocument(selector)
        if (!active.current || request !== revision.current) return
        setDoc({
          exists: snapshot.exists,
          content: snapshot.content,
          absolutePath: snapshot.absolutePath,
          sourceVersion: snapshot.sourceVersion ?? null,
          legacyModifiedAt: null,
        })
        setContent(snapshot.content)
        if (!snapshot.exists) setMode('source')
        return
      }
      if (status.status === 'missing') {
        if (!active.current || request !== revision.current) return
        setDoc({
          exists: false,
          content: '',
          absolutePath: fallbackAbsolutePath,
          sourceVersion: null,
          legacyModifiedAt: null,
        })
        setContent('')
        setMode('source')
        return
      }
      const result = await window.workbench.readWorkspaceFile(status.workspacePath, status.relativePath, context)
      if (!active.current || request !== revision.current) return
      if (!result.isText || result.readMode === 'metadata') throw new Error(t('projectMemory.incompleteRead'))
      setDoc({
        exists: true,
        content: result.content,
        absolutePath: result.absolutePath ?? fallbackAbsolutePath,
        sourceVersion: null,
        legacyModifiedAt: result.lastModifiedAt ?? null,
      })
      setContent(result.content)
    } catch (failure) {
      if (active.current && request === revision.current) setError(String(failure))
    } finally {
      if (active.current && request === revision.current) setBusy(null)
    }
  }, [context, fallbackAbsolutePath, selector, status.relativePath, status.status, status.workspacePath, t])
  useEffect(() => { active.current = true; void load(); return () => { active.current = false; revision.current += 1 } }, [load])
  const confirmDiscard = async () => !dirty || await ui.confirm({ title: t('projectMemory.unsavedTitle'), body: t('projectMemory.unsavedBody'), label: t('projectMemory.discard') })
  const reload = async () => { if (!busy && !pending.current && await confirmDiscard() && active.current) await load() }
  const close = async () => {
    if (pending.current || closing.current) return
    closing.current = true
    try { if (await confirmDiscard() && active.current) onClose() }
    finally { closing.current = false }
  }
  const save = async () => {
    if (busy || pending.current || !doc || !dirty) return
    pending.current = true; setBusy('save'); setError('')
    try {
      if (typeof window.workbench.writeProjectMemoryDocument === 'function') {
        const saved = await window.workbench.writeProjectMemoryDocument({
          ...selector,
          content,
          expectedSourceVersion: doc.exists ? doc.sourceVersion : null,
        })
        if (!active.current) return
        setDoc({
          exists: saved.exists,
          content: saved.content,
          absolutePath: saved.absolutePath,
          sourceVersion: saved.sourceVersion ?? null,
          legacyModifiedAt: null,
        })
        setContent(saved.content)
        return
      }
      const result = await window.workbench.writeWorkspaceFile(status.workspacePath, status.relativePath, content, doc.legacyModifiedAt, context)
      if (!active.current) return
      setDoc({
        exists: true,
        content: result.content,
        absolutePath: result.absolutePath ?? fallbackAbsolutePath,
        sourceVersion: null,
        legacyModifiedAt: result.lastModifiedAt ?? null,
      })
      setContent(result.content)
    } catch (failure) {
      if (active.current) setError(String(failure))
    } finally {
      pending.current = false
      if (active.current) setBusy(null)
    }
  }
  return <div className="project-memory-document" onKeyDown={event => {
    if (!event.altKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); void save() }
  }}><ConfigurationTemplate values={{ v: {
    edShow: true, edLabel: t('projectMemory.title'), edCrumb: <>{t('projectMemory.title')}{dirty && <span className="project-memory-unsaved" role="status" aria-label={t('projectMemory.unsaved')} title={t('projectMemory.unsaved')}> •</span>}</>, edBusy: busy === 'save', edClose: () => { void close() },
    edHeadActs: [{ label: busy === 'save' ? uiText('保存中…') : uiText('保存'), disabled: Boolean(busy) || !dirty, click: () => { void save() }, bg: 'var(--accent)', fg: 'var(--accent-contrast)', bd: 'none' }],
    edShowDoc: true, edDocumentFill: true,
  } }} slots={{
    EditorTag: () => <ProjectMemoryFileButton status={status} absolutePath={doc?.absolutePath ?? fallbackAbsolutePath} exists={doc?.exists ?? status.status === 'ready'} context={context} dirty={dirty} reloadDisabled={Boolean(busy)} onReload={() => { void reload() }} />,
    EditorDocument: () => <div className="project-memory-page">
    <button type="button" className="project-memory-mode-toggle" disabled={!doc}
      aria-label={t(mode === 'source' ? 'projectMemory.showPreview' : 'projectMemory.showSource')}
      data-hbs-tooltip={t(mode === 'source' ? 'projectMemory.showPreview' : 'projectMemory.showSource')}
      onClick={() => setMode(value => value === 'source' ? 'preview' : 'source')}>
      {mode === 'source' ? <Eye size={16} aria-hidden="true" /> : <Code2 size={16} aria-hidden="true" />}
    </button>
    <div className="project-memory-document-message">
      {error && <div className="project-memory-error"><p role="alert">{error}</p><button type="button" className="project-memory-reload" disabled={Boolean(busy)} onClick={() => { void reload() }}>{t('projectMemory.reload')}</button></div>}
      {busy === 'read' && <p role="status">{t('projectMemory.loading')}</p>}
    </div>
    {doc && <>
      {/* Keep the source editor mounted so preview/save/error transitions retain selection and undo. */}
      <div className="project-memory-source" hidden={mode !== 'source'}>
        <MonacoCodePane resourceKey={`${status.workspaceId}:${doc.absolutePath}`} filePath={status.relativePath}
          content={content} language="markdown" appearance="document" ariaLabel={t('projectMemory.tab.source')}
          editable={!busy} onChange={value => setContent(value.content)} />
      </div>
      {mode === 'preview' && <div className="project-memory-preview"><PrototypeMarkdown content={content} workspaceRoot={status.workspacePath} relativePath={status.relativePath} sessionId={status.sessionId} /></div>}
    </>}
  </div> }} /></div>
}
