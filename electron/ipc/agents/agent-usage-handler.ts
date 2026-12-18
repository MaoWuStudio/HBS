// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { AGENT_USAGE_CLEAR_CHANNEL, AGENT_USAGE_READ_CHANNEL, PREDICTION_USAGE_EVENT_CHANNEL } from '@shared/agents/agentUsage'
import { recordPredictionUsage } from '../../services/persistence/prediction-usage'
import { usageGovernanceChannels } from '@shared/agents/usageGovernance'
import { parseCommand, readFilters } from '../../services/persistence/agent-usage-policy'
import { manageUsage } from '../../services/persistence/agent-usage-governance'
import { currentUsageRoutines } from '../../services/persistence/agent-usage-routines'
import { getDb } from '../../services/persistence/database/app-database'
import { AgentUsageReader } from '../../services/persistence/agent-usage-reader'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

const reader = new AgentUsageReader()

export function shutdownAgentUsageHandlers(): Promise<void> { return reader.dispose() }

async function routineChoices(db: ReturnType<typeof getDb>) {
  try {
    const { getExtensionManager } = await import('../../services/extensions/extension-manager-instance')
    const owner = getExtensionManager().readWorkbenchInstallations()
      .find(item => item.installed && item.enabled && item.manifest.id === 'hbs.secretary')
    if (owner) return [...currentUsageRoutines(db, owner.id)].map(([key, { title }]) => ({ key, title }))
  } catch { /* Other rules work without a readable secretary installation. */ }
  return []
}

export function registerAgentUsageHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  ipcMain.handle(PREDICTION_USAGE_EVENT_CHANNEL, (event, requestId: unknown, action: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    recordPredictionUsage(requestId, action, undefined, getDb())
  })
  ipcMain.handle(AGENT_USAGE_READ_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const input = readFilters(payload)
    return reader.read(getDb(), input)
  })
  ipcMain.handle(usageGovernanceChannels.manage, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const command = parseCommand(payload)
    if (command.action === 'save' && command.policy.enabled && command.policy.action === 'limit' && command.policy.scope.executor === 'plugin') {
      const db = getDb()
      const { installationId, taskId } = command.policy.scope
      return import('../../services/extensions/background-store').then(({ registrations }) => {
        assertHostPinnedMainFrame(event, getWindow, location)
        if (!db.open || db !== getDb()) throw new Error('agent_usage_database_changed')
        if (!registrations().some(item => item.installationId === installationId && item.definition.id === taskId))
          throw new Error('agent_usage_task_unavailable')
        return manageUsage(db, command)
      })
    }
    if (command.action === 'read' && command.includeRoutines || command.action === 'save' && command.policy.enabled && command.policy.scope.routineKey) {
      const db = getDb()
      return routineChoices(db).then(routines => {
        assertHostPinnedMainFrame(event, getWindow, location)
        if (!db.open || db !== getDb()) throw new Error('agent_usage_database_changed')
        if (command.action === 'save' && !routines.some(item => item.key === command.policy.scope.routineKey)) {
          throw new Error('agent_usage_routine_unavailable')
        }
        return { ...manageUsage(db, command), routines }
      })
    }
    return manageUsage(getDb(), command)
  })
  ipcMain.handle(AGENT_USAGE_CLEAR_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (payload !== undefined) throw new TypeError('agent_usage_clear_scope_invalid')
    reader.clear(getDb())
  })
}
