// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isJsonObject, type HarnessExternalContext, type HarnessModelUsage } from '@hongbaoshu/harness-core'
import type { HbsExtensionAgentEvent, HbsExtensionAgentTurnUsage, HbsExtensionAgentTurnRequest, HbsPluginSessionProfile } from '@hongbaoshu/frontend-api/plugin'
import { appActor, clearAppMemory, hasAppMemory, type AppOwner } from '../harness/memory/app-instances'
import { appSubject, memoryFingerprint } from '../harness/memory/memory-library'
import type { HbsExtensionAgentChapterReport, HbsExtensionAgentContextReport } from '@hongbaoshu/frontend-api/plugin'
import { extensionHistory, extensionActivity, extensionRequestIndex } from './extension-agent-context'
import { decodeExtensionContextBlocks } from './extension-context-blocks'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { createSession, getDb, getSessionMetadata, patchMainSessionMetadataFields, resolveDatabasePath } from '../persistence/database/app-database'
import { isExtensionRecord } from './extension-manifest'
import { pluginMcpId } from './extension-mcp'
import { mediaMime, openPluginMedia, safeMediaName } from './extension-plugin-service-bridge'

import { changeSessionLifecycle, deleteScopedSessions, sessionLifecycle } from '../session-operations/scoped-session-lifecycle'

interface TurnScope {
  selectionKey?: string
  appId: string
  installedAt: string
  root: string; extensionId: string; packageId: string; serverKeys: readonly string[]; promptModuleKeys: readonly string[]; signal: AbortSignal
  skillKeys?: readonly string[]
  sessionProfiles?: readonly HbsPluginSessionProfile[]
  extensionName?: string
  assertCurrent(): void
  publish(event: HbsExtensionAgentEvent): void
}
interface TurnReceipt { text: string; usage?: HbsExtensionAgentTurnUsage; finishReason?: string }
type AgentDispatch = (sessionId: string, turnId: string, request: HbsExtensionAgentTurnRequest, attachments: ChatUserTurnDraftAttachment[],
  metadata: Record<string, unknown>, signal: AbortSignal) => Promise<string | TurnReceipt>
let dispatch: AgentDispatch | undefined
let stop: ((sessionId: string) => Promise<unknown>) | undefined
export function bindExtensionAgentDispatch(run: AgentDispatch, cancel: NonNullable<typeof stop>) {
  dispatch = run
  stop = cancel
}

interface ActiveExtensionTurn {
  scope: TurnScope; sessionKey: string; turnId: string; request: HbsExtensionAgentTurnRequest
  context: HarnessExternalContext[]; usage: Map<string, HarnessModelUsage>; finishReason?: string
  prepareActivity: ReturnType<typeof extensionActivity>
  actor?: ReturnType<typeof appActor>
  cancel(): Promise<void>; done: Promise<void>
}
const active = new Map<string, ActiveExtensionTurn>()
registerAppShutdownActivity(sink => {
  for (const [sessionId, turn] of active) sink.operation(turn.request, sessionId)
})
const turns = new Map<string, ActiveExtensionTurn>()

export function retireStaleActorTurns(owner:AppOwner) {
  for (const turn of active.values()) {
    const { actor } = turn
    if (turn.scope.extensionId === owner.id && turn.scope.appId === owner.appId && turn.scope.installedAt === owner.installedAt
      && actor && (!actor.onTimeline() || !actor.memoryCurrent())) {
      void turn.cancel().catch(error => console.warn('[Extension] Retire stale actor turn',error))
    }
  }
}
export function extensionAgentTurnState(id: string, turnId?: string) {
  const turn = active.get(id)
  return turn && turn.turnId === turnId ? turn : undefined
}
export function extensionTurnUsage(samples: ReadonlyMap<string, HarnessModelUsage>): HbsExtensionAgentTurnUsage | undefined {
  const sum: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } = {}
  for (const sample of samples.values()) for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
    if (sample[key] !== undefined) sum[key] = (sum[key] ?? 0) + sample[key]
  }
  return Object.keys(sum).length ? sum : undefined
}
const starting = new Set<string>()
export function extensionAgentStream(sessionId: string, turnId: string | undefined, change: { delta?: string; toolName?: string }) {
  const turn = active.get(sessionId)
  if (!turn || turn.turnId !== turnId) return
  turn.scope.publish({ type: change.toolName ? 'tool_call' : 'text_delta', sessionKey: turn.sessionKey, turnId: turn.turnId, ...change })
}

