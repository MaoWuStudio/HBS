// SPDX-License-Identifier: MPL-2.0
import type { HbsAssistantMemoryPolicy, HbsAssistantSpecialist } from '@hongbaoshu/frontend-api/plugin'
import { readUserProfile } from '@shared/agents/userProfile'
import { loadConfig } from '../config/config-store'
import { appSubject, CHAT, memoryFingerprint, PERSONAL, type MemorySource } from '../harness/memory/memory-library'
import { learningModules } from '../harness/memory/dream-learning'
import { checkedBudget, selectMemory } from '../harness/memory/memory-selection'
import type { getExtensionManager } from '../extensions/extension-manager-instance'
import { required, record, type SecretaryStore } from './secretary-store'

const defaults: HbsAssistantMemoryPolicy = {
  mode: 'mixed', budget: 3000, profile: true, occupation: false, instructions: false, name: '', replyLanguage: '',
}
function policy(raw: unknown): HbsAssistantMemoryPolicy {
  if (raw === undefined) return { ...defaults }
  if (!record(raw) || raw.mode !== 'mixed' && raw.mode !== 'private' && raw.mode !== 'shared' && raw.mode !== 'off'
    || typeof raw.name !== 'string' || typeof raw.replyLanguage !== 'string' || typeof raw.profile !== 'boolean'
    || typeof raw.occupation !== 'boolean' || typeof raw.instructions !== 'boolean') throw new Error('记忆设置无效。')
  return { mode: raw.mode, budget: checkedBudget(raw.budget), profile: raw.profile, occupation: raw.occupation,
    instructions: raw.instructions, name: raw.name.trim(), replyLanguage: raw.replyLanguage.trim() }
}
export function roleMemoryMode(store: SecretaryStore, subject: string) {
  return policy(store.library.policy(subject)).mode
}
export function roleMemory(store: SecretaryStore, slot: string) {
  const { library } = store, subject = store.subject(slot)
  const settings = policy(library.policy(subject))
  const chief = policy(library.policy(store.subject()))
  const basic = settings.profile && (slot === 'chief' || chief.profile)
  const occupation = settings.occupation && chief.occupation
  const instructions = settings.instructions && chief.instructions
  const profile = readUserProfile(basic || occupation || instructions ? loadConfig(['userProfile']).userProfile : undefined)
  const name = settings.name || (basic ? chief.name || store.profile().salutation || profile.name : '')
  const language = settings.replyLanguage || (basic ? chief.replyLanguage || profile.replyLanguage : '')
  const fields = {
    ...(name && { name }), ...(language && { replyLanguage: language }),
    ...(occupation && profile.occupation && { occupation: profile.occupation }),
    ...(instructions && profile.instructions && { instructions: profile.instructions }),
  }
  const sources:Record<string,string> = {
    name:settings.name ? 'role' : chief.name ? 'chief' : store.profile().salutation ? 'assistant' : 'profile',
    replyLanguage:settings.replyLanguage ? 'role' : chief.replyLanguage ? 'chief' : 'profile',
  }
  const items = library.read(subject,settings.mode)
  const candidates = learningModules(library,subject).filter(item => item.kind === 'persona'
    || settings.mode !== 'off' && settings.mode !== 'shared')
  // A learned preference is one budgeted unit, including its rendered delimiters.
  // Handwritten persona instructions belong to the system prompt, not this pool.
  const learned = new Map(candidates.filter(m => m.kind !== 'persona').map(m => [m.key,m]))
  const selection = selectMemory([...items,...Array.from(learned.values(),m => m.entry)],settings.budget,undefined,item => {
    const module = learned.get(item.key)
    if (module) return '<learned_preferences>' + JSON.stringify([module.content]).replaceAll('<','\\u003c') + '</learned_preferences>'
  })
  const selected = new Set(selection.selected.map(ref => ref.key))
  const modules = candidates.filter(m => m.kind === 'persona' || selected.has(m.key))
  const profileText = Object.keys(fields).length ? '<user_profile>' + JSON.stringify(fields).replaceAll('<','\\u003c') + '</user_profile>' : ''
  const expires = items.flatMap(row => row.expiresAt == null ? [] : [row.key])
  const epoch = library.epoch(subject)
  return { subject, settings, fields, sources, selection, items, epoch, modules,
    version: memoryFingerprint([subject,epoch,fields,expires.sort()]),
    text: [profileText,selection.text].filter(Boolean).join('\n') }
}

