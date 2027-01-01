// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { WebSearchSettingsDto } from '@shared/contracts/webSearch'
import { normalizeWebSearchExecutionPreference, WEB_SEARCH_EXECUTION_PREFERENCES, type WebSearchExecutionPreference } from '@shared/tools/toolExecutionPlan'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import type { PrototypeAgentResources } from './prototypeAgentResources'

export const SEARCH_EXECUTION_LABELS: Record<WebSearchExecutionPreference, string> = { auto: '自动（按渠道）', provider: '供应商搜索', host: '自备搜索', off: '关闭搜索' }
export const SEARCH_DISCLOSURE = '自备搜索使用你选定的外部服务。自动模式通常优先使用供应商搜索，渠道不支持时再用自备搜索。DeepSeek 在自动模式下只使用已配置的自备搜索，如需原生联网，请手动选择「供应商搜索」。供应商可能自行生成查询、使用搜索合作方并收取工具费用。HBS 无法逐条预审这些查询。需要逐条审查时选自备搜索，关闭搜索可停止后续声明。'

/** The tool detail and routing page must always write to the same three independent scopes. */
export function webSearchPreferenceRows(
  owner: PrototypeAgentResources,
  session: SessionInfo | null,
  settings: WebSearchSettingsDto | null,
  applySettings: (settings: WebSearchSettingsDto) => void,
  run: (callback: () => Promise<void>) => Promise<void>,
  text: PrototypeText,
) {
  const row = (label: string, hint: string, value: unknown, change: (preference: WebSearchExecutionPreference) => void, unrecognized = false) => {
    const selected = unrecognized ? undefined : normalizeWebSearchExecutionPreference(value)
    return {
      label: text(label),
      hint: text(hint),
      description: text(unrecognized || value !== undefined && !selected
        ? '当前版本无法识别已保存的选择；暂按自备搜索处理，原值保留。选择下方选项后才替换原值。'
        : ''),
      selected,
      options: WEB_SEARCH_EXECUTION_PREFERENCES.map(preference => ({
        name: text(SEARCH_EXECUTION_LABELS[preference]), on: preference === selected, click: () => change(preference),
      })),
    }
  }
  const rows = [row('全局默认', '适用于新建的智能体和未指定智能体的新会话。已有设置保持不变。', settings?.execution,
    execution => { void run(async () => applySettings(await window.workbench.setWebSearchSettings({ execution }))) },
    settings?.executionCompatibility === 'unrecognized')]
  if (owner.profile) rows.push(row('智能体默认', '此智能体的新会话默认使用这项设置。', owner.profile.webSearchExecution,
    webSearchExecution => { void owner.updateProfile(profile => ({ ...profile, webSearchExecution })) }))
  if (session) rows.push(row('当前会话', '只修改当前会话，重新打开时保留。', session.metadata?.webSearchExecution,
    webSearchExecution => { void run(async () => {
      const result = await window.workbench.patchSessionState({ sessionId: session.id, patch: { set: { webSearchExecution } } })
      useWorkbenchStore.setState(state => ({ sessions: state.sessions.map(item => item.id === result.sessionId
        ? { ...item, metadata: result.metadata, updatedAt: result.updatedAt } : item) }))
    }) }))
  return rows
}
