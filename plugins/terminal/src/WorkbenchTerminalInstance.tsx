// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { HbsTerminalSession as TerminalWorkbenchSession, HbsTerminalSourceDirectory } from '@hongbaoshu/frontend-api/plugin'
import '@xterm/xterm/css/xterm.css'
import { usePrototypeText, useTerminalEnvironment } from './environment'
import { HBS_FILESYSTEM_PATHS_MIME, quoteTerminalShellPaths, readDroppedFilesystemPaths } from './terminalPathQuoting'

const DEFAULT_TERMINAL_FONT_STACK = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Consolas', 'PingFang SC', 'Microsoft YaHei UI', 'Segoe UI Symbol', 'Segoe UI Emoji', 'Apple Symbols', 'Apple Color Emoji', monospace"

function resolveTerminalFontFamily(element: HTMLElement): string {
  const custom = getComputedStyle(element).getPropertyValue('--font-mono').trim()
  return custom || DEFAULT_TERMINAL_FONT_STACK
}

/** The Host owns the PTY and durable output; this view only mounts its terminal canvas. */
export function WorkbenchTerminalInstance({ session, enabled, visible, selected, onError, registerClear, registerSelection, directories, directoryBusy, onDirectoryChange }: {
  session: TerminalWorkbenchSession; enabled: boolean; visible: boolean; selected: boolean; onError: (value: string | null) => void; registerClear: (clear: (() => void) | null) => void
  registerSelection?: (read: (() => string) | null) => void
  directories?: readonly HbsTerminalSourceDirectory[]
  directoryBusy?: boolean
  onDirectoryChange?: (id: string) => void | Promise<void>
}) {
  const uiText = usePrototypeText()
  const { client } = useTerminalEnvironment()
  const root = useRef<HTMLDivElement>(null)
  const runtime = useRef<{ terminal: Terminal; fit: FitAddon; open: () => void; drain: () => void } | null>(null)
  const [promptBottom, setPromptBottom] = useState<number | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const live = useRef({ session, enabled, visible, onError, registerClear, registerSelection })
  live.current = { session, enabled, visible, onError, registerClear, registerSelection }
  useEffect(() => {
    if (!root.current) return
    const colors = getComputedStyle(root.current)
    const terminal = new Terminal({ cursorBlink: true, fontSize: 12.5, fontFamily: resolveTerminalFontFamily(root.current), scrollback: 10000, allowProposedApi: false, convertEol: false,
      theme: { background: colors.getPropertyValue('--surface-1').trim() || '#FFFFFF', foreground: colors.getPropertyValue('--text-primary').trim() || '#211F1C', cursor: colors.getPropertyValue('--text-primary').trim() || '#211F1C', selectionBackground: colors.getPropertyValue('--accent-soft').trim() || '#b0542f1a' },
    })
    const fit = new FitAddon()
    // Host owns the DA1 fence used by OSC 7501 detection, including while this
    // canvas is absent. Do not reply again when replaying its durable VT log.
    const primaryAttributes = terminal.parser.registerCsiHandler({ final: 'c' }, params => params.length === 0 || params.length === 1 && params[0] === 0)
    terminal.loadAddon(fit)
    let opened = false
    const open = () => {
      if (opened || !live.current.visible || !root.current?.clientWidth || !root.current.clientHeight) return
      terminal.open(root.current)
      opened = true
      fit.fit()
    }
    let disposed = false
    const positionSources = () => {
      if (!opened || disposed) return
      const buffer = terminal.buffer?.active
      const screen = root.current?.querySelector<HTMLElement>('.xterm-screen')
      const top = buffer && screen && buffer.viewportY === buffer.baseY
        ? screen.offsetTop + (buffer.cursorY + 1) * screen.clientHeight / terminal.rows + 8 : null
      setPromptBottom(value => value === top ? value : top)
    }
    const renderPosition = terminal.onRender?.(positionSources)
    const scrollPosition = terminal.onScroll?.(positionSources)
    let cursor = 0
    let reading = false
    const pendingResponses: string[] = []
    const send = (data: string) => { void client.request('input', { id: session.id, data }).catch((cause: unknown) => { if (!disposed) live.current.onError(String(cause)) }) }
    const input = terminal.onData((data) => {
      if (live.current.session.status !== 'running') return
      if (live.current.enabled) send(data)
      else pendingResponses.push(data)
    })
    const resize = terminal.onResize(({ cols, rows }) => {
      if (live.current.enabled && live.current.session.status === 'running') void client.request('resize', { id: session.id, columns: cols, rows }).catch((cause: unknown) => { if (!disposed) live.current.onError(String(cause)) })
    })
    const drain = async () => {
      if (disposed || reading) return
      reading = true
      try {
        if (live.current.enabled) for (const data of pendingResponses.splice(0)) send(data)
        while (!disposed && cursor < live.current.session.outputBytes) {
          const page = await client.request('readOutput', { id: session.id, offset: cursor })
          if (disposed || page.nextOffset <= cursor) break
          await new Promise<void>((resolve) => terminal.write(new Uint8Array(page.data), resolve))
          cursor = page.nextOffset
          positionSources()
        }
      } catch (cause) { if (!disposed) live.current.onError(String(cause)) }
      finally { reading = false }
    }
    runtime.current = { terminal, fit, open, drain: () => { void drain() } }
    live.current.registerClear(() => terminal.clear())
    live.current.registerSelection?.(() => terminal.getSelection())
    const observer = new ResizeObserver(() => { open(); if (opened && live.current.visible && root.current?.clientWidth && root.current.clientHeight) fit.fit() })
    observer.observe(root.current)
    const themeObserver = new MutationObserver(() => {
      if (!root.current) return
      const next = getComputedStyle(root.current)
      const nextFont = resolveTerminalFontFamily(root.current)
      if (terminal.options.fontFamily !== nextFont) {
        terminal.options.fontFamily = nextFont
        if (opened && live.current.visible && root.current.clientWidth && root.current.clientHeight) fit.fit()
      }
      terminal.options.theme = { background: next.getPropertyValue('--surface-1').trim(), foreground: next.getPropertyValue('--text-primary').trim(), cursor: next.getPropertyValue('--text-primary').trim(), selectionBackground: next.getPropertyValue('--accent-soft').trim() }
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'lang', 'data-hbs-theme', 'data-theme'] })
    void drain()
    return () => { disposed = true; observer.disconnect(); themeObserver.disconnect(); renderPosition?.dispose(); scrollPosition?.dispose(); input.dispose(); resize.dispose(); primaryAttributes.dispose(); live.current.registerClear(null); live.current.registerSelection?.(null); runtime.current = null; terminal.dispose() }
  }, [client, session.id])
  useEffect(() => {
    const active = runtime.current
    if (!active) return
    active.open()
    active.terminal.options.disableStdin = !enabled || session.status !== 'running' || session.inputState === 'starting' || session.execution?.status === 'starting' || !visible
    active.terminal.options.cursorBlink = enabled && visible && session.status === 'running'
    if (session.status !== 'running') active.terminal.blur()
    active.drain()
    if (visible && root.current?.clientWidth && root.current.clientHeight) active.fit.fit()
  }, [enabled, session.outputBytes, session.status, session.inputState, session.execution?.status, visible])
  useEffect(() => { if (visible && enabled && session.status === 'running') runtime.current?.terminal.focus() }, [visible, enabled, session.status])
  const canChange = enabled && visible && !directoryBusy && session.status === 'running' && session.inputState === 'idle'
  const samePath = (left: string, right: string) => left.replaceAll('\\', '/').replace(/\/$/u, '').toLowerCase() === right.replaceAll('\\', '/').replace(/\/$/u, '').toLowerCase()
  const selectDirectory = (id: string) => {
    if (!canChange) return
    if (session.cwdKnown && directories?.some(directory => directory.id === id && samePath(directory.path, session.cwd))) { runtime.current?.terminal.focus(); return }
    void Promise.resolve(onDirectoryChange?.(id)).then(() => runtime.current?.terminal.focus())
  }
  const canAcceptInput = enabled && visible && session.status === 'running'
  const canAcceptDrop = (dataTransfer: DataTransfer | null | undefined) => {
    if (!canAcceptInput || !dataTransfer) return false
    const types = Array.from(dataTransfer.types ?? [])
    return types.includes(HBS_FILESYSTEM_PATHS_MIME) || types.includes('Files') || (dataTransfer.files?.length ?? 0) > 0
  }
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.data && typeof event.data === 'object' && (event.data as { channel?: unknown }).channel === 'hbs:terminal-drop-end') {
        setDragActive(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  useEffect(() => {
    if (!dragActive) return
    let scheduled = false
    const scheduleReset = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        setDragActive(false)
      })
    }
    const resetNow = () => setDragActive(false)
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') resetNow() }
    const onMouseMove = (event: MouseEvent) => { if (event.buttons === 0) resetNow() }
    window.addEventListener('dragend', scheduleReset, true)
    window.addEventListener('drop', scheduleReset, true)
    window.addEventListener('blur', resetNow)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousemove', onMouseMove, { passive: true })
    return () => {
      window.removeEventListener('dragend', scheduleReset, true)
      window.removeEventListener('drop', scheduleReset, true)
      window.removeEventListener('blur', resetNow)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousemove', onMouseMove)
    }
  }, [dragActive])
  const hasHostParentFrame = typeof window !== 'undefined' && Boolean(window.parent && window.parent !== window)
  const notifyParentDropTarget = (active: boolean) => {
    if (hasHostParentFrame) {
      window.parent.postMessage({ type: 'terminal:file-drop-target', active, sessionId: session.id, shellId: session.shellId ?? null }, '*')
    }
  }
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canAcceptDrop(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    const types = Array.from(event.dataTransfer.types ?? [])
    if (hasHostParentFrame && types.includes('Files') && !types.includes(HBS_FILESYSTEM_PATHS_MIME)) {
      setDragActive(false)
      notifyParentDropTarget(true)
      return
    }
    setDragActive(true)
  }
  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
      setDragActive(false)
    }
  }
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragActive(false)
    notifyParentDropTarget(false)
    if (!canAcceptDrop(event.dataTransfer)) return
    const internalPaths = readDroppedFilesystemPaths(event.dataTransfer)
    if (internalPaths.length) {
      event.preventDefault()
      event.stopPropagation()
      const text = quoteTerminalShellPaths(internalPaths, session.shellId)
      if (text) {
        void client.request('input', { id: session.id, data: text }).catch((cause: unknown) => onError(String(cause)))
        runtime.current?.terminal.focus()
      }
      return
    }
    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length) {
      event.preventDefault()
      event.stopPropagation()
      const hostBridge = (window as unknown as { workbench?: { formatDroppedTerminalPaths?: (files: readonly File[], shellId?: string | null) => string } }).workbench
      const formatted = hostBridge?.formatDroppedTerminalPaths?.(files, session.shellId)
        || quoteTerminalShellPaths(files.map((file) => (file as File & { path?: string }).path || file.name).filter(Boolean), session.shellId)
      if (formatted) {
        void client.request('input', { id: session.id, data: formatted }).catch((cause: unknown) => onError(String(cause)))
        runtime.current?.terminal.focus()
      }
    }
  }
  return <div data-hbs-terminal-id={session.id} data-selected={selected} data-drag-active={dragActive ? '1' : undefined} className="hbs-terminal-instance" style={{ display: selected ? 'block' : 'none', position: 'relative' }}
    onDragEnter={onDragOver}
    onDragOver={onDragOver}
    onDragLeave={onDragLeave}
    onDrop={onDrop}
    onClick={event => { if (!(event.target as HTMLElement).closest('button') && enabled && visible && session.status === 'running') runtime.current?.terminal.focus() }}
    onKeyDownCapture={event => {
      if (canChange && event.altKey && !event.ctrlKey && !event.metaKey && /^[1-9]$/u.test(event.key)) {
        const directory = directories?.[Number(event.key) - 1]
        if (directory) { event.preventDefault(); event.stopPropagation(); selectDirectory(directory.id) }
      }
    }}>
    {dragActive && (
      <div
        data-hbs-terminal-dropzone="1"
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: '6px',
          zIndex: 12,
          pointerEvents: 'none',
          borderRadius: '10px',
          border: '1.5px dashed var(--accent)',
          background: 'color-mix(in srgb, var(--surface-1) 88%, var(--accent-soft))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent)',
          fontSize: '12.5px',
          fontWeight: 500,
        }}
      >
        {uiText('松开插入终端路径')}
      </div>
    )}
    <div ref={root} style={{ height: '100%', minHeight: 0, width: '100%' }} aria-label={uiText('交互式终端 · {{name}}', { name: session.title })} />
    {!session.hasRunCommand && session.status === 'running' && session.inputState === 'idle' && directories && directories.length > 1 && promptBottom !== null && <div className="hbs-terminal-sources" style={{ top: promptBottom, maxHeight: `calc(100% - ${promptBottom}px)` }}>
      <div>{uiText('源目录')}</div>
      {directories.map((directory, index) => <button key={directory.id} type="button" title={directory.path} disabled={!canChange} aria-current={session.cwdKnown && samePath(directory.path, session.cwd) ? 'location' : undefined} onClick={() => selectDirectory(directory.id)}>
        <span>{index + 1}</span><span>{directory.name}</span>
      </button>)}
      <div className="hbs-terminal-source-hint">{uiText('按 Alt + 数字切换目录')}</div>
    </div>}
  </div>
}