function actorSlot(store: SecretaryStore, session: string) {
  const slot = store.db.prepare('SELECT slot FROM secretary_sessions WHERE id=?').pluck().get(session)
  if (typeof slot !== 'string' || !(slot === 'chief' || slot.startsWith('topic:') || slot.startsWith('specialist:'))) {
    throw new Error('当前会话没有角色记忆访问权。')
  }
  return slot
}

/** Model tools cannot choose a role, write personal collections or change grants. */
export function useRoleMemory(store: SecretaryStore, session: string, turn: string, args: Record<string,unknown>) {
  const slot = actorSlot(store,session), subject = store.subject(slot), { library } = store
  const mode = roleMemoryMode(store,subject)
  if (mode === 'off' || library.suppressed(session,turn)) throw new Error('角色记忆已停用。')
  const collection = library.privateCollection(subject)
  if (args.action === 'search') {
    const rows = library.read(subject,mode,typeof args.query === 'string' ? args.query : '')
    const activity = store.db.prepare('SELECT activity FROM memory_usage WHERE session=? AND turn=? LIMIT 1').pluck().get(session,turn)
    library.recordUse(subject,session,turn,typeof activity === 'string' ? activity : turn,rows)
    return rows
  }
  if (mode === 'shared') throw new Error('共享记忆只读。')
  const id = required(args.id)
  if (args.action === 'delete') {
    const own = library.read(subject,'private').find(item => item.id === id)
    if (!own) throw new Error('当前角色没有该私有记忆。')
    store.db.transaction(() => {
      const before = library.epoch(subject)
      library.remove(subject,collection,id,own.version)
      // Bind the local acknowledgement to this exact change, never to a
      // concurrent revocation or another turn using the same contact.
      store.db.prepare(`UPDATE secretary_context_requests SET details=json_set(details,
        '$.removalBefore',?,'$.removalAfter',?) WHERE rowid=(
        SELECT rowid FROM secretary_context_requests WHERE session=? AND turn=? AND purpose='answer'
        ORDER BY rowid DESC LIMIT 1)`).run(before,library.epoch(subject),session,turn)
    })()
    if (slot === 'chief') store.materialize()
    return { id, deleted: true }
  }
  if (args.action !== 'save') throw new Error('未知记忆操作。')
  const shared = library.read(subject,mode).filter(row => row.shared)
  const used = library.used(session,turn)
  const derivedFrom = used.filter(ref => shared.some(row => row.key === ref.key && row.version === ref.version))
  const saved = library.save(subject, collection, { id, topic: args.topic, text: args.text }, {
    automatic: true, sourceRefs: [{ sessionId: session, turnId: turn }], derivedFrom,
  })
  if (saved && slot === 'chief') store.materialize()
  return { id, ok: !!saved, saved: !!saved, entries: saved ? [saved] : [] }
}

export function memoryRoles(store: SecretaryStore, specialists: HbsAssistantSpecialist[], installations: ReturnType<ReturnType<typeof getExtensionManager>['readWorkbenchInstallations']>) {
  const roles: { id:string; name:string; sessionId?:string }[] = [{ id:'chief', name:store.profile().nickname },
    ...specialists.map(row => ({ id:'specialist:'+row.id, name:row.name }))]
  for (const topic of store.db.prepare("SELECT id,slot,title FROM secretary_sessions JOIN sessions USING(id) WHERE slot LIKE 'topic:%'").all()) {
    if (record(topic) && typeof topic.slot === 'string') roles.push({ id:topic.slot, name:String(topic.title), sessionId:String(topic.id) })
  }
  return [
    ...roles.map(role => ({ ...role, subject:store.subject(role.id), kind:'role' })),
    { id:CHAT, name:'普通主会话', subject:CHAT, kind:'chat' },
    ...installations.flatMap(owner => owner.manifest.contributes.apps.filter(app => app.capabilities?.agentRuntimeV1)
      .map(app => {
        const subject = appSubject(owner,app.id)
        return { id:'app:'+subject, name: owner.manifest.id + ' / ' + app.id, subject, kind:'app' }
      })),
  ]
}

