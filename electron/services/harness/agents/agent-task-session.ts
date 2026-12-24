// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { resolveAgentProfileFromIdentity } from '@shared/agents/agentAssetAssembly'
import { normalizeAgentProfiles, resolveDefaultAgentProfile } from '@shared/agents/agentProfiles'
import { extractAgentIdentity } from '@shared/agents/agentRuntimeAssembly'
import { readSubagentProfiles } from '@shared/agents/subagentProfiles'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { COMPUTER_USE_TOOL_NAMES } from '@shared/computer-use/computerUseTools'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { CONVERSATION_CONTEXT_POLICY_KEY } from '@shared/chat/conversationContextPolicy'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import { browserControlOwnsMcp } from '../../browser/browser-control-plugin'
import { loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import type { AgentTaskProfileOption } from '@shared/agents/agentTaskTools'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY, HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY } from '@shared/permissions/permissionProfiles'
import { loadConfig } from '../../config/config-store'
import { loadSubagentProfiles } from './subagent-configuration'
import {
  getDb,
  getSessionById,
  getSessionMetadata,
  getMessagesByIds,
  isSessionTrashedMetadata,
  patchMainSessionMetadataFields,
} from '../../persistence/database/app-database'
import { requireContextCompactionSessionHistoryState } from '../../persistence/database/context-compaction-schema'
import { createMainOwnedSession, normalizeRendererSafeSessionMetadata } from '../../persistence/main-owned-session-service'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY } from '../../persistence/database/session-branch-plain-projection'
import { getSessionHistoryLineageHead } from '../../persistence/database/session-history-lineage'
import { STORED_TEXT_SLOTS_MANIFEST_KEY } from '../../persistence/database/session-text-storage'
import { parseMetadata } from '../../persistence/database/startup-interrupted-message-recovery'
import { AgentTaskStore, type AgentTaskDocument, type AgentTaskSettings, type AgentTaskAuthorizationSource } from '../../persistence/database/agent-task-store'
import { issueAgentTaskScope, type AgentTaskScope, type AgentTaskScopeClaims } from './agent-task-authority'

interface PreparedAgentTaskStatements {
  readonly selectSessionRawMetadata: Database.Statement
  readonly selectHistoryHead: Database.Statement
  readonly selectRolloutOwner: Database.Statement
  readonly selectCompactionState: Database.Statement
  readonly selectAuthMessage: Database.Statement
  readonly selectChildRelation: Database.Statement
  readonly selectSecurityInstance: Database.Statement
}

interface CachedSessionMetadataSnapshot {
  readonly raw: string | null
  readonly admissible: boolean
  readonly rootPolicyJson: string
  readonly cacheAffinityRootSessionId: string | null
}

const preparedAgentTaskStatements = new WeakMap<Database.Database, PreparedAgentTaskStatements>()
const MAX_SESSION_METADATA_MEMO_ENTRIES = 64
const sessionMetadataSnapshotMemo = new Map<string, CachedSessionMetadataSnapshot>()

function getPreparedAgentTaskStatements(database: Database.Database): PreparedAgentTaskStatements {
  let statements = preparedAgentTaskStatements.get(database)
  if (!statements) {
    statements = {
      selectSessionRawMetadata: database.prepare('SELECT id, metadata FROM sessions WHERE id = ?'),
      selectHistoryHead: database.prepare(
        'SELECT session_id AS sessionId, current_rollout_id AS rolloutId FROM session_history_heads WHERE session_id = ?',
      ),
      selectRolloutOwner: database.prepare(
        'SELECT session_id AS sessionId FROM session_history_rollouts WHERE rollout_id = ?',
      ),
      selectCompactionState: database.prepare(
        'SELECT revision FROM context_compaction_session_history_state WHERE session_id = ?',
      ),
      selectAuthMessage: database.prepare(`
        SELECT role, content, timestamp,
          (instr(metadata, '"${STORED_TEXT_SLOTS_MANIFEST_KEY}":') > 0
            OR instr(metadata, '{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":') = 1) AS needsHydration
        FROM messages
        WHERE session_id = ? AND id = ?
        ORDER BY history_sequence ASC, rowid ASC
        LIMIT 1
      `),
      selectChildRelation: database.prepare(`
        SELECT id, root_session_id AS rootSessionId, parent_session_id AS parentSessionId, child_session_id AS childSessionId
        FROM agent_tasks
        WHERE child_session_id = ?
      `),
      selectSecurityInstance: database.prepare(`
        SELECT session_security_instances.instance_id AS instanceId
        FROM session_security_instances
        INNER JOIN sessions
          ON sessions.id = session_security_instances.session_id
        WHERE session_security_instances.session_id = ?
      `),
    }
    preparedAgentTaskStatements.set(database, statements)
  }
  return statements
}

