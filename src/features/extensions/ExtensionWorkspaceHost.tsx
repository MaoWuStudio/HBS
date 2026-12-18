// SPDX-License-Identifier: MPL-2.0
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsFrontendClient } from '@hongbaoshu/frontend-api/experimental'
import { extensionAppPath, useInstalledExtensions } from './ExtensionRegistry'
import { InstalledExtensionApp } from './ExtensionAppView'

interface WorkspaceExtensionInstanceRecord {
  key: string
  extensionId: string
  appId: string
  instanceId: string
  assistantHub?: boolean
  sidebarSynced?: boolean
  globalApp?: boolean
  frameless?: boolean
  search?: string
  workspaceId?: string
  openDocumentId?: string
  sourceNavigation?: { referenceId: string; requestId: string }
}

const WorkspaceExtensionInstance = memo(function WorkspaceExtensionInstance({
  instance,
  active,
  activeAssistantHub,
  search,
  hasSidebar,
  sidebarWidth,
  sidebarCollapsed,
  sidebarPeek,
  sidebarSide,
  startResize,
}: {
  instance: WorkspaceExtensionInstanceRecord
  active: boolean
  activeAssistantHub: boolean
  search: string
  hasSidebar: boolean
  sidebarWidth: number
  sidebarCollapsed: boolean
  sidebarPeek: boolean
  sidebarSide: 'left' | 'right'
  startResize?: (event: React.MouseEvent<HTMLElement>) => void
}) {
  const appContext = useMemo(() => {
    if (!instance.globalApp && !instance.sidebarSynced) return undefined
    const query = new URLSearchParams(search)
    return {
      queryParams: Object.fromEntries(query),
      ...(instance.sidebarSynced && hasSidebar
        ? { sidebar: { width: sidebarWidth, collapsed: sidebarCollapsed, peek: sidebarPeek, side: sidebarSide } }
        : {}),
      active,
      ...(instance.assistantHub
        ? {
          thread: activeAssistantHub ? query.get('thread') : null,
          reply: activeAssistantHub ? query.get('reply') : null,
          panel: activeAssistantHub ? query.get('panel') : null,
          intent: activeAssistantHub ? query.get('intent') : null,
        }
        : {}),
    }
  }, [
    instance.globalApp,
    instance.sidebarSynced,
    instance.assistantHub,
    search,
    hasSidebar,
    sidebarWidth,
    sidebarCollapsed,
    sidebarPeek,
    sidebarSide,
    active,
    activeAssistantHub,
  ])

  return <div aria-hidden={!active || undefined}
    style={{ position: 'relative', containerType: 'inline-size', display: active ? 'flex' : 'none', flex: 1, minHeight: 0, minWidth: 0 }}>
    <InstalledExtensionApp
      extensionId={instance.extensionId}
      appId={instance.appId}
      instanceId={instance.instanceId}
      workspaceId={instance.globalApp ? null : instance.workspaceId}
      sessionId={instance.globalApp ? null : undefined}
      chrome={!instance.frameless}
      appContext={appContext}
      openDocumentId={instance.openDocumentId}
      sourceNavigation={instance.sourceNavigation}
    />
    {instance.sidebarSynced && hasSidebar && !sidebarCollapsed && <div role="separator" aria-orientation="vertical"
      className="secretary-sidebar-grip" style={{ [sidebarSide]: `calc(min(${sidebarWidth}px, max(0px, 100cqw - 160px)) - 5px)` }} onMouseDown={startResize} />}
  </div>
})

