// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import type { PromptSceneSource } from '@shared/runtime/runtimeContextLedgerContract'
import { captureUsageContext, type UsageContext } from '../../persistence/agent-usage-observer'
import { usageRoutineKey } from '../../persistence/agent-usage-ledger'
import type { AgentTaskDocument } from '../../persistence/database/agent-task-store'
import { getDb } from '../../persistence/database/app-database'
import { voiceDelegationForInput } from '../../voice/voice-delegated-turn'
import { getExtensionManager } from '../../extensions/extension-manager-instance'

interface DispatchSource {
  sessionId: string
  turnId?: string
  requestId?: string
  userMessageId?: string
  fromTurnId?: string
  goalId?: string
  metadata?: Record<string, unknown> | null
  workspacePath?: string
  plugin?: { extensionId: string; packageId: string; appId?: string }
  scene?: PromptSceneSource
  automatic?: boolean
  scheduledDelivery?: true
  task?: AgentTaskDocument
  manualCompaction?: boolean
}
const runKey = (session: string, turn: string) => JSON.stringify([session, turn])

/** Use the Host's admitted turn, installation and persisted queue receipts, never the active Renderer tab. */
export function chatUsageContext(source: DispatchSource): UsageContext | undefined {
  return captureUsageContext(() => {
    const { sessionId, turnId, requestId, metadata, task, plugin } = source
    if (!turnId) return
    const navigation = projectSessionIndexNavigationFields(metadata)
    if (navigation.sessionKind === 'ephemeral' || navigation.sessionKind === 'local_temporary') return
    const database = getDb()
    const runId = runKey(sessionId, turnId)
    const parentRunId = task ? runKey(task.parentSessionId, task.parentTurnId)
      : source.fromTurnId ? runKey(sessionId, source.fromTurnId) : undefined
    const secretary = hasSecretaryProfile(metadata)
    const extension = hasExtensionAgentProfile(metadata)
    const background = source.automatic || metadata?.secretaryBackground === true || metadata?.extensionBackground === true
    const context: UsageContext = {
      database, sessionId, runId, parentRunId, rootRunId: parentRunId ?? (source.goalId ? runKey(sessionId, source.goalId) : runId),
      executor: 'chat', origin: 'chat', mode: background ? 'background' : 'foreground', trigger: source.automatic ? 'continuation' : 'manual',
      workspacePath: secretary || extension ? null : source.workspacePath ?? navigation.workspacePath ?? null,
    }
    if (task) {
      const role = task.settings.subagent?.extensionAgent
      context.executor = 'agent'
      context.mode = 'background'
      context.trigger = 'delegation'
      context.operation = 'agent_task'
      context.packageId = role?.packageId
    } else if (extension) {
      context.executor = context.origin = 'plugin'
      context.operation = 'plugin_turn'
      context.trigger = 'unknown'
      context.packageId = plugin?.packageId ?? (typeof metadata?.extensionPackageId === 'string' ? metadata.extensionPackageId : undefined)
      context.installationId = plugin?.extensionId ?? (typeof metadata?.extensionInstallationId === 'string' ? metadata.extensionInstallationId : undefined)
      context.appId = plugin?.appId
    } else if (secretary) {
      context.executor = context.origin = 'secretary'
      context.packageId = 'hbs.secretary'
      context.installationId = getExtensionManager().readWorkbenchInstallations()
        .find(item => item.installed && item.enabled && item.manifest.id === 'hbs.secretary')?.id
      context.operation = metadata?.sessionProfile === 'secretary-specialist' ? 'specialist' : metadata?.sessionProfile === 'secretary-topic' ? 'topic' : 'chief'
      const slot = database.prepare('SELECT slot FROM secretary_sessions WHERE id=?').pluck().get(sessionId)
      if (typeof metadata?.secretaryRoutineId === 'string') {
        context.operation = context.trigger = 'routine'
        context.mode = 'background'
        if (context.installationId && typeof slot === 'string' && slot.startsWith('routine:run:')) {
          context.routineKey = usageRoutineKey(context.installationId, metadata.secretaryRoutineId)
        }
      } else if (slot === 'dream') {
        context.trigger = 'maintenance'
        context.operation = 'dream'
      } else if (typeof slot === 'string' && slot.startsWith('inbox:extension:')) {
        context.origin = 'plugin'
        context.trigger = 'plugin_event'
        context.operation = 'inbox'
      } else if (requestId?.startsWith('delegation:')) {
        const row = database.prepare('SELECT source,sourceTurn FROM secretary_delegations WHERE request=? AND target=?').get(requestId, sessionId) as { source: string; sourceTurn: string | null } | undefined
        if (row) {
          context.trigger = 'delegation'
          context.mode = 'background'
          if (row.sourceTurn) context.parentRunId = context.rootRunId = runKey(row.source, row.sourceTurn)
        }
      }
    } else if (source.scene) {
      // A selected workspace slot or assistant app owns this session. A mounted
      // tool alone has no scene and must never acquire its caller's usage.
      context.executor = context.origin = 'plugin'
      context.packageId = source.scene.packageId
      context.installationId = source.scene.extensionId
      context.appId = navigation.extensionAssistantApp?.appId
      context.operation = 'plugin_turn'
    }
    if (requestId?.startsWith('handoff:') && database.prepare("SELECT 1 FROM sqlite_master WHERE name='secretary_handoffs'").get()) {
      for (const item of database.prepare('SELECT source,turn,call FROM secretary_handoffs WHERE target=?').iterate(sessionId) as Iterable<{ source: string; turn: string; call: string }>) {
        const id = createHash('sha256').update(JSON.stringify([item.source, item.turn, item.call])).digest('hex')
        if (requestId !== 'handoff:' + id) continue
        context.parentRunId = context.rootRunId = runKey(item.source, item.turn)
        context.origin = 'secretary'
        context.trigger = 'delegation'
        context.operation = 'handoff'
        context.mode = 'background'
        break
      }
    }
    if (source.manualCompaction) {
      context.operation = 'manual_compaction'
      context.trigger = 'manual'
    } else if (voiceDelegationForInput(sessionId, source.userMessageId)) context.trigger = 'voice'
    else if (source.scheduledDelivery && requestId) {
      context.trigger = 'schedule'
      context.mode = 'background'
      context.rootRunId = runKey(sessionId, requestId)
    }
    return context
  })
}
