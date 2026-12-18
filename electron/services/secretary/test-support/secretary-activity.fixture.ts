// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../../providers/testing/fetch-loopback-server'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { app, BrowserWindow, type WebContentsView } from 'electron'
import { BrowserWorkbenchService } from '../../browser/browser-workbench-service'
import { BrowserUserPreferencesStore } from '../../browser/browser-user-preferences'
import { createBrowserPluginPort } from '../../browser/browser-plugin-port'
import { createSession, closeDatabase, patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import type { ExtensionWorkbenchScope } from '../../extensions/extension-workbench-domain'
import { captureSecretary } from './secretary-rich.fixture'

type Evaluate = (source:string) => Promise<unknown>
export async function verifyBrowserActivity(win: BrowserWindow,directory: string,js: Evaluate,until: Evaluate) {
  await mkdir(path.join(directory,'application'))
  app.getAppPath = () => path.join(directory,'application')
  createSession({ id:'chief',title:'秘书',createdAt:1,updatedAt:1 })
  patchMainSessionMetadataFields('chief',{set:{workspaceContext:'disabled',sessionProfile:'secretary-chief'}})
  const host = (source:string) => win.webContents.executeJavaScript(source)
  const server = createServer((_request,response) => {
    response.setHeader('Content-Type','text/html;charset=utf-8')
    response.end(`<!doctype html><title>本地日程</title>
      <style>body{margin:9%;font:24px system-ui;color:#213931;background:#f6faf8}
      section{padding:30px;background:white;border-radius:18px;border-left:7px solid #368365}
      small{color:#49685a}h2{margin:18px 0 4px}</style>
      <section><small>周五 · 会议安排</small><h2>工作计划讨论</h2><div>10:00 — 11:30</div></section>`)
  })
  const address = await listenOnFetchLoopback(server)
  const browserWindow = new BrowserWindow({width:940,height:650,show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}})
  const browser = new BrowserWorkbenchService(() => browserWindow, {
    preferences:new BrowserUserPreferencesStore(path.join(directory,'preferences.json')),
    isEnabled:()=>true,subscribeEnabled:()=>()=>{},
  })
  const port = createBrowserPluginPort(browser,{
    openExternalLink:async()=>{},selectLocalFile:async()=>null,saveScreenshot:async()=>null,
    parseAnnotationMutation:()=>{throw new Error('No annotations in this run')},
  })
  const abort = new AbortController()
  const scope: ExtensionWorkbenchScope = {
    installationId:'secretary',resourceScope:'workbench',bundledSecretary:true,sessionId:'chief',workspaceId:null,workspacePath:null,
    access:'read-write',signal:abort.signal,assertCurrent:()=>abort.signal.throwIfAborted(),
  }
  let frames=0
  const actions:string[]=[]
  await host(`
    const requests=[], waiters=[];
    window.relayActivity = data => waiters.length ? waiters.shift()(data) : requests.push(data);
    window.nextActivity = () => requests.length ? requests.shift() : new Promise(resolve=>waiters.push(resolve));
    window.sendActivity = data => frame.contentWindow.postMessage(data,'*');
    void 0;
  `)
  const relay = (async()=>{
    while (!abort.signal.aborted) {
      const next = await host('nextActivity()')
      if (!next) break
      const {requestId,request} = next
      if (request.method==='getActivityFrame') frames++
      if (request.method==='controlActivity') actions.push(request.input.action)
      let result
      try { result={ok:true,value:await port.request(scope,request)} }
      catch(error) { console.error(request.method,error); result={ok:false,error:{message:String(error)}} }
      if (!abort.signal.aborted) await host('sendActivity('+JSON.stringify({channel:'hbs:app-result',requestId,result})+')')
    }
  })()
  const emit = async (failure?:string) => {
    const value=await port.request(scope,{method:'getState'}) as import('@hongbaoshu/frontend-api/plugin').HbsBrowserState
    if (failure && value.activityPreviews?.[0]) value.activityPreviews[0].failure=failure
    await host('sendActivity('+JSON.stringify({channel:'hbs:workbench-changed',capability:'browserV1',value:{type:'state',value}})+')')
  }
  try {
    await browserWindow.loadURL('data:text/html,fixture')
    const tab=await browser.createSessionTab({sessionId:'chief',workspaceId:'workspace',url:'http://127.0.0.1:'+address.port+'/'})
    browser.selectTab(tab.id)
    browser.setBounds({x:0,y:0,width:920,height:520})
    const view = browserWindow.contentView.children[0] as WebContentsView
    view.webContents.setBackgroundThrottling(false)
    await view.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    await browserWindow.webContents.capturePage()
    const owner={sessionId:'chief',turnId:'morning',callId:'open'}
    browser.beginControl(tab.id,owner)
    await js("if(document.querySelector('#im').dataset.side==='profile')document.querySelector('[data-profile-trigger]').click()")
    await emit()
    const loaded="document.querySelector('.im-activity[data-phase=running] .im-activity-picture img')?.naturalWidth>0"
    const action=(key:string)=>js("document.querySelector('.im-activity [data-action="+key+"]').click()")
    const phase=(value:string)=>until("!!document.querySelector('.im-activity[data-phase="+value+"]')")
    await until(loaded)
    await js("document.querySelector('.im-activity [data-action=pause]').focus()")
    await captureSecretary(win,directory,'browser-running')
    await action('pause')
    await phase('paused')
    assert.ok(await js("document.querySelector('.im-activity-picture img').naturalWidth>0"))
    const paused=frames
    await captureSecretary(win,directory,'browser-paused')
    assert.equal(frames,paused)
    await emit()
    await host("sendActivity({channel:'hbs:app-ready',capabilities:{assistantHubV1:'read-write',browserV1:'read'}})")
    await until("!document.querySelector('.im-activity-actions button') && document.querySelector('.im-activity-open')?.disabled")
    await host("sendActivity({channel:'hbs:app-ready',capabilities:{assistantHubV1:'read-write',browserV1:'read-write'}})")
    await until("!!document.querySelector('.im-activity [data-action=resume]')")
    await action('resume')
    await phase('waiting')
    await action('takeover')
    await phase('human')
    await until("document.querySelector('#im').dataset.side==='browser'")
    await js("document.querySelector('[data-browser-trigger]').click()")
    await action('resume')
    await phase('waiting')
    // A human handoff invalidates the previous observation and its thumbnail.
    browser.beginControl(tab.id,{...owner,callId:'observe'},true)
    await emit()
    await phase('running')
    assert.equal(await js("!!document.querySelector('.im-activity img')"),false)
    const waiting = await port.request(scope, { method: 'getState' }) as import('@hongbaoshu/frontend-api/plugin').HbsBrowserState
    assert.equal(waiting.activityPreviews?.[0]?.canPreview, false)
    const snapshot = await browser.captureSnapshot({ tabId: tab.id, includeScreenshot: true })
    assert.ok(snapshot.screenshotDataUrl)
    browser.completeControl(tab.id,'observe',true)
    browser.beginControl(tab.id,{...owner,callId:'inspect'})
    await emit()
    await until(loaded)
    await emit('测试页面操作未完成')
    await phase('failed')
    assert.ok(await js("document.querySelector('.im-activity-error').innerText.includes('测试页面操作未完成') && document.querySelector('.im-activity-picture img')?.naturalWidth>0"))
    browser.finishTurn('chief','morning')
    await emit()
    await phase('ended')
    await until("!!document.querySelector('.im-activity-open img') && !document.querySelector('.im-activity-actions button')")
    await captureSecretary(win,directory,'browser-ended')
    await js("document.querySelector('.im-activity-open').click()")
    await until("document.querySelector('#im').dataset.side==='browser'")
    await js("document.querySelector('[data-browser-trigger]').click()")
    browser.closeTab(tab.id)
    await emit()
    await phase('expired')
    assert.equal(await js("document.querySelector('.im-activity-open').disabled && !document.querySelector('.im-activity img')"),true)
    await js("document.querySelector('[data-session=web]').click()")
    await until("!document.querySelector('.im-activity')")
    assert.ok(frames>=2)
    assert.deepEqual(actions,['pause','resume','takeover','resume','open'])
    assert.equal(await host('window.pageFrameCalls??0'),0)
  } finally {
    abort.abort()
    await host('relayActivity(null)')
    await relay
    browserWindow.destroy()
    server.close()
    await closeDatabase()
  }
}
