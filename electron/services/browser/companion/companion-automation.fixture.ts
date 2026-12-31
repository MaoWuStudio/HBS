// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import type { BrowserWindow, WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import { SettingsApprovalHost, installSettingsApprovalHost } from '../../config/settings-approval-host'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, type HbsToolApprovalRequestedEvent } from '@shared/permissions/toolApprovals'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { issueHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { createHbsTurnPermissionState } from '../../tools/permissions/test-support/create-turn-permission-state'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { issueMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { executeHostBrowserTool } from '../../harness/runtime-control/runtime-browser-tool-executor'
import { installBrowserWorkbenchHost, type BrowserWorkbenchService } from '../browser-workbench-service'
import { bindBrowserCompanion, CompanionService } from './companion-service'
import { CompanionRegistry } from './companion-registry'
import { record } from './companion-protocol'
import type { CompanionPeer } from './companion-bridge'
import type { HbsBrowserCompanionTab } from '@hongbaoshu/frontend-api/plugin'

/** Substitute an isolated Electron page for the browser process. Host tool admission, CDP, and Playwright are real. */
export async function verifyCompanionAutomation(contents: WebContents, directory: string, browser: BrowserWorkbenchService, url: string, stage: (value: string) => void) {
  stage('companion registration')
  installBrowserWorkbenchHost(browser)
  const registry = new CompanionRegistry({ base:directory, bundle:process.argv[3], home:directory, platform:'linux', browserLocations:{}, executable:process.execPath })
  registry.statusAsync = async browser => browser === 'chrome' ? 'registered' : 'missing'
  const service = new CompanionService(registry, () => {}, async () => {})
  bindBrowserCompanion(service)
  await service.request({action:'status'})
  assert.equal(service.state().registrations.chrome, 'registered')
  const target = {engine:'companion',profileId:'fixture',tabId:'1'} as const
  let attaches = 0, detached = 0, takeoverAtNextWait = false
  const peer: CompanionPeer = {
    close() {},
    async request(action, fields = {}) {
      assert.equal(fields.tabId, '1')
      if (action === 'resume') return {}
      if (action === 'attach') {
        contents.debugger.attach('1.3'); attaches++
        const info = await contents.debugger.sendCommand('Target.getTargetInfo')
        return {targetId: info.targetInfo.targetId}
      }
      if (action === 'release') { if (contents.debugger.isAttached()) contents.debugger.detach(); detached++; return {} }
      assert.equal(action,'cdp')
      if (takeoverAtNextWait && fields.method === 'Runtime.callFunctionOn') {
        takeoverAtNextWait = false
        queueMicrotask(() => service.receive(peer,{kind:'tab_detached',tabId:'1',phase:'human'}))
      }
      return contents.debugger.sendCommand(String(fields.method), record(fields.params), typeof fields.sessionId === 'string' ? fields.sessionId : undefined)
    },
  }
  contents.debugger.on('message', (_event,method,params,sessionId) => service.receive(peer,{kind:'cdp_event',tabId:'1',method,params,sessionId:sessionId || undefined}))
  service.receive(peer,{kind:'profile',profileId:'fixture',browser:'chrome',profileName:'Fixture',allowNewTabs:false,tabs:[{tabId:'1',active:true,managed:false,windowId:1,url:contents.getURL(),title:'Fixture',phase:'waiting',documentRevision:0}]})
  const sessionId = 'companion-integration', workspaceId = 'companion-workspace'
  const binding = resolveMainHbsWorkspaceBinding({ sessionId, selectors:[directory], registeredWorkspaces:[{id:workspaceId,path:directory,sessionId}], platform:'win32' })
  if (binding.status !== 'ready') throw new Error(binding.reasonCode)
  const permissions = createHbsTurnPermissionState({sessionId, turnId:'test',workspaceBinding:binding.binding,selection:{schemaVersion:1,sessionId,profileId:':danger-full-access',approvalPolicy:'never',approvalReviewer:'user',revision:1,source:'session-metadata'}, platform:'win32',sourceEnvironment:{}})
  if (permissions.status !== 'ready') throw new Error(permissions.reasonCode)
  const capability = {...createBuiltinCapability('browser'),enabled:true,mounted:true,audit:{...createBuiltinCapability('browser').audit,verified:true,executable:true,checkedAt:new Date().toISOString(),reason:'ready',warnings:[]}}
  const context = issueMainWorkspaceToolExecutionContext({workspaceId,sessionId,rootPath:directory,accessMode:'workspace-write',revalidateRegistration:()=>true,actor:'main-agent'})
  let call = 0
  const invoke = async (args: Record<string,unknown>) => {
    stage('companion ' + args.action)
    const identity = 'fixture-' + (++call)
    const grant = issueHbsBaselineToolExecutionGrant({permissionState:permissions.state,providerToolCallIdentity:identity,capabilityId:capability.id,args})
    const result = await executeHostBrowserTool({capability,sessionId,args} as Parameters<typeof executeHostBrowserTool>[0],{
      permissionState:permissions.state, providerToolCallIdentity:identity, baselineGrant:grant!, executionContext:context,
      ...(args.action === 'screenshot' && args.locator ? { onProviderMediaReady: image => image.dispose() } : {}),
    })
    return { ...result, data:record(record(result.output).data) }
  }
  let approvals = 0
  const approvalWindow = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { send(channel: string, event: HbsToolApprovalRequestedEvent) {
      if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) {
        approvals++
        queueMicrotask(() => human.respond({ requestId: event.requestId, decision: 'reject' }))
      }
    } }),
  }) as unknown as BrowserWindow
  const approvalOptions = { getMainWindow: () => approvalWindow, isWindowTrusted: () => true }
  const human = new HumanToolApprovalHost(approvalOptions)
  const release = installHumanToolApprovalHost(human)
  installSettingsApprovalHost(new SettingsApprovalHost({ ...approvalOptions, reviewer: { review: async () => { throw new Error('unexpected automated approval') } } }))
  try {
    const listing = await invoke({action:'tabs'})
    assert.deepEqual((listing.data.companionTabs as HbsBrowserCompanionTab[]).map(tab => tab.target),[target])
    assert.equal(attaches,0)
    const opened = await invoke({action:'open',url})
    assert.equal(opened.ok,true,JSON.stringify(opened))
    assert.ok(browser.getState().tabs.some(tab => tab.id === record(opened.data.tab).id))
    assert.equal(attaches,0)
    for (const args of [{action:'snapshot'},{action:'type',locator:{label:'Name'},text:'companion'},{action:'click',locator:{role:'button',name:'Save'}}]) {
      const result = await invoke({...args,target,timeoutMs:8000})
      assert.equal(result.ok,true,JSON.stringify(result))
      assert.equal(contents.debugger.isAttached(),true)
    }
    assert.equal(attaches, 1, 'one debugger session for consecutive actions in this turn')
    assert.equal(detached, 0)
    assert.equal(await contents.executeJavaScript('document.querySelector("#result").textContent'),'Saved companion')
    await contents.executeJavaScript(`document.querySelector('#save').onclick=()=>{
      setTimeout(()=>{document.querySelector('#result').textContent='Delayed result'},160)
    };void 0`)
    const delayed = await invoke({action:'click',target,locator:{selector:'#save'},postSnapshot:{selector:'#result'}})
    assert.equal(delayed.ok,true,JSON.stringify(delayed.data))
    assert.match(JSON.stringify(delayed.data.postSnapshot),/Delayed result/u)
    assert.equal(attaches,1)
    service.finishTurn(sessionId,'test')
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(contents.debugger.isAttached(), false)
    const crop = await invoke({ action: 'screenshot', target, locator: { selector: '#save' } })
    assert.equal(crop.ok, true, JSON.stringify(crop.data))
    assert.ok(Number(crop.data.width) > 0 && Number(crop.data.height) > 0)
    await contents.executeJavaScript('document.querySelector("#name").type="password"')
    const sensitive = await invoke({action:'type',target,locator:{label:'Name'},text:'blocked',timeoutMs:5000})
    assert.equal(sensitive.ok,false)
    assert.equal(sensitive.data.approvalStatus, 'denied')
    assert.equal(approvals, 1)
    assert.equal(contents.debugger.isAttached(), false, 'denial releases the retained attachment')
    assert.equal(await contents.executeJavaScript('document.querySelector("#name").value'),'companion')
    await contents.executeJavaScript(`const login=document.createElement('form')
      login.innerHTML='<label>Nickname<input id="nickname"></label><input type="password"><button>Sign in now</button>'
      document.body.append(login)`)
    assert.equal((await invoke({action:'type',target,locator:{label:'Nickname'},text:'ordinary'})).ok,true)
    assert.equal(await contents.executeJavaScript('document.querySelector("#nickname").value'),'ordinary')
    assert.equal(approvals,1)
    assert.equal((await invoke({action:'click',target,locator:{role:'button',name:'Sign in now'}})).data.approvalStatus,'denied')
    assert.equal(approvals,2)
    await contents.executeJavaScript('const field=document.querySelector("#name"); field.type="text";field.name="passportNumber"')
    assert.equal((await invoke({action:'type',target,locator:{label:'Name'},text:'blocked'})).data.approvalStatus,'denied')
    await contents.executeJavaScript('const form=document.createElement("form");form.action="http://127.0.0.2:1/";form.innerHTML="<button>Submit form</button>";document.body.append(form)')
    assert.equal((await invoke({action:'click',target,locator:{role:'button',name:'Submit form'}})).data.approvalStatus,'denied')
    assert.equal(approvals,4)
    stage('companion capture')
    const frame = await service.frame(target,()=>{})
    assert.ok(frame.width > 0 && frame.height > 0)
    assert.ok(Number(crop.data.width) < frame.width && Number(crop.data.height) < frame.height)
    takeoverAtNextWait = true
    const interrupted = await invoke({action:'wait',target,locator:{text:'Absent'},timeoutMs:6000})
    assert.match(JSON.stringify(interrupted),/browser_user_takeover/u)
    const count = attaches
    assert.equal(service.tab(target)?.phase,'human')
    assert.equal((await invoke({action:'snapshot',target})).ok,false)
    assert.equal(attaches,count)
    assert.equal(contents.debugger.isAttached(),false)
    assert.ok(detached >= count)
    assert.equal(service.tab(target)?.control?.owner.sessionId, sessionId)
    await service.control(target,'resume')
    assert.match(JSON.stringify(await invoke({action:'click',target,locator:{role:'button',name:'Save'}})), /browser_observation_required/u)
    assert.equal((await invoke({action:'screenshot',target})).error,'browser_provider_image_sink_unavailable')
    assert.equal(service.tab(target)?.control?.observationRequired,true)
    assert.equal((await invoke({action:'snapshot',target})).ok,true)
    assert.equal(service.tab(target)?.control?.observationRequired,false)
  } finally { release(); bindBrowserCompanion(undefined) }
}