function readVerifiedSessionMetadataSnapshot(
  statements: PreparedAgentTaskStatements,
  sessionId: string,
): CachedSessionMetadataSnapshot | null {
  const row = statements.selectSessionRawMetadata.get(sessionId) as { id: string; metadata: string | null } | undefined
  if (!row) {
    sessionMetadataSnapshotMemo.delete(sessionId)
    return null
  }
  const raw = row.metadata ?? null
  const cached = sessionMetadataSnapshotMemo.get(sessionId)
  if (cached && cached.raw === raw) {
    return cached
  }
  const metadata = parseMetadata(raw)
  const admissible = !isSessionTrashedMetadata(metadata)
    && !(
      metadata
      && Object.prototype.hasOwnProperty.call(
        metadata,
        SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
      )
    )
  const rootPolicyJson = JSON.stringify({
    profile: metadata?.[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY],
    seed: metadata?.[HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY],
    workspace: [
      metadata?.workContext,
      metadata?.preferredWorkspaceId,
      metadata?.preferredWorkspacePath,
      metadata?.preferredWorkspaceCollectionId,
      metadata?.preferredProjectPath,
      metadata?.preferredUseWorktree,
      metadata?.preferredExecEnvironment,
    ],
  })
  const marker = metadata?.[AGENT_TASK_METADATA_KEY]
  const markerRecord = marker && typeof marker === 'object' && !Array.isArray(marker)
    ? marker as Record<string, unknown>
    : null
  const cacheAffinityRootSessionId = markerRecord?.version === 1
    ? (typeof markerRecord.cacheAffinityId === 'string' && markerRecord.cacheAffinityId.trim())
      || (typeof markerRecord.rootSessionId === 'string' && markerRecord.rootSessionId.trim())
      || null
    : null
  const snapshot: CachedSessionMetadataSnapshot = {
    raw,
    admissible,
    rootPolicyJson,
    cacheAffinityRootSessionId,
  }
  sessionMetadataSnapshotMemo.delete(sessionId)
  sessionMetadataSnapshotMemo.set(sessionId, snapshot)
  while (sessionMetadataSnapshotMemo.size > MAX_SESSION_METADATA_MEMO_ENTRIES) {
    const oldest = sessionMetadataSnapshotMemo.keys().next().value
    if (typeof oldest !== 'string') break
    sessionMetadataSnapshotMemo.delete(oldest)
  }
  return snapshot
}

function readPreparedSecurityInstanceId(
  statements: PreparedAgentTaskStatements,
  sessionId: string,
): string | null {
  const row = statements.selectSecurityInstance.get(sessionId) as { instanceId?: unknown } | undefined
  return typeof row?.instanceId === 'string' && /^[0-9a-f]{32}$/u.test(row.instanceId)
    ? row.instanceId
    : null
}

function assertAuthorizationMessageCurrent(
  database: Database.Database,
  statements: PreparedAgentTaskStatements,
  source: AgentTaskAuthorizationSource,
): void {
  const head = statements.selectHistoryHead.get(source.sessionId) as { sessionId: string; rolloutId: string } | undefined
  const rollout = head
    ? statements.selectRolloutOwner.get(head.rolloutId) as { sessionId: string } | undefined
    : undefined
  if (!head || !rollout || rollout.sessionId !== source.sessionId) {
    getSessionHistoryLineageHead(database, source.sessionId)
  }
  if (!statements.selectCompactionState.get(source.sessionId)) {
    requireContextCompactionSessionHistoryState(database, source.sessionId)
  }
  const stored = statements.selectAuthMessage.get(source.sessionId, source.messageId) as {
    role?: unknown
    content?: unknown
    timestamp?: unknown
    needsHydration: 0 | 1 | null
  } | undefined
  // Packed and inherited rows carry storage placeholders instead of the user text.
  const user = stored?.needsHydration
    ? getMessagesByIds(source.sessionId, [source.messageId], { imageRead: 'text' }).find(message => message.id === source.messageId)
    : stored
  if (!user || user.role !== 'user' || user.content !== source.content || user.timestamp !== source.timestamp) {
    throw new Error('agent_task_user_source_changed')
  }
}

