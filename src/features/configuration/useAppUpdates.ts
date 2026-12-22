// SPDX-License-Identifier: MPL-2.0

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppShutdownAction, AppShutdownSnapshot } from '@shared/app/appShutdown'
import {
  clampUpdatePercent,
  computeUpdateRingStrokeDasharray,
  type AppUpdateSnapshotDto,
} from '@shared/app/appUpdates'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { useWorkbenchStore } from '@/store'

import { createConfigurationReadCache } from './configurationReadCache'

const updateRead = createConfigurationReadCache<AppUpdateSnapshotDto>((host, invalidate) => {
  host.onAppUpdateStateChanged?.(invalidate)
})

export interface UseAppUpdatesResult {
  readonly state: AppUpdateSnapshotDto | null
  readonly shutdown: AppShutdownSnapshot | null
  readonly actOnShutdown: (action: AppShutdownAction) => void
  readonly shutdownError?: string
  readonly checkForUpdates: () => Promise<AppUpdateSnapshotDto | null>
  readonly downloadUpdate: () => Promise<AppUpdateSnapshotDto | null>
  readonly restartAndInstall: () => Promise<AppUpdateSnapshotDto | null>
  readonly setAllowPrerelease: (allowPrerelease: boolean) => Promise<AppUpdateSnapshotDto | null>
}

function getWorkbenchUpdateApi() {
  if (typeof window === 'undefined') return null
  const api = window.workbench
  if (!api || typeof api.getAppUpdateState !== 'function') return null
  return api
}

