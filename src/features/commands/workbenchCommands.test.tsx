// SPDX-License-Identifier: MPL-2.0
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PersonalCommandAsset } from '@shared/commands/personalCommands'
import { WorkbenchUiContext, type WorkbenchUi } from '@/components/ui/workbenchUi'
import { I18nProvider } from '@/i18n/I18nProvider'
import { PersonalCommands } from './PersonalCommands'
import { newPersonalCommand } from './PersonalCommandFields'
import { usePersonalCommands } from './usePersonalCommands'
import { useWorkbenchCommand, useWorkbenchHoldCommand, WorkbenchCommandsProvider } from './workbenchCommands'

const mockState = vi.hoisted(() => ({
  safe: false,
  extensions: [] as Array<{ packageId: string; id: string; enabled: boolean; version: string; installedAt: string }>,
  workflow: vi.fn(),
}))

vi.mock('@/theme/ThemeProvider', () => ({ useThemeOptional: () => ({ customizationSafeMode: mockState.safe }) }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({
  useInstalledExtensions: () => ({ extensions: mockState.extensions }),
}))
vi.mock('@/features/agent/useStageWorkflows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/agent/useStageWorkflows')>()),
  requestStageWorkflow: mockState.workflow,
}))

describe('workbench command shortcuts', () => {
  it('dispatches only to the focused composer, releases holds on blur and yields to IME, editors, duplicate bindings and modal focus', async () => {
    const main = vi.fn()
    const side = vi.fn()
    const press = vi.fn()
    const release = vi.fn()
    function Composer({ handler }: { handler: () => void }) {
      const field = useRef<HTMLTextAreaElement>(null)
      useWorkbenchCommand('composer.predict', handler, true, field)
      useWorkbenchHoldCommand('composer.dictate-hold', {
        owner: () => field.current,
        onPress: press,
        onRelease: release,
      })
      return (
        <div className="hbs-composer">
          <textarea ref={field} />
        </div>
      )
    }
    const rootEl = document.createElement('div')
    document.body.append(rootEl)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = createRoot(rootEl)
    const send = (key: string, init: KeyboardEventInit = {}) =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true, ...init }),
      )
    try {
      const render = async (key: string) => {
        localStorage.setItem('hongbaoshu.frontend.shortcuts.v1', JSON.stringify({ 'composer.dictate-hold': key }))
        await act(async () =>
          root.render(
            <WorkbenchCommandsProvider key={key}>
              <Composer handler={main} />
              <Composer handler={side} />
              <input />
            </WorkbenchCommandsProvider>,
          ),
        )
      }
      await render('Ctrl+Q')
      send('j')
      const fields = rootEl.querySelectorAll('textarea')
      fields[0].focus()
      send('j', { isComposing: true })
      send('j', { repeat: true })
      const modal = document.createElement('dialog')
      modal.open = true
      rootEl.append(modal)
      send('j')
      modal.remove()
      expect(main).not.toHaveBeenCalled()
      send('j')
      send('q')
      send('q', { repeat: true })
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('blur'))
      expect(press).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
      expect(main).toHaveBeenCalledOnce()
      expect(side).not.toHaveBeenCalled()
      fields[1].focus()
      send('j')
      rootEl.querySelector('input')!.focus()
      send('j')
      expect(side).toHaveBeenCalledOnce()
      await render('Ctrl+J')
      rootEl.querySelector('textarea')!.focus()
      send('j')
      expect(press).toHaveBeenCalledOnce()
      expect(main).toHaveBeenCalledOnce()
    } finally {
      await act(async () => root.unmount())
      rootEl.remove()
      localStorage.clear()
      vi.unstubAllGlobals()
    }
  })
})

