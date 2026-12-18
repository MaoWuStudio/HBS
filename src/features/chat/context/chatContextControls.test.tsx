// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsContextPolicySnapshot } from '@hongbaoshu/frontend-api/experimental'
import type { ExtensionsSnapshot } from '@shared/extensions/extensionContracts'
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { initialState, useWorkbenchStore } from '@/store'
import { ConversationContextPolicyControls } from './ConversationContextPolicyControls'
import { useWorkspaceGuideInitializer } from './useWorkspaceGuideInitializer'
import { commitWorkspaceGuide, prepareWorkspaceGuide, WORKSPACE_GUIDE_PATH } from './workspaceGuide'
import type { HandoffEntry, HandoffView } from '@shared/chat/sessionHandoff'
import HandoffDialogHost from './HandoffDialogHost'
import { openHandoffDialog } from './handoffDialog'

const contextPolicyApi = vi.hoisted(() => ({
  read: vi.fn(),
  prepare: vi.fn(),
  update: vi.fn(),
  release: vi.fn(),
  subscribe: vi.fn(),
}))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsFrontendClient: () => ({ capabilities: { contextPolicyV1: contextPolicyApi } }),
}))

describe('workspace guide initialization through existing file owners', () => {
  const folder = 'F:/original-workspace'
  const file = (name: string, content: string, version = 10): WorkspaceFileContent => ({
    path: name, absolutePath: `${folder}/${name}`, content, lastModifiedAt: version,
    kind: 'text', mimeType: 'text/plain', extension: name.split('.').at(-1)!, byteLength: content.length,
    encoding: 'utf-8', encodingConfidence: 'certain', encodingSource: 'utf8', isText: true, isPreviewable: true, readMode: 'full',
  })

  let files: Map<string, WorkspaceFileContent>
  let host: {
    listWorkspaceDirectoryPage: ReturnType<typeof vi.fn>
    readWorkspaceFile: ReturnType<typeof vi.fn>
    createWorkspaceFile: ReturnType<typeof vi.fn>
    writeWorkspaceFile: ReturnType<typeof vi.fn>
  }
  let root: Root | null
  let container: HTMLDivElement
  const openFile = vi.fn()

  function Surface() {
    const initializer = useWorkspaceGuideInitializer({ sessionId: 'session-a', onOpenFile: openFile })
    return <><button onClick={() => { void initializer.openInit() }}>初始化</button>{initializer.initializer}</>
  }

  const render = async () => { root = createRoot(container); await act(async () => root!.render(<Surface />)) }
  const click = async (text: string) => {
    const target = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text)
    expect(target, text).toBeTruthy()
    await act(async () => target!.click())
    await act(async () => vi.dynamicImportSettled())
  }

  beforeEach(() => {
    root = null
    openFile.mockReset()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    files = new Map([
      ['package.json', file('package.json', JSON.stringify({ name: 'actual-project', description: 'Actual package description', packageManager: 'pnpm@10', scripts: { dev: 'vite', 'test:app': 'vitest run', 'custom-job': 'echo test' } }))],
      ['README.md', file('README.md', '# Project')],
    ])
    host = {
      listWorkspaceDirectoryPage: vi.fn(async (_folder, _path, cursor) => cursor ? { nodes: [...files.keys()].map((name) => ({ name, path: name, isFolder: false })), nextCursor: null } : { nodes: [{ name: 'src', path: 'src', isFolder: true }, { name: 'docs', path: 'docs', isFolder: true }], nextCursor: 'next' }),
      readWorkspaceFile: vi.fn(async (_folder, path: string) => { const value = files.get(path); if (!value) throw new Error('Missing file'); return { ...value } }),
      createWorkspaceFile: vi.fn(async (_folder, path: string, content: string) => { if (files.has(path)) throw new Error('Target file already exists'); files.set(path, file(path, content, 11)); return { path, absolutePath: `${folder}/${path}`, kind: 'file', operation: 'create-file' } }),
      writeWorkspaceFile: vi.fn(async (_folder, path: string, content: string, expected: number) => { if (files.get(path)?.lastModifiedAt !== expected) throw new Error('File changed'); const value = file(path, content, expected + 1); files.set(path, value); return value }),
    }
    vi.stubGlobal('workbench', host)
    const workspace = { id: 'workspace-a', name: 'Actual workspace', path: folder, branch: 'main' }
    useWorkbenchStore.setState({
      ...initialState, currentSessionId: 'session-a', currentWorkspace: workspace, workspaces: [workspace],
      sessions: [{ id: 'session-a', title: 'Bound session', createdAt: 1, updatedAt: 1, messageCount: 2, metadata: { preferredWorkspaceId: workspace.id, preferredWorkspacePath: folder, preferredUseWorktree: false, preferredExecEnvironment: 'local' } }],
    })
    container = document.createElement('div'); document.body.append(container)
  })

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('builds a full directory index, commits to captured scope, preserves CRLF custom text, and rejects changed preimages', async () => {
    const prepared = await prepareWorkspaceGuide('session-a')
    expect(prepared.content).toContain('actual-project')
    expect(prepared.content).toContain('test:app')
    expect(prepared.content).toContain('3 个脚本')
    expect(host.listWorkspaceDirectoryPage).toHaveBeenCalledTimes(2)
    expect(host.createWorkspaceFile).not.toHaveBeenCalled()
    useWorkbenchStore.setState({ currentSessionId: 'session-other', currentWorkspace: { id: 'other', name: 'Other', path: 'F:/other', branch: '' } })
    await commitWorkspaceGuide(prepared)
    expect(host.createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(folder, WORKSPACE_GUIDE_PATH, prepared.content, expect.objectContaining({ sessionId: 'session-a', workspaceId: 'workspace-a', workspaceRoot: folder, actor: 'user', source: 'chat' }), 'error')
    useWorkbenchStore.setState({ currentSessionId: 'session-a' })
    expect((await prepareWorkspaceGuide('session-a')).content).toBe(prepared.content)

    const prefix = '# User rules\r\n\r\nKeep all custom content.\r\nInline example: `<!-- hbs:workspace-guide:v1:start -->` remains user text.\r\n'
    const suffix = '\r\n\r\n## Future section\r\n  Exact remaining text\r\n'
    files.set(WORKSPACE_GUIDE_PATH, file(WORKSPACE_GUIDE_PATH, prefix + '<!-- hbs:workspace-guide:v1:start -->\r\nOld generated data\r\n<!-- hbs:workspace-guide:v1:end -->' + suffix))
    const crlfPrepared = await prepareWorkspaceGuide('session-a')
    expect(crlfPrepared.content.startsWith(prefix)).toBe(true)
    expect(crlfPrepared.content.endsWith(suffix)).toBe(true)
    expect(crlfPrepared.diff).toContain('-Old generated data')
    const external = file(WORKSPACE_GUIDE_PATH, 'Another writer changed this file', 10)
    files.set(WORKSPACE_GUIDE_PATH, external)
    await expect(commitWorkspaceGuide(crlfPrepared)).rejects.toThrow('已在磁盘变化')
    expect(files.get(WORKSPACE_GUIDE_PATH)).toEqual(external)
  })

  it('creates missing guides directly and previews existing guide diffs before applying with revision checks', async () => {
    await render(); await click('初始化')
    expect(host.createWorkspaceFile).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-screen-label="编辑浮层"]')).toBeNull()
    expect(openFile).toHaveBeenCalledWith({ workspacePath: folder, relativePath: WORKSPACE_GUIDE_PATH })

    const original = '# My instructions\n\nPreserve this original.\n'
    files.set(WORKSPACE_GUIDE_PATH, file(WORKSPACE_GUIDE_PATH, original, 42))
    await click('初始化')
    expect(document.querySelector('[data-screen-label="编辑浮层"]')).not.toBeNull()
    expect(document.body.textContent).toContain('+++ b/AGENTS.md')
    await click('现有内容')
    expect(document.body.textContent).toContain('Preserve this original.')
    await click('取消')
    expect(host.writeWorkspaceFile).not.toHaveBeenCalled()
    await click('初始化'); await click('应用变更')
    expect(host.writeWorkspaceFile).toHaveBeenCalledWith(folder, WORKSPACE_GUIDE_PATH, expect.stringContaining(original), 42, expect.objectContaining({ sessionId: 'session-a', workspaceRoot: folder }))
    expect(files.get(WORKSPACE_GUIDE_PATH)?.content.startsWith(original)).toBe(true)
    expect(document.querySelector('[data-screen-label="编辑浮层"]')).toBeNull()
  })
})

