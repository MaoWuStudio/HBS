// SPDX-License-Identifier: MPL-2.0
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { BrowserWindow, ServiceWorkerMain, WebFrameMain } from 'electron'
import { object, strings } from './browser-extension-packages'
import type { ExtensionEvent } from './browser-extension-events'

const query = promisify(execFile)
const little = os.endianness() === 'LE'
type Child = ChildProcessByStdio<Writable, Readable, null>
type Source = ServiceWorkerMain | WebFrameMain
interface Port {
  id: string; owner: Source; version?: number
  send: (value: unknown) => Promise<void>
  close: (error?: Error, notify?: boolean) => void
}

async function* manifests(directory: string, name: string) {
  const home = os.homedir(), filename = name + '.json'
  // HBS-specific registrations are independent of the extension packages.
  yield path.join(directory, 'NativeMessagingHosts', filename)
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot
    if (!system || !path.isAbsolute(system)) return
    for (const hive of ['HKCU', 'HKLM']) for (const arch of ['32', '64']) {
      for (const vendor of ['Google\\Chrome', 'Chromium', 'Microsoft\\Edge']) {
        try {
          const key = hive + '\\Software\\' + vendor + '\\NativeMessagingHosts\\' + name
          const { stdout } = await query(path.join(system, 'System32', 'reg.exe'), ['query', key, '/ve', '/reg:' + arch], { windowsHide: true })
          const value = /\sREG_SZ\s+([^\r\n]+)/u.exec(stdout)?.[1].trim()
          if (value && path.isAbsolute(value)) yield value
        } catch { /* Registration absent in this registry view. */ }
      }
    }
  } else if (process.platform === 'darwin') {
    for (const vendor of ['Google/Chrome', 'Chromium', 'Microsoft Edge']) {
      yield path.join(home, 'Library/Application Support', vendor, 'NativeMessagingHosts', filename)
      yield path.join(vendor === 'Google/Chrome' ? '/Library' : '/Library/Application Support', vendor, 'NativeMessagingHosts', filename)
    }
  } else {
    for (const vendor of ['google-chrome', 'chromium', 'microsoft-edge']) {
      yield path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), vendor, 'NativeMessagingHosts', filename)
    }
    for (const dir of ['/etc/opt/chrome', '/etc/chromium', '/etc/opt/edge']) yield path.join(dir, 'native-messaging-hosts', filename)
  }
}

