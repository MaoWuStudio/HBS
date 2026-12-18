// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import './WorkbenchStatePanel.css'

type WorkbenchStateTone = 'neutral' | 'info' | 'warning' | 'error'

interface WorkbenchStatePanelProps {
  icon?: ReactNode
  title: string
  description: string
  tone?: WorkbenchStateTone
  compact?: boolean
  actions?: ReactNode
  footnote?: string
}

export function WorkbenchStatePanel({
  icon,
  title,
  description,
  tone = 'neutral',
  compact = false,
  actions,
  footnote,
}: WorkbenchStatePanelProps) {
  return (
    <div className={`workbench-state-panel workbench-state-panel--${tone} ${compact ? 'workbench-state-panel--compact' : ''}`}>
      {icon && <div className="workbench-state-panel__icon">{icon}</div>}
      <div className="workbench-state-panel__content">
        <strong className="workbench-state-panel__title">{title}</strong>
        <p className="workbench-state-panel__description">{description}</p>
        {actions && <div className="workbench-state-panel__actions">{actions}</div>}
        {footnote && <div className="workbench-state-panel__footnote">{footnote}</div>}
      </div>
    </div>
  )
}
