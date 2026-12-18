// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { parseHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import { useWorkbenchStore, type Workspace } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { PRODUCT_LINK_MESSAGES } from '@shared/i18n/catalogs/productLinksMessages'

function normalizeWorkspacePathKey(value: string): string {
  return value.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

export function useProductLinks(): void {
  const navigate = useNavigate(), location = useLocation(), actions = useHbsSessionActions()
  const { locale } = useI18n()
  const current = useRef({ navigate, pathname: location.pathname, actions, locale })
  current.current = { navigate, pathname: location.pathname, actions, locale }
  const flow = useRef({ active: false, consuming: false, again: false })
  const externalFilesFlow = useRef({ active: false, consuming: false, again: false })
  useEffect(() => {
    const state = flow.current
    state.active = true
    const consume = async () => {
      if (state.consuming) { state.again = true; return }
      if (!window.workbench?.consumeProductLinks) return
      state.consuming = true
      try {
        do {
          state.again = false
          for (const request of await window.workbench.consumeProductLinks()) {
            if (!state.active) return
            const address = parseHongbaoshuAddress(request.address)
            if (!address) { await window.workbench.acknowledgeProductLink(request.id); continue }
            try {
            if (address.kind === 'help') current.current.navigate(`/help?path=${encodeURIComponent(address.path || 'zh-CN/index.md')}`)
            else if (address.kind === 'settings') {
              if (address.section === 'search') current.current.navigate('/agent?section=route')
              else if (address.section === 'files') current.current.navigate('/settings?section=workspaces')
              else current.current.navigate(`/settings${address.section ? `?section=${encodeURIComponent(address.section)}` : ''}${address.key ? `#${encodeURIComponent(address.key)}` : ''}`)
            }
            else if (address.kind === 'book' || address.kind === 'doc') useWorkbenchStore.getState().addToast({ type: 'info', message: PRODUCT_LINK_MESSAGES[current.current.locale] })
            else if (address.kind === 'session' && address.sessionId) {
              const result = await current.current.actions.activate({ sessionId: address.sessionId })
              if (!state.active) return
              if (result.ok) current.current.navigate('/', { state: { hbsSessionId: address.sessionId } })
              else if (result.error.code !== 'cancelled') throw new Error(result.error.message)
            }
            } catch (error) { useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }) }
            await window.workbench.acknowledgeProductLink(request.id)
          }
        } while (state.active && state.again)
      } catch (error) { if (state.active) useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }) }
      finally { state.consuming = false }
    }
    const stop = window.workbench?.onProductLinkAvailable?.(() => { void consume() })
    void consume()
    return () => { state.active = false; stop?.() }
  }, [])

  useEffect(() => {
    const state = externalFilesFlow.current
    state.active = true
    const consumeExternalFiles = async () => {
      if (state.consuming) { state.again = true; return }
      if (!window.workbench?.consumeExternalFileOpens) return
      state.consuming = true
      try {
        do {
          state.again = false
          for (const request of await window.workbench.consumeExternalFileOpens()) {
            if (!state.active) return
            try {
              if (request.status === 'error') {
                useWorkbenchStore.getState().addToast({
                  type: 'error',
                  message: request.message,
                })
              } else {
                const storeState = useWorkbenchStore.getState()
                const workspaceKey = normalizeWorkspacePathKey(request.workspace.path)
                const existingWorkspace = storeState.workspaces.find(
                  (entry) => normalizeWorkspacePathKey(entry.path) === workspaceKey,
                )
                const resolvedWorkspace: Workspace = existingWorkspace
                  ? { ...existingWorkspace, ...request.workspace }
                  : { ...request.workspace }
                if (!existingWorkspace) {
                  storeState.setWorkspaces([...storeState.workspaces, resolvedWorkspace])
                }
                storeState.openWorkbenchSurface('files', {
                  path: request.relativePath,
                  workspacePath: resolvedWorkspace.path,
                  independentWorkspace: true,
                  directPath: true,
                  fallbackWorkspace: resolvedWorkspace,
                  placement: 'docked',
                })
                if (current.current.pathname !== '/' && current.current.pathname !== '/chat') {
                  current.current.navigate('/')
                }
              }
            } catch (error) {
              useWorkbenchStore.getState().addToast({
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
              })
            }
            await window.workbench.acknowledgeExternalFileOpen?.(request.id)
          }
        } while (state.active && state.again)
      } catch (error) {
        if (state.active) {
          useWorkbenchStore.getState().addToast({
            type: 'error',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        state.consuming = false
      }
    }
    const stop = window.workbench?.onExternalFileOpenAvailable?.(() => { void consumeExternalFiles() })
    void consumeExternalFiles()
    return () => { state.active = false; stop?.() }
  }, [])
}

export function ProductLinkReceiver() { useProductLinks(); return null }
