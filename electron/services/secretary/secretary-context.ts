// SPDX-License-Identifier: MPL-2.0
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { sessionCacheRoute } from '@shared/providers/promptCacheOptions'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { loadConfig, withPromptPreviewConfig } from '../config/config-store'
import { redactWorkValue } from '../connections/account-oauth'
import { projectAuxiliaryInstructions } from '../harness/context/agent-context-preview'
import { activityGroups } from '../harness/sessions/conversation-activity'
import { projectPromptContextDeclarations } from '../harness/prompts/draft-prompt-context'
import { readRetainedPromptReadback } from '../harness/prompts/prompt-readback'
import { sessionLedgerAssembly } from '../harness/context/runtime-context-ledger'
import { previewPermissionPrompt } from '../harness/prompts/runtime-permission-prompt'
import { getSessionMetadata } from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_TURNS_TABLE, HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { HbsHarnessStorageSessionDecodeError, withVerifiedCoreSnapshot } from '../persistence/database/hbs-harness-storage'
import { readModelDirectory } from '../providers/catalog/model-directory'
import { roleMemory } from './secretary-memory'
import { planSecretaryActivity, secretaryReadVersion } from './secretary-activity'
import { suppressedMessages } from './secretary-memory-history'
import { declarationRef, displayText, readRequestParts, segmentRef } from './secretary-request-receipt'
import { conversationModels, type secretaryRoute } from './secretary-routing'
import { followUp, secretaryEffectiveApprovalMode } from './secretary-runtime'
import { readSecretaryEvidence } from './secretary-evidence'
import { secretaryTurnBodies } from './secretary-im'
import type { SecretaryStore } from './secretary-store'
import { record, required } from './secretary-validation'
import { secretaryModelToolName } from './secretary-tool-disclosure'

type Selection = () => ReturnType<typeof secretaryRoute>
function runtime(id: string, select: Selection) {
  const metadata = getSessionMetadata(id) ?? {}
  const selection = select()
  const chosen = createSessionExecutionRoute({ backendType: 'native_agent', model: selection.preferredModelId,
    apiProvider: selection.preferredApiProvider })
  const route = { model: chosen?.model ?? null, apiProvider: chosen?.apiProvider ?? null, backendType: 'native_agent' }
  const { workspacePath, runtimeAssembly: assembly } = sessionLedgerAssembly({ sessionId: id, ...route },metadata,true)
  if (!assembly?.secretarySession) throw new Error('当前角色装配不可用。')
  return { selection,route,assembly,workspacePath }
}
function declarations(id: string, select: Selection) {
  const { selection,route,assembly,workspacePath } = runtime(id,select)
  const config = loadConfig()
  const permissionPrompt = workspacePath ? previewPermissionPrompt(workspacePath,config) : undefined
  const projected = projectPromptContextDeclarations(route,assembly,workspacePath,config,{ sessionId:id,permissionPrompt })
  return { config, selection, route, assembly, workspacePath, projected, permissionPrompt }
}