export function useAppUpdates(): UseAppUpdatesResult {
  const [state, setState] = useState<AppUpdateSnapshotDto | null>(() => getWorkbenchUpdateApi() ? updateRead.peek('snapshot') ?? null : null)
  const [shutdown, setShutdown] = useState<AppShutdownSnapshot | null>(null)
  const [failure, setFailure] = useState<{ revision: number; message: string }>()
  const pending = useRef<number | null>(null)
  const receive = useCallback((snapshot: AppShutdownSnapshot) => {
    setShutdown(current => !current || snapshot.revision > current.revision ? snapshot : current)
  }, [])
  useEffect(() => {
    const api = window.workbench
    if (!api?.getAppShutdownState) return
    const unsubscribe = api.onAppShutdownStateChanged?.(receive)
    // An event may overtake the initial read or a previous action's response.
    void api.getAppShutdownState().then(receive).catch(() => { /* The next host event is authoritative. */ })
    return unsubscribe
  }, [receive])
  const actOnShutdown = useCallback((action: AppShutdownAction) => {
    if (!shutdown || !window.workbench?.appShutdownAction || pending.current === shutdown.revision) return
    const { revision } = shutdown
    pending.current = revision
    setFailure(undefined)
    void window.workbench.appShutdownAction(action, revision).then(receive).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (shutdown.phase === 'waiting') useWorkbenchStore.getState().addToast({ type: 'error', message })
      else setFailure({ revision, message })
    }).finally(() => {
      if (pending.current === revision) pending.current = null
    })
  }, [receive, shutdown])

  useEffect(() => {
    const api = getWorkbenchUpdateApi()
    if (!api) return
    let active = true
    let changed = false
    void updateRead.read('snapshot', () => api.getAppUpdateState(), !api.onAppUpdateStateChanged).then((snapshot) => {
      if (active && !changed) setState(snapshot)
    }).catch(() => {
      // Retain null when host bridge is unavailable in isolated component tests.
    })
    const unsubscribe = typeof api.onAppUpdateStateChanged === 'function'
      ? api.onAppUpdateStateChanged((snapshot) => {
          if (active) {
            changed = true
            updateRead.write('snapshot', snapshot)
            setState(snapshot)
          }
        })
      : undefined
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  const checkForUpdates = useCallback(async () => {
    const api = getWorkbenchUpdateApi()
    if (!api || typeof api.checkForAppUpdates !== 'function') return null
    const next = await api.checkForAppUpdates()
    updateRead.write('snapshot', next)
    setState(next)
    return next
  }, [])

  const downloadUpdate = useCallback(async () => {
    const api = getWorkbenchUpdateApi()
    if (!api || typeof api.downloadAppUpdate !== 'function') return null
    const next = await api.downloadAppUpdate()
    updateRead.write('snapshot', next)
    setState(next)
    return next
  }, [])

  const restartAndInstall = useCallback(async () => {
    const api = getWorkbenchUpdateApi()
    if (!api || typeof api.restartAndInstallAppUpdate !== 'function') return null
    try {
      // The host first opens a decision. Only its subsequent events change installation state.
      return await api.restartAndInstallAppUpdate()
    } catch (error) {
      useWorkbenchStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      return null
    }
  }, [])

  const setAllowPrerelease = useCallback(async (allowPrerelease: boolean) => {
    const api = getWorkbenchUpdateApi()
    if (!api || typeof api.setAppUpdateAllowPrerelease !== 'function') return null
    const next = await api.setAppUpdateAllowPrerelease(allowPrerelease)
    updateRead.write('snapshot', next)
    setState(next)
    return next
  }, [])

  return {
    state,
    shutdown,
    actOnShutdown,
    shutdownError: failure && failure.revision === shutdown?.revision ? failure.message : undefined,
    checkForUpdates,
    downloadUpdate,
    restartAndInstall,
    setAllowPrerelease,
  }
}

const UPDATE_READY_TOAST_DURATION_MS = 12_000

/**
 * Shell-level update integration:
 * - forwards renderer `online` events to the main updater so failed checks recover promptly;
 * - offers the same update decision once per downloaded version.
 */
export function useAppUpdateShellSignals(
  updates: UseAppUpdatesResult,
  uiText: PrototypeText,
): void {
  const notifiedVersionRef = useRef<string | null>(null)
  const fallbackVersionRef = useRef<string | null>(null)
  const notice = useRef<(() => void) | null>(null)
  const uiTextRef = useRef(uiText)
  uiTextRef.current = uiText
  const restartRef = useRef(updates.restartAndInstall)
  restartRef.current = updates.restartAndInstall

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = () => {
      const api = getWorkbenchUpdateApi()
      if (!api || typeof api.notifyAppUpdateNetworkOnline !== 'function') return
      void api.notifyAppUpdateNetworkOnline().catch(() => {
        // Ignore transient bridge errors; periodic/event triggers remain active.
      })
    }
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('online', onOnline)
    }
  }, [])

  useEffect(() => {
    const state = updates.state
    if (state?.transfer === 'fallback' && state.availableVersion && fallbackVersionRef.current !== state.availableVersion) {
      fallbackVersionRef.current = state.availableVersion
      useWorkbenchStore.getState().addToast({
        type: 'info',
        message: uiTextRef.current('增量不可用，已转为完整下载'),
      })
    }
    if (state?.status !== 'downloaded' || (updates.shutdown && updates.shutdown.phase !== 'idle')) {
      if (notice.current) {
        const store = useWorkbenchStore.getState()
        const toast = store.toasts.find(entry => entry.action?.onClick === notice.current)
        if (toast) store.removeToast(toast.id)
        notice.current = null
      }
      return
    }
    const readyKey = state.availableVersion?.trim() || '__ready__'
    if (notifiedVersionRef.current === readyKey) return
    notifiedVersionRef.current = readyKey
    const text = uiTextRef.current
    const version = state.availableVersion?.trim()
    notice.current = () => { void restartRef.current() }
    useWorkbenchStore.getState().addToast({
      type: 'success',
      message: version
        ? text('新版本 {{version}} 已就绪', { version })
        : text('新版本已就绪'),
      duration: UPDATE_READY_TOAST_DURATION_MS,
      action: {
        label: text('重启并更新'),
        onClick: notice.current,
      },
    })
  }, [updates.state, updates.shutdown])
}

interface ActivityBarUpdateProjection {
  readonly updOn: boolean
  readonly updDownloading: boolean
  readonly updReady: boolean
  readonly updWaiting?: boolean
  readonly updPct?: string
  readonly updArc?: string
  readonly updAria?: string
  readonly updTooltip?: string
  readonly updTitle?: string
  readonly updNote?: string
  readonly updColor?: string
  readonly updBtnBg?: string
}

export function shutdownWaitCopy(shutdown: AppShutdownSnapshot, uiText: PrototypeText) {
  const { taskCount: count, approvals } = shutdown
  const title = shutdown.intent === 'update' ? uiText('已安排任务完成后更新') : uiText('已安排任务完成后退出')
  const note = approvals
    ? uiText('剩余 {{count}} 项任务，{{approvals}} 项等待审批', { count, approvals })
    : count === 1 ? uiText('等待 1 项任务结束') : uiText('等待 {{count}} 项任务结束', { count })
  return { title, note }
}

