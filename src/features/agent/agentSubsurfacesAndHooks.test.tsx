// SPDX-License-Identifier: MPL-2.0
import { act, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask, AgentTaskChanged, AgentTaskResponse } from '@shared/agents/agentTasks'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import type { WebSearchSettingsDto } from '@shared/chat/workbenchProtocol'
import { mergeModelTuningUpdate, readModelTuning, resolveModelTuning, type ModelTuningUpdate } from '@shared/prompts/modelTuning'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import type { GoogleBillingRequest, GoogleBillingState } from '@shared/providers/googleBilling'
import type { ProviderQuotaReadInput, ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import type { StageWorkflow, StageWorkflowChanged, StageWorkflowResponse } from '@shared/workflows/stageWorkflows'
import { I18nProvider } from '@/i18n/I18nProvider'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { AgentContextPreviewDialog, type AgentContextPreviewEntry } from './AgentContextPreviewDialog'
import { RuntimeInstructionsDialog } from './components/RuntimeInstructionsDialog'
import { exportPromptChoices, importPromptChoices, resetPrompts } from './modelPromptCatalog'
import { GoogleBillingConnection } from './GoogleBillingConnection'
import { ModalityModelPicker, type ModalityPickerChannelOption } from './ModalityModelPicker'
import {
  createTaskSubscriptionHarness,
  expectLatePreviousSessionDiscarded,
  expectSharedSingleSessionRead,
  type TaskSubscriptionHarness,
} from './taskSubscriptionTestHarness.fixture'
import { isKnownAgentTaskSession, requestAgentTask, useAgentTasks } from './useAgentTasks'
import { useProviderQuotas } from './useProviderQuotas'
import { useSettingsWebSearchController } from './useSettingsWebSearchController'
import { useSkillCatalog } from './useSkillCatalog'
import { requestStageWorkflow, useStageWorkflows } from './useStageWorkflows'
import { WebSearchApiKeyField } from './WebSearchApiKeyField'

describe('Agent context preview and runtime instructions dialogs', () => {
  let root: Root
  let container: HTMLDivElement
  const clipboard = vi.fn()
  const entries: AgentContextPreviewEntry[] = [
    { id: 'permissions', title: '权限说明', content: '<permissions>\r\n  原始权限 <script>\r\n</permissions>\r\n', estimatedTokens: 28 },
    { id: 'tool', title: 'file_read', content: `${Array.from({ length: 48 }, (_, index) => `line ${index}`).join('\n')}\n`, estimatedTokens: 240 },
  ]

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    clipboard.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  const dialogButton = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(
    (element) => element.textContent?.trim() === label || element.getAttribute('aria-label') === label,
  )!
  const modelButton = (name: string) => [...dialog().querySelectorAll<HTMLButtonElement>('.hbs-model-prompts-name')].find(
    element => element.textContent?.includes(name),
  )!
  const click = async (element: HTMLElement) => { expect(element).toBeDefined(); await act(async () => element.click()) }
  const key = async (element: HTMLElement, value: string, shiftKey = false) => {
    await act(async () => element.dispatchEvent(new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true })))
  }

  it('switches originals, copies exact source, handles empty/omission/markdown states, and traps keyboard focus', async () => {
    await act(async () => root.render(<AgentContextPreviewDialog kind="runtime" entries={entries} onClose={() => {}} />))
    expect(dialog().getAttribute('aria-label')).toBe('运行时指令')
    expect(dialog().querySelector('script')).toBeNull()
    expect(dialog().querySelector('.hbs-context-preview-source')?.textContent).toBe(entries[0].content)
    await click(dialogButton('复制原文'))
    expect(clipboard).toHaveBeenLastCalledWith(entries[0].content)
    await click([...dialog().querySelectorAll<HTMLButtonElement>('nav button')].find((el) => el.textContent?.startsWith('file_read'))!)
    expect(dialog().textContent).toContain('line 47')
    await click(dialogButton('自动换行'))
    expect(dialogButton('自动换行').getAttribute('aria-pressed')).toBe('false')

    const manage = vi.fn()
    await act(async () => root.render(
      <AgentContextPreviewDialog kind="tools" entries={entries} omissions={['未连接服务的定义尚不可用']} onClose={() => {}} onManageTools={manage} />,
    ))
    await click(dialogButton('管理工具'))
    expect(manage).toHaveBeenCalledOnce()
    expect(dialogButton('预览范围').dataset.hbsTooltip).toBe('未连接服务的定义尚不可用')

    await act(async () => root.render(<AgentContextPreviewDialog kind="skills" entries={[]} onClose={() => {}} />))
    expect(dialog().textContent).toContain('暂无内容')
    expect(dialogButton('复制原文')).toBeUndefined()

    const mdEntries: AgentContextPreviewEntry[] = [{
      id: 'agents', title: '工程约定（AGENTS.md）',
      content: '<workspace_agents_context>\n# 标题示例\n\n- 规则条目 A\n</workspace_agents_context>',
      markdownContent: '# 标题示例\n\n- 规则条目 A', estimatedTokens: 32,
    }]
    await act(async () => root.render(<AgentContextPreviewDialog kind="workspace" entries={mdEntries} onClose={() => {}} />))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(dialogButton('渲染').getAttribute('aria-pressed')).toBe('true')
    expect(dialog().querySelector('.hbs-context-preview-markdown')?.textContent).toContain('标题示例')
    await click(dialogButton('原文'))
    expect(dialog().querySelector('.hbs-context-preview-source')?.textContent).toContain('<workspace_agents_context>')

    function FocusFixture() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>查看原文</button>
          {open && <AgentContextPreviewDialog kind="runtime" entries={entries} onClose={() => setOpen(false)} />}
        </>
      )
    }
    await act(async () => root.render(<FocusFixture />))
    const trigger = container.querySelector<HTMLButtonElement>('button')!
    trigger.focus()
    await click(trigger)
    const close = dialogButton('关闭')
    expect(document.activeElement).toBe(close)
    const last = [...dialog().querySelectorAll<HTMLButtonElement>('button')].at(-1)!
    last.focus()
    await key(last, 'Tab')
    expect(document.activeElement).toBe(close)
    await key(close, 'Tab', true)
    expect(document.activeElement).toBe(last)
    await key(last, 'Escape')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  function setupInstructionDialog(initial: unknown = {}) {
    let settings = readModelTuning(initial)
    const updateModelTuning = vi.fn(async (patch: ModelTuningUpdate) => {
      settings = readModelTuning(mergeModelTuningUpdate(settings.document, patch))
      return settings
    })
    const onChanged = vi.fn()
    const onClose = vi.fn()
    window.localStorage.clear()
    vi.stubGlobal('workbench', {
      getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
      getModelTuning: vi.fn(async () => settings),
      updateModelTuning,
      onAgentConfigurationChanged: () => () => undefined,
    })

    const renderDialog = (mode: 'runtime' | 'model-tuning') => act(async () => {
      root.render(<I18nProvider><PrototypeUiProvider>
        <RuntimeInstructionsDialog key={mode} mode={mode} preview={{
          instructions: [{
            id: 'narration-guidance', blockId: 'narration-guidance', title: '交互指引',
            content: '宿主交互指引正文', estimatedTokens: 120, toggleable: true, enabled: true,
          }],
          model: { id: 'deepseek-chat', provider: 'deepseek', backendType: 'native_agent' },
          modelTuning: { family: 'deepseek', builtinFamilyEnabled: true, matchedRules: [], mode: 'collab', enabled: true, content: '当前系列提示词' },
          stats: { runtimeTokens: 120, modelTuningTokens: 8, personaTokens: 0, skillTokens: 0, toolTokens: 0, totalTokens: 128, complete: true },
        }} onChanged={onChanged} onClose={onClose} />
      </PrototypeUiProvider></I18nProvider>)
    })
    return { renderDialog, updateModelTuning, onChanged, onClose, settings: () => settings }
  }

  it('toggles a host runtime instruction block independently of the global model prompt switch', async () => {
    const { renderDialog, updateModelTuning, onChanged } = setupInstructionDialog()
    await renderDialog('runtime')

    const rtDialog = document.querySelector('[data-runtime-instructions-dialog="true"]')!
    expect(rtDialog.textContent).toContain('宿主交互指引正文')
    expect(rtDialog.textContent).not.toContain('DeepSeek')
    const hostSwitch = rtDialog.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="启用此宿主指令"]')!
    expect(hostSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => { hostSwitch.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(updateModelTuning).toHaveBeenCalledWith({ disabledHostPromptBlockIds: ['narration-guidance'] })
    expect(onChanged).toHaveBeenCalledTimes(1)

    await renderDialog('model-tuning')
    expect(dialog().textContent).not.toContain('宿主交互指引正文')
    expect(dialog().textContent).not.toContain('当前系列提示词')
    expect(dialog().textContent).toContain('Astra 6.3')
    await click(dialogButton('启用模型强化提示词'))
    expect(updateModelTuning).toHaveBeenLastCalledWith({ disabledHostPromptBlockIds: ['narration-guidance', 'model-tuning'] })
    expect(dialogButton('启用模型强化提示词').getAttribute('aria-checked')).toBe('false')
    await click(dialogButton('启用模型强化提示词'))
    expect(updateModelTuning).toHaveBeenLastCalledWith({ disabledHostPromptBlockIds: ['narration-guidance'] })
  })

  it('enables every bundled family and model by default without writing while browsing', async () => {
    const { renderDialog, updateModelTuning } = setupInstructionDialog()
    await renderDialog('model-tuning')
    const families = ['GPT', 'Claude', 'Gemini', 'Grok', 'Qwen', 'GLM']
    expect([...dialog().querySelectorAll('nav button')].map(item => item.getAttribute('aria-label'))).toEqual(families)
    expect(dialogButton('启用模型强化提示词').getAttribute('aria-checked')).toBe('true')
    for (const family of families) {
      await click(dialogButton(family))
      expect(dialogButton(`启用 ${family} 家族的官方提示词`).getAttribute('aria-checked')).toBe('true')
      const switches = [...dialog().querySelectorAll('.hbs-model-prompts-row [role="switch"]')]
      expect(switches.length).toBeGreaterThan(0)
      expect(switches).toHaveLength(dialog().querySelectorAll('.hbs-model-prompts-name').length)
      for (const toggle of switches) expect(toggle.getAttribute('aria-checked')).toBe('true')
    }
    expect(dialogButton('其他')).toBeUndefined()
    expect(dialogButton('Hunyuan')).toBeUndefined()
    expect(dialog().textContent).not.toContain('gpt-unknown')
    await click(dialogButton('Qwen'))
    expect(dialogButton('Qwen').querySelector('.hbs-runtime-dlg-nav-meta')?.textContent).toBe('1')
    expect(dialog().textContent).toContain('1 个型号')
    expect(dialog().querySelectorAll('.hbs-model-prompts-name')).toHaveLength(1)
    expect(dialog().textContent).not.toMatch(/qwen-other|添加提示词/)
    await click(dialog().querySelector<HTMLButtonElement>('.hbs-model-prompts-name')!)
    expect(dialog().querySelector('pre')?.textContent).toContain('invented labels')
    expect(dialog().textContent).toContain('仅主会话')
    await click(dialogButton('Grok'))
    expect(dialog().querySelectorAll('.hbs-model-prompts-name')).toHaveLength(3)
    expect(updateModelTuning).not.toHaveBeenCalled()
  })

  it('hides old DeepSeek and Gemini defaults that no longer provide any instructions', async () => {
    const { renderDialog } = setupInstructionDialog({
      enabledOfficialPromptIds: ['gemini', 'deepseek'],
      rules: ['gemini', 'deepseek'].map(id => ({
        id: 'family:' + id, modelMatchers: [id + '*'], builtinFamilyEnabled: true, officialPrompt: 'enabled',
      })),
    })
    await renderDialog('model-tuning')
    expect(dialogButton('启用 GPT 家族的官方提示词').getAttribute('aria-checked')).toBe('false')
    await click(dialogButton('Gemini'))
    expect(dialogButton('启用 Gemini 家族的官方提示词').getAttribute('aria-checked')).toBe('false')
    await click(dialogButton('更多操作'))
    expect(dialogButton('旧配置')).toBeUndefined()
  })

  it('allows one model in a disabled family and keeps a manual opt-out until it follows the family again', async () => {
    const { renderDialog, settings } = setupInstructionDialog()
    await renderDialog('model-tuning')
    const family = () => dialog().querySelector<HTMLButtonElement>('[role="switch"][aria-label="启用 GPT 家族的官方提示词"]')!
    const modelSwitch = () => dialogButton('启用 Astra 6.2 的官方提示词')
    const content = (model: string) => resolveModelTuning(settings().document, { model }).content
    expect(family().getAttribute('aria-checked')).toBe('true')
    expect(modelSwitch().getAttribute('aria-checked')).toBe('true')
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
    expect(content('gpt-6.3-astra')).not.toBe('')
    await click(family())
    expect(family().getAttribute('aria-checked')).toBe('false')
    expect(modelSwitch().getAttribute('aria-checked')).toBe('false')
    expect(content('gpt-6.2-astra')).toBe('')
    expect(content('gpt-6.3-astra')).toBe('')
    expect(content('claude-opus-5-6')).toContain('calculation')
    await click(modelSwitch())
    expect(family().getAttribute('aria-checked')).toBe('false')
    expect(modelSwitch().getAttribute('aria-checked')).toBe('true')
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
    expect(content('gpt-6.3-astra')).toBe('')
    await click(modelButton('Astra 6.2'))
    await click(dialogButton('跟随家族'))
    expect(content('gpt-6.2-astra')).toBe('')
    await click(family())
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
    await click(modelSwitch())
    await click(family())
    await click(family())
    expect(content('gpt-6.2-astra')).toBe('')
    expect(content('gpt-6.3-astra')).not.toBe('')
    await click(dialogButton('跟随家族'))
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
  })

  it('keeps reset and transfer actions in a dismissible menu inside the prompt dialog', async () => {
    const { renderDialog, onClose } = setupInstructionDialog()
    await renderDialog('model-tuning')
    const trigger = dialog().querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    const menu = () => dialog().querySelector<HTMLElement>('[role="menu"]')
    expect(menu()).toBeNull()
    await click(trigger)
    const actions = [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(dialogButton('旧配置')).toBeUndefined()
    expect(actions.map(item => item.textContent)).toEqual(expect.arrayContaining([
      '恢复此型号默认设置', '恢复此家族默认设置', '恢复全部默认设置',
      '导入提示词设置', '导出提示词设置', '导出完整配置',
    ]))
    expect(dialogButton('恢复此型号默认设置').disabled).toBe(true)
    expect(menu()!.contains(document.activeElement)).toBe(true)
    await key(document.activeElement as HTMLElement, 'Escape')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    await click(trigger)
    await act(async () => { dialog().dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(menu()).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('resets only the expanded model after confirmation', async () => {
    const { renderDialog, settings } = setupInstructionDialog()
    await renderDialog('model-tuning')
    await click(dialogButton('启用 Astra 6.2 的官方提示词'))
    await click(dialogButton('启用 Astra 6.3 的官方提示词'))
    await click(modelButton('Astra 6.2'))
    await click(dialogButton('更多操作'))
    const reset = dialogButton('恢复此型号默认设置')
    expect(reset.disabled).toBe(false)
    await click(reset)
    const confirm = document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!
    expect(confirm.textContent).toBe('恢复')
    expect(resolveModelTuning(settings().document, { model: 'gpt-6.2-astra' }).content).toBe('')
    await click(confirm)
    expect(resolveModelTuning(settings().document, { model: 'gpt-6.2-astra' }).content).toContain('neutral follow-up')
    expect(resolveModelTuning(settings().document, { model: 'gpt-6.3-astra' }).content).toBe('')
  })

  it('resets one family or all families to enabled even after an explicit empty legacy list', async () => {
    const { renderDialog, settings } = setupInstructionDialog({ enabledOfficialPromptIds: [] })
    await renderDialog('model-tuning')
    const reset = async (label: string) => {
      await click(dialogButton('更多操作'))
      await click(dialogButton(label))
      await click(document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!)
    }
    const content = (model: string) => resolveModelTuning(settings().document, { model }).content
    expect(dialogButton('启用 GPT 家族的官方提示词').getAttribute('aria-checked')).toBe('false')
    expect(content('gpt-6.2-astra')).toBe('')
    expect(content('claude-opus-5-6')).toBe('')
    await reset('恢复此家族默认设置')
    expect(dialogButton('启用 GPT 家族的官方提示词').getAttribute('aria-checked')).toBe('true')
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
    expect(content('claude-opus-5-6')).toBe('')
    await click(dialogButton('启用 Astra 6.2 的官方提示词'))
    expect(content('gpt-6.2-astra')).toBe('')
    await reset('恢复全部默认设置')
    expect(content('gpt-6.2-astra')).toContain('neutral follow-up')
    expect(content('claude-opus-5-6')).toContain('calculation')
    await click(dialogButton('Claude'))
    expect(dialogButton('启用 Claude 家族的官方提示词').getAttribute('aria-checked')).toBe('true')
  })

  it('shows both Gemini conditions and counts the exact selected text, even without a scene tag', async () => {
    const { renderDialog, settings } = setupInstructionDialog()
    await renderDialog('model-tuning')
    await click(dialogButton('Gemini'))
    const model = 'gemini-helium'
    const row = () => modelButton(model).parentElement!
    const content = () => resolveModelTuning(settings().document, { model }).content
    await click(modelButton(model))
    const parts = [...dialog().querySelectorAll('pre')].map(pre => pre.textContent)
    expect(parts).toHaveLength(2)
    expect(parts.join('\n\n')).toBe(content())
    expect(parts[0]).toContain('When planning interdependent steps')
    expect(parts[1]).toContain('When troubleshooting')
    expect(dialog().textContent).not.toMatch(/仅复杂规划|仅排障|标签|按场景约/u)
    expect(dialog().textContent).toContain('模型根据任务判断何时使用')
    expect(row().textContent).toContain(`~${estimateUtf8Tokens(content())} tok`)
    await click(dialogButton('启用 Gemini Helium 的操作顺序'))
    expect(content()).toBe(parts[1])
    expect(row().textContent).toContain(`排障 · ~${estimateUtf8Tokens(content())} tok`)
    await click(dialogButton('启用 Gemini Helium 的修正假设'))
    expect(content()).toBe('')
    expect(row().textContent).toContain('~0 tok')
  })

  it('only varies the GLM 5.3 Flash estimate for the section requiring browser control', async () => {
    const { renderDialog, settings } = setupInstructionDialog()
    await renderDialog('model-tuning')
    await click(dialogButton('GLM'))
    const model = 'glm-5.3-flash'
    const count = (browserAvailable: boolean) => estimateUtf8Tokens(
      resolveModelTuning(settings().document, { model }, 'collab', { browserAvailable }).content,
    )
    const row = () => modelButton(model).parentElement!
    expect(count(false)).toBeGreaterThan(0)
    expect(count(true)).toBeGreaterThan(count(false))
    expect(row().textContent).toContain(`~${count(false)}–${count(true)} tok`)
    const hint = () => row().querySelector('.hbs-runtime-dlg-toolbar-sub')?.getAttribute('data-hbs-tooltip')
    expect(hint()).toBe('对照参考图 · 仅在浏览器控制工具可用时发送。')
    await click(modelButton(model))
    expect(dialog().textContent).toContain('用户提供参考图并要求还原界面时')
    await click(dialogButton('启用 GLM-5.3 Flash 的对照参考图'))
    expect(row().textContent).toContain(`~${count(false)} tok`)
    expect(hint()).not.toContain('浏览器')
    expect(count(true)).toBe(count(false))
  })

  it('shows the three Claude API originals with their own switches, scopes and source links', async () => {
    const { renderDialog, settings } = setupInstructionDialog()
    await renderDialog('model-tuning')
    await click(dialogButton('Claude'))
    const rows = [...dialog().querySelectorAll<HTMLElement>('.hbs-model-prompts-row')]
    expect(rows).toHaveLength(3)
    expect(dialog().textContent).not.toMatch(/claude-fable|claude-opus-5-5|Color & Theme|通用约 0 tok/)
    const [opus, sonnet, haiku] = rows
    expect(opus!.textContent).toContain('Claude Opus 5.6')
    expect(sonnet!.textContent).toContain('网页调研')
    expect(haiku!.textContent).toContain('编程')
    await click(sonnet!.querySelector<HTMLButtonElement>('.hbs-model-prompts-name')!)
    expect(dialog().querySelector('pre')?.textContent).toContain('each part of the question')
    expect(dialog().querySelector('a')?.href).toContain('prompting-claude-sonnet-5-6#limit-long-web-research')
    expect(dialog().textContent).toContain('HBS 在原文前加上适用条件')
    const toggle = dialogButton('启用 Claude Sonnet 5.6 的官方提示词')
    const research = () => resolveModelTuning(settings().document, { model: 'claude-sonnet-5-6' })
    expect(research().content).toContain('each part of the question')
    expect(dialog().querySelector('pre')?.textContent).toBe(research().content)
    expect(sonnet!.textContent).toContain(`~${estimateUtf8Tokens(research().content)} tok`)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await click(toggle)
    expect(research().content).toBe('')
    expect(dialogButton('启用 Claude Opus 5.6 的官方提示词').getAttribute('aria-checked')).toBe('true')
    await click(toggle)
    expect(research().content).toContain('each part of the question')
  })

  it('isolates family and full resets, and transfers switches without copying private tuning data', () => {
    const model = 'gpt-6.2-astra'
    const old = { future: 8, enabledOfficialPromptIds: ['claude', 'future'],
      disabledHostPromptBlockIds: ['narration-guidance', 'model-tuning'],
      rules: [{ id: 'legacy', modelMatchers: [model], customInstructions: 'Private user text', samplingParameters: { topP: 0.1 },
        officialPrompt: 'enabled', disabledGptSectionIds: ['feedback', 'future-id'], futureFlag: true }] }
    const settings = readModelTuning(old)
    const backup = exportPromptChoices(settings)
    expect(JSON.stringify(backup)).not.toMatch(/Private user text|topP|narration-guidance|futureFlag/)
    expect(backup.families).toEqual({ gpt: false, claude: true, gemini: false, grok: false, qwen: false, glm: false })
    expect(backup.models[model]).toMatchObject({ enabled: true, disabledSectionIds: ['feedback', 'future-id'] })
    const family = mergeModelTuningUpdate(old, resetPrompts(settings, 'gpt'))
    expect(family.disabledHostPromptBlockIds).toEqual(old.disabledHostPromptBlockIds)
    expect(resolveModelTuning(family, { model }).content).toContain('Private user text')
    expect(resolveModelTuning(family, { model }).content).toContain('neutral follow-up')
    expect(resolveModelTuning(family, { model: 'claude-opus-5-6' }).content).toContain('calculation')
    expect(exportPromptChoices(readModelTuning(family)).families).toEqual({ ...backup.families, gpt: true })
    const all = mergeModelTuningUpdate(family, resetPrompts(readModelTuning(family)))
    expect(all).toMatchObject({ future: 8, rules: old.rules, disabledHostPromptBlockIds: ['narration-guidance'] })
    expect(readModelTuning(all).officialPromptPreferences?.models[model]?.disabledSectionIds).toEqual(['future-id'])
    expect(exportPromptChoices(readModelTuning(all)).families).toEqual({
      gpt: true, claude: true, gemini: true, grok: true, qwen: true, glm: true,
    })
    const restored = mergeModelTuningUpdate(all, importPromptChoices(readModelTuning(all), backup))
    expect(restored.rules).toEqual(old.rules)
    expect(restored.disabledHostPromptBlockIds).toEqual(old.disabledHostPromptBlockIds)
    const transferred = exportPromptChoices(readModelTuning(restored))
    expect(transferred.families).toEqual(backup.families)
    expect(transferred.models[model]).toMatchObject({ enabled: true, disabledSectionIds: expect.arrayContaining(['feedback', 'future-id']) })
    expect(resolveModelTuning(restored, { model: 'gpt-6.3-astra' }).content).toBe('')
    expect(resolveModelTuning(restored, { model }).content).toBe(resolveModelTuning(old, { model }).content)
    expect(importPromptChoices(settings, { ...backup, version: 2 })).toBeUndefined()
    expect(importPromptChoices(settings, { ...backup, models: { [model]: { enabled: 1 } } })).toBeUndefined()
  })

  it('updates the selected legacy row even with duplicate IDs and unrelated opaque records', () => {
    const rules = [{ future: 2 }, { id: 'same', modelMatchers: ['first'] }, { id: 'same', modelMatchers: ['second'], opaque: true }]
    const saved = mergeModelTuningUpdate({ rules }, { legacyRuleToggle: { id: 'same', index: 2, enabled: false } })
    expect(saved.rules).toEqual([rules[0], rules[1], { ...rules[2], enabled: false }])
    expect(saved).not.toHaveProperty('legacyRuleToggle')
  })

  it('shows legacy matchers and instructions and disables just the selected rule', async () => {
    const { renderDialog, settings } = setupInstructionDialog({
      rules: [
        { id: 'custom', modelMatchers: ['chat-latest'], customInstructions: '我的补充指令' },
        { id: 'family:deepseek', modelMatchers: ['deepseek*'], customInstructions: '保留我的规则' },
      ],
    })
    await renderDialog('model-tuning')
    await click(dialogButton('更多操作'))
    await click(dialogButton('旧配置'))
    expect(dialog().textContent).toContain('chat-latest')
    expect(dialog().textContent).toContain('我的补充指令')
    expect(dialog().textContent).toContain('deepseek*')
    expect(dialog().textContent).toContain('保留我的规则')
    const toggle = () => dialog().querySelector<HTMLButtonElement>('[role="switch"][aria-label="启用旧规则 chat-latest"]')!
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    expect(resolveModelTuning(settings().document, { model: 'chat-latest' }).content).toContain('我的补充指令')
    await click(toggle())
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(resolveModelTuning(settings().document, { model: 'chat-latest' }).content).toBe('')
    expect(resolveModelTuning(settings().document, { model: 'deepseek-chat' }).content).toContain('保留我的规则')
  })
})

describe('GoogleBillingConnection', () => {
  const api = vi.fn()
  const accountId = 'ABCDEF-123456-ABC123'
  let root: Root
  let container: HTMLDivElement
  let state: GoogleBillingState

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    state = { connections: [], accounts: [], keys: [{ id: 'key-one', name: '我的 Gemini' }] }
    api.mockReset().mockImplementation(async (_request: GoogleBillingRequest) => structuredClone(state))
    vi.stubGlobal('workbench', { googleBilling: api, getLocalePreference: vi.fn().mockResolvedValue('zh-CN') })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const click = async (text: string) => {
    const button = [...document.querySelectorAll('button')].find((node) => node.textContent === text)!
    expect(button).toBeDefined()
    await act(async () => button.click())
  }
  const renderBilling = async () => {
    await act(async () => root.render(<I18nProvider><GoogleBillingConnection onClose={() => {}} /></I18nProvider>))
  }

  it('recovers polling errors, preserves action failures, and drops stale initial reads', async () => {
    vi.useFakeTimers()
    api.mockRejectedValueOnce(new Error('read failed'))
    await renderBilling()
    const errorCode = () => document.querySelector('.hbs-google-billing-error code')?.textContent
    expect(errorCode()).toBeUndefined()
    await click('诊断详情')
    expect(errorCode()).toBe('google_billing_unavailable')
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(errorCode()).toBeUndefined()
    api.mockResolvedValueOnce({ ...state, error: 'google_billing_store_write_failed' })
    await click('在 HBS 中连接 Google 账户')
    api.mockRejectedValueOnce(new Error('read failed again'))
    await act(async () => { vi.advanceTimersByTime(2000) })
    await act(async () => { vi.advanceTimersByTime(2000) })
    await click('诊断详情')
    expect(errorCode()).toBe('google_billing_store_write_failed')

    vi.useRealTimers()
    await act(async () => root.unmount())
    root = createRoot(container)
    let settle!: () => void
    api.mockImplementationOnce(() => new Promise((resolve) => {
      settle = () => resolve({ connections: [], accounts: [], keys: [] })
    }))
    await renderBilling()
    api.mockImplementationOnce(async () => ({ ...state, connections: [{ id: 'new', kind: 'embedded', name: 'New connection', connected: false }] }))
    await click('在 HBS 中连接 Google 账户')
    await act(async () => settle())
    expect(document.body.textContent).toContain('New connection')
    expect(document.querySelector('.hbs-google-billing-error')).toBeNull()
  })

  it('handles embedded login, blocked navigation, key binding, legacy reconnect, sign-out, and shared account capture', async () => {
    await renderBilling()
    await click('在 HBS 中连接 Google 账户')
    expect(api).toHaveBeenLastCalledWith({ action: 'create_embedded' })
    for (const removed of ['连接已登录浏览器', '配对码', '打开扩展文件夹', '优先读取来源']) {
      expect(document.body.textContent).not.toContain(removed)
    }

    api.mockImplementationOnce(async () => ({ ...state, error: 'google_billing_embedded_login_blocked' }))
    await click('在 HBS 中连接 Google 账户')
    expect(document.body.textContent).toContain('Google 未接受内置网页登录')
    expect(document.body.textContent).not.toContain('API Key 无效')

    state.connections = [{ id: 'hbs', name: 'HBS', kind: 'embedded', connected: false, error: 'google_billing_navigation_blocked', diagnostic: 'blocked_origin=https://user:pass@accounts.example.test/auth?key=private' }]
    await act(async () => root.unmount()); root = createRoot(container); await renderBilling()
    expect(document.body.textContent).toContain('登录窗口的跳转被 HBS 拦截')
    expect(document.querySelector('.hbs-billing-inspector')).toBeNull()
    const calls = api.mock.calls.length
    await click('诊断详情')
    expect(document.querySelector('.hbs-billing-inspector code')?.textContent).toBe('google_billing_navigation_blocked\nblocked_origin=https://accounts.example.test')
    expect(api).toHaveBeenCalledTimes(calls)

    state.connections = [{ id: 'old', kind: 'extension', name: 'Edge / Chrome', connected: false, reconnectRequired: true }]
    state.accounts = [{ id: accountId, observations: [{ accountId, currency: 'USD', amount: '12.00', observedAt: 1000, connectionId: 'old' }] }]
    state.keys[0].accountId = accountId
    await act(async () => root.unmount()); root = createRoot(container); await renderBilling()
    expect(document.body.textContent).toContain('需重新连接')
    expect([...document.querySelectorAll('button')].find((b) => b.textContent === '关联所选密钥')?.disabled).toBe(true)
    await click('在 HBS 中重新连接')
    expect(api).toHaveBeenLastCalledWith({ action: 'reconnect', connectionId: 'old', accountId })

    const other = 'ABCDEF-123456-ABC124'
    state.connections = [{ id: 'hbs', name: 'Google 账号 1', kind: 'embedded', connected: true }]
    state.accounts = [accountId, other].map((id) => ({ id, observations: [{ accountId: id, currency: 'USD', amount: '11.17', observedAt: 1000, connectionId: 'hbs' }] }))
    state.keys = [{ id: 'one', name: 'Key 1', accountId }, { id: 'two', name: 'Key 2', accountId }]
    await act(async () => root.unmount()); root = createRoot(container); await renderBilling()
    expect(document.body.textContent?.match(/USD 11\.17/gu)).toHaveLength(1)
    const selector = document.querySelector<HTMLSelectElement>('select')!
    await act(async () => { selector.value = other; selector.dispatchEvent(new Event('change', { bubbles: true })) })
    await click('刷新账务')
    expect(api).toHaveBeenLastCalledWith({ action: 'capture', connectionId: 'hbs', accountId: other })
    await click('断开读取')
    expect(api).toHaveBeenLastCalledWith({ action: 'disconnect', connectionId: 'hbs' })
    await click('退出当前网页登录')
    expect(api).toHaveBeenLastCalledWith({ action: 'sign_out', connectionId: 'hbs' })
  })

  it('clears a previous read error once the embedded connection is recognized after login', async () => {
    vi.useFakeTimers()
    state.connections = [{ id: 'hbs', name: 'HBS', kind: 'embedded', connected: false, error: 'google_billing_sign_in_required' }]
    await renderBilling()
    api.mockImplementationOnce(async () => ({ ...state, error: 'google_billing_sign_in_required' }))
    await click('读取账户')
    expect(document.querySelector('.hbs-google-billing-error')).not.toBeNull()
    expect(document.querySelectorAll('.hbs-billing-diagnostics')).toHaveLength(1)
    state.connections = [{ id: 'hbs', name: 'HBS', kind: 'embedded', connected: true }]
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(document.querySelector('.hbs-google-billing-error')).toBeNull()
    expect(document.body.textContent).toContain('已连接')
  })
})

describe('ModalityModelPicker and WebSearchApiKeyField', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null
  let anchor: HTMLButtonElement | null = null

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = null
    host?.remove()
    host = null
    anchor?.remove()
    anchor = null
    vi.unstubAllGlobals()
  })

  const renderPicker = async (channels: readonly ModalityPickerChannelOption[], selectedVideo?: string) => {
    const onSelectModel = vi.fn()
    anchor = document.createElement('button')
    document.body.appendChild(anchor)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <I18nProvider>
          <ModalityModelPicker
            anchor={anchor!} title={selectedVideo ? '默认生视频模型' : '默认生图模型'} channels={channels}
            video={!!selectedVideo} execution={selectedVideo ? 'google' : 'auto'}
            selectedChannelId={selectedVideo ? 'google' : undefined} selectedModelId={selectedVideo}
            onSelectAuto={vi.fn()} onSelectOff={vi.fn()} onSelectModel={onSelectModel}
            onManageChannels={vi.fn()} onClose={vi.fn()}
          />
        </I18nProvider>,
      )
    })
    return { picker: () => document.querySelector<HTMLElement>('[data-modality-model-picker]')!, onSelectModel }
  }

  it('groups multi-family modality models, keeps single-family flat, and shows official default hints', async () => {
    const { picker, onSelectModel } = await renderPicker([
      {
        channelId: 'google', displayName: 'Google', providerFamily: 'google', isRelay: false, ready: true, statusHint: '已就绪',
        models: [
          { id: 'gemini-nano-banana-2.1', label: 'Gemini Nano Banana 2.1' },
          { id: 'gemini-3-pro-image', label: 'Nano Banana Pro' },
          { id: 'gemini-2.5-flash-image', label: 'Nano Banana' },
          { id: 'gemini-nano-banana-3', label: 'Nano Banana 3' },
        ],
      },
      {
        channelId: 'google-vertex', displayName: 'Google Vertex AI', defaultModelLabel: 'Gemini Transcribe 1',
        providerFamily: 'google', isRelay: false, ready: true, statusHint: '已就绪',
        models: [
          { id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash TTS' },
          { id: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash-Lite TTS' },
        ],
      },
      { channelId: 'api_local', displayName: 'Local Relay', providerFamily: 'openai', isRelay: true, ready: true, statusHint: '已就绪', models: [] },
    ])

    const vertexBtn = picker().querySelector<HTMLButtonElement>('button[data-vendor-id="google-vertex"]')!
    expect(vertexBtn.textContent).toMatch(/\((?:默认|Default) Gemini Transcribe 1\)/u)
    expect(vertexBtn.hasAttribute('title')).toBe(false)
    expect(picker().querySelector<HTMLButtonElement>('button[data-vendor-id="api_local"]')?.textContent).not.toMatch(/\((?:默认|Default) /u)

    await act(async () => picker().querySelector<HTMLButtonElement>('button[data-vendor-id="google"]')!.click())
    expect([...picker().querySelectorAll<HTMLElement>('.hbs-modelmenu-group-header')].map((el) => el.textContent?.trim()))
      .toEqual(['Nano Banana 3', 'Nano Banana 2', 'Nano Banana Pro', 'Nano Banana 1'])
    const options = [...picker().querySelectorAll<HTMLButtonElement>('button[role="option"]')]
    await act(async () => options[0]!.click())
    expect(onSelectModel).toHaveBeenCalledWith({ providerFamily: 'google', channelId: 'google', modelId: 'gemini-nano-banana-3' })

    await act(async () => root!.unmount()); host!.remove(); anchor!.remove()
    const { picker: flatPicker } = await renderPicker([{
      channelId: 'google-vertex', displayName: 'Google Vertex AI', defaultModelLabel: 'Gemini Transcribe 1',
      providerFamily: 'google', isRelay: false, ready: true, statusHint: '已就绪',
      models: [{ id: 'gemini-3.8-flash-tts', label: 'TTS' }, { id: 'gemini-3.8-flash-lite-tts', label: 'Lite TTS' }],
    }])
    await act(async () => flatPicker().querySelector<HTMLButtonElement>('button[data-vendor-id="google-vertex"]')!.click())
    expect(flatPicker().querySelectorAll('.hbs-modelmenu-group-header')).toHaveLength(0)
    expect(flatPicker().textContent).not.toMatch(/\((?:默认|Default) Gemini Transcribe 1\)/u)
  })

  it('does not reinsert or submit a retired Gemini video selection as a custom model', async () => {
    const veo = 'veo-3.1-generate-001'
    const omni = 'gemini-omni-1.2-flash'
    const { picker, onSelectModel } = await renderPicker([{
      channelId: 'google', displayName: 'Gemini', providerFamily: 'google', isRelay: false, ready: true,
      statusHint: '', models: [{ id: omni, label: 'Omni' }],
    }], veo)
    await act(async () => picker().querySelector<HTMLButtonElement>('button[data-vendor-id="google"]')!.click())
    expect(picker().textContent).not.toContain(veo)
    const input = picker().querySelector<HTMLInputElement>('input')!
    const submit = picker().querySelector<HTMLButtonElement>('button[type="submit"]')!
    const enter = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await enter(veo)
    expect(submit.disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    await act(async () => input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(onSelectModel).not.toHaveBeenCalled()
    await enter(omni)
    expect(submit.disabled).toBe(false)
    await act(async () => submit.click())
    expect(onSelectModel).toHaveBeenCalledWith({ channelId: 'google', providerFamily: 'google', modelId: omni })
  })

  it('masks/reveals/copies web search API keys safely and discards stale reads or rejected secrets', async () => {
    const settings: WebSearchSettingsDto = {
      activeProviderId: 'brave', execution: 'host',
      providers: (['brave', 'tavily'] as const).map((providerId) => ({
        providerId, displayName: providerId, hasApiKey: providerId === 'brave', status: 'enabled', maxResults: 5,
        audit: { logProviderId: true, logResultCount: true, logQueryText: false },
      })),
    }
    const readKey = vi.fn().mockResolvedValue('saved-brave-secret')
    const copy = vi.fn().mockResolvedValue(undefined)
    const save = vi.fn().mockResolvedValue(settings)
    vi.stubGlobal('workbench', { getLocalePreference: vi.fn().mockResolvedValue('zh-CN'), readWebSearchApiKey: readKey, setWebSearchSettings: save })
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } })

    function Fixture() {
      const controller = useSettingsWebSearchController()
      const apply = controller.applySettings
      useEffect(() => { apply(settings) }, [apply])
      return (
        <>
          <WebSearchApiKeyField
            key={`${controller.providerId}:${controller.settingsRevision}`}
            providerId={controller.providerId}
            configured={Boolean(controller.settings?.providers.find((entry) => entry.providerId === controller.providerId)?.hasApiKey)}
            value={controller.apiKeyDraft}
            onChange={controller.changeApiKey}
          />
          <button onClick={() => controller.selectProvider('brave')}>brave</button>
          <button onClick={() => controller.selectProvider('tavily')}>tavily</button>
          <button onClick={() => { void controller.save() }}>save</button>
        </>
      )
    }

    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root!.render(<I18nProvider><Fixture /></I18nProvider>))
    const field = () => host!.querySelector<HTMLInputElement>('input')!
    const btn = (label: string) => [...host!.querySelectorAll('button')].find(
      (element) => element.getAttribute('aria-label') === label || element.textContent === label,
    )!
    const clickBtn = async (label: string) => act(async () => btn(label).click())
    const edit = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value)
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(field().type).toBe('password')
    expect(readKey).not.toHaveBeenCalled()
    await clickBtn('显示 API 密钥')
    expect(readKey).toHaveBeenCalledExactlyOnceWith('brave')
    expect(field().value).toBe('saved-brave-secret')
    await clickBtn('隐藏 API 密钥')
    expect(field().value).toBe('')
    await clickBtn('复制密钥')
    expect(copy).toHaveBeenCalledExactlyOnceWith('saved-brave-secret')
    await clickBtn('save')
    expect(save).toHaveBeenCalledWith({ activeProviderId: 'brave', providers: [{ providerId: 'brave', status: 'enabled', maxResults: 5 }] })

    await edit('replacement-secret')
    await clickBtn('显示 API 密钥')
    expect(field().value).toBe('replacement-secret')
    await clickBtn('save')
    expect(save.mock.calls[1]?.[0].providers[0].apiKey).toBe('replacement-secret')
    await edit('brave-only')
    await clickBtn('tavily')
    expect(field().value).toBe('')
    expect(btn('复制密钥').disabled).toBe(true)

    let resolveKey: (key: string) => void = () => {}
    readKey.mockImplementationOnce(() => new Promise<string>((resolve) => { resolveKey = resolve }))
    await clickBtn('brave')
    await clickBtn('显示 API 密钥')
    await edit('new-draft')
    await act(async () => resolveKey('old-saved-secret'))
    expect(field().value).toBe('new-draft')

    readKey.mockRejectedValueOnce(new Error('private host secret'))
    await clickBtn('tavily')
    await clickBtn('brave')
    await clickBtn('显示 API 密钥')
    expect(host.textContent).toContain('无法读取已保存的密钥')
    expect(host.textContent).not.toContain('private host secret')
  })
})

