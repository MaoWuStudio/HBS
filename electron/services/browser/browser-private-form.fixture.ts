// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { WebContentsView, type BrowserWindow } from 'electron'
import type { BrowserWorkbenchService } from './browser-workbench-service'

/** Real user-input events in an isolated test window; no model or real profile is involved. */
export async function submitSyntheticAccount(browser: BrowserWorkbenchService, window: BrowserWindow, url: string, username: string, password: string, gesture = true) {
  const until = async (check: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)) }
    throw new Error('Synthetic form condition timed out')
  }
  const opened = await browser.open({ url }), tabId = opened.activeTabId!
  await until(() => !browser.getState().loading)
  window.showInactive(); browser.setBounds({ x: 0, y: 0, width: 700, height: 500 })
  const view = window.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents.getURL() === url)
  assert.ok(view)
  const page = view.webContents
  await until(() => page.debugger.isAttached())
  const contexts: { id: number; name: string }[] = [], bindings: string[] = []
  const observe = (_event: unknown, method: string, params: { context?: { id: number; name: string }; name?: string }) => { if (method === 'Runtime.executionContextCreated' && params.context) contexts.push(params.context); if (method === 'Runtime.bindingCalled') bindings.push(params.name ?? '') }
  page.debugger.on('message', observe)
  await page.debugger.sendCommand('Runtime.enable')
  await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await until(async () => {
    for (const context of contexts.filter(context => context.name === 'hbs-private-form-observation')) {
      const value = await page.debugger.sendCommand('Runtime.evaluate', { contextId: context.id, expression: 'Boolean(window.__hbsPrivateFormListening)' })
      if (value.result.value === true) return true
    }
    return false
  })
  page.focus()
  await page.executeJavaScript('window.__fixtureInputs=[];window.__fixtureGestures=[];document.addEventListener("input",event=>window.__fixtureInputs.push(event.isTrusted));for(const type of ["click","keydown","submit"])document.addEventListener(type,event=>window.__fixtureGestures.push({type,trusted:event.isTrusted,target:event.target.tagName,prevented:event.defaultPrevented}),true)')
  for (const [name, value] of [['username', username], ['password', password]]) {
    await page.executeJavaScript(`document.querySelector('[name="${name}"]').focus()`)
    await page.insertText(value)
  }
  assert.equal(await page.executeJavaScript('Boolean(document.querySelector("[name=password]").value)'), true, 'The isolated page receives native text input')
  assert.equal(await page.executeJavaScript('window.__fixtureInputs.includes(true)'), true, 'The page receives trusted input events')
  try { await until(() => browser.getState().tabs.find(tab => tab.id === tabId)?.privatePage === true) }
  catch { const worlds = await Promise.all(contexts.filter(context => context.name === 'hbs-private-form-observation').map(async context => ({ name: context.name, check: await page.debugger.sendCommand('Runtime.evaluate', { contextId: context.id, expression: '[Boolean(window.__hbsPrivateFormListening),typeof __hbsPrivateFormObservation]' }) }))); throw new Error(JSON.stringify({ worlds, bindings })) }
  page.debugger.off('message', observe)
  await assert.rejects(() => browser.captureSnapshot({ tabId, includeScreenshot: true }), /browser_private_login_waiting_user/u)
  if (gesture) {
    // CDP dispatch stays in this isolated native page and does not require stealing OS focus.
    await page.executeJavaScript('document.querySelector("button").focus()')
    const { targetInfo } = await page.debugger.sendCommand('Target.getTargetInfo')
    const { sessionId } = await page.debugger.sendCommand('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true })
    try {
      await page.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
      await page.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
    } finally { await page.debugger.sendCommand('Target.detachFromTarget', { sessionId }) }
  } else await page.executeJavaScript('document.querySelector("form").requestSubmit()')
  try { await until(async () => (page.getURL().endsWith('/business') || await page.executeJavaScript('Boolean(document.querySelector("[data-fixture-business]"))')) && !browser.getState().tabs.find(tab => tab.id === tabId)?.loading) }
  catch { throw new Error(JSON.stringify({ path: new URL(page.getURL()).pathname, visible: view.getVisible(), bounds: view.getBounds(), active: browser.getState().activeTabId === tabId, gestures: await page.executeJavaScript('window.__fixtureGestures'), error: browser.getState().tabs.find(tab => tab.id === tabId)?.lastError })) }
  browser.setBounds(null)
  return { engine: 'embedded' as const, tabId }
}
