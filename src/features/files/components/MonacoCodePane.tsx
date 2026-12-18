// SPDX-License-Identifier: MPL-2.0
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { ThemeContext } from '@/theme/ThemeProvider'
import { AdaptiveMinimap } from './AdaptiveMinimap'
import { HighlightedCodePane } from './HighlightedCodePane'
import { fileSelectionLineRange, uniqueFileSelectionLineRange, type FileTextSelection } from '@/features/files/fileTextSelection'
import type { FileAnnotationMarker } from '@/features/files/fileAnnotationAnchors'

interface MonacoCodePaneProps {
  resourceKey?: string
  filePath?: string
  content: string
  editable?: boolean
  onChange?: ((payload: { resourceKey: string; filePath: string; content: string }) => void) | null
  onUndoAvailabilityChange?: ((payload: { resourceKey: string; filePath: string; canUndo: boolean }) => void) | null
  onControllerReady?: ((controller: MonacoCodePaneController | null) => void) | null
  language?: string | null
  appearance?: 'code' | 'document'
  ariaLabel?: string
  highlightRange?: {
    startLine?: number
    endLine?: number
  }
  loading?: boolean
  onSelectionChange?: (selection: FileTextSelection | null) => void
  annotationMarkers?: readonly FileAnnotationMarker[]
  onOpenAnnotation?: (id: string) => void
}

type MonacoApi = typeof import('monaco-editor')
type MonacoEditor = import('monaco-editor').editor.IStandaloneCodeEditor
type MonacoModel = import('monaco-editor').editor.ITextModel
type MonacoDecorations = import('monaco-editor').editor.IEditorDecorationsCollection
type MonacoRuntimeModule = typeof import('./monacoRuntime')
type MonacoDisposable = { dispose: () => void }
type CachedMonacoModelEntry = {
  model: MonacoModel
  filePath: string
  resourceKey: string
  estimatedBytes: number
  subscription: MonacoDisposable
}
const EMPTY_ANNOTATION_MARKERS: readonly FileAnnotationMarker[] = []

function syncAnnotationMarkers(editor: MonacoEditor, decorations: MonacoDecorations, markers: readonly FileAnnotationMarker[]) {
  const lineCount = editor.getModel()?.getLineCount() ?? 0
  editor.updateOptions({ glyphMargin: markers.length > 0 })
  decorations.set(markers.filter((marker) => marker.line <= lineCount).map((marker) => ({
    range: { startLineNumber: marker.line, startColumn: 1, endLineNumber: marker.line, endColumn: 1 },
    options: { glyphMarginClassName: `file-annotation-glyph file-annotation-glyph-${marker.number}` },
  })))
}

export interface MonacoCodePaneController {
  canUndoResource: (resourceKey: string) => boolean
  undoResource: (resourceKey: string) => Promise<boolean>
  openFindWidget: (resourceKey: string) => Promise<boolean>
  openReplaceWidget: (resourceKey: string) => Promise<boolean>
  removeResource: (resourceKey: string) => void
}

const shouldUseFallbackRenderer = typeof window === 'undefined' || import.meta.env.MODE === 'test'
const MONACO_EDITOR_PADDING_TOP = 8
const MONACO_EDITOR_PADDING_BOTTOM = 12
const MONACO_MODEL_CACHE_ENTRIES = 32
export const MONACO_MODEL_CACHE_MAX_BYTES = 16 * 1024 * 1024
const MINIMAP_MIN_WIDTH = 96
const MINIMAP_MAX_WIDTH = 320
const MINIMAP_DEFAULT_WIDTH = 124

export function resolveMonacoTypography(fontScale: number) {
  const normalizedScale = Math.min(130, Math.max(85, Math.round(fontScale))) / 100
  return {
    fontSize: Math.round(13 * normalizedScale),
    lineHeight: Math.round(22 * normalizedScale),
  }
}

function resolveMonacoFontFamily() {
  if (typeof document === 'undefined') {
    return 'monospace'
  }

  return getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'
}

function resolveMonacoLanguage(language?: string | null) {
  const normalizedLanguage = (language ?? '').toLowerCase()

  switch (normalizedLanguage) {
    case 'plaintext':
    case 'markdown':
    case 'javascript':
    case 'typescript':
    case 'json':
    case 'yaml':
    case 'xml':
    case 'html':
    case 'css':
    case 'scss':
    case 'sql':
    case 'python':
    case 'java':
    case 'go':
    case 'rust':
    case 'cpp':
    case 'c':
    case 'csharp':
    case 'bash':
    case 'powershell':
      return normalizedLanguage
    default:
      return 'plaintext'
  }
}