function sessionKey(raw: unknown) {
  if (typeof raw !== 'string' || !/^[a-zA-Z0-9._:-]{1,120}$/u.test(raw)) throw new Error('Invalid extension session key.')
  return raw
}

function ownedSessions(installation: string, key?: string, owner?: string, actor?: string, target?:string) {
  const db = getDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='extension_agent_sessions'").get()) return []
  const query = 'SELECT sessionId, sessionKey FROM extension_agent_sessions WHERE installationId=?'
  const rows = target !== undefined ? db.prepare(query+' AND sessionId=?').all(installation,target)
    : key === undefined ? db.prepare(query).all(installation)
    : db.prepare(query+' AND sessionKey=?').all(installation,key)
  return rows.flatMap((row: unknown) => {
    if (!isExtensionRecord(row) || typeof row.sessionId !== 'string') throw new Error('Invalid stored plugin session.')
    const metadata = getSessionMetadata(row.sessionId)
    if (!hasExtensionAgentProfile(metadata) || metadata?.extensionInstallationId !== installation || metadata.extensionSessionKey !== row.sessionKey)
      throw new Error('Stored plugin session ownership changed.')
    if (owner && metadata.extensionAgentOwner !== owner) return []
    if (actor !== undefined && memoryFingerprint(metadata.extensionAgentScope ?? null) !== actor) return []
    return [row.sessionId]
  })
}
async function retireSessions(extensionId: string, key?: string) {
  const ids = ownedSessions(extensionId, key)
  for (const id of ids) {
    const running = active.get(id)
    if (running) { await running.cancel(); await running.done }
    const { deleteSessionCompletely } = await import('../session-operations/session-deletion')
    await deleteSessionCompletely(id)
  }
}
export function hasExtensionAgentSessions(extensionId: string) {
  return existsSync(resolveDatabasePath()) && (ownedSessions(extensionId).length > 0 || hasAppMemory(getDb(),extensionId))
}
export async function clearExtensionAgentSessions(extensionId: string) {
  if (hasExtensionAgentSessions(extensionId)) {
    await retireSessions(extensionId)
    clearAppMemory(getDb(),extensionId)
  }
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string' && Boolean(item.trim()))) throw new Error(`Invalid ${field}.`)
  return [...new Set(value.map(item => item.trim()))]
}

export function extensionAgentTurnContext(sessionId: string, turnId?: string): readonly HarnessExternalContext[] {
  const turn = active.get(sessionId)
  if (!turn || turn.turnId !== turnId) return []
  if (turn.actor && (!turn.actor.onTimeline() || !turn.actor.memoryCurrent())) return []
  return turn.context
}

