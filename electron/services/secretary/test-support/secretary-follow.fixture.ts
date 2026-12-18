// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { HbsDiscoveryAction, HbsDiscoverySnapshot, HbsFollowUpAction } from '@hongbaoshu/frontend-api/plugin'
import { FollowUpService } from '../follow-up'
import { captureSecretary } from './secretary-rich.fixture'

type Evaluate = (source: string) => Promise<unknown>
type Request = { requestId: string; request:
  | { method: 'followUp'; input: HbsFollowUpAction }
  | { method: 'deleteLifecycleSession'; input: { sessionId: string; cancelMatters?: boolean } }
  | { method: 'discovery'; input: HbsDiscoveryAction }
}

// The IM and the follow-up repository, delivery decisions and link checks run in Electron.
// Only the transport, the source data and the discovery model output are synthetic.
export async function verifyFollowUp(win: BrowserWindow, directory: string, js: Evaluate, until: Evaluate) {
  const host = (source: string) => win.webContents.executeJavaScript(source)
  const capture = (name: string) => captureSecretary(win, directory, name)
  const file = path.join(directory, 'follow.sqlite')
  let db = new Database(file)
  let moved = false, live = true
  const plans = new Map<string, number>()
  const reports: string[] = []
  const connect = () => new FollowUpService(db, {
    owner: () => 'secretary-installation',
    account: () => 'calendar-account',
    now: () => Date.parse('2030-05-14T04:00:00Z'),
    quiet: () => ({ enabled: false, start: '23:00', end: '08:00' }),
    visible: id => ['chief', 'web', 'old'].includes(id),
    usageAvailable: id => live && id === 'period-1',
    plan: (key, at) => { plans.set(key, at); return key },
    unplan: key => { plans.delete(key) },
    send: async (_id, text, check) => { check(); reports.push(text) },
    instance: async () => ({
      revision: moved ? 'two' : 'one', state: 'verified', title: '东京客户会议',
      start: moved ? '2030-05-16T14:00:00+09:00' : '2030-05-16T15:00:00+09:00',
      end: moved ? '2030-05-16T15:00:00+09:00' : '2030-05-16T16:00:00+09:00',
      timeZone: 'Asia/Tokyo', location: '银座',
    }),
  })
  let service = connect()
  const discovery: HbsDiscoverySnapshot = {
    settings: { mode: 'on_demand', userOnly: true, intervalMinutes: 15, start: '00:00', end: '00:00', workspacePaths: [], sessionIds: [] },
    workspaces: ['E:/Project'], sessions: [{ id: 'web', title: '出行准备', workspacePath: 'E:/Project' }],
    pending: 0, running: false, candidates: [],
  }
  function discover(input: HbsDiscoveryAction) {
    if (input.action === 'configure') {
      discovery.settings = input.settings
      discovery.reason = 'missing_model'
    } else if (input.action === 'history') {
      discovery.history = { from: input.from, until: input.until, pending: 2 }
    } else if (input.action === 'cancelHistory') delete discovery.history
    else if (input.action === 'accept' || input.action === 'ignore') {
      const candidate = discovery.candidates.find(x => x.id === input.id)
      assert.ok(candidate && candidate.status === 'pending' && candidate.revision === input.revision)
      candidate.status = input.action === 'accept' ? 'accepted' : 'ignored'
      if (input.action === 'accept') service.accept(candidate, input.matterId)
    }
    return discovery
  }
  const actions: string[] = []
  await host(`
    const requests=[], waiters=[];
    window.relayFollow = data => waiters.length ? waiters.shift()(data) : requests.push(data);
    window.nextFollow = () => requests.length ? requests.shift() : new Promise(resolve=>waiters.push(resolve));
    window.sendFollow = data => frame.contentWindow.postMessage(data,'*');
    snap.sleepNoticePending=false;
    push({changed:true});
    void 0;
  `)
  const relay = (async () => {
    for (;;) {
      const next: Request | null = await host('nextFollow()')
      if (!next) break
      const { requestId, request } = next
      let result
      try {
        let value
        if (request.method === 'followUp') {
          actions.push(request.input.action)
          value = await service.request(request.input, request.input.sessionId)
          if (value.opened?.usageId) await host('window.openedUsage=' + JSON.stringify(value.opened.usageId))
        } else if (request.method === 'deleteLifecycleSession') {
          if (request.input.cancelMatters) service.cancelForSession(request.input.sessionId)
          value = { ok: true }
        } else value = discover(request.input)
        result = { ok: true, value }
      } catch (error) {
        result = { ok: false, error: { message: String(error) } }
      }
      await host('sendFollow(' + JSON.stringify({ channel: 'hbs:app-result', requestId, result }) + ')')
    }
  })()
  const click = (selector: string) => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const command = (label: string, selector = '#editor button') => js('[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(b=>b.textContent===' + JSON.stringify(label) + ').click()')
  const field = (selector: string, value: string) => js('{' +
    'const field=document.querySelector(' + JSON.stringify(selector) + ');field.value=' + JSON.stringify(value) +
    ';field.dispatchEvent(new Event("input",{bubbles:true}));field.dispatchEvent(new Event("change",{bubbles:true}));}')
  const has = (label: string) => until("document.querySelector('dialog[open]')?.innerText.includes(" + JSON.stringify(label) + ")")
  const back = () => click('#editor .form-head button')
  const recent = async () => {
    await click('#tools [aria-label=添加]')
    await command('近期活动与例程', '#menu button')
    await until("document.querySelector('.follow-up-list')?.getAttribute('aria-busy')==='false'")
  }
  const close = () => js("document.querySelector('dialog').close()")
  const theme = async (name: string, language: string) => {
    const dark = name === 'dark', paper = name === 'paper'
    const tokens = {
      '--text-primary': dark ? '#ebeeee' : '#242424', '--text-secondary': dark ? '#c8ccd0' : '#555',
      '--text-tertiary': dark ? '#a5acad' : '#666', '--surface-1': dark ? '#242424' : paper ? '#faf6ec' : '#fff',
      '--surface-2': dark ? '#353535' : paper ? '#eae2d4' : '#ecefed', '--surface-elevated': dark ? '#303030' : '#fff',
      '--border-subtle': dark ? '#444' : '#ddd', '--accent': dark ? '#9ac2ff' : '#215eab',
    }
    await host('sendFollow(' + JSON.stringify({ channel: 'hbs:ui-environment', theme: name, language, tokens }) + ')')
    await until('document.documentElement.dataset.theme===' + JSON.stringify(name) + ' && document.documentElement.lang===' + JSON.stringify(language))
    await js("Promise.allSettled(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished)).then(()=>true)")
  }
  try {
    await js("if(document.querySelector('#im').dataset.side==='profile')document.querySelector('[data-profile-trigger]').click()")
    await recent()
    await command('新建事项')
    await until("!!document.querySelector('#editor [data-hbs-date-field]')")
    await field('#editor input[type=text]', '日本出差')
    await field('#editor textarea', '留意会议变化，并在周三前准备好演示文稿。')
    await field('#editor input[type=datetime-local]', '2030-05-15T09:00')
    await command('保存')
    await has('日本出差')
    const matter = service.snapshot().matters[0]
    assert.equal(matter.title, '日本出差')
    assert.equal(plans.size, 1)
    await click('[data-entry^="matter:"]')
    await has('编辑与改期')
    await command('编辑与改期')
    await field('#editor input[type=datetime-local]', '2030-05-15T10:00')
    await back()
    await has('尚未保存更改')
    await command('继续编辑')
    await command('保存')
    await has('编辑与改期')
    const changed = service.snapshot().matters[0]
    assert.equal(changed.dueAt, Date.parse('2030-05-15T10:00'))
    assert.equal(changed.version, 2)
    assert.deepEqual([...plans.values()], [changed.dueAt])
    await command('编辑与改期')
    await command('保存')
    await has('编辑与改期')
    assert.equal(actions.filter(x => x === 'update').length, 1)
    await close()
    await service.request({ action: 'update', id: matter.id, version: 2, calendarId: 'tokyo', minutesBefore: 30 })
    moved = true
    await service.tick()
    await service.tick()
    assert.equal(reports.length, 1)
    assert.ok([...plans.values()].includes(Date.parse('2030-05-16T13:30:00+09:00')))
    const event = service.snapshot().events.find(x => x.source === 'calendar')
    assert.ok(event && event.state === 'sent')
    const usage = service.rows.record({
      source: 'usage', usageId: 'period-1', title: '后台测试', body: '昨晚的后台测试中，重试次数比之前多。', state: 'sent', label: '查看这段用量',
    }, Date.now())
    assert.ok(usage)
    await host(`
      chats.chief = [
        { id:'request',role:'user',text:'下周去日本出差，会议有变化告诉我。周三提醒我准备演示文稿。' },
        { id:'trip',role:'assistant',text:'我会留意会议变化。文稿提醒已定在周三上午十点。' },
        { id:'research',role:'assistant',text:'合作方发来一份新的议程，提到了演示顺序。',proactiveMeta:{
          sourceId:'email',sourceLabel:'工作邮箱',matterKey:'agenda',whyYouSeeThis:'邮件内容与出差安排有关。',evidence:['合作方邮件 · 会议议程','工作记录 · 准备演示文稿'] } },
        { id:'calendar',role:'assistant',text:${JSON.stringify(reports[0])},followUp:{eventId:${JSON.stringify(event.id)},label:'查看日程'} },
        { id:'usage',role:'assistant',text:${JSON.stringify(usage.body)},followUp:{eventId:${JSON.stringify(usage.id)},label:'查看这段用量'} },
        { id:'question',role:'user',text:'现在还在跑吗？' },
      ].map((item,i)=>({...item,at:Date.now()-(6-i)*60000}));
      push({type:'history',sessionId:'chief'})
    `)
    await until("document.querySelectorAll('.follow-up-link').length===2")
    assert.equal(await js("document.querySelectorAll('#flow .proactive-card,#flow .proactive-evidence,#flow .proposal-actions').length"), 0)
    await capture('01-im')
    await js("document.querySelector('[data-message=research] [aria-label=更多消息操作]').focus();document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'F10',shiftKey:true}))")
    const key = (key: string) => js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:" + JSON.stringify(key) + "}))")
    await key('ArrowDown')
    assert.equal(await js('document.activeElement.textContent'), '为什么提醒我')
    await capture('02-menu')
    await key('Escape')
    assert.equal(await js("document.activeElement.getAttribute('aria-label')"), '更多消息操作')
    await js("document.querySelector('[data-message=research]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:620,clientY:250}))")
    await command('为什么提醒我', '#menu button')
    await has('合作方邮件')
    await capture('03-source')
    await close()
    await click('[data-message=usage] .follow-up-link')
    await host("new Promise(resolve=>{const check=()=>window.openedUsage==='period-1'?resolve(true):setTimeout(check,10);check()})")
    live = false
    await click('[data-message=usage] .follow-up-link')
    await until("document.querySelector('#status').innerText.includes('无权访问')")
    await click('#status button')
    await click('[data-message=calendar] [aria-label=更多消息操作]')
    await until("document.querySelector('#menu').innerText.includes('停止跟进 · 日本出差')")
    await command('停止跟进 · 日本出差', '#menu button')
    await has('共享任务继续运行')
    await close()
    assert.equal(service.snapshot().matters[0].status, 'active')
    await click('[data-message=calendar] .follow-up-link')
    await has('东京客户会议')
    await command('静音')
    await has('已静音')
    assert.equal(service.snapshot().matters[0].muted, true)
    await command('暂停')
    await has('已暂停')
    assert.equal(plans.size, 0)
    await command('恢复')
    await has('正在跟进')
    assert.equal(plans.size, 2)
    await capture('04-matter')
    await close()
    db.close()
    db = new Database(file)
    service = connect()
    assert.equal(service.snapshot().matters[0].muted, true)
    await click('[data-session=web]')
    await until("document.querySelector('.head-name').textContent==='小蓝'")
    await recent()
    await click('[data-group=active]')
    await has('日本出差')
    await click('[data-entry^="matter:"]')
    await has('已静音')
    await command('恢复提醒')
    await until("!!document.querySelector('[data-matter]') && !document.querySelector('#editor').innerText.includes('已静音')")
    await back()
    await click('[aria-label="跟进通知"]')
    await has('默认通知方式')
    await field('#editor select', 'digest')
    await until("!!document.querySelector('#editor input[type=time][data-hbs-date-field]')")
    assert.equal(await js("document.querySelector('.time-zone-field select').value"), 'system')
    await js(`{
      const time=document.querySelector('#editor input[type=time]')
      const box=time.getBoundingClientRect()
      time.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1,clientX:box.left+box.width/2,clientY:box.top+8}))
    }`)
    await until("!!document.querySelector('hbs-date-panel:popover-open .hbs-clock-values')")
    await field('.hbs-clock-segment:last-child input', '15')
    assert.equal(await js("document.querySelector('hbs-date-panel input[name=minutes]').value"), '15')
    assert.equal(await js("document.querySelector('#editor input[type=time]').value"), '09:00')
    await capture('05a-clock')
    await click('.hbs-date-apply')
    const zoneTrigger = '.time-zone-field .hbs-search-select-trigger'
    const zoneSearch = '.hbs-search-select input[role=combobox]'
    await until("!!document.querySelector('.time-zone-field .hbs-search-select-trigger')")
    await js("document.querySelector('.time-zone-field .hbs-search-select-trigger').scrollIntoView({block:'center'})")
    await js("new Promise(resolve => requestAnimationFrame(() => resolve(true)))")
    await click(zoneTrigger)
    await until("!!document.querySelector('.hbs-search-select [role=listbox]')")
    const nepal = await js("Intl.supportedValuesOf('timeZone').find(id=>/^Asia\\/Kath?mandu$/.test(id))") as string
    assert.ok(nepal)
    assert.ok(await js(`(() => {
      const listed = new Set([...document.querySelector('.time-zone-field select').options].map(option => option.value))
      return Intl.supportedValuesOf('timeZone').every(id => listed.has(id))
    })()`))
    await field(zoneSearch, 'UTC+05:45')
    await until("!!document.querySelector('.hbs-search-select [role=option]')")
    await capture('05b-time-zone')
    await click('.hbs-search-select [role=option][data-value="' + nepal + '"]')
    assert.equal(await js("document.activeElement?.matches('.hbs-search-select-trigger')"), true)
    await capture('05-policy')
    await command('保存')
    await has('新建事项')
    assert.equal(service.snapshot().policy.digestTime, '09:15')
    assert.equal(service.snapshot().policy.timeZone, nepal)
    assert.equal(service.snapshot().policy.timeZoneMode, 'fixed')
    await click('[aria-label="协作与需求识别"]')
    await has('按需协作')
    await field('#editor select', 'proactive')
    await js("document.querySelector('.discovery-sources summary').click();document.querySelector('.discovery-sources input').click()")
    await capture('06-permission')
    await command('保存')
    await has('一次性分析历史')
    assert.deepEqual(discovery.settings.workspacePaths, ['E:/Project'])
    await command('一次性分析历史')
    await field('#editor input[type=datetime-local]', '2026-05-12T14:00')
    await field('#editor label:last-of-type input[type=datetime-local]', '2026-05-13T09:00')
    await command('开始分析')
    await has('取消历史分析')
    await command('取消历史分析')
    await has('一次性分析历史')
    assert.equal(discovery.history, undefined)
    await close()
    discovery.candidates = [
      { id: 'trip', title: '规划一次日本旅行', reason: '你提到想去日本，时间还没确定。', updatedAt: Date.now(), revision: 3, status: 'pending', evidenceCount: 2, sessionId: 'web', messageId: 'maybe', workspacePath: 'E:/Project' },
    ]
    await recent()
    await click('[data-group=suggest]')
    await click('[data-entry="suggestion:trip"]')
    await has('接受后')
    await capture('07-suggestion')
    await command('接受')
    await until("document.querySelector('.follow-up-list')?.getAttribute('aria-busy')==='false' && !document.querySelector('[data-entry^=suggestion]')")
    assert.equal(service.snapshot().matters.length, 2)
    await close()
    await click('[data-session=chief]')
    await until("!!document.querySelector('[data-message=calendar]')")
    await theme('dark', 'zh-CN')
    await recent()
    await capture('08-activity-dark')
    await click('[data-group=history]')
    await click('[data-entry="event:' + event.id + '"]')
    await has('已发到秘书会话')
    await capture('09-event-dark')
    await close()
    await theme('paper', 'zh-CN')
    win.setContentSize(528, 745)
    await until("innerWidth<=528")
    await capture('10-im-paper')
    await theme('eink', 'en-US')
    await until("!!document.querySelector('[aria-label=Add]')")
    await click('#tools [aria-label=Add]')
    await command('Recent activity and routines', '#menu button')
    await has('Follow-ups')
    await click('[data-group=active]')
    await until("!!document.querySelector('[data-entry^=matter]')")
    await capture('11-activity-eink')
    await click('[data-entry="matter:' + matter.id + '"]')
    await has('Edit or reschedule')
    assert.equal(await js("document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"), true)
    await capture('12-detail-eink')
    await close()
    await theme('light', 'zh-CN')
    await service.request({ action: 'create', title: '归档前的差旅准备', goal: '请帮我核查日程'.repeat(30) }, 'old')
    const archived = service.snapshot().matters[0]
    await until("!!document.querySelector('[aria-label=助手中心管理]')")
    await click('[aria-label=助手中心管理]')
    await command('例程', '.tabs button')
    await until("!!document.querySelector('#editor.drawer [data-proactive-card]')")
    const width = () => js("document.querySelector('#editor').getBoundingClientRect().width")
    const initialWidth = await width()
    await capture('12a-hub')
    const openRow = (title: string) => js(`{
      const row=[...document.querySelectorAll('#editor .settings-row')].find(b=>b.textContent.includes(${JSON.stringify(title)}))
      const r=row.getBoundingClientRect()
      document.elementFromPoint(r.left+18,r.top+r.height/2).click()
    }`)
    await openRow('跟进通知')
    await until("!!document.querySelector('.time-zone-field .hbs-search-select-trigger')")
    assert.equal(await width(), initialWidth)
    assert.equal(await js("document.querySelector('.time-zone-field select').value"), nepal)
    await capture('12b-policy')
    await click(zoneTrigger)
    await click('.hbs-search-select [role=option][data-value=system]')
    await command('保存')
    await until("!!document.querySelector('#editor .tabs')")
    assert.equal(service.snapshot().policy.timeZoneMode, 'system')
    await openRow('协作与需求识别')
    await has('按需协作')
    assert.equal(await width(), initialWidth)
    await back()
    await until("!!document.querySelector('#editor .tabs')")
    assert.equal(await width(), initialWidth)
    await command('归档', '.tabs button')
    await until("!!document.querySelector('[data-lifecycle-session=old]')")
    await command('彻底删除', '[data-lifecycle-session=old] button')
    await has('同时取消以上事项的跟进')
    assert.equal(await js("document.querySelector('#editor input[type=checkbox]').checked"), false)
    await click('#editor input[type=checkbox]')
    await capture('13-delete-source')
    await command('彻底删除')
    await until("!!document.querySelector('[data-archive-list]')")
    assert.equal(service.rows.find(archived.id)?.status, 'cancelled')
    await close()
    await recent()
    await click('[data-group=history]')
    await click('[data-entry="matter:' + archived.id + '"]')
    await has('已取消')
    assert.equal(await js("document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"), true)
    await command('忘记事项')
    await has('永久删除')
    await command('忘记事项')
    await until("!!document.querySelector('.follow-up-list') && !document.querySelector('[data-entry=\"matter:" + archived.id + "\"]')")
    assert.equal(service.rows.find(archived.id), undefined)
    assert.ok(service.rows.find(matter.id))
    await close()
    win.setContentSize(1024, 768)
    await host(`
      chats.chief.push({id:'mail',role:'assistant',at:Date.now(),text:'我写好了给合作方的回信，请你过目。',proposals:[{
        id:'reply',channel:'email',kind:'email_compose',status:'pending',title:'确认会议安排',
        editableDraft:{to:'office@example.org',subject:'确认东京会议时间',body:'您好，周四下午两点的会议时间已确认。'}
      }]});
      push({type:'history',sessionId:'chief'})
    `)
    await until("document.querySelectorAll('[data-proposal-id=reply] .proposal-actions button').length===3")
    await js("document.querySelector('[data-proposal-id=reply]').scrollIntoView({block:'center'})")
    await capture('14-proposal')
    await command('忽略', '[data-proposal-id=reply] .proposal-actions button')
    await until("!!document.querySelector('[data-proposal-id=reply].dismissed')")
    assert.deepEqual(await host('window.resolvedProposal'), { id: 'reply', action: 'dismiss' })
    assert.ok(actions.includes('open') && actions.includes('create') && actions.includes('update') && actions.includes('unmute'))
  } finally {
    await host('relayFollow(null)')
    await relay
    db.close()
  }
}