function validateNativeAgentTaskWithStatements(
  database: Database.Database,
  statements: PreparedAgentTaskStatements,
  task: AgentTaskDocument,
): CachedSessionMetadataSnapshot {
  const rootSnapshot = readVerifiedSessionMetadataSnapshot(statements, task.rootSessionId)
  if (!rootSnapshot?.admissible) throw new Error('agent_task_session_unavailable')
  if (task.parentSessionId !== task.rootSessionId) {
    const parentSnapshot = readVerifiedSessionMetadataSnapshot(statements, task.parentSessionId)
    if (!parentSnapshot?.admissible) throw new Error('agent_task_session_unavailable')
  }
  if (
    task.authorization.sessionId !== task.rootSessionId
    && task.authorization.sessionId !== task.parentSessionId
  ) {
    const authSnapshot = readVerifiedSessionMetadataSnapshot(statements, task.authorization.sessionId)
    if (!authSnapshot?.admissible) throw new Error('agent_task_session_unavailable')
  }
  assertAuthorizationMessageCurrent(database, statements, task.authorization)
  const owner = statements.selectChildRelation.get(task.childSessionId) as {
    id?: unknown
    rootSessionId?: unknown
    parentSessionId?: unknown
    childSessionId?: unknown
  } | undefined
  if (
    typeof owner?.id !== 'string'
    || !owner.id.trim()
    || owner.id !== task.id
    || owner.rootSessionId !== task.rootSessionId
    || owner.parentSessionId !== task.parentSessionId
    || typeof owner.childSessionId !== 'string'
    || !owner.childSessionId.trim()
  ) {
    throw new Error('agent_task_lineage_changed')
  }
  return rootSnapshot
}

export function assertAgentTaskSessionAvailable(sessionId: string): void {
  const database = getDb()
  const statements = getPreparedAgentTaskStatements(database)
  if (!readVerifiedSessionMetadataSnapshot(statements, sessionId)?.admissible) {
    throw new Error('agent_task_session_unavailable')
  }
}
export function assertAgentTaskAuthorization(source: AgentTaskAuthorizationSource): void {
  const database = getDb()
  const statements = getPreparedAgentTaskStatements(database)
  if (!readVerifiedSessionMetadataSnapshot(statements, source.sessionId)?.admissible) {
    throw new Error('agent_task_session_unavailable')
  }
  assertAuthorizationMessageCurrent(database, statements, source)
}
export function validateNativeAgentTask(task: AgentTaskDocument): void {
  const database = getDb()
  validateNativeAgentTaskWithStatements(database, getPreparedAgentTaskStatements(database), task)
}
/** Re-check this binding around sampling and tools; inherited policy changes retire this execution. */
export function bindNativeAgentTaskAuthority(task: AgentTaskDocument): () => void {
  const capturePolicy = () => {
    const database = getDb()
    const statements = getPreparedAgentTaskStatements(database)
    const rootSnapshot = validateNativeAgentTaskWithStatements(database, statements, task)
    const rootInstance = readPreparedSecurityInstanceId(statements, task.rootSessionId)
    const parentInstance = task.parentSessionId === task.rootSessionId
      ? rootInstance
      : readPreparedSecurityInstanceId(statements, task.parentSessionId)
    const current = loadConfig(['newSessionPermissionMode', 'newSessionPermissionProfileId'])
    return {
      rootInstance,
      parentInstance,
      rootPolicyJson: rootSnapshot.rootPolicyJson,
      defaultMode: current.newSessionPermissionMode,
      defaultProfileId: current.newSessionPermissionProfileId,
    }
  }
  const expected = capturePolicy()
  return () => {
    const actual = capturePolicy()
    if (
      actual.rootInstance !== expected.rootInstance
      || actual.parentInstance !== expected.parentInstance
      || actual.rootPolicyJson !== expected.rootPolicyJson
      || actual.defaultMode !== expected.defaultMode
      || actual.defaultProfileId !== expected.defaultProfileId
    ) {
      throw new Error('agent_task_parent_permissions_changed')
    }
  }
}