function preview(store: SecretaryStore, id: string, select: Selection, session: HarnessSessionSnapshot | null, slot:string) {
  const { config, selection, route, assembly, workspacePath, projected, permissionPrompt } = declarations(id,select)
  const provider = route.apiProvider ?? '', model = route.model ?? ''
  const channel = config.providers[provider]
  const protocol = sessionCacheRoute(provider,model,channel)?.protocol
  const profile = store.profile()
  const routing = conversationModels('secretary:' + (slot.startsWith('topic:') ? 'topic:' + id : slot), undefined)
  const latest = store.db.prepare(`SELECT request, json_extract(details,'$.route.capacity') AS capacity,at
    FROM secretary_context_requests WHERE session=? AND purpose='answer' ORDER BY at DESC,rowid DESC LIMIT 1`).get(id)
  const { duration, plan, state, cold, refresh, role, timing, prefix } = planSecretaryActivity({
    sessionId:id, selected:projected.allowedTools, permitted:assembly.permittedTools, provider, model, protocol, channel,
    background:false, mcp:assembly.selectedMcpServerIds, state:assembly.promptParts.selfState,
  }, { session, inputId:'', turnId:'', continuing:false, recovered:false })
  const auxiliary = projectAuxiliaryInstructions(assembly,config,workspacePath)
  const last = session?.contextCheckpoints.at(-1)
  const groups = session ? activityGroups(session) : []
  const retained = !plan.rebuild && session ? session.messages.slice(last?.sourceMessageCount ?? 0)
    .filter(message => message.modelVisibility !== 'history_only') : []
  const inherited = retained.map(message => ({
    id:message.id, role:message.role, at:message.createdAt, tool:message.toolResult?.toolName,
    media:message.content.flatMap(part => part.type === 'text' ? [] : [part.source.mediaType ?? part.type]),
  }))
  const describe = (tool: Parameters<typeof declarationRef>[0]) => ({
    ...declarationRef(tool), body:displayText(JSON.stringify(tool,null,2)),
  })
  const policy = role?.settings
  const segments = projected.effectivePromptSegments.map(item => ({ ...segmentRef(item), body:displayText(item.content) }))
  const declarationsList = projected.definitions.map(describe)
  return { ok:true, kind:'preview', sessionId:id, generatedAt:Date.now(), provider, model, protocol,
    contextWindow:readModelDirectory(config,provider).find(row => row.model === model)?.contextWindow,
    tier:selection.preferredThinkingTier, approvalMode:secretaryEffectiveApprovalMode(id), permissionPending:!permissionPrompt,
    predictionModel:routing.rows.prediction.effective, latest,
    duration, timing, lastActivityAt:plan.lastActivityAt, pending:state?.pending,
    reason:plan.reason, rebuild:plan.rebuild, refresh, activity:groups.at(-1), activities:groups.length,
    checkpoint:last && { id:last.id, covered:last.sourceMessageCount, summary:!!last.summary.length,
      before:last.estimatedTokensBefore, after:last.estimatedTokensAfter },
    inherited, history:cold?.selection, sourceMessages:session?.messages.length ?? 0,
    historyPolicy:{ messages:profile.recentMessageCount, activities:profile.recentActivityCount, budget:profile.historyTokenBudget },
    memory:role && { budget:policy?.budget, mode:policy?.mode, tokens:role.selection.tokens,
      selected:role.selection.selected, excluded:role.selection.excluded,
      modules:role.modules.map(m => ({ kind:m.kind, key:m.key, version:m.version, body:displayText(m.content) })),
      fields:Object.entries(role.fields).map(([field,value]) => ({ field, value:displayText(value),
        source:role.sources[field] ?? 'profile' })) },
    additions:prefix ? displayText(prefix) : undefined, estimatedAdditions:estimateTextTokens(prefix ?? ''),
    segments, declarations:declarationsList, deferred:projected.deferredDefinitions.map(describe),
    excluded:assembly.secretaryToolExclusions ?? [], disabled:projected.modelTuning.disabledPromptBlockIds,
    mcp:assembly.selectedMcpServerIds, skills:assembly.promptParts.skills.skillCount,
    compaction:{ ...auxiliary.compaction, modelLabel:routing.rows.compaction.effective, instruction:displayText(auxiliary.compaction.instruction) },
    approval:auxiliary.approvalReviewer,
  }
}

function background(store: SecretaryStore) {
  const { db } = store
  const operations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_usage_facts'").get()
    ? db.prepare(`SELECT id,startedAt AS at,kind,operation,trigger,status,provider,model,requests,
        inputTokens,outputTokens,cacheReadInputTokens,estimatedInputTokens FROM agent_usage_facts
        WHERE executor='secretary' AND installationId=? AND evidence='observed'
        AND (operation='dream' OR operation LIKE 'prediction_%') ORDER BY startedAt DESC,rowid DESC`).all(store.installation.id) : []
  const tasks = db.prepare(`SELECT r.id,r.routineId,r.finishedAt AS at,r.outcome,
    json_extract(r.receipt,'$.triggerReason') AS trigger, json_extract(r.receipt,'$.checkedScope') AS title, n.textState, n.callState,
    (SELECT count(*) FROM secretary_context_requests WHERE session=json_extract(e.document,'$.runSession')) AS requests
    FROM secretary_routine_runs r JOIN secretary_run_evidence e ON e.id=r.id AND e.routineId=r.routineId
    LEFT JOIN secretary_routine_notifications n ON n.runId=r.id
    WHERE json_extract(e.document,'$.owner')=? ORDER BY r.finishedAt DESC`).all(store.memoryOwner)
  const delegations = db.prepare(`SELECT d.at,d.specialistId,d.status,d.request,
    (SELECT count(*) FROM secretary_context_requests WHERE session=d.target AND turn='hbs-core-turn:'||d.outputMessage) AS requests
    FROM secretary_delegations d JOIN secretary_sessions s ON d.source=s.id ORDER BY d.at DESC`).all()
  const accounts = db.prepare('SELECT scope, updatedAt AS at FROM secretary_work_cursors ORDER BY updatedAt DESC').all()
    .map(row => record(row) && { source:String(row.scope).split(':')[0], at:row.at })
  const research = db.prepare('SELECT source,checked AS at,failures FROM secretary_research_state ORDER BY checked DESC').all()
  // Keep event bodies and account bindings out of the ledger. The event page
  // checks current source visibility again when the user opens an entry.
  const followUps = followUp().rows.events().map(({id,source,state,at,callState,dueAt,matterIds}) =>
    ({id,source,state,at,callState,dueAt,matters:matterIds.length})).sort((a,b)=>b.at-a.at)
  return { ok:true, kind:'background', operations, tasks, delegations, accounts, research, followUps }
}

