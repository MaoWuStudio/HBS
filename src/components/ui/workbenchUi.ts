// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, type SyntheticEvent } from 'react'

export type WorkbenchTooltipPlacement = 'top' | 'left' | 'right'
export type WorkbenchTooltip = (label: string, shortcut?: string, detail?: string, placement?: WorkbenchTooltipPlacement) => {
  enter: (event: SyntheticEvent<HTMLElement>) => void
  leave: () => void
}
export type Confirmation = { title: string; body: string; label?: string; tone?: 'danger' | 'primary'; zIndex?: number; width?: string; signal?: AbortSignal; pluginSource?: string }

export type WorkbenchUi = { tip: WorkbenchTooltip; confirm: (value: Confirmation) => Promise<boolean>; notify: (message: string, type?: 'success' | 'error' | 'warning' | 'info') => void }
export const WorkbenchUiContext = (import.meta.hot?.data.context as ReturnType<typeof createContext<WorkbenchUi | null>> | undefined)
  ?? createContext<WorkbenchUi | null>(null)
if (import.meta.hot) import.meta.hot.data.context = WorkbenchUiContext

export function useWorkbenchUi() {
  const value = useContext(WorkbenchUiContext)
  if (!value) throw new Error('Workbench UI provider is required')
  return value
}
