// SPDX-License-Identifier: MPL-2.0
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { compileAgentPrompt } from '@shared/agents/agentPromptCompiler'
import type { AuxiliaryPlan } from '@shared/providers/auxiliaryRouting'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { AuxiliaryError, runAuxiliaryInference } from '../chat/selection-ai/auxiliary-inference'
import { loadConfig } from '../config/config-store'
import { recheckAuxiliaryRuns } from '../config/auxiliary-routing-settings'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { currentChatTurnControlService } from '../harness/sessions/chat-turn-control-service'
import { changeLearning, commitDream, dreamInput } from '../harness/memory/dream-learning'
import { dreamDue } from '../harness/memory/dream-policy'
import { readDreamUsage } from '../persistence/agent-usage-read-model'
import { pluginPredictionSettings } from '../prediction/plugin-prediction-settings'
import { auxiliaryPlan, inspectAuxiliaryTarget } from '../providers/auxiliary-models'
import { auxiliaryFailureText } from './auxiliary-failure-text'
import { assistantBusy } from './secretary-im'
import { forgetSecretaryEntry, roleMemoryMode } from './secretary-memory'
import { DEFAULT_SECRETARY_DREAM_PROMPT, type SecretaryStore } from './secretary-store'

// Copy only user-selected expression text. No persona assets, model routes,
// user profile, sampling parameters, tools or workspace files are modified.
async function previewPreset(id: unknown, model: string) {
  const profile = normalizeAgentProfiles(loadConfig(['agentProfiles']).agentProfiles).find(item => item.id === id)
  if (!profile) throw new Error('人格预设不存在。')
  const { readHostAssetInventory } = await import('../assets/host-asset-inventory')
  const { readPromptModuleEntryContent } = await import('../assets/prompt-module-content')
  const inventory = await readHostAssetInventory({ kinds:['prompt-module'] })
  const ids = new Set(profile.promptModuleRefs?.map(ref => ref.id))
  const assets = inventory.assets.flatMap(entry => {
    const { asset } = entry
    if (entry.scope !== 'profile' || asset.kind !== 'prompt-module' || !asset.enabled || !ids.has(asset.id)
      || asset.source === 'official' || asset.activationScope === 'global' || entry.manifestPath.startsWith('plugin-prompt:')) return []
    const inlineContent = readPromptModuleEntryContent({ ...entry,asset },inventory.roots)
    return [{ ...entry,asset:{ ...asset,inlineContent } }]
  })
  const allowed = new Set(assets.map(entry => entry.asset.id))
  const route = createSessionExecutionRoute({ model,backendType:'native_agent' })
  const { sections } = compileAgentPrompt(profile,{ ...inventory,assets },{ route:route ?? { model } })
  return { ok:true,title:profile.name,text:sections.filter(section => section.category === 'persona-preset' || allowed.has(section.id))
    .map(section => section.content).join('\n\n') }
}

interface Role { id: string; name: string; subject: string; sessionId?: string }
interface Host {
  roles(): Role[]
  active(): boolean
  chatModel(role: Role): string
  changed(): void
}

