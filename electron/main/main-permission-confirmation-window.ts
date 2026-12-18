// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type Rectangle, type WebContents } from 'electron'

import type { AppearanceBootstrap } from '@shared/app/productBootstrap'
import { applyMainAppearance } from './main-appearance'
import {
  HBS_PERMISSION_CONFIRMATION_READY_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_READ_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL,
  readHbsPermissionConfirmationResponse,
  type HbsPermissionConfirmationPrompt,
  type HbsPermissionConfirmationReadResult,
} from '@shared/permissions/permissionConfirmation'

/** 页面不能及时报就绪时转入原生确认，避免显示无法操作的空窗口。 */
const READY_GRACE_MS = 1_500

/** 取不到父窗口几何时的兜底尺寸；此时窗口退回屏幕居中。 */
const FALLBACK_WIDTH = 720
const FALLBACK_HEIGHT = 560

export interface HbsPermissionConfirmationOutcome {
  readonly confirmed: boolean
  readonly rememberFullAccess: boolean
}

export type HbsPermissionConfirmationWindowPrompt =
  Omit<HbsPermissionConfirmationPrompt, 'requestId'>

export interface HbsPermissionConfirmationWindowHost {
  /** 授权窗口无法建立时返回 null，调用方退回原生确认，不把 UI 故障变成放行。 */
  readonly prompt: (
    parentWindow: BrowserWindow,
    projection: Readonly<HbsPermissionConfirmationWindowPrompt>,
  ) => Promise<HbsPermissionConfirmationOutcome | null>
}

interface PendingConfirmation {
  readonly requestId: string
  readonly prompt: Readonly<HbsPermissionConfirmationPrompt>
  readonly contents: WebContents
  settle: ((outcome: HbsPermissionConfirmationOutcome | null) => void) | null
  ready: (() => void) | null
}

const CANCELLED: HbsPermissionConfirmationOutcome = Object.freeze({
  confirmed: false,
  rememberFullAccess: false,
})

/** 遮挡层要盖住整个父窗口，所以窗口几何直接取父窗口的；取不到就返回 null。 */
function parentCover(parentWindow: BrowserWindow): Rectangle | null {
  try {
    const { x, y, width, height } = parentWindow.getBounds()
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null
    return { x, y, width, height }
  } catch {
    return null
  }
}

