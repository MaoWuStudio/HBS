// SPDX-License-Identifier: MPL-2.0
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { request as httpRequest } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { server } from 'playwright-core/lib/coreBundle'
import { mime } from 'playwright-core/lib/utilsBundle'

/** The browser gets bytes from Main's checked descriptor. Never continue a local request to disk. */
export class BrowserWorkspaceFiles {
  #channel
  #contexts = new WeakMap()

  setChannel(value) {
    this.#channel = typeof value?.socketPath === 'string' && typeof value.token === 'string'
      ? value : undefined
  }

  get available() { return Boolean(this.#channel) }

  async #read(url, signal) {
    const channel = this.#channel
    if (!channel) throw new Error('browser_workspace_file_denied')
    const bytes = await new Promise((resolve, reject) => {
      const call = httpRequest({ socketPath: channel.socketPath, path: '/', method: 'POST', signal,
        headers: { Authorization: `Bearer ${channel.token}` } }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('browser_workspace_file_denied')); return }
        buffer(response).then(resolve, reject)
      })
      call.on('error', reject)
      call.end(url)
    })
    if (this.#channel?.token !== channel.token) throw new Error('browser_workspace_file_denied')
    return bytes
  }

  async uploadPayloads(filenames, signal) {
    return Promise.all(filenames.map(async filename => {
      if (!path.isAbsolute(filename) && !this.#channel?.workspaceRoot) throw new Error('browser_upload_absolute_path_required')
      const absolute = path.isAbsolute(filename) ? filename : path.resolve(this.#channel.workspaceRoot, filename)
      return { name: path.basename(absolute), mimeType: mime.getType(absolute) ?? 'application/octet-stream',
        buffer: await this.#read(pathToFileURL(absolute).href, signal) }
    }))
  }

  async #serve(route) {
    const request = route.request()
    try {
      if (!['GET', 'HEAD'].includes(request.method())) throw new Error('browser_workspace_file_denied')
      const bytes = await this.#read(request.url())
      await route.fulfill({ status: 200, headers: [
        { name: 'Content-Type', value: mime.getType(fileURLToPath(request.url())) ?? 'application/octet-stream' },
        { name: 'Content-Length', value: String(bytes.length) },
      ], body: request.method() === 'HEAD' ? '' : bytes.toString('base64'), isBase64: true })
    } catch {
      await route.abort('blockedbyclient').catch(() => {})
    }
  }

  async navigate(tab, raw, ordinaryNavigation) {
    if (!this.#channel || !URL.canParse(raw) || new URL(raw).protocol !== 'file:') return ordinaryNavigation(raw)
    const context = tab.page.context()
    if (!this.#contexts.has(context)) {
      // Use a distinct interceptor on the pinned in-process driver. Test code can
      // replace or clear Playwright client routes without removing Host file checks.
      const driver = context._connection.toImpl?.(context)
      if (!driver) throw new Error('browser_workspace_local_driver_required')
      const installed = driver.addRequestInterceptor(server.nullProgress, (route, request) => {
        if (request.url().startsWith('file:')) void this.#serve(route)
        else void route.continue({ isFallback: true }).catch(() => {})
      }).catch(error => { this.#contexts.delete(context); throw error })
      this.#contexts.set(context, installed)
    }
    await this.#contexts.get(context)
    try {
      await tab.navigate(raw)
      return raw
    } catch (error) {
      if (String(error).includes('ERR_BLOCKED_BY_CLIENT')) throw new Error('browser_workspace_file_denied: Open a readable project file in the current workspace. For an external document use the embedded browser file picker.', { cause: error })
      throw error
    }
  }
}