describe('PersonalCommands form lifecycle', () => {
  let container: HTMLDivElement
  let root: Root
  const confirm = vi.fn().mockResolvedValue(true)
  const button = (name: string) => Array.from(container.querySelectorAll('button')).find(node => node.textContent === name)!
  const click = async (name: string) => act(async () => button(name).click())

  beforeEach(async () => {
    mockState.extensions = []
    confirm.mockClear()
    container = document.createElement('div')
    root = createRoot(container)
    const asset = { ...newPersonalCommand('global'), name: '检查工作' }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      listPersonalCommands: async () => ({ items: [{ asset, revision: 'v1' }], errors: [] }),
    })
    await act(async () => root.render(<I18nProvider>
      <WorkbenchUiContext.Provider value={{ confirm, notify: vi.fn(), tip: vi.fn() }}>
        <PersonalCommands workspacePath={null} sessionId={null} skills={[]} />
      </WorkbenchUiContext.Provider>
    </I18nProvider>))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  })

  it('allocates unused parameter names after a removal without renaming the surviving parameters', async () => {
    await click('编辑')
    await click('添加参数')
    await click('添加参数')
    await click('移除')
    await click('添加参数')
    await click('添加参数')
    const names = Array.from(container.querySelectorAll<HTMLInputElement>('input[aria-label="参数名称"]'), input => input.value)
    expect(names).toEqual(['arg2', 'arg1', 'arg3'])
    await click('本地检查')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toContain('声明有效')
  })

  it('closes only a pristine new form without confirmation and protects edits and copies', async () => {
    await click('新建命令')
    expect(button('保存').disabled).toBe(true)
    await click('关闭')
    expect(confirm).not.toHaveBeenCalled()
    await click('新建命令')
    await click('执行时立即发送')
    expect(button('保存').disabled).toBe(false)
    await click('关闭')
    expect(confirm).toHaveBeenCalledTimes(1)
    await click('复制')
    await click('关闭')
    expect(confirm).toHaveBeenCalledTimes(2)
  })
})

