// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginRuntimeActivities } from '@/features/runtime-preview/RuntimeControls'
import { ExtensionAppFrame, ExtensionAppView } from './ExtensionAppView'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import type { ExtensionAppDocument, ExtensionsSnapshot } from '@shared/extensions/extensionContracts'
import { ExtensionWorkspaceHost } from './ExtensionWorkspaceHost'
import { ExtensionRegistryProvider } from './ExtensionRegistry'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { receiveComposerInsertions } from '@/features/chat/composer/composerInsertion'
import { useWorkbenchStore } from '@/store'
import { WorkbenchCommandsProvider, useWorkbenchCommand } from '@/features/commands/workbenchCommands'
import { subscribeWorkspaceGitChanges } from '@/features/diff/workspaceGitChanges'
import { clearGenUiInstancesForTests } from '@/features/gen-ui/GenUiInstanceHost'
import {
  beginStudioProjectDraft,
  enterStudioProject,
  getStudioProjectState,
  resetStudioProjectStateForTests,
  setStudioDockOpen,
  setStudioForegroundRouteActive,
} from './studioProjectSessionState'
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsFrontendClient: () => ({ capabilities: {}, sessions: { getSnapshot: () => ({ activeSessionId: null }) }, models: { getSnapshot: () => ({ selectedModelId: null }) }, workspaces: { getSnapshot: () => ({ activeWorkspaceId: null }) } }) }))