export function updateTransferNote(state: AppUpdateSnapshotDto, text: PrototypeText) {
  const { progress, transfer } = state
  if (transfer === 'cached') return text('已复用本地安装包')
  const mode = transfer === 'differential' ? text('增量下载')
    : transfer === 'fallback' ? text('增量不可用，已转为完整下载')
      : transfer === 'full' ? text('完整下载') : undefined
  const bytes = progress && progress.totalBytes > 0
    ? state.status === 'downloading' && !state.preparing
      ? formatBytes(progress.transferredBytes) + ' / ' + formatBytes(progress.totalBytes)
      : formatBytes(progress.transferredBytes)
    : undefined
  return [mode, bytes].filter(Boolean).join(' · ') || undefined
}

function projectActivityBarUpdateValues(
  state: AppUpdateSnapshotDto | null,
  menuOpen: boolean,
  uiText: PrototypeText,
  shutdown: AppShutdownSnapshot | null,
): ActivityBarUpdateProjection {
  if (shutdown?.phase === 'waiting') {
    const { title, note } = shutdownWaitCopy(shutdown, uiText)
    return {
      updOn: true, updDownloading: false, updReady: false, updWaiting: true,
      updAria: title + ' · ' + note, updTooltip: title, updTitle: title, updNote: note,
      updColor: 'var(--accent)', updBtnBg: menuOpen ? 'var(--selected)' : 'transparent',
    }
  }
  if (!state) {
    return { updOn: false, updDownloading: false, updReady: false }
  }

  const version = state.availableVersion ?? ''
  if (state.status === 'available' || state.status === 'downloading') {
    const percent = downloadPercent(state)
    const title = state.preparing ? uiText('正在准备更新…')
      : version ? uiText('正在下载 {{version}}', { version }) : uiText('正在下载更新')
    const tooltip = percent === undefined ? title : version
      ? uiText('正在下载 {{version}} · {{percent}}%', { version, percent: String(percent) })
      : uiText('正在下载更新 · {{percent}}%', { percent: String(percent) })
    return {
      updOn: true,
      updDownloading: true,
      updReady: false,
      updPct: percent === undefined ? undefined : `${percent}%`,
      updArc: percent === undefined ? undefined : computeUpdateRingStrokeDasharray(percent),
      updAria: tooltip,
      updTooltip: tooltip,
      updTitle: title,
      updNote: updateTransferNote(state, uiText),
      updColor: 'var(--text-secondary)',
      updBtnBg: menuOpen ? 'var(--selected)' : 'transparent',
    }
  }

  if (state.status === 'downloaded') {
    const tooltip = version
      ? uiText('更新就绪 · {{version}}', { version })
      : uiText('更新已就绪')
    return {
      updOn: true,
      updDownloading: false,
      updReady: true,
      updAria: tooltip,
      updTooltip: tooltip,
      updNote: updateTransferNote(state, uiText),
      updTitle: version
        ? uiText('{{version}} 已就绪', { version })
        : uiText('更新已就绪'),
      updColor: 'var(--text-primary)',
      updBtnBg: menuOpen ? 'var(--selected)' : 'transparent',
    }
  }

  return { updOn: false, updDownloading: false, updReady: false }
}

export function downloadPercent(state: AppUpdateSnapshotDto) {
  const { progress } = state
  if (state.status !== 'downloading' || state.preparing || !progress || !Number.isFinite(progress.percent) || !(progress.totalBytes > 0)) return undefined
  return clampUpdatePercent(progress.percent)
}

export function useUpdateActivityBar(updates: UseAppUpdatesResult, uiText: PrototypeText, route?: string) {
  const [open, setOpen] = useState(false)
  const view = projectActivityBarUpdateValues(updates.state, open, uiText, updates.shutdown)
  const close = () => setOpen(false)
  useEffect(() => { setOpen(false) }, [route])
  useEffect(() => {
    if (!view.updOn || updates.shutdown?.phase === 'confirm') setOpen(false)
    else if (view.updWaiting) setOpen(true)
  }, [view.updOn, view.updWaiting, updates.shutdown?.phase])
  return {
    ...view,
    updMenuOpen: open && view.updOn,
    toggleUpdMenu: () => setOpen(value => !value),
    updClose: close,
    updRestart: () => { close(); void updates.restartAndInstall() },
    updChange: () => { close(); updates.actOnShutdown('change') },
    updCancel: () => { close(); updates.actOnShutdown('cancel') },
  }
}
