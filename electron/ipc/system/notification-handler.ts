// SPDX-License-Identifier: MPL-2.0
import { app, ipcMain, Notification, shell, type BrowserWindow } from 'electron'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { loadConfig, updateConfig } from '../../services/config/config-store'
import { getDb, getSessionById, onDatabaseClosing } from '../../services/persistence/database/app-database'
import { monitorUsage } from '../../services/persistence/agent-usage-governance'
import { findUsageNotice } from '../../services/persistence/agent-usage-notice'
import { usageGovernanceChannels } from '@shared/agents/usageGovernance'
import { inQuietHours, WorkbenchNotificationService } from '../../services/notifications/workbench-notification-service'
import { subscribeWorkbenchAttention, subscribeSubagentCompletion } from '../../services/notifications/workbench-notification-events'
import { WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL, WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'

export function registerNotificationHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const active = new Set<Notification>()
  const service = new WorkbenchNotificationService({
    readStored: () => loadConfig().workbenchNotifications,
    writeStored: (value) => { updateConfig({ workbenchNotifications: value }) },
    desktopSupported: () => Notification.isSupported(),
    sessionTitle: (id) => getSessionById(id)?.title ?? null,
    desktop: (window, value, silent) => {
      const notification = new Notification({ title: value.title, body: value.body, silent })
      active.add(notification)
      notification.on('click', () => {
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show(); window.focus()
        window.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, { sessionId: value.sessionId })
      })
      notification.on('close', () => active.delete(notification))
      notification.on('failed', (_event, error) => { active.delete(notification); console.warn('[notifications] System notification failed:', error) })
      notification.show()
    },
    sound: () => shell.beep(),
  })
  const unsubscribe = subscribeWorkbenchAttention((event) => { if (event.window === getWindow() && !event.window.isDestroyed()) service.observe(event) })
  const unsubscribeSubagents = subscribeSubagentCompletion((event) => { const window = getWindow(); if (window && !window.isDestroyed()) service.observe({ ...event, window, kind: 'subagent_completed' }) })
  ipcMain.handle(WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL, (event) => { assertHostPinnedMainFrame(event, getWindow, location); return service.read() })
  ipcMain.handle(WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, (event, payload: unknown) => { assertHostPinnedMainFrame(event, getWindow, location); return service.update(payload) })
  const db = getDb()
  const stop = monitorUsage(db, {
    quiet: now => inQuietHours(service.read().preferences.quietHours, new Date(now)),
    changed: () => {
      const window = getWindow()
      if (window && !window.isDestroyed()) window.webContents.send(usageGovernanceChannels.changed)
    },
    desktop: (id, body) => {
      const { preferences, desktopSupported } = service.read()
      if (!preferences.system || !desktopSupported) return false
      const notification = new Notification({ title: '用量提醒', body, silent: !preferences.sound })
      active.add(notification)
      notification.on('click', () => {
        const window = getWindow()
        if (!window || window.isDestroyed() || !db.open || !findUsageNotice(db, id)) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        window.webContents.send(usageGovernanceChannels.open, id)
      })
      notification.on('close', () => active.delete(notification))
      notification.on('failed', () => {
        active.delete(notification)
        if (db.open) db.prepare("UPDATE agent_usage_incidents SET delivery='unavailable',sentAt=NULL WHERE id=?").run(id)
      })
      notification.show()
      return true
    },
  })
  onDatabaseClosing(db, stop)
  app.once('will-quit', stop)
  app.once('will-quit', () => { unsubscribe(); unsubscribeSubagents(); active.clear() })
}