// Unstarted legacy nodes have no child settings yet. Use the workflow's model and
// reasoning, retaining the former tool scope without registering a new role.
function legacyControlSettings(settings: AgentTaskSettings, browser: boolean): AgentTaskSettings {
  const tools = [
    ...(browser ? ['browser', 'present_browser', 'web_search', 'web_fetch', 'view_image'] : COMPUTER_USE_TOOL_NAMES),
    'run_code', 'read_program_result', 'ask_user_question', 'skills_list', 'skills_read',
  ]
  return {
    ...settings,
    allowedTools: settings.allowedTools?.filter(name => tools.includes(resolveBuiltinToolLogicalName(name))) ?? tools,
    mcpServerIds: browser
      ? (settings.mcpServerIds ?? [HEADLESS_BROWSER_MCP_ID]).filter(id => id === HEADLESS_BROWSER_MCP_ID || browserControlOwnsMcp(id))
      : [],
  }
}

export function resolveNativeAgentTaskSettings(parent: AgentTaskScopeClaims, profileId?: string): AgentTaskSettings {
  if (profileId === undefined) return parent.settings
  const config = loadConfig(), profiles = normalizeAgentProfiles(config.agentProfiles)
  const subagent = loadSubagentProfiles(config, profiles).profiles.find(item => item.id === profileId)
  // An explicit profile, even a disabled one, takes precedence over legacy IDs.
  if (!subagent && parent.legacyWorkflow && (profileId === 'browser-operator' || profileId === 'desktop-operator')) {
    return legacyControlSettings(parent.settings, profileId === 'browser-operator')
  }
  const profile = profiles.find(item => item.id === subagent?.personaId && item.active)
  if (!subagent?.enabled || !profile || profile.backendType && profile.backendType !== 'native_agent') throw new Error('agent_task_native_profile_unavailable')
  const turns = subagent.contextTurns ?? 0
  const snapshot = turns
    ? (() => {
        const database = getDb()
        return database.transaction(() => loadHbsHarnessCoreSnapshotInDatabase(database, parent.parentSessionId))()
      })()
    : undefined
  // Carry complete, settled conversation turns only. Reasoning and Provider-private
  // data are not conversation text and never cross to another model.
  // Deduplicate shared inputMessageId across continuations (N18) in canonical transcript order.
  const completed = snapshot?.turns.filter(turn => turn.status === 'completed' && !turn.outcome && turn.id !== parent.parentTurnId).slice(-turns) ?? []
  const seenMessageIds = new Set<string>()
  const inheritedContext = completed.flatMap(turn => {
    const ids = new Set([turn.inputMessageId, ...(turn.steeringMessageIds ?? []), ...turn.outputMessageIds])
    const group = (snapshot?.messages ?? []).filter(message => {
      if (!ids.has(message.id) || seenMessageIds.has(message.id)) return false
      seenMessageIds.add(message.id)
      return true
    }).map(message => ({
      role: message.role,
      content: message.content,
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolResult ? { toolResult: message.toolResult } : {}),
    }))
    return group.length ? [group] : []
  })
  return { ...parent.settings, profileId: profile.id, subagent,
    ...(subagent.model ? { provider: subagent.model.provider, model: subagent.model.model } : {}),
    ...(subagent.thinkingTier ? { thinkingTier: subagent.thinkingTier } : {}),
    ...(inheritedContext.length ? { inheritedContext: JSON.stringify(inheritedContext) } : {}),
  }
}
export function readNativeAgentTaskProfiles(
  parent: Pick<AgentTaskSettings, 'provider' | 'model'>,
): { profiles: readonly AgentTaskProfileOption[]; profileError?: string } {
  const config = loadConfig(), personas = normalizeAgentProfiles(config.agentProfiles)
  let configured: ReturnType<typeof loadSubagentProfiles>
  try { configured = loadSubagentProfiles(config, personas) }
  catch (error) { return { profiles: [], profileError: error instanceof Error ? error.message : String(error) } }
  return { profiles: configured.profiles
    .filter(profile => profile.enabled && personas.some(persona => persona.id === profile.personaId && persona.active && (!persona.backendType || persona.backendType === 'native_agent')))
    .map(profile => ({ id: profile.id, name: profile.name, role: profile.description, provider: profile.model?.provider ?? parent.provider,
      ...(profile.model?.model ?? parent.model ? { model: profile.model?.model ?? parent.model } : {}),
      modelSource: profile.model ? 'subagent_profile' : 'parent_session',
      ...(profile.thinkingTier ? { thinkingTier: profile.thinkingTier } : {}), contextTurns: profile.contextTurns ?? 0 })) }
}
export function resolveSubagentCacheProfileKey(
  task: Pick<AgentTaskDocument, 'profileId' | 'parentSessionId' | 'settings'>,
  childMetadata?: Record<string, unknown> | null,
): string {
  let basePersonaId = task.profileId?.trim() || ''
  if (!basePersonaId) {
    try {
      const sourceMetadata = childMetadata ?? getSessionMetadata(task.parentSessionId) ?? {}
      const config = loadConfig(['agentProfiles'])
      const profiles = normalizeAgentProfiles(config.agentProfiles)
      const identity = extractAgentIdentity(sourceMetadata.agentConfig)
      const resolved = identity
        ? resolveAgentProfileFromIdentity(profiles, identity) ?? resolveDefaultAgentProfile(profiles)
        : resolveDefaultAgentProfile(profiles)
      if (resolved?.id.trim()) {
        basePersonaId = resolved.id.trim()
      }
    } catch {
      basePersonaId = ''
    }
  }
  const normalizedPersona = basePersonaId || 'default'
  const role = task.settings.subagent?.extensionAgent
  return role
    ? `${normalizedPersona}:plugin:${role.packageId}:${role.agentId}`
    : normalizedPersona
}

