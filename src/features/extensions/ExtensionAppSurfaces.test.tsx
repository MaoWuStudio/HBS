// SPDX-License-Identifier: MPL-2.0
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { EXTENSION_ASSISTANT_APP_METADATA_KEY } from '@shared/extensions/extensionAssistantApp'
import type { ExtensionAppDocument, ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import { buildSidebarModel } from '@/frontends/default/shell/sidebarModel'
import type { SidebarOrganization } from '@/frontends/default/shell/sidebarOrganization'
import { useWorkbenchStore } from '@/store'
import { ExtensionActions } from './ExtensionActions'
import { ExtensionAppPopover } from './ExtensionAppPopover'
import { requestExtensionAppPopover } from './extensionAppPopoverRequest'
import {
  listEnabledHostChatAssistants,
  resolveActiveHostChatAssistant,
  resolveSessionChatRoute,
  resolveSidebarAssistantScope,
  useHostChatAssistantSessionSync,
} from './extensionAssistantChatRoute'
import { ExtensionRegistryProvider } from './ExtensionRegistry'

const host = vi.hoisted(() => ({ safe: false }))
const sessionActionsMock = vi.hoisted(() => ({
  activate: vi.fn(async ({ sessionId }: { sessionId: string }) => {
    useWorkbenchStore.setState({ currentSessionId: sessionId })
    return { ok: true as const, value: undefined }
  }),
  beginDraft: vi.fn(async () => {
    useWorkbenchStore.setState({ currentSessionId: null })
    return { ok: true as const, value: undefined }
  }),
}))

vi.mock('@/theme/ThemeProvider', () => ({ useThemeOptional: () => ({ customizationSafeMode: host.safe }) }))
vi.mock('./useExtensionHostTelemetry', () => ({ useExtensionHostTelemetry: () => ({ value: 'private/branch · 3', publicValue: '3', tone: 'accent' }) }))
vi.mock('@hongbaoshu/frontend-api/experimental', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hongbaoshu/frontend-api/experimental')>()
  return {
    ...actual,
    useHbsFrontendClient: () => ({
      capabilities: {},
      sessions: { getSnapshot: () => ({ activeSessionId: 'session' }) },
      models: { getSnapshot: () => ({}) },
      workspaces: { getSnapshot: () => ({ activeWorkspaceId: 'workspace' }) },
    }),
    useHbsSessionActions: () => sessionActionsMock,
  }
})