function runSession(store: SecretaryStore, run: string) {
  const row = store.db.prepare(`SELECT s.id FROM secretary_run_evidence e JOIN secretary_sessions s
    ON s.id=json_extract(e.document,'$.runSession') AND s.slot='routine:run:'||e.id
    WHERE e.id=? AND json_extract(e.document,'$.owner')=?`)
    .pluck().get(run,store.memoryOwner)
  if (typeof row !== 'string' || getSessionMetadata(row)?.secretaryBackground !== true) throw new Error('无法读取这次执行的记录。')
  return row
}

function usageRecord(value:unknown) {
  if (typeof value !== 'string') return
  try {
    const usage:unknown = JSON.parse(value)
    if (record(usage)) return usage
  } catch { /* Keep other samples visible when a usage record is corrupt. */ }
}

function requestList(store: SecretaryStore,id: string,input:Record<string,unknown>) {
  const { db } = store
  const message = input.messageId === undefined ? undefined : required(input.messageId)
  // Resolve message membership using ids only. Listing a chapter never loads the transcript.
  const match = message && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURNS_TABLE)
    ? db.prepare(`SELECT turn_id FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id=@id AND
        (input_message_id=@message OR assistant_message_id=@message OR @message IN (SELECT value FROM json_each(steering_message_ids_json)))
        UNION SELECT turn_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} WHERE session_id=@id AND message_id=@message`)
      .pluck().all({id,message}) : []
  const report = message?.startsWith('secretary-report:') && db.prepare(`SELECT n.runId,t.routineId,t.outcome,t.finishedAt AS at,
    n.textState,n.callState,(SELECT COUNT(*) FROM secretary_context_requests WHERE session=json_extract(e.document,'$.runSession')) AS requests
    FROM secretary_routine_notifications n JOIN secretary_reports r ON r.id=n.reportId AND r.target=? AND r.delivered=1
    JOIN secretary_routine_runs t ON t.id=n.runId
    JOIN secretary_run_evidence e ON e.id=n.runId WHERE n.reportId=? AND json_extract(e.document,'$.owner')=?`)
    .get(id,message.slice('secretary-report:'.length),store.memoryOwner)
  const run = record(report) ? report : undefined
  const activity = input.activityId === undefined ? null : required(input.activityId)
  const rows = db.prepare(`SELECT request AS id,turn,activity,at,purpose,deliveredAt,usage,
    json_extract(details,'$.model') AS model,json_extract(details,'$.route.provider') AS provider,
    json_extract(details,'$.start') AS reason,json_extract(details,'$.status') AS status,
    json_extract(details,'$.finishedAt') AS finishedAt, json_extract(details,'$.routeChanged') AS routeChanged,
    json_extract(details,'$.receipt.toolTokens') AS toolTokens,json_extract(details,'$.route.capacity') AS capacity
    FROM secretary_context_requests WHERE session=@id AND (@activity IS NULL OR activity=@activity)
    AND (@message IS NULL OR turn IN (SELECT value FROM json_each(@turns)) OR json_extract(details,'$.inputId')=@message)
    ORDER BY at DESC,rowid DESC`).all({ id,activity,message:message ?? null,turns:JSON.stringify(match) })
  return { ok:true,kind:'requests',sessionId:id,run,rows:rows.flatMap(row => {
    if (!record(row)) return []
    return [{ ...row, usage:usageRecord(row.usage) }]
  }) }
}

