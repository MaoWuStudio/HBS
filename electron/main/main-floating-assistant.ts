// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, Menu, screen, type Display, type NativeImage, type Point } from 'electron'
import { createTranslator, type AppLocale } from '@shared/i18n/core'

const OPEN_WORKBENCH = 'hbs-assistant://open'
const DRAG_THRESHOLD = 4

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
}

function installLauncherDrag(launcher: BrowserWindow, size: number, openWorkbench: () => void) {
  let press: { cursor: Point; x: number; y: number; moved: boolean } | undefined
  launcher.on('blur', () => { press = undefined })
  launcher.webContents.on('before-mouse-event', (event, mouse) => {
    if (mouse.type !== 'mouseDown' && mouse.type !== 'mouseMove' && mouse.type !== 'mouseUp') return
    if (mouse.button !== 'left') {
      press = undefined
      return
    }
    // Screen coordinates stay stable as the window moves, regardless of page zoom.
    const cursor = mouse.globalX !== undefined && mouse.globalY !== undefined
      ? { x: mouse.globalX, y: mouse.globalY } : screen.getCursorScreenPoint()
    if (mouse.type === 'mouseDown') {
      const [x, y] = launcher.getPosition()
      press = { cursor, x, y, moved: false }
    }
    if (!press) return
    // Consume the whole gesture so Chromium cannot drag or activate the link as well.
    event.preventDefault()
    const dx = cursor.x - press.cursor.x
    const dy = cursor.y - press.cursor.y
    if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) press.moved = true
    if (press.moved) {
      // setPosition can accumulate size rounding errors on fractional-DPI Windows displays.
      launcher.setBounds({ x: press.x + Math.round(dx), y: press.y + Math.round(dy), width: size, height: size })
    }
    if (mouse.type === 'mouseUp') {
      const { moved } = press
      press = undefined
      if (!moved) openWorkbench()
    }
  })
}

/** A desktop launcher has no preload, IPC, workspace state, or model connection. */
export function createFloatingAssistantController(input: {
  openWorkbench: () => void
  disable: () => void
  icon: () => NativeImage | null
  displayScale?: (display: Display) => number
  getTranslator?: () => ReturnType<typeof createTranslator>
  getLocale?: () => AppLocale
}) {
  let window: BrowserWindow | null = null
  let closing = false
  let currentScale = 1
  let currentLocale: AppLocale = 'zh-CN'
  let position: { x: number; y: number } | null = null
  const dispose = () => {
    closing = true
    const current = window
    window = null
    if (current && !current.isDestroyed()) current.destroy()
    closing = false
  }
  const sync = (enabled: boolean) => {
    if (!enabled) { dispose(); return }
    const display = screen.getDisplayNearestPoint(position ?? screen.getCursorScreenPoint())
    const scale = input.displayScale?.(display) ?? 1
    const locale = input.getLocale?.() ?? 'zh-CN'
    if (window && !window.isDestroyed()) {
      if (scale === currentScale && locale === currentLocale) return
      dispose()
    }
    currentScale = scale
    currentLocale = locale
    const t = input.getTranslator?.() ?? createTranslator(locale)
    const floatingTitle = t('electronUi.floatingTitle')
    const openAppLabel = t('electronUi.openApp')
    const closeFloatingLabel = t('electronUi.closeFloating')
    const floatingHint = t('electronUi.floatingHint')
    const bounds = display.workArea
    const icon = input.icon()
    const size = Math.round(56 * scale)
    const launcher = new BrowserWindow({
      width: size, height: size, minWidth: size, minHeight: size, maxWidth: size, maxHeight: size,
      x: Math.max(bounds.x, Math.min(position?.x ?? bounds.x + bounds.width - Math.round(80 * scale), bounds.x + bounds.width - size)),
      y: Math.max(bounds.y, Math.min(position?.y ?? bounds.y + bounds.height - Math.round(96 * scale), bounds.y + bounds.height - size)),
      title: floatingTitle, frame: false, transparent: true, resizable: false, maximizable: false,
      alwaysOnTop: true, skipTaskbar: true, show: false, ...(icon ? { icon } : {}),
      webPreferences: { zoomFactor: scale, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
    })
    window = launcher
    installLauncherDrag(launcher, size, input.openWorkbench)
    launcher.webContents.setWindowOpenHandler(({ url }) => { if (url === OPEN_WORKBENCH) input.openWorkbench(); return { action: 'deny' } })
    launcher.webContents.on('will-navigate', (event) => event.preventDefault())
    launcher.webContents.on('context-menu', () => {
      const menuT = input.getTranslator?.() ?? createTranslator(input.getLocale?.() ?? currentLocale)
      Menu.buildFromTemplate([
        { label: menuT('electronUi.openApp'), click: input.openWorkbench },
        { label: menuT('electronUi.closeFloating'), click: input.disable },
      ]).popup({ window: launcher })
    })
    launcher.once('ready-to-show', () => { if (!launcher.isDestroyed() && window === launcher) launcher.showInactive() })
    launcher.on('move', () => { const [x, y] = launcher.getPosition(); position = { x, y } })
    launcher.on('closed', () => { if (window === launcher) { window = null; if (!closing) input.disable() } })
    const graphic = icon ? `<img alt="" src="${icon.toDataURL()}" />` : '<span aria-hidden="true">鸿</span>'
    const html = `<!doctype html><html lang="${escapeHtmlAttr(locale)}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${escapeHtmlAttr(floatingTitle)}</title><style>
      html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}
      body{box-sizing:border-box;padding:6px;-webkit-app-region:drag;user-select:none}
      a{width:44px;height:44px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;border:1px solid #EAECF1;border-radius:12px;background:#fff;box-shadow:0 2px 8px #0f17241a;color:#1B1F26;text-decoration:none;font:600 20px 'Segoe UI',sans-serif;-webkit-app-region:no-drag}
      a:hover{background:#F1F2F6}
      a:focus-visible{outline:2px solid #007AFF;outline-offset:-3px}
      img{width:30px;height:30px;pointer-events:none}
    </style><a href="${OPEN_WORKBENCH}" target="_blank" draggable="false" role="button" aria-label="${escapeHtmlAttr(openAppLabel)}" title="${escapeHtmlAttr(floatingHint)}">${graphic}</a></html>`
    void launcher.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch((error) => console.error('[FloatingAssistant] Launcher failed to load:', error))
  }
  return { sync, dispose, refreshScale() { if (window && !window.isDestroyed()) sync(true) } }
}
