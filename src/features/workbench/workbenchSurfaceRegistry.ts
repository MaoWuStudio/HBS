// SPDX-License-Identifier: MPL-2.0
import { BookOpen, Files, GitCompareArrows, Globe, Images, ListChecks, MessageSquare, Terminal } from 'lucide-react'
import type { BuiltinWorkbenchSurface, WorkbenchPanelState, WorkbenchSurface } from '@/app/workbenchStoreTypes'
import { isBuiltinModuleId, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import { isBrowserPageSurface } from '@/features/browser/browserPageSurface'
import { isTerminalSessionSurface } from '@/features/terminal/terminalSessionSurface'

export const WORKBENCH_SURFACE_REGISTRY = {
  files: { label: 'Files', icon: Files },
  diff: { label: 'Diff', icon: GitCompareArrows },
  session: { label: '会话', icon: MessageSquare },
  browser: { label: '浏览器', icon: Globe },
  terminal: { label: '终端', icon: Terminal },
  help: { label: '使用说明', icon: BookOpen },
  ledger: { label: '上下文账本', icon: BookOpen },
  tasks: { label: '任务', icon: ListChecks },
  images: { label: '图像画布', icon: Images },
} as const satisfies Record<BuiltinWorkbenchSurface, { label: string; icon: typeof Files }>

export function resolveActiveWorkbenchSurface(panel: Pick<WorkbenchPanelState, 'tabs' | 'activeSurface'>, snapshot: BuiltinModulesSnapshot): WorkbenchSurface | null {
  const available = panel.tabs.filter((surface) => isBrowserPageSurface(surface) ? snapshot.modules.browser : isTerminalSessionSurface(surface) ? snapshot.modules.terminal : !isBuiltinModuleId(surface) || snapshot.modules[surface])
  return panel.activeSurface === null ? null : available.includes(panel.activeSurface) ? panel.activeSurface : available[0] ?? null
}