/** Workspace views survive route/layout changes; each keeps its original scope. */
export function ExtensionWorkspaceHost({ sidebar, startResize }: {
  sidebar?: { width: number; collapsed: boolean; peek: boolean; side: 'left' | 'right'; hold(): void; release(): void }
  startResize?: (event: React.MouseEvent<HTMLElement>) => void
}) {
  const location = useLocation(), client = useHbsFrontendClient()
  const navigate = useNavigate()
  const { extensions } = useInstalledExtensions()
  const match = /^\/apps\/([^/]+)\/([^/]+)$/u.exec(location.pathname)
  const extensionId = match ? decodeURIComponent(match[1]) : undefined, appId = match ? decodeURIComponent(match[2]) : undefined
  const owner = extensions.find(item => item.id === extensionId)
  const workspaceApp = owner?.contributes.apps.find(item => item.id === appId && item.placement === 'workspace' && item.hostSurface !== 'chat')
  const assistantHub = Boolean(workspaceApp?.capabilities?.assistantHubV1)
  const sidebarSynced = Boolean(workspaceApp?.sidebarSync || assistantHub)
  const globalApp = workspaceApp?.scope === 'workbench' || assistantHub
  const frameless = workspaceApp?.chrome === 'frameless' || assistantHub
  const workspaceId = globalApp ? undefined : client.workspaces.getSnapshot().activeWorkspaceId ?? undefined
  const params = new URLSearchParams(location.search)
  const requestedInstance = params.get('instance')
  const [instances, setInstances] = useState<WorkspaceExtensionInstanceRecord[]>([])
  const scoped = requestedInstance && instances.find(instance => instance.key === requestedInstance && instance.extensionId === extensionId && instance.appId === appId)
  const key = workspaceApp && (globalApp ? `${extensionId}:${appId}` : scoped ? scoped.key : JSON.stringify([extensionId, appId, workspaceId, requestedInstance]))
  const sidebarRef = useRef(sidebar)
  sidebarRef.current = sidebar
  const hasSidebar = Boolean(sidebar)
  useEffect(() => {
    const open = (event: Event) => {
      const input: unknown = (event as CustomEvent).detail
      if (!input || typeof input !== 'object' || !('extensionId' in input) || !('appId' in input) || !('workspaceId' in input) || !('documentId' in input)
        || typeof input.extensionId !== 'string' || typeof input.appId !== 'string' || typeof input.workspaceId !== 'string' || typeof input.documentId !== 'string') return
      const targetApp = extensions.find(entry => entry.enabled && entry.id === input.extensionId)?.contributes.apps.find(app => app.id === input.appId && app.hostSurface !== 'chat')
      if (!targetApp) return
      if (targetApp.scope === 'workbench') { navigate(extensionAppPath(input.extensionId, input.appId)); return }
      const found = instances.find(item => item.extensionId === input.extensionId && item.appId === input.appId && item.workspaceId === input.workspaceId)
      const sourceNavigation = 'referenceId' in input && typeof input.referenceId === 'string' ? { referenceId: input.referenceId, requestId: crypto.randomUUID() } : undefined
      const target = found ? { ...found, openDocumentId: input.documentId, sourceNavigation } : { key: crypto.randomUUID(), instanceId: crypto.randomUUID(), extensionId: input.extensionId, appId: input.appId, workspaceId: input.workspaceId, openDocumentId: input.documentId, sourceNavigation }
      setInstances(previous => found ? previous.map(item => item.key === found.key ? target : item) : [...previous, target])
      navigate(`${extensionAppPath(input.extensionId, input.appId)}?instance=${encodeURIComponent(target.key)}`)
    }
    window.addEventListener('hbs:document-navigation', open)
    return () => window.removeEventListener('hbs:document-navigation', open)
  }, [instances, navigate, extensions])
  useEffect(() => {
    if (!key || !extensionId || !appId) return
    setInstances(previous => {
      const existing = previous.find(item => item.key === key)
      if (!existing) return [...previous, { key, extensionId, appId, instanceId: crypto.randomUUID(), workspaceId, assistantHub, sidebarSynced, globalApp, frameless, search: location.search }]
      if (!globalApp || existing.search === location.search) return previous
      return previous.map(item => item === existing ? { ...item, search: location.search } : item)
    })
  }, [key, extensionId, appId, workspaceId, assistantHub, sidebarSynced, globalApp, frameless, location.search])
  useEffect(() => {
    if (!sidebarSynced || !hasSidebar) return
    const handle = (event: Event) => (event as CustomEvent).detail === 'hold' ? sidebarRef.current?.hold() : sidebarRef.current?.release()
    window.addEventListener('hbs:workspace-sidebar-hover', handle)
    window.addEventListener('hbs:secretary-sidebar-hover', handle)
    return () => {
      window.removeEventListener('hbs:workspace-sidebar-hover', handle)
      window.removeEventListener('hbs:secretary-sidebar-hover', handle)
    }
  }, [sidebarSynced, hasSidebar])
  return <>{instances.map(instance => {
    const isActive = instance.key === key
    return <WorkspaceExtensionInstance
      key={instance.key}
      instance={instance}
      active={isActive}
      activeAssistantHub={assistantHub}
      search={isActive ? location.search : (instance.search ?? '')}
      hasSidebar={hasSidebar}
      sidebarWidth={sidebar?.width ?? 0}
      sidebarCollapsed={sidebar?.collapsed ?? false}
      sidebarPeek={sidebar?.peek ?? false}
      sidebarSide={sidebar?.side ?? 'left'}
      startResize={startResize}
    />
  })}</>
}