describe('useAgentTasks and useStageWorkflows subscriptions', () => {
  describe('native task subscription', () => {
    let harness: TaskSubscriptionHarness<AgentTaskResponse, AgentTaskChanged>
    const task = (id: string, parent = 'a'): AgentTask => ({
      id, rootSessionId: parent, parentSessionId: parent, parentTurnId: 'turn', spawnCallId: 'call', childSessionId: `child-${id}`,
      title: id, prompt: 'Inspect', provider: 'deepseek', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: 'run', requestId: 'request', prompt: 'Inspect', status: 'running', createdAt: 1 }],
    })
    const response = (sessionId: string, tasks: readonly AgentTask[]): AgentTaskResponse => ({ ok: true, snapshot: { sessionId, tasks } })
    function Probe({ sessionId }: { sessionId: string }) {
      const data = useAgentTasks(sessionId)
      return <div>{sessionId}:{data.tasks.map((t) => t.title).join(',')}</div>
    }
    const changed = (taskId: string, sessionId = 'a') => harness.emit({ sessionId, taskId, revision: 2 })

    beforeEach(() => {
      harness = createTaskSubscriptionHarness<AgentTaskResponse, AgentTaskChanged>({ apiKey: 'agentTask', subscribeKey: 'onAgentTaskChanged' })
    })
    afterEach(() => harness.cleanup())

    it('coalesces concurrent changes, skips unchanged refreshes, defers hidden reads, and cancels old-session queues', async () => {
      const tasks = Array.from({ length: 8 }, (_, index) => task(String(index)))
      const renders = vi.fn()
      function Observer({ sessionId }: { sessionId: string }) {
        const data = useAgentTasks(sessionId)
        renders(data)
        return <div>{sessionId}:{data.tasks.map((t) => t.title).join(',')}</div>
      }
      harness.api.mockResolvedValue(response('a', tasks))
      await harness.render(<Observer sessionId="a" />)
      harness.api.mockClear(); renders.mockClear()
      harness.api.mockResolvedValue(response('a', structuredClone(tasks)))
      for (const item of tasks) await changed(item.id)
      await harness.paint()
      expect(harness.api).toHaveBeenCalledTimes(1)
      expect(renders).not.toHaveBeenCalled()

      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      harness.api.mockClear()
      await changed('0'); await harness.paint()
      expect(harness.api).not.toHaveBeenCalled()
      harness.api.mockResolvedValue(response('a', [task('Finished')]))
      hidden.mockReturnValue(false)
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      expect(harness.container.textContent).toBe('a:Finished')

      await changed('old')
      harness.api.mockImplementation(({ sessionId }) => Promise.resolve(response(sessionId, [task(sessionId, sessionId)])))
      await harness.render(<Probe sessionId="b" />)
      harness.api.mockClear(); await harness.paint()
      expect(harness.api).not.toHaveBeenCalled()
      await changed('new', 'b'); await harness.paint()
      expect(harness.api).toHaveBeenCalledExactlyOnceWith({ type: 'list', sessionId: 'b' })
    })

    it('retains in-flight updates without looping and orders explicit controls ahead of queued refreshes', async () => {
      harness.api.mockResolvedValue(response('a', [task('Initial')]))
      await harness.render(<Probe sessionId="a" />)
      const pending = harness.deferred()
      harness.api.mockClear(); harness.api.mockReturnValueOnce(pending.promise)
      await changed('one'); await harness.paint()
      await changed('two'); await harness.paint()
      expect(harness.api).toHaveBeenCalledTimes(1)
      harness.api.mockResolvedValue(response('a', [task('Final')]))
      await act(async () => pending.resolve(response('a', [task('Intermediate')])))
      await harness.paint()
      expect(harness.container.textContent).toBe('a:Final')
      expect(harness.api).toHaveBeenCalledTimes(2)

      const running = task('Running')
      const stopped = { ...running, revision: 2, title: 'Stopped', executions: [{ ...running.executions[0], status: 'cancelled' as const }] }
      const command = harness.deferred()
      await changed(running.id)
      harness.api.mockClear()
      harness.api.mockImplementation((req) => (req.type === 'interrupt' ? command.promise : Promise.resolve(response('a', [running]))))
      let result!: Promise<AgentTaskResponse>
      await act(async () => { result = requestAgentTask({ type: 'interrupt', sessionId: 'a', taskId: running.id, executionId: 'run' }) })
      await harness.paint(); await changed(running.id); await harness.paint()
      expect(harness.api.mock.calls.map(([req]) => req.type)).toEqual(['interrupt'])
      await act(async () => { command.resolve(response('a', [stopped])); await result })
      expect(harness.container.textContent).toBe('a:Stopped')
      harness.api.mockResolvedValue(response('a', [stopped]))
      await harness.paint(); await harness.paint()
      expect(harness.api.mock.calls.map(([req]) => req.type)).toEqual(['interrupt', 'list'])
    })

    it('preserves queued changes after failed controls and rejects stale list responses', async () => {
      const old = harness.deferred()
      harness.api.mockReturnValueOnce(old.promise).mockResolvedValueOnce(response('a', [task('Current')]))
      await harness.render(<Probe sessionId="a" />)
      await act(async () => { await requestAgentTask({ type: 'interrupt', sessionId: 'a', taskId: 'Current', executionId: 'run' }) })
      await act(async () => old.resolve(response('a', [task('Stale')])))
      expect(harness.container.textContent).toBe('a:Current')

      await changed('Current')
      harness.api.mockImplementation((req) => (
        req.type === 'interrupt' ? Promise.reject(new Error('control_failed')) : Promise.resolve(response('a', [task('Changed elsewhere')]))
      ))
      await act(async () => { await requestAgentTask({ type: 'interrupt', sessionId: 'a', taskId: 'Current', executionId: 'run' }).catch(() => undefined) })
      await harness.paint()
      expect(harness.container.textContent).toBe('a:Changed elsewhere')
    })

    it('shares one read per session and discards late previous-session results', async () => {
      await expectSharedSingleSessionRead({
        harness,
        renderProbe: (sessionId) => <Probe sessionId={sessionId} />,
        response: response('a', [task('Alpha')]),
        onLoaded: () => expect(isKnownAgentTaskSession('child-Alpha')).toBe(true),
      })
      await harness.cleanup()
      harness = createTaskSubscriptionHarness<AgentTaskResponse, AgentTaskChanged>({ apiKey: 'agentTask', subscribeKey: 'onAgentTaskChanged' })
      await expectLatePreviousSessionDiscarded({
        harness,
        renderProbe: (sessionId) => <Probe sessionId={sessionId} />,
        staleResponse: response('a', [task('Old')]),
        activeResponse: response('b', [task('Beta', 'b')]),
        onSettled: () => expect(isKnownAgentTaskSession('child-Old')).toBe(false),
      })
    })
  })

  describe('stage workflow subscription', () => {
    let harness: TaskSubscriptionHarness<StageWorkflowResponse, StageWorkflowChanged>
    const wf = (id: string, parent = 'a'): StageWorkflow => ({
      id, rootSessionId: parent, parentSessionId: parent, parentTurnId: 'turn', spawnCallId: 'call',
      definition: { title: id, nodes: [{ id: 'node', title: id, prompt: 'Inspect', dependsOn: [] }] },
      createdAt: 1, updatedAt: 2, revision: 1, status: 'running', nodes: [{ id: 'node', status: 'pending', attempts: [] }],
    })
    const response = (sessionId: string, workflows: readonly StageWorkflow[]): StageWorkflowResponse => ({ ok: true, snapshot: { sessionId, workflows } })
    function Probe({ sessionId }: { sessionId: string }) {
      const data = useStageWorkflows(sessionId)
      return <div>{sessionId}:{data.workflows.map((w) => w.definition.title).join(',')}</div>
    }
    const changed = (workflowId: string, sessionId = 'a') => harness.emit({ sessionId, workflowId, revision: 2 })

    beforeEach(() => {
      harness = createTaskSubscriptionHarness<StageWorkflowResponse, StageWorkflowChanged>({ apiKey: 'stageWorkflow', subscribeKey: 'onStageWorkflowChanged' })
    })
    afterEach(() => harness.cleanup())

    it('coalesces updates, orders pause controls ahead of catch-up reads, and guards session switches', async () => {
      const running = wf('Running')
      const paused = { ...running, revision: 2, definition: { ...running.definition, title: 'Paused' }, status: 'paused' as const }
      harness.api.mockResolvedValue(response('a', [running]))
      await harness.render(<Probe sessionId="a" />)

      await changed(running.id)
      const command = harness.deferred()
      harness.api.mockClear()
      harness.api.mockImplementation((req) => (req.type === 'pause' ? command.promise : Promise.resolve(response('a', [running]))))
      let result!: Promise<StageWorkflowResponse>
      await act(async () => { result = requestStageWorkflow({ type: 'pause', sessionId: 'a', workflowId: running.id, requestId: 'pause' }) })
      await harness.paint(); await changed(running.id); await harness.paint()
      expect(harness.api.mock.calls.map(([req]) => req.type)).toEqual(['pause'])
      await act(async () => { command.resolve(response('a', [paused])); await result })
      expect(harness.container.textContent).toBe('a:Paused')
      harness.api.mockResolvedValue(response('a', [paused]))
      await harness.paint(); await harness.paint()
      expect(harness.api.mock.calls.map(([req]) => req.type)).toEqual(['pause', 'list'])
    })

    it('shares one read per session and discards late previous-session results', async () => {
      await expectSharedSingleSessionRead({
        harness,
        renderProbe: (sessionId) => <Probe sessionId={sessionId} />,
        response: response('a', [wf('Alpha')]),
      })
      await harness.cleanup()
      harness = createTaskSubscriptionHarness<StageWorkflowResponse, StageWorkflowChanged>({ apiKey: 'stageWorkflow', subscribeKey: 'onStageWorkflowChanged' })
      await expectLatePreviousSessionDiscarded({
        harness,
        renderProbe: (sessionId) => <Probe sessionId={sessionId} />,
        staleResponse: response('a', [wf('Old')]),
        activeResponse: response('b', [wf('Beta', 'b')]),
      })
    })
  })
})