function createConfirmationWindow(parentWindow: BrowserWindow, cover: Rectangle | null): BrowserWindow {
  const window = new BrowserWindow({
    parent: parentWindow,
    modal: true,
    ...(cover ?? { width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT }),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    skipTaskbar: true,
    // 窗口本体透明，遮挡层与卡片都由页面画；系统投影会贴着矩形窗口，要关掉。
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-permission-confirmation.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  window.setMenu(null)
  // 授权窗口只显示这一页：不允许跳转，也不允许它开新窗口。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  return window
}

/** 让窗口与父窗口严丝合缝；父窗口几何取不到时退回屏幕居中。 */
function coverParent(window: BrowserWindow, parentWindow: BrowserWindow): void {
  const cover = parentCover(parentWindow)
  if (!cover) {
    window.center()
    return
  }
  try {
    window.setBounds(cover)
  } catch {
    window.center()
  }
}

/**
 * Main 管理的独立授权窗口。提示正文由调用方解析后交来，窗口只显示与回答；
 * 只有本次绑定的 webContents 能读取和回答该编号，且只接受一次回答。
 */
export function createHbsPermissionConfirmationWindowHost(options: Readonly<{
  devServerUrl?: string
  packagedEntryPath: string
  /** 授权窗口沿用主窗口的字号缩放；主题在提示投影里。 */
  getAppearance: () => AppearanceBootstrap
  getDisplayScale?: () => number
}>): HbsPermissionConfirmationWindowHost {
  let pending: PendingConfirmation | null = null
  const entryUrl = options.devServerUrl
    ? new URL('permission-confirmation.html', options.devServerUrl).toString()
    : undefined

  const boundPending = (event: IpcMainInvokeEvent): PendingConfirmation | null => (
    pending && event.sender === pending.contents && !event.sender.isDestroyed() ? pending : null
  )

  ipcMain.removeHandler(HBS_PERMISSION_CONFIRMATION_READ_CHANNEL)
  ipcMain.handle(HBS_PERMISSION_CONFIRMATION_READ_CHANNEL, (
    event: IpcMainInvokeEvent,
  ): HbsPermissionConfirmationReadResult => {
    const record = boundPending(event)
    return record ? Object.freeze({ ok: true, prompt: record.prompt }) : Object.freeze({ ok: false })
  })

  ipcMain.removeHandler(HBS_PERMISSION_CONFIRMATION_READY_CHANNEL)
  ipcMain.handle(HBS_PERMISSION_CONFIRMATION_READY_CHANNEL, (
    event: IpcMainInvokeEvent,
    rawRequestId: unknown,
  ): void => {
    const record = boundPending(event)
    if (!record || rawRequestId !== record.requestId || !record.ready) return
    record.ready()
  })

  ipcMain.removeHandler(HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL)
  ipcMain.handle(HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL, (
    event: IpcMainInvokeEvent,
    rawInput: unknown,
  ): void => {
    const record = boundPending(event)
    const response = readHbsPermissionConfirmationResponse(rawInput)
    // 编号对不上、已经回答过、或来自别的窗口，都当没发生；继续等待当前窗口的回答。
    if (!record || !response || response.requestId !== record.requestId || !record.settle) return
    const settle = record.settle
    record.settle = null
    settle({
      confirmed: response.decision === 'confirm',
      rememberFullAccess: response.rememberFullAccess && record.prompt.remember !== undefined,
    })
  })

  ipcMain.removeHandler(HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL)
  ipcMain.handle(HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL, (event: IpcMainInvokeEvent): void => {
    boundPending(event)?.settle?.(null)
  })

  const prompt = async (
    parentWindow: BrowserWindow,
    projection: Readonly<HbsPermissionConfirmationWindowPrompt>,
  ): Promise<HbsPermissionConfirmationOutcome | null> => {
    if (pending || parentWindow.isDestroyed()) return null
    let window: BrowserWindow
    try {
      window = createConfirmationWindow(parentWindow, parentCover(parentWindow))
    } catch {
      return null
    }
    const requestId = randomUUID()
    const record: PendingConfirmation = {
      requestId,
      prompt: Object.freeze({ ...projection, requestId }),
      contents: window.webContents,
      settle: null,
      ready: null,
    }
    pending = record
    // 模态期间父窗口不可操作，但系统仍可能改分辨率或缩放；遮挡层跟着父窗口走。
    let appliedScale: number | undefined
    const syncAppearance = () => {
      appliedScale = options.getDisplayScale?.() ?? 1
      applyMainAppearance(window.webContents, options.getAppearance(), appliedScale)
    }
    const follow = () => {
      if (window.isDestroyed()) return
      coverParent(window, parentWindow)
      if (appliedScale !== undefined && appliedScale !== (options.getDisplayScale?.() ?? 1)) syncAppearance()
    }
    let restoreParentFocus = false
    try {
      return await new Promise<HbsPermissionConfirmationOutcome | null>((resolve) => {
        let done = false
        let shown = false
        const finish = (outcome: HbsPermissionConfirmationOutcome | null) => {
          if (done) return
          done = true
          // 记下这一刻焦点是否还在授权窗口上，避免用户切到别的应用后被抢回前台。
          try {
            restoreParentFocus = !window.isDestroyed() && window.isFocused()
          } catch {
            restoreParentFocus = false
          }
          clearTimeout(readyTimer)
          record.settle = null
          record.ready = null
          resolve(outcome)
        }
        const reveal = () => {
          if (done || shown || window.isDestroyed()) return
          shown = true
          clearTimeout(readyTimer)
          coverParent(window, parentWindow)
          window.show()
        }
        const readyTimer = setTimeout(() => finish(null), READY_GRACE_MS)
        record.settle = finish
        record.ready = reveal
        // 只有已显示后的主动关闭是取消；启动失败和进程故障由原生确认兜底。
        window.on('closed', () => finish(shown || parentWindow.isDestroyed() ? CANCELLED : null))
        window.webContents.on('render-process-gone', () => finish(null))
        window.webContents.on('preload-error', () => finish(null))
        window.once('ready-to-show', () => {
          if (done || window.isDestroyed()) return
          syncAppearance()
        })
        parentWindow.on('move', follow)
        parentWindow.on('resize', follow)
        const load = entryUrl
          ? window.loadURL(entryUrl)
          : window.loadFile(options.packagedEntryPath)
        void load.catch(() => finish(null))
      })
    } finally {
      pending = null
      try {
        parentWindow.removeListener('move', follow)
        parentWindow.removeListener('resize', follow)
      } catch { /* 父窗口已销毁时监听器随之消失，无需处理。 */ }
      if (!window.isDestroyed()) {
        // 先隐藏再销毁：模态窗口一隐藏，Electron 就把父窗口重新启用了。直接销毁的话，
        // 销毁那一刻父窗口还是禁用状态，Windows 会跳过它、把激活权交给 Z 序里的下一个
        // 窗口——主窗口就掉到别的应用后面去了。
        window.hide()
        window.destroy()
      }
      // 顺序对了也未必抢得回前台，所以再显式要一次。
      if (restoreParentFocus && !parentWindow.isDestroyed()) {
        try {
          parentWindow.focus()
        } catch { /* 父窗口同时在关闭时忽略。 */ }
      }
    }
  }

  return Object.freeze({ prompt })
}