describe('handoff receipts', () => {
  let root: Root
  let container: HTMLDivElement
  const entry: HandoffEntry = {
    operationId: 'op-1', mode: 'compact', createdAt: 1000, state: 'compacted', model: 'test-model',
    sourceIds: ['earlier', 'first', 'last'], sourceStart: 1, sourceMessageCount: 3, sourceRevision: 12,
    previousCheckpoint: 'prior', originalTurnId: 'turn-2', checkpointId: 'ckpt', attempts: 2,
    before: 982, after: 213, focus: '核对素材',
    versions: [{ version: 2, createdAt: 1200, text: '修订稿' }, { version: 1, createdAt: 1100, text: '初稿' }],
  }
  const inspect = vi.fn<() => Promise<HandoffView>>()
  const click = (label: string) => act(async () => {
    Array.from(container.querySelectorAll('button')).find(button => (button.ariaLabel ?? button.textContent) === label)!.click()
  })
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { sessionHandoff: inspect })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await click('关闭交接')
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    inspect.mockReset()
  })
  async function mount(item: HandoffEntry) {
    inspect.mockResolvedValue({ sessionId: 'chat', entries: [item] })
    openHandoffDialog('chat')
    await act(async () => root.render(<HandoffDialogHost />))
  }
  it('keeps the version, edit and scroll position when viewing a receipt inside the native dialog', async () => {
    await mount(entry)
    expect(container.textContent).toContain('第 2–3 条 · 2 次请求')
    expect(container.textContent).not.toContain('op-1')
    const version = container.querySelector<HTMLSelectElement>('[aria-label="交接版本"]')!
    await act(async () => {
      version.value = '1'
      version.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click('修订')
    const field = container.querySelector('textarea')!
    expect(field.value).toBe('初稿')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '未保存的稿件')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const content = container.querySelector('section')!
    content.scrollTop = 35
    await click('回执')
    const receipt = container.querySelector('[aria-label="来源与回执"]')!
    for (const text of ['first', 'last', '982 → 213', 'ckpt', 'op-1', 'prior', 'turn-2', '核对素材', '交接版本1']) {
      expect(receipt.textContent).toContain(text)
    }
    expect(receipt.textContent).not.toContain('earlier')
    await act(async () => { receipt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('[data-anchored-popup]')).toBeNull()
    expect(document.activeElement?.textContent).toBe('回执')
    expect(content.scrollTop).toBe(35)
    expect(field.value).toBe('未保存的稿件')
    expect(version.value).toBe('1')
    expect(inspect).toHaveBeenCalledTimes(1)
    await click('放弃修改')
  })
  it('shows reuse without inferring successful compression from an unverified checkpoint', async () => {
    await mount({ ...entry, state: 'failed', reason: 'handoff_checkpoint_unverified', reusedFrom: 'reused', attempts: 0 })
    expect(container.textContent).toContain('已复用 · 0 次请求')
    expect(container.textContent).toContain('未能核实压缩结果')
    await click('回执')
    expect(container.textContent).toContain('reused')
    expect(container.textContent).not.toContain('压缩估算')
    await click('关闭')
    expect(container.querySelector('dialog')?.open).toBe(true)
  })
})