export function countMonacoTextLines(content: string): number {
  let lines = 1
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 0x0a) lines += 1
  }
  return lines
}

export function estimateMonacoModelBytes(content: string): number {
  return Math.min(Number.MAX_SAFE_INTEGER, content.length * 2)
}

function normalizeHighlightRange(content: string, highlightRange?: MonacoCodePaneProps['highlightRange']) {
  if (typeof highlightRange?.startLine !== 'number') {
    return null
  }

  const lineCount = countMonacoTextLines(content)
  const safeStart = Math.max(1, Math.min(lineCount, highlightRange.startLine))
  const requestedEnd = typeof highlightRange.endLine === 'number'
    ? highlightRange.endLine
    : highlightRange.startLine
  const safeEnd = Math.max(safeStart, Math.min(lineCount, requestedEnd))
  return {
    startLine: safeStart,
    endLine: safeEnd,
  }
}

function syncMonacoAppearance(editor: MonacoEditor, fontScale: number) {
  const { fontSize, lineHeight } = resolveMonacoTypography(fontScale)
  editor.updateOptions({
    fontFamily: resolveMonacoFontFamily(),
    fontSize,
    lineHeight,
  })
}

function syncMonacoHighlight(
  monaco: MonacoApi,
  editor: MonacoEditor,
  decorations: MonacoDecorations,
  highlightRange: ReturnType<typeof normalizeHighlightRange>,
) {
  if (!highlightRange) {
    decorations.set([])
    return
  }

  decorations.set([
    {
      range: new monaco.Range(
        highlightRange.startLine,
        1,
        highlightRange.endLine,
        1,
      ),
      options: {
        isWholeLine: true,
        className: 'code-viewer__monaco-highlighted-line',
      },
    },
  ])

  editor.revealLineInCenter(highlightRange.startLine)
}

function syncMinimapViewportState(
  editor: MonacoEditor,
  setViewportState: Dispatch<SetStateAction<{
    lineCount: number
    visibleEndLine: number
    visibleStartLine: number
  }>>,
) {
  const model = editor.getModel()
  const lineCount = model?.getLineCount() ?? 1
  const visibleRanges = editor.getVisibleRanges()
  const firstVisibleRange = visibleRanges[0]
  const lastVisibleRange = visibleRanges.at(-1)
  const nextState = {
    lineCount,
    visibleStartLine: firstVisibleRange?.startLineNumber ?? 1,
    visibleEndLine: lastVisibleRange?.endLineNumber ?? Math.min(lineCount, 1),
  }

  setViewportState((current) => (
    current.lineCount === nextState.lineCount
    && current.visibleStartLine === nextState.visibleStartLine
    && current.visibleEndLine === nextState.visibleEndLine
      ? current
      : nextState
  ))
}

