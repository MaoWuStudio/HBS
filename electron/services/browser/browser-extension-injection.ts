// SPDX-License-Identifier: MPL-2.0
import { MessageChannelMain, type Session, type WebContents, type WebFrameMain } from 'electron'
import fs from 'node:fs'
import { extensionFile, object, strings } from './browser-extension-packages'
import { frameInfo } from './browser-extension-navigation'

interface Injection {
  world: { extensionId: string; main?: boolean; content?: boolean; token?: string }
  code: string
  css?: 'insertCSS' | 'removeCSS'
  origin?: 'user' | 'author'
}
export async function injectFrames(
  session: Session, tabs: Iterable<WebContents>, options: Record<string, unknown>,
  allowed: (tab: WebContents, frame: WebFrameMain) => boolean,
  prepare: (tab: WebContents, frame: WebFrameMain) => Injection,
) {
  const target = object(options.target)
  const tab = [...tabs].find(item => item.id === target.tabId && item.session === session)
  if (!tab) throw new Error('No browser tab with this id.')
  const { frameIds, documentIds, allFrames } = target
  if (allFrames !== undefined && typeof allFrames !== 'boolean' || options.injectImmediately !== undefined && typeof options.injectImmediately !== 'boolean'
    || allFrames && (frameIds !== undefined || documentIds !== undefined)
    || frameIds !== undefined && (!Array.isArray(frameIds) || !frameIds.length || frameIds.some(id => !Number.isSafeInteger(id)) || documentIds !== undefined)
    || documentIds !== undefined && (!Array.isArray(documentIds) || !documentIds.length || documentIds.some(id => typeof id !== 'string'))) throw new Error('Invalid injection target.')
  const requested = frameIds ?? documentIds
  const frames = tab.mainFrame.framesInSubtree.filter(frame => !frame.isDestroyed() && !frame.detached).map(frame => ({ frame, ...frameInfo(frame) }))
  const selected = frames.filter(({ frame, frameId, documentId }) => allFrames ? allowed(tab, frame)
    : frameIds ? frameIds.includes(frameId) : documentIds ? documentIds.includes(documentId) : frameId === 0)
  if (!selected.length || requested && new Set(requested).size !== selected.length || selected.some(({ frame }) => !allowed(tab, frame))) throw new Error('Cannot access the requested document.')
  return Promise.all(selected.map(({ frame, frameId, documentId }) => {
    const input = prepare(tab, frame)
    const { port1, port2 } = new MessageChannelMain()
    return new Promise<{ frameId: number; documentId: string; result?: unknown; error?: string }>((resolve, reject) => {
      port1.once('close', () => reject(new Error('Script document closed.')))
      port1.once('message', ({ data }: { data: unknown }) => {
        try {
          const response = object(data)
          resolve({ documentId, frameId, ...(typeof response.error === 'string' ? { error: response.error } : { result: response.result }) })
        } catch (error) { reject(error) } finally { port1.close() }
      })
      port1.start()
      try { frame.postMessage('hbs:browser-inject', { ...input, documentId, immediate: !!input.css || options.injectImmediately === true }, [port2]) }
      catch (error) { port1.close(); port2.close(); reject(error) }
    })
  }))
}

/** Host-mediated scripting is used only for a temporary click grant or an
 * optional site grant that Chromium doesn't know about. Static host permissions
 * and normal content scripts stay on the native scripting path. */
export function contentInjection(method: string, options: Record<string, unknown>, id: string, directory: string, token: string): Injection {
  const css = method === 'insertCSS' || method === 'removeCSS' ? method : undefined
  if (!css && method !== 'executeScript') throw new Error('Invalid scripting operation.')
  const { files, world, origin } = options
  if (world !== undefined && world !== 'MAIN' && world !== 'ISOLATED') throw new Error('Invalid execution world.')
  if (origin !== undefined && origin !== 'USER' && origin !== 'AUTHOR') throw new Error('Invalid style origin.')
  const source = css ? options.css : options.func
  let code: string
  if (files !== undefined) {
    if (source !== undefined || options.args !== undefined) throw new Error('Specify exactly one injection source.')
    const names = strings(files)
    if (!names.length) throw new Error('No injection files.')
    code = names.map(name => fs.readFileSync(extensionFile(directory, name), 'utf8')).join(css ? '\n' : '\n;\n')
  } else if (typeof source === 'string') {
    if (options.args !== undefined && !Array.isArray(options.args)) throw new Error('Invalid script arguments.')
    code = css ? source : `(${source})(...JSON.parse(${JSON.stringify(JSON.stringify(options.args ?? []))}))`
  } else throw new Error('Missing injection source.')
  return { world: { extensionId: id, main: world === 'MAIN', content: true, token }, code, css, origin: origin === 'USER' ? 'user' : 'author' }
}
