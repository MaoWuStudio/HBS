// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { inflateSync } from 'node:zlib'
import { z } from 'zod'
import type { FrameRasterizer } from './offlineRgbaPipe.ts'

// Chromium's screenshot encoder emits non-interlaced 8-bit RGB or RGBA PNGs.
function pixels(png: Buffer, width: number, height: number) {
  if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height || png[24] !== 8 || png[28] !== 0)
    throw Error('浏览器截图尺寸或位深不符')
  const stride = png[25] === 6 ? 4 : png[25] === 2 ? 3 : 0
  if (!stride) throw Error('浏览器截图颜色格式不受支持')
  const blocks: Buffer[] = []
  for (let off = 8; off + 12 <= png.length; ) {
    const size = png.readUInt32BE(off)
    if (png.toString('ascii', off + 4, off + 8) === 'IDAT') blocks.push(png.subarray(off + 8, off + 8 + size))
    off += 12 + size
  }
  const row = width * stride
  const scan = inflateSync(Buffer.concat(blocks), { maxOutputLength: (row + 1) * height })
  if (scan.length !== (row + 1) * height) throw Error('截图数据不完整')
  const rgba = Buffer.allocUnsafe(width * height * 4)
  for (let y = 0; y < height; y++) {
    const base = y * (row + 1) + 1,
      filter = scan[base - 1]!
    if (filter > 4) throw Error('无效的 PNG 行滤镜')
    for (let i = 0; i < row; i++) {
      const a = i >= stride ? scan[base + i - stride]! : 0,
        b = y ? scan[base + i - row - 1]! : 0,
        c = y && i >= stride ? scan[base + i - row - 1 - stride]! : 0
      const p = a + b - c,
        da = Math.abs(p - a),
        db = Math.abs(p - b),
        dc = Math.abs(p - c)
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? a
            : filter === 2
              ? b
              : filter === 3
                ? (a + b) >> 1
                : da <= db && da <= dc
                  ? a
                  : db <= dc
                    ? b
                    : c
      scan[base + i] = (scan[base + i]! + predictor) & 255
    }
    if (stride === 4) scan.copy(rgba, y * width * 4, base, base + row)
    else
      for (let i = 0; i < width; i++) {
        const offset = 4 * (y * width + i)
        scan.copy(rgba, offset, base + i * 3, base + i * 3 + 3)
        rgba[offset + 3] = 255
      }
  }
  return rgba
}

async function browserPath() {
  const paths = process.env.HBS_VIDEO_BROWSER
    ? [process.env.HBS_VIDEO_BROWSER]
    : process.platform === 'win32'
      ? [
          join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
          join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
          join(process.env.LOCALAPPDATA ?? homedir(), 'Google/Chrome/Application/chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
  for (const p of paths) {
    try {
      await access(p)
      return p
    } catch {
      /* Try the next installed browser. */
    }
  }
  throw Error('未找到用于动效抽帧的 Chromium 浏览器，请在服务环境设置 HBS_VIDEO_BROWSER')
}
const messageSchema = z.object({
  id: z.number().optional(),
  sessionId: z.string().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ message: z.string() }).optional(),
})
type Reply = Record<string, unknown>

