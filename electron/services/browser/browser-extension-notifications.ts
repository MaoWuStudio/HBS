// SPDX-License-Identifier: MPL-2.0
import { Notification, nativeImage, type NotificationConstructorOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { object, extensionFile } from './browser-extension-packages'

interface Extension { id: string; name: string; directory: string }
interface Entry { notification: Notification; options: Record<string, unknown>; detach: () => void }

function icon(extension: Extension, value: string) {
  const url = new URL(value, `chrome-extension://${extension.id}/`)
  let image: Electron.NativeImage
  if (url.protocol === 'data:') image = nativeImage.createFromDataURL(value)
  else {
    if (url.protocol !== 'chrome-extension:' || url.host !== extension.id || url.username || url.password) throw new Error('Invalid notification icon URL.')
    const root = realpathSync(extension.directory)
    const file = realpathSync(extensionFile(root, decodeURIComponent(url.pathname.slice(1))))
    extensionFile(root, path.relative(root, file))
    image = nativeImage.createFromPath(file)
  }
  if (image.isEmpty()) throw new Error('Invalid notification icon.')
  return image
}

function options(extension: Extension, raw: Record<string, unknown>): NotificationConstructorOptions {
  if (!['basic', 'list', 'image', 'progress'].includes(String(raw.type)) || typeof raw.title !== 'string' ||
      typeof raw.message !== 'string' || typeof raw.iconUrl !== 'string' || !raw.iconUrl) throw new Error('Missing or invalid notification type, title, message or iconUrl.')
  if (raw.priority !== undefined && (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority))) throw new Error('Invalid notification priority.')
  if (raw.silent !== undefined && typeof raw.silent !== 'boolean' || raw.requireInteraction !== undefined && typeof raw.requireInteraction !== 'boolean') throw new Error('Invalid notification options.')
  let body = raw.message
  if (raw.type === 'list') {
    if (!Array.isArray(raw.items)) throw new Error('List notification items are required.')
    body = raw.items.map(value => {
      const item = object(value)
      if (typeof item.title !== 'string' || typeof item.message !== 'string') throw new Error('Invalid list notification item.')
      return `${item.title} - ${item.message}`
    }).join('\n')
  }
  const actions = Array.isArray(raw.buttons) ? raw.buttons.map(button => {
    const { title } = object(button)
    if (typeof title !== 'string') throw new Error('Invalid notification button.')
    return { type: 'button' as const, text: title }
  }) : undefined
  return { actions, title: raw.title, subtitle: extension.name, body, icon: icon(extension, raw.iconUrl), silent: raw.silent,
    urgency: typeof raw.priority !== 'number' ? 'normal' : raw.priority < 0 ? 'low' : raw.priority >= 2 ? 'critical' : 'normal',
    timeoutType: raw.requireInteraction ? 'never' : 'default' }
}

export class BrowserExtensionNotifications {
  private readonly entries = new Map<string, Map<string, Entry>>()
  constructor(private readonly emit: (id: string, name: string, ...args: unknown[]) => void) {}

  private close(owner: string, id: string, byUser: boolean, notify: boolean) {
    const group = this.entries.get(owner), entry = group?.get(id)
    if (!group || !entry) return false
    entry.detach()
    group.delete(id)
    if (!group.size) this.entries.delete(owner)
    if (!byUser) entry.notification.close()
    if (notify) this.emit(owner, 'notifications.onClosed', id, byUser)
    return true
  }
  private show(extension: Extension, id: string, raw: Record<string, unknown>, replacing: boolean) {
    const notification = new Notification(options(extension, raw))
    this.close(extension.id, id, false, !replacing)
    const group = this.entries.get(extension.id) ?? new Map<string, Entry>()
    this.entries.set(extension.id, group)
    const click = () => this.emit(extension.id, 'notifications.onClicked', id)
    const action = ({ actionIndex }: Electron.NotificationActionEventParams) => {
      if (Array.isArray(raw.buttons) && Object.hasOwn(raw.buttons, actionIndex)) {
        this.emit(extension.id, 'notifications.onButtonClicked', id, actionIndex)
      }
    }
    const close = () => this.close(extension.id, id, true, true)
    const failed = () => this.close(extension.id, id, true, false)
    notification.on('click', click).on('action', action).once('close', close).once('failed', failed)
    group.set(id, { notification, options: raw, detach: () => {
      notification.off('click', click).off('action', action).off('close', close).off('failed', failed)
    } })
    try { notification.show() } catch (error) { failed(); throw error }
  }
  request(extension: Extension, method: string, args: unknown[]) {
    const group = this.entries.get(extension.id)
    if (method === 'getPermissionLevel') return Notification.isSupported() ? 'granted' : 'denied'
    if (method === 'getAll') return Object.fromEntries(Array.from(group?.keys() ?? [], id => [id, true]))
    if (method === 'create') {
      const [first, second] = args
      const id = typeof first === 'string' && first ? first : randomUUID()
      this.show(extension, id, object(typeof first === 'string' ? second : first), false)
      return id
    }
    const [id, patch] = args
    if (typeof id !== 'string') throw new Error('Invalid notification ID.')
    if (method === 'clear') return this.close(extension.id, id, false, true)
    if (method === 'update') {
      const changes = object(patch), entry = group?.get(id)
      if (!entry) return false
      this.show(extension, id, { ...entry.options, ...changes }, true)
      return true
    }
    throw new Error('Unknown notification operation.')
  }
  revoke(owner: string) {
    for (const id of this.entries.get(owner)?.keys() ?? []) this.close(owner, id, false, false)
  }
  destroy() { for (const owner of this.entries.keys()) this.revoke(owner) }
}