export class SecretaryDream {
  private disposed = false
  private timer?: ReturnType<typeof setTimeout>
  private readonly running = new Set<string>()
  constructor(private readonly store: SecretaryStore, private readonly host: Host) {}
  dispose() { this.disposed = true; clearTimeout(this.timer); recheckAuxiliaryRuns() }
  private prediction(role: Role) {
    const scope = role.id.startsWith('topic:') ? 'topic:' + role.sessionId : role.id
    const settings = pluginPredictionSettings(this.store.installation.id,undefined,true,['secretary','secretary:' + scope])
    return settings.enabled && settings.learningEnabled && settings.profileEnabled && !settings.localOnly
  }
  private route(role: Role, config = loadConfig(['auxiliaryRouting','providers'])) {
    const { dreams } = this.store
    const { policy } = dreams.policy(role.subject)
    const defaults = dreams.defaults(this.store.memoryOwner)
    const global = auxiliaryPlan(config,'dream')
    const settings = storedAuxiliarySettings(config.auxiliaryRouting)
    const model = policy.model || defaults.model
    const source = policy.model ? 'role' : defaults.model ? 'plugin' : global ? settings.tasks.dream.mode === 'inherit' ? 'global' : 'task' : 'chat'
    const localOnly = !!(policy.localOnly || defaults.localOnly || global?.localOnly || settings.default.localOnly || settings.tasks.dream.localOnly)
    const route = !model && global ? undefined : createSessionExecutionRoute({ model:model || this.host.chatModel(role),backendType:'native_agent' })
    const targets = !model && global ? global.targets : route?.apiProvider ? [{provider:route.apiProvider,modelId:route.model}] : []
    const plan: AuxiliaryPlan = { localOnly, targets }
    return { source,plan }
  }
  private availability(role: Role) {
    const config = loadConfig(['auxiliaryRouting','providers'])
    const { source,plan } = this.route(role,config)
    const models = plan.targets.map(target => {
      const { reason,model } = inspectAuxiliaryTarget(config,target,plan.localOnly)
      return { id:'api_' + target.provider + '::' + target.modelId, local:!!model?.local,reason }
    })
    return { models,source,localOnly:plan.localOnly,available:models.some(item => !item.reason) }
  }
  private batch(role: Role) {
    const { store } = this
    const batch = store.dreams.pending(role.subject,store.dreams.policy(role.subject).policy.prediction && this.prediction(role))
    const { policy } = batch
    const mode = roleMemoryMode(store,role.subject)
    const allowed = mode !== 'off' && mode !== 'shared' &&
      (policy.facts || policy.preferences || policy.modules || policy.skills || policy.prediction && batch.turns.some(t => t.signal === 'edited'))
    return { batch,allowed }
  }
  summary(role: Role) {
    const { batch,allowed } = this.batch(role)
    return { running:this.running.has(role.subject), rounds:allowed ? batch.turns.length : 0,lastAt:batch.lastAt,
      history:this.store.dreams.history(role.subject,10).map(({at,added,updated,removed,error}) => ({at,added,updated,removed,error})) }
  }
  private next(role: Role) {
    const { store } = this
    if (this.running.has(role.subject) || !store.profile().autoDreamEnabled) return
    const { batch,allowed } = this.batch(role)
    if (!allowed || !batch.turns.length) return
    const profile = store.profile()
    const row = store.db.prepare(`SELECT t.at,(SELECT json_extract(details,'$.duration.minutes') FROM secretary_context_requests
      WHERE session=t.sessionId AND turn=t.turnId AND purpose='answer' ORDER BY at DESC LIMIT 1) AS minutes
      FROM dream_evidence t WHERE subject=? ORDER BY seq DESC LIMIT 1`).get(role.subject) as {at:number;minutes:number|null}
    const idleAt = row.at + (profile.activityIdleMinutes ?? row.minutes ?? profile.activityDefaultMinutes) * 60000
    const failedAt = store.db.prepare('SELECT at FROM dream_runs WHERE subject=? AND error IS NOT NULL ORDER BY rowid DESC LIMIT 1')
      .pluck().get(role.subject) as number | undefined
    const lastAt = Math.max(batch.lastAt,failedAt ?? 0)
    if (failedAt && failedAt >= row.at && ['threshold','idle'].includes(batch.policy.schedule)) return
    return dreamDue(batch.policy,{ now:Date.now(),lastAt,idleAt,firstAt:batch.turns[0].at,count:batch.turns.length })
  }
  schedule() {
    clearTimeout(this.timer)
    if (this.disposed || !this.store.db.open || !this.host.active() || !this.store.profile().autoDreamEnabled) return
    let next = Infinity
    for (const role of this.host.roles()) {
      try {
        const due = this.next(role)
        if (due === undefined) continue
        if (due > Date.now()) next = Math.min(next,due)
        else if (!role.sessionId || !(assistantBusy(role.sessionId) || currentChatTurnControlService()?.hasPendingUserWork(role.sessionId))) {
          this.start(role,false)
        }
      } catch (error) { console.warn('[Secretary] Dream scheduling',error) }
    }
    if (!Number.isFinite(next)) return
    this.timer = setTimeout(() => {
      try { this.schedule() } catch (error) { console.warn('[Secretary] Dream recovery',error) }
    },Math.min(2_147_483_647,Math.max(1,next - Date.now())))
    this.timer.unref()
  }
  private start(role: Role, manual = true) {
    const { store } = this, { subject } = role
    const { batch,allowed } = this.batch(role)
    if (this.running.has(subject) || !allowed || !batch.turns.length) return { started:false }
    const job = store.dreams.freeze(batch,manual ? 'manual' : batch.policy.schedule)
    const { runId } = job.receipt
    const { plan } = this.route(role)
    const installationId = store.installation.id
    const defaults = store.dreams.defaults(this.store.memoryOwner)
    const instructions = store.profile().dreamPrompt?.trim() || DEFAULT_SECRETARY_DREAM_PROMPT
    const epoch = job.epoch
    const userPrompt = dreamInput(job,instructions)
    const current = () => !this.disposed && store.db.open && this.host.active() && this.running.has(subject)
      && store.library.privacy(subject) === epoch && store.dreams.policy(subject).revision === job.revision
      && defaults.revision === store.dreams.defaults(this.store.memoryOwner).revision && (manual || store.profile().autoDreamEnabled)
      && (store.profile().dreamPrompt?.trim() || DEFAULT_SECRETARY_DREAM_PROMPT) === instructions
      && this.host.roles().some(r => r.subject === subject)
      && (!job.turns.some(t => t.signal) || this.prediction(role))
    this.running.add(subject)
    void runAuxiliaryInference({
      task:{ installationId,taskId:'dream',purpose:'dream',resolve:config => this.route(role,config).plan },plan,current,
      systemPrompt:'你负责整理一个角色的私有记忆。只分析指定来源，不能执行操作或修改授权。',userPrompt,
      ...(!manual && { nextOpportunity: Date.now() + 86_400_000 }),
      usage:{ database:store.db,rootRunId:runId,runId,workspacePath:null,origin:'secretary',executor:'secretary',
        trigger:manual ? 'manual' : 'maintenance',mode:'background',packageId:'hbs.secretary',installationId,operation:'dream' },
      select(target) { job.receipt.model = 'api_' + target.provider + '::' + target.modelId },
      consume: text => {
        const result: unknown = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gu,''))
        commitDream(store.dreams,job,result,job.policy.prediction && this.prediction(role))
        if (role.id === 'chief') {
          try { store.materialize() } catch { store.db.prepare('UPDATE dream_runs SET error=? WHERE runId=?').run('已保存，本机记忆文件未刷新。',runId) }
        }
      },
    }).catch(error => {
      if (store.db.open) store.dreams.finish(job,auxiliaryFailureText(error instanceof AuxiliaryError ? error.reason : 'unavailable'))
    }).finally(() => {
      this.running.delete(subject)
      if (!this.disposed && store.db.open && this.host.active()) { this.host.changed(); this.schedule() }
    }).catch(error => console.warn('[Secretary] Dream completion',error))
    this.host.changed()
    return { started:true }
  }
  request(input: Record<string,unknown>) {
    const { store } = this, { dreams,library } = store
    const roles = this.host.roles()
    const role = roles.find(r => r.id === input.role || typeof input.role === 'string' && r.sessionId === input.role)
    if (!role) throw new Error('当前角色不可用。')
    const { subject } = role
    if (input.action === 'preview_preset') return previewPreset(input.id,this.host.chatModel(role))
    if (input.action === 'run') return this.start(role)
    if (input.action === 'inspect') {
      const { allowed,batch } = this.batch(role)
      const entries = dreams.entries(subject).filter(item => item.learning || item.automatic)
        .map(item => ({ ...item,versions:library.revisions(subject,item.key).versions }))
      const history = dreams.history(subject).map(run => ({ ...run,usage:readDreamUsage(store.db,run.runId,store.installation.id) }))
      const presets = normalizeAgentProfiles(loadConfig(['agentProfiles']).agentProfiles).map(({id,name}) => ({id,name}))
      return { ok:true,presets,role:role.id,roles:roles.map(({id,name}) => ({id,name})),...dreams.policy(subject),defaults:dreams.defaults(this.store.memoryOwner),
        route:this.availability(role),prediction:this.prediction(role),allowed,entries,history,next:this.next(role),running:this.running.has(subject),
        rounds:batch.turns.length,automatic:store.profile().autoDreamEnabled }
    }
    if (input.action === 'configure') dreams.configure(subject,input.expectedRevision,input.policy)
    else if (input.action === 'defaults') dreams.configure(this.store.memoryOwner,input.expectedRevision,input,true)
    else if (input.action === 'forget' || input.action === 'preview_forget') {
      const item = dreams.entries(subject).find(e => e.key === input.key && e.version === input.expectedVersion)
      if (!item) throw new Error('条目已变化。')
      const result = forgetSecretaryEntry(store,roles,input,subject,item.collection,item.id,item.version)
      if (input.action === 'forget') { recheckAuxiliaryRuns(); this.host.changed() }
      return result
    } else changeLearning(dreams,subject,input)
    if (role.id === 'chief') store.materialize()
    recheckAuxiliaryRuns()
    this.schedule()
    this.host.changed()
    return { ok:true }
  }
}