function decodeTurn(value: unknown, scope: TurnScope): HbsExtensionAgentTurnRequest {
  if (!isExtensionRecord(value)) throw new Error('Invalid agent turn.')
  const key = sessionKey(value.sessionKey)
  if ('fresh' in value) throw new Error('Use history to select an activity or chapter.')
  const history = extensionHistory(value.history)
  if (value.ephemeral && value.history !== undefined) throw new Error('Ephemeral turns have no history.')
  const { roleInstructions, inputText, title, mediaFiles, modelId, thinkingTier, allowWebSearch, sessionProfileId } = value
  const profile = scope.sessionProfiles?.find(item => item.id === sessionProfileId)
  if (sessionProfileId !== undefined && (typeof sessionProfileId !== 'string' || !profile)) throw new Error('Invalid or foreign session profile.')
  const moduleKeys = scope.promptModuleKeys, keys = scope.serverKeys
  const promptModules = stringList(value.promptModules, 'promptModules')
  const mcpServers = stringList(value.mcpServers, 'mcpServers') ?? profile?.mcpServers?.filter(key => keys.includes(key)) ?? keys
  const allowedMcpTools = stringList(value.allowedMcpTools, 'allowedMcpTools') ?? profile?.allowedMcpTools
  const tags = [...new Set([...profile?.defaultTags ?? [], ...stringList(value.tags, 'tags') ?? []])]
  if (tags.some(tag => /[\0\r\n]/u.test(tag))) throw new Error('Invalid tags.')
  const contextBlocks = decodeExtensionContextBlocks(value.contextBlocks)
  const { envelopeMode, ephemeral, modelTier, responseJsonSchema, sampling } = value
  if (envelopeMode !== undefined && envelopeMode !== 'collab' && envelopeMode !== 'autonomous' && envelopeMode !== 'bare'
    || ephemeral !== undefined && typeof ephemeral !== 'boolean'
    || modelTier !== undefined && modelTier !== 'fast' && modelTier !== 'balanced' && modelTier !== 'deep'
    || responseJsonSchema !== undefined && !isJsonObject(responseJsonSchema)) throw new Error('Invalid agent turn options.')
  if (sampling !== undefined && (!isExtensionRecord(sampling) || Object.entries(sampling).some(([name, v]) =>
    !['temperature', 'topP', 'maxOutputTokens'].includes(name) || typeof v !== 'number' || !Number.isFinite(v)
    || name === 'maxOutputTokens' && (!Number.isSafeInteger(v) || v <= 0)))) throw new Error('Invalid sampling parameters.')
  const requestedSkills = stringList(value.skills, 'skills') ?? []
  if (requestedSkills.some(id => !scope.skillKeys?.includes(id) || profile?.skills && !profile.skills.includes(id))) throw new Error('Invalid or foreign skill.')
  const skills = [...new Set([...profile?.skills?.filter(id => scope.skillKeys?.includes(id)) ?? [], ...requestedSkills])]
  if (promptModules?.some(id => !moduleKeys.includes(id))) throw new Error('Invalid or foreign prompt module.')
  if (roleInstructions !== undefined && typeof roleInstructions !== 'string' || roleInstructions === undefined && !profile && !promptModules?.length && !ephemeral && envelopeMode !== 'bare'
    || typeof inputText !== 'string' || title !== undefined && typeof title !== 'string'
    || allowWebSearch !== undefined && typeof allowWebSearch !== 'boolean'
    || modelId !== undefined && typeof modelId !== 'string' || thinkingTier !== undefined && (typeof thinkingTier !== 'string' || !['off','low','mid','high','xhigh','max'].includes(thinkingTier))
    || mediaFiles !== undefined && (!Array.isArray(mediaFiles) || !mediaFiles.every(v => typeof v === 'string'))
    || mcpServers.some(id => !keys.includes(id))) throw new Error('Invalid agent configuration or foreign service.')
  return { envelopeMode, ephemeral, modelTier, responseJsonSchema, sampling, skills, sessionKey: key, roleInstructions, sessionProfileId, tags, allowedMcpTools, contextBlocks,
    promptModules: [...new Set([...profile?.promptModules?.filter(id => moduleKeys.includes(id)) ?? [], ...promptModules ?? []])],
    inputText, title, ...(ephemeral ? {} : {history}), mediaFiles, mcpServers: mcpServers.filter(id => !profile?.mcpServers || profile.mcpServers.includes(id)), modelId, thinkingTier: thinkingTier as HbsExtensionAgentTurnRequest['thinkingTier'], allowWebSearch }
}

