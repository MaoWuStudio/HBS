// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { HarnessSessionSnapshot, JsonObject } from '@hongbaoshu/harness-core'
import type { HbsAssistantProfile } from '@hongbaoshu/frontend-api/plugin'
import type { EffectivePromptSegment } from '@shared/runtime/runtimeContextLedgerContract'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type { ToolSurfaceRoutingTrace } from '@shared/tools/toolSurfaceRoutingSnapshot'
import { activityDuration, activityGroups, decideActivity, type PrepareActivity } from '../harness/sessions/conversation-activity'
import { HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { currentJob } from './routine-plan'
import { roleMemory } from './secretary-memory'
import { recentSecretaryBodies } from './secretary-im'
import { recordSecretaryReplay } from './secretary-memory-history'
import { fingerprint, requestReceipt } from './secretary-request-receipt'
import { secretaryActivityState, secretaryStore } from './secretary-runtime'

const encode = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c')

interface SecretaryContext {
  sessionId: string
  background: boolean
  provider: string
  model: string
  channel?: Parameters<typeof activityDuration>[2]
  protocol?: string | null
  permitted: readonly string[]
  selected: readonly string[]
  trace?: ToolSurfaceRoutingTrace
  segments?: readonly EffectivePromptSegment[]
  exclusions?: { name: string; reason: string }[]
  retainedHydration?: string
  mcp?: readonly string[]
  memory?: string
  state?: string
}

// The budget applies to the complete serialized history block. A reference to
// an oversized message can still fit, but a fragment is never passed as a quote.
function history(session: HarnessSessionSnapshot | null, id: string, inputId: string, activity: string, profile: HbsAssistantProfile) {
  const { recentMessageCount, recentActivityCount, historyTokenBudget } = profile
  const bodies = historyTokenBudget ? recentSecretaryBodies(id, inputId, recentMessageCount) : []
  const groups = session && recentActivityCount && historyTokenBudget ? activityGroups(session).filter(item => item.activityId !== activity).slice(-recentActivityCount).reverse() : []
  const messages: { id: string; role: string; at: number; omitted?: boolean }[] = []
  const activities: { activityId: string }[] = []
  const block = () => '<recent_history>' + encode({ activities, messages }) + '</recent_history>'
  const fits = () => estimateTextTokens(block()) <= historyTokenBudget
  for (const body of bodies) {
    messages.unshift(body)
    if (fits()) continue
    messages.shift()
    messages.unshift({ id: body.id, role: body.role, at: body.at, omitted: true })
    if (!fits()) messages.shift()
  }
  for (const { turns, checkpoints, ...group } of groups) {
    const item = { ...group, turns: turns.length, checkpoints: checkpoints.length }
    activities.unshift(item)
    if (!fits()) activities.shift()
  }
  const text = messages.length || activities.length ? block() : ''
  const included = new Set(messages.filter(m => !m.omitted).map(m => m.id))
  const sources = bodies.flatMap(m => !included.has(m.id) ? [] : m.quote ? [m.id,m.quote.id] : [m.id])
  return { text, sources, selection: { messages: messages.map(m => m.id), references: messages.filter(m => m.omitted).map(m => m.id),
    activities: activities.map(a => a.activityId), estimatedTokens: estimateTextTokens(text), historyTokenBudget,
    recentMessageCount, recentActivityCount, excluded: bodies.length + groups.length - messages.length - activities.length } }
}

function hiddenSecretaryMessages(sessionId:string) {
  return secretaryStore().db.prepare('SELECT id FROM secretary_message_flags WHERE session=? AND hidden=1 ORDER BY id').pluck().all(sessionId)
}
export function secretaryReadVersion(sessionId:string, roleVersion:string, mcp:readonly string[] = []) {
  return fingerprint([hiddenSecretaryMessages(sessionId),roleVersion,mcp])
}

export function planSecretaryActivity(options: SecretaryContext, input: Parameters<PrepareActivity>[0]) {
  const { session, turnId, inputId, continuing } = input
  const { sessionId, provider, protocol, model, permitted, selected } = options
  const store = secretaryStore(), { db } = store
  const profile = store.profile()
  const duration = activityDuration(provider, model, options.channel, profile.activityIdleMinutes, profile.activityDefaultMinutes, protocol ?? undefined)
  const route = { provider, model, protocol, capacity: input.capacity }
  const last = session?.turns.at(-1)
  const timing = last ? db.prepare(`SELECT MAX(deliveredAt) AS deliveredAt, MAX(at) AS lastModelRequestAt
    FROM secretary_context_requests WHERE session=? AND turn=? AND purpose='answer'`).get(sessionId, last.id) as
    { deliveredAt: number | null; lastModelRequestAt: number | null } : undefined
  const hidden = hiddenSecretaryMessages(sessionId)
  const slot = db.prepare('SELECT slot FROM secretary_sessions WHERE id=?').pluck().get(sessionId)
  const runKey = typeof slot==='string' && slot.startsWith('routine:run:') ? slot.slice('routine:run:'.length) : undefined
  const role = !options.background && typeof slot === 'string' ? roleMemory(store,slot) : undefined
  const visibility = fingerprint([hidden, permitted.filter(name => name !== 'inspect_runtime').sort(), options.mcp, role?.version])
  const state = options.background ? undefined : secretaryActivityState(sessionId, selected)
  const plan = decideActivity(input, { now: Date.now(), minutes: duration.minutes,
    deliveredAt: timing?.deliveredAt ?? undefined, pending: state?.pending ?? false, visibility })
  const { prior, rebuild } = plan
  if (continuing && role && prior && prior.visibility !== visibility) throw new Error('记忆或可见范围已变化，请重新发送。')
  const activity = options.background ? turnId : plan.id
  const cold = state && rebuild ? history(session, sessionId, inputId, activity, profile) : undefined
  const checkpoint = session?.contextCheckpoints.at(-1)
  const start = checkpoint?.sourceMessageCount ?? 0
  const compacted = checkpoint?.sourceProjection !== 'tool_results' && checkpoint?.summary.length
    && typeof prior?.baselineStart === 'number' && start > prior.baselineStart
  const refresh = !continuing && (rebuild || Boolean(compacted))
  const baselineMemory = state ? role?.text || options.memory : undefined
  const memory = refresh ? baselineMemory : undefined
  const stateVersion = fingerprint([options.state])
  const taskVersion = fingerprint([state?.tasks])
  const changed = refresh || stateVersion !== prior?.stateVersion
  const tasks = state && (refresh || taskVersion !== prior?.taskVersion) && (Object.values(state.tasks).some(rows => rows.length) || !refresh)
    ? '<task_state>' + encode(state.tasks) + '</task_state>' : undefined
  const prefix = state && !continuing ? [
    memory && '<memory_index>\n' + memory + '\n</memory_index>', cold?.text, tasks,
    changed ? options.state : undefined, rebuild && options.retainedHydration,
  ].filter(Boolean).join('\n') : undefined
  const stamp: JsonObject = {
    id: activity, reason: plan.reason, visibility, stateVersion, taskVersion, minutes: duration.minutes, source: duration.source,
    baselineStart: refresh ? session?.messages.length ?? 0 : prior?.baselineStart ?? 0,
    memoryVersion: refresh ? fingerprint([memory]) : prior?.memoryVersion ?? null,
    routeVersion: fingerprint(route), ...(cold && { history: cold.selection }),
  }
  return { stamp, runKey, role, refresh, cold, state, plan, prefix, duration, route, timing, stateVersion, taskVersion, memory, baselineMemory }
}

export function prepareSecretaryActivity(options: SecretaryContext): PrepareActivity {
  return input => {
    const { sessionId, permitted, selected, trace, model } = options
    const { continuing, turnId, inputId } = input
    const store = secretaryStore(), { db } = store
    const { stamp, runKey, role, refresh, cold, state, plan, prefix, duration, route, timing, stateVersion, taskVersion, memory, baselineMemory } = planSecretaryActivity(options,input)
    const { prior } = plan
    const activity = String(stamp.id)
    const access = role && secretaryReadVersion(sessionId,role.version,options.mcp)
    const baselineId = 'secretary-memory:' + activity
    const baselineEnd = Number(stamp.baselineStart) + 1
    let registered = false, baselineRegistered = false
    return {
      ...(runKey && { assertCurrent() {
        if (!currentJob(store,runKey)) throw new Error('例程已停止或执行范围已变化。')
      } }),
      ...(role && {
        localReply() {
          const after = store.library.epoch(role.subject)
          if (after === role.epoch) return
          const removed = db.prepare(`SELECT 1 FROM secretary_context_requests
            WHERE session=? AND turn=? AND purpose='answer' AND json_extract(details,'$.removalBefore')=?
            AND json_extract(details,'$.removalAfter')=?`).get(sessionId,turnId,role.epoch,after)
          if (removed) return '已移除这条私有记忆，原始聊天记录仍保留。'
        },
        // This pure projection also participates in Core's budget planning. The
        // owning user message may disappear *after* admission, within a tool loop.
        projectContext({ context, messageTimeline }) {
          if (!baselineMemory || messageTimeline.project(baselineEnd) > messageTimeline.project(0)
            || context.some(item => item.id === baselineId)) return context
          return [...context, {
            id:baselineId, content:[{ type:'text' as const, text:'<memory_index>\n' + baselineMemory + '\n</memory_index>' }],
            metadata:{ placement:'model_step', projectedMessageIndex:messageTimeline.project(0) },
          }]
        },
        assertCurrent(request,purpose) {
          if (store.library.epoch(role.subject) !== role.epoch) throw new Error('角色记忆权限已变化。')
          const include = refresh || purpose === 'answer' && request?.context.some(item => item.id === baselineId)
          if (registered && (!include || baselineRegistered)) return
          const refs = include ? [...role.selection.selected] : []
          if (include) {
            refs.push(...role.modules.filter(m => m.kind === 'persona').map(({ key,version }) => ({ key,version })))
            if (Object.keys(role.fields).length) refs.push({ key:'profile', version:role.epoch })
          }
          db.transaction(() => {
            store.library.recordUse(role.subject,sessionId,turnId,activity,refs)
            if (!registered && cold?.sources.length) recordSecretaryReplay(store.library,sessionId,turnId,sessionId,cold.sources)
          })()
          registered = true
          if (include) baselineRegistered = true
        },
      }),
      ...(state && { boundary: plan.boundary, ...(!continuing && { metadata: { hbsActivity: stamp }, prefix }) }),
      observe(request, purpose) {
        const key = request.requestId ?? randomUUID()
        const tools = request.tools.map(tool => tool.name)
        const names = new Set(tools.map(resolveBuiltinToolLogicalName))
        const excluded = [...options.exclusions ?? [], ...permitted.filter(name => !names.has(resolveBuiltinToolLogicalName(name))).map(name => ({
          name, reason: selected.includes(name) ? 'not_in_direct_declarations' : 'turn_selection',
        }))]
        const boundary = db.prepare(`SELECT checkpoint_id AS checkpointId, source_message_count AS covered,
          summary_json<>'[]' AS hasSummary FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
          WHERE session_id=? ORDER BY checkpoint_ordinal DESC LIMIT 1`).get(sessionId)
        const restored = purpose === 'answer' && request.context.some(item => item.id === baselineId)
        const injected = restored || refresh && purpose === 'answer'
        const details = {
          access, receipt: requestReceipt(request,purpose === 'answer' ? options.segments ?? [] : []),
          route, model: request.modelId ?? model, start: options.background ? 'background' : plan.reason,
          previousActivityAt: plan.lastActivityAt || null, previousModelRequestAt: timing?.lastModelRequestAt ?? null,
          duration, inputId, boundary, projectedMessages: request.messages.length, sourceMessages: request.messageTimeline?.sourceMessageCount,
          stablePrefixMessages: request.cacheHint.stablePrefixMessageCount, systemVersion: fingerprint([request.systemPrompt]),
          toolVersion: fingerprint(request.tools), tools, hosted: request.hostedTools?.map(tool => tool.capability), excluded, reasons: trace?.reasonCodes,
          ...(state && { memorySelection: injected ? role?.selection.selected : undefined,
            learningModules: injected ? role?.modules.map(({ key,version,kind }) => ({ key,version,kind })) : undefined,
            memoryExcluded: injected ? role?.selection.excluded : undefined, memoryTokens: injected ? role?.selection.tokens : undefined,
            memoryBudget: injected ? role?.selection.budget : undefined, memoryRestored: restored,
            memoryVersion: restored ? fingerprint([baselineMemory]) : continuing ? prior?.memoryVersion : stamp.memoryVersion,
            stateVersion: continuing ? prior?.stateVersion : stateVersion, taskVersion: continuing ? prior?.taskVersion : taskVersion, selectedHistory: cold?.selection,
            routeChanged: Boolean(prior && prior.routeVersion !== stamp.routeVersion), memoryInjected: restored || injected && Boolean(memory) }),
        }
        db.prepare(`INSERT INTO secretary_context_requests(session,turn,request,activity,at,purpose,details)
          VALUES(?,?,?,?,?,?,?)`).run(sessionId, turnId, key, activity, Date.now(), purpose, JSON.stringify(details))
        const observeUsage: ReturnType<ReturnType<PrepareActivity>['observe']> = (usage, final) => {
          db.prepare('UPDATE secretary_context_requests SET usage=? WHERE session=? AND request=?')
            .run(JSON.stringify({ ...usage, final }), sessionId, key)
        }
        observeUsage.finish = status => {
          db.prepare("UPDATE secretary_context_requests SET details=json_set(details,'$.status',?,'$.finishedAt',?) WHERE session=? AND request=?")
            .run(status,Date.now(),sessionId,key)
        }
        return observeUsage
      },
    }
  }
}
