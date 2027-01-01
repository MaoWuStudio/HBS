// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { SearchServiceDialogTemplate } from '../templates/SearchServiceDialogTemplate'
import { normBlocks, type PrototypeFormBlockInput, type PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import { usePrototypeAgentResources, type PrototypeAgentResources } from '@/features/agent/prototypeAgentResources'
import { usePrototypeAgentPersona } from '@/features/agent/prototypeAgentPersona'
import { usePrototypeAgentSkills } from '@/features/agent/prototypeAgentSkills'
import { usePrototypeAgentTools } from '@/features/agent/prototypeAgentTools'
import { AgentChannelDialog, useAgentChannelCatalog, usePrototypeAgentModels, type AgentChannelSelection } from '@/features/agent/prototypeAgentModels'
import { usePrototypeAgentContext, usePrototypeAgentHooks, usePrototypeAgentRouting, type RoutingShortcut } from '@/features/agent/prototypeAgentRuntime'
import { usePrototypeSubagents } from '@/features/agent/prototypeSubagents'
import { usePrototypeOrchestrator } from '@/features/agent/prototypeOrchestrator'
import { usePrototypeAgentOverview } from '@/features/agent/prototypeAgentOverview'
import { PROTOTYPE_AGENT_SECTIONS, type PrototypeAgentSection } from '@/features/agent/prototypeAgentModelNavigation'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkspaceCollections } from '../shell/WorkspaceCollections'
import { useConfigurationScope } from '@/features/configuration/configurationScope'
import { SectionDraftContext, usePageDrafts, useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'
import { ServiceConnectionsDialog } from '@/features/configuration/ServiceConnectionsDialog'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { ConfigurationMarkdownDocument, type ConfigurationMarkdownDocumentProps } from '@/features/configuration/ConfigurationMarkdownDocument'
import './AgentRouting.css'
const GoogleBillingConnection = lazy(() => import('@/features/agent/GoogleBillingConnection').then(module => ({ default: module.GoogleBillingConnection })))

export interface PrototypeAgentPageProps { section: PrototypeAgentSection; onSectionChange: (section: PrototypeAgentSection) => void }
type SectionView = {
  blocks: PrototypeFormBlockInput[]
  values?: PrototypeFormValues
  markdownDocument?: ConfigurationMarkdownDocumentProps
  editorSlot?: () => ReactNode
  dialogs?: ReactNode
  modalOpen?: boolean
  importDroppedFile?: (file: File) => void
}
type RenderSection = (view: SectionView) => ReactNode
type SectionProps = { render: RenderSection }
type ProfileProps = SectionProps & { owner: PrototypeAgentResources }

function SkillsSection({ render, workspacePath, collectionId }: SectionProps & { workspacePath: string | null; collectionId?: string }) {
  const { entries } = useWorkspaceCollections()
  const directoryIds = entries.filter(entry => entry.roots.some(root => root.path === workspacePath)).map(entry => entry.id)
  return render(usePrototypeAgentSkills(workspacePath, true, { collectionId, directoryIds }))
}
function HooksSection({ render }: SectionProps) {
  const navigate = useNavigate()
  return render(usePrototypeAgentHooks(() => navigate('/settings?section=regex')))
}
function OrchestratorSection({ render }: SectionProps) {
  return render(usePrototypeOrchestrator(true))
}
function SubagentsSection({ render, owner }: ProfileProps) {
  const model = usePrototypeSubagents(owner, true)
  return render({ ...model, dialogs: model.picker })
}
function PersonaSection({ render, owner }: ProfileProps) {
  const navigate = useNavigate()
  const [query] = useSearchParams()
  const { extensions: installedExtensions } = useInstalledExtensions()
  const model = usePrototypeAgentPersona(owner, { libraryTarget: query.get('library'), installedExtensions, onEditUserProfile: () => navigate('/settings?section=conversation#userProfile.name') })
  return render({ ...model, dialogs: model.libraryDialog, modalOpen: Boolean(model.libraryDialog) })
}
function ToolsSection({ render, owner, onSectionChange }: ProfileProps & Pick<PrototypeAgentPageProps, 'onSectionChange'>) {
  const model = usePrototypeAgentTools(owner, true, onSectionChange)
  const editor = model.connectionEditor
  return render({ ...model, modalOpen: Boolean(editor || model.detailDialog), dialogs: editor ? <ServiceConnectionsDialog serverId={editor.serverId} onSaved={model.connected} onClose={model.closeConnection} /> : model.detailDialog })
}
function ContextSection({ render, owner, onSectionChange, openWorkspace }: ProfileProps & Pick<PrototypeAgentPageProps, 'onSectionChange'> & { openWorkspace?: () => void }) {
  const [query] = useSearchParams()
  const navigate = useNavigate()
  const model = usePrototypeAgentContext(owner, onSectionChange, openWorkspace, { requestedContextDialog: query.get('dialog'), onOpenPermissionSettings: () => navigate('/settings?section=conversation') })
  return render({ ...model, dialogs: <>{model.summaryPicker}{model.previewDialog}</> })
}
function RoutingSection({ render, owner, onSectionChange, tab }: ProfileProps & Pick<PrototypeAgentPageProps, 'onSectionChange'> & { tab: RoutingShortcut | null }) {
  const navigate = useNavigate()
  const model = usePrototypeAgentRouting(owner, onSectionChange, tab, () => navigate('/settings?section=voice'))
  return render({ ...model, modalOpen: model.searchDialog.open, dialogs: <>{model.modalityPicker}<SearchServiceDialogTemplate values={model.searchDialog} /></> })
}
type OpenChannel = (selection: AgentChannelSelection) => void
type ChannelDialog = { selection: AgentChannelSelection; identity: string; generation: number }
function ModelsSection({ render, catalog, openChannel }: SectionProps & { catalog: ReturnType<typeof useAgentChannelCatalog>; openChannel: OpenChannel }) {
  const [query] = useSearchParams()
  const location = useLocation()
  return render(usePrototypeAgentModels(catalog, openChannel, query.get('provider'), query.get('channelTab') ?? query.get('tab'), location.key))
}
function AgentChannels({ render, scope, dialog, openChannel, closeChannel, openBilling, useModel, openRouting }: {
  render?: RenderSection; scope: string; dialog: ChannelDialog | null; openChannel: OpenChannel; closeChannel: () => void
  openBilling: () => void; useModel: () => void; openRouting: (model?: string, kind?: 'model3d') => void
}) {
  const catalog = useAgentChannelCatalog()
  return <>
    {render && <DraftScope scope={scope}><ModelsSection render={render} catalog={catalog} openChannel={openChannel} /></DraftScope>}
    {dialog && <AgentChannelDialog key={dialog.generation} channel={dialog.selection} catalog={catalog} onPreset={openChannel} onClose={closeChannel}
      onOpenBilling={openBilling} onModelUsed={useModel} onOpenCapabilityRouting={openRouting} />}
  </>
}
function OverviewSection({ render, workspacePath, openChannel, openBilling, refreshOnClose }: SectionProps & {
  workspacePath: string | null; openChannel: OpenChannel; openBilling: () => void; refreshOnClose: React.RefObject<(() => void) | null>
}) {
  const model = usePrototypeAgentOverview(workspacePath, true, openBilling, id => openChannel({ id, tab: 'quota' }))
  useEffect(() => {
    refreshOnClose.current = model.refresh
    return () => { refreshOnClose.current = null }
  }, [model.refresh, refreshOnClose])
  return render(model)
}

function ProfileSection({ section, workspacePath, selectedId, setSelectedId, children }: {
  section: PrototypeAgentSection
  workspacePath: string | null
  selectedId: string | null
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>
  children: (owner: PrototypeAgentResources) => ReactNode
}) {
  const owner = usePrototypeAgentResources(workspacePath, section === 'persona', selectedId, setSelectedId)
  return children(owner)
}

function DraftScope({ scope, profileId, children }: { scope: string; profileId?: string; children: ReactNode }) {
  const slot = useSectionDraftRef(scope, () => ({ profileId, generation: 0, fields: new Map<string, unknown>() }))
  // Bind a cold editor to the first asynchronously resolved profile. A subsequent
  // default-profile change must discard drafts created under the previous identity.
  if (profileId && slot.current.profileId !== profileId) {
    if (slot.current.profileId) slot.current = { profileId, generation: slot.current.generation + 1, fields: new Map() }
    else slot.current.profileId = profileId
  }
  return <SectionDraftContext.Provider key={scope + ':' + slot.current.generation} value={slot.current.fields}>{children}</SectionDraftContext.Provider>
}

export function PrototypeAgentPage(props: PrototypeAgentPageProps) {
  const drafts = usePageDrafts('agent')
  return <SectionDraftContext.Provider value={drafts}><AgentPageBody {...props} /></SectionDraftContext.Provider>
}

function AgentPageBody({ section, onSectionChange }: PrototypeAgentPageProps) {
  const uiText = usePrototypeText()
  const navigate = useNavigate()
  const [query] = useSearchParams()
  const collections = useWorkspaceCollections()
  const [configurationScope, setConfigurationScope] = useConfigurationScope()
  const selectedScope = collections.entries.find((entry) => entry.id === configurationScope)
  const [selectedRootPath, setSelectedRootPath] = useSectionDraft<string | null>('selectedRootPath', null)
  const [scopeMenu, setScopeMenu] = useState(false)
  const [selectedId, setSelectedId] = useSectionDraft<string | null>('selectedId', () => query.get('preset'))
  const requestedPreset = query.get('preset')
  useEffect(() => { if (requestedPreset) setSelectedId(requestedPreset) }, [requestedPreset])
  const [routeShortcut, setRouteShortcut] = useState<RoutingShortcut | null>(null)
  const changeSection = (next: PrototypeAgentSection) => { setRouteShortcut(null); onSectionChange(next) }
  const identity = JSON.stringify([configurationScope, selectedId])
  const [channel, setChannel] = useState<ChannelDialog | null>(null)
  const [billingIdentity, setBillingIdentity] = useState<string | null>(null)
  const generation = useRef(0)
  const activeChannel = channel?.identity === identity ? channel : null
  const billingOpen = billingIdentity === identity
  const currentDialog = useRef(activeChannel)
  currentDialog.current = activeChannel
  const refreshOverview = useRef<(() => void) | null>(null)
  const openChannel = useCallback<OpenChannel>(selection => {
    const next = { selection, identity, generation: ++generation.current }
    currentDialog.current = next
    setChannel(next)
    setBillingIdentity(null)
  }, [identity])
  const closeChannel = () => { currentDialog.current = null; setChannel(null) }
  const openBilling = () => setBillingIdentity(identity)
  useEffect(() => () => { currentDialog.current = null }, [])
  useEffect(() => {
    setChannel(current => current?.identity === identity ? current : null)
    setBillingIdentity(current => current === identity ? current : null)
  }, [identity])
  // 权限并进了设置（U3）：老链接 /agent?section=perms|permissions 直接送到 设置 · 权限，不落回概览。
  const rawSection = query.get('section')
  const rawTab = query.get('tab')?.trim().toLowerCase()
  useEffect(() => {
    if (rawSection === 'perms' || rawSection === 'permissions') {
      navigate('/settings?section=conversation', { replace: true })
      return
    }
    if (section === 'tools' && (rawTab === 'extensions' || rawTab === 'install')) {
      navigate(rawTab === 'install' ? '/plugins' : '/plugins?tab=installed', { replace: true })
    }
  }, [navigate, rawSection, rawTab, section])
  const allowsWorkspaceScope = section === 'overview' || section === 'method' || section === 'context'
  const activeScopeRoot = selectedScope?.roots.find(root => root.path === selectedRootPath) ?? selectedScope?.roots[0]
  const workspacePath = allowsWorkspaceScope ? activeScopeRoot?.path ?? null : null
  const label = PROTOTYPE_AGENT_SECTIONS.find(([id]) => id === section)?.[1] ?? '概览'
  const render = (current: SectionView, resourceError?: string | null) => {
    const blocks = allowsWorkspaceScope && configurationScope && !workspacePath
      ? [{ isCaption: true, caption: uiText("此工作区尚未添加可用路径，请先在设置中管理路径。") }]
      : [...current.blocks, ...(resourceError ? [{ isCaption: true, caption: resourceError }] : [])]
    const document = current.markdownDocument
    const EditorDocument = current.editorSlot ?? (document ? () => <ConfigurationMarkdownDocument key={document.documentKey} {...document} /> : undefined)
    return <AgentSectionFrame section={section} current={billingOpen || activeChannel ? { ...current, modalOpen: true } : current} template={<ConfigurationTemplate values={{ v: {
    isFormView: true, isAgent: true, isSettings: false, setShowBody: true, formTopbarLabel: `Agent · ${uiText(label)}`, formBodyMax: '760px', agTabName: uiText(label),
    scopeLabel: allowsWorkspaceScope && configurationScope
      ? selectedScope
        ? selectedScope.roots.length > 1 && activeScopeRoot
          ? `${selectedScope.name} · ${activeScopeRoot.path.replace(/[\\/]+$/u, '').split(/[\\/]/u).at(-1) ?? activeScopeRoot.path}`
          : selectedScope.name
        : uiText("工作区不可用")
      : uiText("全局"),
    scopeMenuOpen: scopeMenu, closeScopeMenu: () => setScopeMenu(false), toggleScopeMenu: () => setScopeMenu(!scopeMenu),
    scopeOptions: [
      { name: uiText('全局'), on: !configurationScope || !allowsWorkspaceScope, color: 'var(--text-secondary)', click: () => { setConfigurationScope(null); setSelectedRootPath(null); setScopeMenu(false) } },
      ...(allowsWorkspaceScope ? collections.entries.map((workspace, idx) => ({
        name: workspace.name,
        on: selectedScope?.id === workspace.id,
        color: 'var(--text-secondary)',
        divider: Boolean(selectedScope && selectedScope.roots.length > 1 && idx === collections.entries.length - 1),
        click: () => { setConfigurationScope(workspace.id); setSelectedRootPath(null); setScopeMenu(false) },
      })) : []),
      ...(allowsWorkspaceScope && selectedScope && selectedScope.roots.length > 1
        ? selectedScope.roots.map(root => ({
            name: `↳ ${root.path.replace(/[\\/]+$/u, '').split(/[\\/]/u).at(-1) ?? root.path}`,
            on: activeScopeRoot?.path === root.path,
            color: 'var(--text-tertiary)',
            click: () => { setSelectedRootPath(root.path); setScopeMenu(false) },
          }))
        : []),
    ],
    setBlocks: normBlocks(blocks), ...current.values,
    } }} slots={{ EditorDocument, FileIcon: (props) => typeof props.pid === 'string' ? <ProviderIcon provider={props.pid} variant="color" size={typeof props.size === 'number' ? props.size : 18} /> : null }} />} />
  }
  const sectionView = () => {
    switch (section) {
      case 'overview': return <OverviewSection render={render} workspacePath={workspacePath} openChannel={openChannel} openBilling={openBilling} refreshOnClose={refreshOverview} />
      case 'exec': return null
      case 'method': return <DraftScope scope={JSON.stringify([section, configurationScope, workspacePath])}><SkillsSection render={render} workspacePath={workspacePath} collectionId={selectedScope?.id} /></DraftScope>
      case 'hooks': return <HooksSection render={render} />
      case 'orchestrator': return <OrchestratorSection render={render} />
      default: return <ProfileSection key={section} section={section} workspacePath={workspacePath} selectedId={selectedId} setSelectedId={setSelectedId}>{owner => {
        const props = { owner, render: (view: SectionView) => render(view, owner.error) }
        const scope = JSON.stringify([section, selectedId, configurationScope, workspacePath])
        const controller = () => {
          switch (section) {
            case 'persona': return <PersonaSection {...props} />
            case 'sub': return <SubagentsSection {...props} />
            case 'tools': return <ToolsSection {...props} onSectionChange={next => {
              setRouteShortcut(next === 'route' ? 'search' : null)
              onSectionChange(next)
            }} />
            case 'context': return <ContextSection {...props} onSectionChange={changeSection} openWorkspace={selectedScope ? () => collections.open(selectedScope) : undefined} />
            case 'route': return <RoutingSection {...props} onSectionChange={changeSection} tab={routeShortcut ?? (rawTab === 'auxiliary' && query.has('installationId') ? 'plugins' : query.get('tab'))} />
          }
        }
        return <DraftScope scope={scope} profileId={owner.profile?.id}>{controller()}</DraftScope>
      }}</ProfileSection>
    }
  }
  const withCurrentDialog = (action: () => void) => {
    if (activeChannel && currentDialog.current === activeChannel) action()
  }
  return <>{sectionView()}
    {(activeChannel || section === 'exec') && <AgentChannels render={section === 'exec' ? render : undefined} scope={JSON.stringify(['exec', identity])}
      dialog={activeChannel} openChannel={openChannel} closeChannel={() => withCurrentDialog(closeChannel)}
      openBilling={() => withCurrentDialog(openBilling)} useModel={() => withCurrentDialog(() => { closeChannel(); navigate('/') })}
      openRouting={(model, kind) => withCurrentDialog(() => {
        setRouteShortcut(model && activeChannel ? { channelId: activeChannel.selection.id, modelId: model, kind } : 'voice')
        closeChannel()
        onSectionChange('route')
      })} />}
    {billingOpen && <Suspense fallback={null}><GoogleBillingConnection onClose={() => { setBillingIdentity(null); refreshOverview.current?.() }} /></Suspense>}
  </>
}

function AgentSectionFrame({ section, current, template }: { section: PrototypeAgentSection; current: SectionView; template: ReactNode }) {
  const uiText = usePrototypeText()
  const overlay = current.values
  const modalOpen = Boolean(current.modalOpen || overlay?.edShow || overlay?.asmOpen || overlay?.libOpen || overlay?.apiOpen || overlay?.cliOpen || overlay?.subOpen)
  useNativeSurfaceOverlay(modalOpen)
  const canDropFile = !modalOpen && Boolean(current.importDroppedFile)
  const [dropActive, setDropActive] = useState(false)
  const clearDropActive = useCallback(() => setDropActive(false), [])
  useGlobalDragReset(dropActive, clearDropActive)
  useEffect(() => {
    if (!canDropFile) setDropActive(false)
  }, [canDropFile, section])
  const handleDropFiles = (files: readonly File[]) => {
    if (!files.length || !current.importDroppedFile) return false
    if (section === 'persona') current.importDroppedFile(files[0]!)
    else files.forEach(current.importDroppedFile)
    return true
  }
  const dropHint = section === 'persona'
    ? uiText('松开导入人格预设 (.json)')
    : uiText('松开导入技能包 (SKILL.md / 文件夹 / .zip)')
  return <div
    className={section === 'route' ? 'hbs-agent-routing' : undefined}
    style={{ position: 'relative', flex: 1, height: '100%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    onDragOver={canDropFile ? (event) => {
      if (!hasDroppedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setDropActive(true)
    } : undefined}
    onDragLeave={canDropFile ? (event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDropActive(false)
      }
    } : undefined}
    onDrop={canDropFile ? (event) => {
      setDropActive(false)
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (!files.length) return
      if (handleDropFiles(files)) {
        event.preventDefault()
        event.stopPropagation()
      }
    } : undefined}
  >{dropActive && canDropFile && (
    <div
      data-hbs-page-dropzone="1"
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: '50px 10px 10px',
        zIndex: 30,
        pointerEvents: 'none',
        borderRadius: '12px',
        border: '1.5px dashed var(--accent)',
        background: 'color-mix(in srgb, color-mix(in srgb, var(--surface-1) 90%, var(--accent) 10%) 76%, transparent)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--accent)',
        fontSize: '13px',
        fontWeight: 500,
      }}
    >
      {dropHint}
    </div>
  )}{template}{current.dialogs}</div>
}