export function buildSubagentCacheAffinityId(
  rootSessionId: string,
  mode: 'fork' | 'subagent',
  profileId?: string,
  sourceSessionId?: string,
): string {
  if (mode === 'fork') {
    return sourceSessionId ? resolveSessionCacheAffinityId(sourceSessionId) : rootSessionId.trim()
  }
  const normalizedProfile = profileId?.trim() || 'default'
  return `${rootSessionId.trim()}:subagent:${normalizedProfile}`
}

export function updateNativeAgentTaskSessionCacheAffinity(
  childSessionId: string,
  cacheAffinityId: string,
): void {
  const existing = getSessionMetadata(childSessionId)
  const marker = existing?.[AGENT_TASK_METADATA_KEY]
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return
  const current = marker as Record<string, unknown>
  const trimmed = cacheAffinityId.trim()
  if (!trimmed || current.cacheAffinityId === trimmed) return
  patchMainSessionMetadataFields(childSessionId, {
    set: {
      [AGENT_TASK_METADATA_KEY]: {
        ...current,
        cacheAffinityId: trimmed,
      },
    },
  })
}

export function resolveSessionCacheAffinityId(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!trimmed) return sessionId
  try {
    const database = getDb()
    const rootSessionId = readVerifiedSessionMetadataSnapshot(
      getPreparedAgentTaskStatements(database),
      trimmed,
    )?.cacheAffinityRootSessionId
    if (rootSessionId) return rootSessionId
  } catch {
    // Fall back to the local session identifier when session storage is unavailable.
  }
  return trimmed
}