describe('personal command dispatch', () => {
  const body = { draft: 'draft', selection: 'selection', current: () => true }
  const list = vi.fn()
  const skills = vi.fn()
  const extensions = vi.fn()
  const confirm = vi.fn()
  const notify = vi.fn()
  const ui: WorkbenchUi = { confirm, notify, tip: () => ({ enter: vi.fn(), leave: vi.fn() }) }
  const asset: PersonalCommandAsset = {
    id: 'example',
    kind: 'personal-command',
    schemaVersion: 1,
    name: '示例',
    scope: 'workspace',
    source: 'local',
    version: '1',
    input: 'arguments',
    output: 'draft',
    action: { kind: 'template', template: '$ARGUMENTS' },
    enabled: true,
    triggers: ['manual'],
    placements: ['slash'],
    aliases: [],
    parameters: [],
  }
  const snapshot = (patch: Partial<PersonalCommandAsset>, revision = '1') => ({
    items: [{ asset: { ...asset, ...patch }, revision }],
    errors: [],
  })
  const id = 'personal:workspace:example'
  let root: Root
  let api: ReturnType<typeof usePersonalCommands>

  function Fixture({ path }: { path: string }) {
    api = usePersonalCommands({ workspacePath: path, sessionId: 'one' })
    return null
  }
  async function mount(path = 'A') {
    await act(async () =>
      root.render(
        <WorkbenchUiContext.Provider value={ui}>
          <Fixture path={path} />
        </WorkbenchUiContext.Provider>,
      ),
    )
  }

  beforeEach(() => {
    root = createRoot(document.createElement('div'))
    mockState.safe = false
    mockState.extensions = [{ packageId: 'example', id: 'original', enabled: true, version: '1', installedAt: 'yesterday' }]
    vi.resetAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { listPersonalCommands: list, listAssetManifests: skills, extensionsList: extensions })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  })

  it('refuses changed revisions and unmounted or different workspaces even when the same ID is present', async () => {
    list.mockResolvedValue(snapshot({}))
    await mount()
    let release!: (value: ReturnType<typeof snapshot>) => void
    list.mockReturnValueOnce(new Promise<ReturnType<typeof snapshot>>(resolve => { release = resolve }))
    const before = api.run
    const current = before(id, 'first', body)
    await mount('B')
    release(snapshot({}))
    await expect(current).resolves.toEqual({ type: 'cancelled' })
    await expect(before(id, 'old', body)).rejects.toThrow('失效')
    list.mockResolvedValue(snapshot({}, 'new'))
    await act(async () => {
      await expect(api.run(id, 'changed', body)).rejects.toThrow('变更')
    })
    await expect(api.run(id, 'next', body)).resolves.toEqual({ type: 'draft', text: 'next' })
    mockState.safe = true
    await mount('B')
    expect(api.items).toHaveLength(0)
    await expect(api.run(id, 'hidden', body)).rejects.toThrow('失效')
  })

  it('does not submit a slash expansion or a template after the draft changes during approval', async () => {
    list.mockResolvedValue(snapshot({ output: 'submit' }))
    await mount()
    await expect(api.run(id, '／clear', body)).resolves.toEqual({ type: 'draft', text: '／clear' })
    expect(confirm).not.toHaveBeenCalled()
    let current = true
    confirm.mockImplementationOnce(async () => {
      current = false
      return true
    })
    await expect(api.run(id, 'go', { ...body, current: () => current })).resolves.toEqual({ type: 'cancelled' })
    confirm.mockResolvedValueOnce(true)
    await expect(api.run(id, 'accepted', body)).resolves.toEqual({ type: 'submit', text: 'accepted' })
  })

  it('expands an old system Explain binding as a draft and keeps its arguments', async () => {
    list.mockResolvedValue(snapshot({ action: { kind: 'skill', scope: 'system', skillId: 'explain', template: '$ARGUMENTS' } }))
    await mount()
    const result = await api.run(id, '原文', body)
    expect(result).toMatchObject({ type: 'draft', text: expect.stringMatching(/^[^/\n]+\n原文$/u) })
    expect(skills).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('resolves only the declared source and enabled skill ID', async () => {
    list.mockResolvedValue(
      snapshot({ action: { kind: 'skill', scope: 'workspace', skillId: 'grammar', template: '$1' } }),
    )
    const entry = { scope: 'workspace', asset: { kind: 'skill', id: 'grammar', enabled: true } }
    skills.mockResolvedValueOnce({ assets: [entry] })
    skills.mockResolvedValueOnce({
      assets: [
        { ...entry, asset: { ...entry.asset, enabled: false } },
        { ...entry, scope: 'profile' },
      ],
    })
    await mount()
    await expect(api.run(id, '"source text"', body)).resolves.toEqual({
      type: 'skill',
      text: '/skill @workspace/grammar source text',
    })
    await expect(api.run(id, 'text', body)).rejects.toThrow('停用')
  })

  it('rejects a replaced plugin after confirmation', async () => {
    list.mockResolvedValue(
      snapshot({
        input: 'none',
        output: 'owner',
        action: { kind: 'extension', packageId: 'example', actionId: 'translate' },
      }),
    )
    extensions.mockResolvedValue({
      ok: true,
      value: { extensions: [{ enabled: true, version: '1', id: 'different', packageId: 'example' }] },
    })
    confirm.mockResolvedValue(true)
    await mount()
    await expect(api.run(id, '', body)).rejects.toThrow('插件动作')
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(extensions.mock.invocationCallOrder[0])
  })

  it('does not create a parent or redispatch an uncertain workflow action', async () => {
    list.mockResolvedValue(
      snapshot({ input: 'none', output: 'owner', action: { kind: 'workflow', workflowId: 'w', operation: 'rerun' } }),
    )
    mockState.workflow.mockResolvedValueOnce({ ok: true, snapshot: { workflows: [] } })
    await mount()
    await expect(api.run(id, '', body)).rejects.toThrow('父回合')
    expect(confirm).not.toHaveBeenCalled()
    mockState.workflow.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        workflows: [
          {
            id: 'w',
            parentSessionId: 'one',
            parentTurnId: 'real',
            revision: 2,
            status: 'completed',
            definition: { title: 'release', nodes: [] },
          },
        ],
      },
    })
    confirm.mockResolvedValueOnce(true)
    mockState.workflow.mockRejectedValueOnce(new Error('disconnected'))
    await expect(api.run(id, '', body)).rejects.toThrow('尚未确认')
    expect(mockState.workflow).toHaveBeenCalledTimes(3)
    expect(mockState.workflow).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'rerun', expectedRevision: 2, workflowId: 'w', requestId: expect.any(String) }),
    )
  })
})