async function hostBinary(directory: string, name: unknown, origin: string) {
  if (typeof name !== 'string' || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u.test(name)) throw new Error('Invalid native messaging host name.')
  for await (const file of manifests(directory, name)) {
    let raw: string
    try { raw = await fs.readFile(file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Native messaging host manifest is unreadable.')
    }
    const manifest = object(JSON.parse(raw.replace(/^\uFEFF/u, '')))
    if (manifest.name !== name || manifest.type !== 'stdio' || typeof manifest.path !== 'string' || !manifest.path
      || (process.platform !== 'win32' && !path.isAbsolute(manifest.path))) throw new Error('Invalid native messaging host manifest.')
    const origins = strings(manifest.allowed_origins)
    if (!origins.includes(origin) || origins.some(item => item.includes('*'))) throw new Error('Access to the specified native messaging host is forbidden.')
    const binary = await fs.realpath(path.resolve(path.dirname(file), manifest.path))
    if (!(await fs.stat(binary)).isFile() || process.platform === 'win32' && !/\.exe$/iu.test(binary)) throw new Error('Invalid native messaging host executable.')
    return binary
  }
  throw new Error('Specified native messaging host not found.')
}

function packet(value: unknown) {
  const json = JSON.stringify(value)
  if (json === undefined) throw new Error('Native message must be serializable.')
  const payload = Buffer.from(json, 'utf8')
  if (payload.length > 64 * 1024 * 1024) throw new Error('Native message exceeds the Chrome message size limit.')
  const header = Buffer.alloc(4)
  if (little) header.writeUInt32LE(payload.length)
  else header.writeUInt32BE(payload.length)
  return Buffer.concat([header, payload])
}

// Decode a byte stream, including split headers, split UTF-8 characters and
// multiple replies in one read. Check Chrome's incoming limit before allocating.
function decoder(receive: (message: unknown) => void) {
  const header = Buffer.alloc(4)
  let payload: Buffer | undefined, used = 0
  return (chunk: Buffer) => {
    for (let offset = 0; offset < chunk.length;) {
      const target = payload ?? header
      const count = chunk.copy(target, used, offset)
      offset += count
      used += count
      if (used !== target.length) continue
      used = 0
      if (!payload) {
        const size = little ? header.readUInt32LE() : header.readUInt32BE()
        if (!size || size > 1024 * 1024) throw new Error('Invalid native message length.')
        payload = Buffer.alloc(size)
      } else {
        const json = new TextDecoder('utf-8', { fatal: true }).decode(payload)
        payload = undefined
        receive(JSON.parse(json))
      }
    }
  }
}

function launch(binary: string, args: string[]): Child {
  return spawn(binary, args, { cwd: path.dirname(binary), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
}

export class BrowserExtensionNativeMessaging {
  private readonly ports = new Map<string, Port>()
  constructor(private readonly directory: string, private readonly window: () => BrowserWindow | null,
    private readonly start = launch) {}

  async request(event: ExtensionEvent, id: string, method: string, args: unknown[], current: () => boolean) {
    const worker = event.type === 'service-worker' ? event.serviceWorker : undefined
    const frame = event.type === 'frame' ? event.senderFrame : undefined
    const owner = worker ?? frame
    if (!owner || owner.isDestroyed()) throw new Error('Native messaging context closed.')
    if (method === 'runtime.postNativeMessage' || method === 'runtime.disconnectNative') {
      const port = typeof args[0] === 'string' && this.ports.get(args[0])
      if (!port || port.id !== id || port.owner !== owner) throw new Error('Native messaging port is disconnected.')
      if (method === 'runtime.disconnectNative') return port.close(undefined, false)
      return port.send(args[1])
    }
    const once = method === 'runtime.sendNativeMessage', origin = 'chrome-extension://' + id + '/'
    const token = once ? randomUUID() : args[1]
    if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/u.test(token)) throw new Error('Invalid native messaging port.')
    const binary = await hostBinary(this.directory, args[0], origin)
    if (!current() || owner.isDestroyed() || this.ports.has(token)) throw new Error('Native messaging context closed.')
    const argv = [origin]
    if (process.platform === 'win32') {
      const handle = !worker && this.window()?.getNativeWindowHandle()
      const value = handle ? (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()) : 0
      argv.push('--parent-window=' + String(value))
    }
    const task = worker?.startTask()
    let child: Child
    try { child = this.start(binary, argv) } catch (error) { task?.end(); throw error }
    const channel = 'hbs:extension-event:nativePort:' + token
    return new Promise<unknown>((resolve, reject) => {
      let closed = false
      const deliver = (data: unknown) => {
        if (!current() || owner.isDestroyed()) { close(undefined, false); return }
        try { owner.send(channel, data) } catch { close(undefined, false) }
      }
      const lost = () => close(undefined, false)
      const close = (error?: Error, notify = true) => {
        if (closed) return
        closed = true
        this.ports.delete(token)
        if (event.type === 'frame') {
          event.sender.off('destroyed', lost)
          event.sender.off('render-process-gone', lost)
          event.sender.off('did-frame-navigate', navigation)
        }
        if (once) reject(error ?? new Error('The native host exited before sending a reply.'))
        else if (notify) deliver({ closed: true, error: error?.message })
        child.stdin.destroy()
        child.stdout.destroy()
        if (child.exitCode === null && child.signalCode === null) child.kill()
        if (task && !worker?.isDestroyed()) task.end()
      }
      const navigation = () => { if (frame?.detached || frame?.isDestroyed() || !current()) lost() }
      const send = async (value: unknown) => {
        if (closed) throw new Error('Native messaging port is disconnected.')
        const bytes = packet(value)
        return new Promise<void>((done, fail) => child.stdin.write(bytes, error => error ? fail(error) : done()))
      }
      this.ports.set(token, { id, owner, version: worker?.versionId, send, close })
      if (event.type === 'frame') {
        event.sender.once('destroyed', lost)
        event.sender.once('render-process-gone', lost)
        event.sender.on('did-frame-navigate', navigation)
      }
      const read = decoder(message => {
        if (closed) return
        if (once) {
          if (current()) resolve(message)
          close(undefined, false)
        } else deliver({ message })
      })
      child.stdout.on('data', (bytes: Buffer) => {
        try { read(bytes) } catch { close(new Error('Invalid message from native host.')) }
      })
      const failed = () => close(new Error('Error communicating with native messaging host.'))
      child.on('error', failed)
      child.stdin.on('error', failed)
      child.stdout.on('error', failed)
      child.once('close', code => close(code ? new Error('Native host exited unexpectedly.') : undefined))
      if (once) void send(args[1]).catch(close)
      else resolve(undefined)
    })
  }

  revoke(id: string) { for (const port of this.ports.values()) if (port.id === id) port.close(undefined, false) }
  stopWorker(version: number) { for (const port of this.ports.values()) if (port.version === version) port.close(undefined, false) }
}