describe('ExtensionAppPopover', () => {
  const extension: InstalledExtension = {
    id: 'installation', packageId: 'status', name: 'Status', version: '1', installedAt: '2026-11-26',
    enabled: true, source: 'local', settings: {}, bundledCapabilities: { skills: false, mcp: false },
    contributes: {
      actions: [], settings: [], themes: [],
      apps: [{ id: 'details', title: 'Status details', entry: 'index.html', capabilities: { gitReviewV1: 'read' } }],
      widgets: [{
        id: 'git', label: 'Changes', placement: 'composer-bar', hostBinding: 'workspace.git-status',
        command: { type: 'open-popover', appId: 'details', width: 800, height: 0 },
      }],
    },
  }
  const doc: ExtensionAppDocument = {
    extensionId: extension.id, appId: 'details', title: 'Status details', srcDoc: '',
    url: 'hbs-extension://test-token/.hbs-app/test', workspaceId: 'private-id', workspaceName: 'Private project',
    workbenchContext: { sessionId: 'secret-session', workspaceId: 'private-id', workspacePath: 'F:/private' },
    capabilities: { uiEnvironmentV1: 'read' },
  }
  const load = vi.fn(), release = vi.fn()
  let root: Root, container: HTMLElement, publish: (snapshot: ExtensionsSnapshot) => void

  function Surface() {
    const navigate = useNavigate()
    return <><button data-route onClick={() => navigate('/other')}>Other route</button>
      <ExtensionActions placement="composer-bar" /><ExtensionAppPopover /></>
  }
  function render() {
    return act(async () => root.render(<MemoryRouter><ExtensionRegistryProvider><Surface /></ExtensionRegistryProvider></MemoryRouter>))
  }

  beforeEach(async () => {
    host.safe = false
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    load.mockReset().mockResolvedValue({ ok: true, value: doc }); release.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('workbench', {
      extensionsList: async () => ({ ok: true, value: { extensions: [extension] } }),
      onExtensionsChanged: (cb: typeof publish) => { publish = cb; return () => {} },
      extensionsReadAppDocument: load,
      extensionsCloseAppDocument: release,
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await render()
  })

  afterEach(async () => {
    await act(async () => root.unmount()); container.remove()
    for (const key of ['--private-path', '--private-url', '--accent', '--font-ui', '--hbs-ui-font-size', '--theme-extra']) document.body.style.removeProperty(key)
    vi.unstubAllGlobals()
  })

  async function open() {
    const widget = container.querySelector<HTMLButtonElement>('[data-extension-widget]')!
    vi.spyOn(widget, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 70, 20, 15))
    await act(async () => { widget.click(); await vi.dynamicImportSettled() })
  }
  const frame = () => document.querySelector<HTMLIFrameElement>('dialog.extension-app-popover iframe')

  it('opens an isolated frame on demand, flips below the anchor, clamps size and posts only public context after readiness', async () => {
    expect(frame()).toBeNull(); expect(load).not.toHaveBeenCalled()
    document.body.style.setProperty('--private-path', 'F:/private')
    document.body.style.setProperty('--private-url', 'url(file:///private/icon.svg)')
    document.body.style.setProperty('--font-ui', 'Inter, sans-serif')
    document.body.style.setProperty('--hbs-ui-font-size', '15px')
    document.body.style.setProperty('--theme-extra', 'rebeccapurple')
    document.body.style.setProperty('--accent', '#654321')
    await open()
    const dialog = document.querySelector<HTMLDialogElement>('dialog.extension-app-popover')!
    expect(container.contains(dialog)).toBe(false)
    expect(dialog.style).toMatchObject({ left: '60px', top: '89px', width: '520px', height: '180px' })
    expect(frame()?.getAttribute('sandbox')).toBe('allow-scripts allow-forms')
    expect(frame()?.src).toBe(doc.url)
    const post = vi.spyOn(frame()!.contentWindow!, 'postMessage')
    await act(async () => frame()!.dispatchEvent(new Event('load')))
    expect(post).toHaveBeenCalledWith({ channel: 'hbs:app-context', context: { surface: 'popover', telemetry: { binding: 'workspace.git-status', tone: 'accent', value: '3' } } }, '*')
    expect(post).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'hbs:ui-environment',
      tokens: { '--accent': '#654321', '--font-ui': 'Inter, sans-serif', '--hbs-ui-font-size': '15px', '--theme-extra': 'rebeccapurple' },
    }), '*')
    expect(JSON.stringify(post.mock.calls)).not.toMatch(/private|Private project|secret-session|workbenchContext/)
    expect(load).toHaveBeenCalledOnce()
  })

  it.each(['Escape', 'native cancel', 'outside', 'route', 'disable', 'safe mode'])('releases the exact issued document on %s', async reason => {
    await open()
    await act(async () => {
      if (reason === 'Escape') window.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      if (reason === 'native cancel') document.querySelector('dialog')!.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }))
      if (reason === 'outside') container.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      if (reason === 'route') container.querySelector<HTMLButtonElement>('[data-route]')!.click()
      if (reason === 'disable') publish({ extensions: [{ ...extension, enabled: false }] })
    })
    if (reason === 'safe mode') { host.safe = true; await render() }
    expect(frame()).toBeNull()
    expect(release).toHaveBeenCalledExactlyOnceWith({ extensionId: doc.extensionId, appId: doc.appId, documentUrl: doc.url })
    await act(async () => publish({ extensions: [extension] }))
    host.safe = false; await render()
    expect(frame()).toBeNull()
  })

  it('releases a document issued after dismissal and keeps documents mounted while their close checkpoint is pending', async () => {
    let finish!: (result: unknown) => void
    load.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await open()
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    await act(async () => finish({ ok: true, value: doc }))
    expect(release).toHaveBeenCalledOnce(); expect(frame()).toBeNull()
    load.mockResolvedValue({ ok: true, value: { ...doc, capabilities: { documentsV1: 'read-write' } } })
    let settled!: () => void
    release.mockImplementation(() => new Promise<void>(resolve => { settled = resolve }))
    await open()
    const editor = frame()
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(editor).not.toBeNull(); expect(frame()).toBe(editor)
    await act(async () => settled())
    expect(frame()).toBeNull(); expect(release).toHaveBeenCalledTimes(2)
  })

  it('binds only a declared app and retains the click geometry when a menu removes its trigger', async () => {
    const input = { extensionId: extension.id, appId: 'details' }
    await act(async () => requestExtensionAppPopover({ ...input, appId: 'unknown' }))
    expect(load).not.toHaveBeenCalled()
    const anchor = document.createElement('button'); container.append(anchor)
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 420, 40, 12))
    await act(async () => { requestExtensionAppPopover({ ...input, anchor }); anchor.remove(); await vi.dynamicImportSettled() })
    expect(document.querySelector<HTMLDialogElement>('dialog')!.style).toMatchObject({ left: '120px', top: '96px' })
  })

  it.each([null, 'side-workspace'])('binds the side app document to the triggering session and its workspace (%s)', async workspaceId => {
    await act(async () => { requestExtensionAppPopover({ extensionId: extension.id, appId: 'details', draftScope: 'side', sessionId: 'side-session', workspaceId }); await vi.dynamicImportSettled() })
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ workbenchTarget: { sessionId: 'side-session', workspaceId } }))
  })
})

