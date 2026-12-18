// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { BrowserWindow, type WebContents } from 'electron'

export async function verifyExtensionTabBridge(options: WebContents, base: string, findTab: (id: number) => WebContents | undefined) {
  await options.executeJavaScript(`new Promise(resolve => {
    const frame = document.createElement('iframe')
    frame.onload = () => resolve(true)
    frame.src = chrome.runtime.getURL('popup.html#child')
    document.body.append(frame)
  })`)
  const extensionFrame = options.mainFrame.frames.find(frame => frame.url.endsWith('#child'))
  assert.ok(extensionFrame)
  assert.equal(await extensionFrame.executeJavaScript('browser.tabs.getCurrent().then(tab => tab.id)'), options.id)
  const navigationUrl = base + '/bridge-navigation'
  const tabId: number = await options.executeJavaScript(`(async () => {
    globalThis.tabBridgeEvents = []
    globalThis.filteredNavigation = []
    browser.webNavigation.onCommitted.addListener(e => filteredNavigation.push(e.url), {url:[
      {hostEquals:'127.0.0.1', pathPrefix:'/bridge-', schemes:['http']}, {hostSuffix:'.invalid'}
    ]})
    browser.webNavigation.onCommitted.addListener(e => filteredNavigation.push('wrong'), {url:[{urlMatches:'never-match-this-host'}]})
    for (const name of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onCreatedNavigationTarget', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']) {
      browser.webNavigation[name].addListener(details => globalThis.tabBridgeEvents.push({ name, ...details }))
    }
    chrome.tabs.onZoomChange.addListener(details => globalThis.tabBridgeEvents.push({ name: 'zoom', ...details }))
    const tab = await browser.tabs.create({ url: ${JSON.stringify(navigationUrl)} })
    return tab.id
  })()`)
  const tab = findTab(tabId)
  assert.ok(tab)
  await tab.executeJavaScript("history.pushState({}, '', '/bridge-history'); history.pushState({}, '', '#via-history'); location.hash = 'anchor'; true")
  const frameDetails = await options.executeJavaScript(`(async () => {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: ${tabId} })
    const sub = frames.find(frame => frame.frameId !== 0)
    return sub && chrome.webNavigation.getFrame({ documentId: sub.documentId })
  })()`)
  assert.equal(frameDetails.url, base + '/frame')
  assert.equal(frameDetails.parentFrameId, 0)
  assert.ok(frameDetails.documentId)
  const popupUrl = base + '/subframe-target'
  const targetEvent = options.executeJavaScript(`new Promise(resolve => {
    const listen = details => {
      if (details.url === ${JSON.stringify(popupUrl)}) { browser.webNavigation.onCreatedNavigationTarget.removeListener(listen); resolve(details) }
    }
    browser.webNavigation.onCreatedNavigationTarget.addListener(listen)
  })`)
  const opener = tab.mainFrame.frames.find(frame => frame.url === frameDetails.url)
  assert.ok(opener)
  await opener.executeJavaScript(`window.open(${JSON.stringify(popupUrl)}); true`, true)
  const created = await targetEvent
  assert.equal(created.sourceTabId, tabId)
  assert.equal(created.sourceFrameId, frameDetails.frameId)
  assert.notEqual(created.tabId, tabId)
  await options.executeJavaScript(`browser.tabs.remove(${created.tabId})`)
  const result = await options.executeJavaScript(`(async () => {
    const id = ${tabId}
    const other = await browser.tabs.getCurrent()
    const win = await chrome.windows.getCurrent({ populate: true })
    const before = chrome.runtime.lastError?.message
    const during = await new Promise(resolve => chrome.tabs.get(-99, () => resolve(chrome.runtime.lastError?.message)))
    const after = chrome.runtime.lastError?.message
    const rejected = await chrome.tabs.get(-99).then(() => false, error => String(error).includes('No browser tab'))
    const protectedWindow = await chrome.windows.remove(win.id).then(() => false, error => String(error).includes('工作区'))
    await browser.tabs.setZoomSettings(id, { mode: 'automatic', scope: 'per-tab' })
    await browser.tabs.setZoom(id, 3)
    await browser.tabs.update(other.id, { active: true })
    await browser.tabs.update(id, { active: true })
    return { ownId: other.id, hasTab: win.tabs.some(tab => tab.id === id), during, outside: Boolean(before || after),
      rejected, protectedWindow, zoom: await browser.tabs.getZoom(id), zoomMode: await browser.tabs.getZoomSettings(id) }
  })()`)
  assert.equal(result.ownId, options.id)
  assert.ok(result.hasTab && result.rejected && result.protectedWindow)
  assert.match(result.during, /No browser tab/u)
  assert.equal(result.outside, false)
  assert.ok(Math.abs(result.zoom - 3) < 1e-5)
  assert.equal(result.zoomMode.scope, 'per-tab')

  const events: { name: string; url?: string; frameId?: number; newZoomFactor?: number }[] =
    await options.executeJavaScript(`globalThis.tabBridgeEvents.filter(event => event.tabId === ${tabId})`)
  for (const name of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted']) {
    assert.ok(events.some(event => event.name === name && event.frameId === 0 && event.url === navigationUrl), JSON.stringify(events))
  }
  assert.ok(events.some(event => event.name === 'onDOMContentLoaded' && event.url === frameDetails.url && event.frameId === frameDetails.frameId), JSON.stringify(events))
  assert.ok(events.some(event => event.name === 'onHistoryStateUpdated' && event.url === base + '/bridge-history'))
  assert.ok(events.some(event => event.name === 'onHistoryStateUpdated' && event.url === base + '/bridge-history#via-history'), JSON.stringify(events))
  assert.ok(events.some(event => event.name === 'onReferenceFragmentUpdated' && event.url === base + '/bridge-history#anchor'))
  assert.ok(events.some(event => event.name === 'zoom' && Math.abs((event.newZoomFactor ?? 0) - 3) < 1e-5))
  assert.deepEqual(await options.executeJavaScript('globalThis.filteredNavigation'), [navigationUrl])
  const popup = await options.executeJavaScript(`(async () => {
    const popup = await chrome.windows.create({type:'popup',url:'popup.html#separate',focused:false,width:480,height:400})
    const win = await browser.windows.get(popup.id,{populate:true})
    const all = await chrome.windows.getAll({windowTypes:['popup']})
    const [tab] = await browser.tabs.query({windowId:popup.id,windowType:'popup'})
    await chrome.windows.update(popup.id,{width:520})
    return {id:popup.id,tab:tab.id,match:tab.id===win.tabs[0].id,unique:all.length===1 && all[0].id===popup.id}
  })()`)
  assert.ok(popup.match && popup.unique)
  const contents = BrowserWindow.fromId(popup.id)?.webContents
  assert.ok(contents)
  assert.deepEqual(await contents.executeJavaScript(`Promise.all([chrome.windows.getCurrent(),chrome.tabs.getCurrent()]).then(([win,tab])=>[win.id,tab.id,win.type])`), [popup.id, popup.tab, 'popup'])
  await options.executeJavaScript(`chrome.windows.remove(${popup.id})`)
  await assert.rejects(options.executeJavaScript(`chrome.windows.get(${popup.id})`))
  const grouping = await options.executeJavaScript(`(async () => {
    const events = []
    for (const name of ['onCreated','onUpdated','onMoved','onRemoved']) chrome.tabGroups[name].addListener(group => events.push([name,group.id]))
    const tab = await browser.tabs.duplicate(${tabId})
    const id = await chrome.tabs.group({tabIds:[${tabId}, tab.id]})
    await browser.tabGroups.update(id, {title:'Example',color:'blue'})
    await chrome.tabGroups.move(id, {index:0})
    const [group] = await chrome.tabGroups.query({title:'Example',color:'blue',windowId:-2})
    const members = await chrome.tabs.query({groupId:id})
    await chrome.tabs.ungroup([${tabId},tab.id])
    const removed = await chrome.tabGroups.get(id).then(()=>false,()=>true)
    await chrome.tabs.update(tab.id,{pinned:true})
    const pinned = await chrome.tabs.query({pinned:true})
    await browser.tabs.remove(tab.id)
    return [group.id===id, members.map(item=>item.index), removed, pinned.map(item=>item.index), events.filter(e=>e[1]===id).map(e=>e[0])]
  })()`)
  assert.deepEqual(grouping, [true, [0, 1], true, [0], ['onCreated', 'onUpdated', 'onMoved', 'onRemoved']])
  await options.executeJavaScript(`browser.tabs.remove(${tabId})`)
}
