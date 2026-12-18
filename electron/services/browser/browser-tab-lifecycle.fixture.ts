// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { app, webContents, type BrowserWindow, type WebContentsView } from 'electron'
import type { BrowserWorkbenchService } from './browser-workbench-service'

/** Real local pages exercise native lifetime without model/network services. */
export async function verifyBrowserTabLifecycle(service: BrowserWorkbenchService, window: BrowserWindow, url: string, directory: string, retainedTabId: string): Promise<void> {
  const baseline = window.contentView.children.length
  const samples: unknown[] = []
  const memory = () => app.getAppMetrics().map(metric => ({ type: metric.type, pid: metric.pid, memory: metric.memory }))
  const initialMemory = memory()
  for (const count of [1, 5, 15, 15]) {
    const opened: { id: string; view: WebContentsView; contentsId: number }[] = []
    const start = performance.now()
    for (let index = 0; index < count; index++) {
      const id = (await service.createTab({ url: `${url}/lifecycle-${samples.length}-${index}` })).activeTabId!
      const view = window.contentView.children.at(-1) as WebContentsView
      opened.push({ id, view, contentsId: view.webContents.id })
      await view.webContents.executeJavaScript(`document.querySelector('#name').value=${JSON.stringify(`unsaved-${index}`)}`)
    }
    assert.equal(window.contentView.children.length, baseline + count)
    const openedMs = performance.now() - start, switchMs: number[] = []
    const peakMemory = memory()
    for (const [index, item] of opened.entries()) {
      const start = performance.now()
      service.selectTab(item.id)
      switchMs.push(performance.now() - start)
      assert.equal(item.view.getVisible(), true)
      assert.equal(await item.view.webContents.executeJavaScript("document.querySelector('#name').value"), `unsaved-${index}`)
    }
    service.setBounds(null)
    for (const item of opened) assert.equal(item.view.getVisible(), false)
    service.setBounds({ x: 0, y: 0, width: 980, height: 700 })
    assert.equal(opened.at(-1)!.view.getVisible(), true)
    const closeStart = performance.now()
    const disposed = opened.map(item => new Promise<void>(resolve => item.view.webContents.once('destroyed', () => resolve())))
    for (const item of opened) service.closeTab(item.id)
    assert.equal(window.contentView.children.length, baseline)
    await Promise.all(disposed)
    const remaining = new Set(webContents.getAllWebContents().map(contents => contents.id))
    for (const item of opened) assert.equal(remaining.has(item.contentsId), false)
    assert.equal(service.getState().tabs.length, baseline)
    service.selectTab(retainedTabId)
    samples.push({ count, openedMs, switchMs, closeMs: performance.now() - closeStart, retainedViews: window.contentView.children.length,
      releasedContents: opened.length, peakMemory, settledMemory: memory() })
  }
  await fs.writeFile(path.join(directory, 'lifecycle-report.json'), JSON.stringify({ electron: process.versions.electron, chromium: process.versions.chrome,
    pages: 'Local HTTP pages, one child iframe per page; no provider requests', baselineViews: baseline, initialMemory, samples }, null, 2))
}