export function MonacoCodePane({
  resourceKey,
  filePath = 'untitled',
  content,
  editable = false,
  onChange = null,
  onUndoAvailabilityChange = null,
  onControllerReady = null,
  language = null,
  appearance = 'code',
  ariaLabel,
  highlightRange,
  loading = false,
  onSelectionChange,
  annotationMarkers = EMPTY_ANNOTATION_MARKERS,
  onOpenAnnotation,
}: MonacoCodePaneProps) {
  const themeContext = useContext(ThemeContext)
  const themePreset = themeContext?.resolvedThemePreset ?? 'light'
  const activeExtensionTheme = themeContext?.activeExtensionTheme ?? null
  const fontScale = themeContext?.fontScale ?? 100
  const presentationOptions = useMemo<import('monaco-editor').editor.IEditorOptions>(() => ({
    ariaLabel,
    lineNumbers: appearance === 'document' ? 'off' : 'on',
    lineNumbersMinChars: appearance === 'document' ? 0 : 3,
    lineDecorationsWidth: appearance === 'document' ? 0 : 10,
    renderLineHighlight: appearance === 'document' ? 'none' : 'all',
    wordWrap: appearance === 'document' ? 'on' : 'off',
    guides: {
      indentation: appearance !== 'document',
      highlightActiveIndentation: appearance !== 'document',
    },
  }), [appearance, ariaLabel])
  const latestPresentationOptions = useRef(presentationOptions)
  latestPresentationOptions.current = presentationOptions
  const editorHostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MonacoEditor | null>(null)
  const modelRef = useRef<MonacoModel | null>(null)
  const cachedModelsRef = useRef(
    new BoundedLruMap<string, CachedMonacoModelEntry>(MONACO_MODEL_CACHE_ENTRIES),
  )
  const cachedModelBytesRef = useRef(0)
  const monacoRef = useRef<MonacoApi | null>(null)
  const decorationsRef = useRef<MonacoDecorations | null>(null)
  const annotationDecorationsRef = useRef<MonacoDecorations | null>(null)
  const latestAnnotationMarkers = useRef(annotationMarkers)
  const latestOpenAnnotation = useRef(onOpenAnnotation)
  latestAnnotationMarkers.current = annotationMarkers
  latestOpenAnnotation.current = onOpenAnnotation
  const runtimeRef = useRef<MonacoRuntimeModule | null>(null)
  const disposablesRef = useRef<MonacoDisposable[]>([])
  const resizeStateRef = useRef<{ pointerId: number; startWidth: number; startX: number } | null>(null)
  const [isResizingMinimap, setIsResizingMinimap] = useState(false)
  const [minimapWidth, setMinimapWidth] = useState(MINIMAP_DEFAULT_WIDTH)
  const [minimapResetVersion, setMinimapResetVersion] = useState(0)
  const [minimapViewport, setMinimapViewport] = useState(() => ({
    lineCount: countMonacoTextLines(content),
    visibleStartLine: 1,
    visibleEndLine: 1,
  }))
  const normalizedLanguage = useMemo(() => resolveMonacoLanguage(language), [language])
  const normalizedHighlightRange = useMemo(
    () => normalizeHighlightRange(content, highlightRange),
    [content, highlightRange],
  )
  const latestThemePresetRef = useRef(themePreset)
  const latestFontScaleRef = useRef(fontScale)
  const latestContentRef = useRef(content)
  const latestOnChangeRef = useRef(onChange)
  const latestOnSelectionChangeRef = useRef(onSelectionChange)
  const latestEditableRef = useRef(editable)
  const latestOnUndoAvailabilityChangeRef = useRef(onUndoAvailabilityChange)
  const latestLanguageRef = useRef(normalizedLanguage)
  const latestHighlightRangeRef = useRef(normalizedHighlightRange)
  const syncViewportMetricsLaterRef = useRef<number | null>(null)
  const externalSyncModelsRef = useRef(new Set<MonacoModel>())
  const activeResourceKey = resourceKey || filePath
  const latestResourceKeyRef = useRef(activeResourceKey)
  const latestFilePathRef = useRef(filePath)
  latestResourceKeyRef.current = activeResourceKey
  latestFilePathRef.current = filePath
  const readMinimapLine = useCallback((lineNumber: number) => {
    const model = editorRef.current?.getModel()
    return model && lineNumber >= 1 && lineNumber <= model.getLineCount()
      ? model.getLineContent(lineNumber)
      : ''
  }, [])

  latestThemePresetRef.current = themePreset
  latestFontScaleRef.current = fontScale
  latestContentRef.current = content
  latestOnChangeRef.current = onChange
  latestOnSelectionChangeRef.current = onSelectionChange
  latestEditableRef.current = editable
  latestOnUndoAvailabilityChangeRef.current = onUndoAvailabilityChange
  latestLanguageRef.current = normalizedLanguage
  latestHighlightRangeRef.current = normalizedHighlightRange

  const reportUndoAvailability = (entry: CachedMonacoModelEntry | null) => {
    if (!entry) {
      return
    }
    latestOnUndoAvailabilityChangeRef.current?.({
      resourceKey: entry.resourceKey,
      filePath: entry.filePath,
      canUndo: entry.model.canUndo(),
    })
  }

  const disposeCachedModelEntry = (entry: CachedMonacoModelEntry) => {
    cachedModelBytesRef.current = Math.max(0, cachedModelBytesRef.current - entry.estimatedBytes)
    if (modelRef.current === entry.model) {
      modelRef.current = null
    }
    entry.subscription.dispose()
    entry.model.dispose()
    latestOnUndoAvailabilityChangeRef.current?.({
      resourceKey: entry.resourceKey,
      filePath: entry.filePath,
      canUndo: false,
    })
  }

  const removeCachedModel = (targetResourceKey: string) => {
    const entry = cachedModelsRef.current.get(targetResourceKey)
    if (!entry) {
      return
    }

    cachedModelsRef.current.delete(targetResourceKey)
    disposeCachedModelEntry(entry)
  }

  const pruneCachedModelsToByteBudget = (protectedResourceKey: string) => {
    while (
      cachedModelBytesRef.current > MONACO_MODEL_CACHE_MAX_BYTES
      && cachedModelsRef.current.size > 1
    ) {
      let candidate: readonly [string, CachedMonacoModelEntry] | undefined
      for (const entry of cachedModelsRef.current.entriesIterator()) {
        if (entry[0] !== protectedResourceKey && entry[1].model !== modelRef.current) {
          candidate = entry
          break
        }
      }
      if (!candidate) break
      removeCachedModel(candidate[0])
    }
  }

  const runEditorAction = async (targetResourceKey: string, actionId: string) => {
    const editor = editorRef.current
    const entry = cachedModelsRef.current.get(targetResourceKey)
    if (!editor || !entry) {
      return false
    }

    if (editor.getModel() !== entry.model) {
      editor.setModel(entry.model)
      modelRef.current = entry.model
    }

    const action = editor.getAction(actionId)
    if (!action) {
      return false
    }

    editor.focus()
    await action.run()
    return true
  }

  const ensureCachedModel = (
    monaco: MonacoApi,
    nextResourceKey: string,
    nextFilePath: string,
    nextContent: string,
    nextLanguage: string,
  ) => {
    const existing = cachedModelsRef.current.get(nextResourceKey)
    if (!existing) {
      const activeModel = modelRef.current
      if (activeModel) {
        for (const [cachedResourceKey, cachedEntry] of cachedModelsRef.current.entriesIterator()) {
          if (cachedEntry.model === activeModel) {
            cachedModelsRef.current.get(cachedResourceKey)
            break
          }
        }
      }
      const model = monaco.editor.createModel(nextContent, nextLanguage)
      const entry: CachedMonacoModelEntry = {
        model,
        filePath: nextFilePath,
        resourceKey: nextResourceKey,
        estimatedBytes: estimateMonacoModelBytes(nextContent),
        subscription: { dispose: () => undefined },
      }
      entry.subscription = model.onDidChangeContent(() => {
        if (externalSyncModelsRef.current.has(model)) {
          return
        }
        const nextModelContent = model.getValue()
        const previousEstimatedBytes = entry.estimatedBytes
        entry.estimatedBytes = estimateMonacoModelBytes(nextModelContent)
        cachedModelBytesRef.current = Math.max(
          0,
          cachedModelBytesRef.current - previousEstimatedBytes + entry.estimatedBytes,
        )
        latestOnChangeRef.current?.({
          resourceKey: entry.resourceKey,
          filePath: entry.filePath,
          content: nextModelContent,
        })
        pruneCachedModelsToByteBudget(entry.resourceKey)
        reportUndoAvailability(entry)
      })
      cachedModelBytesRef.current += entry.estimatedBytes
      const evicted = cachedModelsRef.current.setAndTakeEvicted(nextResourceKey, entry)
      if (evicted) {
        disposeCachedModelEntry(evicted.value)
      }
      pruneCachedModelsToByteBudget(nextResourceKey)
      reportUndoAvailability(entry)
      return entry
    }

    existing.filePath = nextFilePath
    if (existing.model.getValue() !== nextContent) {
      const previousEstimatedBytes = existing.estimatedBytes
      externalSyncModelsRef.current.add(existing.model)
      try {
        existing.model.setValue(nextContent)
      } finally {
        externalSyncModelsRef.current.delete(existing.model)
      }
      existing.estimatedBytes = estimateMonacoModelBytes(nextContent)
      cachedModelBytesRef.current = Math.max(
        0,
        cachedModelBytesRef.current - previousEstimatedBytes + existing.estimatedBytes,
      )
    }
    monaco.editor.setModelLanguage(existing.model, nextLanguage)
    pruneCachedModelsToByteBudget(nextResourceKey)
    reportUndoAvailability(existing)
    return existing
  }

  useEffect(() => {
    const controller: MonacoCodePaneController = {
      canUndoResource: (targetResourceKey) => cachedModelsRef.current.get(targetResourceKey)?.model.canUndo() ?? false,
      undoResource: async (targetResourceKey) => {
        const entry = cachedModelsRef.current.get(targetResourceKey)
        if (!entry || !entry.model.canUndo()) {
          return false
        }
        await entry.model.undo()
        reportUndoAvailability(entry)
        return true
      },
      openFindWidget: async (targetResourceKey) => runEditorAction(targetResourceKey, 'actions.find'),
      openReplaceWidget: async (targetResourceKey) => runEditorAction(targetResourceKey, 'editor.action.startFindReplaceAction'),
      removeResource: (targetResourceKey) => {
        removeCachedModel(targetResourceKey)
      },
    }

    onControllerReady?.(controller)
    return () => onControllerReady?.(null)
  }, [onControllerReady])

  useEffect(() => {
    if (shouldUseFallbackRenderer || !editorHostRef.current) {
      return
    }

    let cancelled = false

    void Promise.all([
      import('monaco-editor'),
      import('./monacoRuntime'),
    ])
      .then(async ([monaco, runtime]) => {
        if (cancelled || !editorHostRef.current) {
          return
        }

        runtimeRef.current = runtime
        runtime.configureMonacoEnvironment()
        await runtime.ensureWorkbenchTextmateTokenization(monaco)
        if (cancelled || !editorHostRef.current) {
          return
        }
        const activeThemePreset = latestThemePresetRef.current
        const activeFontScale = latestFontScaleRef.current
        const activeContent = latestContentRef.current
        const activeLanguage = latestLanguageRef.current
        const activeHighlightRange = latestHighlightRangeRef.current
        const initialResourceKey = latestResourceKeyRef.current
        const initialFilePath = latestFilePathRef.current
        const themeName = runtime.defineWorkbenchMonacoTheme(monaco, activeThemePreset)
        const { fontSize, lineHeight } = resolveMonacoTypography(activeFontScale)
        monaco.editor.setTheme(themeName)
        const editor = monaco.editor.create(editorHostRef.current, {
          model: null,
          theme: themeName,
          readOnly: !latestEditableRef.current,
          automaticLayout: true,
          glyphMargin: false,
          folding: false,
          contextmenu: false,
          ...latestPresentationOptions.current,
          renderValidationDecorations: 'off',
          scrollBeyondLastLine: false,
          scrollBeyondLastColumn: 3,
          smoothScrolling: true,
          minimap: {
            enabled: false,
          },
          overviewRulerBorder: false,
          overviewRulerLanes: 0,
          scrollbar: {
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
          },
          fontFamily: resolveMonacoFontFamily(),
          fontSize,
          lineHeight,
          padding: {
            top: MONACO_EDITOR_PADDING_TOP,
            bottom: MONACO_EDITOR_PADDING_BOTTOM,
          },
        })

        monacoRef.current = monaco
        editorRef.current = editor
        const decorations = editor.createDecorationsCollection()
        decorationsRef.current = decorations
        const entry = ensureCachedModel(monaco, initialResourceKey, initialFilePath, activeContent, activeLanguage)
        editor.setModel(entry.model)
        modelRef.current = entry.model
        const annotationDecorations = editor.createDecorationsCollection()
        annotationDecorationsRef.current = annotationDecorations
        syncAnnotationMarkers(editor, annotationDecorations, latestAnnotationMarkers.current)
        pruneCachedModelsToByteBudget(initialResourceKey)
        syncMonacoAppearance(editor, activeFontScale)
        syncMonacoHighlight(monaco, editor, decorations, activeHighlightRange)
        disposablesRef.current = [
          editor.onMouseDown((event) => {
            if (event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN || !event.target.position) return
            const marker = latestAnnotationMarkers.current.find((item) => item.line === event.target.position!.lineNumber)
            if (marker) latestOpenAnnotation.current?.(marker.id)
          }),
          editor.onDidChangeCursorSelection(() => {
            const selection = editor.getSelection()
            const model = editor.getModel()
            const element = editor.getDomNode()
            if (!selection || selection.isEmpty() || !model || !element) { latestOnSelectionChangeRef.current?.(null); return }
            const start = editor.getScrolledVisiblePosition(selection.getStartPosition())
            const end = editor.getScrolledVisiblePosition(selection.getEndPosition())
            const bounds = element.getBoundingClientRect()
            const selectedEntry = [...cachedModelsRef.current.values()].find((candidate) => candidate.model === model)
            latestOnSelectionChangeRef.current?.({
              resourceKey: selectedEntry?.resourceKey,
              text: model.getValueInRange(selection), startLine: selection.startLineNumber,
              endLine: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber,
              rect: { left: bounds.left + (start?.left ?? 0), right: bounds.left + (end?.left ?? 0), top: bounds.top + (start?.top ?? 0), bottom: bounds.top + (end?.top ?? start?.top ?? 0) + (end?.height ?? 22) },
            })
          }),
          editor.onDidScrollChange(() => {
            syncMinimapViewportState(editor, setMinimapViewport)
          }),
          editor.onDidLayoutChange(() => {
            syncMinimapViewportState(editor, setMinimapViewport)
          }),
          editor.onDidContentSizeChange(() => {
            syncMinimapViewportState(editor, setMinimapViewport)
          }),
        ]
        syncMinimapViewportState(editor, setMinimapViewport)
        if (syncViewportMetricsLaterRef.current !== null) {
          window.cancelAnimationFrame(syncViewportMetricsLaterRef.current)
        }
        syncViewportMetricsLaterRef.current = window.requestAnimationFrame(() => {
          syncMinimapViewportState(editor, setMinimapViewport)
        })
      })

    return () => {
      cancelled = true
      if (syncViewportMetricsLaterRef.current !== null) {
        window.cancelAnimationFrame(syncViewportMetricsLaterRef.current)
        syncViewportMetricsLaterRef.current = null
      }
      disposablesRef.current.forEach((disposable) => {
        disposable.dispose()
      })
      disposablesRef.current = []
      decorationsRef.current?.clear()
      decorationsRef.current = null
      annotationDecorationsRef.current?.clear()
      annotationDecorationsRef.current = null
      runtimeRef.current = null
      editorRef.current?.dispose()
      editorRef.current = null
      for (const entry of cachedModelsRef.current.values()) {
        disposeCachedModelEntry(entry)
      }
      cachedModelsRef.current.clear()
      modelRef.current = null
      monacoRef.current = null
    }
  }, [])

  useEffect(() => {
    const monaco = monacoRef.current
    const editor = editorRef.current
    if (!monaco || !editor || shouldUseFallbackRenderer) {
      return
    }

    const runtime = runtimeRef.current
    if (runtime) {
      monaco.editor.setTheme(runtime.defineWorkbenchMonacoTheme(monaco, latestThemePresetRef.current))
    }
    syncMonacoAppearance(editor, latestFontScaleRef.current)
    syncMinimapViewportState(editor, setMinimapViewport)
  }, [activeExtensionTheme, fontScale, themePreset])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor) {
      return
    }

    editor.updateOptions({
      readOnly: !editable,
      ...presentationOptions,
    })
  }, [editable, presentationOptions])

  useEffect(() => {
    const monaco = monacoRef.current
    const editor = editorRef.current
    if (!monaco || !editor) {
      return
    }

    const entry = ensureCachedModel(monaco, activeResourceKey, filePath, content, normalizedLanguage)
    if (editor.getModel() !== entry.model) {
      editor.setModel(entry.model)
    }
    modelRef.current = entry.model
    pruneCachedModelsToByteBudget(activeResourceKey)
    syncMinimapViewportState(editor, setMinimapViewport)
    if (syncViewportMetricsLaterRef.current !== null) {
      window.cancelAnimationFrame(syncViewportMetricsLaterRef.current)
    }
    syncViewportMetricsLaterRef.current = window.requestAnimationFrame(() => {
      syncMinimapViewportState(editor, setMinimapViewport)
    })
  }, [activeResourceKey, content, filePath, normalizedLanguage])

  useEffect(() => {
    const editor = editorRef.current
    const decorations = annotationDecorationsRef.current
    if (editor && decorations) syncAnnotationMarkers(editor, decorations, annotationMarkers)
  }, [annotationMarkers, activeResourceKey, content])

  useEffect(() => {
    const monaco = monacoRef.current
    const editor = editorRef.current
    const decorations = decorationsRef.current
    if (!monaco || !editor || !decorations) {
      return
    }

    syncMonacoHighlight(monaco, editor, decorations, normalizedHighlightRange)
  }, [loading, normalizedHighlightRange])

  if (shouldUseFallbackRenderer) {
    if (editable || appearance === 'document') {
      return (
        <div className="code-viewer__editor code-viewer__editor--rich">
          <textarea
            className="code-viewer__fallback-textarea"
            aria-label={ariaLabel}
            readOnly={!editable}
            spellCheck={false}
            value={content}
            onSelect={(event) => {
              const element = event.currentTarget
              if (element.selectionStart === element.selectionEnd) { onSelectionChange?.(null); return }
              const bounds = element.getBoundingClientRect()
              onSelectionChange?.({ resourceKey: activeResourceKey, text: element.value.slice(element.selectionStart, element.selectionEnd), ...fileSelectionLineRange(element.value, element.selectionStart, element.selectionEnd), rect: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.top + 24 } })
            }}
            onChange={(event) => onChange?.({
              resourceKey: activeResourceKey,
              filePath,
              content: event.target.value,
            })}
          />
        </div>
      )
    }

    return (
      <div className="file-view-fallback" onPointerUp={(event) => {
        const selected = window.getSelection()
        if (!selected || selected.isCollapsed || !selected.rangeCount || !event.currentTarget.contains(selected.anchorNode) || !event.currentTarget.contains(selected.focusNode)) { onSelectionChange?.(null); return }
        const text = selected.toString()
        const rect = selected.getRangeAt(0).getBoundingClientRect()
        onSelectionChange?.({ resourceKey: activeResourceKey, text, ...uniqueFileSelectionLineRange(content, text), rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } })
      }}><HighlightedCodePane
        content={content}
        language={normalizedLanguage}
        highlightRange={normalizedHighlightRange ?? undefined}
        loading={loading}
        annotationMarkers={annotationMarkers}
        onOpenAnnotation={onOpenAnnotation}
      /></div>
    )
  }

  return (
    <div className="code-viewer__editor code-viewer__editor--monaco">
      <style>{annotationMarkers.map((marker) => `.file-annotation-glyph-${marker.number}::after{content:"${marker.number}"}`).join('\n')}</style>
      <div className="code-viewer__monaco-shell">
        <div
          ref={editorHostRef}
          className="code-viewer__monaco-root"
          data-file-path={filePath}
          data-language={normalizedLanguage}
        />
        {appearance !== 'document' && <><div
          className={`code-viewer__adaptive-minimap-resize-handle${isResizingMinimap ? ' code-viewer__adaptive-minimap-resize-handle--active' : ''}`}
          onDoubleClick={() => {
            setMinimapWidth(MINIMAP_DEFAULT_WIDTH)
            setMinimapResetVersion((current) => current + 1)
          }}
          onPointerDown={(event) => {
            event.preventDefault()
            resizeStateRef.current = {
              pointerId: event.pointerId,
              startWidth: minimapWidth,
              startX: event.clientX,
            }
            setIsResizingMinimap(true)
            if (typeof event.currentTarget.setPointerCapture === 'function') {
              event.currentTarget.setPointerCapture(event.pointerId)
            }
          }}
          onPointerMove={(event) => {
            const resizeState = resizeStateRef.current
            if (!resizeState || resizeState.pointerId !== event.pointerId) {
              return
            }
            event.preventDefault()
            const delta = resizeState.startX - event.clientX
            const nextWidth = Math.min(MINIMAP_MAX_WIDTH, Math.max(MINIMAP_MIN_WIDTH, resizeState.startWidth + delta))
            setMinimapWidth(nextWidth)
          }}
          onPointerUp={(event) => {
            if (resizeStateRef.current?.pointerId !== event.pointerId) {
              return
            }
            resizeStateRef.current = null
            setIsResizingMinimap(false)
            if (typeof event.currentTarget.hasPointerCapture === 'function'
              && typeof event.currentTarget.releasePointerCapture === 'function'
              && event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
          }}
          onPointerCancel={() => {
            resizeStateRef.current = null
            setIsResizingMinimap(false)
          }}
        />
        <AdaptiveMinimap
          contentVersion={content}
          lineCount={minimapViewport.lineCount}
          readLine={readMinimapLine}
          visibleStartLine={minimapViewport.visibleStartLine}
          visibleEndLine={minimapViewport.visibleEndLine}
          themePreset={themePreset}
          themeTokenOverrides={activeExtensionTheme?.tokens}
          resetVersion={minimapResetVersion}
          width={minimapWidth}
          onNavigateToLine={(lineNumber) => {
            const editor = editorRef.current
            if (!editor) {
              return
            }

            editor.revealLineNearTop(lineNumber)
            syncMinimapViewportState(editor, setMinimapViewport)
          }}
        />
        </>}
      </div>
    </div>
  )
}