export function manageSecretaryMemory(store: SecretaryStore, roles: ReturnType<typeof memoryRoles>, raw: unknown) {
  if (!record(raw)) throw new Error('记忆请求无效。')
  const { library } = store
  const personal = library.collections(PERSONAL)
  const local = roles.filter(role => role.kind === 'role').map(role => ({
    id: library.privateCollection(role.subject), owner: role.subject, title: role.name, role: role.id,
  }))
  const owned = [...personal,...local]
  const collection = owned.find(c => c.id === raw.collection)
  if (raw.action === 'create_collection') return { ok:true, id: library.createCollection(required(raw.title)) }
  if (raw.action === 'inspect' || raw.action === 'configure' || raw.action === 'share') {
    const role = roles.find(r => r.id === raw.role || typeof raw.role === 'string' && 'sessionId' in r && r.sessionId === raw.role)
    if (!role) throw new Error('记忆使用者不可用。')
    if (raw.action === 'share') {
      if (collection?.owner !== PERSONAL || typeof raw.enabled !== 'boolean') throw new Error('无效的共享范围。')
      library.share(PERSONAL,{ recipient:role.subject, collection:collection.id, entry:raw.entry === undefined ? '' : required(raw.entry),
        fixed: raw.fixedVersion === undefined ? null : checkedBudget(raw.fixedVersion) },raw.enabled)
      return { ok:true }
    }
    if (raw.action === 'configure') {
      if (role.kind !== 'role' || !raw.policy) throw new Error('角色不可用。')
      const before = policy(library.policy(role.subject)), next = policy(raw.policy)
      const restrict = before.mode !== next.mode || before.profile && !next.profile
        || before.occupation && !next.occupation || before.instructions && !next.instructions
      library.configure(role.subject,next,restrict)
      if (role.id === 'chief' && restrict) {
        for (const child of roles) if (child.kind === 'role' && child.id !== role.id) library.invalidate(child.subject,['profile'])
      }
      if (role.id === 'chief') store.materialize()
      return { ok:true }
    }
    const effective = role.kind === 'role' ? roleMemory(store,role.id) : undefined
    const readers = new Map(roles.map(r => [r.subject,r.id]))
    const usage = store.db.prepare(`SELECT u.entry,u.subject,u.version,COUNT(DISTINCT u.activity) AS activities
      FROM memory_usage u JOIN memory_entries e ON e.key=u.entry JOIN memory_collections c ON c.id=e.collection
      WHERE c.owner IN (?,?) GROUP BY u.entry,u.subject,u.version`).all(PERSONAL,role.subject) as
      { entry:string; subject:string; version:number; activities:number }[]
    const byEntry = new Map<string,{role:string;version:number;activities:number}[]>()
    for (const {entry,subject,version,activities} of usage) {
      const reader = readers.get(subject)
      if (!reader) continue
      const uses = byEntry.get(entry) ?? []
      uses.push({role:reader,version,activities})
      byEntry.set(entry,uses)
    }
    const grants = roles.flatMap(recipient => library.grants(recipient.subject).map(g => ({
      collection:g.collection, role:recipient.id, entry:g.entry, fixed:g.fixed, except:g.except,
    })))
    const collections = owned.filter(row => row.owner === PERSONAL || row.owner === role.subject).map(row => ({
      id: row.id, title: row.title, personal:row.owner === PERSONAL,
      entries:library.inventory(row.owner,row.id).map(entry => ({ ...entry, usage:byEntry.get(entry.key) ?? [] })),
      grants: grants.filter(g => g.collection === row.id),
    }))
    return { ok:true, roles:roles.map(({ id,name,kind }) => ({ id,name,kind })), role:role.id, collections,
      policy:effective?.settings, fields:effective?.fields, selection:effective?.selection ?? selectMemory(library.read(role.subject,'shared'),3000) }
  }
  if (!collection) throw new Error('记忆集合不可用。')
  const { id: collectionId, owner } = collection
  if (raw.action === 'save') {
    const saved = library.save(owner,collectionId,raw.entry)
    if (owner === store.subject()) store.materialize()
    return { ok:true, saved }
  }
  const id = required(raw.id), version = checkedBudget(raw.expectedVersion)
  if (raw.action === 'copy') {
    const to = owned.find(row => row.id === raw.destination)
    if (!to) throw new Error('复制目标不可用。')
    const saved = library.copy(owner,collectionId,id,version,to.owner,to.id)
    if (to.owner === store.subject()) store.materialize()
    return { ok:true, saved }
  }
  if (raw.action === 'remove') {
    library.remove(owner,collectionId,id,version)
    if (owner === store.subject()) store.materialize()
    return { ok:true }
  }
  if (raw.action !== 'preview_forget' && raw.action !== 'forget') throw new Error('未知的记忆操作。')
  return forgetSecretaryEntry(store,roles,raw,owner,collectionId,id,version)
}