describe('useProviderQuotas and useSkillCatalog hooks', () => {
  let root: Root
  let node: HTMLDivElement
  let view: ReturnType<typeof useProviderQuotas>
  let visibility = 'visible'
  let quotaChanged: (provider: string) => void
  const read = vi.fn<(input: ProviderQuotaReadInput) => Promise<ProviderQuotaSnapshot>>()
  const recover = vi.fn<() => Promise<ProviderQuotaSnapshot>>()
  const stopQuotaEvents = vi.fn()

  function QuotaHarness({ enabled, identity, provider }: { enabled: boolean; identity: string; provider?: string }) {
    view = useProviderQuotas(enabled, identity, provider)
    return <div>{view.snapshot?.generatedAt ?? 'unknown'}</div>
  }
  const mountQuota = (enabled = true, identity = 'a', provider?: string) => (
    act(async () => root.render(<QuotaHarness enabled={enabled} identity={identity} provider={provider} />))
  )

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState)
    read.mockReset().mockResolvedValue({ generatedAt: 1, channels: [] })
    recover.mockReset().mockResolvedValue({ generatedAt: 2, channels: [] })
    stopQuotaEvents.mockReset()
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        readProviderQuotas: read,
        refreshClaudeQuotaCredentials: recover,
        onProviderQuotasChanged: (listener: typeof quotaChanged) => { quotaChanged = listener; return stopQuotaEvents },
      },
    })
    node = document.createElement('div')
    document.body.append(node)
    root = createRoot(node)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('scopes quota reads by provider/identity, drops stale replies, and handles polling, visibility, and recovery', async () => {
    let finish!: (snapshot: ProviderQuotaSnapshot) => void
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve })).mockResolvedValue({ generatedAt: 2, channels: [] })
    await mountQuota(true, 'same-channel', 'google')
    await act(async () => quotaChanged('deepseek'))
    expect(read).toHaveBeenCalledOnce()
    await act(async () => quotaChanged('google'))
    expect(read).toHaveBeenLastCalledWith({ force: false, mode: 'cached', provider: 'google' })
    expect(node.textContent).toBe('2')
    await act(async () => finish({ generatedAt: 1, channels: [] }))
    expect(node.textContent).toBe('2')
    await mountQuota(false, 'same-channel', 'google')
    expect(stopQuotaEvents).toHaveBeenCalledOnce()

    read.mockClear().mockResolvedValue({ generatedAt: 1, channels: [] })
    await mountQuota(true, 'poll-account')
    expect(read).toHaveBeenCalledWith({ force: false, mode: 'background' })
    await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => view.refresh())
    expect(read).toHaveBeenLastCalledWith({ force: true, mode: 'background' })

    visibility = 'hidden'
    read.mockClear()
    await act(async () => { await vi.advanceTimersByTimeAsync(120000) })
    expect(read).not.toHaveBeenCalled()
    visibility = 'visible'
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(read).toHaveBeenCalledOnce()

    read.mockRejectedValueOnce(new Error('offline'))
    await act(async () => view.refresh())
    expect(view.failed).toBe(true)
    expect(view.snapshot?.generatedAt).toBe(1)

    let finishRecover!: (value: ProviderQuotaSnapshot) => void
    recover.mockImplementationOnce(() => new Promise((resolve) => { finishRecover = resolve }))
    await act(async () => { void view.refreshClaudeCredentials() })
    expect(view.recovering).toBe(true)
    await act(async () => finishRecover({ generatedAt: 5, channels: [] }))
    expect(view.recovering).toBe(false)
    expect(view.snapshot?.generatedAt).toBe(5)
  })

  it('refreshes one provider without probing others and preserves cached snapshots across remounts', async () => {
    const channels: ProviderQuotaSnapshot['channels'] = [
      { id: 'ds', provider: 'deepseek', name: 'DS', source: 'deepseek_balance', status: 'ready', checkedAt: 1, observedAt: 1, reading: { balances: [], windows: [] } },
      { id: 'web', provider: 'google', name: 'Google', source: 'google_web', status: 'ready', checkedAt: 1, observedAt: 1, reading: { balances: [], windows: [] } },
    ]
    read.mockResolvedValue({ generatedAt: 1, channels })
    await mountQuota(true, 'remount-account')
    read.mockClear().mockResolvedValue({ generatedAt: 2, channels: channels.map((c) => ({ ...c, refreshing: c.provider === 'google' })) })
    await act(async () => view.refreshProvider('google'))
    expect(read.mock.calls.map(([input]) => input)).toEqual([{ force: true, provider: 'google', mode: 'background' }, { mode: 'cached' }])
    expect(view.refreshingProviders).toEqual(new Set(['google']))

    await act(async () => root.unmount())
    root = createRoot(node)
    read.mockImplementationOnce(() => new Promise(() => {}))
    await mountQuota(true, 'remount-account')
    expect(node.textContent).toBe('2')
    read.mockImplementationOnce(() => new Promise(() => {}))
    await mountQuota(true, 'different-account')
    expect(node.textContent).toBe('unknown')
  })

  it.each([false, true])('settles useSkillCatalog when a save overlaps a read (switchWorkspace=%s)', async (switchWorkspace) => {
    vi.useRealTimers()
    const inventory = (path: string): AssetInventoryResult => ({ roots: { profileRoot: 'profile', workspaceRoot: path }, assets: [], errors: [] })
    const first = inventory('A')
    const saved = inventory('A')
    const second = inventory('B')
    let finishRead!: (value: AssetInventoryResult) => void
    let finishSave!: (value: AssetInventoryResult) => void
    const load = vi.fn().mockResolvedValueOnce(first).mockImplementation(() => new Promise((resolve) => { finishRead = resolve }))
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { listAssetManifests: load, updateSkillPresentation: () => new Promise((resolve) => { finishSave = resolve }) },
    })
    let model!: ReturnType<typeof useSkillCatalog>
    function Catalog({ path }: { path: string }) { model = useSkillCatalog({ workspacePath: path }); return null }

    await act(async () => root.render(<Catalog path="A" />))
    await act(async () => { void model.update({ action: 'create-tag', name: 'tag' }) })
    await act(async () => {
      if (switchWorkspace) root.render(<Catalog path="B" />)
      else void model.refresh()
    })
    await act(async () => finishSave(saved))
    await act(async () => finishRead(switchWorkspace ? second : first))
    expect(model.inventory).toBe(switchWorkspace ? second : saved)
    expect(model.loading).toBe(false)
  })
})