describe('conversation context policy controls', () => {
  let root: Root
  let container: HTMLDivElement
  let publish: (value: ExtensionsSnapshot) => void
  let current: HbsContextPolicySnapshot
  let installed: ExtensionsSnapshot['extensions']
  const listeners = new Set<(event: { sessionId: string }) => void>()
  const extension = (id: string) => ({
    id, packageId: id, name: id, enabled: true, version: '1', installedAt: 'now', source: 'local' as const,
    settings: {}, bundledCapabilities: { skills: false, mcp: false },
    contributes: { actions: [], apps: [], settings: [], themes: [], controls: [{ id: 'budget', label: `${id} 预算`, capability: 'contextPolicyV1' as const, placement: 'composer-model-controls' as const }] },
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.values(contextPolicyApi).forEach((mock) => mock.mockReset())
    listeners.clear()
    installed = [extension('one'), extension('two')]
    current = {
      bindingId: null, sessionId: 'A', sessionTitle: 'Conversation A', scope: 'session', revision: 'first',
      inputBudgetTokens: null, effectiveInputBudgetTokens: 128_000, modelCapacityTokens: 128_000,
      modelCapacitySource: 'provider_metadata', modelId: 'model-a', appliesFrom: 'next_turn',
    }
    contextPolicyApi.read.mockImplementation(async () => ({ ok: true, value: current }))
    contextPolicyApi.prepare.mockImplementation(async () => ({ ok: true, value: { ...current, bindingId: 'binding-a' } }))
    contextPolicyApi.update.mockImplementation(async (input) => {
      current = { ...current, revision: 'second', inputBudgetTokens: input.inputBudgetTokens, effectiveInputBudgetTokens: input.inputBudgetTokens ?? 128_000 }
      for (const listener of listeners) listener({ sessionId: 'A' })
      return { ok: true, value: current }
    })
    contextPolicyApi.release.mockResolvedValue(undefined)
    contextPolicyApi.subscribe.mockImplementation((listener) => { listeners.add(listener); return () => listeners.delete(listener) })
    vi.stubGlobal('workbench', {
      extensionsList: async () => ({ ok: true, value: { extensions: installed } }),
      onExtensionsChanged: (listener: typeof publish) => { publish = listener; return () => {} },
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const mountPolicy = (sessionId: string | null = 'A') =>
    act(async () => root.render(<ExtensionRegistryProvider><ConversationContextPolicyControls sessionId={sessionId} modelId="model-a" /></ExtensionRegistryProvider>))
  const clickSelector = (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)!.click())

  it('shares plugin budget controls, keeps recovery controls until reset closes, and toggles with extension state', async () => {
    await mountPolicy()
    expect(container.querySelectorAll('[aria-haspopup="dialog"]')).toHaveLength(2)
    await clickSelector('[aria-label="one 预算"]')
    await clickSelector('.context-policy-dialog input[type="checkbox"]')
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('.context-policy-dialog input[type="number"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '42000')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await clickSelector('.context-policy-apply')
    expect(contextPolicyApi.update).toHaveBeenCalledExactlyOnceWith({ sessionId: 'A', modelId: 'model-a', expectedRevision: 'first', inputBudgetTokens: 42_000 })
    expect(container.textContent).toContain('42,000')
    await act(async () => publish({ extensions: [] }))
    expect(container.querySelector('[aria-label="上下文预算"]')).not.toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(contextPolicyApi.release).toHaveBeenCalledWith({ bindingId: 'binding-a' })

    contextPolicyApi.update.mockClear()
    await clickSelector('[aria-label="上下文预算"]')
    await clickSelector('.context-policy-dialog input[type="checkbox"]')
    await clickSelector('.context-policy-apply')
    expect(contextPolicyApi.update).toHaveBeenCalledExactlyOnceWith({ sessionId: 'A', modelId: 'model-a', expectedRevision: 'second', inputBudgetTokens: null })
    expect(document.querySelector('.context-policy-dialog')).not.toBeNull()
    expect(container.querySelector('.context-policy-control')).not.toBeNull()
    await clickSelector('.context-policy-dialog [aria-label="关闭"]')
    expect(container.querySelector('.context-policy-control')).toBeNull()

    await act(async () => publish({ extensions: [extension('one')] }))
    expect(container.querySelector('[aria-label="one 预算"]')).not.toBeNull()
    await act(async () => publish({ extensions: [{ ...extension('one'), enabled: false }] }))
    expect(container.querySelector('.context-policy-control')).toBeNull()
  })

  it('omits unset default controls and ignores stale reads, switches, late bindings, and failed prepares', async () => {
    installed = []
    await mountPolicy()
    expect(container.querySelector('.context-policy-controls')).toBeNull()
    expect(contextPolicyApi.prepare).not.toHaveBeenCalled()

    contextPolicyApi.read.mockClear()
    await mountPolicy(null)
    expect(container.textContent).toBe('')
    expect(contextPolicyApi.read).not.toHaveBeenCalled()

    const initial = current
    let finishRead!: (value: unknown) => void
    contextPolicyApi.read.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve }))
    await mountPolicy('A')
    await act(async () => {
      current = { ...current, inputBudgetTokens: 12_000, effectiveInputBudgetTokens: 12_000 }
      for (const listener of listeners) listener({ sessionId: 'A' })
    })
    expect(container.querySelector('.context-policy-control small')?.textContent).toBe('12,000')
    await act(async () => finishRead({ ok: true, value: initial }))
    expect(container.querySelector('.context-policy-control small')?.textContent).toBe('12,000')

    await clickSelector('[aria-label="上下文预算"]')
    let finishB!: (value: unknown) => void
    contextPolicyApi.read.mockImplementationOnce(() => new Promise((resolve) => { finishB = resolve }))
    await mountPolicy('B')
    expect(document.querySelector('.context-policy-dialog')).toBeNull()
    expect(container.querySelector('.context-policy-control')).toBeNull()
    await mountPolicy(null)
    await act(async () => finishB({ ok: true, value: { ...current, sessionId: 'B' } }))
    expect(container.querySelector('.context-policy-control')).toBeNull()
    expect(contextPolicyApi.release).toHaveBeenCalledWith({ bindingId: 'binding-a' })

    installed = [extension('one')]
    await act(async () => publish({ extensions: installed }))
    let finishPrepare!: (value: unknown) => void
    contextPolicyApi.prepare.mockImplementationOnce(() => new Promise((resolve) => { finishPrepare = resolve }))
    await mountPolicy('A')
    await clickSelector('[aria-label="one 预算"]')
    await mountPolicy('B')
    await act(async () => finishPrepare({ ok: true, value: { ...current, bindingId: 'late-a' } }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(contextPolicyApi.release).toHaveBeenCalledWith({ bindingId: 'late-a' })
    expect(contextPolicyApi.update).not.toHaveBeenCalled()

    await mountPolicy('A')
    await clickSelector('[aria-label="one 预算"]')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Conversation A')
    await mountPolicy('B')
    contextPolicyApi.prepare.mockResolvedValueOnce({ ok: false, error: { code: 'unsupported', message: 'Unavailable route', retryable: false } })
    await clickSelector('[aria-label="one 预算"]')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Conversation A')
    expect(document.querySelector<HTMLButtonElement>('.context-policy-apply')?.disabled).toBe(true)
  })
})