describe('installed application bridge', () => {
  let container: HTMLDivElement
  let root: Root
  const read = vi.fn()
  const write = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(window, 'workbench', { value: { extensionsReadAppState: read, extensionsWriteAppState: write }, configurable: true })
    read.mockReset().mockResolvedValue({ ok: true, value: { state: { note: 'saved' }, updatedAt: null } })
    write.mockReset().mockResolvedValue({ ok: true, value: { state: {}, updatedAt: null } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
  async function mount(overrides: Partial<ExtensionAppDocument> = {}) {
    const document: ExtensionAppDocument = { extensionId: 'installed-a', appId: 'notes', title: 'Notes', url: 'hbs-extension://issued-token/.hbs-app/page', srcDoc: '<p>Notes</p>', ...overrides }
    await act(async () => root.render(<ExtensionAppFrame document={document} />))
    return container.querySelector('iframe')!
  }
  it('keeps host catalog data behind the picker, commits exactly once and drops stale dialogs', async () => {
    const frame = await mount({ capabilities: { modelPickerV1: 'request' } })
    const source = frame.contentWindow!
    const response = vi.spyOn(source, 'postMessage')
    const advanced = vi.fn(async ({ request }: { request: { type: string } }) => ({
      ok: true, value: request.type === 'host-model:open' ? {
        token: 'private', title: 'Dialogue', localOnly: false, persistent: true, modes: ['fixed', 'match'],
        items: [{ label: 'Model', channelName: 'InvisibleChannel', channel: 'private-channel', candidate: 'one', available: true }],
      } : request.type === 'host-model:commit' ? { ref: 'approved' } : null,
    }))
    Object.assign(window.workbench, { extensionsAdvancedRequest: advanced })
    const send = (type: string) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { source, origin: 'null',
        data: { channel: 'hbs:app', requestId: type, type, query: { scope: {} } } }))
    })
    frame.focus()
    await act(async () => frame.dispatchEvent(new Event('load')))
    await send('host-model:open')
    await send('host-model:commit')
    expect(advanced).not.toHaveBeenCalled()
    await send('model-picker:open')
    const commit = () => document.querySelector<HTMLButtonElement>('button[data-model-commit]')!
    expect(commit().disabled).toBe(true)
    await act(async () => document.querySelector<HTMLButtonElement>('button[data-candidate]')!.click())
    await act(async () => commit().click())
    expect(commit()).toBeNull()
    expect(advanced.mock.calls.map(([call]) => call.request.type)).toEqual(['host-model:open', 'host-model:commit'])
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'model-picker:open', result: { ok: true, value: { ref: 'approved' } } }), '*')
    expect(JSON.stringify(response.mock.calls)).not.toContain('InvisibleChannel')
    frame.focus()
    await send('model-picker:open')
    expect(commit()).toBeTruthy()
    await act(async () => frame.dispatchEvent(new Event('load')))
    expect(commit()).toBeNull()
    expect(advanced).toHaveBeenCalledTimes(3)
  })

  it('advertises optional UI locally and binds confirmations and notifications to the active frame', async () => {
    const doc: ExtensionAppDocument = {
      extensionId: 'installed-a', appId: 'notes', packageId: 'community.notes', title: 'Notes',
      url: 'hbs-extension://issued-token/.hbs-app/page', srcDoc: '', uiModules: ['calendar'],
      capabilities: { uiEnvironmentV1: 'read', uiInteractionsV1: 'request' },
    }
    await act(async () => root.render(<PrototypeUiProvider><ExtensionAppFrame document={doc} /></PrototypeUiProvider>))
    const frame = container.querySelector('iframe')!
    const source = frame.contentWindow!
    const response = vi.spyOn(source, 'postMessage')
    const send = async (requestId: string, data: Record<string, unknown>) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { source, origin: 'null', data: { channel: 'hbs:app', requestId, ...data } }))
    })
    const request = { type: 'ui:confirm', title: 'Discard edits?', body: 'Unsaved', label: 'Discard', pluginSource: 'Fake Owner' }
    const confirm = () => document.querySelector<HTMLButtonElement>('[data-confirm-action=confirm]')
    const result = (id: string, value: unknown) => expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: id, result: { ok: true, value } }), '*')
    await act(async () => frame.dispatchEvent(new Event('load')))
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ channel: 'hbs:app-ready',
      ui: { version: 1, modules: ['calendar'], services: ['confirm', 'notify'] } }), '*')
    await send('bad', { ...request, title: {} })
    expect(confirm()).toBeNull()
    await send('confirm', request)
    const dialog = document.querySelector('dialog')!
    expect(dialog.textContent).toContain('community.notes')
    expect(dialog.textContent).not.toContain('Fake Owner')
    const description = dialog.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent)
    expect(description).toEqual([expect.stringContaining('community.notes'), 'Unsaved'])
    expect(document.activeElement?.getAttribute('data-confirm-action')).toBe('cancel')
    await send('repeat', request)
    result('repeat', false)
    await act(async () => confirm()!.click())
    result('confirm', true)
    const toast = vi.spyOn(useWorkbenchStore.getState(), 'addToast')
    await send('notice', { type: 'ui:notify', message: 'Saved', tone: 'success' })
    expect(toast).toHaveBeenCalledWith({ message: 'community.notes · Saved', type: 'success' })
    toast.mockRestore()
    await act(async () => useWorkbenchStore.setState({ toasts: [] }))
    await send('retired', request)
    expect(confirm()).toBeTruthy()
    await act(async () => frame.dispatchEvent(new Event('load')))
    expect(confirm()).toBeNull()
    expect(response.mock.calls.some(([data]) => data?.requestId === 'retired')).toBe(false)
    expect(write).not.toHaveBeenCalled()
    await act(async () => root.render(<PrototypeUiProvider><ExtensionAppFrame document={{ ...doc, capabilities: { uiEnvironmentV1: 'read' } }} /></PrototypeUiProvider>))
    await send('no-grant', request)
    expect(confirm()).toBeNull()
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'no-grant', result: expect.objectContaining({ ok: false }) }), '*')
  })

  it('renders local chart previews for the originating plugin without workspace or execution permissions', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)
    const frame = await mount()
    const response = vi.spyOn(frame.contentWindow!, 'postMessage')
    const send = async (source: unknown, language = 'chart') => {
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
          data: { channel: 'hbs:app', requestId: 'preview', type: 'rich-content:render', language, source } }))
        await vi.dynamicImportSettled()
      })
    }
    try {
      await send(JSON.stringify({ type: 'level', value: 44, title: 'Volume', unit: 'L' }))
      expect(response).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'preview', result: { ok: true,
        value: { mediaType: 'image/svg+xml', label: 'Volume', dataUrl: expect.stringMatching(/^data:image\/svg\+xml;charset=utf-8,/u) } } }), '*')
      await send({ type: 'bar' })
      expect(response).toHaveBeenLastCalledWith(expect.objectContaining({ result: expect.objectContaining({ ok: false }) }), '*')
      await send('alert(1)', 'js')
      expect(response).toHaveBeenLastCalledWith(expect.objectContaining({ result: expect.objectContaining({ ok: false }) }), '*')
      expect(write).not.toHaveBeenCalled()
    } finally { vi.restoreAllMocks() }
  })

  it('uses an opaque sandbox and binds storage to the actual frame identity', async () => {
    const frame = await mount()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms')
    expect(frame.src).toBe('hbs-extension://issued-token/.hbs-app/page')
    await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'one', type: 'state:set', extensionId: 'victim', appId: 'victim', state: { note: 'ours' } },
    })))
    expect(write).toHaveBeenCalledExactlyOnceWith({ extensionId: 'installed-a', appId: 'notes', documentUrl: 'hbs-extension://issued-token/.hbs-app/page', state: { note: 'ours' } })
  })
  it('keeps app activities tied to the original chat until the authenticated document closes', async () => {
    const previous = useWorkbenchStore.getState().currentSessionId
    const send = async (data: object) => {
      const iframe = container.querySelector('iframe')!
      await act(async () => { window.dispatchEvent(new MessageEvent('message', {
        origin:'null', source:iframe.contentWindow, data:{ channel:'hbs:app', requestId:'u', ...data },
      })) })
    }
    const mountRuntime = async (allowed: boolean) => {
      await act(async () => { root.render(<>
        <ExtensionAppFrame document={{ extensionId:'test',appId:'stage',title:'Ocean',
          url:'hbs-extension://issued-'+ Number(allowed) +'/.hbs-app/page',srcDoc:'',
          capabilities:allowed ? { runtimePreviewV1:'read-write' } : {} }} />
        <section id="before"><PluginRuntimeActivities scope="main" sessionId="first" /></section>
        <section id="after"><PluginRuntimeActivities scope="main" sessionId="second" /></section>
      </>) })
    }
    try {
      useWorkbenchStore.setState({currentSessionId:'first'})
      const update = { type:'runtime-preview:update', value:{ title:'Waves',phase:'running',actions:['pause'],progress:.25 } }
      await mountRuntime(false)
      await send(update)
      expect(container.querySelector('.hbs-runtime-card')).toBeNull()
      await mountRuntime(true)
      await send(update)
      expect(container.querySelector('#before')?.textContent).toContain('25%')
      useWorkbenchStore.setState({currentSessionId:'second'})
      await send({ ...update, value:{ ...update.value, progress:.45 } })
      expect(container.querySelector('#before')?.textContent).toContain('45%')
      expect(container.querySelector('#after')?.textContent).toBe('')
      const calls = vi.spyOn(container.querySelector('iframe')!.contentWindow!,'postMessage')
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="暂停运行"]')!.click())
      const command = calls.mock.calls.find(([m]) => m.capability === 'runtimePreviewV1')?.[0].value
      expect(command).toMatchObject({ action:'pause' })
      await send({ type:'runtime-preview:reply',id:command.id,value:null })
      await send({ type:'runtime-preview:close' })
      expect(container.querySelector('.hbs-runtime-card')).toBeNull()
    } finally { useWorkbenchStore.setState({ currentSessionId: previous }) }
  })

  it('opens embedded models in a read-only scene viewer and isolates malformed assets', async () => {
    const frame = await mount({ capabilities:{ mediaPreviewV1:'read' } })
    const post = vi.spyOn(frame.contentWindow!, 'postMessage')
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin:'null',
        data: { channel:'hbs:app', requestId:'scene', type:'media-preview:open', items:[
          {id:'bad', name:'mesh.glb', source:{kind:'base64',mimeType:'model/gltf-binary',base64:'AAAA'}},
          {id:'img', name:'still.png', source:{kind:'base64',mimeType:'image/png',base64:'AA=='}},
        ] },
      }))
    })
    await act(async () => { await vi.dynamicImportSettled() })
    expect(post).toHaveBeenCalledWith(expect.objectContaining({requestId:'scene', result: {ok:true, value:{ sessionId: expect.any(String), presentation:'lightbox' }} }), '*')
    await act(async () => { await vi.dynamicImportSettled() })
    const dialog = document.querySelector('.hbs-media-lightbox')!
    expect(dialog.querySelectorAll('[role=tab]')).toHaveLength(2)
    expect(dialog.querySelector('.hbs-scene')).not.toBeNull()
    expect(dialog.querySelector('[aria-label="引用视角"]')).toBeNull()
    await act(async () => { dialog.querySelector<HTMLButtonElement>('[aria-label="下一项"]')!.click() })
    expect(dialog.querySelector('img.hbs-media-lightbox__image')).not.toBeNull()
  })

  it('shares theme observation across parked frames and skips unrelated attribute changes', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    const style = vi.spyOn(window, 'getComputedStyle')
    const oldLanguage = document.documentElement.lang
    const paint = async () => { await act(async () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0)) }) }
    try {
      const documents = Array.from({ length: 15 }, (_, index): ExtensionAppDocument => ({ extensionId: 'installed-' + index, appId: 'notes', title: 'Notes ' + index,
        url: `hbs-extension://issued-${index}/.hbs-app/page`, srcDoc: '', capabilities: { uiEnvironmentV1: 'read' } }))
      await act(async () => root.render(<>{documents.map(value => <ExtensionAppFrame key={value.extensionId} document={value} />)}</>))
      expect(style).toHaveBeenCalledTimes(1)
      const mounted = [...container.querySelectorAll('iframe')]
      const posts = mounted.map(frame => vi.spyOn(frame.contentWindow!, 'postMessage'))
      style.mockClear()
      await act(async () => { document.body.dataset.testPanelOpen = 'true'; document.body.dataset.testLayout = 'expanded' })
      await paint()
      expect(style).toHaveBeenCalledTimes(1)
      expect(posts.every(post => post.mock.calls.every(([message]) => message.channel !== 'hbs:ui-environment'))).toBe(true)
      style.mockClear()
      await act(async () => { document.documentElement.lang = oldLanguage === 'en-US' ? 'zh-CN' : 'en-US' })
      await paint()
      expect(style).toHaveBeenCalledTimes(1)
      for (const post of posts) expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: 'hbs:ui-environment', language: document.documentElement.lang }), '*')
      posts.forEach(post => post.mockClear())
      await act(async () => mounted[0].dispatchEvent(new Event('load')))
      expect(posts[0]).toHaveBeenCalledWith(expect.objectContaining({ channel: 'hbs:ui-environment', language: document.documentElement.lang }), '*')
      await act(async () => root.render(null))
      style.mockClear()
      await act(async () => { document.body.dataset.testPanelOpen = 'false' })
      await paint()
      expect(style).not.toHaveBeenCalled()
    } finally {
      style.mockRestore()
      document.documentElement.lang = oldLanguage
      delete document.body.dataset.testPanelOpen; delete document.body.dataset.testLayout
    }
  })
  it('attaches a verified local lease to the draft and returns only a receipt to the frame', async () => {
    const storedFile = { id: 'a'.repeat(32), byteLength: 8, sha256: 'sha256:' + 'b'.repeat(64) }
    const lease = { name: 'movie.mp4', mimeType: 'video/mp4', storedFile }
    const advanced = vi.fn().mockResolvedValue({ ok: true, value: lease })
    Object.assign(window.workbench, { extensionsAdvancedRequest: advanced })
    const frame = await mount({ capabilities: { conversationDraftsV1: 'attach-references', fileLeasesV1: 'read' } })
    const receive = vi.fn()
    const reply = vi.spyOn(frame.contentWindow!, 'postMessage')
    const release = receiveComposerInsertions(receive, { scope: 'main', sessionId: useWorkbenchStore.getState().currentSessionId })
    try {
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', type: 'conversation-drafts:attach-lease', leaseId: 'clip', requestId: 'draft', destination: 'main' } })))
      expect(receive).toHaveBeenCalledExactlyOnceWith({ kind: 'attachment', attachment: { ...lease, type: 'file', content: '' } })
      expect(JSON.stringify(reply.mock.calls)).not.toContain(storedFile.id)
    } finally { release(); reply.mockRestore() }
  })
  it('puts a verified export only into its selected draft and rejects a changed destination or revision', async () => {
    const storedFile = { id: 'f'.repeat(32), byteLength: 24, sha256: 'sha256:' + 'c'.repeat(64), mediaDelivery: 'video' }
    const file = { name: 'movie.mp4', mimeType: 'video/mp4', storedFile }
    const advanced = vi.fn().mockResolvedValue({ ok: true, value: file })
    Object.assign(window.workbench, { extensionsAdvancedRequest: advanced })
    const frame = await mount({ capabilities: { conversationDraftsV1: 'attach-references', mediaPreviewV1: 'read' } })
    const previous = useWorkbenchStore.getState().currentSessionId
    const receive = vi.fn()
    const reply = vi.spyOn(frame.contentWindow!, 'postMessage')
    const release = receiveComposerInsertions(receive, { scope: 'main', sessionId: 'first' })
    const dispatch = (requestId: string, revision = storedFile.sha256) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', type: 'conversation-drafts:attach-media', url: 'hbs-extension://issued-token/__plugin-data/media/test.mp4',
          revision, byteLength: 24, name: file.name, requestId, destination: 'main' } }))
    })
    try {
      useWorkbenchStore.setState({ currentSessionId: 'first' })
      await dispatch('first')
      await dispatch('bad', 'changed')
      advanced.mockImplementationOnce(async () => {
        useWorkbenchStore.setState({ currentSessionId: 'other' })
        return { ok: true, value: file }
      })
      await dispatch('other')
      expect(receive).toHaveBeenCalledExactlyOnceWith({ kind: 'attachment', attachment: { ...file, type: 'file', content: '' } })
      expect(JSON.stringify(reply.mock.calls)).not.toContain(storedFile.id)
    } finally { release(); reply.mockRestore(); useWorkbenchStore.setState({ currentSessionId: previous }) }
  })
  it('delivers a workbench text draft to the bound chat without Documents or a workspace', async () => {
    const frame = await mount({ capabilities: { conversationDraftsV1: 'attach-references' } })
    const receive = vi.fn()
    const release = receiveComposerInsertions(receive, { scope: 'main', sessionId: useWorkbenchStore.getState().currentSessionId })
    try {
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', type: 'conversation-drafts:insert-text', requestId: 'draft', text: 'hello', destination: 'main' } })))
      expect(receive).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: 'hello' })
    } finally { release() }
  })
  it('routes side text drafts to the active foreground Studio project dock without leaking into main chat', async () => {
    resetStudioProjectStateForTests()
    useWorkbenchStore.setState({ currentSessionId: 'main-chat-1' })
    enterStudioProject({ extensionId: 'installed-a', slotId: 'design.studio', collectionId: 'col-design' })
    beginStudioProjectDraft('col-design')
    setStudioForegroundRouteActive(true)
    setStudioDockOpen(false)
    const frame = await mount({ capabilities: { conversationDraftsV1: 'attach-references' } })
    const studioReceive = vi.fn()
    const mainReceive = vi.fn()
    const releaseStudio = receiveComposerInsertions(studioReceive, { scope: 'side', sessionId: null })
    const releaseMain = receiveComposerInsertions(mainReceive, { scope: 'side', sessionId: 'main-chat-1' })
    try {
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', type: 'conversation-drafts:insert-text', requestId: 'studio-draft', text: '[#1 一级入口 · 改成 · Nav.tsx]', destination: 'side' } })))
      expect(studioReceive).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '[#1 一级入口 · 改成 · Nav.tsx]' })
      expect(mainReceive).not.toHaveBeenCalled()
      expect(getStudioProjectState().dockOpen).toBe(true)
    } finally {
      releaseStudio()
      releaseMain()
      resetStudioProjectStateForTests()
    }
  })
  it('ignores other windows, navigated origins and unsupported commands', async () => {
    const frame = await mount()
    const data = { channel: 'hbs:app', requestId: 'one', type: 'state:get' }
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: window, data }))
      window.dispatchEvent(new MessageEvent('message', { origin: 'https://example.com', source: frame.contentWindow, data }))
      window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow, data: { ...data, type: 'invoke' } }))
    })
    expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled()
  })

  it('does not forward hook trust changes from an installed app, even with workbench capability', async () => {
    const setTrust = vi.fn()
    Object.assign(window.workbench, { extensionsSetHookTrust: setTrust })
    const frame = await mount({ capabilities: { workbenchV1: 'self' } })
    const grant = { extensionId: 'owner', hookId: 'report', trusted: true, generation: 2, commandDigest: 'digest' }
    for (const message of [{ type: 'extensions:set-hook-trust', ...grant },
      { type: 'workbench:action', action: { type: 'extensions:set-hook-trust', ...grant } },
      { type: 'invoke', method: 'extensionsSetHookTrust', input: grant }]) {
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null', source: frame.contentWindow, data: { channel: 'hbs:app', requestId: 'trust', ...message },
      })))
    }
    expect(setTrust).not.toHaveBeenCalled()
  })

  it('invalidates the bound workspace after a plugin Git mutation, without using a claimed workspace', async () => {
    const changed = vi.fn(), other = vi.fn()
    const release = subscribeWorkspaceGitChanges('F:/workspace', changed)
    const releaseOther = subscribeWorkspaceGitChanges('F:/other', other)
    const request = vi.fn().mockResolvedValue({ ok: true, value: { ok: true } })
    Object.assign(window.workbench, { extensionsWorkbenchRequest: request })
    try {
      const frame = await mount({ capabilities: { gitReviewV1: 'read-write' }, workbenchContext: { sessionId: 's', workspaceId: 'w', workspacePath: 'F:/workspace' } })
      const send = async (method: string) => { await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: method, type: 'git-review:request', request: { method, input: { workspacePath: 'F:/other' } } } }))) }
      await send('read')
      expect(changed).not.toHaveBeenCalled()
      await send('mutate')
      expect(changed).toHaveBeenCalledOnce(); expect(other).not.toHaveBeenCalled()
      request.mockResolvedValueOnce({ ok: false, error: { message: 'binding expired' } })
      await send('commit')
      expect(changed).toHaveBeenCalledOnce()
    } finally { release(); releaseOther() }
  })

  it('routes admitted navigation through existing commands without allowing composer send', async () => {
    const search = vi.fn(), send = vi.fn()
    function Commands() { useWorkbenchCommand('search.open', search); useWorkbenchCommand('composer.send', send); return null }
    const value: ExtensionAppDocument = { extensionId: 'installed-a', appId: 'notes', title: 'Notes', url: 'hbs-extension://issued-token/.hbs-app/page', srcDoc: '', capabilities: { workbenchV1: 'self', uiEnvironmentV1: 'read' } }
    await act(async () => root.render(<WorkbenchCommandsProvider><Commands /><ExtensionAppFrame document={value} /></WorkbenchCommandsProvider>))
    const frame = container.querySelector('iframe')!
    for (const command of ['search.open', 'composer.send']) await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
      data: { channel: 'hbs:app', requestId: command, type: 'workbench:shortcut', command } })))
    expect(search).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledOnce()
  })
  it('opens terminal settings only after the current terminal document is admitted', async () => {
    const open = vi.fn()
    window.addEventListener('hbs:terminal-settings-open', open)
    try {
      const frame = await mount({ capabilities: { terminalV1: 'read-write', workbenchV1: 'self' } })
      const send = async () => { await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'settings', type: 'workbench:action', action: { type: 'open-terminal-settings' } } }))) }
      await send()
      expect(open).toHaveBeenCalledOnce()
      expect(read).toHaveBeenCalledWith({ extensionId: 'installed-a', appId: 'notes', documentUrl: 'hbs-extension://issued-token/.hbs-app/page' })
      read.mockResolvedValueOnce({ ok: false, error: { message: 'document retired' } })
      await send()
      expect(open).toHaveBeenCalledOnce()
    } finally { window.removeEventListener('hbs:terminal-settings-open', open) }
  })
  it('does not deliver an old storage response after the frame reloads', async () => {
    const frame = await mount()
    await act(async () => frame.dispatchEvent(new Event('load')))
    let complete!: (value: unknown) => void
    read.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    const post = vi.spyOn(frame.contentWindow!, 'postMessage')
    await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'old', type: 'state:get' },
    })))
    await act(async () => frame.dispatchEvent(new Event('load')))
    await act(async () => complete({ ok: true, value: { state: {}, updatedAt: null } }))
    expect(post.mock.calls.some(([message]) => message.requestId === 'old')).toBe(false)
  })

  it('delivers a startup request that completes after the first iframe load event', async () => {
    const frame = await mount()
    let complete!: (value: unknown) => void
    read.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const post = vi.spyOn(frame.contentWindow!, 'postMessage')
    await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'startup', type: 'state:get' } })))
    await act(async () => frame.dispatchEvent(new Event('load')))
    await act(async () => complete({ ok: true, value: { state: {}, updatedAt: null } }))
    expect(post.mock.calls.some(([message]) => message.requestId === 'startup')).toBe(true)
  })

  it('does not perform a pending shell action after its iframe reloads', async () => {
    const frame = await mount({ packageId: 'hbs.diff', capabilities: { workbenchV1: 'self' }, workbenchContext: { sessionId: null, workspaceId: null, workspacePath: null } })
    await act(async () => frame.dispatchEvent(new Event('load')))
    let complete!: (value: unknown) => void
    read.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const event = vi.fn()
    window.addEventListener('hbs:extension-workbench-action', event)
    try {
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'old-action', type: 'workbench:action', action: { type: 'open-git' } } })))
      await act(async () => frame.dispatchEvent(new Event('load')))
      await act(async () => complete({ ok: true, value: { state: {}, updatedAt: null } }))
      expect(event).not.toHaveBeenCalled()
    } finally { window.removeEventListener('hbs:extension-workbench-action', event) }
  })

  it.each([false, true])('keeps the chosen draft across an asynchronous reference read (frame reload=%s)', async reload => {
    const previous = useWorkbenchStore.getState().currentSessionId
    const a = vi.fn(), b = vi.fn()
    const releaseA = receiveComposerInsertions(a, { scope: 'main', sessionId: 'session-a' }), releaseB = receiveComposerInsertions(b, { scope: 'main', sessionId: 'session-b' })
    let finish!: (value: unknown) => void
    const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue({ ok: true, value: [] })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { extensionsDocumentsRequest: request } })
    try {
      useWorkbenchStore.setState({ currentSessionId: 'session-a' })
      const frame = await mount({ capabilities: { documentsV1: 'read', conversationDraftsV1: 'attach-references' } })
      await act(async () => frame.dispatchEvent(new Event('load')))
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'reference', type: 'conversation-drafts:attach-reference', referenceId: 'ref', destination: 'main' } })))
      useWorkbenchStore.setState({ currentSessionId: 'session-b' })
      if (reload) await act(async () => frame.dispatchEvent(new Event('load')))
      await act(async () => finish({ ok: true, value: { id: 'ref', documentId: 'doc', workspaceId: 'workspace', path: 'A.md', title: 'A', quote: '原文',
        source: { workspacePath: 'F:/workspace', relativePath: 'A.md' } } }))
      expect(b).not.toHaveBeenCalled()
      expect(a).toHaveBeenCalledTimes(reload ? 0 : 1)
      expect(request).toHaveBeenCalledOnce()
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ request: { method: 'references.read', input: { referenceId: 'ref' } } }))
    } finally { releaseA(); releaseB(); useWorkbenchStore.setState({ currentSessionId: previous }) }
  })

  it('attaches a newly saved browser annotation to the original draft and updates that binding after a session switch', async () => {
    const previous = useWorkbenchStore.getState().currentSessionId
    const a = vi.fn(), b = vi.fn()
    const releaseA = receiveComposerInsertions(a, { scope: 'main', sessionId: 'browser-session-a' }), releaseB = receiveComposerInsertions(b, { scope: 'main', sessionId: 'browser-session-b' })
    let finish!: (value: unknown) => void
    const refs = { quotes: [{ text: 'original', source: { kind: 'web', url: 'https://example.test/' }, annotation: { id: 'bound-browser-note', note: 'note' } }], attachments: [] }
    const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue({ ok: true, value: refs })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { extensionsWorkbenchRequest: request } })
    try {
      useWorkbenchStore.setState({ currentSessionId: 'browser-session-a' })
      const frame = await mount({ capabilities: { browserV1: 'read-write' } })
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'create-note', type: 'browser:request', request: { method: 'mutateAnnotation', input: { tabId: 'page', mutation: { action: 'create', captureId: 'capture', note: 'note' } } } } })))
      useWorkbenchStore.setState({ currentSessionId: 'browser-session-b' })
      await act(async () => finish({ ok: true, value: { tabId: 'page', selectedAnnotationId: 'bound-browser-note' } }))
      expect(a).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'annotation', mode: 'attach' }))
      expect(b).not.toHaveBeenCalled()
      request.mockResolvedValueOnce({ ok: true, value: { tabId: 'page', selectedAnnotationId: 'bound-browser-note' } })
      await act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'edit-note', type: 'browser:request', request: { method: 'mutateAnnotation', input: { tabId: 'page', mutation: { action: 'reply', annotationId: 'bound-browser-note', note: 'reply' } } } } })))
      expect(a).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'annotation', mode: 'update' }))
      expect(b).not.toHaveBeenCalled()
    } finally { releaseA(); releaseB(); useWorkbenchStore.setState({ currentSessionId: previous }) }
  })

  it('returns local annotation success immediately and ignores obsolete or deleted draft projections', async () => {
    const previous = useWorkbenchStore.getState().currentSessionId
    const a = vi.fn(), b = vi.fn()
    const releaseA = receiveComposerInsertions(a, { scope: 'main', sessionId: 'local-note-a' })
    const releaseB = receiveComposerInsertions(b, { scope: 'main', sessionId: 'local-note-b' })
    const finish: ((value: unknown) => void)[] = []
    const refs = (note: string) => ({ ok: true, value: { quotes: [{ text: 'original', source: { kind: 'web', url: 'https://example.test/' }, annotation: { id: 'local-note', note } }], attachments: [] } })
    const request = vi.fn(({ request }) => {
      if (request.method === 'resolveReferences') return new Promise(resolve => finish.push(resolve))
      if (request.method === 'setBounds') return Promise.resolve({ ok: true, value: null })
      expect(request.method).toBe('mutateAnnotation')
      return Promise.resolve({ ok: true, value: { tabId: 'page', selectedAnnotationId: request.input.mutation.action === 'delete' ? null : 'local-note' } })
    })
    Object.defineProperty(window, 'workbench', { configurable: true, value: { extensionsWorkbenchRequest: request } })
    try {
      useWorkbenchStore.setState({ currentSessionId: 'local-note-a' })
      const frame = await mount({ capabilities: { browserV1: 'read-write' } })
      const post = vi.spyOn(frame.contentWindow!, 'postMessage')
      const mutate = async (requestId: string, mutation: object) => act(async () => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId, type: 'browser:request', request: { method: 'mutateAnnotation', input: { tabId: 'page', mutation } } } })))
      await mutate('create', { action: 'create', captureId: 'capture', note: 'initial' })
      expect(finish).toHaveLength(1)
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: 'hbs:app-result', requestId: 'create', result: expect.objectContaining({ ok: true }) }), '*')
      expect(a).not.toHaveBeenCalled()
      useWorkbenchStore.setState({ currentSessionId: 'local-note-b' })
      await mutate('reply', { action: 'reply', annotationId: 'local-note', note: 'latest' })
      await act(async () => finish[1](refs('latest')))
      await act(async () => finish[0](refs('initial')))
      expect(a).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'attach', quote: expect.objectContaining({ annotation: { id: 'local-note', note: 'latest' } }) }))
      expect(b).not.toHaveBeenCalled()
      await mutate('update', { action: 'update', annotationId: 'local-note', note: 'pending' })
      await mutate('delete', { action: 'delete', annotationId: 'local-note' })
      await act(async () => finish[2](refs('pending')))
      expect(a).toHaveBeenCalledOnce()
    } finally { releaseA(); releaseB(); useWorkbenchStore.setState({ currentSessionId: previous }) }
  })

  it('keeps a third-party workbench app mounted while delivering activation and new query parameters', async () => {
    const route = '/apps/example/canvas', document = { extensionId: 'example', appId: 'canvas', title: 'Canvas', srcDoc: '', url: 'hbs-extension://fixture/.hbs-app/page' }
    const load = vi.fn().mockResolvedValue({ ok: true, value: document })
    Object.assign(window.workbench, { extensionsReadAppDocument: load, extensionsList: async () => ({ ok: true, value: { extensions: [{
      id: 'example', packageId: 'studio.canvas', enabled: true, contributes: { actions: [], themes: [], settings: [], apps: [{
        id: 'canvas', title: 'Canvas', entry: 'ui/canvas.html', placement: 'workspace', scope: 'workbench', chrome: 'frameless',
      }] },
    }] } }) })
    await act(async () => root.render(<MemoryRouter initialEntries={[route]}><ExtensionRegistryProvider>
      <Link id="away" to="/">Chat</Link><Link id="return" to={route + '?panel=tools'}>Tools</Link><ExtensionWorkspaceHost />
    </ExtensionRegistryProvider></MemoryRouter>))
    const iframe = container.querySelector('iframe')!
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage')
    await act(async () => iframe.dispatchEvent(new Event('load')))
    await act(async () => container.querySelector<HTMLAnchorElement>('#away')!.click())
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: 'hbs:app-context', context: expect.objectContaining({ active: false }) }), '*')
    await act(async () => container.querySelector<HTMLAnchorElement>('#return')!.click())
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel: 'hbs:app-context', context: expect.objectContaining({ active: true, queryParams: { panel: 'tools' } }) }), '*')
    expect(container.querySelector('iframe')).toBe(iframe)
    expect(load).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.extension-app > header')).toBeNull()
  })

  it('keeps a single unbound secretary document alive across chat and IM routes', async () => {
    const route = '/apps/install/secretary'
    const sidebar = { side:'left' as const,width:310,collapsed:true,peek:true,hold:vi.fn(),release:vi.fn() }
    const document: ExtensionAppDocument = { extensionId:'install', appId:'secretary', title:'秘书', bundledSecretary:true, srcDoc:'', url:'hbs-extension://im/.hbs-app/page' }
    const load = vi.fn().mockResolvedValue({ok:true,value:document})
    Object.assign(window.workbench, { extensionsReadAppDocument:load, extensionsList:async()=>({ok:true,value:{extensions:[{
      id:'install',packageId:'hbs.secretary',enabled:true,contributes:{actions:[],themes:[],settings:[],apps:[{
        id:'secretary',title:'秘书',entry:'ui/secretary.html',placement:'workspace',capabilities:{assistantHubV1:'read-write'},
      }]},
    }]}}) })
    await act(async()=>root.render(<MemoryRouter initialEntries={[route]}><ExtensionRegistryProvider>
      <Link id="chat" to="/">Chat</Link><Link id="im" to={route+'?instance=other&thread=web'}>IM</Link><ExtensionWorkspaceHost sidebar={sidebar} />
    </ExtensionRegistryProvider></MemoryRouter>))
    const frame=container.querySelector('iframe')
    expect(frame).not.toBeNull()
    expect(load).toHaveBeenCalledWith(expect.objectContaining({workbenchTarget:{sessionId:null,workspaceId:null}}))
    const post = vi.spyOn(frame!.contentWindow!, 'postMessage')
    await act(async () => frame!.dispatchEvent(new Event('load')))
    expect(post).toHaveBeenCalledWith(expect.objectContaining({channel:'hbs:app-context',context:expect.objectContaining({sidebar:{side:'left',width:310,collapsed:true,peek:true}})}),'*')
    Object.defineProperty(frame,'getClientRects',{value:()=>[{}]})
    for (const action of ['hold','release'] as const) {
      await act(async () => window.dispatchEvent(new MessageEvent('message',{source:frame!.contentWindow,origin:'null',data:{
        channel:'hbs:app',type:'assistant-hub:sidebar',action,requestId:action,
      }})))
      expect(sidebar[action]).toHaveBeenCalledOnce()
    }
    expect(container.querySelector('.extension-app > header')).toBeNull()
    await act(async()=>container.querySelector<HTMLAnchorElement>('#chat')!.click())
    expect(frame?.closest('[aria-hidden=true]')).not.toBeNull()
    await act(async()=>container.querySelector<HTMLAnchorElement>('#im')!.click())
    expect(frame?.closest('[aria-hidden=true]')).toBeNull()
    expect(container.querySelector('iframe')).toBe(frame)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('opens global auxiliary settings only from a visible bundled assistant', async () => {
    const navigate = vi.fn()
    for (const bundledSecretary of [false, true]) {
      await act(async () => root.render(<ExtensionAppFrame key={String(bundledSecretary)} navigate={navigate} document={{extensionId:'secretary',appId:'secretary',title:'秘书',url:'hbs-extension://issued/.hbs-app/page',srcDoc:'',
        bundledSecretary,capabilities:{assistantHubV1:'read-write'}}} />))
      const frame = container.querySelector('iframe')!
      const post = () => act(async () => {window.dispatchEvent(new MessageEvent('message',{origin:'null',source:frame.contentWindow,
        data:{channel:'hbs:app',requestId:'test',type:'assistant-hub:navigate',target:'auxiliary-routing'}}))})
      await post()
      expect(navigate).not.toHaveBeenCalled()
      Object.defineProperty(frame,'getClientRects',{value:()=>[{}]})
      await post()
      if (!bundledSecretary) expect(navigate).not.toHaveBeenCalled()
    }
    expect(navigate).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith('/agent?section=route&tab=auxiliary')
  })

  it('revokes a secretary microphone by acquisition and role, including starts and transcriptions still in flight', async () => {
    const recorder = await import('@/features/voice/wavRecorder')
    const first = { cancel: vi.fn(), stop: vi.fn() }
    let release!: (capture: typeof first) => void
    const second = { cancel: vi.fn(), stop: vi.fn(async () => ({ wavBase64: 'AA==', sampleCount: 1, durationMs: 1 })) }
    const start = vi.spyOn(recorder, 'startWavRecording').mockImplementationOnce(() =>
      new Promise(resolve => { release = resolve })).mockResolvedValue(second)
    let finish!: (value: { ok: true; text: string }) => void
    const transcribe = vi.fn((_request: { transcriptionId: string }) => new Promise(resolve => { finish = resolve }))
    const cancelTranscription = vi.fn()
    Object.assign(window.workbench, {
      extensionsWorkbenchRequest: async ({ request }: { request: { input: { sessionId: string } } }) =>
        ({ ok: true, value: { sessionId: request.input.sessionId, messages: [] } }),
      transcribeSpeech: transcribe,
      cancelTranscription,
    })
    const original = useWorkbenchStore.getState().hydrateSessionIndex
    useWorkbenchStore.setState({ hydrateSessionIndex: vi.fn().mockResolvedValue(undefined) })
    try {
      const frame = await mount({ bundledSecretary: true, capabilities: { assistantHubV1: 'read-write' } })
      Object.defineProperty(frame, 'getClientRects', { value: () => [{}] })
      const reply = vi.spyOn(frame.contentWindow!, 'postMessage')
      const post = (data: Record<string, unknown>) => act(async () => {
        window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow,
          data: { channel: 'hbs:app', requestId: 'speech', ...data } }))
      })
      const select = (sessionId: string) => post({ type: 'assistant-hub:request', request: { method: 'readMessages', input: { sessionId } } })
      const dictate = (sessionId: string, recordingId: string, action: string) => post({ type: 'assistant-hub:dictate', sessionId, recordingId, action })
      await select('chief')
      await dictate('other', 'old', 'start')
      expect(start).not.toHaveBeenCalled()
      await dictate('chief', 'old', 'start')
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      await select('specialist')
      expect(start.mock.calls[0]?.[0]?.signal?.aborted).toBe(true)
      await dictate('specialist', 'new', 'start')
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
      await act(async () => release(first))
      expect(first.cancel).toHaveBeenCalledOnce()
      await dictate('chief', 'old', 'cancel')
      expect(second.cancel).not.toHaveBeenCalled()
      await dictate('specialist', 'new', 'stop')
      expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ secretaryDictation: true, sessionId: 'specialist' }))
      await select('chief')
      expect(cancelTranscription).toHaveBeenCalledExactlyOnceWith(transcribe.mock.calls[0]?.[0].transcriptionId)
      await select('specialist')
      await act(async () => finish({ ok: true, text: 'stale secret' }))
      expect(JSON.stringify(reply.mock.calls)).not.toContain('stale secret')
      await dictate('specialist', 'last', 'start')
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3))
      await dictate('specialist', 'last', 'cancel')
      expect(second.cancel).toHaveBeenCalledOnce()
      await dictate('specialist', 'valid', 'start')
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(4))
      await dictate('specialist', 'valid', 'stop')
      await act(async () => finish({ ok: true, text: 'active result' }))
      expect(JSON.stringify(reply.mock.calls)).toContain('active result')
      expect(cancelTranscription).toHaveBeenCalledOnce()
    } finally {
      start.mockRestore()
      useWorkbenchStore.setState({ hydrateSessionIndex: original })
    }
  })

  it('opens only the engineering target verified for the current assistant thread', async () => {
    const navigate = vi.fn()
    const request = vi.fn(async ({request}: {request: {method:string; input:{target?:string}}}) =>
      request.method === 'readMessages' ? {ok:true,value:{sessionId:'chief',messages:[]}}
      : request.input.target === 'coding' ? {ok:true,value:{sessionId:'coding'}} : {ok:false,error:{message:'不可用'}})
    Object.assign(window.workbench,{extensionsWorkbenchRequest:request})
    const session = useWorkbenchStore.getState()
    const switchSession = vi.fn().mockResolvedValue('activated')
    useWorkbenchStore.setState({switchSession,hydrateSessionIndex:vi.fn().mockResolvedValue(undefined)})
    try {
      await act(async () => root.render(<ExtensionAppFrame navigate={navigate} document={{extensionId:'secretary',appId:'secretary',title:'秘书',url:'hbs-extension://issued/.hbs-app/page',srcDoc:'',
        bundledSecretary:true,capabilities:{assistantHubV1:'read-write'}}} />))
      const frame = container.querySelector('iframe')!
      Object.defineProperty(frame,'getClientRects',{value:()=>[{}]})
      const post = (data:Record<string,unknown>) => act(async () => {window.dispatchEvent(new MessageEvent('message',{origin:'null',source:frame.contentWindow,
        data:{channel:'hbs:app',requestId:'test',...data}}))})
      await post({type:'assistant-hub:request',request:{method:'readMessages',input:{sessionId:'chief'}}})
      await post({type:'assistant-hub:navigate',target:'coding',sessionId:'other'})
      expect(navigate).not.toHaveBeenCalled()
      await post({type:'assistant-hub:navigate',target:'coding',sessionId:'coding'})
      expect(switchSession).toHaveBeenCalledWith('coding',{preserveActiveView:true})
      expect(navigate).toHaveBeenCalledWith('/')
    } finally { useWorkbenchStore.setState({switchSession:session.switchSession,hydrateSessionIndex:session.hydrateSessionIndex}) }
  })

  it('preserves unrelated snapshots and reloads a new generation even when its version is unchanged', async () => {
    const document: ExtensionAppDocument = { extensionId: 'installed-a', appId: 'notes', title: 'Notes', url: 'hbs-extension://issued-token/.hbs-app/page', srcDoc: '<p>Notes</p>' }
    const snapshot: ExtensionsSnapshot = { extensions: [{
      id: 'installed-a', packageId: 'notes', name: 'Notes', version: '1', installedAt: '2026-09-07', enabled: true, source: 'local',
      settings: {}, bundledCapabilities: { skills: false, mcp: false },
      contributes: { apps: [{ id: 'notes', title: 'Notes', entry: 'index.html' }], actions: [], settings: [], themes: [] },
    }] }
    let publish!: (value: ExtensionsSnapshot) => void
    const load = vi.fn().mockResolvedValue({ ok: true, value: document })
    Object.defineProperty(window, 'workbench', { configurable: true, value: {
      extensionsReadAppState: read, extensionsWriteAppState: write, extensionsReadAppDocument: load,
      extensionsList: async () => ({ ok: true, value: snapshot }),
      onExtensionsChanged: (listener: typeof publish) => { publish = listener; return () => {} },
    } })
    await act(async () => root.render(<MemoryRouter initialEntries={['/apps/installed-a/notes']}><ExtensionRegistryProvider><Routes><Route path="/apps/:extensionId/:appId" element={<ExtensionAppView />} /></Routes></ExtensionRegistryProvider></MemoryRouter>))
    const frame = container.querySelector('iframe')
    expect(frame).not.toBeNull()
    await act(async () => publish(JSON.parse(JSON.stringify(snapshot))))
    await act(async () => publish({ extensions: [...snapshot.extensions, { ...snapshot.extensions[0], id: 'unrelated', name: 'Other' }] }))
    expect(container.querySelector('iframe')).toBe(frame)
    expect(load).toHaveBeenCalledTimes(1)
    const close = vi.fn().mockResolvedValue(undefined)
    Object.assign(window.workbench, { extensionsCloseAppDocument: close })
    load.mockResolvedValue({ ok: true, value: { ...document, url: 'hbs-extension://replacement/.hbs-app/page' } })
    await act(async () => publish({ extensions: [{ ...snapshot.extensions[0], generation: 2 }] }))
    expect(close).toHaveBeenCalledWith({ extensionId: document.extensionId, appId: document.appId, documentUrl: document.url })
    expect(load).toHaveBeenCalledTimes(2)
    expect(container.querySelector('iframe')?.src).toBe('hbs-extension://replacement/.hbs-app/page')
  })

  it('forwards shell-customization:get/update bound to the frame identity and relays hbs:shell-customization-changed', async () => {
    let customizationListener: ((event: { extensionId: string; state: unknown }) => void) | undefined
    const readCustomization = vi.fn().mockResolvedValue({
      ok: true,
      value: { css: '', sidebarSide: null, dockSide: null, strippedImports: 0, updatedAt: null },
    })
    const updateCustomization = vi.fn().mockResolvedValue({
      ok: true,
      value: { css: '.chat { gap: 6px; }', sidebarSide: 'right', dockSide: 'bottom', strippedImports: 0, updatedAt: '2026-11-19T00:00:00.000Z' },
    })
    Object.assign(window.workbench, {
      extensionsReadShellCustomization: readCustomization,
      extensionsUpdateShellCustomization: updateCustomization,
      onExtensionsShellCustomizationChanged: (listener: typeof customizationListener) => {
        customizationListener = listener
        return () => { customizationListener = undefined }
      },
    })

    const frame = await mount({ capabilities: { shellCustomizationV1: 'read-write' } })
    const postSpy = vi.spyOn(frame.contentWindow!, 'postMessage')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: frame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'cust-1',
        type: 'shell-customization:update',
        extensionId: 'spoofed-ext',
        patch: { css: '.chat { gap: 6px; }', sidebarSide: 'right', dockSide: 'bottom' },
      },
    })))

    expect(updateCustomization).toHaveBeenCalledExactlyOnceWith({
      extensionId: 'installed-a',
      appId: 'notes',
      documentUrl: 'hbs-extension://issued-token/.hbs-app/page',
      patch: { css: '.chat { gap: 6px; }', sidebarSide: 'right', dockSide: 'bottom' },
    })
    expect(postSpy).toHaveBeenCalledWith({
      channel: 'hbs:app-result',
      requestId: 'cust-1',
      result: {
        ok: true,
        value: { css: '.chat { gap: 6px; }', sidebarSide: 'right', dockSide: 'bottom', strippedImports: 0, updatedAt: '2026-11-19T00:00:00.000Z' },
      },
    }, '*')

    postSpy.mockClear()
    await act(async () => {
      customizationListener?.({ extensionId: 'other-ext', state: { css: 'ignored' } })
      customizationListener?.({
        extensionId: 'installed-a',
        state: { css: '.updated {}', sidebarSide: 'left', dockSide: 'right', strippedImports: 0, updatedAt: '2026-11-19T01:00:00.000Z' },
      })
    })
    expect(postSpy).toHaveBeenCalledExactlyOnceWith({
      channel: 'hbs:shell-customization-changed',
      value: { css: '.updated {}', sidebarSide: 'left', dockSide: 'right', strippedImports: 0, updatedAt: '2026-11-19T01:00:00.000Z' },
    }, '*')
  })

  it('enforces mediaPreviewV1 gating, validates URLs, opens Lightbox and CSV FileDialog, and emits mediaPreviewV1 events', async () => {
    // 1. Ungranted app is rejected
    const ungranted = await mount({ url: 'hbs-extension://ungranted-token/.hbs-app/page', capabilities: {} })
    const ungrantedSpy = vi.spyOn(ungranted.contentWindow!, 'postMessage')
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: ungranted.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-denied',
        type: 'media-preview:open',
        items: [{ id: 'a', name: 'a.png', source: { kind: 'base64', base64: 'AA==', mimeType: 'image/png' } }],
      },
    })))
    expect(ungrantedSpy).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'hbs:app-result',
      requestId: 'mp-denied',
      result: expect.objectContaining({ ok: false }),
    }), '*')

    // 2. Read-only app opens multi-image Lightbox & CSV FileDialog, rejects edit-image / allowAnnotate / untrusted URLs
    const readFrame = await mount({ url: 'hbs-extension://read-token/.hbs-app/page', capabilities: { mediaPreviewV1: 'read' } })
    const readSpy = vi.spyOn(readFrame.contentWindow!, 'postMessage')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: readFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-read-edit',
        type: 'media-preview:edit-image',
        name: 'a.png',
        source: { kind: 'base64', base64: 'AA==', mimeType: 'image/png' },
      },
    })))
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'mp-read-edit',
      result: expect.objectContaining({ ok: false }),
    }), '*')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: readFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-foreign',
        type: 'media-preview:open',
        items: [{ id: 'bad', name: 'bad.png', source: { kind: 'extension-url', url: 'hbs-extension://foreign-token/ui/a.png' } }],
      },
    })))
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'mp-foreign',
      result: expect.objectContaining({ ok: false }),
    }), '*')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: readFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-https',
        type: 'media-preview:open',
        items: [{ id: 'bad2', name: 'bad2.png', source: { kind: 'extension-url', url: 'https://example.com/a.png' } }],
      },
    })))
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'mp-https',
      result: expect.objectContaining({ ok: false }),
    }), '*')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: readFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-csv',
        type: 'media-preview:open',
        items: [{ id: 'csv-1', name: 'metrics.csv', source: { kind: 'base64', base64: btoa('name,score\nalpha,98\nbeta,95\n'), mimeType: 'text/csv' } }],
      },
    })))
    await act(async () => vi.dynamicImportSettled())
    expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'mp-csv',
      result: { ok: true, value: { sessionId: expect.any(String), presentation: 'file-dialog' } },
    }), '*')
    const csvDialog = document.querySelector('dialog.hbs-file-preview-dialog')
    expect(csvDialog?.querySelector('table')?.textContent).toContain('alpha')
    await act(async () => { (csvDialog?.querySelector('[aria-label="关闭"]') as HTMLButtonElement | null)?.click() })

    // 3. Read-write app opens Lightbox with quote/remove/close events and resolves cancelled edit-image on close
    const rwFrame = await mount({ url: 'hbs-extension://rw-token/.hbs-app/page', capabilities: { mediaPreviewV1: 'read-write' } })
    const rwSpy = vi.spyOn(rwFrame.contentWindow!, 'postMessage')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: rwFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-gallery',
        type: 'media-preview:open',
        items: [
          { id: 'img-1', name: 'one.png', allowAnnotate: true, allowQuote: true, allowRemove: true, source: { kind: 'base64', base64: 'AA==', mimeType: 'image/png' } },
          { id: 'img-2', name: 'two.png', allowAnnotate: true, allowRemove: true, source: { kind: 'base64', base64: 'AA==', mimeType: 'image/png' } },
        ],
      },
    })))
    await act(async () => vi.dynamicImportSettled())
    expect(rwSpy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'mp-gallery',
      result: { ok: true, value: { sessionId: expect.any(String), presentation: 'lightbox' } },
    }), '*')
    const lightbox = document.querySelector('dialog.hbs-media-lightbox')
    expect(lightbox?.textContent).toContain('1 / 2')
    await act(async () => { (lightbox?.querySelector('[aria-label="从附件移除"]') as HTMLButtonElement | null)?.click() })
    expect(rwSpy).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'hbs:workbench-changed',
      capability: 'mediaPreviewV1',
      value: expect.objectContaining({ type: 'remove', itemId: 'img-1' }),
    }), '*')
    await act(async () => { (document.querySelector('dialog.hbs-media-lightbox [aria-label="关闭预览"]') as HTMLButtonElement | null)?.click() })
    expect(rwSpy).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'hbs:workbench-changed',
      capability: 'mediaPreviewV1',
      value: expect.objectContaining({ type: 'closed' }),
    }), '*')

    rwSpy.mockClear()
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: rwFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'mp-edit-cancel',
        type: 'media-preview:edit-image',
        id: 'edit-1',
        name: 'draft.png',
        source: { kind: 'base64', base64: 'AA==', mimeType: 'image/png' },
      },
    })))
    await act(async () => vi.dynamicImportSettled())
    const editLightbox = document.querySelector('dialog.hbs-media-lightbox')
    expect(editLightbox).not.toBeNull()
    await act(async () => { (editLightbox?.querySelector('[aria-label="关闭预览"]') as HTMLButtonElement | null)?.click() })
    expect(rwSpy).toHaveBeenCalledWith({
      channel: 'hbs:app-result',
      requestId: 'mp-edit-cancel',
      result: { ok: true, value: { status: 'cancelled' } },
    }, '*')
  })

  it('resolves secretary UI artifacts through assistantHubV1, renders HostGenUiPreviewDialog, and routes draft actions back', async () => {
    const workbenchRequest = vi.fn()
    const navigate = vi.fn()
    const hydrateSpy = vi.spyOn(useWorkbenchStore.getState(), 'hydrateSessionIndex').mockResolvedValue()
    const switchSpy = vi.spyOn(useWorkbenchStore.getState(), 'switchSession').mockResolvedValue('activated')
    Object.defineProperty(window, 'workbench', {
      value: {
        extensionsReadAppState: read,
        extensionsWriteAppState: write,
        extensionsWorkbenchRequest: workbenchRequest,
        genUiOpenDocument: vi.fn().mockResolvedValue({ ok: true, value: { bundleAvailable: false } }),
        genUiReadState: vi.fn().mockResolvedValue({ ok: true, value: { uiState: null, modelSummary: null, updatedAt: null } }),
      },
      configurable: true,
    })

    const digest = 'b'.repeat(64)
    workbenchRequest.mockImplementation(async (params: { capability?: string; request?: { method?: string; input?: Record<string, unknown> } }) => {
      if (params.capability === 'assistantHubV1' && params.request?.method === 'readMessages') {
        return { ok: true, value: { sessionId: 'sec-chief', messages: [], revision: 1, hasEarlier: false, before: null } }
      }
      if (params.capability === 'assistantHubV1' && params.request?.method === 'resolveUiArtifact') {
        return {
          ok: true,
          value: {
            ownerSessionId: 'coding-1',
            ownerMessageId: 'coding-msg-1',
            canJumpToCodingSession: true,
            artifact: {
              artifactId: 'ui-budget-1',
              revision: 2,
              bundleDigest: digest,
              entry: 'index.html',
              title: '季度预算看板',
              summaryText: '总预算 12.8 万，已执行 48%',
              preferredLayout: 'wide',
              bridgeProtocol: 'mcp-apps',
              mcpApp: {
                serverId: 'srv-finance',
                serverName: 'Finance MCP',
                toolName: 'budget_board',
                resourceUri: 'ui://finance/board',
                permissions: ['clipboard-write'],
              },
            },
          },
        }
      }
      if (params.capability === 'assistantHubV1' && params.request?.method === 'resolveHandoff') {
        return { ok: true, value: { sessionId: 'coding-1' } }
      }
      return { ok: true, value: null }
    })

    try {
      // 1. Non-secretary app cannot invoke assistant-hub:ui-artifact
      const thirdPartyFrame = await mount({
        url: 'hbs-extension://third-party-ui/.hbs-app/page',
        bundledSecretary: false,
        capabilities: { assistantHubV1: 'read' },
      })
      const thirdPartySpy = vi.spyOn(thirdPartyFrame.contentWindow!, 'postMessage')
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: thirdPartyFrame.contentWindow,
        data: {
          channel: 'hbs:app',
          requestId: 'ui-denied',
          type: 'assistant-hub:ui-artifact',
          sessionId: 'sec-chief',
          messageId: 'm-ui-1',
          artifactId: 'ui-budget-1',
          revision: 2,
        },
      })))
      expect(thirdPartySpy).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'ui-denied',
        result: expect.objectContaining({ ok: false }),
      }), '*')

      // 2. Bundled secretary opens HostGenUiPreviewDialog via resolveUiArtifact and receives ui-artifact-draft back
      const secretaryDoc: ExtensionAppDocument = {
        extensionId: 'installed-sec',
        appId: 'secretary',
        title: 'Secretary',
        url: 'hbs-extension://secretary-ui-artifact/.hbs-app/page',
        srcDoc: '<p>Secretary</p>',
        bundledSecretary: true,
        capabilities: { assistantHubV1: 'read-write' },
      }
      await act(async () => root.render(<ExtensionAppFrame document={secretaryDoc} navigate={navigate} />))
      const secFrame = container.querySelector('iframe')!
      const secSpy = vi.spyOn(secFrame.contentWindow!, 'postMessage')

      // Establish active IM session in ExtensionAppFrame
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: secFrame.contentWindow,
        data: {
          channel: 'hbs:app',
          requestId: 'read-im',
          type: 'assistant-hub:request',
          request: { method: 'readMessages', input: { sessionId: 'sec-chief' } },
        },
      })))

      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: secFrame.contentWindow,
        data: {
          channel: 'hbs:app',
          requestId: 'open-ui',
          type: 'assistant-hub:ui-artifact',
          sessionId: 'sec-chief',
          messageId: 'm-ui-1',
          artifactId: 'ui-budget-1',
          revision: 2,
        },
      })))
      await act(async () => vi.dynamicImportSettled())

      expect(workbenchRequest).toHaveBeenCalledWith(expect.objectContaining({
        capability: 'assistantHubV1',
        request: {
          method: 'resolveUiArtifact',
          input: {
            sessionId: 'sec-chief',
            historyOf: 'sec-chief',
            messageId: 'm-ui-1',
            artifactId: 'ui-budget-1',
            revision: 2,
          },
        },
      }))
      expect(secSpy).toHaveBeenCalledWith({
        channel: 'hbs:app-result',
        requestId: 'open-ui',
        result: { ok: true, value: { ownerSessionId: 'coding-1', artifactId: 'ui-budget-1', revision: 2 } },
      }, '*')

      const dialog = document.querySelector('.hbs-host-gen-ui-dialog')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).toContain('季度预算看板')
      expect(dialog?.textContent).toContain('v2')
      expect(dialog?.textContent).toContain('Finance MCP')
      expect(dialog?.querySelector('[data-gen-ui-slot="panel"]')).not.toBeNull()
      expect(dialog?.querySelector('[aria-label="打开源会话"]')).not.toBeNull()

      // Clicking "带入草稿" posts ui-artifact-draft back to secretary frame and closes modal
      await act(async () => {
        (dialog?.querySelector('[aria-label="带入草稿"]') as HTMLButtonElement | null)?.click()
      })
      expect(secSpy).toHaveBeenCalledWith({
        channel: 'hbs:workbench-changed',
        capability: 'assistantHubV1',
        value: {
          type: 'ui-artifact-draft',
          sessionId: 'sec-chief',
          messageId: 'm-ui-1',
          artifactId: 'ui-budget-1',
          revision: 2,
          title: '季度预算看板',
          mode: 'attach_quote',
          summaryText: '总预算 12.8 万，已执行 48%',
        },
      }, '*')
      expect(document.querySelector('.hbs-host-gen-ui-dialog')).toBeNull()

      // Reopen and click "打开源会话" to verify resolveHandoff + navigation
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: secFrame.contentWindow,
        data: {
          channel: 'hbs:app',
          requestId: 'open-ui-jump',
          type: 'assistant-hub:ui-artifact',
          sessionId: 'sec-chief',
          messageId: 'm-ui-1',
          artifactId: 'ui-budget-1',
          revision: 2,
        },
      })))
      await act(async () => vi.dynamicImportSettled())
      const reopened = document.querySelector('.hbs-host-gen-ui-dialog')
      await act(async () => {
        (reopened?.querySelector('[aria-label="打开源会话"]') as HTMLButtonElement | null)?.click()
      })
      expect(workbenchRequest).toHaveBeenCalledWith(expect.objectContaining({
        capability: 'assistantHubV1',
        request: { method: 'resolveHandoff', input: { sessionId: 'sec-chief', target: 'coding-1' } },
      }))
      expect(switchSpy).toHaveBeenCalledWith('coding-1', { preserveActiveView: true })
      expect(navigate).toHaveBeenCalledWith('/')
      expect(document.querySelector('.hbs-host-gen-ui-dialog')).toBeNull()
    } finally {
      clearGenUiInstancesForTests()
      hydrateSpy.mockRestore()
      switchSpy.mockRestore()
    }
  })

  it('forwards file-leases and import-file-lease requests, allows fullscreen for media apps, supports streamed media preview, and surfaces cross-contact secretary decisions', async () => {
    const advancedRequest = vi.fn(async () => ({ ok: true as const, value: [] }))
    const workbenchRequest = vi.fn(async (payload: { request?: { method?: string } }) => {
      if (payload.request?.method === 'readMessages') {
        return { ok: true as const, value: { sessionId: 'sec-chief', messages: [] } }
      }
      if (payload.request?.method === 'snapshot') {
        return {
          ok: true as const,
          value: {
            pendingDecisions: [{
              id: 'dec-1',
              sessionId: 'sec-desktop',
              contactSessionId: 'sec-desktop',
              contactName: '本机与系统分身',
              kind: 'approval',
              at: 1000,
            }],
          },
        }
      }
      if (payload.request?.method === 'media') {
        return {
          ok: true as const,
          value: {
            name: 'clip.mp4',
            mimeType: 'video/mp4',
            url: 'hbs-media://preview/11111111-1111-4111-8111-111111111111/clip.mp4',
            posterUrl: 'hbs-media://preview/22222222-2222-4222-8222-222222222222/poster.png',
          },
        }
      }
      return { ok: true as const, value: null }
    })
    Object.assign(window.workbench, {
      extensionsAdvancedRequest: advancedRequest,
      extensionsWorkbenchRequest: workbenchRequest,
      extensionsReadAppState: vi.fn(async () => ({ ok: true as const, value: null })),
      onExtensionsWorkbenchChanged: () => () => {},
    })

    const studioDoc: ExtensionAppDocument = {
      extensionId: 'installed-studio',
      appId: 'example-studio',
      title: 'Example Studio',
      url: 'hbs-extension://example-studio/index.html',
      srcDoc: '<p>Studio</p>',
      capabilities: {
        fileLeasesV1: 'read-write',
        workspaceSlotsV1: 'read-write',
        mediaPreviewV1: 'read',
      },
    }
    await act(async () => root.render(<ExtensionAppFrame document={studioDoc} />))
    const studioFrame = container.querySelector('iframe')!
    expect(studioFrame.allowFullscreen).toBe(true)

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: studioFrame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'lease-list', type: 'file-leases:list' },
    })))
    expect(advancedRequest).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({ type: 'file-leases:list' }),
    }))

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: studioFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'lease-import',
        type: 'workspace-slots:request',
        action: { type: 'import-file-lease', id: 'col-1', leaseId: 'l-1', relativePath: 'media/a.mp4' },
      },
    })))
    expect(advancedRequest).toHaveBeenCalledWith(expect.objectContaining({
      request: expect.objectContaining({
        type: 'workspace-slots:request',
        action: expect.objectContaining({ type: 'import-file-lease', leaseId: 'l-1' }),
      }),
    }))

    const secretaryDoc: ExtensionAppDocument = {
      extensionId: 'installed-sec',
      appId: 'secretary',
      title: 'Secretary',
      url: 'hbs-extension://secretary-stream/secretary.html',
      srcDoc: '<p>Secretary</p>',
      bundledSecretary: true,
      capabilities: { assistantHubV1: 'read-write', mediaPreviewV1: 'read-write' },
    }
    await act(async () => root.render(<ExtensionAppFrame document={secretaryDoc} />))
    const secFrame = container.querySelector('iframe')!
    const secPostSpy = vi.spyOn(secFrame.contentWindow!, 'postMessage')

    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: secFrame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'sec-read', type: 'assistant-hub:request', request: { method: 'readMessages', input: { sessionId: 'sec-chief' } } },
    })))
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: secFrame.contentWindow,
      data: { channel: 'hbs:app', requestId: 'sec-snap', type: 'assistant-hub:request', request: { method: 'snapshot', input: {} } },
    })))

    const crossBanner = container.querySelector('.secretary-decisions__source')
    expect(crossBanner).not.toBeNull()
    expect(crossBanner?.textContent).toContain('来自：本机与系统分身')
    await act(async () => {
      (crossBanner?.querySelector('button') as HTMLButtonElement | null)?.click()
    })
    expect(secPostSpy).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'hbs:app-context',
      context: expect.objectContaining({ thread: 'sec-desktop' }),
    }), '*')

    // Streamed hbs-media:// attachment without storedFile opens media lightbox cleanly
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'null',
      source: secFrame.contentWindow,
      data: {
        channel: 'hbs:app',
        requestId: 'sec-video',
        type: 'assistant-hub:attachment',
        sessionId: 'sec-chief',
        messageId: 'm-vid',
        index: 0,
        name: 'clip.mp4',
      },
    })))
    await act(async () => vi.dynamicImportSettled())
    expect(secPostSpy).toHaveBeenCalledWith({
      channel: 'hbs:app-result',
      requestId: 'sec-video',
      result: { ok: true, value: null },
    }, '*')
  })

  it('delivers prediction expiry only to the owning prediction-only frame', async () => {
    let listener: ((event: { documentUrl: string; capability: string; value: unknown }) => void) | undefined
    Object.assign(window.workbench, {
      onExtensionsWorkbenchChanged: (notify: typeof listener) => {
        listener = notify
        return () => { listener = undefined }
      },
    })
    const doc: ExtensionAppDocument = {
      extensionId: 'story', appId: 'page', title: 'Story', url: 'hbs-extension://story/index.html',
      srcDoc: '<main></main>', capabilities: { predictionV1: 'read' },
    }
    await act(async () => root.render(<ExtensionAppFrame document={doc} />))
    const post = vi.spyOn(container.querySelector('iframe')!.contentWindow!, 'postMessage')
    const event = { capability: 'predictionV1', value: { type: 'expired', receiptId: 'scene' } }
    listener?.({ ...event, documentUrl: 'hbs-extension://other/index.html' })
    expect(post).not.toHaveBeenCalled()
    listener?.({ ...event, documentUrl: doc.url })
    expect(post).toHaveBeenCalledWith({ channel: 'hbs:workbench-changed', ...event }, '*')
  })

  it('forwards connections, action-proposals, automations requests, delivers actionProposalsV1 events, and dispatches open-browser-import', async () => {
    const advancedRequest = vi.fn(async () => ({ ok: true as const, value: { ok: true } }))
    let workbenchListener: ((event: { documentUrl: string; capability: string; value: unknown }) => void) | undefined
    Object.assign(window.workbench, {
      extensionsAdvancedRequest: advancedRequest,
      extensionsReadAppState: vi.fn(async () => ({ ok: true as const, value: null })),
      onExtensionsWorkbenchChanged: (listener: (event: { documentUrl: string; capability: string; value: unknown }) => void) => {
        workbenchListener = listener
        return () => { workbenchListener = undefined }
      },
    })
    const doc: ExtensionAppDocument = {
      extensionId: 'installed-connector',
      appId: 'connector-app',
      title: 'Connector App',
      url: 'hbs-extension://connector-app/index.html',
      srcDoc: '<p>Connector</p>',
      capabilities: {
        connectionsV1: 'read-write',
        actionProposalsV1: 'read-write',
        automationsV1: 'read-write',
        browserV1: 'read',
        workbenchV1: 'self',
      },
    }
    await act(async () => root.render(<ExtensionAppFrame document={doc} />))
    const frame = container.querySelector('iframe')!
    const postSpy = vi.spyOn(frame.contentWindow!, 'postMessage')

    for (const type of ['connections:list', 'action-proposals:list', 'automations:list'] as const) {
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'req-' + type, type },
      })))
      expect(advancedRequest).toHaveBeenCalledWith(expect.objectContaining({
        request: expect.objectContaining({ type }),
      }))
    }

    expect(workbenchListener).toBeTypeOf('function')
    const decision = { type: 'extension-action-resolved', proposalId: 'p-1', decision: 'confirm', payload: {} }
    await act(async () => {
      workbenchListener?.({ documentUrl: doc.url, capability: 'actionProposalsV1', value: decision })
    })
    expect(postSpy).toHaveBeenCalledWith({
      channel: 'hbs:workbench-changed',
      capability: 'actionProposalsV1',
      value: decision,
    }, '*')

    const importSpy = vi.fn()
    const companionSpy = vi.fn()
    window.addEventListener('hbs:browser-import-open', importSpy)
    window.addEventListener('hbs:browser-companion-open', companionSpy)
    try {
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'req-import', type: 'workbench:action', action: { type: 'open-browser-import' } },
      })))
      expect(importSpy).toHaveBeenCalledTimes(1)
      expect(postSpy).toHaveBeenCalledWith({
        channel: 'hbs:app-result',
        requestId: 'req-import',
        result: { ok: true, value: null },
      }, '*')

      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin: 'null',
        source: frame.contentWindow,
        data: { channel: 'hbs:app', requestId: 'req-companion', type: 'workbench:action', action: { type: 'open-browser-companion' } },
      })))
      expect(companionSpy).toHaveBeenCalledTimes(1)
      expect(postSpy).toHaveBeenCalledWith({
        channel: 'hbs:app-result',
        requestId: 'req-companion',
        result: { ok: true, value: null },
      }, '*')
    } finally {
      window.removeEventListener('hbs:browser-import-open', importSpy)
      window.removeEventListener('hbs:browser-companion-open', companionSpy)
    }
  })

  it('awaits extensionsCloseAppDocument while the iframe is still mounted before navigating back to Chat on closeHandshake apps', async () => {
    const document: ExtensionAppDocument = {
      extensionId: 'installed-a',
      appId: 'notes',
      title: 'Notes',
      url: 'hbs-extension://close-handshake/.hbs-app/page',
      srcDoc: '<p>Notes</p>',
      closeHandshake: true,
    }
    const snapshot: ExtensionsSnapshot = {
      extensions: [{
        id: 'installed-a', packageId: 'installed.a', name: 'Notes', version: '1.0.0', generation: 1,
        enabled: true, source: 'local', installedAt: '2026-01-01T00:00:00.000Z',
        settings: {}, bundledCapabilities: { skills: false, mcp: false },
        contributes: { apps: [{ id: 'notes', title: 'Notes', entry: 'index.html' }], actions: [], settings: [], themes: [] },
      }],
    }
    let resolveClose!: () => void
    let iframeMountedDuringClose = false
    const closeSpy = vi.fn(() => {
      iframeMountedDuringClose = container.querySelector('iframe') !== null
      return new Promise<void>((resolve) => { resolveClose = resolve })
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        extensionsReadAppState: read,
        extensionsWriteAppState: write,
        extensionsReadAppDocument: vi.fn().mockResolvedValue({ ok: true, value: document }),
        extensionsCloseAppDocument: closeSpy,
        extensionsList: async () => ({ ok: true, value: snapshot }),
        onExtensionsChanged: () => () => {},
      },
    })
    await act(async () => root.render(
      <MemoryRouter initialEntries={['/apps/installed-a/notes']}>
        <ExtensionRegistryProvider>
          <Routes>
            <Route path="/" element={<div data-testid="chat-home">Chat</div>} />
            <Route path="/apps/:extensionId/:appId" element={<ExtensionAppView />} />
          </Routes>
        </ExtensionRegistryProvider>
      </MemoryRouter>,
    ))
    expect(container.querySelector('iframe')).not.toBeNull()
    const backBtn = container.querySelector('button[aria-label="返回 Chat"]') as HTMLButtonElement
    expect(backBtn).not.toBeNull()

    await act(async () => { backBtn.click() })
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(iframeMountedDuringClose).toBe(true)
    expect(container.querySelector('iframe')).not.toBeNull()

    await act(async () => { resolveClose() })
    expect(container.querySelector('[data-testid="chat-home"]')).not.toBeNull()
  })
})
