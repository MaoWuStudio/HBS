// SPDX-License-Identifier: MPL-2.0
import { createContextPreview, useAgentPageHarness } from './test-support/agent-page-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import type { SubagentProfilesSnapshot } from '@shared/agents/subagentProfiles'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { STAGE_WORKFLOW_TOOL_NAMES } from '@shared/workflows/stageWorkflows'
import { UPDATE_SETTINGS_TOOL_NAME } from '@shared/settings/settingsOperations'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { WebSearchSettingsUpdatePayload } from '@shared/chat/workbenchProtocol'
import { useWorkbenchStore } from '@/store'
import { openAgentTask, openStageWorkflow } from './useAgentTasks'

describe('PrototypeAgentPage — subagents, tools, MCP, and lifecycle hooks', () => {
  const h = useAgentPageHarness()

  function toolFixture() {
    h.apiFixture()
    const entries = ['media_read', 'web_search', 'view_image', 'apply_patch'].map((logicalName) => ({
      logicalName,
      runtime: { installed: true, enabled: true, defaultMounted: true },
      hbsCoreChat: { available: true, reasonCode: null, reason: null },
    }))
    Object.assign(window.workbench, { getRuntimeToolCatalog: vi.fn().mockResolvedValue({ schemaVersion: 1, entries }) })
    const dialog = () => document.querySelector<HTMLElement>('[data-hbs-modal="ed"]')!
    const button = (name: string) =>
      [...dialog().querySelectorAll<HTMLButtonElement>('button')]
        .find((item) => item.textContent?.trim().startsWith(name) || item.getAttribute('aria-label') === name) ?? null
    const open = (name: string) => h.click([...h.container.querySelectorAll('button')].find((item) => item.textContent?.includes(name)) ?? null)
    return { dialog, button, open }
  }

  describe('subagent profiles and batch management', () => {
    it('selects a subagent in place and saves its own configuration without changing the persona', async () => {
      Object.assign(window.workbench, {
        loadAgentProfiles: vi.fn().mockResolvedValue(normalizeAgentProfiles([
          { id: 'master', name: 'Native coordinator', defaultForChat: true, backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6' },
          { id: 'reader', name: 'Native reader', backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', active: false },
          { id: 'old-cli', name: 'Hidden CLI worker', backendType: 'claude_code', model: 'sonnet' },
        ])),
      })
      useWorkbenchStore.setState({ currentSessionId: 'current', sessions: [{ id: 'current', title: 'Current conversation', createdAt: 1, updatedAt: 1, messageCount: 0 }] })
      await h.render('sub')
      for (const label of ['随派遣一起传给它', '工具与 MCP', '上下文压缩', '指令']) {
        expect([...h.container.querySelectorAll('div')].some((element) => element.textContent?.trim() === label)).toBe(false)
      }
      expect(h.container.textContent).toContain('截断上下文')
      expect(h.container.textContent).toContain('Native coordinator')
      expect(h.container.textContent).toContain('跟随当前会话')
      expect(h.container.textContent).not.toContain('grok-4.6')
      expect(h.container.textContent).not.toContain('deepseek-v4-flash')
      expect(h.container.textContent).toContain('已停用')
      expect(h.container.textContent).not.toContain('Hidden CLI worker')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes('Native reader')) ?? null)
      expect(h.mocks.sectionChanged).not.toHaveBeenCalled()
      expect(h.container.textContent).toContain('Native reader')
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
      expect(h.container.querySelector('[aria-label="新建子智能体"]')?.textContent).toBe('')
      expect(h.container.querySelector('[aria-label="管理配置"]')).not.toBeNull()
      expect(h.container.textContent).not.toContain('个可派遣')
      expect(h.container.textContent).not.toContain('查看当前会话任务')
      expect(h.container.textContent).not.toContain('保存配置')
      expect(h.container.textContent).not.toContain('独立会话 · 可追加任务')
      expect(h.container.textContent).not.toContain('主智能体据此选人')
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      const name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '独立审查配置')
      expect(h.mocks.savedSubagents).not.toHaveBeenCalled()
      await act(async () => name.blur())
      expect(h.mocks.savedSubagents).toHaveBeenCalledWith({
        expectedRevision: 0,
        profiles: expect.arrayContaining([expect.objectContaining({ id: 'reader', name: '独立审查配置', personaId: 'reader', enabled: false })]),
      })
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('shows package roles read-only, excludes them from batch writes, and removes them on plugin changes', async () => {
      const local = { id: 'local', personaId: 'custom', name: 'Local editor', description: 'Local', enabled: true }
      const role = { ...local, id: 'plugin:sample.roles:editor', name: 'Package editor', description: 'Package description', extensionAgent: { packageId: 'sample.roles', agentId: 'editor' } }
      const load = vi.fn().mockResolvedValue({ version: 1, revision: 0, profiles: [local, role] })
      Object.assign(window.workbench, { loadSubagentProfiles: load })
      await h.render('sub')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes(role.name))!)
      expect(h.container.textContent).toContain(role.description)
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')).toBeNull()
      expect(h.container.querySelector('[role="switch"][aria-label="启用 Package editor"]')).toBeNull()
      await h.click(h.container.querySelector('[aria-label="管理配置"]'))
      const batch = h.container.querySelector('[aria-label="批量管理子智能体"]')!
      await h.click(batch.querySelector('input[type="checkbox"]'))
      await h.click([...batch.querySelectorAll('button')].find((button) => button.textContent === '停用')!)
      expect(h.mocks.savedSubagents).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 0, profiles: [{ ...local, enabled: false }] })
      load.mockResolvedValue({ version: 1, revision: 2, profiles: [{ ...local, name: 'Updated local editor' }] })
      h.extensions.extensions = [...h.extensions.extensions]
      await h.render('sub')
      expect(h.container.textContent).not.toContain(role.name)
      expect(h.container.textContent).toContain('Updated local editor')
    })

    it('uses the composer channel menu for subagent models and preserves drafts after a failed save', async () => {
      const { models } = h.apiFixture()
      useWorkbenchStore.setState({ availableModels: models.slice(0, 1) })
      await h.render('sub')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '跟随会话模型') ?? null)
      const picker = document.querySelector('[data-configured-model-picker]')!
      expect(picker.textContent).toContain('我的 Google')
      await h.click([...picker.querySelectorAll('button')].find((button) => button.textContent?.includes('我的 Google')) ?? null)
      expect(picker.textContent).toContain('gemini-fast')
      expect(picker.textContent).not.toContain('gemini-pro')
      h.mocks.savedSubagents.mockRejectedValueOnce(new Error('保存失败'))
      await h.click(picker.querySelector('[role="option"]'))
      await h.render('hooks')
      await h.render('sub')
      expect(h.container.textContent).toContain('保存失败')
      expect(h.container.textContent).toContain('有未保存的修改')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '重试保存') ?? null)
      expect(h.mocks.savedSubagents).toHaveBeenLastCalledWith({ expectedRevision: 0, profiles: [expect.objectContaining({ personaId: 'custom', model: { provider: 'google', model: 'gemini-fast' } })] })
      expect(h.container.textContent).not.toContain('有未保存的修改')
      expect(useWorkbenchStore.getState().selectedModel).toBe('gemini-fast')
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it.each<{ capacity: number | undefined; choices: string[] }>([
      { capacity: 828_400, choices: ['500K'] },
      { capacity: 1_900_000, choices: ['500K', '1M'] },
      { capacity: undefined, choices: [] },
    ])('offers capacity-aware child input limits without changing model settings ($capacity)', async ({ capacity, choices }) => {
      const { models } = h.apiFixture()
      useWorkbenchStore.setState({
        availableModels: [{
          ...models[0],
          contextWindow: capacity,
          contextWindowStatus: capacity ? 'known' : 'unknown',
          contextWindowOptions: { defaultTokens: 272_000, maximumTokens: 2_000_000 },
        }],
      })
      Object.assign(window.workbench, {
        loadSubagentProfiles: vi.fn().mockResolvedValue({
          version: 1,
          revision: 0,
          profiles: [{ id: 'limited', name: 'Limited worker', description: '', enabled: true, personaId: 'custom', model: { provider: 'google', model: models[0].modelId } }],
        }),
      })
      const button = (label: string) => [...h.container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === label) ?? null
      await h.render('sub')
      expect(h.container.textContent).not.toContain('跟随常规规则')
      expect(h.container.textContent).not.toContain('派遣摘要尚未接入')
      await h.click(button('跟随模型容量'))
      for (const label of ['500K', '1M']) expect(Boolean(button(label))).toBe(choices.includes(label))
      for (const label of ['32k', '64k', '128k', '200k']) expect(button(label)).toBeNull()
      await h.click(button('自定义'))
      const input = h.container.querySelector<HTMLInputElement>('input[aria-label="输入预算（tokens）"]')!
      for (const invalid of ['', '0', '-1', '1.5', '9007199254740992']) {
        await h.type(input, invalid)
        await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
        expect(h.mocks.savedSubagents).not.toHaveBeenCalled()
        expect(h.container.textContent).toContain('请输入大于 0 的整数')
      }
      await h.type(input, '1500000')
      await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
      expect(h.mocks.savedSubagents).toHaveBeenLastCalledWith({ expectedRevision: 0, profiles: [expect.objectContaining({ inputBudgetTokens: 1_500_000 })] })
      if (capacity) expect(h.container.textContent).toContain(`子会话实际输入上限 ${capacity === 828_400 ? '828.4K' : '1.5M'}`)
      else expect(h.container.textContent).toContain('模型容量未知')
      await h.click(button('1.5M tokens'))
      await h.click(button('跟随模型容量'))
      expect(h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles[0].inputBudgetTokens).toBeUndefined()
      expect(window.workbench.updateConfig).not.toHaveBeenCalled()
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('keeps inherited model capacity unresolved until dispatch and preserves an existing exact budget', async () => {
      const { models } = h.apiFixture()
      useWorkbenchStore.setState({ availableModels: [{ ...models[0], contextWindow: 1_900_000 }] })
      Object.assign(window.workbench, {
        loadSubagentProfiles: vi.fn().mockResolvedValue({
          version: 1,
          revision: 0,
          profiles: [{ id: 'inherited', name: 'Inherited worker', description: '', enabled: true, personaId: 'custom', inputBudgetTokens: 123_456 }],
        }),
      })
      const button = (label: string) => [...h.container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === label) ?? null
      await h.render('sub')
      expect(h.container.textContent).toContain('默认跟随派遣时所用模型')
      await h.click(button('123.46K tokens'))
      expect(button('500K')).toBeNull()
      expect(button('1M')).toBeNull()
      await h.click(button('自定义'))
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="输入预算（tokens）"]')!.value).toBe('123456')
      expect(h.mocks.savedSubagents).not.toHaveBeenCalled()
    })

    it('saves inline role descriptions and cancels blank or escaped names without changing the persona', async () => {
      await h.render('sub')
      const original = h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      let name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '   ')
      await act(async () => name.blur())
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe(original)
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '放弃的名称')
      await act(async () => name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe(original)
      expect(h.mocks.savedSubagents).not.toHaveBeenCalled()
      await h.click(h.container.querySelector('button[aria-label="派遣说明"]'))
      const role = h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="派遣说明"]')!
      await h.edit(role, '负责只读审查\n适用于独立验收')
      await act(async () => role.blur())
      expect(h.mocks.savedSubagents).toHaveBeenLastCalledWith({ expectedRevision: 0, profiles: [expect.objectContaining({ description: '负责只读审查\n适用于独立验收' })] })
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '审查员')
      await act(async () => name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
      expect(document.activeElement).toBe(name)
      expect(h.mocks.savedSubagents).toHaveBeenCalledTimes(1)
      await act(async () => name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(h.mocks.savedSubagents).toHaveBeenLastCalledWith({ expectedRevision: 1, profiles: [expect.objectContaining({ name: '审查员', description: '负责只读审查\n适用于独立验收' })] })
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('creates configurations from the plus button and manages selected profiles in a batch', async () => {
      await h.render('sub')
      const before = [...h.container.querySelectorAll('[role="switch"]')].length
      await h.click(h.container.querySelector('[aria-label="新建子智能体"]'))
      const created = h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles.at(-1)
      expect(created).toMatchObject({ name: '新建子智能体', enabled: true, description: '' })
      expect(h.container.querySelector('button[aria-label="派遣说明"]')?.textContent).toContain('说明适合派遣的任务')
      expect(h.container.textContent).toContain('主智能体据此选择何时使用')
      expect(h.container.querySelectorAll('[role="switch"]')).toHaveLength(before + 1)
      const toggle = h.container.querySelector('[role="switch"][aria-label="启用 新建子智能体"]')!
      expect(toggle.nextElementSibling?.getAttribute('role')).toBe('img')
      await h.click(toggle)
      expect(h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles.find((profile: { id: string }) => profile.id === created.id).enabled).toBe(false)
      await h.click(h.container.querySelector('[aria-label="管理配置"]'))
      const selection = h.container.querySelector<HTMLInputElement>('input[aria-label="选择 新建子智能体"]')!
      await h.click(selection)
      await h.render('hooks')
      await h.render('sub')
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="选择 新建子智能体"]')?.checked).toBe(true)
      const batch = () => h.container.querySelector('[aria-label="批量管理子智能体"]')!
      const action = (label: string) => [...batch().querySelectorAll('button')].find((button) => button.textContent === label)!
      await h.click(action('启用'))
      expect(h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles.find((profile: { id: string }) => profile.id === created.id).enabled).toBe(true)
      await h.click(batch().querySelector('input[type="checkbox"]'))
      await h.click(action('停用'))
      expect(h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles.every((profile: { enabled: boolean }) => !profile.enabled)).toBe(true)
      await h.click(action('删除'))
      let dialog = document.querySelector('[data-screen-label="二次确认"]')!
      expect(dialog.textContent).toContain('已有子会话与人格预设保留')
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(h.container.querySelectorAll('[role="switch"]')).toHaveLength(before + 1)
      await h.click(action('删除'))
      dialog = document.querySelector('[data-screen-label="二次确认"]')!
      await h.click([...dialog.querySelectorAll('button')].find((button) => button.textContent?.trim() === '删除')!)
      expect(h.mocks.savedSubagents.mock.calls.at(-1)![0].profiles).toEqual([])
      expect(h.container.textContent).toContain('暂无子智能体')
      expect(h.container.textContent).not.toContain('随派遣一起传给它')
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('serializes automatic saves and retains edits made while a previous save is pending', async () => {
      await h.render('sub')
      let finish!: (value: SubagentProfilesSnapshot) => void
      h.mocks.savedSubagents.mockImplementationOnce(() => new Promise<SubagentProfilesSnapshot>((resolve) => { finish = resolve }))
      await h.click(h.container.querySelector('[role="switch"]'))
      const submitted = h.mocks.savedSubagents.mock.calls[0][0]
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      const name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '保存期间继续编辑')
      await act(async () => name.blur())
      await h.click(h.container.querySelector('[role="switch"]'))
      expect(h.mocks.savedSubagents).toHaveBeenCalledTimes(1)
      await act(async () => finish({ version: 1, revision: 1, profiles: submitted.profiles }))
      expect(h.mocks.savedSubagents).toHaveBeenCalledTimes(2)
      expect(h.mocks.savedSubagents).toHaveBeenLastCalledWith({ expectedRevision: 1, profiles: [expect.objectContaining({ name: '保存期间继续编辑', enabled: true })] })
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe('保存期间继续编辑')
      expect(h.container.textContent).not.toContain('有未保存的修改')
    })

    it('keeps every profile accessible and includes profiles beyond the visible list in batch management', async () => {
      const profiles = Array.from({ length: 10 }, (_, index) => ({ id: `worker-${index}`, name: `Worker ${index + 1}`, description: `职责 ${index + 1}`, enabled: true, personaId: 'custom' }))
      Object.assign(window.workbench, { loadSubagentProfiles: vi.fn().mockResolvedValue({ version: 1, revision: 0, profiles }) })
      await h.render('sub')
      const list = h.container.querySelector('[role="list"][aria-label="子智能体列表"]')!
      expect(list.querySelectorAll('[role="listitem"]')).toHaveLength(10)
      await h.click([...list.querySelectorAll('button')].find((button) => button.textContent?.includes('Worker 10'))!)
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe('Worker 10')
      expect(h.container.querySelector('button[aria-label="派遣说明"]')!.textContent).toBe('职责 10')
      expect(h.mocks.savedSubagents).not.toHaveBeenCalled()
      await h.click(h.container.querySelector('[aria-label="管理配置"]'))
      const batch = h.container.querySelector('[aria-label="批量管理子智能体"]')!
      await h.click(batch.querySelector('input[type="checkbox"]'))
      await h.click([...batch.querySelectorAll('button')].find((button) => button.textContent === '停用')!)
      expect(h.mocks.savedSubagents).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 0, profiles: profiles.map((profile) => ({ ...profile, enabled: false })) })
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('preserves inline changes on revision conflict and reloads only when requested', async () => {
      await h.render('sub')
      h.mocks.savedSubagents.mockRejectedValueOnce(new Error('subagent_profiles_revision_conflict'))
      await h.click(h.container.querySelector('button[aria-label="子智能体名称"]'))
      const name = h.container.querySelector<HTMLInputElement>('input[aria-label="子智能体名称"]')!
      await h.type(name, '保留的本页草稿')
      await act(async () => name.blur())
      expect(h.container.textContent).toContain('配置已在别处更新')
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe('保留的本页草稿')
      expect(window.workbench.loadSubagentProfiles).toHaveBeenCalledTimes(1)
      await h.renderRaw(null)
      await h.render('sub')
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).toBe('保留的本页草稿')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '放弃修改并重新加载')!)
      expect(window.workbench.loadSubagentProfiles).toHaveBeenCalledTimes(2)
      expect(h.container.querySelector('button[aria-label="子智能体名称"]')!.textContent).not.toBe('保留的本页草稿')
      expect(h.mocks.savedSubagents).toHaveBeenCalledTimes(1)
    })
  })

  describe('tools catalog, tool details, apply_patch, and MCP inspection', () => {
    it('supports tool-specific surface timing without changing persona allocation or offering timing on fixed tools', async () => {
      const { dialog, open, button } = toolFixture()
      const settings = { surfaces: [{ id: 'chat', name: '主对话' }], rules: [] }
      const save = vi.fn().mockResolvedValue(settings)
      Object.assign(window.workbench, { readCapabilitySettings: vi.fn().mockResolvedValue(settings), saveCapabilitySettings: save })
      await h.render('tools')
      await open('media_read')
      const select = dialog().querySelector<HTMLSelectElement>('select[aria-label="主对话 · 何时提供参数"]')!
      expect(select.value).toBe('start')
      expect([...select.options].map(item => item.value)).toEqual(['start', 'lookup'])
      await act(async () => {
        select.value = 'lookup'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await h.click(button('工具定义'))
      await h.click(button('概览'))
      expect(dialog().querySelector<HTMLSelectElement>('.hbs-capabilities select')?.value).toBe('lookup')
        button('保存')?.focus()
      await h.click(button('保存'))
        expect(dialog().contains(document.activeElement)).toBe(true)
      expect(save).toHaveBeenCalledExactlyOnceWith({ kind: 'tool', ids: ['media_read'], rules: [
        { kind: 'tool', id: 'media_read', surface: 'chat', timing: 'lookup' },
      ] })
      await h.click(button('关闭'))
      await open('apply_patch')
      expect(dialog().querySelector('.hbs-surface-choice button')?.textContent).toContain('全部工作面')
      expect(dialog().querySelector('.hbs-capabilities select')).toBeNull()
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('edits MCP scope for the configured service and its aliases without writing tool grants', async () => {
      const settings = { surfaces: [{ id: 'chat', name: '主对话' }], rules: [] }
      const save = vi.fn().mockResolvedValue(settings)
      const configure = vi.fn(async () => ({ status: 'completed', connections: [
        { serverId: 'primary', name: 'Test MCP', enabled: true, tools: [] },
        { serverId: 'alias', name: 'Alias MCP', enabled: true, tools: [], configurationAliasFor: 'primary' },
      ] }))
      Object.assign(window.workbench, { configureService: configure, readCapabilitySettings: vi.fn().mockResolvedValue(settings), saveCapabilitySettings: save })
      await h.render('tools')
      await h.click([...h.container.querySelectorAll('button')].find(button => button.textContent?.startsWith('Test MCP')) ?? null)
      const panel = () => h.container.querySelector('.hbs-capabilities')!
      expect(panel().querySelector('select')).toBeNull()
      await h.click(panel().querySelector('.hbs-surface-choice button'))
      await h.click(document.querySelectorAll('.hbs-scope-popup button')[1])
      await h.click(document.querySelector('.hbs-choice-footer button:last-child'))
      await h.click(panel().querySelector('.hbs-capabilities-actions button:last-child'))
      expect(save).toHaveBeenCalledExactlyOnceWith({ kind: 'mcp', ids: ['primary', 'alias'], rules: [], surfaceIds: ['chat'] })
      expect(configure).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'inspect' }))
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('localizes and searches all tool groups and saves actual persona choices without changing wire names', async () => {
      const names = ['file_read', 'run_command', 'task_output', ...AGENT_TASK_TOOL_NAMES, ...STAGE_WORKFLOW_TOOL_NAMES, UPDATE_SETTINGS_TOOL_NAME, 'run_code', 'read_program_result']
      Object.assign(window.workbench, {
        getRuntimeToolCatalog: vi.fn().mockResolvedValue({
          schemaVersion: 1,
          entries: names.map((logicalName) => ({ logicalName, runtime: { installed: true, enabled: true, defaultMounted: true }, hbsCoreChat: { available: true, reasonCode: null, reason: null } })),
        }),
      })
      await h.render('tools')
      expect(h.container.textContent).not.toContain('已装扩展')
      expect(h.container.textContent).not.toContain('可安装')
      expect(h.container.textContent).toContain('应用与扩展管理')
      expect(h.container.textContent).toContain('派发子任务')
      expect(h.container.textContent).toContain('dispatch_agent_task')
      expect(h.container.textContent).toContain('run_tool_script')
      expect(h.container.textContent).not.toContain('查看工具详情')
      expect(h.container.textContent).not.toContain('查看当前会话任务')
      expect(h.container.querySelectorAll('[role="checkbox"]')).toHaveLength(0)
      expect(h.container.querySelector('[role="switch"][aria-label="查询子任务"]')).toBeNull()
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '全部停用') ?? null)
      const saved = h.mocks.savedProfiles.mock.calls.at(-1)![0][0]
      for (const name of ['file_read', 'run_command', 'task_output', 'spawn_agent', 'start_workflow', 'update_settings', 'run_code']) expect(saved.tools[name]).toBe(false)
      expect(saved.tools.wait_agent).toBeUndefined()
      expect(saved.tools.read_program_result).toBeUndefined()
      expect(saved.tools.exec_command).toBeUndefined()
      await h.click(h.container.querySelector('[role="switch"][aria-label="执行命令"]'))
      expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools.run_command).toBe(true)
      await h.type(h.container.querySelector('input[placeholder="搜索工具"]'), '派发')
      expect(h.container.textContent).toContain('dispatch_agent_task')
      expect(h.container.textContent).not.toContain('file_read')
      await h.type(h.container.querySelector('input[placeholder="搜索工具"]'), 'RUN_TOOL_SCRIPT')
      expect(h.container.textContent).toContain('运行工具编排脚本')
      await h.type(h.container.querySelector('input[placeholder="搜索工具"]'), '')
      await h.changeLocale('en-US')
      expect(h.container.textContent).toContain('Delegate task')
      expect(h.container.textContent).toContain('Run tool script')
      expect(h.container.textContent).toContain('exec_command')
      expect(h.container.textContent).not.toContain('运行工具编排脚本')
    })

    it('opens the OpenAI implementation by protocol name without counting or assigning another tool', async () => {
      const { dialog, button, open } = toolFixture()
      await h.render('tools')
      expect(h.container.querySelectorAll('[role=switch]')).toHaveLength(4)
      await h.type(h.container.querySelector('input[placeholder="搜索工具"]'), ' VIDEO_READ ')
      expect(h.container.querySelectorAll('[role=switch]')).toHaveLength(1)
      expect(h.container.textContent).toContain('关联名称 · video_read')
      const trigger = [...h.container.querySelectorAll('button')].find((item) => item.textContent?.includes('media_read'))!
      trigger.focus()
      await open('media_read')
      expect(dialog().getAttribute('aria-label')).toBe('读取音视频')
      expect(button('渠道与模型')?.getAttribute('aria-selected')).toBe('true')
      expect(button('OpenAI')?.getAttribute('aria-expanded')).toBe('true')
      await h.click(button('允许 OpenAI 音视频读取'))
      const settings = h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools
      expect(settings[mediaReadImplementationKey('openai')]).toBe(false)
      expect(settings.video_read).toBeUndefined()
      expect(settings.media_read).toBeUndefined()
      await h.click(button('允许 实际人格 主动读取'))
      expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools).toMatchObject({ media_read: false, [mediaReadImplementationKey('openai')]: false })
      await h.click(button('概览'))
      expect(dialog().textContent).toContain('已停用 OpenAI 音视频复核')
      await act(async () => { button('概览')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      expect(button('权限与来源')).toBe(document.activeElement)
      await act(async () => { button('权限与来源')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(dialog()).toBeNull()
      expect(document.activeElement).toBe(trigger)
    })

    it('separates unavailable native integrations from unverified custom channels without displaying endpoints', async () => {
      const { button, open, dialog } = toolFixture()
      const models = ['anthropic', 'custom', 'adapter'].map((providerId) => ({
        ...useWorkbenchStore.getState().modelCatalog[0]!, providerId, id: providerId, modelId: `test-${providerId}`,
      }))
      useWorkbenchStore.setState({ modelCatalog: models, availableModels: models })
      const providers = {
        anthropic: { apiKeys: [] },
        custom: { baseUrl: 'https://custom.example/v1', apiKeys: [] },
        adapter: { apiKeys: [], protocolAdapterId: 'ext:adapter' },
      }
      Object.assign(window.workbench, { loadConfig: vi.fn(async () => ({ providers })) })
      await h.render('tools')
      await open('media_read')
      await h.click(button('渠道与模型'))
      await h.click(button('未接入'))
      expect(dialog().textContent).toContain('test-anthropic')
      expect(dialog().textContent).toContain('协议适配器 · ext:adapter')
      expect(dialog().textContent).not.toContain('test-custom')
      await h.click(button('兼容性未验证'))
      expect(dialog().textContent).toContain('test-custom')
      expect(dialog().textContent).not.toContain('test-anthropic')
      expect(dialog().textContent).not.toContain('custom.example')
    })

    it('separates configuration, retained Core definition and the final provider declaration summary', async () => {
      const { dialog, button, open } = toolFixture()
      const core = '{\n  "name": "media_read", "content": "saved definition"\n}'
      const current = '{ "name": "media_read", "content": "configuration" }'
      const read = vi.fn(async () => ({ sourceKind: 'current-tool-definition', revision: 'abc', offset: 0, nextOffset: null, content: core, totalLength: core.length }))
      Object.assign(window.workbench, {
        getAgentContextPreview: vi.fn(async () => createContextPreview({
          tools: [{ name: 'media_read', content: current, estimatedTokens: 12 }],
          deferredTools: [{ name: 'view_image', content: 'image definition', estimatedTokens: 94 }],
        })),
        getRuntimeContextLedger: vi.fn(async () => ({
          session: { id: 'tool-session' },
          tools: {
            requestSnapshot: {
              tools: [{ name: 'media_read', revision: 'abc' }],
              providerDeclaration: { protocol: 'openai-responses', tools: [{ name: 'video_read', type: 'video_read', logicalName: 'media_read' }, { name: 'web_search' }] },
            },
          },
        })),
        readRuntimeContextOriginal: read,
      })
      useWorkbenchStore.setState({ currentSessionId: 'tool-session', sessions: [{ id: 'tool-session', title: 'Original', messageCount: 1, createdAt: 1, updatedAt: 2 }] })
      await h.render('tools')
      await open('media_read')
      expect(read).not.toHaveBeenCalled()
      await h.click(button('工具定义'))
      const source = () => dialog().querySelector('pre')?.textContent
      expect(source()).toBe(current)
      expect(dialog().textContent).toContain('~12 tok')
      expect(read).toHaveBeenCalledWith({ sessionId: 'tool-session', name: 'media_read', kind: 'tool-definition', offset: 0, expectedRevision: 'abc' })
      await h.click(button('会话采样'))
      expect(source()).toBe(core)
      await h.click(button('渠道最终声明'))
      expect(source()).toContain('video_read')
      expect(source()).not.toContain('web_search')
      expect(dialog().querySelector('textarea,[contenteditable=true]')).toBeNull()
      await h.click(button('关闭'))
      await open('view_image')
      expect(button('渠道与模型')).toBeNull()
      await h.click(button('工具定义'))
      expect(dialog().textContent).toContain('配置预览 · 按需')
      expect(source()).toBe('image definition')
      await h.click(button('会话采样'))
      expect(source()).toBeUndefined()
      expect(dialog().textContent).toContain('未直接声明')
    })

    it('keeps tool detail web search changes scoped and restores automatic patch selection', async () => {
      const { dialog, button, open } = toolFixture()
      const settings = { execution: 'auto', providers: [], activeProviderId: 'disabled' }
      const setSettings = vi.fn(async (update: WebSearchSettingsUpdatePayload) => ({ ...settings, ...update }))
      const patchSession = vi.fn(async ({ sessionId, patch }) => ({ sessionId, updatedAt: 2, metadata: patch.set }))
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: setSettings, patchSessionState: patchSession })
      useWorkbenchStore.setState({ currentSessionId: 'web', sessions: [{ id: 'web', title: 'Search', createdAt: 1, updatedAt: 1, messageCount: 1, metadata: { webSearchExecution: 'host' } }] })
      await h.render('tools')
      await open('web_search')
      await h.click(button('渠道与模型'))
      const query = dialog().querySelector<HTMLInputElement>('input[aria-label="搜索渠道或模型"]')!
      await h.type(query, ' GEMINI-Pro ')
      expect(dialog().textContent).toContain('gemini-pro-preview')
      expect(dialog().textContent).not.toContain('gemini-fast')
      await h.type(query, 'no-matching-model')
      expect(dialog().textContent).toContain('无匹配模型')
      await h.click(button('清空输入'))
      expect(document.activeElement).toBe(query)
      expect(dialog().textContent).toContain('gemini-fast')
      expect(setSettings).not.toHaveBeenCalled()
      await h.click(button('设置'))
      const option = (scope: string, choice: string) =>
        [...dialog().querySelectorAll<HTMLButtonElement>(`[role="group"][aria-label="${scope}"] button`)]
          .find((item) => item.textContent?.trim() === choice) ?? null
      await h.click(option('新建默认', '自备搜索'))
      expect(setSettings).toHaveBeenCalledExactlyOnceWith({ execution: 'host' })
      expect(patchSession).not.toHaveBeenCalled()
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
      await h.click(option('Agent 默认', '供应商搜索'))
      expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].webSearchExecution).toBe('provider')
      await h.click(option('当前会话', '关闭搜索'))
      expect(patchSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'web', patch: { set: { webSearchExecution: 'off' } } })
      await h.click(button('渠道与模型'))
      expect(dialog().textContent).toContain('我的 Google')
      await h.click(button('关闭'))
      await open('apply_patch')
      expect(button('设置')).toBeNull()
      await h.changeLocale('en-US')
      expect(dialog().textContent).toContain('Permissions & source')
      expect(dialog().textContent).not.toContain('自动规则')
    })

    it.each([['openai', true], ['google', false]] as const)('restores the apply_patch provider default for %s after a manual override', async (apiProvider, defaultOn) => {
      Object.assign(window.workbench, {
        loadAgentProfiles: vi.fn().mockResolvedValue(normalizeAgentProfiles([{ id: 'custom', name: '实际人格', apiProvider, tools: { file_read: true } }])),
        getRuntimeToolCatalog: vi.fn().mockResolvedValue({ schemaVersion: 1, entries: [{ logicalName: 'apply_patch', runtime: { installed: true, enabled: true }, hbsCoreChat: { available: true } }] }),
      })
      await h.render('tools')
      const button = (label: string) => [...h.container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label) ?? null
      const patchSwitch = () => h.container.querySelector('[role="switch"][aria-label="应用补丁"]')
      const patchInfoButton = () => h.container.querySelector<HTMLButtonElement>('button[aria-label="跟随渠道"]')
      const confirmDialog = () => document.body.querySelector<HTMLElement>('[data-screen-label="二次确认"]')
      expect(patchSwitch()?.getAttribute('aria-checked')).toBe(String(defaultOn))
      expect(patchInfoButton()?.querySelector('svg')).not.toBeNull()
      expect(patchInfoButton()?.getAttribute('data-hbs-tooltip')).toContain('OpenAI')
      expect(patchInfoButton()?.getAttribute('data-hbs-tooltip')).toContain('OpenAI Codex')
      expect(button('恢复自动')).toBeNull()
      await h.click(patchSwitch())
      if (!defaultOn) {
        expect(confirmDialog()).not.toBeNull()
        expect(confirmDialog()?.textContent).toContain('启用应用补丁（apply_patch）？')
        expect(confirmDialog()?.textContent).toContain('Freeform')
        expect(confirmDialog()?.textContent).toContain('file_edit')
        expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
        await h.click(confirmDialog()?.querySelector<HTMLButtonElement>('button[data-confirm-action="cancel"]') ?? null)
        expect(confirmDialog()).toBeNull()
        expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
        expect(patchSwitch()?.getAttribute('aria-checked')).toBe('false')
        await h.click(patchSwitch())
        expect(confirmDialog()).not.toBeNull()
        await h.click(confirmDialog()?.querySelector<HTMLButtonElement>('button[data-confirm-action="confirm"]') ?? null)
        expect(confirmDialog()).toBeNull()
      } else {
        expect(confirmDialog()).toBeNull()
      }
      expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools.apply_patch).toBe(!defaultOn)
      expect(patchInfoButton()).toBeNull()
      await h.click(button('恢复自动'))
      const savedTools = h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools
      expect(savedTools).not.toHaveProperty('apply_patch')
      expect(savedTools.file_read).toBe(true)
      expect(patchSwitch()?.getAttribute('aria-checked')).toBe(String(defaultOn))
      expect(patchInfoButton()?.querySelector('svg')).not.toBeNull()
      expect(button('恢复自动')).toBeNull()
    })

    it.each([
      ['opencode', 'opencode/gpt-5.4:nitro', true],
      ['opencode', 'opencode/claude-opus-5-5', false],
      ['openai', 'claude-opus-5-5', false],
    ] as const)('auto-detects apply_patch by model on %s (%s -> %s)', async (apiProvider, model, defaultOn) => {
      Object.assign(window.workbench, {
        loadAgentProfiles: vi.fn().mockResolvedValue(normalizeAgentProfiles([{ id: 'custom', name: '中转人格', apiProvider, model, tools: { file_read: true } }])),
        getRuntimeToolCatalog: vi.fn().mockResolvedValue({ schemaVersion: 1, entries: [{ logicalName: 'apply_patch', runtime: { installed: true, enabled: true }, hbsCoreChat: { available: true } }] }),
      })
      await h.render('tools')
      const patchSwitch = () => h.container.querySelector('[role="switch"][aria-label="应用补丁"]')
      const confirmDialog = () => document.body.querySelector<HTMLElement>('[data-screen-label="二次确认"]')
      expect(patchSwitch()?.getAttribute('aria-checked')).toBe(String(defaultOn))
      await h.click(patchSwitch())
      if (defaultOn) {
        expect(confirmDialog()).toBeNull()
        expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools.apply_patch).toBe(false)
      } else {
        expect(confirmDialog()).not.toBeNull()
        await h.click(confirmDialog()?.querySelector<HTMLButtonElement>('button[data-confirm-action="confirm"]') ?? null)
        expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools.apply_patch).toBe(true)
      }
    })

    it.each(['tools', 'method'] as const)('opens the current conversation task index from %s after viewing another task', async (section) => {
      useWorkbenchStore.setState({
        currentSessionId: 'current',
        sessions: [
          { id: 'current', title: 'Current conversation', createdAt: 1, updatedAt: 1, messageCount: 0 },
          { id: 'previous', title: 'Previous conversation', createdAt: 1, updatedAt: 1, messageCount: 0 },
        ],
      })
      Object.assign(window.workbench, {
        getRuntimeToolCatalog: vi.fn().mockResolvedValue({
          schemaVersion: 1,
          entries: [...AGENT_TASK_TOOL_NAMES, ...STAGE_WORKFLOW_TOOL_NAMES].map((logicalName) => ({ logicalName, runtime: { installed: true, enabled: true, defaultMounted: true }, hbsCoreChat: { available: true, reasonCode: null, reason: null } })),
        }),
      })
      if (section === 'method') openStageWorkflow('previous', 'previous-workflow')
      else openAgentTask({ id: 'previous-task', rootSessionId: 'previous' })
      await h.render(section)
      if (section === 'method') {
        await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '流程') ?? null)
        expect(h.container.textContent).toContain('流程模板尚未开放')
        expect(h.container.textContent).toContain('已启动的子任务与协作工作流')
      }
      if (section === 'tools') {
        expect(h.container.textContent).not.toContain('查看当前会话任务')
        return
      }
      const previous = h.container.querySelector('[data-task-selection]')!
      expect(previous.getAttribute('data-workflow')).toBe('previous-workflow')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '查看当前会话任务') ?? null)
      const selected = h.container.querySelector('[data-task-selection]')!
      expect(selected.getAttribute('data-session')).toBe('current')
      expect(selected.hasAttribute('data-task')).toBe(false)
      expect(selected.hasAttribute('data-workflow')).toBe(false)
      expect(useWorkbenchStore.getState().currentSessionId).toBe('current')
    })

    it('reports failed MCP discovery without pretending an empty catalog is success', async () => {
      Object.assign(window.workbench, {
        configureService: vi.fn(async (request) => (request.action === 'inspect'
          ? { status: 'completed', verification: { ok: false, errors: ['MCP fixture needs authentication.'] } }
          : { status: 'completed', connections: [{ serverId: 'server', name: 'Unverified server', enabled: true }] })),
      })
      await h.render('tools')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Unverified server')) ?? null)
      expect(h.container.textContent).toContain('连接异常')
      expect(h.container.textContent).toContain('MCP fixture needs authentication.')
      expect(h.container.textContent).not.toContain('发现工具')
      expect(h.container.textContent).not.toContain('试试这个')
      expect(window.workbench.configureService).toHaveBeenCalledWith({ action: 'inspect', serverId: 'server' })
    })

    it('keeps a protocol mismatch on its MCP row and detail, preserves diagnostics, and clears it after a successful retry', async () => {
      const message = 'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25)"},"id":null}'
      let checked = false
      let compatible = false
      const configure = vi.fn(async (request: { action: string }) => {
        if (request.action === 'inspect') checked = true
        return {
          status: 'completed',
          connections: [
            { serverId: 'legacy-service', name: 'Legacy service', enabled: true, transport: 'http', ...(checked && !compatible ? { availability: { state: 'unsupported', reasonCodes: ['unsupported-version'] } } : {}), ...(compatible ? { tools: [] } : {}) },
            { serverId: 'headless', name: 'Browser headless', enabled: true, tools: [{ key: 'click', name: 'browser_click' }] },
          ],
          ...(request.action === 'inspect' && !compatible ? { verification: { ok: false, diagnostic: { kind: 'unsupported-version' }, errors: [message] } } : {}),
        }
      })
      Object.assign(window.workbench, { configureService: configure })
      await h.render('tools')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Legacy service')) ?? null)
      expect(h.container.textContent).toContain('协议版本不兼容')
      expect(h.container.textContent).toContain('此服务不支持 MCP 2026-07-28')
      expect(h.container.textContent).not.toContain(message)
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('协议版本不兼容')) ?? null)
      expect(h.container.textContent).toContain(message)
      await h.click(h.container.querySelector('button.hbs-configuration-49'))
      const legacyRow = [...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Legacy service'))!.closest('.hbs-block')!
      const headlessRow = [...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Browser headless'))!.closest('.hbs-block')!
      expect(legacyRow.textContent).toContain('协议版本不兼容')
      expect(headlessRow.textContent).not.toContain('协议版本不兼容')
      expect(h.container.textContent).not.toContain(message)
      await h.click([...headlessRow.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Browser headless')) ?? null)
      expect(h.container.textContent).not.toContain('协议版本不兼容')
      expect(h.container.textContent).not.toContain(message)
      await h.click(h.container.querySelector('button.hbs-configuration-49'))
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Legacy service')) ?? null)
      await h.changeLocale('en-US')
      expect(h.container.textContent).toContain('Protocol version incompatible')
      compatible = true
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Refresh') ?? null)
      expect(h.container.textContent).not.toContain('Protocol version incompatible')
      expect(h.container.textContent).not.toContain(message)
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('attributes a late MCP inspection failure to its source after navigating to another service', async () => {
      let finish!: (result: unknown) => void
      const configure = vi.fn(async (request: { action: string }) => (request.action === 'inspect'
        ? await new Promise((resolve) => { finish = resolve })
        : { status: 'completed', connections: [{ serverId: 'legacy-service', name: 'Legacy service', enabled: true }, { serverId: 'headless', name: 'Browser headless', enabled: true, tools: [] }] }))
      Object.assign(window.workbench, { configureService: configure })
      await h.render('tools')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Legacy service')) ?? null)
      await h.click(h.container.querySelector('button.hbs-configuration-49'))
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Browser headless')) ?? null)
      await act(async () => finish({ status: 'completed', verification: { ok: false, diagnostic: { kind: 'unsupported-version' }, errors: ['late Legacy service protocol failure'] } }))
      expect(h.container.textContent).not.toContain('late Legacy service protocol failure')
      expect(h.container.textContent).not.toContain('协议版本不兼容')
      await h.click(h.container.querySelector('button.hbs-configuration-49'))
      const legacyRow = [...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Legacy service'))!.closest('.hbs-block')!
      expect(legacyRow.textContent).toContain('协议版本不兼容')
      expect(configure.mock.calls.filter(([request]) => request.action === 'inspect')).toHaveLength(1)
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('loads MCP tools inside a detail page and returns to a stable top-level count without changing individual choices', async () => {
      let observed = false
      const entries = Array.from({ length: 25 }, (_, index) => ({ name: `scan_${index}`, key: `scan-key-${index}` }))
      const configure = vi.fn(async (request) => {
        if (request.action === 'inspect') observed = true
        return { status: 'completed', connections: [{ serverId: 'server', name: 'MCP sample', enabled: true, transport: 'http', url: 'https://example.com/mcp', ...(observed ? { tools: entries } : {}) }] }
      })
      Object.assign(window.workbench, {
        configureService: configure,
        getRuntimeToolCatalog: vi.fn().mockResolvedValue({ schemaVersion: 1, entries: [{ logicalName: 'file_read', runtime: { installed: true, enabled: true }, hbsCoreChat: { available: true } }] }),
      })
      await h.render('tools')
      expect(h.container.textContent).toContain('1 / 2 已启用')
      expect(configure.mock.calls.some(([request]) => request.action === 'inspect')).toBe(false)
      await h.type(h.container.querySelector('input[placeholder="搜索工具"]'), 'MCP sample')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('MCP sample')) ?? null)
      expect(h.container.textContent).toContain('25 / 25 已启用')
      expect(h.container.querySelectorAll('[role="switch"]')).toHaveLength(26)
      expect(h.container.textContent).not.toContain('发现工具')
      expect(h.container.textContent).not.toContain('检查连接并读取工具')
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
      await h.click(h.container.querySelector('button.hbs-configuration-49'))
      expect(h.container.textContent).toContain('1 / 2 已启用')
      expect(h.container.textContent).toContain('25 项工具')
      expect(h.container.textContent).not.toContain('scan_0')
      expect(h.container.querySelector<HTMLInputElement>('input[placeholder="搜索工具"]')!.value).toBe('MCP sample')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('MCP sample')) ?? null)
      expect(configure.mock.calls.filter(([request]) => request.action === 'inspect')).toHaveLength(1)
    })

    it('opens a stopped MCP for inspection without starting its process', async () => {
      const configure = vi.fn().mockResolvedValue({ status: 'completed', connections: [{ serverId: 'stopped', name: 'Stopped MCP', enabled: false }] })
      Object.assign(window.workbench, { configureService: configure })
      await h.render('tools')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Stopped MCP')) ?? null)
      expect(h.container.textContent).toContain('服务已停用')
      expect(configure.mock.calls.every(([request]) => request.action === 'list')).toBe(true)
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
    })

    it('deduplicates a retained headless configuration alias and applies a tool choice to both source identities', async () => {
      Object.assign(window.workbench, {
        configureService: vi.fn().mockResolvedValue({
          status: 'completed',
          connections: [
            { serverId: 'plugin-headless', name: 'Browser headless service', installationId: 'control', enabled: true, tools: [{ name: 'browser_click', key: 'mcp-tool:["plugin-headless","browser_click"]' }] },
            { serverId: 'hbs.browser.headless', name: 'Saved browser configuration', installationId: 'control', configurationAliasFor: 'plugin-headless', enabled: true },
          ],
        }),
        getHeadlessBrowserSetup: vi.fn().mockResolvedValue({
          serverId: 'hbs.browser.headless', pluginId: 'control', installed: true, enabled: true,
          settings: { schemaVersion: 1, browser: 'msedge', retainSession: true },
        }),
      })
      await h.render('tools')
      expect(h.container.textContent).not.toContain('Saved browser configuration')
      expect(h.container.textContent).not.toContain('browser_click')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Browser headless service')) ?? null)
      const toggles = h.container.querySelectorAll('[role="switch"][aria-label="Browser headless service · browser_click"]')
      expect(toggles).toHaveLength(1)
      await h.click(toggles[0])
      expect(h.mocks.savedProfiles.mock.calls.at(-1)![0][0].tools).toMatchObject({
        'mcp-tool:["plugin-headless","browser_click"]': false,
        'mcp-tool:["hbs.browser.headless","browser_click"]': false,
      })
    })
  })

  describe('lifecycle hooks and anchored popovers', () => {
    it('shows only configured lifecycle groups and persists hook enablement', async () => {
      await h.render('hooks')
      expect(h.container.textContent).toContain('工具调用前')
      for (const label of ['会话开始', '回合结束', '提交前', '尚未配置钩子', '来自配置文件与扩展', '钩子到点就跑']) expect(h.container.textContent).not.toContain(label)
      await h.click(h.container.querySelector('[role="switch"]'))
      expect(h.mocks.changedHook).toHaveBeenCalledWith({ id: 'before-read', enabled: false })
      expect(h.container.textContent).toContain('读取前检查')
      expect(h.container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '打开配置文件 ↗') ?? null)
      expect(h.mocks.openConfig).toHaveBeenCalledOnce()
    })

    it('shows active plugin hooks and current trust as read-only alongside local hooks', async () => {
      const plugin: InstalledExtension = {
        id: 'kit-install', packageId: 'kit', name: 'Kit', version: '1', installedAt: '', enabled: true, source: 'local',
        contributes: {
          apps: [], actions: [], settings: [], themes: [],
          hooks: [
            { id: 'report', name: 'Report', type: 'command', event: 'PostToolUse', command: 'echo test' },
            { id: 'note', name: 'Note', type: 'prompt', event: 'SessionStart', prompt: 'Read notes.' },
          ],
        },
        bundledCapabilities: { skills: false, mcp: false },
        settings: {},
        hookTrust: { report: { commandDigest: 'shown', trusted: false } },
      }
      h.extensions.extensions = [plugin]
      await h.render('hooks')
      const report = () => [...h.container.querySelectorAll('.hbs-agent-hook')].find((node) => node.textContent?.includes('Report · Kit'))
      expect(report()?.textContent).toContain('命令未信任')
      expect(report()?.querySelector('button,input')).toBeNull()
      expect(h.container.querySelectorAll('[role="switch"]')).toHaveLength(1)
      h.extensions.extensions = [{ ...plugin, hookTrust: { report: { commandDigest: 'shown', trusted: true } } }]
      await h.render('hooks')
      expect(report()?.textContent).toContain('命令已信任')
      h.extensions.extensions = [{ ...plugin, enabled: false }]
      await h.render('hooks')
      expect(report()).toBeUndefined()
      expect(h.mocks.changedHook).not.toHaveBeenCalled()
    })

    it('keeps an empty hooks page compact and discovers configured groups on rescan', async () => {
      h.hookSnapshot = { ...h.hookSnapshot, hooks: [] }
      await h.render('hooks')
      expect(h.container.textContent).toContain('尚未配置钩子')
      for (const label of ['会话开始', '工具调用前', '回合结束', '提交前', '来自配置文件与扩展', '钩子到点就跑']) expect(h.container.textContent).not.toContain(label)
      expect(h.container.querySelector('[role="switch"]')).toBeNull()
      const openButtons = [...h.container.querySelectorAll('button')].filter((button) => button.textContent === '打开配置文件 ↗')
      expect(openButtons).toHaveLength(1)
      await h.click(openButtons[0])
      expect(h.mocks.openConfig).toHaveBeenCalledOnce()
      h.hookSnapshot = { ...h.hookSnapshot, hooks: [{ id: 'end', name: '结束后记录', event: 'turn-end', command: 'configured command', enabled: false, supported: true }] }
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '⟳ 重新扫描') ?? null)
      expect(h.container.textContent).not.toContain('尚未配置钩子')
      expect(h.container.textContent).toContain('回合结束')
      expect(h.container.textContent).toContain('结束后记录')
      expect(h.container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    })

    it('keeps configured unsupported events visible without enabling them', async () => {
      h.hookSnapshot = { ...h.hookSnapshot, hooks: [{ id: 'future', name: '未来事件', event: 'future-event', command: 'configured command', enabled: true, supported: false }] }
      await h.render('hooks')
      expect(h.container.textContent).toContain('future-event')
      expect(h.container.textContent).toContain('未来事件')
      expect(h.container.textContent).not.toContain('尚未配置钩子')
      expect(h.container.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true)
    })

    it('discloses the actual hook command, source, failure and blocking result inline', async () => {
      h.hookSnapshot.hooks[0] = {
        ...h.hookSnapshot.hooks[0],
        command: 'edited command',
        lastResult: {
          hookId: 'before-read', event: 'before-tool', status: 'failed', startedAt: 1000, completedAt: 1250,
          exitCode: 2, stdout: 'raw output', stderr: 'check failed', command: 'actual executed command', cwd: 'F:/project', blocked: true,
        },
      }
      await h.render('hooks')
      const details = h.container.querySelector<HTMLDetailsElement>('.hbs-agent-hook-details')!
      expect(details.open).toBe(false)
      expect(details.querySelector('summary')?.textContent).toContain('已阻断')
      expect([...details.querySelectorAll('dt')].find((node) => node.textContent === '控制结果')?.nextElementSibling?.textContent).toBe('已阻断')
      expect(details.textContent).toContain('F:/profile/settings.json')
      expect(details.textContent).toContain('actual executed command')
      expect(details.textContent).toContain('edited command')
      expect(details.textContent).toContain('250 ms')
      expect(details.querySelector('[aria-label="stdout"]')?.textContent).toContain('raw output')
      expect(details.querySelector('[aria-label="stderr"]')?.textContent).toContain('check failed')
      expect(h.container.querySelector('[role="alert"]')).toBeNull()
    })

    for (const scenario of ['scope', 'tools', 'skills', 'subagent'] as const) {
      it.each(['outside', 'escape', 'trigger'] as const)(`agent ${scenario} closes by %s`, async (action) => {
        await h.render(scenario === 'scope' || scenario === 'tools' ? 'tools' : scenario === 'skills' ? 'method' : 'sub')
        const buttons = () => Array.from(h.container.querySelectorAll<HTMLButtonElement>('button'))
        const trigger = scenario === 'scope'
          ? h.container.querySelector<HTMLButtonElement>('[aria-label="切换配置作用域"]')
          : scenario === 'tools'
            ? buttons().find((b) => b.textContent?.includes('人格'))
            : scenario === 'skills'
              ? buttons().find((b) => b.textContent?.trim() === '全部入口')
              : buttons().find((b) => b.textContent?.trim() === '跟随当前会话')
        expect(trigger, `missing trigger ${scenario}; buttons=${buttons().map((b) => b.textContent?.trim()).join('|')}`).toBeDefined()
        await h.click(trigger ?? null)
        expect(h.container.querySelector('[data-anchored-popup]'), `must open ${scenario}`).not.toBeNull()
        await act(async () => {
          if (action === 'trigger') trigger!.click()
          else if (action === 'escape') (document.activeElement ?? document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          else for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) document.body.dispatchEvent(new MouseEvent(type, { bubbles: true }))
        })
        expect(h.container.querySelector('[data-anchored-popup]')).toBeNull()
      })
    }
  })
})
