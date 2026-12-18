// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appSubject, CHAT, MemoryLibrary, PERSONAL } from './memory-library'
import { conversationMemory } from './conversation-memory'
import { selectMemory } from './memory-selection'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'

describe('host memory collections, versions and dependency boundaries', () => {
  let library: MemoryLibrary
  beforeEach(() => { library = new MemoryLibrary(new Database(':memory:')) })
  afterEach(() => library.db.close())
  const save = (id: string, text: string, extra = {}) =>
    library.save(PERSONAL,'personal',{ id, topic:'about', text, ...extra })!
  const grant = (recipient: string, enabled: boolean, entry = '', fixed: number | null = null) =>
    library.share(PERSONAL,{ recipient, collection:'personal', entry, fixed },enabled)

  it('removes entire oldest units at 3250, budgets actual rendering and exposes pin conflicts', () => {
    const sizes = [300,1200,1400,350]
    const rows = sizes.map((n,i) => ({ ...save(String(i),'x'.repeat(n)), updatedAt:i }))
    const selection = selectMemory(rows,3000,(text = '') => text.match(/x/gu)?.length ?? 0)
    expect(selection.tokens).toBe(2950)
    expect(selection.excluded).toEqual([{ key:rows[0].key,reason:'budget' }])
    expect(library.read(PERSONAL)).toHaveLength(4)
    const actual = selectMemory(rows,140)
    expect(actual.tokens).toBe(estimateTextTokens(actual.text))
    expect(actual.tokens).toBeLessThanOrEqual(140)
    expect(selectMemory([{ ...rows[0], pinned:true }],2).excluded[0].reason).toBe('pinned_conflict')
  })

  it('supports separate document identities, personal grants, reference and pinned versions', () => {
    const app = appSubject({ id:'one', installedAt:'first' },'a')
    const fresh = appSubject({ id:'one', installedAt:'second' },'a')
    const initial = save('place','first')
    expect(library.appRequest(app,{ action:'search', subject:PERSONAL })).toEqual({ items:[] })
    grant(app,true,'place',initial.version)
    grant('another',true)
    save('place','second',{ expectedVersion:1 })
    expect(library.read(app)).toMatchObject([{ text:'first', version:1 }])
    expect(library.read('another')).toMatchObject([{ text:'second', version:2 }])
    expect(library.read(fresh)).toEqual([])
    expect(() => library.save(app,'personal',{ id:'place', text:'spoof', topic:'about' })).toThrow()
    expect(() => save('place','stale',{ expectedVersion:1 })).toThrow()
    expect(() => library.appRequest(app,{ action:'share', recipient:'another' })).toThrow()
    library.appRequest(app,{ action:'save', entry:{ id:'place', text:'private', topic:'about', collection:'personal' } })
    expect(library.read(app,'private')).toMatchObject([{ text:'private' }])
    expect(library.read(fresh)).toEqual([])
    expect(library.read(PERSONAL)).toMatchObject([{ text:'second' }])
    grant(app,false,'place')
    expect(library.read(app,'shared')).toEqual([])
    expect(library.read('another')).toHaveLength(1)
  })

  it('excludes one recipient and entry from a live collection without freezing the remaining grant', () => {
    const entry = save('morning','tea')
    grant('alice',true)
    grant('bob',true)
    library.recordUse('alice','session','turn','activity',[entry])
    grant('alice',false,'morning')
    grant('alice',false,'morning')
    expect(library.db.prepare('SELECT turn FROM memory_suppressed').pluck().all()).toEqual(['turn'])
    save('afternoon','coffee')
    expect(library.read('alice').map(e => e.text)).toEqual(['coffee'])
    expect(library.read('bob')).toHaveLength(2)
    grant('alice',true,'morning',entry.version)
    save('morning','juice',{expectedVersion:entry.version})
    expect(library.read('alice').find(e => e.id === 'morning')?.text).toBe('tea')
    grant('alice',false,'morning')
    expect(library.read('alice')).toHaveLength(1)
    grant('alice',false)
    grant('alice',true)
    expect(library.read('alice')).toHaveLength(2)
  })

  it('retires derived conclusions, retains independent copies on revocation, purges them on forget', () => {
    const a = save('coffee','coffee beans'), b = save('milk','oat milk')
    const privateId = library.privateCollection('specialist')
    grant('specialist',true)
    grant('other',true)
    const derived = library.save('specialist',privateId,{ id:'drink', text:'latte', topic:'food' },{
      derivedFrom:[a,b].map(({ key,version }) => ({ key,version })),
    })!
    library.copy(PERSONAL,'personal','coffee',1,'specialist',privateId)
    library.recordUse('specialist','session','one','activity',[a])
    library.recordUse('specialist','session','two','activity',[])
    grant('specialist',false)
    expect(library.suppressed('session','two')).toBe(true)
    expect(library.read('specialist')).toMatchObject([{ text:'coffee beans' }])
    expect(library.read('other')).toHaveLength(2)
    grant('specialist',true)
    expect(library.read('specialist').some(row => row.key === derived.key)).toBe(false)
    const first = library.preview(PERSONAL,'personal','coffee',1)
    expect(first.entries).toHaveLength(3)
    grant('third',true)
    expect(() => library.forget(PERSONAL,'personal','coffee',1,first.preview)).toThrow('变化')
    const current = library.preview(PERSONAL,'personal','coffee',1)
    library.forget(PERSONAL,'personal','coffee',1,current.preview)
    expect(library.read('specialist')).toMatchObject([{ text:'oat milk' }])
    expect(library.save('specialist',privateId,{ id:'other', topic:'about', text:'coffee beans' },{ automatic:true })).toBeUndefined()
    expect(JSON.stringify(library.db.prepare('SELECT body FROM memory_versions').all())).not.toMatch(/coffee beans|latte/u)
  })

  it('excludes expired entries and rechecks shared access on every main-chat projection', () => {
    save('old','expired',{ expiresAt:1 })
    save('facts','available')
    expect(conversationMemory(library.db)).toBeUndefined()
    grant(CHAT,true)
    const project = conversationMemory(library.db)!
    expect(JSON.stringify(project())).toContain('available')
    expect(JSON.stringify(project())).not.toContain('expired')
    grant(CHAT,false)
    expect(project()).toEqual([])
  })

  it('previews and retires recalled sources across activities even before a memory entry existed', () => {
    const subject = 'reader', collection = library.privateCollection(subject)
    const source = {sessionId:'original',turnId:'one'}
    library.recordUse(subject,'original','one','a',[])
    library.recordUse(subject,'later','two','b',[])
    library.recordUse(subject,'later','three','b',[])
    library.recordUse(subject,'new','four','c',[])
    library.recordUse('separate','other','one','a',[])
    library.recordReplay('later','two','original',['one'])
    library.recordReplay('new','four','later',['three'])
    const learned = {id:'sibling',topic:'about',text:'same fact in other words'}
    library.save(subject,collection,learned,{automatic:true,sourceRefs:[{sessionId:'new',turnId:'four'}]})
    library.save(subject,collection,{id:'root',topic:'about',text:'source fact'},{sourceRefs:[source]})
    const plan = library.preview(subject,collection,'root',1)
    expect(plan.usage).toHaveLength(4)
    expect(plan.review).toMatchObject([{id:'sibling'}])
    library.forget(subject,collection,'root',1,plan.preview)
    expect(library.read(subject)).toEqual([])
    expect(library.suppressed('new','four')).toBe(true)
    expect(library.suppressed('other','one')).toBe(false)
    expect(() => library.recordReplay('other','one','new',['four'])).toThrow('不可用')
  })

  it('stops automatic learning from the original source after forgetting', () => {
    const source = { sessionId:'s',turnId:'t' }
    const entry = { id:'a', topic:'preferences', text:'earlier words' }
    library.save(PERSONAL,'personal',entry,{ sourceRefs:[source] })
    const plan = library.preview(PERSONAL,'personal','a',1)
    library.forget(PERSONAL,'personal','a',1,plan.preview)
    expect(library.save(PERSONAL,'personal',{ ...entry, id:'b', text:'rephrased words' },{ automatic:true,sourceRefs:[source] })).toBeUndefined()
  })
})
