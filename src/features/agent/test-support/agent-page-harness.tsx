// SPDX-License-Identifier: MPL-2.0
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { InstalledExtension, RetainedExtension } from '@shared/extensions/extensionContracts'

const extensionsMock = vi.hoisted(() => ({
  extensions: [] as InstalledExtension[],
  retained: [] as RetainedExtension[],
  refresh: vi.fn(),
}))
vi.mock('@/app/workbenchBridge', () => ({ refreshAvailableModels: vi.fn() }))
vi.mock('@/features/extensions/ExtensionRegistry', async (original) => ({
  ...await original<typeof import('@/features/extensions/ExtensionRegistry')>(),
  useInstalledExtensions: () => extensionsMock,
}))

import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { AgentManagementChanged } from '@shared/contracts/agentManagement'
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
import { normalizeRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { readUserProfile } from '@shared/agents/userProfile'
import type { AgentHooksSnapshot } from '@shared/agents/agentHooks'
import type { AssetInventoryEntry, AssetInventoryResult, PromptModuleAsset, SkillAsset } from '@shared/assets/assetContracts'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { initialState, useWorkbenchStore, type ModelOption } from '@/store'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { WorkspaceCollectionsProvider } from '@/frontends/default/shell/WorkspaceCollections'
import { setConfigurationScope } from '@/features/configuration/configurationScope'
import { PrototypeAgentPage } from '@/frontends/default/agent/PrototypeAgentPage'
import { useAgentTaskSelection } from '../useAgentTasks'
import type { PrototypeAgentSection } from '../prototypeAgentModelNavigation'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'

export function createContextPreview(patch: Partial<AgentContextPreview> = {}): AgentContextPreview {
  return {
    profileId: 'custom',
    profileName: '实际人格',
    model: { id: 'model-one', provider: 'google', backendType: 'native_agent' },
    modelTuning: { family: null, builtinFamilyEnabled: false, matchedRules: [], mode: 'collab', enabled: true, content: '' },
    instructions: [{ id: 'tool-guidance', title: '工具调用指引', content: 'Runtime original\n  keep this spacing\n', estimatedTokens: 300 }],
    persona: { content: 'Persona original', estimatedTokens: 400, moduleCount: 1 },
    skills: { content: '', estimatedTokens: 0, skillCount: 0 },
    sources: { mcp: [], plugins: [] },
    tools: [{ name: 'file_read', description: 'Read a file', content: '{\n  "name": "file_read",\n  "inputSchema": { "type": "object" }\n}', estimatedTokens: 534 }],
    stats: { runtimeTokens: 300, modelTuningTokens: 0, personaTokens: 400, skillTokens: 0, toolTokens: 534, totalTokens: 1234, complete: true },
    omissions: [],
    ...patch,
  }
}

export interface AgentPageMocks {
  readonly savedProfiles: ReturnType<typeof vi.fn>
  readonly savedSubagents: ReturnType<typeof vi.fn>
  readonly writtenAsset: ReturnType<typeof vi.fn>
  readonly changedSkill: ReturnType<typeof vi.fn>
  readonly changedHook: ReturnType<typeof vi.fn>
  readonly openConfig: ReturnType<typeof vi.fn>
  readonly sectionChanged: ReturnType<typeof vi.fn<(section: PrototypeAgentSection) => void>>
}

export interface AgentPageHarness {
  readonly container: HTMLDivElement
  readonly root: Root
  readonly extensions: typeof extensionsMock
  readonly mocks: AgentPageMocks
  readonly agentConfigurationListeners: Set<(event: AgentManagementChanged) => void>
  inventory: AssetInventoryResult
  skillInventory: AssetInventoryResult
  hookSnapshot: AgentHooksSnapshot
  changeLocale: (locale: Parameters<ReturnType<typeof useI18n>['setLocalePreference']>[0]) => Promise<void>
  navigate: (to: string) => void
  render: (
    section: PrototypeAgentSection,
    entry?: string,
    onSectionChange?: (next: PrototypeAgentSection) => void,
  ) => Promise<void>
  renderRaw: (node: ReactNode) => Promise<void>
  click: (element: Element | null) => Promise<void>
  type: (element: HTMLInputElement | null, value: string) => Promise<void>
  edit: (element: HTMLTextAreaElement, value: string) => Promise<void>
  documentEditor: () => HTMLElement
  documentAction: (label: string) => HTMLButtonElement | null
  apiFixture: (allowlist?: string[]) => {
    save: ReturnType<typeof vi.fn>
    models: ModelOption[]
  }
  apiDialog: () => HTMLElement
  apiButton: (label: string) => HTMLButtonElement
  openApiProvider: () => Promise<void>
  searchModels: (query: string) => Promise<void>
}

export function useAgentPageHarness(): AgentPageHarness {
  let root!: Root
  let container!: HTMLDivElement
  let inventory!: AssetInventoryResult
  let skillInventory!: AssetInventoryResult
  let hookSnapshot!: AgentHooksSnapshot
  let setLocalePreference!: ReturnType<typeof useI18n>['setLocalePreference']
  let navigateAgentFixture!: ReturnType<typeof useNavigate>

  const mocks: AgentPageMocks = {
    savedProfiles: vi.fn(),
    savedSubagents: vi.fn(),
    writtenAsset: vi.fn(),
    changedSkill: vi.fn(),
    changedHook: vi.fn(),
    openConfig: vi.fn(),
    sectionChanged: vi.fn<(section: PrototypeAgentSection) => void>(),
  }
  const agentConfigurationListeners = new Set<(event: AgentManagementChanged) => void>()

  function LocaleControl({ children }: { children: ReactNode }) {
    setLocalePreference = useI18n().setLocalePreference
    return children
  }

  function TaskSelectionProbe() {
    navigateAgentFixture = useNavigate()
    const selection = useAgentTaskSelection()
    return (
      <output
        data-task-selection
        data-session={selection?.sessionId}
        data-task={selection?.taskId}
        data-workflow={selection?.workflowId}
      />
    )
  }

  beforeEach(() => {
    agentConfigurationListeners.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    extensionsMock.extensions = []
    extensionsMock.retained = []
    extensionsMock.refresh.mockClear()
    setConfigurationScope(null)

    const moduleEntry: AssetInventoryEntry<PromptModuleAsset> = {
      kind: 'prompt-module',
      scope: 'profile',
      manifestPath: 'F:/profile/prompt-modules/local-module/module.json',
      asset: {
        id: 'local-module',
        kind: 'prompt-module',
        schemaVersion: 1,
        version: '1',
        name: '实际模块',
        description: '本地模块说明。',
        source: 'local',
        scope: 'global',
        enabled: true,
        inlineContent: '# 标题\r\n\r\n原始正文\r\n',
        metadata: { future: { retain: true } },
      },
    }
    const skillEntry: AssetInventoryEntry<SkillAsset> = {
      kind: 'skill',
      scope: 'system',
      manifestPath: 'F:/extension/SKILL.md',
      asset: {
        id: 'extension:test.pack:review',
        kind: 'skill',
        schemaVersion: 1,
        version: '1',
        name: '实际审查技能',
        entry: 'SKILL.md',
        source: 'official',
        scope: 'global',
        enabled: true,
        slots: ['chat.composer'],
        description: '在审查时使用',
        metadata: {
          body: '原始技能正文',
          extensionPackageId: 'test.pack',
          extensionName: '测试扩展',
          extensionEnabled: true,
        },
      },
    }

    inventory = { roots: { profileRoot: 'F:/profile', workspaceRoot: null }, assets: [moduleEntry], errors: [] }
    skillInventory = {
      ...inventory,
      assets: [skillEntry],
      skillPresentation: {
        state: { schemaVersion: 1, tags: [], skillOverrides: {}, groupOverrides: {} },
        slots: [{ id: 'chat.composer', name: '输入器', kind: 'ui', ownerId: 'builtin.chat', ownerName: '会话', dead: false }],
      },
    }
    hookSnapshot = {
      configPath: 'F:/profile/settings.json',
      hooks: [{ id: 'before-read', name: '读取前检查', event: 'before-tool', command: 'configured command', enabled: true, supported: true }],
    }

    mocks.savedProfiles.mockReset().mockImplementation(async (profiles) => profiles)
    mocks.savedSubagents.mockReset().mockImplementation(async (input) => ({
      version: 1,
      revision: input.expectedRevision + 1,
      profiles: input.profiles,
    }))
    mocks.writtenAsset.mockReset().mockImplementation(async ({ asset }) => {
      const entry = { ...moduleEntry, asset }
      inventory = { ...inventory, assets: [entry] }
      return entry
    })
    mocks.changedSkill.mockReset().mockImplementation(async ({ mutation }) => {
      skillInventory = { ...skillInventory, assets: [{ ...skillEntry, asset: { ...skillEntry.asset, enabled: mutation.enabled } }] }
      return skillInventory
    })
    mocks.changedHook.mockReset().mockImplementation(async ({ id, enabled }) => {
      hookSnapshot = {
        ...hookSnapshot,
        hooks: hookSnapshot.hooks.map((hook) => (hook.id === id ? { ...hook, enabled } : hook)),
      }
      return hookSnapshot
    })
    mocks.openConfig.mockReset().mockResolvedValue(undefined)
    mocks.sectionChanged.mockReset()

    vi.stubGlobal('workbench', {
      extensionsList: async () => ({ ok: true, value: { extensions: extensionsMock.extensions, retained: extensionsMock.retained } }),
      getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
      setLocalePreference: vi.fn().mockResolvedValue(undefined),
      getRuntimeToolCatalog: vi.fn().mockResolvedValue({ entries: [] }),
      getAgentContextPreview: vi.fn().mockResolvedValue(createContextPreview()),
      getRuntimeContextDefaults: vi.fn().mockResolvedValue({ summaryPrompt: 'Default summary prompt' }),
      getRuntimeContextPolicy: vi.fn().mockResolvedValue(normalizeRuntimeContextPolicy(undefined)),
      loadAgentProfiles: vi.fn().mockResolvedValue(normalizeAgentProfiles([{
        id: 'custom',
        name: '实际人格',
        kind: 'implementer',
        model: 'model-one',
        systemPrompt: '',
        promptModuleRefs: [{ kind: 'prompt-module', id: 'local-module' }],
        future: { retained: true },
      }])),
      saveAgentProfiles: mocks.savedProfiles,
      onAgentConfigurationChanged: (listener: (event: AgentManagementChanged) => void) => {
        agentConfigurationListeners.add(listener)
        return () => { agentConfigurationListeners.delete(listener) }
      },
      loadSubagentProfiles: vi.fn(async () => ({
        version: 1,
        revision: 0,
        profiles: (await window.workbench.loadAgentProfiles())
          .filter((profile) => profile.backendType === 'native_agent')
          .map((profile) => ({ id: profile.id, name: profile.name, description: profile.role, enabled: profile.active, personaId: profile.id })),
      })),
      saveSubagentProfiles: mocks.savedSubagents,
      listAssetManifests: vi.fn().mockImplementation(async (input) => (input.kinds.includes('skill') ? skillInventory : inventory)),
      writeAssetManifest: mocks.writtenAsset,
      getUserProfile: vi.fn().mockResolvedValue(readUserProfile(undefined)),
      onUserProfileChanged: () => () => undefined,
      onProviderOAuthDeviceCode: () => () => undefined,
      updateSkillPresentation: mocks.changedSkill,
      loadConfig: vi.fn().mockResolvedValue({ providers: {} }),
      onProviderModelCatalogChanged: () => () => undefined,
      readProviderModelCatalog: vi.fn(async ({ provider }) => ({
        provider,
        models: useWorkbenchStore.getState().modelCatalog
          .filter((model) => model.providerId === provider)
          .map((model) => ({
            id: model.modelId,
            displayName: model.name,
            provider,
            supportsThinking: false,
            ...(model.releaseDate ? { releaseDate: model.releaseDate } : {}),
            ...(model.modelVersion ? { modelVersion: model.modelVersion } : {}),
          })),
        status: 'ready',
        updatedAt: 100,
        checkedAt: 100,
      })),
      readProviderQuotas: vi.fn().mockResolvedValue({ generatedAt: 100, channels: [] }),
      configureService: vi.fn().mockResolvedValue({ status: 'completed', connections: [] }),
      onServiceConnectionsChanged: () => () => {},
      onExtensionsChanged: () => () => {},
      getHeadlessBrowserSetup: vi.fn().mockResolvedValue({
        serverId: 'hbs.browser.headless',
        installed: false,
        enabled: false,
        engineVersion: '0.0.82',
        settings: { schemaVersion: 1, browser: 'msedge', retainSession: true },
      }),
      readAgentHooks: vi.fn().mockImplementation(async () => hookSnapshot),
      setAgentHookEnabled: mocks.changedHook,
      onAgentHooksChanged: () => () => undefined,
      openAppConfiguration: mocks.openConfig,
      readWorkspaceCollections: vi.fn().mockResolvedValue({ schemaVersion: 1, collections: [] }),
      onWorkspaceCollectionsChanged: () => () => undefined,
    })

    useWorkbenchStore.setState({
      ...initialState,
      sessions: [],
      currentSessionId: null,
      workspaces: [],
      currentWorkspace: null,
      modelCatalog: [],
      availableModels: [],
    })

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const render = async (
    section: PrototypeAgentSection,
    entry = '/',
    onSectionChange?: (next: PrototypeAgentSection) => void,
  ) => {
    await act(async () => root.render(
      <I18nProvider>
        <LocaleControl>
          <MemoryRouter initialEntries={[entry]}>
            <PrototypeUiProvider>
              <WorkspaceCollectionsProvider>
                <PrototypeAgentPage
                  section={section}
                  onSectionChange={onSectionChange ?? mocks.sectionChanged}
                />
                <TaskSelectionProbe />
              </WorkspaceCollectionsProvider>
            </PrototypeUiProvider>
          </MemoryRouter>
        </LocaleControl>
      </I18nProvider>,
    ))
    await act(async () => { await vi.dynamicImportSettled() })
  }

  const click = async (element: Element | null) => {
    expect(element).not.toBeNull()
    await act(async () => (element as HTMLElement).click())
    await act(async () => { await vi.dynamicImportSettled() })
  }

  const type = async (element: HTMLInputElement | null, value: string) => {
    expect(element).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
      element!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const edit = async (element: HTMLTextAreaElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const documentEditor = () => container.querySelector<HTMLElement>('[data-hbs-modal="ed"]')!
  const documentAction = (label: string) =>
    [...documentEditor().querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === label || button.getAttribute('aria-label') === label) ?? null

  const apiFixture = (allowlist?: string[]) => {
    const config: RendererApiProviderConfig = {
      displayName: '我的 Google',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      defaultModel: 'gemini-fast',
      apiKeys: [{ id: 'stored', name: 'Primary', configured: true, enabled: true }],
      activeApiKeyId: 'stored',
      legacyContextWindowOverridesPresent: false,
      ...(allowlist ? { modelAllowlist: allowlist } : {}),
    }
    const models: ModelOption[] = ['gemini-fast', 'gemini-pro', 'gemini-pro-preview', 'gemini-lite'].map((id) => ({
      id: `api:google:${id}`,
      modelId: id,
      name: id,
      provider: 'Google',
      providerId: 'google',
      channelName: '我的 Google',
      channelType: 'api',
      backendType: 'native_agent',
      available: true,
      contextWindow: 200_000,
    }))
    const save = vi.fn(async (update: { modelAllowlist?: string[]; modelAllowlistMode?: 'implicit' | 'explicit' }) => ({
      ...config,
      modelAllowlist: update.modelAllowlist,
      modelAllowlistMode: update.modelAllowlistMode,
    }))
    Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { google: config } }), updateConfig: save })
    useWorkbenchStore.setState({ modelCatalog: models, availableModels: models, selectedModel: 'gemini-fast', selectedBackendType: 'native_agent' })
    return { save, models }
  }

  const apiDialog = () => container.querySelector<HTMLElement>('[data-screen-label="渠道管理"]')!
  const apiButton = (label: string) =>
    [...apiDialog().querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === label || button.getAttribute('aria-label') === label)!

  const openApiProvider = async () => {
    await render('exec')
    await click([...container.querySelectorAll('button')].find((button) => button.textContent?.includes('我的 Google')) ?? null)
    await click(apiButton('模型目录'))
  }

  const searchModels = async (query: string) => {
    const input = apiDialog().querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  return {
    get container() { return container },
    get root() { return root },
    extensions: extensionsMock,
    mocks,
    agentConfigurationListeners,
    get inventory() { return inventory },
    set inventory(value: AssetInventoryResult) { inventory = value },
    get skillInventory() { return skillInventory },
    set skillInventory(value: AssetInventoryResult) { skillInventory = value },
    get hookSnapshot() { return hookSnapshot },
    set hookSnapshot(value: AgentHooksSnapshot) { hookSnapshot = value },
    changeLocale: async (locale) => { await act(async () => { await setLocalePreference(locale) }) },
    navigate: (to: string) => { navigateAgentFixture(to) },
    render,
    renderRaw: async (node) => { await act(async () => root.render(node)) },
    click,
    type,
    edit,
    documentEditor,
    documentAction,
    apiFixture,
    apiDialog,
    apiButton,
    openApiProvider,
    searchModels,
  }
}
