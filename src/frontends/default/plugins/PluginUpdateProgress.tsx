// SPDX-License-Identifier: MPL-2.0
import type { ExtensionRemoteUpdatePhase } from '@shared/extensions/extensionContracts'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'

export function PluginUpdateProgress({ phase, compact }: { phase: ExtensionRemoteUpdatePhase; compact?: boolean }) {
  const text = useAgentToolsText()
  const label = phase === 'checking' ? text('正在检查…')
    : phase === 'preparing' ? text('正在准备更新…') : text('正在安装更新…')
  return (
    <span className={compact ? 'hbs-plugin-update-progress is-compact' : 'hbs-plugin-update-progress'} role="status">
      {label}
      <span className="hbs-plugin-update-track" role="progressbar" aria-label={label} />
    </span>
  )
}