export async function requestExtensionAgentTurn(scope: TurnScope, raw: unknown) {
  if (!isExtensionRecord(raw)) throw new Error('Invalid agent request.')
  const app = {id:scope.extensionId,installedAt:scope.installedAt,appId:scope.appId}
  const owner = appSubject(app,app.appId)
  const bound = (turn:ActiveExtensionTurn) => turn.scope.extensionId === scope.extensionId &&
    turn.scope.appId === scope.appId && turn.scope.installedAt === scope.installedAt
  const preview = raw.type === 'agent-runtime:context'
  const input = preview || raw.type === 'agent-runtime:run-turn' ? raw.request : undefined
  if ((preview || raw.type === 'agent-runtime:run-turn') && !isExtensionRecord(input)) throw new Error('Invalid turn context.')
  const options = isExtensionRecord(input) ? input : undefined
  const actor = options?.scope === undefined ? undefined : appActor(getDb(),app,options.scope)
  if (!preview && options?.sessionId !== undefined) throw new Error('Select a session key for inference.')
  if (options?.memoryBudget !== undefined && !actor) throw new Error('A memory budget requires a subject.')
  if (actor && options?.roleInstructions !== undefined) throw new Error('The subject card is fixed for this instance.')
  const actorKey = memoryFingerprint(actor?.scope ?? null)
  const request = raw.type === 'agent-runtime:run-turn' ? {
    ...decodeTurn(actor ? { ...options,roleInstructions:actor.card.roleInstructions } : input, scope),
    ...(actor && {scope:actor.scope}),
  } : undefined
  if (raw.type === 'agent-runtime:abort-turn') {
    const key = raw.sessionKey === undefined ? undefined : sessionKey(raw.sessionKey)
    if (raw.turnId !== undefined) {
      if (typeof raw.turnId !== 'string' || !raw.turnId.trim()) throw new Error('Invalid turnId.')
      const turn = turns.get(raw.turnId)
      if (turn && bound(turn) && (key === undefined || turn.sessionKey === key)) await turn.cancel()
    } else {
      if (!key) throw new Error('Expected a sessionKey or turnId.')
      if (starting.has(JSON.stringify([owner,actorKey,key]))) throw new Error('Agent session is changing.')
      const matches = [...active.values()].filter(turn => bound(turn) && turn.sessionKey === key)
      if (matches.some(turn => turn.request.scope)) throw new Error('Select a scoped turn by turnId.')
      const durable = matches.find(turn => !turn.request.ephemeral)
      if (!durable && matches.length > 1) throw new Error('Select the concurrent turn by turnId.')
      await (durable ?? matches[0])?.cancel()
    }
    return null
  }
  if (raw.type === 'agent-runtime:list-sessions') {
    const state = raw.state ?? 'active'
    if (!['all','archived','trashed','active'].includes(String(state)) || raw.query !== undefined && typeof raw.query !== 'string') throw new Error('Invalid session filter.')
    const query = raw.query?.trim().toLowerCase() ?? ''
    const items = ownedSessions(scope.extensionId,undefined,owner).map(id => {
      const meta = getSessionMetadata(id)
      return { ...sessionLifecycle(id), sessionKey:sessionKey(meta?.extensionSessionKey),scope:meta?.extensionAgentScope }
    })
    return { items: items.filter(item => (state === 'all' || item.state === state) && (item.title + ' ' + item.sessionKey).toLowerCase().includes(query)).sort((a,b) => b.updatedAt-a.updatedAt) }
  }
  if (preview) {
    if (options?.sessionId !== undefined) {
      const id = options.sessionId
      if (options.sessionKey !== undefined || options.history !== undefined || options.memoryBudget !== undefined)
        throw new Error('A chapter query cannot include preview options.')
      if (typeof id !== 'string' || !ownedSessions(scope.extensionId,undefined,owner,actorKey,id).includes(id))
        throw new Error('Unknown extension session.')
      const state = sessionLifecycle(id).state
      if (state === 'trashed') throw new Error('Unknown extension session.')
      return {sessionId:id,state,requests:extensionRequestIndex(id).requests} satisfies HbsExtensionAgentChapterReport
    }
    const key = sessionKey(options?.sessionKey)
    const id = ownedSessions(scope.extensionId,key,owner,actorKey).find(id => sessionLifecycle(id).state === 'active')
    const history = extensionHistory(options?.history)
    const {requests,lastEpoch} = extensionRequestIndex(id)
    const retired = actor && lastEpoch !== undefined && actor.epoch !== lastEpoch && history !== 'new-chapter'
    return {sessionId:id,requests,preview:{history:retired ? 'restart' : history,
      ...(retired && {restartReason:'memory'}),
      ...(actor && {cardVersion:actor.card.cardVersion,memory:actor.select(options?.memoryBudget)})}} satisfies HbsExtensionAgentContextReport
  }
  let targetId: string | undefined
  if (!request && raw.sessionId !== undefined) {
    if (typeof raw.sessionId !== 'string' || !ownedSessions(scope.extensionId,undefined,owner,undefined,raw.sessionId).includes(raw.sessionId)) throw new Error('Unknown extension session.')
    targetId = raw.sessionId
  }
  if (targetId && raw.sessionKey !== undefined) throw new Error('Select one session identifier.')
  const namespace = targetId ? memoryFingerprint(getSessionMetadata(targetId)?.extensionAgentScope ?? null) : actorKey
  const key = request?.sessionKey ?? sessionKey(raw.sessionKey ?? (targetId && getSessionMetadata(targetId)?.extensionSessionKey))
  const turnId = randomUUID()
  const lock = request?.ephemeral ? turnId : JSON.stringify([owner,namespace,key])
  if (request && (isAppShutdownCommitted() || !dispatch || !stop)) throw new Error('Agent runtime unavailable.')
  if (starting.has(lock)) throw new Error('Agent session is changing.')
  starting.add(lock)
  const releaseActivity = request && registerAppShutdownActivity(sink => sink.operation(request))
  try {
    const ids = request?.ephemeral ? [] : ownedSessions(scope.extensionId,key,owner,namespace)
    const existing = ids.find(id => sessionLifecycle(id).state === 'active')
    if (!request) {
      const operation = ({
        'agent-runtime:archive-session': 'archive', 'agent-runtime:unarchive-session': 'unarchive',
        'agent-runtime:trash-session': 'trash', 'agent-runtime:restore-session': 'restore', 'agent-runtime:delete-session': 'delete',
      } as Record<string,string>)[String(raw.type)]
      if (operation !== 'delete' && operation !== 'archive' && operation !== 'unarchive' && operation !== 'trash' && operation !== 'restore') throw new Error('Unknown session operation.')
      const candidates = ids.filter(id => operation === 'restore' ? sessionLifecycle(id).state === 'trashed' :
        operation === 'unarchive' ? sessionLifecycle(id).state === 'archived' : true)
      const id = targetId ?? (existing && candidates.includes(existing) ? existing : candidates.length === 1 ? candidates[0] : undefined)
      if (!id || !ids.includes(id)) {
        throw new Error('Select an owned session by sessionId.')
      }
      const running = active.get(id)
      if (running) { await running.cancel(); await running.done }
      scope.assertCurrent()
      if (!ownedSessions(scope.extensionId,key,owner,namespace).includes(id)) throw new Error('Session ownership changed.')
      if (operation === 'delete') await deleteScopedSessions([id])
      else {
        if (existing && existing !== id && (operation === 'unarchive' || operation === 'restore' && sessionLifecycle(id).archivedAt === null)) throw new Error('Session key already active.')
        changeSessionLifecycle(id, operation)
      }
      return null
    }
    const newChapter = request.history === 'new-chapter'
    if (!newChapter && existing && getSessionMetadata(existing)?.extensionModelScope !== scope.selectionKey) {
      throw new Error('The requested session belongs to a different model selection scope.')
    }
    if (existing && active.has(existing)) throw new Error('A turn is already running.')
    const attachments: ChatUserTurnDraftAttachment[] = []
    for (const file of request.mediaFiles ?? []) {
      const name = safeMediaName(file), mimeType = mediaMime(name)
      if (!mimeType?.startsWith('image/')) throw new Error('Agent attachments must be images.')
      const { handle } = await openPluginMedia(scope.root, scope.extensionId, name)
      try { attachments.push({ type: 'image', name, mimeType, content: (await handle.readFile()).toString('base64') }) }
      finally { await handle.close() }
    }
    const assertCanStart = () => {
      scope.assertCurrent()
      if (isAppShutdownCommitted()) throw new Error('Agent runtime unavailable.')
    }
    assertCanStart()
    actor?.assertCurrent()
    const memory = actor?.select(options?.memoryBudget)
    const id = request.ephemeral ? turnId : (!newChapter && existing) || randomUUID()
    const metadata = { sessionProfile: 'extension-agent', workspaceContext: 'disabled', extensionInstallationId: scope.extensionId,
      extensionAgentAppId:scope.appId,extensionAgentOwner:owner,
      ...(actor && {extensionAgentScope:actor.scope}),
      extensionPackageId: scope.packageId, extensionSessionKey: key, extensionBackground: true, extensionRoleInstructions: request.roleInstructions ?? '',
      ...(scope.selectionKey && { extensionModelScope: scope.selectionKey }),
      extensionPromptModules: request.promptModules,
      extensionSessionTags: request.tags, ...(request.skills?.length && { extensionSkills: request.skills }),
      ...(request.envelopeMode && { extensionEnvelopeMode: request.envelopeMode }),
      ...(request.sessionProfileId && { extensionSessionProfileId: request.sessionProfileId }),
      ...(request.allowedMcpTools && { extensionAllowedMcpTools: request.allowedMcpTools }),
      extensionAllowWebSearch: request.allowWebSearch === true, extensionMcpServers: (request.mcpServers ?? []).map(server => pluginMcpId(scope.extensionId, server)) }
    if (!request.ephemeral) getDb().transaction(() => {
      if (existing && newChapter) changeSessionLifecycle(existing,'archive')
      if (!existing || newChapter) createSession({ id, title: request.title || key, createdAt: Date.now(), updatedAt: Date.now(),
        hbsHarnessCoreSessionProfileSeed: 'core_v1', harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
      patchMainSessionMetadataFields(id, { set: metadata, remove: [
        ...request.skills?.length ? [] : ['extensionSkills'],
        ...request.envelopeMode ? [] : ['extensionEnvelopeMode'],
        ...request.sessionProfileId ? [] : ['extensionSessionProfileId'],
        ...request.allowedMcpTools ? [] : ['extensionAllowedMcpTools'],
      ] })
      if (!existing || newChapter) {
        const db = getDb()
        db.exec('CREATE TABLE IF NOT EXISTS extension_agent_sessions (installationId TEXT NOT NULL, sessionKey TEXT NOT NULL, sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE)')
        db.prepare('INSERT INTO extension_agent_sessions (installationId,sessionKey,sessionId) VALUES (?,?,?)').run(scope.extensionId, key, id)
      }
    })()
    let cancelled = false
    const controller = new AbortController()
    const cancel = async () => {
      if (cancelled) return
      cancelled = true
      controller.abort()
      if (!request.ephemeral) await stop?.(id)
    }
    const onAbort = () => { void cancel().catch(() => {}) }
    const assertLive = () => {
      controller.signal.throwIfAborted()
      actor?.assertCurrent()
    }
    const publish = (event:HbsExtensionAgentEvent) => {
      if (actor) {
        if (!actor.onTimeline()) return
        if (!actor.memoryCurrent()) {
          // Settle a live caller without forwarding stale model text or provider errors.
          if (event.type === 'turn_failed' || event.type === 'turn_completed') scope.publish({
            type:'turn_failed',sessionKey:key,turnId,scope:actor.scope,error:'Subject memory access changed.',
          })
          return
        }
        scope.publish({...event,scope:actor.scope})
      } else scope.publish(event)
    }
    const run = dispatch!
    const done = Promise.resolve().then(async () => {
      scope.signal.throwIfAborted()
      if (cancelled) throw new Error('Plugin agent turn cancelled.')
      scope.assertCurrent()
      assertLive()
      const text = await run(id, turnId, request, attachments, metadata, controller.signal)
      assertLive()
      return text
    })
      .then(result => {
        const usage = extensionTurnUsage(turn.usage)
        publish({ type: 'turn_completed', sessionKey: key, turnId, ...(usage && { usage }), ...(turn.finishReason && { finishReason: turn.finishReason }),
          ...(typeof result === 'string' ? { text: result } : result) })
      },
        error => publish({ type: 'turn_failed', sessionKey: key, turnId, error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { turns.delete(turnId); active.delete(id); scope.signal.removeEventListener('abort', onAbort) })
    const scene = { extensionId: scope.extensionId, packageId: scope.packageId, extensionName: scope.extensionName ?? scope.packageId,
      ...(request.sessionProfileId && { sessionProfileId: request.sessionProfileId }) }
    const context = (request.contextBlocks ?? []).map((block): HarnessExternalContext => ({
      id: `plugin-context:${scope.extensionId}:${block.id}`, label: block.title, content: [{ type: 'text', text: block.content }],
      metadata: { pluginContext: { id: block.id, title: block.title, scene }, placement: block.placement ?? 'user-turn-tail' },
    }))
    if (actor && memory?.text) context.push({
      id:'plugin-memory:'+actor.subject,label:'角色私有记忆',
      content:[{type:'text',text:memory.text}],
      metadata:{placement:'runtime-context'},
    })
    const turn: ActiveExtensionTurn = { scope:{...scope,publish,assertCurrent() { scope.assertCurrent(); assertLive() }},
      actor,sessionKey:key,turnId,cancel,done,context,request,usage:new Map(),
      prepareActivity:extensionActivity(turnId,request.history,assertLive,memory,actor?.epoch) }
    turns.set(turnId, turn)
    active.set(id, turn)
    scope.signal.addEventListener('abort', onAbort, { once: true })
    publish({ type: 'turn_started', sessionKey: key, turnId })
    return { sessionKey: key, turnId }
  } finally { releaseActivity?.(); starting.delete(lock) }
}

export function extensionAgentAssembly(metadata: Record<string, unknown>, ownedKeys: readonly string[]) {
  if (!hasExtensionAgentProfile(metadata)) throw new Error('Invalid agent profile.')
  const owner = String(metadata.extensionInstallationId)
  const servers = new Set(ownedKeys.map(key => pluginMcpId(owner, key)))
  const requested = metadata.extensionMcpServers
  if (!Array.isArray(requested) || !requested.every(id => typeof id === 'string' && servers.has(id))) throw new Error('Extension service grant expired.')
  return { tools: metadata.extensionAllowWebSearch === true ? ['web_search'] : [], mcp: requested as string[],
    persona: typeof metadata.extensionRoleInstructions === 'string' ? metadata.extensionRoleInstructions : '', selfState: '', enabledSkills: stringList(metadata.extensionSkills, 'skills') ?? [] }
}
