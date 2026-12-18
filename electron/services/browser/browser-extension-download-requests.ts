// SPDX-License-Identifier: MPL-2.0
import { WebContentsView, type Session, type WebContents } from 'electron'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import path from 'node:path'
import { object } from './browser-extension-packages'

interface Pending {
  owner: string
  contents: WebContents
  filename?: string
  ask: boolean
  post: boolean
  attachment?: boolean
  resolve: (id: number) => void
  reject: (error: Error) => void
}
function requestHeaders(raw: unknown) {
  const headers: Record<string, string> = Object.create(null)
  if (raw === undefined) return headers
  if (!Array.isArray(raw)) throw new Error('Invalid download request headers.')
  for (const input of raw) {
    const { name, value, binaryValue } = object(input)
    if (typeof name !== 'string' || (value !== undefined) === (binaryValue !== undefined)) throw new Error('Invalid download request header.')
    validateHeaderName(name)
    const key = name.toLowerCase()
    let text = value
    if (Array.isArray(binaryValue) && binaryValue.every(byte => Number.isInteger(byte) && byte >= 0 && byte < 256)) text = Buffer.from(binaryValue).toString('latin1')
    if (typeof text !== 'string') throw new Error('Invalid download request header value.')
    validateHeaderValue(name, text)
    // DownloadOptions permits only headers writable by XMLHttpRequest.
    if (/^(?:proxy-|sec-|(?:accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via)$)/u.test(key)
      || /^x-(?:http-method(?:-override)?|method-override)$/u.test(key) && /(?:^|,)\s*(?:connect|trace|track)\s*(?:,|$)/iu.test(text)) throw new Error('Forbidden download request header.')
    headers[key] = Object.hasOwn(headers, key) ? headers[key] + ', ' + text : text
  }
  return headers
}

/** A separate WebContents per transfer binds will-download to its caller.
 * POST uses Chromium's normal network stack, so responses stream into the
 * same download manager as GET, without buffering files in the main process. */
export class BrowserExtensionDownloadRequests {
  private readonly pending = new Map<number, Pending>()
  constructor(private readonly session: Session, private readonly allowed: (url: string) => boolean) {}

  response(details: Electron.OnHeadersReceivedListenerDetails, modified?: Record<string, string[]>): Electron.HeadersReceivedResponse | undefined {
    const request = details.webContentsId && this.pending.get(details.webContentsId)
    if (!request || !request.post || details.resourceType !== 'mainFrame' || details.statusCode < 200 || details.statusCode >= 300) return
    if (details.statusCode === 204 || details.statusCode === 205 || !this.allowed(details.url)) return { cancel: true }
    const headers = { ...(modified ?? details.responseHeaders) }
    const key = Object.keys(headers).find(key => key.toLowerCase() === 'content-disposition') ?? 'Content-Disposition'
    const disposition = headers[key]?.[0]
    headers[key] = [disposition ? disposition.replace(/^[^;]*/u, 'attachment') : 'attachment']
    request.attachment = true
    return { responseHeaders: headers }
  }

  get(contents: WebContents) { return this.pending.get(contents.id) }
  take(contents: WebContents) {
    const request = this.pending.get(contents.id)
    this.pending.delete(contents.id)
    return request
  }
  revoke(id: string) {
    for (const request of this.pending.values()) if (request.owner === id) request.reject(new Error('Download permission revoked.'))
  }

  async start(owner: string, details: Record<string, unknown>, url: string) {
    const { method = 'GET', body, filename, saveAs, conflictAction } = details
    const post = method === 'POST'
    if (!post && method !== 'GET' || body !== undefined && (!post || typeof body !== 'string') || post && !/^https?:/u.test(url)) throw new Error('Invalid download request method or body.')
    if (saveAs !== undefined && typeof saveAs !== 'boolean') throw new Error('下载保存选项无效。')
    if (conflictAction !== undefined && conflictAction !== 'uniquify' && conflictAction !== 'prompt') throw new Error('当前扩展下载使用同名另存，请通过保存对话框选择其他文件。')
    if (filename !== undefined && (typeof filename !== 'string' || path.basename(filename) !== filename)) throw new Error('下载文件名应为文件名称，不包含路径。')
    const headers = requestHeaders(details.headers)
    const contents = new WebContentsView({ webPreferences: { session: this.session, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, javascript: !post } }).webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    return new Promise<number>((resolve, reject) => {
      const fail = (error: Error) => {
        if (!this.take(contents)) return
        reject(error)
        if (!contents.isDestroyed()) contents.close()
      }
      this.pending.set(contents.id, { contents, owner, filename, post, ask: saveAs === true || conflictAction === 'prompt', resolve, reject: fail })
      contents.once('destroyed', () => fail(new Error('下载页面已关闭。')))
      const begin = async () => {
        if (!post) {
          await contents.loadURL('chrome-extension://' + owner + '/hbs-extension-management.html')
          if (this.pending.has(contents.id)) contents.downloadURL(url, { headers })
          return
        }
        contents.on('will-redirect', event => {
          if (!this.allowed(event.url)) { event.preventDefault(); fail(new Error('下载地址不被允许。')) }
        })
        const extraHeaders = Object.entries(headers).map(([name, value]) => name + ': ' + value + '\r\n').join('')
        try {
          await contents.loadURL(url, { extraHeaders, postData: [{ type: 'rawData', bytes: Buffer.from(body ?? '', 'utf8') }] })
        } catch (error) {
          // Electron reports ERR_FAILED or ERR_ABORTED before will-download
          // when Chromium converts a navigation into an attachment. Other
          // network failures must still settle the caller's promise.
          const errno = (error as { errno?: number }).errno
          if (!this.pending.get(contents.id)?.attachment || errno !== -2 && errno !== -3) throw error
          return
        }
        fail(new Error('Response was not a downloadable file.'))
      }
      void begin().catch(fail)
    })
  }
}