describe('extensionAssistantChatRoute & sidebar isolation', () => {
  const TEST_SIDEBAR_ORGANIZATION: SidebarOrganization = {
    version: 1,
    view: 'projects',
    sort: 'recent',
    sections: [],
    placements: {},
    order: {},
    collapsed: [],
  }

  function makeExtension(overrides: Partial<InstalledExtension> = {}): InstalledExtension {
    return {
      id: 'ext-clause',
      packageId: 'template.native-assistant',
      name: '条款审阅助手',
      version: '0.1.0',
      enabled: true,
      installedAt: '2026-12-07T00:00:00.000Z',
      source: 'local',
      settings: {},
      bundledCapabilities: { skills: false, mcp: false },
      contributes: {
        actions: [
          {
            id: 'open',
            label: '条款助手',
            placement: 'activity-bar',
            command: { type: 'open-app', appId: 'assistant' },
          },
        ],
        apps: [
          {
            id: 'assistant',
            title: '条款审阅助手',
            placement: 'workspace',
            hostSurface: 'chat',
            sessionProfile: 'reviewer',
            starterPrompts: ['审阅保密协议'],
          },
        ],
        settings: [],
        themes: [],
      },
      ...overrides,
    }
  }

  function makeSession(id: string, title: string, metadata?: Record<string, unknown>, updatedAt = 1_700_000_000_000): SessionInfo {
    return {
      id,
      title,
      status: 'active',
      createdAt: updatedAt,
      updatedAt,
      messageCount: 2,
      metadata,
    }
  }

  let container: HTMLDivElement
  let root: Root
  const initialStore = useWorkbenchStore.getState()

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    sessionActionsMock.activate.mockClear()
    sessionActionsMock.beginDraft.mockClear()
    useWorkbenchStore.setState({
      sessions: [],
      currentSessionId: null,
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useWorkbenchStore.setState({
      sessions: initialStore.sessions,
      currentSessionId: initialStore.currentSessionId,
    })
  })

  it('isolates enabled assistant sessions from Main Chat and falls back cleanly when disabled or in safe mode', () => {
    const ext = makeExtension()
    const mainSession = makeSession('sess-main', '主会话开发任务')
    const assistantSession = makeSession('sess-clause', '保密协议审阅', {
      [EXTENSION_ASSISTANT_APP_METADATA_KEY]: {
        extensionId: 'ext-clause',
        packageId: 'template.native-assistant',
        appId: 'assistant',
      },
    })
    const sessions = [mainSession, assistantSession]
    const projects = [
      {
        id: 'col-code',
        name: 'HBS Repo',
        explicit: true,
        workspaceIds: ['ws-1'],
        roots: [{ id: 'ws-1', name: 'HongBaoShu', path: 'F:\\SampleProject', branch: 'main' }],
      },
    ]

    const mainScope = resolveSidebarAssistantScope('/', [ext], false)
    const mainModel = buildSidebarModel(sessions, projects, TEST_SIDEBAR_ORGANIZATION, false, mainScope)
    const mainSessionIds = mainModel.sections.flatMap((section) =>
      section.items.flatMap((item) => (item.kind === 'session' ? [item.row.session.id] : item.rows.map((r) => r.session.id))),
    )
    expect(mainSessionIds).toEqual(['sess-main'])
    expect(mainModel.sections.some((section) => section.id === 'projects')).toBe(true)

    const assistantScope = resolveSidebarAssistantScope('/apps/ext-clause/assistant', [ext], false)
    const assistantModel = buildSidebarModel(sessions, projects, TEST_SIDEBAR_ORGANIZATION, false, assistantScope)
    const assistantSessionIds = assistantModel.sections.flatMap((section) =>
      section.items.flatMap((item) => (item.kind === 'session' ? [item.row.session.id] : item.rows.map((r) => r.session.id))),
    )
    expect(assistantSessionIds).toEqual(['sess-clause'])
    expect(assistantModel.sections.some((section) => section.id === 'projects')).toBe(false)

    const disabledScope = resolveSidebarAssistantScope('/', [makeExtension({ enabled: false })], false)
    const fallbackModel = buildSidebarModel(sessions, projects, TEST_SIDEBAR_ORGANIZATION, false, disabledScope)
    const fallbackIds = fallbackModel.sections.flatMap((section) =>
      section.items.flatMap((item) => (item.kind === 'session' ? [item.row.session.id] : item.rows.map((r) => r.session.id))),
    )
    expect(fallbackIds.sort()).toEqual(['sess-clause', 'sess-main'])
    expect(resolveSessionChatRoute(assistantSession, [ext], false)).toBe('/apps/ext-clause/assistant')
    expect(resolveSessionChatRoute(assistantSession, [ext], true)).toBe('/')
  })

  it('remembers and switches active sessions independently between Main Chat and host-chat assistants', async () => {
    const ext = makeExtension()
    const mainSession = makeSession('sess-main', '主会话', undefined, 1_700_000_001_000)
    const assistantSession = makeSession(
      'sess-clause',
      '条款审阅',
      {
        [EXTENSION_ASSISTANT_APP_METADATA_KEY]: {
          extensionId: 'ext-clause',
          packageId: 'template.native-assistant',
          appId: 'assistant',
        },
      },
      1_700_000_009_000,
    )
    useWorkbenchStore.setState({
      sessions: [mainSession, assistantSession],
      currentSessionId: 'sess-main',
    })

    let go!: (to: string) => void
    function Harness() {
      const location = useLocation()
      const navigate = useNavigate()
      go = (to: string) => navigate(to)
      const activeAssistant = resolveActiveHostChatAssistant(location.pathname, [ext], false)
      const enabledAssistants = listEnabledHostChatAssistants([ext], false)
      useHostChatAssistantSessionSync({
        activeAssistant,
        mainChatRoute: location.pathname === '/',
        enabledAssistants,
      })
      return createElement('div', { 'data-path': location.pathname })
    }

    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ['/'] }, createElement(Harness)))
    })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('sess-main')

    await act(async () => {
      go('/apps/ext-clause/assistant')
    })
    expect(sessionActionsMock.activate).toHaveBeenLastCalledWith({ sessionId: 'sess-clause' })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('sess-clause')

    await act(async () => {
      go('/settings')
    })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('sess-clause')

    await act(async () => {
      go('/')
    })
    expect(sessionActionsMock.activate).toHaveBeenLastCalledWith({ sessionId: 'sess-main' })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('sess-main')
  })
})
