// SPDX-License-Identifier: MPL-2.0
import type { HbsTerminalState as TerminalWorkbenchState } from '@hongbaoshu/frontend-api/plugin'
import { translatePluginText } from '../../shared/plugin-i18n'
import { browserClient } from './bridge'
import { ENGLISH } from './translations'
type TerminalWorkbenchOutput = {id:string; offset:number;nextOffset:number;totalBytes:number;data:Uint8Array}

interface TerminalReadback {
  terminalWorkbenchReadOutput(id: string, offset: number): Promise<TerminalWorkbenchOutput>
  onTerminalWorkbenchChanged(callback: (state: TerminalWorkbenchState) => void): () => void
}
/** Observe the launched terminal's actual output; the full source remains in its output store. */
export function watchBrowserDevelopmentPreview(input: { terminalId: string; language?: string; onReady: (url: string) => void; onError: (message: string) => void }, api: TerminalReadback = {
 terminalWorkbenchReadOutput: async (id,offset) => {const output=await browserClient.request('readDevServerOutput',{id,offset});return {...output,data:new Uint8Array(output.data)}},
 onTerminalWorkbenchChanged: listener => browserClient.subscribe(event => {if(event.type==='development')listener(event.value)}),
}): () => void {
  let disposed = false, reading = false, queued = false, offset = 0, pendingLine = ''
  const decoder = new TextDecoder()
  let unsubscribe = () => {}
  const dispose = () => { if (!disposed) { disposed = true; unsubscribe() } }
  const currentLanguage = () => input.language ?? (typeof document !== 'undefined' ? document.documentElement.lang : 'zh-CN')
  const read = async () => {
    if (disposed) return
    if (reading) { queued = true; return }
    reading = true
    try {
      do {
        queued = false
        const page = await api.terminalWorkbenchReadOutput(input.terminalId, offset)
        if (disposed) return
        if (page.id !== input.terminalId || page.offset !== offset || page.nextOffset < offset) throw new Error(translatePluginText(currentLanguage(), '开发服务输出读取位置不一致。', ENGLISH))
        offset = page.nextOffset
        pendingLine += decoder.decode(page.data, { stream: true })
        const lines = pendingLine.split(/[\r\n]/u)
        pendingLine = lines.pop() ?? ''
        for (const raw of lines) {
          const line = raw.replace(new RegExp(`${String.fromCharCode(27)}\\[[\\d;?]*[A-Za-z]`, 'gu'), '')
          const match = line.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/[^\s<>"']*)?/iu)
          if (!match) continue
          const url = new URL(match[0])
          if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1'
          dispose(); input.onReady(url.href); return
        }
        if (offset < page.totalBytes && !page.data.length) throw new Error(translatePluginText(currentLanguage(), '开发服务输出未能继续读取。', ENGLISH))
        queued ||= offset < page.totalBytes
      } while (queued && !disposed)
    } catch (failure) { if (!disposed) { dispose(); input.onError(String(failure)) } }
    finally { reading = false; if (queued && !disposed) void read() }
  }
  unsubscribe = api.onTerminalWorkbenchChanged((state) => {
    const terminal = state.sessions.find((session) => session.id === input.terminalId)
    if (terminal && terminal.outputBytes > offset) void read()
    else if (terminal?.status === 'error' || terminal?.status === 'exited') { dispose(); if (terminal.error) input.onError(terminal.error) }
  })
  void read()
  return dispose
}