export async function browserRasterizer(
  html: string,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<FrameRasterizer> {
  signal?.throwIfAborted()
  z.int().positive().parse(width)
  z.int().positive().parse(height)
  const executable = await browserPath()
  const profile = await mkdtemp(join(tmpdir(), 'hbs-motion-'))
  const child = spawn(
    executable,
    [
      '--headless=new',
      '--remote-debugging-pipe',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true },
  )
  const input = child.stdio[3] as Writable,
    output = child.stdio[4] as Readable
  let serial = 0,
    buffered = '',
    closed = false
  const pending = new Map<number, { ok: (r: Reply) => void; fail: (e: Error) => void }>()
  const loadedDocuments = new Set<string>()
  let checkDocument: (() => void) | undefined
  function fail(error: Error) {
    closed = true
    for (const waiter of pending.values()) waiter.fail(error)
    pending.clear()
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  let diagnostics = ''
  child.stderr?.setEncoding('utf8').on('data', (s: string) => {
    diagnostics += s
  })
  const ended = new Promise<void>((done) =>
    child.once('close', (code) => {
      fail(Error('动效浏览器已退出 ' + code + ' ' + diagnostics))
      done()
    }),
  )
  child.on('error', fail)
  input.on('error', fail)
  function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Reply> {
    if (closed) return Promise.reject(Error('动效浏览器连接已关闭'))
    const id = ++serial
    return new Promise((ok, reject) => {
      pending.set(id, { ok, fail: reject })
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0', (e) => {
        if (e) {
          pending.delete(id)
          reject(e)
        }
      })
    })
  }
  output.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (buffered + chunk).split('\0')
    buffered = lines.pop()!
    for (const line of lines) {
      const msg = messageSchema.parse(JSON.parse(line))
      if (msg.id) {
        const waiter = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) waiter?.fail(Error(msg.error.message))
        else waiter?.ok(msg.result ?? {})
      } else if (
        msg.method === 'Page.lifecycleEvent' &&
        msg.params?.name === 'load' &&
        typeof msg.params.loaderId === 'string'
      ) {
        loadedDocuments.add(msg.params.loaderId)
        checkDocument?.()
      } else if (msg.method === 'Target.attachedToTarget' && msg.params?.waitingForDebugger) {
        const target = z.string().parse(msg.params.sessionId)
        void send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, target)
          .then(() => send('Runtime.runIfWaitingForDebugger', {}, target))
          .catch(fail)
      } else if (msg.method === 'Fetch.requestPaused') {
        void send(
          'Fetch.failRequest',
          { requestId: msg.params?.requestId, errorReason: 'BlockedByClient' },
          msg.sessionId,
        ).catch(fail)
      }
    }
  })
  const abort = () => child.kill()
  signal?.addEventListener('abort', abort, { once: true })
  async function close() {
    signal?.removeEventListener('abort', abort)
    if (!closed) {
      // Browser.close also stops its renderer children before profile removal.
      await send('Browser.close').catch(() => {
        child.kill()
      })
    }
    await ended
    await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
  try {
    if (signal?.aborted) {
      abort()
      signal.throwIfAborted()
    }
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = z
      .object({ sessionId: z.string() })
      .parse(await send('Target.attachToTarget', { targetId, flatten: true }))
    const call = (method: string, params: Record<string, unknown> = {}) => send(method, params, sessionId)
    await call('Page.enable')
    await call('Page.setLifecycleEventsEnabled', { enabled: true })
    const { loaderId } = z
      .object({ loaderId: z.string() })
      .parse(await call('Page.navigate', { url: 'data:text/html,<html><body></body></html>' }))
    await Promise.race([
      new Promise<void>((resolve) => {
        checkDocument = () => {
          if (loadedDocuments.has(loaderId)) resolve()
        }
        checkDocument()
      }),
      ended.then(() => {
        throw Error('动效浏览器在空白文档就绪前退出')
      }),
    ])
    checkDocument = undefined
    await call('Runtime.enable')
    await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    await call('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
    await send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await call('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
    async function evaluate(expression: string, contextId?: number) {
      const reply = await call('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true })
      if (reply.exceptionDetails) {
        const detail = z
          .object({ text: z.string(), exception: z.object({ description: z.string().optional() }).optional() })
          .parse(reply.exceptionDetails)
        throw Error('动效脚本执行失败：' + (detail.exception?.description ?? detail.text))
      }
      return z.object({ value: z.unknown().optional() }).parse(reply.result).value
    }
    // A fresh opaque sandbox receives only inline data. No host bridge or Node bindings enter the document.
    const control =
      '<script>addEventListener("message",async e=>{if(e.source!==parent || e.data?.op!=="seek")return;try{await document.fonts.ready;await window.__hbsStudio.seek(e.data.time);document.documentElement.getBoundingClientRect();parent.postMessage({seq:e.data.seq,ok:true},"*")}catch(err){parent.postMessage({seq:e.data.seq,error:String(err)},"*")}})</script>'
    await evaluate(`new Promise(resolve=>{const f=document.createElement('iframe');f.sandbox='allow-scripts';
      const csp=document.createElement('meta');csp.httpEquiv='Content-Security-Policy';csp.content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; base-uri 'none'";document.head.append(csp);
      document.body.style.margin='0';f.style.cssText='display:block;border:0;width:100vw;height:100vh;background:transparent';
      f.onload=resolve.bind(null,true);f.srcdoc=${JSON.stringify(html + control)};document.body.append(f)})`)
    return {
      close,
      async render(timeSec) {
        if (!Number.isFinite(timeSec) || timeSec < 0) throw Error('帧时间无效')
        const seq = ++serial
        await evaluate(`new Promise((ok,fail)=>{const frame=document.querySelector('iframe').contentWindow;
        const reply=e=>{if(e.source!==frame || e.data?.seq!==${seq})return;removeEventListener('message',reply);e.data.ok?ok(true):fail(Error(e.data.error))};
        addEventListener('message',reply);frame.postMessage({op:'seek',time:${timeSec},seq:${seq}},'*')})`)
        const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
        return pixels(Buffer.from(z.string().parse(data), 'base64'), width, height)
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
