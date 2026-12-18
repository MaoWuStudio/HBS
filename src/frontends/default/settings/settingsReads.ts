// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'
import { formatAppVersionDisplay, parseAppBuildInfo } from '@shared/app/appBuildInfo'

type Host = Window['workbench']
type Change<T> = (value?: T) => void

/** Keep a lightweight invalidation listener between visits. Only mounted readers issue IPC. */
export function settingsRead<T>(
  load: (host: Host) => Promise<T> | undefined,
  watch?: (host: Host, change: Change<T>) => (() => void) | undefined,
  revalidateOnMount = false,
) {
  const cache = createConfigurationReadCache<T | undefined>()
  const listeners = new Set<Change<T>>()
  let host: Host | undefined
  let stop: (() => void) | undefined
  let sequence = 0
  let lastApplied = 0
  function publish(value: T | undefined) {
    if (value === undefined) cache.invalidate('value')
    else cache.write('value', value)
    for (const listener of listeners) listener(value)
  }
  function connect() {
    if (host === window.workbench) return
    stop?.()
    host = window.workbench
    const current = host
    stop = current && watch?.(current, value => {
      if (current !== window.workbench) return
      lastApplied = ++sequence
      publish(value)
    })
  }
  return {
    cache,
    read(force = false) {
      connect()
      if (!host) return undefined
      const current = host
      return cache.read('value', async () => load(current), force || revalidateOnMount || Boolean(watch && !stop))
    },
    async save(operation: (bridge: Host) => Promise<T>): Promise<T> {
      connect()
      const current = window.workbench
      const ticket = ++sequence
      const value = await operation(current)
      if (current === window.workbench && ticket > lastApplied) {
        lastApplied = ticket
        publish(value)
      }
      return value
    },
    subscribe(listener: Change<T>) {
      connect()
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

// Installed shell options can change outside HBS, without a Host settings event.
export const terminalShellsRead = settingsRead(host => host.terminalWorkbenchShells?.(), undefined, true)

export const bootstrapRead = settingsRead(
  host => host.getProductBootstrap?.(),
  (host, change) => host.onProductBootstrapChanged?.(change),
)
export const profileRead = settingsRead(
  host => host.getUserProfile?.(),
  (host, change) => host.onUserProfileChanged?.(change),
)
export const notificationsRead = settingsRead(
  host => host.getNotificationSettings?.(),
  (host, change) => host.onSettingsChanged?.(event => {
    if (event.keys.some(key => key.startsWith('workbenchNotifications.'))) change()
  }),
)
export const versionRead = settingsRead(async host => {
  if (typeof host.getAppBuildInfo === 'function') {
    const info = parseAppBuildInfo(await host.getAppBuildInfo())
    return info ? formatAppVersionDisplay(info) : ''
  }
  const version = await host.getAppVersion?.()
  return typeof version === 'string' ? formatAppVersionDisplay({ version }) : ''
})

export function useSettingsRead<T>(resource: ReturnType<typeof settingsRead<T>>, setError: (error: string) => void, refreshEpoch = 0) {
  const [value, setValue] = useState<T | undefined>(() => resource.cache.peek('value'))
  const epoch = useRef(0)
  const lastRefresh = useRef(refreshEpoch)
  const revision = useAgentConfigurationRevision()
  useEffect(() => {
    const read = () => {
      const request = ++epoch.current
      const force = lastRefresh.current !== refreshEpoch
      lastRefresh.current = refreshEpoch
      void resource.read(force)?.then(next => {
        if (request === epoch.current) setValue(next)
      }).catch((failure: unknown) => {
        if (request === epoch.current) setError(String(failure))
      })
    }
    const unsubscribe = resource.subscribe(next => {
      if (next === undefined) read()
      else { ++epoch.current; setValue(next) }
    })
    read()
    return () => { ++epoch.current; unsubscribe() }
  }, [resource, revision, setError, refreshEpoch])
  return { value, save: resource.save }
}