export function ensureNativeAgentTaskSession(task: AgentTaskDocument): void {
  validateNativeAgentTask(task)
  const existing = getSessionById(task.childSessionId)
  if (existing) {
    assertAgentTaskSessionAvailable(task.childSessionId)
    const marker = existing.metadata?.[AGENT_TASK_METADATA_KEY]
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)
      || (marker as Record<string, unknown>).version !== 1 || (marker as Record<string, unknown>).taskId !== task.id
      || (marker as Record<string, unknown>).parentSessionId !== task.parentSessionId
      || (marker as Record<string, unknown>).rootSessionId !== task.rootSessionId) throw new Error('agent_task_child_session_not_owned')
    return
  }
  const parent = getSessionMetadata(task.parentSessionId) ?? {}
  // Configuration, not history, queue/Goal state, Provider state or permission capabilities.
  const keys = ['workContext', 'preferredWorkspaceId', 'preferredWorkspacePath', 'preferredWorkspaceCollectionId', 'preferredProjectPath',
    'preferredUseWorktree', 'preferredExecEnvironment', 'workspaceSlot', 'extensionAssistantApp', 'sessionKind', 'agentConfig', 'runtimeContextPolicy', 'webSearchExecution']
  const metadata: Record<string, unknown> = Object.fromEntries(keys.filter(key => parent[key] !== undefined).map(key => [key, parent[key]]))
  if (task.profileId) {
    const config = loadConfig(), profiles = normalizeAgentProfiles(config.agentProfiles)
    let profile = profiles.find(item => item.id === task.profileId && item.active)
    // A stock worker accepted before the defaults upgrade can still be waiting
    // to create its child. Follow the migrated dispatch binding while retaining
    // that task's admitted model, reasoning, tools and authority.
    if (!profile && !profiles.some(item => item.id === task.profileId) && config.agentDefaultsVersion === 1
      && task.profileId === 'coder' && task.settings.subagent?.id === 'coder' && task.settings.subagent.personaId === 'coder') {
      const binding = readSubagentProfiles(config.subagentProfiles, profiles).profiles.find(item => item.id === 'coder')
      if (binding?.personaId === 'master') profile = profiles.find(item => item.id === 'master' && item.active && item.backendType === 'native_agent')
    }
    if (!profile) throw new Error('agent_task_native_profile_unavailable')
    // Normalized profiles contain optional TypeScript fields. Unlike Renderer
    // IPC input, this Main-to-Main path has not crossed JSON serialization.
    metadata.agentConfig = Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== undefined))
  }
  metadata.preferredBackendType = 'native_agent'
  if (task.isolation === 'worktree') metadata.preferredUseWorktree = true
  metadata.preferredApiProvider = task.settings.provider
  if (task.settings.model) metadata.preferredModelId = task.settings.model
  if (task.settings.thinkingTier !== undefined) metadata.preferredThinkingTier = task.settings.thinkingTier
  const defaultCacheAffinityId = buildSubagentCacheAffinityId(
    task.rootSessionId,
    'subagent',
    resolveSubagentCacheProfileKey(task, metadata),
  )
  getDb().transaction(() => {
    createMainOwnedSession({ title: task.title, initialMetadata: normalizeRendererSafeSessionMetadata(metadata), provisional: false }, { randomUuid: () => task.childSessionId })
    patchMainSessionMetadataFields(task.childSessionId, { set: { [AGENT_TASK_METADATA_KEY]: { version: 1, taskId: task.id,
      parentSessionId: task.parentSessionId, rootSessionId: task.rootSessionId, cacheAffinityId: defaultCacheAffinityId },
      ...(getSessionMetadata(task.parentSessionId)?.asyncToolSurfaceVersion === 'v2'
        ? { asyncToolSurfaceVersion: 'v2' as const }
        : {}),
      ...(task.settings.subagent?.inputBudgetTokens !== undefined ? { [CONVERSATION_CONTEXT_POLICY_KEY]: {
        version: 1, revision: `subagent:${task.id}`, inputBudgetTokens: task.settings.subagent.inputBudgetTokens,
      } } : {}),
    } })
  })()
}

export function createNativeAgentTaskScope(input: {
  sessionId: string; turnId: string; userMessageId: string; settings: AgentTaskSettings; goalId?: string; assertCurrent: () => void
}): AgentTaskScope {
  input.assertCurrent()
  const parent = new AgentTaskStore(getDb).findChild(input.sessionId)
  const user = parent ? undefined : getMessagesByIds(input.sessionId, [input.userMessageId])[0]
  if (!parent && user?.role !== 'user') throw new Error('agent_task_user_source_missing')
  const authorization = parent?.authorization ?? { sessionId: input.sessionId, messageId: user!.id, content: user!.content, timestamp: user!.timestamp }
  return issueAgentTaskScope({ parentSessionId: input.sessionId, parentTurnId: input.turnId, rootSessionId: parent?.rootSessionId ?? input.sessionId,
    authorization, settings: input.settings, ...(input.goalId ?? parent?.goalId ? { goalId: input.goalId ?? parent?.goalId } : {}),
    assertCurrent: () => { input.assertCurrent(); assertAgentTaskSessionAvailable(input.sessionId); assertAgentTaskAuthorization(authorization) },
  })
}
