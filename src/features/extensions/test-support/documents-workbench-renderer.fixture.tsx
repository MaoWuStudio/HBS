// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { HbsFrontendProvider, type HbsFrontendClient } from '@hongbaoshu/frontend-api/experimental'
import { initialState, useWorkbenchStore } from '@/store'
import { createLegacyDocumentsCapability } from '@/frontend-runtime/legacyDocumentsCapability'
import { ExtensionRegistryProvider } from '../ExtensionRegistry'
import { ExtensionWorkspaceHost } from '../ExtensionWorkspaceHost'
import { ExtensionActions } from '../ExtensionActions'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkbenchFileActionsProvider } from '@/frontends/default/workbench/WorkbenchFileActions'
import { usePrototypeWorkbench } from '@/frontends/default/workbench/usePrototypeWorkbench'
import { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { openDocumentReferenceSource } from '@/features/documents/documentReferenceNavigation'
import '@/frontends/default/shell/SidebarMotion.css'
import { ThemeProvider } from '@/theme/ThemeProvider'

const noop = () => {}, readable = <T,>(value: T) => ({ getSnapshot: () => value, subscribe: () => noop })
const tasks = { tasks: [], outputStateByTaskKey: {}, onToggleTask: noop, onLoadMore: noop, onCancel: noop, onRemove: noop, onClear: noop, confirmClear: async () => false }
window.addEventListener('error', event => console.error(event.error?.stack ?? event.message))
declare global { interface Window { d1: Record<string, unknown>; d1Bootstrap: () => Promise<{ workspace: { id: string; name: string; path: string; branch: string }; sessions: Array<{ id: string; title: string }> }> } }
void window.d1Bootstrap().then(data => {
  const models = [{ id: 'api_fixture::model-a', name: '测试模型', modelId: 'model-a', provider: 'fixture', providerId: 'fixture', channelName: 'Fixture', channelType: 'api', backendType: 'native_agent', available: true }]
  useWorkbenchStore.setState({ ...initialState, currentSessionId: data.sessions[0].id, sessions: data.sessions as never, currentWorkspace: data.workspace, workspaces: [data.workspace],
    selectedBackendType: 'native_agent', selectedModel: models[0].id, availableModels: models as never, connectionStatus: 'connected' })
  const client = { contractVersion: 1, capabilities: { documentsV1: createLegacyDocumentsCapability(window.workbench) },
    sessions: readable({ activeSessionId: data.sessions[0].id, items: data.sessions }), models: readable({ selectedModelId: models[0].id, items: models.map(model => ({ ...model, source: { id: 'fixture', name: 'Fixture' } })) }),
    workspaces: readable({ activeWorkspaceId: data.workspace.id, items: [data.workspace] }), conversation: readable({ sessionId: data.sessions[0].id, items: [], activity: 'idle' }),
    connection: readable({ status: 'connected' }), appWindow: readable({ isMaximized: false, controlsAvailable: false }) } as unknown as HbsFrontendClient
  function Fixture() {
    const [width, setWidth] = useState(230), location = useLocation(), navigate = useNavigate()
    const pane = usePrototypeWorkbench({ sidebarWidth: width, setSidebarWidth: setWidth, onQuickOpen: noop, taskCenter: tasks, productWorkspace: location.pathname.startsWith('/apps/'),
      composerOptions: { onCommand: noop, onOpenPermissions: noop, onOpenLedger: noop, onOpenSource: source => { if ('document' in source && source.document) void openDocumentReferenceSource(source) } } })
    window.d1 = { navigate, place: (placement: 'docked' | 'floating' | 'expanded') => useWorkbenchStore.getState().setWorkbenchPanelPlacement(placement),
      panel: () => useWorkbenchStore.getState().workbenchPanel, returnPanel: pane.returnToPanel, path: () => location.pathname, openSource: openDocumentReferenceSource }
    return <><div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <nav style={{ width: 46, flex: 'none', paddingTop: 20, background: 'var(--surface-2)' }}><ExtensionActions placement="activity-bar" /></nav>
      <section style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: 1, minHeight: 0, display: 'flex' }}><ExtensionWorkspaceHost /></div>
        <div data-d1-main-composer style={{ flex: 'none', padding: 12, borderTop: '1px solid var(--border-subtle)' }}><PrototypeComposer onCommand={noop} onOpenPermissions={noop} onOpenLedger={noop} onOpenSource={source => { if ('document' in source && source.document) void openDocumentReferenceSource(source) }} /></div>
      </section>{pane.dock}{pane.expanded}</div>{pane.floating}</>
  }
  createRoot(document.getElementById('root')!).render(<HbsFrontendProvider client={client}><MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider><ExtensionRegistryProvider><ThemeProvider><Fixture /></ThemeProvider></ExtensionRegistryProvider></WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter></HbsFrontendProvider>)
})