function requestDetails(store:SecretaryStore,id:string,request:string,session:HarnessSessionSnapshot|null,select:Selection,slot:string|null) {
  const { db } = store
  const row = db.prepare('SELECT * FROM secretary_context_requests WHERE session=? AND request=?').get(id,request)
  if (!record(row) || typeof row.details !== 'string') throw new Error('本次请求不可用。')
  const details:unknown = JSON.parse(row.details)
  if (!record(details)) throw new Error('本次请求索引无法读取。')
  const { receipt, access, ...facts } = details
  const base = { ok:true,kind:'request',sessionId:id,request,turn:row.turn,activity:row.activity,at:row.at,
    deliveredAt:row.deliveredAt,purpose:row.purpose,usage:usageRecord(row.usage) }
  const turn = session?.turns.find(t => t.id === row.turn)
  const blocked = suppressedMessages(db,id)
  for (const key of db.prepare('SELECT id FROM secretary_message_flags WHERE session=? AND hidden=1').pluck().all(id)) {
    if (typeof key === 'string') blocked.add(key)
  }
  const restricted = !slot || !session || !turn || [turn.inputMessageId,...turn.outputMessageIds,...turn.steeringMessageIds ?? []].some(key => blocked.has(key))
    || db.prepare('SELECT 1 FROM memory_suppressed WHERE session=? AND turn=?').get(id,row.turn)
  if (restricted) return { ...base, restricted:true, facts:{ model:facts.model,route:facts.route,status:facts.status,
    start:facts.start,projectedMessages:facts.projectedMessages,boundary:facts.boundary,tools:facts.tools,
    excluded:facts.excluded,systemVersion:facts.systemVersion,toolVersion:facts.toolVersion } }
  let current
  try { current = declarations(id,select) }
  catch { return { ...base, restricted:true, facts } }
  const allowedNames = new Set(current.assembly.permittedTools.map(name => secretaryModelToolName(resolveBuiltinToolLogicalName(name))))
  const allowed = (name:string) => allowedNames.has(secretaryModelToolName(resolveBuiltinToolLogicalName(name)))
  const role = roleMemory(store,slot)
  const eligible = access === secretaryReadVersion(id,role.version,current.assembly.selectedMcpServerIds)
  const retained = eligible ? readRetainedPromptReadback(id,getSessionMetadata(id) ?? {}) : undefined
  const parts = readRequestParts(receipt,facts.systemVersion,eligible ? session : null,{
    definitions:current.projected.definitions,
    segments:[...current.projected.effectivePromptSegments,...retained?.effectivePromptSegments ?? []],
  }, allowed)
  return { ...base, facts, parts, restricted:!eligible || !parts,
    index:record(receipt) ? { systemTokens:receipt.systemTokens, toolTokens:receipt.toolTokens, messageTokens:receipt.messageTokens,
      systemPrefix:receipt.systemPrefix, turnStart:receipt.turnStart, context:receipt.context, trailing:receipt.trailing } : undefined }
}

// Main authorizes the contact before entering here. Background sessions are never caller-selected.
export function readSecretaryContext(store:SecretaryStore,contact:string,input:Record<string,unknown>,slot:string|null,select:Selection) {
  const run = input.runId === undefined ? undefined : required(input.runId)
  if (input.action === 'background' && slot && !run) return redactWorkValue(background(store))
  const id = run ? runSession(store,run) : contact
  if (input.action === 'requests') return requestList(store,id,input)
  if (input.action === 'request') {
    const request = required(input.requestId)
    const read = (session:HarnessSessionSnapshot|null) => redactWorkValue(requestDetails(store,id,request,session,select,run ? null : slot))
    if (!slot || run) return read(null)
    try { return withPromptPreviewConfig(() => withVerifiedCoreSnapshot(store.db,id,read)) }
    catch (error) {
      if (error instanceof HbsHarnessStorageSessionDecodeError) return read(null)
      throw error
    }
  }
  if (slot && !run && (input.action === 'activities' || input.action === 'activity'
    || input.action === 'checkpoint' || input.action === 'tool' || input.action === 'turn')) {
    const kind = input.action
    const args = kind === 'activities' ? {action:kind}
      : kind === 'activity' ? {action:kind,activityId:required(input.activityId)}
      : kind === 'checkpoint' ? {action:'read_checkpoint',checkpointId:required(input.checkpointId)}
      : {action:kind === 'tool' ? 'read_tool' : 'turn',messageId:required(input.messageId)}
    const permitted = withPromptPreviewConfig(() => runtime(id,select).assembly.permittedTools)
    const evidence = readSecretaryEvidence(id,id,args,permitted)
    if ('messageIds' in evidence && evidence.messageIds) {
      const messages = secretaryTurnBodies(id,evidence.messageIds).map(message => ({
        ...message,text:displayText(message.text),attachments:message.attachments?.map(displayText),
      }))
      return redactWorkValue({ok:true,kind,...evidence,messages})
    }
    return redactWorkValue({ok:true,kind,...evidence})
  }
  if (input.action === 'preview' && slot && !run) return withPromptPreviewConfig(() =>
    withVerifiedCoreSnapshot(store.db,id,session => redactWorkValue(preview(store,id,select,session,slot))))
  throw new Error('该篇章仅支持查看历史记录。')
}
