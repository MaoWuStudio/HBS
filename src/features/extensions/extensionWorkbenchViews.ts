// SPDX-License-Identifier: MPL-2.0
import type { ExtensionWorkbenchSurface, WorkbenchPanelPlacement, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import type { InstalledExtension, ExtensionAppContribution } from '@shared/extensions/extensionContracts'
import { extensionAppPath } from './ExtensionRegistry'

export function openExtensionApp(extension: InstalledExtension, appId: string, navigate: (path: string) => void, params?: Readonly<Record<string, string>>) {
  const app = extension.contributes.apps.find(entry => entry.id === appId)
  if (!app || !extension.enabled) return
  if (app.placement === 'surface') {
    openExtensionWorkbenchView(extension, app)
    navigate('/')
  } else {
    const query = new URLSearchParams(params).toString()
    navigate(extensionAppPath(extension.id, appId) + (query ? '?' + query : ''))
  }
}

export function isExtensionWorkbenchSurface(surface: string | null | undefined): surface is ExtensionWorkbenchSurface {
  return surface?.startsWith('extension:') === true
}

const activeSurfaceClosers = new Map<ExtensionWorkbenchSurface, () => Promise<void>>()
let activePageCloser: (() => Promise<void>) | undefined

export function bindExtensionSurfaceDocumentClose(surface: ExtensionWorkbenchSurface, close?: () => Promise<void>): void {
  if (close) activeSurfaceClosers.set(surface, close)
  else activeSurfaceClosers.delete(surface)
}

export function bindActiveExtensionPageDocumentClose(close?: () => Promise<void>): void {
  activePageCloser = close
}

export function runAfterExtensionPageClose(proceed: () => void): void {
  if (!activePageCloser) {
    proceed()
    return
  }
  void activePageCloser().then(proceed, error => {
    useWorkbenchStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  })
}

export function closeExtensionWorkbenchSurface(surface: ExtensionWorkbenchSurface, afterClose: () => void): void {
  const closeDoc = activeSurfaceClosers.get(surface)
  if (!closeDoc) {
    afterClose()
    return
  }
  void closeDoc().then(() => {
    activeSurfaceClosers.delete(surface)
    afterClose()
  }, error => {
    useWorkbenchStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  })
}

/** Presentation only. Host document grants remain the execution/data authority. */
export function openExtensionWorkbenchView(
  extension: InstalledExtension,
  app: ExtensionAppContribution,
  workspaceId?: string,
  options?: { replaceSurface?: WorkbenchSurface; placement?: WorkbenchPanelPlacement },
): ExtensionWorkbenchSurface {
  const state = useWorkbenchStore.getState()
  const instanceId = crypto.randomUUID()
  const surface: ExtensionWorkbenchSurface = `extension:${instanceId}`
  const model = resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType)
  state.openWorkbenchSurface(surface, {
    placement: options?.placement ?? 'docked',
    replaceSurface: options?.replaceSurface,
    extensionView: {
      instanceId, extensionId: extension.id, appId: app.id, title: app.title,
      ...(workspaceId ? { workspaceId } : {}),
      sessionId: state.currentSessionId, ...(model ? { modelId: model.id } : {}),
    },
  })
  return surface
}

export async function openSecretary(navigate: (path: string) => void, sessionId: string, reply?: string) {
  const result = await window.workbench.extensionsList()
  const owner = result.ok && result.value.extensions.find(item => item.enabled && item.packageId === 'hbs.secretary')
  if (owner) navigate(extensionAppPath(owner.id, 'secretary') + '?' + new URLSearchParams({ thread: sessionId, ...(reply ? { reply } : {}) }))
}