export function forgetSecretaryEntry(store:SecretaryStore,roles:readonly {subject:string;name:string}[],raw:Record<string,unknown>,
  owner:string,collectionId:string,id:string,version:number) {
  const { library } = store
  const { texts } = library.preview(owner,collectionId,id,version)
  const matches = store.db.prepare(`SELECT sessionId,id,turnId FROM dream_evidence
    WHERE subject IN (SELECT subject FROM secretary_memory_roles WHERE installation=?)
    AND EXISTS (SELECT 1 FROM json_each(?) WHERE instr(input,value)>0 OR instr(output,value)>0)`)
    .all(store.memoryOwner,JSON.stringify(texts)) as { sessionId:string; id:string; turnId:string }[]
  const sources: MemorySource[] = matches.map(({sessionId,id,turnId}) => ({sessionId,turnId,messageId:id}))
  const plan = library.preview(owner,collectionId,id,version,sources)
  const preview = plan.preview
  const affected = roles.filter(r => plan.subjects.includes(r.subject)).map(r => r.name)
  const result = { ok:true, preview, review:plan.review.length, entries:plan.entries.length, affected, sources:plan.sources.length,
    versions:plan.entries.reduce((total,row) => total + row.version,0), matchingTurns:sources.length,
    turns:plan.usage.length, retained:['原始聊天记录'], external:['外部请求','独立备份','第三方自有存储'] }
  if (raw.action === 'preview_forget') return result
  if (required(raw.preview) !== preview) throw new Error('遗忘范围已变化，请重新预览。')
  store.db.transaction(() => {
    library.forget(owner,collectionId,id,version,plan.preview,sources)
    const additional = store.db.prepare(`SELECT DISTINCT subject FROM dream_evidence t JOIN memory_suppressed b
      ON t.sessionId=b.session AND t.turnId=b.turn WHERE meaningful=1
      AND t.subject IN (SELECT subject FROM secretary_memory_roles WHERE installation=?)`).pluck().all(store.memoryOwner)
    for (const subject of additional) if (typeof subject === 'string' && !plan.subjects.includes(subject)) library.invalidate(subject,[])
    store.db.prepare(`UPDATE dream_evidence SET input='',output='',meaningful=0
      WHERE subject IN (SELECT subject FROM secretary_memory_roles WHERE installation=?) AND EXISTS
      (SELECT 1 FROM memory_suppressed b WHERE sessionId=b.session AND turnId=b.turn)`).run(store.memoryOwner)
  })()
  const pending: string[] = []
  try { store.materialize() } catch { pending.push('本机记忆文件未刷新') }
  return { ...result, forgotten:true, pending }
}
