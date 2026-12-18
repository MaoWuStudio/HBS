// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { ipcMain, type BrowserWindow, type WebFrameMain } from 'electron'
import { getExtensionManager } from '../extension-manager-instance'
import { saveHeadlessBrowserSetup } from '../../browser/headless-browser-mcp'
import { listBrowserControlActivities } from '../../browser/browser-control-activity'
import { getBrowserWorkbenchHost } from '../../browser/browser-workbench-service'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../../tools/mcp/mcp-trusted-runtime-authority'
import { resolveHostMcpServerAsset, createHostMcpAssetProvenance, revalidateHostMcpServerToolBinding } from '../../harness/mcp/mcp-host-asset-registry'
import { callManagedMcpTool } from '../../tools/mcp/mcp-server-lifecycle'
import { closeSessionMcpConnections } from '../../tools/mcp/mcp-session-connections'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { CHAT_TURN_CONTROL_CHANNEL } from '@shared/chat/chatTurnControl'
import type { HbsBrowserPageFrame } from '@hongbaoshu/frontend-api/plugin'

/** The installed, renamed UI controls the SAME MCP page through the public Host bridge. */
export async function runBrowserHandoffUi(input: {
  win: BrowserWindow; frame: WebFrameMain; project: string; sessionId: string; workspacePath: string; url: string
  capture: (name: string) => Promise<void>
}) {
  const { win, frame, sessionId, workspacePath } = input
  const executablePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  assert.ok(existsSync(executablePath), 'This Windows browser acceptance fixture requires Edge')
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check: () => Promise<unknown> | unknown, label: string) => { for (let n = 0; n < 160; n++) { if (await check()) return; await sleep(50) } throw new Error(label) }
  const ui = (code: string) => frame.executeJavaScript(code)
  const publicRequest = async <T,>(method: string, value: object): Promise<T> => {
    const result = await ui(`new Promise(resolve=>{const requestId=crypto.randomUUID();const listener=event=>{if(event.data?.requestId===requestId){window.removeEventListener('message',listener);resolve(event.data.result)}};window.addEventListener('message',listener);parent.postMessage({channel:'hbs:app',requestId,type:'browser:request',request:${JSON.stringify({ method, input: value })}},'*')})`)
    assert.ok(result && typeof result === 'object' && 'ok' in result && 'value' in result)
    assert.equal(result.ok, true, JSON.stringify(result)); return result.value as T
  }
  await getExtensionManager().installDirectory(path.join(input.project, 'build/plugins/browser-control'))
  configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'browser-ui-fixture' })
  await saveHeadlessBrowserSetup({ enabled: true, settings: { schemaVersion: 1, browser: 'msedge', retainSession: true, executablePath } })
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const binding = resolveHostMcpServerAsset({ serverId: HEADLESS_BROWSER_MCP_ID, sessionId, workspacePath })
    const result = await callManagedMcpTool(binding.asset, name, args, { workspacePath, hostAssetProvenance: createHostMcpAssetProvenance(binding), turnId: 'ui-fixture-turn', callId: name,
      session: { sessionId, identity: sessionId, isCurrent: () => revalidateHostMcpServerToolBinding(binding) } })
    assert.equal(result.ok, true, JSON.stringify(result)); return result
  }
  // The fixture owns an ongoing model turn; restoring it must not admit another
  // user turn. Admission for completed main/child turns has separate UI tests.
  ipcMain.handle(CHAT_TURN_CONTROL_CHANNEL, () => ({ ok: true, snapshot: { active: { turnId: 'ui-fixture-turn' } } }))
  try {
    await call('browser_navigate', { url: input.url })
    const session = listBrowserControlActivities().find(entry => entry.sessionId === sessionId && entry.connected)!
    const target = { engine: 'headless', sessionId, connectionId: session.connectionId!, tabId: session.tabs[0].id } as const
    await win.webContents.executeJavaScript(`window.pluginFixture.presentation(${JSON.stringify({ visible: true, layoutKey: 'headless-acceptance', pageTarget: target })})`)
    await until(() => ui('Boolean(document.querySelector("img[alt=无头浏览器画面]")?.naturalWidth)'), 'Installed headless frame did not render')
    assert.equal(getBrowserWorkbenchHost().getState().tabs.length, 1, 'Viewing headless must not create an embedded duplicate')
    const clickMenu = async (label: string) => {
      await ui('document.querySelector("[aria-label=更多]").click()')
      await until(() => ui(`Array.from(document.querySelectorAll('button')).some(button=>button.textContent===${JSON.stringify(label)})`), `${label} missing`)
      await ui(`Array.from(document.querySelectorAll('button')).find(button=>button.textContent===${JSON.stringify(label)}).click()`)
    }
    await clickMenu('接管页面')
    await until(() => ui('document.querySelector("textarea[aria-label=向网页输入]")?.disabled===false'), 'Headless takeover did not enable actual input')
    const before = await ui('document.querySelector("img[alt=无头浏览器画面]").getBoundingClientRect().toJSON()')
    const image = await publicRequest<HbsBrowserPageFrame>('getPageFrame', { target })
    await ui(`(()=>{const img=document.querySelector('img[alt=无头浏览器画面]'),box=img.getBoundingClientRect(),scale=Math.min(box.width/${image.width},box.height/${image.height});img.parentElement.dispatchEvent(new PointerEvent('pointerdown',{clientX:box.left+120*scale,clientY:box.top+18*scale,bubbles:true,button:0}));})()`)
    await ui(`(()=>{const field=document.querySelector('textarea[aria-label=向网页输入]');field.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'真实界面接管');field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'真实界面接管'}));})()`)
    await until(() => ui('document.querySelector("textarea[aria-label=向网页输入]")?.value===""'), 'IME draft did not finish')
    await sleep(250)
    await input.capture('browser-headless-takeover.png')
    await clickMenu('继续 AI')
    await until(() => listBrowserControlActivities().some(value => value.connectionId === target.connectionId && value.control?.phase === 'waiting'), 'Resume did not reach the same MCP owner')
    const snapshot = await call('browser_snapshot')
    assert.match(JSON.stringify(snapshot.content), /真实界面接管/)
    const snapshotText = snapshot.content?.flatMap(block => typeof block === 'object' && block && 'text' in block ? String(block.text) : []).join('\n') ?? ''
    const save = snapshotText.match(/button "Save" \[ref=([^\]]+)\]/)?.[1]
    assert.ok(save, snapshotText)
    await call('browser_click', { target: save })
    assert.match(JSON.stringify((await call('browser_snapshot')).content), /Saved: 真实界面接管/)
    const after = await ui('document.querySelector("img[alt=无头浏览器画面]").getBoundingClientRect().toJSON()')
    assert.deepEqual(after, before, 'Activity changes must not shift the viewport')
    await input.capture('browser-headless-resumed.png')
    await clickMenu('仅查看最近截图')
    assert.equal(await ui('document.querySelector("textarea[aria-label=向网页输入]").disabled'), true)
    await until(() => ui('document.body.textContent.includes("最近截图，只读")'), 'Screenshot mode must be labelled')
    await publicRequest('controlPage', { target, action: 'close' })
    const lost = await ui(`new Promise(resolve=>{const id=crypto.randomUUID();const listener=e=>{if(e.data?.requestId===id){window.removeEventListener('message',listener);resolve(e.data.result)}};window.addEventListener('message',listener);parent.postMessage({channel:'hbs:app',requestId:id,type:'browser:request',request:{method:'getPageFrame',input:{target:${JSON.stringify(target)}}}},'*')})`)
    assert.ok(lost && typeof lost === 'object' && 'ok' in lost)
    assert.equal(lost.ok, false, 'A closed page must not redirect an old reference')
  } finally {
    ipcMain.removeHandler(CHAT_TURN_CONTROL_CHANNEL)
    await closeSessionMcpConnections(sessionId)
    await win.webContents.executeJavaScript('window.pluginFixture.presentation({visible:true,layoutKey:"after-headless"})')
  }
}
