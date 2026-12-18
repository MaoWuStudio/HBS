// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import { app, BrowserWindow, WebContentsView, type WebContents } from 'electron'
import { BrowserWorkbenchService } from './browser-workbench-service'

const artifacts = process.argv[2]
app.setPath('userData', path.join(artifacts, 'profile'))
app.disableHardwareAcceleration()
let win: BrowserWindow, server: http.Server, current: WebContents | undefined, stage = 'setup'
const report: Record<string, unknown> = {}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function metrics(contents: WebContents) {
  const value = await contents.executeJavaScript(`(() => {
    const root = document.scrollingElement;
    return { viewport: root.clientWidth, content: root.scrollWidth, width: innerWidth };
  })()`) as { viewport: number; content: number; width: number }
  return { ...value, zoom: contents.getZoomFactor() }
}
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) { if (await check()) return; await sleep(25) }
  throw new Error(`${stage} timed out`)
}
const timeout = setTimeout(() => app.exit(2), 40_000)
async function run() {
  await app.whenReady()
  let firstPageUserAgent: string | undefined
  server = http.createServer((request, response) => {
    if (request.url === '/wide') firstPageUserAgent ??= request.headers['user-agent']
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page layout fixture</title>
      <style>body{margin:0}main{${request.url === '/responsive' ? 'width:100%' : 'width:1400px;min-width:1400px'};height:1600px;background:linear-gradient(90deg,#ddd,#cdf)}</style>
      <main><span>Left edge</span><span style="float:right">Right edge</span></main>`)
  })
  const { port } = await listenOnFetchLoopback(server)
  const base = `http://127.0.0.1:${port}`
  win = new BrowserWindow({ show: false, x: 40, y: 40, skipTaskbar: true, width: 1600, height: 1000, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  win.setContentSize(1600, 1000)
  await win.loadURL('data:text/html,Isolated browser layout fixture')
  const preferences = { retainSession: true, openLinksInPanel: true, allowedOrigins: [] }
  const browser = new BrowserWorkbenchService(() => win, { isEnabled: () => true, preferences: {
    get: () => preferences, set: patch => Object.assign(preferences, patch), grantLocalFile: () => {}, hasLocalFile: () => false,
    websitePolicy: () => ({ origins: preferences.allowedOrigins, restricted: preferences.allowedOrigins.length > 0 }), retainSession: () => preferences.retainSession, downloads: () => ({}),
  } })
  stage = 'wide-document'
  const opened = await browser.open({ url: `${base}/wide`, bounds: { x: 0, y: 0, width: 700, height: 650 } })
  const view = win.contentView.children.find(view => view instanceof WebContentsView) as WebContentsView
  const contents = view.webContents
  assert.match(firstPageUserAgent ?? '', /\bChrome\/[\d.]+\b/u)
  assert.doesNotMatch(firstPageUserAgent!, /(?:Electron|hongbaoshu(?:-workbench)?|鸿宝书)\//iu)
  assert.equal(await contents.executeJavaScript('navigator.userAgent'), firstPageUserAgent)
  assert.equal(contents.session.getUserAgent(), firstPageUserAgent)
  // The child must keep producing frames to acknowledge resizes in the hidden fixture.
  contents.setBackgroundThrottling(false)
  current = contents
  const hasAppliedZoom = (size: Awaited<ReturnType<typeof metrics>>) => Math.abs(size.width * size.zoom - view.getBounds().width) <= 2
  const fitted = async () => {
    const size = await metrics(contents)
    return hasAppliedZoom(size) && size.content <= size.viewport + 1
  }
  assert.equal(contents.getZoomFactor(), 1)
  assert.ok((await metrics(contents)).content > (await metrics(contents)).viewport)
  browser.setUserPreferences({ autoFitWidth: true })
  await until(fitted)
  report.initial = await metrics(contents)
  assert.ok((report.initial as { zoom: number }).zoom < 0.5)
  assert.equal(browser.getState().zoomFactor, 1)

  stage = 'resized-narrow'
  browser.setBounds({ x: 0, y: 0, width: 420, height: 650 })
  await until(fitted)
  report.narrow = await metrics(contents)
  assert.ok(contents.getZoomFactor() >= 0.25)

  stage = 'resized-wide'
  browser.setBounds({ x: 0, y: 0, width: 1200, height: 650 })
  await until(async () => contents.getZoomFactor() > 0.8 && await fitted())
  report.wide = await metrics(contents)
  assert.ok(contents.getZoomFactor() > 0.8 && contents.getZoomFactor() < 1)

  stage = 'user-zoom'
  const fittedZoom = contents.getZoomFactor()
  browser.setZoomFactor(1.4, opened.activeTabId!)
  await until(async () => {
    const size = await metrics(contents)
    return size.zoom > fittedZoom * 1.3 && hasAppliedZoom(size)
  })
  assert.equal(browser.getState().zoomFactor, 1.4)
  browser.setZoomFactor(1, opened.activeTabId!)
  await until(fitted)

  stage = 'explicit-preset'
  browser.setViewportPreset({ tabId: opened.activeTabId!, width: 1280 })
  await until(async () => (await metrics(contents)).width === 1280)
  assert.equal(contents.getZoomFactor(), 1)
  browser.setViewportPreset({ tabId: opened.activeTabId!, width: 375, height: 812, mobile: true })
  await until(async () => (await metrics(contents)).viewport === 375)
  assert.equal(contents.getZoomFactor(), 1)
  browser.setViewportPreset({ tabId: opened.activeTabId! })
  await until(fitted)

  stage = 'new-document'
  browser.setBounds({ x: 0, y: 0, width: 700, height: 650 })
  await browser.open({ url: `${base}/responsive`, tabId: opened.activeTabId! })
  await until(async () => await fitted() && contents.getZoomFactor() > 0.65)
  browser.setUserPreferences({ autoFitWidth: false })
  browser.setBounds({ x: 0, y: 0, width: 420, height: 650 })
  await until(async () => contents.getZoomFactor() === 1 && await fitted())
  report.responsive = await metrics(contents)
  assert.equal(browser.getState().activeTabId, opened.activeTabId)
  assert.equal(browser.getState().zoomFactor, 1)
  browser.closeTab(opened.activeTabId!)
  report.ok = true
}
void run().then(async () => {
  clearTimeout(timeout)
  await fs.writeFile(path.join(artifacts, 'report.json'), JSON.stringify(report))
  win?.destroy(); server?.close(); app.exit(0)
}).catch(async (error: unknown) => {
  clearTimeout(timeout)
  await fs.writeFile(path.join(artifacts, 'report.json'), JSON.stringify({ error: String(error), stage, report, current: current && !current.isDestroyed() ? await metrics(current).catch(() => null) : null }))
  win?.destroy(); server?.close(); app.exit(1)
})
