// SPDX-License-Identifier: MPL-2.0
import type { ConfigurationSidebarTemplateValues } from '@/frontends/default/templates/ConfigurationSidebarTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const icons = {
  overview: [
    'M4.8 3h3.9a1.8 1.8 0 0 1 1.8 1.8v5.9a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 10.7V4.8A1.8 1.8 0 0 1 4.8 3zM15.3 3h3.9A1.8 1.8 0 0 1 21 4.8v1.9a1.8 1.8 0 0 1-1.8 1.8h-3.9a1.8 1.8 0 0 1-1.8-1.8V4.8A1.8 1.8 0 0 1 15.3 3z',
    'M4.8 15.5h3.9a1.8 1.8 0 0 1 1.8 1.8v1.9a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 19.2v-1.9a1.8 1.8 0 0 1 1.8-1.8zM15.3 11.5h3.9a1.8 1.8 0 0 1 1.8 1.8v5.9a1.8 1.8 0 0 1-1.8 1.8h-3.9a1.8 1.8 0 0 1-1.8-1.8v-5.9a1.8 1.8 0 0 1 1.8-1.8z',
  ],
  persona: [
    'M4 6a2.5 2.5 0 0 1 2.5-2.5h11A2.5 2.5 0 0 1 20 6v6.5a8 8 0 0 1-16 0z',
    'M8 10.5a1.5 1.5 0 0 1 2.8 0M13.2 10.5a1.5 1.5 0 0 1 2.8 0M9 15.3a3.8 3.8 0 0 0 6 0',
  ],
  method: [
    'M3.5 5.5a2 2 0 1 0 4 0a2 2 0 1 0-4 0M3.5 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M3.5 18.5a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
    'M5.5 7.5v2.5M5.5 14v2.5M11 5.5h9.5M11 12h9.5M11 18.5h6.5',
  ],
  tools: ['M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z', ''],
  sub: [
    'M10.1 3h3.8a1.6 1.6 0 0 1 1.6 1.6v2.6a1.6 1.6 0 0 1-1.6 1.6h-3.8a1.6 1.6 0 0 1-1.6-1.6V4.6A1.6 1.6 0 0 1 10.1 3zM4.5 15.2H8a1.5 1.5 0 0 1 1.5 1.5v2.8A1.5 1.5 0 0 1 8 21H4.5A1.5 1.5 0 0 1 3 19.5v-2.8a1.5 1.5 0 0 1 1.5-1.5zM16 15.2h3.5a1.5 1.5 0 0 1 1.5 1.5v2.8a1.5 1.5 0 0 1-1.5 1.5H16a1.5 1.5 0 0 1-1.5-1.5v-2.8a1.5 1.5 0 0 1 1.5-1.5z',
    'M12 8.8v3.2M6.25 15.2v-1.7a1.5 1.5 0 0 1 1.5-1.5h8.5a1.5 1.5 0 0 1 1.5 1.5v1.7',
  ],
  hooks: [
    'M13 5.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M15.2 7.7v7.8a4.25 4.25 0 0 1-8.5 0V12',
    'm6.7 12 2.6 2.2',
  ],
  context: [
    'M12 3 2.5 8 12 13 21.5 8 12 3z',
    'M2.5 12.5 12 17.5 21.5 12.5M2.5 17 12 22 21.5 17',
  ],
  exec: [
    'M8.2 6h7.6A2.2 2.2 0 0 1 18 8.2v7.6a2.2 2.2 0 0 1-2.2 2.2H8.2A2.2 2.2 0 0 1 6 15.8V8.2A2.2 2.2 0 0 1 8.2 6zM10.3 9.2h3.4a1.1 1.1 0 0 1 1.1 1.1v3.4a1.1 1.1 0 0 1-1.1 1.1h-3.4a1.1 1.1 0 0 1-1.1-1.1v-3.4a1.1 1.1 0 0 1 1.1-1.1z',
    'M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3',
  ],
  route: [
    'M3.2 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M6.2 12H9c2.4 0 3.2-6 6-6h5.5M9 12c2.4 0 3.2 6 6 6h5.5',
    'm17.8 3.7 2.7 2.3-2.7 2.3M17.8 15.7 20.5 18l-2.7 2.3',
  ],
  orchestrator: [
    'M5 3.5h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2zM16 13.5h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z',
    'M13 6.5h3.5a2.5 2.5 0 0 1 2.5 2.5v2m-2-1.8 2 1.8 2-1.8M11 17.5H7.5A2.5 2.5 0 0 1 5 15v-2m-2 1.8 2-1.8 2 1.8',
  ],
} as const

/** 十个分区，与 Agent 管理面一致。权限不在这里：它是全局的事，住在 设置 · 系统 · 权限（U3）。 */
export const PROTOTYPE_AGENT_SECTIONS = [
  ['overview', '概览'], ['persona', '人格预设'], ['method', '方法与流程'], ['tools', '工具'], ['sub', '子智能体'],
  ['hooks', '钩子'], ['context', '上下文'], ['exec', '模型与渠道'], ['route', '能力路由'], ['orchestrator', '双模协作'],
] as const
export type PrototypeAgentSection = typeof PROTOTYPE_AGENT_SECTIONS[number][0]
export function normalizePrototypeAgentSection(section: string | null | undefined): PrototypeAgentSection {
  const aliases: Record<string, PrototypeAgentSection> = { methods: 'method', subagents: 'sub', models: 'exec', routing: 'route', execution: 'exec', runtime: 'overview', orchestration: 'orchestrator' }
  return PROTOTYPE_AGENT_SECTIONS.find(([id]) => id === section)?.[0] ?? aliases[section ?? ''] ?? 'overview'
}

/** Sidebar records retain the source prototype's geometry and category order. */
export function usePrototypeAgentNavigation(section: PrototypeAgentSection, onSectionChange: (section: PrototypeAgentSection) => void): Pick<ConfigurationSidebarTemplateValues, 'isAgent' | 'agNav'> {
  const uiText = usePrototypeText()
  return { isAgent: true, agNav: PROTOTYPE_AGENT_SECTIONS.map(([id, name]) => ({
    name: uiText(name), p1: icons[id][0], p2: icons[id][1], iconSize: id === 'overview' ? 20 : 18, sep: id === 'persona', click: () => onSectionChange(id),
    bg: section === id ? 'var(--selected)' : 'transparent', color: section === id ? 'var(--text-primary)' : 'var(--text-secondary)',
    weight: section === id ? 500 : 400, iconColor: section === id ? 'var(--text-secondary)' : 'var(--text-tertiary)',
  })) }
}
